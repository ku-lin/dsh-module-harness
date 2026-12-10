import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const State = Object.freeze({
  NotLoaded: 'not-loaded', Loading: 'loading', Unloading: 'unloading',
  Running: 'running', Degraded: 'degraded', Failed: 'failed',
})

export const isResidentModule = (module) => module?.id === 'plain'
  && module.autostart === true && module.isolation === 'scope' && !module.invalid

const messageOf = (error) => error instanceof Error ? error.message : String(error)
const clone = (value) => structuredClone(value)
const activeStates = new Set([State.Running, State.Degraded])
const noProgress = {
  plan() {}, async notice() {},
  async step(_unit, _stage, _message, work) { return await work() },
}

/** Counts only fulfilled lifecycle units. The final commit is reserved for success. */
export function createOperationController({ execute, onChange = () => {}, limit = 100, now = Date.now, newId = randomUUID }) {
  const records = new Map()
  const activeModules = new Map()
  const activeResources = new Map()
  const tickets = new Map()
  let disposed = false

  const remember = (record) => {
    record.updatedAt = now()
    record.percent = Math.floor(record.completed * 100 / record.total)
    record.history.push({
      stage: record.stage, message: record.message, status: record.status,
      completed: record.completed, total: record.total, percent: record.percent,
      done: record.done, ...(record.error ? { error: record.error } : {}), at: record.updatedAt,
    })
  }
  const list = () => [...records.values()].reverse().map(clone)
  const get = (id) => records.has(id) ? clone(records.get(id)) : undefined
  const activeFor = (moduleId) => get(activeModules.get(moduleId))
  const activeResource = (resource) => get(activeResources.get(resource))

  const start = ({ moduleId, action, affectedModuleIds = [], resources = [], ...options }) => {
    if (disposed) return { ok: false, statusCode: 503, error: 'module-layer is disposing' }
    if (typeof moduleId !== 'string' || !moduleId.trim() || !['mount', 'unmount', 'switch'].includes(action)) {
      return { ok: false, statusCode: 400, error: 'id and action mount/unmount/switch are required' }
    }
    const moduleIds = [...new Set([moduleId, ...affectedModuleIds].filter(Boolean))]
    const existingId = moduleIds.map((id) => activeModules.get(id)).find(Boolean)
      ?? resources.map((id) => activeResources.get(id)).find(Boolean)
    if (existingId) return { ok: false, statusCode: 409, error: 'module busy', operationId: existingId, operation: get(existingId) }

    const record = {
      id: newId(), moduleId, action, status: 'running', stage: 'queued', message: '准备模块操作',
      completed: 0, total: 4, percent: 0, done: false, history: [],
      affectedModuleIds: moduleIds, startedAt: now(), updatedAt: now(),
    }
    const units = new Set(['catalog', 'preflight', 'verified', 'completion'])
    const completed = new Set()
    records.set(record.id, record)
    for (const id of moduleIds) activeModules.set(id, record.id)
    for (const id of resources) activeResources.set(id, record.id)
    remember(record)
    const initial = clone(record)
    const notify = async () => { await onChange(clone(record)) }
    const progress = {
      plan(additions) {
        for (const unit of additions) units.add(unit)
        record.total = units.size
      },
      async notice(stage, message) {
        record.stage = stage
        record.message = message
        remember(record)
        await notify()
      },
      async step(unit, stage, message, work) {
        if (!units.has(unit) || completed.has(unit) || unit === 'completion') throw new Error(`invalid lifecycle unit: ${unit}`)
        await this.notice(stage, message)
        const result = await work()
        completed.add(unit)
        record.completed = completed.size
        remember(record)
        await notify()
        return result
      },
    }

    // The reservation is synchronous. Even the first mutation waits for its busy snapshot.
    const completion = Promise.resolve().then(async () => {
      let result
      try {
        await notify()
        result = await execute({ moduleId, action, ...options }, progress)
        if (result?.ok === false) throw Object.assign(new Error(result.error ?? 'module operation failed'), { result })
        if (completed.size !== units.size - 1) throw new Error('lifecycle completed without verifying every planned unit')
        completed.add('completion')
        record.completed = completed.size
        record.status = 'completed'
        record.stage = 'complete'
        record.message = result?.message ?? '模块操作已完成'
      } catch (error) {
        result = error?.result ?? result
        record.status = 'failed'
        record.stage = 'failed'
        record.error = messageOf(error)
        record.message = record.error
      } finally {
        record.done = true
        // Only the awaited work/rollback reaching this point releases ownership.
        for (const id of moduleIds) if (activeModules.get(id) === record.id) activeModules.delete(id)
        for (const id of resources) if (activeResources.get(id) === record.id) activeResources.delete(id)
        remember(record)
        try { await notify() } catch { /* Observers cannot prevent terminal cleanup. */ }
        tickets.delete(record.id)
        for (const [id, old] of records) {
          if (records.size <= limit) break
          if (old.done) records.delete(id)
        }
      }
      return { operation: clone(record), result }
    })
    const ticket = { ok: true, operation: initial, completion }
    tickets.set(record.id, ticket)
    return ticket
  }
  return {
    start, get, list, activeFor, activeResource,
    wait: (id) => tickets.get(id)?.completion ?? Promise.resolve({ operation: get(id) }),
    async dispose() {
      disposed = true
      await Promise.all([...tickets.values()].map((ticket) => ticket.completion))
    },
  }
}

/** Stop captures the fibers before EntryGroup.stop removes them from the loader. */
export async function disposeEntryTree(tree) {
  if (!tree) return
  const fibers = [...tree.entries()].map((entry) => entry.fiber).filter(Boolean)
  const errors = []
  try { await tree.root.stop() } catch (error) { errors.push(error) }
  const outcomes = await Promise.allSettled(fibers.map(async (fiber) => {
    const failures = []
    try { await fiber.dispose() } catch (error) { failures.push(error) }
    let lastTask
    while (fiber.inertia !== undefined && fiber.inertia !== lastTask) {
      lastTask = fiber.inertia
      try { await lastTask } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new Error(failures.map(messageOf).join('; '))
  }))
  for (const outcome of outcomes) if (outcome.status === 'rejected') errors.push(outcome.reason)
  if (errors.length) throw new Error(errors.map(messageOf).join('; '))
}

const externalResources = [
  /^@deepseek-ai\/dsh-mcp-client$/, /dsh-ego-browser/, /dsh-builtin-browser/,
  /dsh-see-now/, /dsh-taskboard/, /dsh-superagent/,
]

export class ModuleRuntime {
  constructor(ownerCtx, module) {
    this.ownerCtx = ownerCtx
    this.module = module
    this.id = module.id
    this.state = isResidentModule(module) ? State.Running : module.invalid ? State.Failed : State.NotLoaded
    this.error = module.error
    this.rows = []
    this.mountedAt = 0
  }

  async mount(deps, progress = noProgress) {
    if (isResidentModule(this.module)) return { ok: true, already: true, resident: true, state: this.state }
    if (this.scope && activeStates.has(this.state)) return { ok: true, already: true, state: this.state }
    if (this.scope) return { ok: false, error: `模块 ${this.id} 保留了未完成清理的作用域，请先卸载`, retained: true }
    if (this.module.isolation !== 'scope') return { ok: false, error: `模块 ${this.id} 不能在进程内挂载: ${this.module.isolation}` }
    const offenders = (this.module.rows ?? []).filter((row) => externalResources.some((pattern) => pattern.test(row.name)))
    if (offenders.length) {
      this.state = State.Failed
      this.error = `scope 模块含外部资源插件（应改为 isolation:"process"）：${offenders.map((row) => row.name).join(', ')}`
      return { ok: false, error: this.error }
    }

    progress.plan(['mount.scope', 'mount.resolve', 'mount.load', 'mount.ready', 'mount.audit'])
    this.state = State.Loading
    this.error = undefined
    let scope, tree, stopTree, prepared
    try {
      await progress.step('mount.scope', 'prepare', '创建隔离作用域和内存插件树', async () => {
        scope = deps.createScope(this.ownerCtx, { kind: 'module', id: this.id })
        const pluginRoot = join(this.module.dir, 'plugins')
        const exists = await stat(pluginRoot).then((entry) => entry.isDirectory(), () => false)
        const moduleCtx = exists ? scope.ctx.extend({ baseUrl: pathToFileURL(pluginRoot + '/').href }) : scope.ctx
        class MemTree extends deps.EntryTree { write() {} }
        tree = new MemTree(moduleCtx)
        let stopping
        stopTree = () => stopping ??= disposeEntryTree(tree)
        scope.ctx.effect(() => stopTree, 'module-layer.tree')
      })
      prepared = await progress.step('mount.resolve', 'resolve', '解析模块插件清单', async () =>
        await deps.prepareProfileEntries(tree.ctx ?? tree.context ?? scope.ctx, this.module.rows, (tree.ctx ?? tree.context ?? scope.ctx).baseUrl))
      await progress.step('mount.load', 'load', '加载模块插件清单', async () => await tree.root.update(prepared))
      await progress.step('mount.ready', 'start', '等待插件启动任务结束', async () => await tree.await())
      const audit = await progress.step('mount.audit', 'audit', '核验插件实际运行状态', async () => {
        const audit = await deps.auditRows(tree)
        this.rows = [...tree.entries()].map((entry) => ({
          id: entry.options.id, name: entry.options.name,
          state: entry.disabled ? 'disabled' : entry.fiber !== undefined ? 'active' : 'never-started',
        }))
        if (audit.failed.length) throw new Error(`挂载失败：\n${audit.failed.join('\n')}`)
        return audit
      })
      this.scope = scope
      this.tree = tree
      this.stopTree = stopTree
      this.pending = audit.pending
      this.mountedAt = Date.now()
      this.state = audit.pending.length ? State.Degraded : State.Running
      return { ok: true, state: this.state, rows: this.rows, pending: audit.pending }
    } catch (error) {
      this.error = messageOf(error)
      this.state = State.Unloading
      try { await progress.notice('rollback', '挂载失败，等待回滚清理结束') } catch { /* Cleanup still owns the resources if an observer fails. */ }
      const cleanupErrors = []
      try { await stopTree?.() } catch (error) { cleanupErrors.push(messageOf(error)) }
      try { await scope?.dispose() } catch (error) { cleanupErrors.push(messageOf(error)) }
      this.state = State.Failed
      if (cleanupErrors.length) {
        this.scope = scope
        this.tree = tree
        this.stopTree = stopTree
        this.error += `；回滚未完成: ${cleanupErrors.join('; ')}`
      } else {
        this.scope = this.tree = this.stopTree = undefined
        this.mountedAt = 0
      }
      return { ok: false, error: this.error, rows: this.rows, retained: cleanupErrors.length > 0 }
    }
  }

  async unmount(progress = noProgress) {
    if (isResidentModule(this.module)) return { ok: true, already: true, resident: true }
    if (!this.scope) {
      this.state = State.NotLoaded
      this.error = undefined
      this.rows = []
      this.pending = undefined
      this.mountedAt = 0
      return { ok: true, already: true }
    }
    progress.plan(['unmount.tree', 'unmount.scope', 'unmount.released'])
    this.state = State.Unloading
    try {
      const disposalErrors = []
      try { await progress.step('unmount.tree', 'quiesce', '停止插件并等待其释放资源', async () => await this.stopTree?.()) } catch (error) { disposalErrors.push(messageOf(error)) }
      try { await progress.step('unmount.scope', 'dispose', '等待隔离作用域释放结束', async () => await this.scope.dispose()) } catch (error) { disposalErrors.push(messageOf(error)) }
      if (disposalErrors.length) throw new Error(disposalErrors.join('; '))
      await progress.step('unmount.released', 'release', '清除已释放的模块运行时', async () => {
        this.scope = this.tree = this.stopTree = undefined
        this.rows = []
        this.pending = undefined
        this.error = undefined
        this.mountedAt = 0
        this.state = State.NotLoaded
      })
      return { ok: true }
    } catch (error) {
      // Disposal may already have removed some plugins. Retain the exact handles for
      // diagnosis/retry, but never claim that the partially disposed module is usable.
      this.state = State.Failed
      this.error = messageOf(error)
      return { ok: false, error: this.error, retained: true }
    }
  }

  describe() {
    const resident = isResidentModule(this.module)
    return {
      id: this.id, name: this.module.name, isolation: this.module.isolation,
      autostart: this.module.autostart === true, resident,
      state: resident ? State.Running : this.state,
      mounted: resident || this.scope !== undefined,
      available: resident || (this.scope !== undefined && activeStates.has(this.state)),
      error: this.error, rows: this.rows, pending: this.pending,
      mountedAt: this.mountedAt || undefined, port: this.module.port,
    }
  }
}

/** Registry entities are read only; assignment never implies a mounted runtime. */
export function buildAccessSnapshot({ modules = [], workspaces = [], assignments = new Map(), operations = [], revision = 0, ...extra }) {
  const owners = new Map()
  const ownedBy = (id) => [...(assignments.get(id) ?? [])]
  for (const [moduleId, ids] of assignments) for (const id of ids) {
    if (!owners.has(id)) owners.set(id, [])
    owners.get(id).push(moduleId)
  }
  const busyBy = new Map()
  for (const operation of operations) if (!operation.done && operation.status === 'running') {
    for (const id of operation.affectedModuleIds ?? [operation.moduleId]) busyBy.set(id, operation)
  }
  const described = modules.map((module) => {
    const resident = isResidentModule(module)
    const operation = busyBy.get(module.id)
    const listening = module.isolation === 'process' && module.listening === true
    const state = resident ? State.Running : module.isolation === 'process'
      ? (operation ? (operation.action === 'unmount' ? State.Unloading : State.Loading) : listening ? State.Running : State.NotLoaded)
      : module.state ?? State.NotLoaded
    const mounted = resident || (module.isolation === 'process' ? listening : module.mounted === true)
    return {
      ...module, state, mounted, resident,
      available: resident || (module.isolation === 'process' ? listening : mounted && activeStates.has(state)),
      busy: Boolean(operation), operationId: operation?.id,
      workspaceIds: ownedBy(module.id),
      sessionIds: [...new Set(workspaces.filter((workspace) => ownedBy(module.id).includes(workspace.workspaceId ?? workspace.id))
        .flatMap((workspace) => workspace.sessionIds ?? []))],
    }
  })
  const byId = new Map(described.map((module) => [module.id, module]))
  const access = workspaces.map((workspace) => {
    const workspaceId = workspace.workspaceId ?? workspace.id
    const moduleIds = owners.get(workspaceId) ?? []
    const busy = moduleIds.some((id) => busyBy.has(id))
    const available = moduleIds.some((id) => byId.get(id)?.available === true)
    const locked = busy || (moduleIds.length > 0 && !available)
    return {
      ...workspace, workspaceId, title: workspace.title, path: workspace.path,
      moduleIds, modules: moduleIds, sessionIds: [...(workspace.sessionIds ?? [])],
      sessionCount: (workspace.sessionIds ?? []).length,
      locked, busy,
      reason: busy ? 'module-busy' : moduleIds.length === 0 ? 'unassigned' : available ? 'module-available' : 'module-unavailable',
    }
  })
  return { ok: true, revision, ...extra, workspaces: access, operations, modules: described }
}

/** Serial publication preserves every lifecycle checkpoint, including the busy reservation. */
export function createSnapshotStream({ readSnapshot, pollIntervalMs = 2000, onError = () => {} }) {
  const clients = new Set()
  let revision = 0, fingerprint, latest, timer, disposed = false
  let tail = Promise.resolve()
  let queued
  const write = (client, snapshot) => {
    if (client.res.destroyed || client.res.writableEnded) { client.close(); return }
    if (client.revision === snapshot.revision) return
    try {
      client.res.write(`id: ${snapshot.revision}\nevent: message\ndata: ${JSON.stringify(snapshot)}\n\n`)
      client.revision = snapshot.revision
      if (client.res.writableLength > 1_000_000) { client.close(); client.res.destroy?.() }
    } catch { client.close() }
  }
  const refresh = () => {
    // Polling clients share the next publication instead of adding an
    // unbounded queue when registry reads take longer than the poll interval.
    if (queued) return queued
    const run = tail.then(async () => {
      queued = undefined
      if (disposed) return latest
      const snapshot = await readSnapshot()
      const nextFingerprint = JSON.stringify({ ...snapshot, revision: 0 })
      if (nextFingerprint !== fingerprint) {
        fingerprint = nextFingerprint
        latest = { ...snapshot, revision: ++revision }
      }
      for (const client of clients) write(client, latest)
      return latest
    })
    queued = run
    tail = run.catch(onError)
    return run
  }
  return {
    refresh,
    async connect(req, res) {
      if (disposed) { res.statusCode = 503; res.end(); return }
      res.statusCode = 200
      res.setHeader('content-type', 'text/event-stream; charset=utf-8')
      res.setHeader('cache-control', 'no-cache, no-transform')
      res.setHeader('connection', 'keep-alive')
      res.setHeader('x-accel-buffering', 'no')
      const client = { res, revision: undefined, close() {
        clients.delete(client)
        res.off?.('close', client.close)
        res.off?.('error', client.close)
        req.off?.('aborted', client.close)
        if (!clients.size && timer) { clearInterval(timer); timer = undefined }
      } }
      clients.add(client)
      res.once('close', client.close)
      res.once('error', client.close)
      req.once('aborted', client.close)
      // This samples real registry memberships and process listeners; it never advances progress.
      if (!timer && pollIntervalMs > 0) {
        timer = setInterval(() => { refresh().catch(onError) }, pollIntervalMs)
        timer.unref?.()
      }
      try { await refresh(); res.flushHeaders?.() } catch (error) { client.close(); res.destroy?.(); throw error }
    },
    dispose() {
      disposed = true
      clearInterval(timer)
      timer = undefined
      for (const client of [...clients]) { client.close(); client.res.end() }
    },
  }
}
