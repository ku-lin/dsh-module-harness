/**
 * dsh-module-layer — 模块层（运行时挂载 scope 模块）
 *
 * 做什么：把 modules/<id>/ 下的模块按需挂载进**当前进程**，切走时只改 scope 父链指针（不走卸载重挂）。
 *
 * Runtime module operations, workspace association and launch support.
 *
 * 暴露：
 *   POST /module-layer/operations   -> 202 { ok, operation }；同模块忙时 409 + operationId
 *   GET  /module-layer/operations   -> 单个 operation 或 latest-first operations
 *   GET  /module-layer/access       -> { ok, revision, workspaces, operations, modules }
 *   GET  /module-layer/events       -> SSE message（与 access 相同快照）
 *   GET  /module-layer/state        -> { modules, current, sessions }
 *   POST /module-layer/mount        -> { id } 挂载
 *   POST /module-layer/unmount      -> { id } 卸载
 *   POST /module-layer/switch       -> { id, sessionId? } 切模块（省略 sessionId = 全局）
 *   GET  /module-layer/tools        -> { global, scopes, sessions } 诊断视图
 *   GET  /module-layer/sessions     -> 每个会话绑到哪个模块
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { State, ModuleRuntime, isResidentModule, createOperationController, buildAccessSnapshot, createSnapshotStream } from './backend.mjs'
import { apply as registerWorkbench } from './workbench/index.js'
import { createLaunchRegistry } from './launch.mjs'
import { createModuleLayerService } from './module-layer-service.mjs'

export const name = 'module-layer'

/**
 * webServer 是硬依赖。**workspaceRegistry / storageDomain 不写进 inject**：
 * 它们由别的插件提供，若在这里声明成必需，那些插件没启时本插件会永远 pending
 * 而整个模块面板消失。一律运行时 `ctx.get(name)` 判空，缺了就降级（不显示工区）。
 */
export const inject = ['webServer']

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const ROUTE_STATE = '/module-layer/state'
const ROUTE_MOUNT = '/module-layer/mount'
const ROUTE_UNMOUNT = '/module-layer/unmount'
const ROUTE_SWITCH = '/module-layer/switch'
const ROUTE_TOOLS = '/module-layer/tools'
const ROUTE_SESSIONS = '/module-layer/sessions'
const ROUTE_WORKSPACES = '/module-layer/workspaces'
const ROUTE_ASSIGN = '/module-layer/assign'
const ROUTE_LISTING_SCOPE = '/module-layer/listing-scope'
const ROUTE_OPERATIONS = '/module-layer/operations'
const ROUTE_ACCESS = '/module-layer/access'
const ROUTE_EVENTS = '/module-layer/events'
const ROUTE_LAUNCH = '/module-layer/launch'

/**
 * 模块 ↔ 工作区归属域。
 *
 * 为什么单独开一个域，而不是往 workspace.json 里加字段：
 *   工作区注册表是别的插件的 schema（dsh-workspace 的 workspaceDomainSpec，带
 *   version + zod 校验）。往里塞自定义键会被它判为未知字段而在下次写入时丢掉，
 *   甚至让整个注册表校验失败。归属是**我们自己的**数据，必须独立存放。
 *
 * 多对多：一个工作区可属于多个模块（router 就跨多个工区），
 * 所以这里存的是"每个模块持有哪些 workspaceId"，而不是给工区打单一标签。
 */
const ASSIGN_DOMAIN = {
  // 域名必须匹配 /^[a-z][a-z0-9_]*$/（实测连字符被拒），所以用下划线。
  name: 'module_layer_assignment',
  version: 1,
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

const sendJson = (res, status, body) => {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(body))
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
      if (raw.length > 1_000_000) reject(new Error('body too large'))
    })
    req.on('end', () => {
      if (raw.trim() === '') return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (e) {
        reject(new Error(`invalid JSON body: ${e.message}`))
      }
    })
    req.on('error', reject)
  })

const isDir = async (p) => {
  try {
    return (await stat(p)).isDirectory()
  } catch {
    return false
  }
}

const isFile = async (p) => {
  try {
    return (await stat(p)).isFile()
  } catch {
    return false
  }
}

/**
 * 探一个本机端口是否有进程在监听。
 * 用 net.connect 而不是 HTTP：模块刚起来时 HTTP 路由可能还没注册完，
 * 但端口已经在 listen，用它判"进程活着"更准。
 */
const probePort = async (port, timeoutMs = 1200) => {
  if (typeof port !== 'number' || port <= 0) return false
  const net = await import('node:net')
  return await new Promise((resolvePromise) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    const done = (v) => { try { sock.destroy() } catch {}; resolvePromise(v) }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

/**
 * 跑一个 node 子进程并收集结果（用于 process 模块编排）。
 *
 * 不用 exec/execSync：它们会把 stdout 拼成字符串，遇到 CJK 路径与 PowerShell
 * 的编码来回会坏。这里显式拿 Buffer 再按 utf8 解，且限制输出长度。
 */
const runNode = (argv, options = {}) => new Promise((resolvePromise) => {
  const child = spawn(process.execPath, argv, {
    cwd: options.root ?? process.cwd(),
    env: { ...process.env, DSH_MODULE_ROOT: options.root ?? process.env.DSH_MODULE_ROOT ?? '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  const cap = 64 * 1024
  child.stdout?.on('data', (b) => { if (stdout.length < cap) stdout += b.toString('utf8') })
  child.stderr?.on('data', (b) => { if (stderr.length < cap) stderr += b.toString('utf8') })
  child.once('error', (e) => resolvePromise({ code: -1, stdout, stderr: stderr + String(e?.message ?? e) }))
  child.once('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }))
})

/**
 * 读 JSON。**必须剥 BOM**：Windows 上 PowerShell 的 `Set-Content -Encoding UTF8`
 * 会写 `EF BB BF`，而 `JSON.parse` 遇 BOM 直接抛。
 * 更关键的是：**解析失败必须报错，不能静默返回 undefined** ——
 * 否则一个坏文件会让整个模块从清单里"消失"，表现为"未知模块"，极难查。
 */
const readJson = async (p) => {
  let text
  try {
    text = await readFile(p, 'utf8')
  } catch {
    return undefined   // 文件不存在才算"没有"
  }
  // 剥 BOM
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${p}: JSON 解析失败 —— ${error.message}`)
  }
}

// ---------------------------------------------------------------------------
// 模块清单
// ---------------------------------------------------------------------------

/**
 * 从磁盘读模块清单。**module.json 是权威**，registry.json 只做排序/显示。
 * @param root -  绝对路径
 */
function processPortFor(meta) {
  const override = Number(process.env.MODULE_LAYER_PROCESS_TEST_PORT ?? '')
  return meta?.isolation === 'process' && meta?.id === 'ark' && Number.isInteger(override) && override >= 1024 && override <= 65535
    ? override : meta?.port
}

async function scanModules(root) {
  const modulesDir = join(root, 'modules')
  if (!(await isDir(modulesDir))) return { modules: [], errors: [`模块目录不存在: ${modulesDir}`] }

  const dirs = (await readdir(modulesDir)).sort()

  const modules = []
  const errors = []

  // registry.json 只做排序；坏了也不能拖垮整个清单
  let registry = { modules: [] }
  try {
    registry = (await readJson(join(root, 'shared', 'registry.json'))) ?? { modules: [] }
  } catch (error) {
    errors.push(`registry.json: ${error.message}`)
  }
  const orderOf = new Map(registry.modules.map((m, i) => [m.id, m.order ?? i * 10]))

  for (const dir of dirs) {
    if (!(await isDir(join(modulesDir, dir)))) continue

    // 解析失败必须让该模块"可见但坏掉"，不能让它从清单里消失。
    // 消失的后果：UI 上少一个模块 + 调用时报"未知模块"，而真正原因在坏文件里。
    let meta
    try {
      meta = await readJson(join(modulesDir, dir, 'module.json'))
    } catch (error) {
      errors.push(`${dir}: ${error.message}`)
      modules.push({
        id: dir, name: dir, isolation: 'invalid', desc: '',
        order: 999, dir: join(modulesDir, dir), rows: [],
        invalid: true, error: error.message,
      })
      continue
    }
    if (meta === undefined) {
      errors.push(`${dir}: module.json 缺失`)
      modules.push({
        id: dir, name: dir, isolation: 'invalid', desc: '',
        order: 999, dir: join(modulesDir, dir), rows: [],
        invalid: true, error: 'module.json 缺失',
      })
      continue
    }

    // scope 模块的行：优先 bundles.json；宿主（autostart）从 profile package.json 派生
    let rows = []
    try {
      const bundlesFile = join(modulesDir, dir, 'bundles.json')
      const bundles = await readJson(bundlesFile)
      if (bundles?.rows) {
        rows = bundles.rows
      } else if (meta.autostart === true) {
        const pkg = await readJson(join(modulesDir, dir, 'home', 'profiles', dir, 'package.json'))
        const names = pkg?.dsh?.profile?.bundles ?? []
        rows = names.map((n) => ({ id: n, name: n }))
      }
    } catch (error) {
      errors.push(`${dir}: ${error.message}`)
    }

    modules.push({
      id: meta.id ?? dir,
      name: meta.name ?? dir,
      isolation: meta.isolation,
      // autostart 必须带出来：宿主(plain) 是不可切换的模块，
      // 调用方靠这个字段排除它（漏了会把宿主当普通模块去挂，必然失败）。
      autostart: meta.autostart === true,
      desc: meta.desc ?? '',
      order: orderOf.get(meta.id ?? dir) ?? 999,
      port: processPortFor(meta),
      home: meta.home,
      dir: join(modulesDir, dir),
      rows,
      // 前端进程声明（可选）：由 launch.mjs 校验/启动；缺省 = 该模块没有可启动的前端。
      launch: meta.launch ?? null,
    })
  }

  modules.sort((a, b) => a.order - b.order)
  return { modules, errors }
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

export const apply = (ctx) => {
  if (process.env.MODULE_LAYER_WORKBENCH !== '0') registerWorkbench(ctx)
  const root = process.env.DSH_MODULE_ROOT && process.env.DSH_MODULE_ROOT.trim() !== ''
    ? resolve(process.env.DSH_MODULE_ROOT)
    : dirname(fileURLToPath(import.meta.url))

  ctx.logger?.info?.(`module-layer: root=${root}`)

  // 前端进程注册表：module.json 的 launch 块由它校验并拉起。
  // 与 isolation:"process" 是两条互不相干的通道，这里只碰自己 spawn 的 pid。
  const launches = createLaunchRegistry({ root, logger: ctx.logger ?? console })
  // 上次宿主被强杀时的残留：身份核对后清扫（异步，不阻塞插件激活）。
  void launches.sweep().catch((error) => ctx.logger?.warn?.(`module-layer: launch sweep ${errorText(error)}`))

  /**
   * 向持久化层发布"当前列举范围"。
   *
   * 为什么用服务而不是改 RPC：`session/list` 的请求体是保留的空对象，加字段要动
   * Typert 描述符表、前端、以及所有调用点；而"列举哪些项目目录"本来就是**进程内**
   * 的进程内状态，不需要穿过网络边界。持久化后端只要 `ctx.get('sessionListingScope', false)`
   * 拿不到就直接走原逻辑（已在其 list() 里按这个约定实现），所以：
   *   - 本服务不存在（未装模块层）→ 行为与上游完全一致
   *   - 本服务返回 projectKeys=undefined → 不裁剪
   *   - 只有真的算出范围时，listing 才只读那些项目目录
   *
   * 返回的是**每次现算**的 live 视图，不做缓存：归属、当前模块、工区路径都可能变，
   * 缓存会让"切了模块但列表还是旧的"。
   */
  const listingScopeService = {
    /** @returns {{projectKeys?: string[], reason: string}} */
    listingScope: () => {
      try {
        const r = listingScopeOf()
        // 只把确定的结果交出去；任何不确定都返回 undefined = 不裁剪。
        return Array.isArray(r.projectKeys) && r.projectKeys.length > 0
          ? { projectKeys: r.projectKeys, reason: r.reason }
          : { reason: r.reason ?? 'no-scope' }
      } catch (e) {
        return { reason: `scope-failed: ${String(e?.message ?? e)}` }
      }
    },
  }
  // 注册成 cordis 服务：`super(ctx,name)` 的等价物在这里用 provide。
  // 失败不能影响插件其余功能（服务名撞车/运行时不允许都只是"隔离不可用"）。
  try {
    ctx.provide?.('sessionListingScope', listingScopeService)
  } catch (e) {
    ctx.logger?.warn?.(`module-layer: sessionListingScope 未能发布 — ${String(e?.message ?? e)}`)
  }

  /** @type {Map<string, ModuleRuntime>} */
  const runtimes = new Map()
  let snapshotStream
  const operations = createOperationController({
    execute: (request, progress) => executeModuleOperation(request, progress),
    onChange: () => snapshotStream?.refresh(),
  })
  const latestLifecycle = () => [...new Map(operations.list().reverse().map((operation) => [operation.moduleId, operation])).values()]
  const errorText = (error) => error instanceof Error ? error.message : String(error)
  const operationError = (error, statusCode = 500, extra = {}) => Object.assign(new Error(error), { result: { ok: false, error, statusCode, ...extra } })
  const requireSuccess = (result) => {
    if (result?.ok === false) throw operationError(result.error ?? '模块操作失败', result.statusCode ?? 500, result)
    return result
  }

  // ── 模块 ↔ 工作区归属（多对多）
  //
  // 内存镜像：moduleId -> Set<workspaceId>。落盘在独立存储域，
  // 打开失败时退化为纯内存（功能可用但不持久），并在 state 里如实上报。
  /** @type {Map<string, Set<string>>} */
  const assignments = new Map()
  /** 存储域句柄；undefined = 未就绪或不可用。 */
  let assignTable
  let assignError
  /** 正在进行的打开操作（并发去重用）。 */
  let assignOpening

  /** 读一个模块的工区集合（总是返回新数组，调用方可随意改）。 */
  const workspacesOf = (moduleId) => [...(assignments.get(moduleId) ?? [])]

  /**
   * 每个模块的"默认工区"：切到该模块时进入哪一个。
   *
   * 为什么需要它：`uiWorkspace.startSession()` 的目标工区是
   *   `workspaceId ?? currentWorkspaceId ?? recent`
   * —— 全与"当前模块"无关。不给默认值的话，切完模块点"新会话"
   * 仍会落回上次用过的工区，模块隔离就只剩面板上的列表好看。
   * 约定：模块的首个工区就是默认（顺序即偏好，用户可以重排）。
   */
  const defaultWorkspaceOf = (moduleId) => workspacesOf(moduleId)[0]

  /** 反查：某工区被哪些模块持有（多对多的另一半）。 */
  const modulesOf = (workspaceId) => [...assignments.entries()]
    .filter(([, set]) => set.has(workspaceId))
    .map(([id]) => id)

  /**
   * 打开归属域并载入。
   *
   * 容忍缺失：`storageDomain` 由别的插件提供，没启时不该让整个模块层瘫掉 ——
   * 退化成内存态，写操作仍然"成功"但不持久，并在 state 里标 persistence:false。
   * 这是有意的：模块面板的可用性不该被一个存储后端绑死。
   */
  const ensureAssignments = async () => {
    if (assignTable !== undefined) return assignTable
    if (assignError !== undefined && assignError.startsWith('unavailable')) return undefined

    // 并发去重：多个路由/定时器可能同时首次调用。
    // 不加这层会并发 `sd.open()`，第二个必然抛
    // "domain 'module_layer_assignment' is already open"，
    // 于是 assignError 被写成一个假故障（实测 R8 就这么报出来的）。
    if (assignOpening !== undefined) return assignOpening
    assignOpening = openAssignments()
    try {
      return await assignOpening
    } finally {
      assignOpening = undefined
    }
  }

  /** 真正的打开逻辑，同一时刻只跑一次。 */
  const openAssignments = async () => {
    const sd = ctx.get('storageDomain')
    if (sd === undefined) {
      assignError = 'unavailable: storageDomain 服务缺失（归属暂不持久化）'
      return undefined
    }
    try {
      // 用 resolveDeps 暴露的加载器：本插件是 link: 安装，裸 import 解析不到。
      const deps = await resolveDeps()
      const { defineDomain, domainTable } = await deps.loadPackage('@deepseek-ai/dsh-storage-domain')
      const zmod = await deps.loadPackage('zod')
      const z = zmod.z ?? zmod.default
      const spec = defineDomain({
        ...ASSIGN_DOMAIN,
        tables: {
          // 每条记录 = 一个模块持有的工区列表
          modules: domainTable(z.object({
            workspaceIds: z.array(z.string()),
          })),
        },
      })
      const domain = await sd.open(spec)
      ctx.effect(() => () => domain.close?.(), 'module-layer: assignment domain close')
      assignTable = domain.table('modules')

      // 载入已存数据
      for (const [moduleId, rec] of assignTable.entries()) {
        // __current__ 是保存"当前模块"的哨兵记录，不是真实模块的归属，
        // 不能塞进 assignments（否则它会变成一个幽灵模块）。
        if (moduleId === CURRENT_KEY) {
          const saved = Array.isArray(rec.workspaceIds) ? rec.workspaceIds[0] : ''
          if (typeof saved === 'string') currentModuleId = saved
          continue
        }
        // __filter__ 同样是指令性记录，不是模块归属
        if (moduleId === FILTER_KEY) {
          sidebarFilter = rec.workspaceIds?.[0] === 'on'
          continue
        }
        assignments.set(moduleId, new Set(rec.workspaceIds ?? []))
      }
      assignError = undefined
      return assignTable
    } catch (e) {
      assignError = `open-failed: ${e?.message ?? e}`
      ctx.logger?.warn?.(`module-layer: 归属域打开失败，退化为内存态 — ${assignError}`)
      return undefined
    }
  }

  /**
   * 侧栏工作区过滤开关（**默认关**）。
   *
   * 用户要求：opt-in，绝不让用户自己的工作区凭空消失。
   * 开关存进同一个归属域（key `__filter__`），跨重启保持。
   * 关闭时侧栏列出全部工区；开启时只列出当前模块的工区
   * ——但仍会保留"有会话的工区"，避免会话掉进未分组。
   */
  let sidebarFilter = false
  const FILTER_KEY = '__filter__'

  const setSidebarFilter = async (on) => {
    sidebarFilter = on === true
    const table = await ensureAssignments()
    if (table === undefined) return { persisted: false, reason: assignError }
    try {
      if (sidebarFilter) await table.put(FILTER_KEY, { workspaceIds: ['on'] })
      else await table.delete(FILTER_KEY)
      return { persisted: true }
    } catch (e) {
      return { persisted: false, reason: String(e?.message ?? e) }
    }
  }

  /**
   * 设定当前模块并落盘（重启后仍记得）。
   *
   * 复用归属表：把模块名塞进 __current__ 那条记录的 workspaceIds[0]。
   * 这样不必再开一个存储域，也不必改 spec（加表会改 version、要迁移）。
   */
  const setCurrentModule = async (moduleId) => {
    currentModuleId = moduleId
    const table = await ensureAssignments()
    if (table === undefined) return { persisted: false, reason: assignError }
    try {
      if (moduleId === '') await table.delete(CURRENT_KEY)
      else await table.put(CURRENT_KEY, { workspaceIds: [moduleId] })
      return { persisted: true }
    } catch (e) {
      return { persisted: false, reason: String(e?.message ?? e) }
    }
  }

  /** 持久化一个模块的工区集合。 */
  const persistAssignments = async (moduleId) => {
    const table = await ensureAssignments()
    if (table === undefined) return { persisted: false, reason: assignError }
    try {
      // 方法名是 `put(key, value)`，且返回 Promise —— 必须 await，
      // 否则写入排队丢失，返回时看起来"成功"但磁盘上没有。
      // （KvTable 没有 set；domain.global 那个才有 set(value)。）
      await table.put(moduleId, { workspaceIds: workspacesOf(moduleId) })
      return { persisted: true }
    } catch (e) {
      return { persisted: false, reason: String(e?.message ?? e) }
    }
  }

  /**
   * 设置某模块的工区集合（整份替换）。
   *
   * 多对多：允许同一 workspaceId 出现在多个模块下，**不去重也不抢占**。
   * 这正是 router 那种"跨多个工区"的模块需要的语义。
   */
  const setModuleWorkspaces = async (moduleId, workspaceIds) => {
    await ensureAssignments()
    const clean = [...new Set(workspaceIds.filter((x) => typeof x === 'string' && x !== ''))]
    if (clean.length === 0) assignments.delete(moduleId)
    else assignments.set(moduleId, new Set(clean))

    // 清空时要真的删记录，否则磁盘上留一条空数组，重开后又"存在"了。
    let r
    if (clean.length === 0) {
      const table = await ensureAssignments()
      if (table === undefined) {
        r = { persisted: false, reason: assignError }
      } else {
        try {
          await table.delete(moduleId)
          r = { persisted: true }
        } catch (e) {
          r = { persisted: false, reason: String(e?.message ?? e) }
        }
      }
    } else {
      r = await persistAssignments(moduleId)
    }
    await snapshotStream?.refresh()
    return { moduleId, workspaceIds: clean, ...r }
  }

  /** 增删单个工区归属（便于 UI 点选）。 */
  const toggleAssignment = async (moduleId, workspaceId, on) => {
    await ensureAssignments()
    const set = new Set(assignments.get(moduleId) ?? [])
    if (on) set.add(workspaceId)
    else set.delete(workspaceId)
    return await setModuleWorkspaces(moduleId, [...set])
  }

  /** 列出全部工区（来自 workspaceRegistry；缺失时返回空并说明）。 */
  const listWorkspaces = () => {
    const reg = ctx.get('workspaceRegistry')
    if (reg === undefined) {
      return { available: false, reason: 'workspaceRegistry 服务缺失', workspaces: [] }
    }
    try {
      // 字段名是 `id`（Workspace 实体），不是 workspaceId。
      // workspaceId 是 controller 的 WorkspaceView 那层才有的名字，registry.list()
      // 返回的是实体，用 id。
      const all = reg.list().map((w) => ({
        workspaceId: w.id,
        title: w.title,
        path: w.path,
        sessionIds: Array.isArray(w.sessionIds) ? [...w.sessionIds] : [],
        sessionCount: Array.isArray(w.sessionIds) ? w.sessionIds.length : 0,
        moduleIds: modulesOf(w.id),
        modules: modulesOf(w.id),
      }))
      return { available: true, workspaces: all }
    } catch (e) {
      return { available: false, reason: String(e?.message ?? e), workspaces: [] }
    }
  }

  // 按需挂载一个模块（供 moduleLayer.ensureWorkspaceLoaded 使用）。
  // 延迟引用 resolveDeps/runtimeOf：它们在 apply 后面才初始化，但这里只会在请求到来后调用。
  const mountModule = async (id) => {
    // 与面板/路由的挂载共用同一把 operations 锁：已有挂载在跑就等它，不另起一份。
    const active = operations.activeFor?.(id)
    if (active !== undefined) {
      try { await operations.wait(active.id) } catch {}
      const after = await runtimeOf(id)
      if (after !== undefined && after.scope !== undefined) return
    }
    const deps = await resolveDeps()
    const rt = await runtimeOf(id)
    if (rt === undefined) throw new Error(`unknown module ${id}`)
    if (isResidentModule(rt.module)) return
    const described = rt.describe()
    if (rt.scope !== undefined && (described.state === 'running' || described.state === 'degraded')) return
    ctx.logger?.info?.(`module-layer: auto-mount ${id}`)
    const result = await rt.mount(deps)
    if (result?.ok !== true) throw new Error(result?.error ?? `mount ${id} failed`)
    void snapshotStream?.refresh?.()
  }

  // 宿主内只读服务 + 受控挂载（不注册路由、不改任何现有路由返回）：
  //   ctx.get('moduleLayer').states()
  //   ctx.get('moduleLayer').stateOfWorkspace(workspaceId)
  //   ctx.get('moduleLayer').ensureWorkspaceLoaded(workspaceId, { timeoutMs })
  // 供 Router 等插件判断「某工区所属模块是否已加载」，并在 gate 拒绝时按需挂载。
  let moduleLayerService
  try {
    moduleLayerService = createModuleLayerService({
      root,
      scanModules,
      runtimes,
      probePort,
      ensureAssignments,
      modulesOf,
      listWorkspaces,
      isResidentModule,
      mountModule,
    })
    ctx.provide('moduleLayer', moduleLayerService)
  } catch (error) {
    ctx.logger?.warn?.(`module-layer: moduleLayer 服务未提供（降级）: ${errorText(error)}`)
  }

  // 打开/进入会话即后台预挂载该工区缺失的 scope 模块；失败只记日志，不挡用户。
  ctx.effect(() => {
    const onCreated = ({ agent }) => {
      void (async () => {
        try {
          if (moduleLayerService === undefined) return
          const registry = ctx.get('workspaceRegistry')
          if (registry === undefined) return
          const cwd = agent?.session?.header?.cwd
          if (typeof cwd !== 'string') return
          const workspace = (registry.list?.() ?? []).find((item) => String(item.path).toLowerCase() === cwd.toLowerCase())
          if (workspace === undefined) return
          const result = await moduleLayerService.ensureWorkspaceLoaded(workspace.id, { timeoutMs: 10_000 })
          if (result.mounted?.length > 0) ctx.logger?.info?.(`module-layer: preloaded ${result.mounted.join(',')} for ${workspace.id} in ${result.elapsedMs}ms`)
          else if (result.error !== undefined) ctx.logger?.warn?.(`module-layer: preload ${workspace.id}: ${result.error}`)
        } catch (error) {
          ctx.logger?.warn?.(`module-layer: preload failed: ${errorText(error)}`)
        }
      })()
    }
    ctx.on('agent/created', onCreated)
    return () => { try { ctx.off?.('agent/created', onCreated) } catch {} }
  }, 'module-layer: preload workspace modules on agent/created')

  // 启动后「可用性预挂载」带退避重试：真实宿主在 800ms 时 workspaceRegistry / assignments
  // 可能还没就绪（listWorkspaces 返回空或不可用），所以再试 3s、8s。每次尝试前都 await ensureAssignments()。
  // 只处理没有任何归属模块在运行的工区；失败只记日志，不挡用户。
  ctx.effect(() => {
    const delays = [800, 3000, 8000, 15000]
    const timers = []
    let done = false
    const attempt = async (index) => {
      if (done) return
      const label = `attempt ${index + 1}/${delays.length}`
      try {
        if (moduleLayerService === undefined) {
          ctx.logger?.warn?.(`module-layer: startup-preload ${label}: service unavailable`)
          return
        }
        await ensureAssignments()
        const listed = listWorkspaces()
        const workspaces = listed.workspaces ?? []
        if (listed.available !== true || workspaces.length === 0) {
          ctx.logger?.info?.(`module-layer: startup-preload ${label}: workspaces not ready (available=${String(listed.available)}, count=${workspaces.length})`)
          return
        }
        let mounted = 0
        let assigned = 0
        for (const workspace of workspaces) {
          const ids = modulesOf(workspace.workspaceId)
          if (ids.length === 0) continue
          assigned += 1
          const states = await moduleLayerService.states()
          if (ids.some((id) => states[id]?.state === 'running' || states[id]?.state === 'degraded')) continue
          const result = await moduleLayerService.ensureWorkspaceLoaded(workspace.workspaceId, { timeoutMs: 10_000 })
          if (result.mounted?.length > 0) {
            mounted += result.mounted.length
            ctx.logger?.info?.(`module-layer: startup-preload ${result.mounted.join(',')} for ${workspace.workspaceId} in ${result.elapsedMs}ms`)
          } else if (result.error !== undefined) {
            ctx.logger?.warn?.(`module-layer: startup-preload ${workspace.workspaceId}: ${result.error}`)
          }
        }
        // assignments 还没就绪时 modulesOf 全为空：不要把它当成“处理完了”，留给下一次重试。
        if (assigned === 0) {
          ctx.logger?.info?.(`module-layer: startup-preload ${label}: assignments not ready (workspaces=${workspaces.length}, assigned=0)`)
          return
        }
        done = true
        ctx.logger?.info?.(`module-layer: startup-preload ${label}: done, mounted=${mounted}`)
      } catch (error) {
        ctx.logger?.warn?.(`module-layer: startup-preload ${label} failed: ${errorText(error)}`)
      }
    }
    for (const [index, delay] of delays.entries()) {
      timers.push(setTimeout(() => { void attempt(index) }, delay))
    }
    return () => {
      done = true
      for (const timer of timers) clearTimeout(timer)
    }
  }, 'module-layer: startup preload for module-unavailable workspaces (retry)')

  /**
   * 把一个工区路径算成持久化层的项目目录名（projectKey）。
   *
   * 为什么重复后端这一小段：后端 `projectKey` 没有导出，而它对 '/'、'\\'、':'
   * 是"连续分隔符只写一个 '-'"，其余非 [A-Za-z0-9._-] 的 UTF-16 单元写成
   * `~XXXX`（大写、padStart 4），最后包成 `--…--` 并截断 251。
   * 这段必须与后端逐字符一致，否则查不到目录（表现为"隔离后一个会话都没有"）。
   * 实测入口：dsh-session-persistence-jsonl/lib/index.js 的 projectKey()。
   */
  const projectKeyOf = (cwd) => {
    if (typeof cwd !== 'string' || cwd === '') return undefined
    let readable = ''
    let separatorRun = false
    for (let i = 0; i < cwd.length; i++) {
      const code = cwd.charCodeAt(i)
      const ch = String.fromCharCode(code)
      if (ch === '/' || ch === '\\' || ch === ':') {
        if (!separatorRun) readable += '-'
        separatorRun = true
      } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
        readable += ch
        separatorRun = false
      } else {
        readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
        separatorRun = false
      }
    }
    return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
  }

  /**
   * 当前模块应该"只列哪些会话目录"。
   *
   * 返回 { projectKeys, reason }：
   *   - projectKeys 为 undefined 表示**不裁剪**（与不隔离完全一致，这是默认）。
   *   - 只在能证明"这批 key 覆盖了该模块全部工区"时才返回数组，任何一条不确定
   *     都退回 undefined —— 宁可多列，不能把用户的历史列没了。
   *
   * 三条退回条件（与侧栏过滤的守卫同源）：
   *   ① 没有当前模块 / 该模块没有归属工区 → 不裁剪
   *   ② 注册表不可用 → 不裁剪
   *   ③ 某个归属工区找不到注册表实体、或路径算不出 key → 不裁剪
   *      （少算一个工区就等于把它的会话藏起来）
   */
  const listingScopeOf = () => {
    const moduleId = currentModuleId
    if (moduleId === '') return { projectKeys: undefined, reason: 'no-current-module' }
    const owned = workspacesOf(moduleId)
    if (owned.length === 0) return { projectKeys: undefined, reason: 'module-owns-no-workspace' }

    const reg = ctx.get('workspaceRegistry')
    if (reg === undefined) return { projectKeys: undefined, reason: 'registry-unavailable' }

    let entities
    try {
      entities = reg.list()
    } catch (e) {
      return { projectKeys: undefined, reason: `registry-list-failed: ${String(e?.message ?? e)}` }
    }
    const byId = new Map(entities.map((w) => [w.id, w]))

    const keys = new Set()
    const unresolved = []
    for (const workspaceId of owned) {
      const ws = byId.get(workspaceId)
      if (ws === undefined) { unresolved.push(workspaceId); continue }
      const key = projectKeyOf(typeof ws.path === 'string' ? ws.path.replace(/\\/g, '/') : undefined)
      if (key === undefined) { unresolved.push(workspaceId); continue }
      keys.add(key)
    }
    // 任何一条解析不出来就整体退回：少一个工区 = 那个工区的会话被藏起来。
    if (unresolved.length > 0) {
      return { projectKeys: undefined, reason: `unresolved-workspaces: ${unresolved.length}` }
    }
    return { projectKeys: [...keys], reason: 'ok', moduleId, workspaceCount: owned.length }
  }

  /**
   * 只读地报告"当前隔离会读哪些目录、省掉多少"。
   *
   * 为什么单独一个路由而不是把它塞进 /workspaces：前端要能在切换模块后立刻
   * 用这份结果去理解"我正在看的是哪个范围"，而 /workspaces 的响应同时承担
   * 归属编辑，语义混在一起会让"加载范围"这件事变得不可解释。
   *
   * 只读、不落盘、不改任何状态；projectKeys 为 undefined 就是"不裁剪"。
   */
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_LISTING_SCOPE,
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET') return sendJson(res, 405, { errors: ['GET only'] })
            await ensureAssignments()
            const scope = listingScopeOf()
            return sendJson(res, 200, {
              current: currentModuleId,
              // undefined = 不裁剪（前端据此显示"全部工作区"）
              projectKeys: scope.projectKeys,
              reason: scope.reason,
              workspaceCount: scope.workspaceCount ?? 0,
              // 供前端显示"正在加载什么"：裁剪时说明范围，不裁剪时说明为什么没裁
              scoped: Array.isArray(scope.projectKeys),
            })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: listing scope route',
  )

  /**
   * preset generation → 模块的绑定：generationKey -> { binding, moduleId }。
   *
   * 为什么绑在 generation 而不是会话上（实测结论，别改回去）：
   *   preset-registry 的 `bind()` 已经用 `bindScopeParent(sessionKey, generationKey)`
   *   占掉会话 key 唯一的 parent 槽位，再绑会抛 "scope key is already bound to a parent"。
   *   而它的 bindings 是私有 WeakMap，拿不到那个 binding 句柄。
   *
   *   所以模块只能插在 generation **之上**：
   *     sessionKey → generationKey → moduleKey
   *   会话隔着 generation 继承模块能力，切换 generation 的 parent 即可生效（实测）。
   *
   * 代价（必须让用户知道）：同一个 generation 上的所有会话共享一个模块，
   * 无法"S 会话在 ctf、T 会话在 ark"。要独立就只能每模块一份 generation。
   */
  const generationBindings = new Map()

  /**
   * "当前模块"：新 generation 默认挂它。空串表示不挂（纯朴素）。
   *
   * 必须**持久化**：它是内存变量时，3081 一重启就丢成空串，
   * "切到某模块后用它的工区"这个前提当场失效（实测重启后 current=''）。
   * 存进同一个归属域的一条特殊记录，复用已有的打开/写盘路径。
   */
  let currentModuleId = ''
  /** 归属域里存当前模块用的 key（不与任何 moduleId 撞，因为域名键是模块 id）。 */
  const CURRENT_KEY = '__current__'

  /** 没有 agents 服务时的退化绑定（诊断用）。 */
  let fallbackBinding
  let fallbackScope
  let fallbackModuleId
  let fallbackTarget

  /**
   * 把某个 generation scope 挂到模块。幂等：已绑则 rebind。
   * @param genKey - generation 的 scope key
   * @param moduleId - 目标模块
   */
  const bindGeneration = (genKey, moduleId, deps, rt) => {
    const existing = generationBindings.get(genKey)
    const parent = deps.scopeParentOf(genKey)
    // Resident plain restores the host parent; it never duplicates the host profile.
    const targetKey = isResidentModule(rt.module) ? existing?.originalParent : deps.scopeOf(rt.scope.ctx)
    if (existing !== undefined) {
      existing.binding.rebind(targetKey)
      existing.moduleId = moduleId
      existing.targetKey = targetKey
      return { moduleId, rebound: true }
    }
    if (parent !== undefined) return { moduleId, skipped: true, note: '该 generation 已被别的父级占用' }
    const binding = deps.bindScopeParent(genKey, targetKey)
    generationBindings.set(genKey, { binding, moduleId, originalParent: parent, targetKey })
    return { moduleId, freshlyBound: true }
  }

  /**
   * 找到当前所有 preset generation 的 scope key。
   * agentPresets 不暴露 generation 列表，只能从活会话反推：
   * 会话链是 [sessionKey, generationKey, ...]，取第二段即 generation。
   */
  const currentGenerations = async () => {
    const agents = ctx.get('agents')
    if (agents === undefined) return []
    const deps = await resolveDeps()
    const out = new Map()  // genKey -> sessionIds[]
    for (const a of agents.list()) {
      const key = deps.scopeOf(a.ctx)
      if (key === undefined) continue
      const chain = deps.scopeChainOf(key)
      // chain[0] = session 自己，chain[1] = generation（若有）
      const gen = chain[1]
      if (gen === undefined) continue
      if (!out.has(gen)) out.set(gen, [])
      out.get(gen).push(a.id)
    }
    return [...out.entries()]
  }

  let depsPromise

  /** 记录 dsh-scope 的解析过程，供 /tools 诊断。 */
  let loadTrace = { chosen: '(not resolved yet)', tried: [], result: 'unknown' }

  /**
   * 惰性解析运行时依赖。**不能**在 apply 顶层 await 这些 import：
   * 它们由宿主 loader 统一提供，顶层 await 会和 Host 的激活顺序打架。
   *
   * 关键：本插件以 `link:` 装进 profile，**自己的目录下没有 node_modules**，
   * 裸 `import('@deepseek-ai/...')` 会从 link 源目录解析并失败。
   * 而 `@deepseek-ai/*` 也不在 `profiles/<p>/node_modules`，它们在 DSH 安装根
   * （`\node_modules`）。所以必须沿真实目录向上找。
   */
  const resolveDeps = async () => {
    depsPromise ??= (async () => {
      /**
       * 最关键的一步：**必须复用宿主已加载的那份 `dsh-scope` 实例**。
       *
       * 本机存在两份（实测 `Get-ChildItem -Filter dsh-scope` 可复现）：
       *   - profile 侧 pnpm：profiles/plain/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-scope
       *   - 安装根：        \node_modules\@deepseek-ai\dsh-scope
       * 宿主的 tools / agent 用 profile 那份。若我 import 到根那份，
       * `bindScopeParent` 写进的是**另一个** `scopeParents` WeakMap：
       * 链在我这份看来是通的、模块 layer 也在、key 也"在链里"，
       * 但 `tools.view()` 用宿主那份查链 → 查不到模块 → 工具永远不出现。
       * 症状极误导：每个诊断项都"正确"，功能就是不生效。
       *
       * 解法见下方 loadScopeModule()：路径猜测会输，只有行为能验。
       */

      // 解析顺序**必须**是 profile 优先：宿主的 tools/agent 用 profile 侧那份
      // `dsh-scope`。若先命中安装根那份，`bindScopeParent` 写进另一个
      // `scopeParents` WeakMap，功能静默失效（`probeShared()` 报 DIVERGED）。
      //
      // 注意：不能依赖 DSH_PROFILE —— 宿主未必把它导出到 process.env
      // （实测 DSH_PROFILE=web 而真实 profile 是 plain），所以把 profiles/ 下
      // 每个子目录都当候选，靠行为验证挑出正确的那份。
      const anchors = []
      const home = process.env.DSH_HOME?.trim() ? process.env.DSH_HOME : undefined
      if (home !== undefined) {
        anchors.push(join(home, 'profiles', process.env.DSH_PROFILE ?? 'plain'))
        // 兜底：枚举所有 profile（含 web/plain 等），让行为验证来选
        try {
          for (const name of await readdir(join(home, 'profiles'))) {
            anchors.push(join(home, 'profiles', name))
          }
        } catch {
          // profiles/ 读不到就只用手上的
        }
      }
      anchors.push(root)
      anchors.push(join(fileURLToPath(new URL('.', import.meta.url)), '..'))

      const candidatesFor = (spec) => {
        const out = []
        for (const anchor of anchors) {
          let dir = anchor
          for (let hop = 0; hop < 8; hop += 1) {
            out.push(join(dir, 'node_modules', spec))
            out.push(join(dir, 'node_modules', '.pnpm', 'node_modules', spec))
            const parent = dirname(dir)
            if (parent === dir) break
            dir = parent
          }
        }
        return out
      }

      // 记录解析用的 anchors，便于诊断"为什么没扫到 profile"
      loadTrace = { ...loadTrace, anchors: [...anchors] }

      const loadFrom = async (base) => {
        try {
          const pkg = JSON.parse(await readFile(join(base, 'package.json'), 'utf8'))
          const ex = pkg.exports?.['.']
          const rel = (typeof ex === 'string' ? ex : ex?.default) ?? pkg.main ?? 'index.js'
          return await import(pathToFileURL(join(base, rel)).href)
        } catch {
          return undefined
        }
      }

      /** 普通包（无多实例风险）按路径顺序取第一个能加载的。 */
      const loadFirst = async (spec) => {
        const seen = new Set()
        for (const base of candidatesFor(spec)) {
          if (seen.has(base)) continue
          seen.add(base)
          const mod = await loadFrom(base)
          if (mod !== undefined) return mod
        }
        return await import(spec)
      }

      /**
       * 逐个候选加载，用行为验证它是不是宿主那一份。
       * 同名包装两份时路径猜测会输，只有行为能验：
       * 用候选的 createScope 造一个 key，让**宿主的** layers.chainLayers 去读。
       */
      const loadScopeModule = async () => {
        const tried = []
        const seen = new Set()
        const loaded = []

        // 先把**所有**候选都加载出来，再挑 —— 不能边扫边 fallback，
        // 否则安装根那份会先落到 fallback 里，把 profile 那份挤掉。
        for (const base of candidatesFor('@deepseek-ai/dsh-scope')) {
          if (seen.has(base)) continue
          seen.add(base)
          const mod = await loadFrom(base)
          if (mod === undefined) {
            tried.push(`${base} -> MISS`)
            continue
          }
          tried.push(`${base} -> ok`)
          loaded.push({ base, mod })
        }

        if (loaded.length === 0) {
          loadTrace = { ...loadTrace, chosen: '(bare)', tried, result: 'bare-import' }
          return await import('@deepseek-ai/dsh-scope')
        }

        // 只有一个候选：没得选
        if (loaded.length === 1) {
          loadTrace = { ...loadTrace, chosen: loaded[0].base, tried, result: 'single-candidate' }
          return loaded[0].mod
        }

        // 多个候选：用 `instanceof` 挑出宿主用的那一份。
        // 不要用"probe key 在不在链里"判 —— createScope 不建 parent，
        // 那样对任何一份都返回空，永远选错（假阴性）。
        const lay = ctx.get('tools')?.layers
        if (lay !== undefined) {
          for (const { base, mod } of loaded) {
            try {
              if (mod.ScopedLayers !== undefined && lay instanceof mod.ScopedLayers) {
                tried.push(`CHOSE ${base} (instanceof)`)
                loadTrace = { ...loadTrace, chosen: base, tried, result: 'shared' }
                return mod
              }
            } catch (e) {
              tried.push(`${base} instanceof-throw: ${e?.message ?? e}`)
            }
          }
          tried.push('没有任何候选与宿主 layers 同类')
        } else {
          tried.push('tools.layers 不可用，无法判定')
        }

        // 都不匹配：取第一个（功能会失效，但 loadTrace 会说明原因）
        loadTrace = { ...loadTrace, chosen: loaded[0].base, tried, result: 'DIVERGED-fallback' }
        return loaded[0].mod
      }

      const [{ EntryTree }, scopeMod] = await Promise.all([
        loadFirst('@deepseek-ai/cordis-plugin-loader'),
        loadScopeModule(),
      ])
      const appBoot = await loadFirst('@deepseek-ai/dsh-app-boot')

      const {
        createScope, scopeOf, bindScopeParent, ScopedLayers, NamedEntries,
        scopeChainOf, scopeParentOf,
      } = scopeMod

      /**
       * 自检：我这份 dsh-scope 与宿主是否同一实例。
       *
       * 判据用 `instanceof`（跨双份会 false），**不要**再拿"probe key 在不在链里"当判据：
       * `createScope(ctx)` 只造 key、不建 parent 关系，`chainLayers(newKey)` 天然返回空，
       * 那样无论是否同源都判 DIVERGED —— 我自己踩过这个坑（假阴性，误导了整轮排查）。
       */
      const probeShared = () => {
        try {
          const lay = ctx.get('tools')?.layers
          if (lay === undefined) return 'no-tools'
          return lay instanceof ScopedLayers ? 'shared' : 'DIVERGED'
        } catch (e) {
          return `probe-failed: ${e?.message ?? e}`
        }
      }

      /**
       * 宿主 layers 的**原型链**能告诉我们它来自哪个文件：
       * 取 chainLayers 的源码首行（含 import 路径线索）与 constructor 名。
       * 这是唯一能从运行中的对象反推模块身份的办法。
       */
      const hostLayersInfo = () => {
        try {
          const lay = ctx.get('tools')?.layers
          if (lay === undefined) return { error: 'no-tools' }
          const proto = Object.getPrototypeOf(lay)
          const fn = proto.chainLayers ?? proto.merge
          return {
            ctor: lay.constructor?.name,
            hasChainLayers: typeof proto.chainLayers === 'function',
            hasPeek: typeof proto.peek === 'function',
            sameAsMine: lay instanceof ScopedLayers,
            srcHead: typeof fn === 'function' ? String(fn).slice(0, 120) : null,
          }
        } catch (e) {
          return { error: String(e?.message ?? e) }
        }
      }

      // auditRows 在 preset-registry 里是内部函数，没有公开导出；这里实现等价逻辑。
      const auditRows = async (tree) => {
        await tree.await()
        const failed = []
        const pending = []
        for (const entry of tree.entries()) {
          if (entry.disabled) continue
          const fiber = entry.fiber
          if (fiber === undefined) {
            failed.push(`${entry.options.id} (${entry.options.name}): never started`)
            continue
          }
          try {
            await fiber.await()
          } catch (error) {
            failed.push(`${entry.options.id} (${entry.options.name}): ${error?.message ?? error}`)
            continue
          }
          const missing = Object.keys(fiber.inject).filter((n) => fiber.ctx.get(n) === undefined)
          if (missing.length > 0) {
            pending.push(`${entry.options.id} (${entry.options.name}): waiting for ${missing.join(', ')}`)
          }
        }
        return { failed, pending }
      }

      return {
        EntryTree,
        createScope,
        scopeOf,
        bindScopeParent,
        scopeChainOf,
        scopeParentOf,
        ScopedLayers,
        NamedEntries,
        prepareProfileEntries: appBoot.prepareProfileEntries,
        auditRows,
        probeShared,
        hostLayersInfo,
        // 暴露给 ensureAssignments 用：link: 安装下裸 import 解析不到，
        // 必须走这套"沿真实目录向上找 node_modules"的逻辑。
        loadPackage: loadFirst,
      }
    })()
    const pending = depsPromise
    try { return await pending } catch (error) {
      if (depsPromise === pending) depsPromise = undefined
      throw error
    }
  }

  const runtimeOf = async (id) => {
    if (runtimes.has(id)) return runtimes.get(id)
    const { modules } = await scanModules(root)
    const mod = modules.find((m) => m.id === id)
    if (mod === undefined) return undefined
    if (runtimes.has(id)) return runtimes.get(id)
    const rt = new ModuleRuntime(ctx, mod)
    runtimes.set(id, rt)
    return rt
  }

  const moduleQuery = (req, key) => {
    const value = req.query?.[key] ?? new URL(req.url ?? '/', 'http://localhost').searchParams.get(key)
    return typeof value === 'string' ? value.trim() : ''
  }

  const startModuleOperation = (moduleId, action) => operations.start({
    moduleId, action,
    // A switch changes shared generation parents. Lock their outgoing owners too.
    affectedModuleIds: action === 'switch'
      ? [...new Set([currentModuleId, fallbackModuleId, ...[...generationBindings.values()].map((binding) => binding.moduleId)].filter(Boolean))]
      : [],
    resources: action === 'switch' || (action === 'unmount' && (
      fallbackModuleId === moduleId || [...generationBindings.values()].some((binding) => binding.moduleId === moduleId)))
      ? ['generation-bindings'] : [],
  })

  const rejectOperation = (res, ticket) => sendJson(res, ticket.statusCode, {
    ok: false, error: ticket.error, errors: [ticket.error], busy: ticket.statusCode === 409,
    operationId: ticket.operationId, existingOperationId: ticket.operationId, operation: ticket.operation,
  })

  // Diagnostic/automatic users use the same reservation instead of a second mount path.
  const mountForUse = async (id) => {
    const active = operations.activeFor(id)
    if (active) {
      const finished = await operations.wait(active.id)
      if (finished.operation?.status === 'failed') throw new Error(finished.operation.error)
      if (active.action === 'unmount') throw new Error(`模块 ${id} 正在卸载，请在卸载后显式挂载`)
    }
    const rt = await runtimeOf(id)
    if (!rt) throw new Error(`未知模块: ${id}`)
    if (rt.describe().available) return rt
    const ticket = startModuleOperation(id, 'mount')
    if (!ticket.ok) throw new Error(`${ticket.error}: ${ticket.operationId ?? id}`)
    const finished = await ticket.completion
    if (finished.operation.status !== 'completed') throw new Error(finished.operation.error)
    return rt
  }

  const processLifecycle = async (rt, action, progress) => {
    const desired = action === 'mount'
    progress.plan(['process.before'])
    const wasListening = await progress.step('process.before', 'probe', '检测模块进程监听状态', async () => await probePort(rt.module.port))
    if (wasListening === desired) {
      await progress.step('process.command', 'already', '监听状态已符合要求，无需进程命令', async () => {})
      const listening = await progress.step('process.after', 'verify-process', '再次核验模块进程监听状态', async () => {
        const listening = await probePort(rt.module.port)
        if (listening !== desired) throw new Error('模块监听状态在核验期间发生变化')
        return listening
      })
      return { ok: true, already: true, listening, port: rt.module.port }
    }
    progress.plan(['process.command', 'process.after'])
    rt.state = desired ? State.Loading : State.Unloading
    const result = await progress.step('process.command', desired ? 'start' : 'stop', desired ? '启动独立模块进程' : '停止模块自己记录的进程', async () => {
      const script = join(dirname(fileURLToPath(import.meta.url)), 'scripts', 'start-module-process.mjs')
      if (!(await isFile(script))) throw new Error(`找不到启动脚本: ${script}`)
      const argv = [script, rt.id]
      if (!desired) argv.push('--stop')
      const result = await runNode(argv, { root })
      if (result.code !== 0) throw operationError(result.stderr?.trim() || `进程控制退出码 ${result.code}`, 500, { exitCode: result.code, stderr: result.stderr })
      return result
    })
    const listening = await progress.step('process.after', 'verify-process', '核验实际端口监听结果', async () => {
      const listening = await probePort(rt.module.port)
      if (listening !== desired) throw new Error(desired ? '启动命令结束，但模块端口未监听' : '停止命令结束，但模块端口仍在监听')
      return listening
    })
    rt.state = listening ? State.Running : State.NotLoaded
    rt.error = undefined
    return { ok: true, listening, port: rt.module.port, exitCode: result.code, stderr: result.stderr?.slice(-800) ?? '' }
  }

  const switchModule = async (rt, deps, progress) => {
    progress.plan(['switch.generations', 'switch.bindings', 'switch.current', 'switch.workspaces'])
    const previousCurrent = currentModuleId
    const undo = []
    const wasMounted = rt.describe().mounted
    const t0 = performance.now()
    try {
      requireSuccess(await rt.mount(deps, progress))
      const gens = await progress.step('switch.generations', 'generations', '读取活会话的 preset generation', currentGenerations)
      if (!deps && gens.length > 0) {
        progress.plan(['dependencies'])
        deps = await progress.step('dependencies', 'dependencies', '解析 generation 运行时依赖', resolveDeps)
      }
      const results = await progress.step('switch.bindings', 'bind', '更新 generation 的模块父链', async () => {
        const results = []
        for (const [index, [genKey]] of gens.entries()) {
          await progress.notice('bind', `绑定 generation ${index + 1}/${gens.length}`)
          const before = generationBindings.get(genKey)
          const previousModuleId = before?.moduleId ?? null
          const previousTarget = deps.scopeParentOf(genKey)
          const result = bindGeneration(genKey, rt.id, deps, rt)
          if (!result.skipped) undo.push(() => {
            const binding = generationBindings.get(genKey)
            binding.binding.rebind(previousTarget)
            binding.moduleId = previousModuleId
            binding.targetKey = previousTarget
          })
          results.push(result)
        }
        if (gens.length === 0 && (!isResidentModule(rt.module) || fallbackBinding)) {
          const previousTarget = fallbackTarget
          const previousModuleId = fallbackModuleId
          const target = isResidentModule(rt.module) ? deps.scopeOf(ctx) : deps.scopeOf(rt.scope.ctx)
          if (!fallbackBinding) {
            fallbackScope = deps.createScope(ctx, { kind: 'module-group', id: 'fallback' })
            fallbackBinding = deps.bindScopeParent(deps.scopeOf(fallbackScope.ctx), target)
          } else fallbackBinding.rebind(target)
          fallbackModuleId = rt.id
          fallbackTarget = target
          undo.push(() => {
            fallbackBinding.rebind(previousTarget)
            fallbackModuleId = previousModuleId
            fallbackTarget = previousTarget
          })
        }
        return results
      })
      const currentSave = await progress.step('switch.current', 'current', '保存当前模块到独立归属域', async () => await setCurrentModule(rt.id))
      const listed = await progress.step('switch.workspaces', 'workspaces', '读取模块的工区和会话归属', async () => listWorkspaces())
      const ownedIds = workspacesOf(rt.id)
      return {
        ok: true, current: rt.id, generations: results.length,
        skipped: results.filter((result) => result.skipped),
        workspaceCount: ownedIds.length,
        workspaces: listed.workspaces.filter((workspace) => ownedIds.includes(workspace.workspaceId)),
        defaultWorkspaceId: defaultWorkspaceOf(rt.id) ?? null,
        workspacesAvailable: listed.available, workspacesReason: listed.reason,
        assignmentPersistence: assignTable !== undefined, currentPersisted: currentSave.persisted === true,
        elapsedMs: performance.now() - t0,
      }
    } catch (error) {
      try { await progress.notice('rollback', '切换失败，恢复 generation 绑定与当前模块') } catch { /* Binding rollback must still finish. */ }
      const rollbackErrors = []
      for (const restore of undo.reverse()) try { await restore() } catch (error) { rollbackErrors.push(errorText(error)) }
      if (currentModuleId !== previousCurrent) await setCurrentModule(previousCurrent)
      if (!wasMounted && rt.scope) {
        const rollback = await rt.unmount({
          plan: (units) => progress.plan(units.map((unit) => `rollback.${unit}`)),
          notice: (...args) => progress.notice(...args),
          step: (unit, ...args) => progress.step(`rollback.${unit}`, ...args),
        })
        if (!rollback.ok) rollbackErrors.push(rollback.error)
      }
      if (rollbackErrors.length) throw new Error(`${errorText(error)}；回滚未完成: ${rollbackErrors.join('; ')}`)
      throw error
    }
  }

  const needsRuntimeDependencies = (runtime, action) => (
    !isResidentModule(runtime.module) && !runtime.describe().available
  ) || (action === 'switch' && (
    !isResidentModule(runtime.module) || Boolean(fallbackBinding) || ctx.get('agents') !== undefined
  ))

  async function executeModuleOperation({ moduleId, action }, progress) {
    let rt
    try {
      rt = await progress.step('catalog', 'catalog', '读取模块清单与工区归属', async () => {
        await ensureAssignments()
        const runtime = await runtimeOf(moduleId)
        if (!runtime) throw operationError(`未知模块: ${moduleId}`, 404)
        // Plan known units before the first completed checkpoint; no timer-derived weights.
        if (runtime.module.isolation === 'process') progress.plan(['process.before', 'process.command', 'process.after'])
        else if (action === 'unmount' && !isResidentModule(runtime.module)) {
          progress.plan(['unmount.bindings'])
          if (runtime.scope) progress.plan(['unmount.tree', 'unmount.scope', 'unmount.released'])
        } else if (action !== 'unmount') {
          if (needsRuntimeDependencies(runtime, action)) progress.plan(['dependencies'])
          if (!isResidentModule(runtime.module) && !runtime.describe().available) progress.plan(['mount.scope', 'mount.resolve', 'mount.load', 'mount.ready', 'mount.audit'])
          if (action === 'switch') progress.plan(['switch.generations', 'switch.bindings', 'switch.current', 'switch.workspaces'])
        }
        return runtime
      })
      await progress.step('preflight', 'validate', '校验模块隔离方式与操作边界', async () => {
        if (rt.module.invalid || !['scope', 'process'].includes(rt.module.isolation)) throw operationError(rt.module.error ?? `模块 isolation 非法: ${rt.module.isolation}`, 400)
        if (rt.module.isolation === 'process') {
          if (action === 'switch') throw operationError(`${moduleId} 是独立进程模块，请用启动/停止`, 400, { needsProcess: true, port: rt.module.port })
          if (!Number.isInteger(rt.module.port) || rt.module.port < 1 || rt.module.port > 65535) throw operationError('进程模块缺少有效端口', 400)
        }
      })
      let result
      if (rt.module.isolation === 'process') result = await processLifecycle(rt, action, progress)
      else if (action === 'unmount') {
        result = requireSuccess(await rt.unmount(progress))
        if (!isResidentModule(rt.module)) {
          progress.plan(['unmount.bindings'])
          await progress.step('unmount.bindings', 'detach', '解除已卸载模块的 generation 绑定', async () => {
            for (const binding of generationBindings.values()) if (binding.moduleId === moduleId) {
              binding.binding.rebind(binding.originalParent)
              binding.moduleId = null
              binding.targetKey = binding.originalParent
            }
            if (fallbackModuleId === moduleId) {
              fallbackBinding?.rebind(undefined)
              fallbackModuleId = fallbackTarget = undefined
            }
            if (currentModuleId === moduleId) await setCurrentModule('')
          })
        }
      } else {
        let deps
        if (needsRuntimeDependencies(rt, action)) {
          progress.plan(['dependencies'])
          deps = await progress.step('dependencies', 'dependencies', '解析宿主运行时依赖', resolveDeps)
        }
        result = action === 'switch' ? await switchModule(rt, deps, progress) : await rt.mount(deps, progress)
        requireSuccess(result)
      }
      await progress.step('verified', 'verify', '核验模块完成状态与工区访问结果', async () => {
        const description = rt.describe()
        if (rt.module.isolation === 'scope' && !isResidentModule(rt.module)) {
          if (action === 'unmount' ? description.mounted : !description.available) throw new Error('模块生命周期完成状态不匹配')
        }
        if (action === 'switch' && currentModuleId !== moduleId) throw new Error('当前模块未提交')
      })
      return { ...result, ok: true, module: rt.describe() }
    } catch (error) {
      if (rt && rt.module.isolation === 'process') rt.error = errorText(error)
      throw error
    }
  }

  let lastCatalog = []
  const readAccessSnapshot = async () => {
    await ensureAssignments()
    let catalog, errors = []
    try {
      const scanned = await scanModules(root)
      catalog = scanned.modules
      errors = scanned.errors
      lastCatalog = catalog
    } catch (error) { catalog = lastCatalog; errors.push(errorText(error)) }
    const listed = listWorkspaces()
    const processListeners = new Map(await Promise.all(catalog.filter((module) => module.isolation === 'process')
      .map(async (module) => [module.id, await probePort(module.port)])))
    const modules = catalog.map((module) => ({
      ...module,
      ...(runtimes.get(module.id)?.describe() ?? {
        state: module.invalid ? State.Failed : State.NotLoaded, mounted: false,
        rows: module.rows.map((row) => ({ id: row.id, name: row.name, state: 'not-loaded' })),
      }),
      ...(module.isolation === 'process' ? { listening: processListeners.get(module.id) === true } : {}),
      // 面板读的是这份：configured/state/port/url/error/logTail。
      // 不参与工区 available 判定，所以不会因为"应用没起"把工区锁掉。
      launch: launches.describe(module),
    }))
    return buildAccessSnapshot({
      modules, workspaces: listed.workspaces, assignments, operations: operations.list(),
      current: currentModuleId, errors,
      workspacesAvailable: listed.available, workspacesReason: listed.reason,
    })
  }
  snapshotStream = createSnapshotStream({
    readSnapshot: readAccessSnapshot,
    onError: (error) => ctx.logger?.warn?.(`module-layer: access snapshot ${errorText(error)}`),
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: ROUTE_OPERATIONS,
    handler: async (req, res) => {
      try {
        if (req.method === 'GET') {
          const id = moduleQuery(req, 'id')
          if (!id) return sendJson(res, 200, { ok: true, operations: operations.list() })
          const operation = operations.get(id)
          return sendJson(res, operation ? 200 : 404, operation ? { ok: true, operation } : { ok: false, errors: ['未知 operation id'] })
        }
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, errors: ['GET/POST only'] })
        const body = await readBody(req)
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (!id || !['mount', 'unmount', 'switch'].includes(body.action)) return sendJson(res, 400, { ok: false, errors: ['需要 id 和 action mount/unmount/switch'] })
        await ensureAssignments()
        const ticket = startModuleOperation(id, body.action)
        if (!ticket.ok) return rejectOperation(res, ticket)
        return sendJson(res, 202, { ok: true, operation: ticket.operation })
      } catch (error) { return sendJson(res, 500, { ok: false, errors: [errorText(error)] }) }
    },
  }), 'module-layer: operations route')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: ROUTE_ACCESS,
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, errors: ['GET only'] })
        return sendJson(res, 200, await snapshotStream.refresh())
      } catch (error) { return sendJson(res, 500, { ok: false, errors: [errorText(error)] }) }
    },
  }), 'module-layer: access route')
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: ROUTE_EVENTS,
    handler: async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, errors: ['GET only'] })
      try { await snapshotStream.connect(req, res) } catch (error) { ctx.logger?.warn?.(errorText(error)) }
    },
  }), 'module-layer: access events route')
  ctx.effect(() => () => snapshotStream.dispose(), 'module-layer: access stream cleanup')

  const legacyLifecycle = (action) => async (req, res) => {
    try {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, errors: ['POST only'] })
      const body = await readBody(req)
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (!id) return sendJson(res, 400, { ok: false, errors: ['缺少 id'] })
      await ensureAssignments()
      const ticket = startModuleOperation(id, action)
      if (!ticket.ok) return rejectOperation(res, ticket)
      const { operation, result } = await ticket.completion
      const ok = operation.status === 'completed'
      return sendJson(res, ok ? 200 : result?.statusCode ?? 500, {
        ...result, ok, error: operation.error, ...(ok ? {} : { errors: [operation.error] }),
        module: runtimes.get(id)?.describe(), operation, progress: operation,
      })
    } catch (error) { return sendJson(res, 500, { ok: false, errors: [errorText(error)] }) }
  }

  // ── 路由
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_STATE,
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET') return sendJson(res, 405, { errors: ['GET only'] })
            const access = await snapshotStream.refresh()
            const { modules: listed, errors } = access
            // generation 视角：哪些 generation 挂了哪个模块、上面有哪些会话
            const gens = await currentGenerations()
            const generations = gens.map(([genKey, sessionIds]) => ({
              sessions: sessionIds,
              moduleId: generationBindings.get(genKey)?.moduleId ?? null,
            }))

            return sendJson(res, 200, {
              root,
              current: currentModuleId,
              modules: listed,
              generations,
              lifecycle: latestLifecycle(),
              operations: access.operations,
              revision: access.revision,
              workspaces: access.workspaces,
              // 归属概要：面板据此显示"这个模块有几个工区"
              assignments: [...assignments.entries()].map(([id, set]) => ({
                moduleId: id,
                workspaceCount: set.size,
              })),
              persistence: assignTable !== undefined,
              // 侧栏过滤开关（默认 false，面板据此渲染勾选态）
              sidebarFilter,
              errors,
            })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: state route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_MOUNT,
        handler: legacyLifecycle('mount'),
      }),
    'module-layer: mount route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_UNMOUNT,
        handler: legacyLifecycle('unmount'),
      }),
    'module-layer: unmount route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_SWITCH,
        handler: legacyLifecycle('switch'),
      }),
    'module-layer: switch route',
  )

  // ── 新会话自动继承当前模块
  //
  // 不能直接绑会话（parent 槽位被 preset-registry 占用），所以等它出现后，
  // 把它所在的 generation 挂到当前模块上。generation 若已挂过就是 no-op。
  ctx.effect(() => {
    const onCreated = ({ agent }) => {
      if (currentModuleId === '') return
      const id = agent?.id
      if (typeof id !== 'string' || id === '') return
      // 不阻塞 agent 创建：失败只记日志
      const inherit = async () => {
        const active = operations.activeResource('generation-bindings') ?? operations.activeFor(currentModuleId)
        if (active) await operations.wait(active.id)
        if (currentModuleId === '') return
        const gens = await currentGenerations()
        if (!gens.some(([genKey]) => !generationBindings.has(genKey))) return
        const ticket = startModuleOperation(currentModuleId, 'switch')
        if (!ticket.ok) throw new Error(`${ticket.error}: ${ticket.operationId ?? ''}`)
        const { operation } = await ticket.completion
        if (operation.status === 'failed') throw new Error(operation.error)
      }
      inherit().catch((error) => ctx.logger?.warn?.(`module-layer: 会话 ${id} 挂载失败 ${errorText(error)}`))
    }
    ctx.on('agent/created', onCreated)
    return () => {
      try { ctx.off?.('agent/created', onCreated) } catch {}
    }
  }, 'module-layer: bind generation on agent/created')

  // ── 会话清单（含它继承自哪个模块）
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_SESSIONS,
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET') return sendJson(res, 405, { errors: ['GET only'] })
            const deps = await resolveDeps()
            const agents = ctx.get('agents')
            const genOf = new Map()   // genKey -> moduleId
            for (const [genKey, b] of generationBindings) genOf.set(genKey, b.moduleId)

            const live = agents === undefined ? [] : agents.list().map((a) => {
              const key = deps.scopeOf(a.ctx)
              const chain = key === undefined ? [] : deps.scopeChainOf(key)
              const genKey = chain[1]
              return {
                id: a.id,
                generation: genKey?.id ?? null,
                moduleId: genKey === undefined ? null : (genOf.get(genKey) ?? null),
              }
            })
            return sendJson(res, 200, { current: currentModuleId, live })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: sessions route',
  )


  /**
   * Client 半自检：本插件的 `client.js` 是否被宿主的 client-modules 收录。
   *
   * 判据：`clientModules.table` 里有没有 `dsh-module-harness`。
   * 没有 = package.json 的 `dsh.client` 声明没被识别（常见原因：
   * exports 缺 `./client` 子路径、platform 不是 web、包名对不上）。
   */
  /**
   * process 模块编排：启动 / 停止 / 查状态。
   *
   * 为什么要单独一条路：`isolation:"process"` 的模块不能进常驻进程（见 mount），
   * 它有独立 DSH_HOME + 端口。这里调 start-module-process.mjs 起/停子进程。
   *
   * 安全：只用 pidfile 记录的自己那个 pid 去停，**绝不按端口扫杀** ——
   * 3080 是用户常驻实例，误杀代价极高。
   */
  /**
   * 工区视图：当前模块拥有哪些工区、以及全部工区的归属情况。
   *
   * 这是"切到某模块后只看到该模块的工区"的数据源：
   *   面板 / 任何前端拿 GET 结果里的 `forCurrent` 就能过滤。
   */
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_WORKSPACES,
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET') return sendJson(res, 405, { errors: ['GET only'] })
            const access = await snapshotStream.refresh()
            const listed = { available: access.workspacesAvailable, reason: access.workspacesReason, workspaces: access.workspaces }
            const current = currentModuleId
            const owned = current === '' ? [] : workspacesOf(current)
            // forCurrent：只保留当前模块拥有的那些（顺序按注册表原序，稳定）
            const forCurrent = listed.workspaces.filter((w) => owned.includes(w.workspaceId))
            return sendJson(res, 200, {
              current,
              available: listed.available,
              reason: listed.reason,
              persistence: assignTable !== undefined,
              persistenceError: assignError,
              // 侧栏是否需要过滤（前端只在 true 且 current!=='' 时才裁剪）
              sidebarFilter,
              // 当前模块的工区（前端应只用这份）
              forCurrent,
              ownedIds: owned,
              // 切到本模块时应进入的工区（首个即默认）
              defaultWorkspaceId: currentModuleId === '' ? null : (defaultWorkspaceOf(currentModuleId) ?? null),
              // 全部工区 + 各自归属（用于"分配"界面）
              workspaces: listed.workspaces,
              modules: access.modules,
              operations: access.operations,
              revision: access.revision,
            })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: workspaces route',
  )

  /**
   * 分配归属。
   *
   * 两种写法：
   *   { moduleId, workspaceIds: [...] }       整份替换
   *   { moduleId, workspaceId, on: true/false } 单条增删
   *
   * 多对多：同一 workspaceId 可以同时出现在多个 moduleId 下，不做互斥检查。
   */
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_ASSIGN,
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST') return sendJson(res, 405, { errors: ['POST only'] })
            const body = await readBody(req)
            const moduleId = typeof body.moduleId === 'string' ? body.moduleId.trim() : ''
            if (moduleId === '') return sendJson(res, 400, { errors: ['缺少 moduleId'] })

            const rt = await runtimeOf(moduleId)
            if (rt === undefined) return sendJson(res, 404, { errors: [`未知模块: ${moduleId}`] })

            let result
            if (Array.isArray(body.workspaceIds)) {
              // 校验 id 真实存在，避免存进脏数据
              const reg = ctx.get('workspaceRegistry')
              const known = reg === undefined
                ? undefined
                : new Set(reg.list().map((w) => w.id))
              const unknown = known === undefined
                ? []
                : body.workspaceIds.filter((id) => typeof id === 'string' && !known.has(id))
              if (unknown.length > 0) {
                return sendJson(res, 400, { errors: [`未知工作区: ${unknown.join(', ')}`] })
              }
              result = await setModuleWorkspaces(moduleId, body.workspaceIds)
            } else if (typeof body.workspaceId === 'string' && body.workspaceId !== '') {
              result = await toggleAssignment(moduleId, body.workspaceId, body.on !== false)
            } else {
              return sendJson(res, 400, {
                errors: ['需要 workspaceIds 数组，或 workspaceId + 可选 on'],
              })
            }

            return sendJson(res, 200, {
              ok: true,
              ...result,
              modulesSharing: result.workspaceIds.flatMap((w) => modulesOf(w))
                .filter((m) => m !== moduleId),
            })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: assign route',
  )

  /**
   * 侧栏工作区过滤开关（opt-in）。
   *
   * GET  → 读当前开关与说明
   * POST → { on: boolean } 设置并持久化
   *
   * 语义边界（用户明确要求，不可放宽）：
   *   - 默认关：侧栏列出全部工区
   *   - 开启后：只列当前模块的工区 **以及** 任何有会话的工区
   *   - 若过滤后一项都不剩，**退回不过滤**（宁可多显示，不能少显示）
   */
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/module-layer/sidebar-filter',
        handler: async (req, res) => {
          try {
            await ensureAssignments()
            if (req.method === 'GET') {
              return sendJson(res, 200, {
                ok: true,
                on: sidebarFilter,
                current: currentModuleId,
                // 前端据此显示"这个开关会不会真的起作用"
                effective: sidebarFilter && currentModuleId !== '',
                note: sidebarFilter
                  ? (currentModuleId === ''
                      ? '已开启，但还没选模块 —— 仍显示全部工区'
                      : '已开启：侧栏只显示当前模块的工区（有会话的工区总会保留）')
                  : '已关闭：侧栏显示全部工区（默认）',
              })
            }
            if (req.method !== 'POST') return sendJson(res, 405, { errors: ['GET/POST only'] })
            const body = await readBody(req)
            const on = body.on === true
            const r = await setSidebarFilter(on)
            return sendJson(res, 200, { ok: true, on: sidebarFilter, ...r })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: sidebar filter route',
  )

  /**
   * 注册一个新工区（迁移用）。
   *
   * 为什么需要它：dsh-workspace 的 `Workspace.path` 明写 "Never rewritten
   * afterwards"，API 里没有任何"改路径"的操作。所以迁移唯一可行路径是
   * 复制目录 → create 指向新路径 → 迁移归属 → 删旧注册。
   */
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/module-layer/workspace-create',
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST') return sendJson(res, 405, { errors: ['POST only'] })
            const body = await readBody(req)
            const p = typeof body.path === 'string' ? body.path.trim() : ''
            if (p === '') return sendJson(res, 400, { errors: ['缺少 path'] })
            if (!(await isDir(p))) return sendJson(res, 400, { errors: [`不是已存在的目录: ${p}`] })

            const reg = ctx.get('workspaceRegistry')
            if (reg === undefined) return sendJson(res, 500, { errors: ['workspaceRegistry 服务不可用'] })

            // create 是幂等的：同一路径重复调用返回已有记录（created=false）
            const ws = await reg.create(p, typeof body.title === 'string' ? body.title : undefined)
            return sendJson(res, 200, {
              ok: true,
              workspace: {
                workspaceId: ws.id,
                title: ws.title,
                path: ws.path,
                sessionIds: ws.sessionIds,
              },
            })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: workspace create route',
  )

  /**
   * 解除一个工区的注册（**不删目录**）。
   *
   * 只动注册表，磁盘上的目录原样保留 —— 这是迁移的安全前提：
   * 任何时候都能靠残留目录 + 台账回滚。
   */
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/module-layer/workspace-delete',
        handler: async (req, res) => {
          try {
            if (req.method !== 'POST') return sendJson(res, 405, { errors: ['POST only'] })
            const body = await readBody(req)
            const id = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
            if (id === '') return sendJson(res, 400, { errors: ['缺少 workspaceId'] })

            const reg = ctx.get('workspaceRegistry')
            if (reg === undefined) return sendJson(res, 500, { errors: ['workspaceRegistry 服务不可用'] })
            if (reg.get(id) === undefined) return sendJson(res, 404, { errors: [`未知工区: ${id}`] })

            const deleted = await reg.delete(id)
            // 归属也要一起清掉，否则留下指向不存在工区的悬空记录
            for (const [moduleId, set] of [...assignments.entries()]) {
              if (set.has(id)) {
                set.delete(id)
                await persistAssignments(moduleId)
              }
            }
            return sendJson(res, 200, { ok: true, deleted })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: workspace delete route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/module-layer/process',
        handler: async (req, res) => {
          try {
            const body = req.method === 'POST' ? await readBody(req) : {}
            const id = typeof body.id === 'string' ? body.id.trim()
              : (typeof req.query?.id === 'string' ? req.query.id.trim() : '')
            const action = typeof body.action === 'string' ? body.action.trim()
              : (typeof req.query?.action === 'string' ? req.query.action.trim() : 'status')
            if (id === '') return sendJson(res, 400, { errors: ['缺少 id'] })
            if (!['start', 'stop', 'status'].includes(action)) {
              return sendJson(res, 400, { errors: [`action 必须是 start/stop/status，收到: ${action}`] })
            }

            const rt = await runtimeOf(id)
            if (rt === undefined) return sendJson(res, 404, { errors: [`未知模块: ${id}`] })
            if (rt.module.isolation !== 'process') {
              return sendJson(res, 400, {
                errors: [`模块 ${id} 不是 process 隔离，不该走进程编排`],
                isolation: rt.module.isolation,
              })
            }

            if (!['GET', 'POST'].includes(req.method)) return sendJson(res, 405, { ok: false, errors: ['GET/POST only'] })
            const t0 = performance.now()
            let operation, result
            if (action !== 'status') {
              await ensureAssignments()
              const ticket = startModuleOperation(id, action === 'start' ? 'mount' : 'unmount')
              if (!ticket.ok) return rejectOperation(res, ticket)
              ;({ operation, result } = await ticket.completion)
            }
            let detail = ''
            try { detail = await readFile(join(root, `_${id}.status`), 'utf8') } catch {}
            const access = await snapshotStream.refresh()
            const listening = access.modules.find((module) => module.id === id)?.listening === true
            const ok = !operation || operation.status === 'completed'
            return sendJson(res, ok ? 200 : result?.statusCode ?? 500, {
              ...result, ok, action, module: id, port: rt.module.port, listening,
              operation, progress: operation, error: operation?.error,
              elapsedMs: performance.now() - t0, detail: detail.replace(/^\uFEFF/, '').trim(),
            })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: process route',
  )

  /**
   * launch：模块**自己前端**的启停（与上面的 isolation:"process" 完全平行）。
   *
   * 契约在 module.json 的 launch 块里；这里只做三件事：
   *   start  → 校验 + 端口预检 + spawn（最多等 800ms 捕获 ENOENT）→ 202 starting
   *   stop   → 杀本注册表记录的进程树 + 等 pid 消失且端口释放 → 200 stopped
   *   status → 读内存态（面板也能从 /access 拿到同一份）
   *
   * 硬规矩：只处理自己 spawn 的 pid；端口占用只报告，**永不按端口杀**。
   */
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: ROUTE_LAUNCH,
    handler: async (req, res) => {
      try {
        if (!['GET', 'POST'].includes(req.method)) {
          return sendJson(res, 405, { ok: false, errors: ['GET/POST only'] })
        }
        const body = req.method === 'POST' ? await readBody(req) : {}
        const query = new URL(req.url ?? '/', 'http://localhost').searchParams
        const id = (typeof body.id === 'string' ? body.id.trim() : '')
          || (typeof req.query?.id === 'string' ? req.query.id.trim() : '')
          || (query.get('id') ?? '').trim()
        const action = (typeof body.action === 'string' ? body.action.trim() : '')
          || (typeof req.query?.action === 'string' ? req.query.action.trim() : '')
          || (query.get('action') ?? '').trim()
          || 'status'
        if (id === '') return sendJson(res, 400, { ok: false, errors: ['缺少 id'] })
        if (!['start', 'stop', 'status'].includes(action)) {
          return sendJson(res, 400, { ok: false, errors: [`action 必须是 start/stop/status，收到: ${action}`] })
        }

        const catalog = (await scanModules(root)).modules
        const module = catalog.find((m) => m.id === id)
        if (module === undefined) return sendJson(res, 404, { ok: false, errors: [`未知模块: ${id}`] })

        if (action === 'status') {
          return sendJson(res, 200, await launches.status(module))
        }
        if (action === 'start') {
          const result = await launches.start(module)
          // 立刻推一帧，面板不必等下一次 2s 轮询
          void snapshotStream.refresh()
          if (result.ok) return sendJson(res, 202, result)
          const status = result.code === 'port-in-use' ? 409
            : result.code === 'already-running' ? 409
              : result.code === 'config-invalid' ? 400
                : 500
          return sendJson(res, status, result)
        }

        const result = await launches.stop(id, module)
        void snapshotStream.refresh()
        return sendJson(res, result.ok ? 200 : 500, result)
      } catch (error) {
        return sendJson(res, 500, { ok: false, errors: [errorText(error)] })
      }
    },
  }), 'module-layer: launch route')

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/module-layer/client-status',
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET') return sendJson(res, 405, { errors: ['GET only'] })
            const cm = ctx.get('clientModules')
            if (cm === undefined) return sendJson(res, 200, { available: false })
            const table = cm.table
            const ids = table === undefined ? [] : [...table.keys()]
            const self = 'dsh-module-harness'
            return sendJson(res, 200, {
              available: true,
              selfRegistered: ids.includes(self),
              // 只回与本插件相关的 id，避免把整个客户端清单抖出来
              related: ids.filter((id) => String(id).includes('module-layer')),
              totalClients: ids.length,
            })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: client status route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ROUTE_TOOLS,
        handler: async (req, res) => {
          try {
            if (req.method !== 'GET') return sendJson(res, 405, { errors: ['GET only'] })
            const tools = ctx.get('tools')
            if (tools === undefined) return sendJson(res, 200, { note: 'tools 服务不可用', scopes: {} })
            const deps = await resolveDeps()
            const scopes = {}
            for (const [id, rt] of runtimes) {
              if (rt.scope === undefined) continue
              const scope = deps.scopeOf(rt.scope.ctx)
              scopes[id] = [...tools.view(scope).visible.keys()].sort()
            }

            // 诊断：模块 key 是否**同一引用**出现在某会话链里。
            // key 是不透明对象，String(k) 一律 "[object Object]"，只能靠 === 判身份。
            const keyChecks = {}
            const agents0 = ctx.get('agents')
            if (agents0 !== undefined) {
              for (const a of agents0.list()) {
                const s = deps.scopeOf(a.ctx)
                if (s === undefined) continue
                const chain = deps.scopeChainOf(s)
                const row = { chainLen: chain.length, modules: {} }
                for (const [id, rt] of runtimes) {
                  if (rt.scope === undefined) continue
                  const mk = deps.scopeOf(rt.scope.ctx)
                  row.modules[id] = chain.includes(mk)
                }
                keyChecks[a.id] = row
              }
            }
            // 全局视图：卸载后断言"没有残留"要靠它——模块 scope 消失后，
            // 单查模块 scope 只会得到空集，分不清"回收了"还是"查不到"。
            const global = [...tools.view(undefined).visible.keys()].sort()

            // 会话视图：证明"绑定真的生效"要看这个（而不是模块 scope 的视图）
            const sessions = {}
            const agents = ctx.get('agents')
            if (agents !== undefined) {
              for (const a of agents.list()) {
                const s = deps.scopeOf(a.ctx)
                if (s === undefined) continue
                const chain = deps.scopeChainOf(s)
                sessions[a.id] = {
                  chainLen: chain.length,
                  tools: [...tools.view(s).visible.keys()].sort(),
                }
              }
            }

            // 诊断：模块 ctx 的 scopeOf 是否等于模块 key，以及该 key 上有没有 layer
            const lay = ctx.get('tools')?.layers
            const diag = {}
            for (const [id, rt] of runtimes) {
              if (rt.scope === undefined) continue
              const mk = deps.scopeOf(rt.scope.ctx)
              diag[id] = {
                scopeOfIsModuleKey: mk !== undefined,
                hasLayer: lay === undefined ? 'no-layers-api' : lay.peek(mk) !== undefined,
                layerTools: lay === undefined
                  ? null
                  : [...(lay.peek(mk)?.tools?.entries() ?? [])].map(([n]) => n),
              }
            }

            // 判定：我这份 dsh-scope 与宿主那份是否同一实例（'shared' / 'DIVERGED'）
            const shared = deps.probeShared()

            // 诊断：对同一会话，逐层看 chainLayers 拿到什么、admits 是否放行
            const agents2 = ctx.get('agents')
            const deep = {}
            if (agents2 !== undefined) {
              const lay2 = ctx.get('tools')?.layers
              for (const a of agents2.list()) {
                const s = deps.scopeOf(a.ctx)
                if (s === undefined) continue
                const chain = deps.scopeChainOf(s)
                const layersOfChain = lay2 === undefined ? [] : lay2.chainLayers(s)
                const perLayer = layersOfChain.map((l) => ({
                  names: [...l.tools.entries()].map(([n]) => n),
                  admitsCtf: l.admits('ctf_scan_binary'),
                  isEmpty: l.isEmpty(),
                }))
                // 关键区分：模块工具**到达**了会话链，但被某层 denies？
                // Distinguish module visibility from other session-layer filtering.
                const reachedModule = perLayer.some((l) =>
                  l.names.some((n) => n.startsWith('ctf_')))
                const blockedBy = perLayer
                  .map((l, i) => (!l.admitsCtf ? i : -1))
                  .filter((i) => i >= 0)
                deep[a.id] = {
                  chainLen: chain.length,
                  layersFromChain: layersOfChain.length,
                  perLayer,
                  reachedModule,
                  blockedByPolicy: reachedModule && blockedBy.length > 0,
                  verdict: reachedModule && blockedBy.length === 0
                    ? 'module-visible'
                    : reachedModule
                      ? 'reached-but-policy-denied'
                      : 'not-reached',
                }
              }
            }

            return sendJson(res, 200, {
              global, scopes, keyChecks, sessions, diag, shared,
              loadTrace, hostLayers: deps.hostLayersInfo(), deep,
            })
          } catch (error) {
            return sendJson(res, 500, { errors: [error instanceof Error ? error.message : String(error)] })
          }
        },
      }),
    'module-layer: tools route',
  )

  // 卸载全部（插件自身被卸载时）
  ctx.effect(() => async () => {
    // 先收前端进程：它们是本插件亲手拉起的，必须随插件生命周期一起退出。
    // 只按记录里的 pid 杀进程树，不按端口扫杀（3080 是用户常驻实例）。
    try { await launches.disposeAll() } catch (error) { ctx.logger?.warn?.(`module-layer: launch dispose ${errorText(error)}`) }
    await operations.dispose()
    snapshotStream.dispose()
    const errors = []
    for (const binding of generationBindings.values()) {
      try { binding.binding.rebind(binding.originalParent) } catch (error) { errors.push(errorText(error)) }
    }
    const results = await Promise.allSettled([...runtimes.values()].map(async (runtime) => {
      const result = await runtime.unmount()
      if (!result.ok) throw new Error(result.error)
    }))
    for (const result of results) if (result.status === 'rejected') errors.push(errorText(result.reason))
    try { await fallbackScope?.dispose() } catch (error) { errors.push(errorText(error)) }
    runtimes.clear()
    generationBindings.clear()
    fallbackBinding = fallbackScope = fallbackModuleId = fallbackTarget = undefined
    if (errors.length) throw new Error(`module-layer 清理失败: ${errors.join('; ')}`)
  }, 'module-layer: teardown')

  ctx.logger?.info?.(
    `module-layer: 路线已注册 ${ROUTE_STATE} ${ROUTE_MOUNT} ${ROUTE_UNMOUNT} `
    + `${ROUTE_SWITCH} ${ROUTE_TOOLS} ${ROUTE_SESSIONS}`,
  )
}
