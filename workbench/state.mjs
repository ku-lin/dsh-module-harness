/**
 * 工作台状态：直接读磁盘 + 探端口，生成与 dev 版一致的 State。
 *
 * 为什么不用 module-layer：它是"把模块插件挂进宿主进程"的组件，必须进 profile bundle 才会加载；
 * 而它的 client 半要参与 DSH 的 client 组装，正是这条路在实机上解析失败（plugins/??）。
 * 工作台要的是"看清模块和工区"，这些事实本来就在磁盘上：modules/<id>/module.json、
 * <home>/storages/workspace.json、<home>/storages/module_layer_assignment.json。
 * 所以这里自己算，不依赖 module-layer，也就不碰 client 组装。
 */
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join, basename } from 'node:path'
import { connect } from 'node:net'

const readJson = (p, d = null) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return d
  }
}

function probePort(port, timeout = 350) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port)) return resolve(false)
    const sock = connect({ host: '127.0.0.1', port })
    const done = (v) => {
      sock.removeAllListeners()
      sock.destroy()
      resolve(v)
    }
    sock.setTimeout(timeout, () => done(false))
    sock.once('connect', () => done(true))
    sock.once('error', () => done(false))
  })
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e && e.code === 'EPERM'
  }
}

const ICON_BY_ID = { plain: 'home', ctf: 'shield', forensics: 'search', ark: 'gamepad' }

export async function buildState({ root, home }) {
  const storages = join(home, 'storages')

  // ── 归属表：moduleId → workspaceId[]，__current__ 是"当前模块"哨兵
  const rawAssign = readJson(join(storages, 'module_layer_assignment.json'), null)
  const assignTable = (rawAssign && rawAssign.tables && rawAssign.tables.modules) || {}
  const assigned = new Map()
  let current = null
  for (const [k, v] of Object.entries(assignTable)) {
    const ids = Array.isArray(v) ? v : Array.isArray(v?.workspaceIds) ? v.workspaceIds : []
    if (k === '__current__') {
      current = ids[0] ?? null
      continue
    }
    if (ids.length) assigned.set(k, ids)
  }

  // ── 工区
  const rawWs = readJson(join(storages, 'workspace.json'), null)
  const wsTable = (rawWs && rawWs.tables && rawWs.tables.workspaces) || {}
  const order = (rawWs && rawWs.global && rawWs.global.workspaceIds) || Object.keys(wsTable)
  const seen = new Set()
  const workspaces = []
  const pushWs = (id, w) => {
    if (!w || seen.has(id)) return
    seen.add(id)
    workspaces.push({
      id,
      title: w.title || basename(String(w.path || '')) || '(未命名工区)',
      path: w.path || '',
      sessionCount: Array.isArray(w.sessionIds) ? w.sessionIds.length : 0,
      updatedAt: w.updatedAt || w.createdAt || null,
      moduleIds: [],
    })
  }
  for (const id of order) pushWs(id, wsTable[id])
  for (const [id, w] of Object.entries(wsTable)) pushWs(id, w)

  const wsById = new Map(workspaces.map((w) => [w.id, w]))
  for (const [mid, ids] of assigned) {
    for (const id of ids) {
      const w = wsById.get(id)
      if (w && !w.moduleIds.includes(mid)) w.moduleIds.push(mid)
    }
  }

  // ── 模块
  const modsDir = join(root, 'modules')
  const modules = []
  if (existsSync(modsDir)) {
    for (const ent of readdirSync(modsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const dir = join(modsDir, ent.name)
      const meta = readJson(join(dir, 'module.json'), null)
      if (!meta || !meta.id) continue
      const bundles = readJson(join(dir, 'bundles.json'), null)
      modules.push({ meta, dir, bundles })
    }
  }
  modules.sort((a, b) => (a.meta.order ?? 100) - (b.meta.order ?? 100) || a.meta.id.localeCompare(b.meta.id))

  const detailed = await Promise.all(
    modules.map(async ({ meta, dir, bundles }) => {
      const ownedIds = (assigned.get(meta.id) ?? []).filter((id) => wsById.has(id))
      const owned = ownedIds.map((id) => wsById.get(id))
      const port = Number.isInteger(meta.port) ? meta.port : null
      const listening = port ? await probePort(port) : false
      const pidfile = join(root, `_${meta.id}.pid`)
      let pid = null
      if (existsSync(pidfile)) {
        const n = Number(readFileSync(pidfile, 'utf8').trim())
        if (Number.isInteger(n) && n > 0 && pidAlive(n)) pid = n
      }
      return {
        id: meta.id,
        name: meta.name || meta.id,
        desc: meta.desc || '',
        icon: meta.icon || ICON_BY_ID[meta.id] || 'cube',
        isolation: meta.isolation === 'process' ? 'process' : 'scope',
        autostart: Boolean(meta.autostart),
        order: Number.isFinite(meta.order) ? meta.order : 100,
        port,
        home: meta.home || null,
        dir,
        bundles: Array.isArray(bundles?.rows)
          ? bundles.rows.map((r) => ({ id: String(r?.id ?? ''), name: String(r?.name ?? '') }))
          : [],
        workspaceIds: ownedIds,
        workspaceTitles: owned.slice(0, 8).map((w) => w.title),
        sessionCount: owned.reduce((n, w) => n + w.sessionCount, 0),
        process: { port, listening, pid, pidStale: false },
        mounted: ownedIds.length > 0,
        isCurrent: current === meta.id,
      }
    }),
  )

  return {
    generatedAt: new Date().toISOString(),
    root,
    host: { port: 0, pid: null, listening: true, profile: 'web', storage: storages },
    current: current && detailed.some((m) => m.id === current) ? current : detailed.find((m) => m.autostart)?.id ?? null,
    currentPersisted: current,
    modules: detailed,
    workspaces,
    totals: {
      modules: detailed.length,
      workspaces: workspaces.length,
      sessions: workspaces.reduce((n, w) => n + w.sessionCount, 0),
      running: detailed.filter((m) => m.process.listening).length,
      unassigned: workspaces.filter((w) => w.moduleIds.length === 0).length,
    },
    sources: ['modules/*/module.json', 'storages/workspace.json', 'storages/module_layer_assignment.json', 'TCP 探活 + _<module>.pid'],
  }
}
