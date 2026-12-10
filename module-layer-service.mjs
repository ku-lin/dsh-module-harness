/**
 * `moduleLayer` 宿主内服务：给同进程的其它插件（Router 等）一个只读视图，
 * 并提供一个受控的「按需挂载」入口。
 *
 * 公开方法（async）：
 *   states()                                  -> { [moduleId]: { isolation, state, listening, updatedAt } }
 *   stateOfWorkspace(id)                      -> { workspaceId, moduleIds, loaded, reason? }
 *   ensureWorkspaceLoaded(id, {timeoutMs})    -> { ok, workspaceId, moduleIds, mounted, elapsedMs, error? }
 *
 * `ensureWorkspaceLoaded` 只挂 scope 模块；process 模块必须走它自己的进程启动；
 * `failed` 模块不重试。同一模块的并发挂载共享一个 in-flight promise。
 *
 * 不注册任何 HTTP 路由；不改变任何现有路由的返回。
 */

/** @typedef {{ isolation?: string, state: string, listening: boolean, updatedAt: number }} ModuleState */

export function createModuleLayerService(deps) {
  const {
    root,
    scanModules,
    runtimes,
    probePort,
    ensureAssignments,
    modulesOf,
    listWorkspaces,
    isResidentModule,
    mountModule,
    now = Date.now,
    ttlMs = 1200,
  } = deps

  const seen = new Map()
  const inflight = new Map()
  let mountCount = 0
  let cache = { at: 0, value: undefined }

  const stateOfRuntime = (module, runtime) => {
    if (isResidentModule(module)) return 'running'
    const described = runtime?.describe?.()
    return described?.state ?? 'not-loaded'
  }

  const compute = async () => {
    const { modules } = await scanModules(root)
    const next = {}
    const at = now()
    for (const module of modules) {
      const state = stateOfRuntime(module, runtimes.get(module.id))
      let listening
      if (module.isolation === 'process' && typeof module.port === 'number') {
        listening = await probePort(module.port)
      } else {
        listening = state === 'running' || state === 'degraded'
      }
      const previous = seen.get(module.id)
      if (previous === undefined || previous.state !== state || previous.listening !== listening) {
        seen.set(module.id, { state, listening, at })
      }
      next[module.id] = { isolation: module.isolation, state, listening, updatedAt: seen.get(module.id).at }
    }
    for (const id of [...seen.keys()]) if (next[id] === undefined) seen.delete(id)
    return next
  }

  const states = async () => {
    if (cache.value !== undefined && now() - cache.at < ttlMs) return structuredClone(cache.value)
    const value = await compute()
    cache = { at: now(), value }
    return structuredClone(value)
  }

  const stateOfWorkspace = async (workspaceId) => {
    if (typeof workspaceId !== 'string' || workspaceId === '') {
      return { workspaceId: String(workspaceId ?? ''), moduleIds: [], loaded: false, reason: 'invalid-workspace-id' }
    }
    await ensureAssignments()
    const moduleIds = modulesOf(workspaceId)
    const listed = listWorkspaces()
    const known = listed.available === true && listed.workspaces.some((workspace) => workspace.workspaceId === workspaceId)
    const map = await states()
    const notLoaded = moduleIds.filter((id) => {
      const state = map[id]?.state
      return state !== 'running' && state !== 'degraded'
    })
    const loaded = moduleIds.length > 0 && notLoaded.length === 0
    let reason
    if (listed.available !== true) reason = 'workspace-registry-unavailable'
    else if (!known) reason = 'unknown-workspace'
    else if (moduleIds.length === 0) reason = 'unassigned'
    else if (!loaded) reason = `module-not-loaded:${notLoaded.join(',')}`
    return { workspaceId, moduleIds, loaded, ...(reason === undefined ? {} : { reason }) }
  }

  const messageOf = (error) => (error instanceof Error ? error.message : String(error))

  /** Mount one module at most once concurrently; callers share the in-flight promise. */
  const mountOnce = (id, map) => {
    const existing = inflight.get(id)
    if (existing !== undefined) return existing
    const promise = (async () => {
      const reading = map[id]
      if (reading?.isolation === 'process') throw new Error(`process module ${id} must be started, not mounted in-process`)
      if (reading?.state === 'failed') throw new Error(`module ${id} is failed`)
      if (reading?.state === 'running' || reading?.state === 'degraded') return id
      await mountModule(id)
      mountCount += 1
      return id
    })().finally(() => { inflight.delete(id) })
    inflight.set(id, promise)
    return promise
  }

  /**
   * Mount every not-loaded scope module a workspace belongs to.
   * Process modules are never mounted here; `failed` modules are not retried.
   */
  const ensureWorkspaceLoaded = async (workspaceId, options = {}) => {
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 10_000
    const started = now()
    await ensureAssignments()
    const moduleIds = modulesOf(workspaceId)
    const base = { workspaceId, moduleIds }
    if (moduleIds.length === 0) return { ok: true, ...base, mounted: [], elapsedMs: now() - started }

    // 这是「要动手」的路径：必须看当前运行态，不能用 1.2s 的读缓存
    // （否则刚 unmount / 刚 mount 的工区会被跳过）。
    cache = { at: 0, value: undefined }
    const map = await states()
    const missing = moduleIds.filter((id) => {
      const state = map[id]?.state
      return state !== 'running' && state !== 'degraded'
    })
    if (missing.length === 0) return { ok: true, ...base, mounted: [], elapsedMs: now() - started }

    const mounted = []
    const errors = []
    const work = (async () => {
      for (const id of missing) {
        try {
          mounted.push(await mountOnce(id, map))
        } catch (error) {
          errors.push(`${id}: ${messageOf(error)}`)
        }
      }
    })()
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
    })
    const outcome = await Promise.race([work.then(() => 'done'), timeout])
    clearTimeout(timer)
    if (outcome === 'timeout') errors.push(`auto-mount timeout ${timeoutMs}ms`)

    // A mounted module changes the visibility/state; drop the 1.2s snapshot.
    cache = { at: 0, value: undefined }
    const elapsedMs = now() - started
    return {
      ok: errors.length === 0,
      ...base,
      mounted,
      mountCount,
      elapsedMs,
      ...(errors.length === 0 ? {} : { error: errors.join('; ') }),
    }
  }

  return {
    states,
    stateOfWorkspace,
    ensureWorkspaceLoaded,
    /** 丢弃缓存（测试/诊断用；正常调用不需要）。 */
    invalidate() {
      cache = { at: 0, value: undefined }
    },
  }
}