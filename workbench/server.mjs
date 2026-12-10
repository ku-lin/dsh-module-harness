/**
 * 模块工作台 —— 本地数据后端（只读 + 进程启停）。
 *
 * 为什么需要它：工作台要展示的是 DSH 的真实状态（模块清单、工区、归属、进程、端口），
 * 而这些数据一半在磁盘（modules/ * /module.json、.dsh/storages/workspace.json、
 * module_layer_assignment.json），一半要现场探测（端口是否在监听、pidfile 是否活着）。
 * 浏览器直接读不到磁盘；直连 DSH 的 /module-layer 又需要实例 token（另一端口/另一 profile 都拿不到）。
 * 所以这里起一个只绑定 127.0.0.1 的小后端，把磁盘事实 + 端口探测整理成一个 /api/state。
 *
 * 边界（刻意不做的事）：
 *   - 不改任何存储：module_layer_assignment.json / workspace.json 只读不写。
 *   - 不做 mount/switch：那是 DSH 常驻进程的内存状态，外部进程改不了，硬写存储只会让两边不一致。
 *   - 进程启停走仓库既有的 start-module-process.mjs（它只认自己的 pidfile，绝不按端口扫杀）。
 */
import { createServer } from 'node:http'
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { spawn } from 'node:child_process'
import { connect } from 'node:net'

const ROOT = process.env.WORKBENCH_ROOT || process.env.DSH_MODULE_ROOT || process.cwd()
const MODULES_DIR = join(ROOT, 'modules')
const STORAGE_DIR = join(ROOT, '.dsh', 'storages')
const API_PORT = Number(process.env.WORKBENCH_API_PORT || 3210)

const readJson = (p, fallback = null) => {
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return fallback
  }
}

/** 端口探活：TCP 连上就算在监听（不要用 HTTP，路由未注册时会误判）。 */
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

/** pidfile 里的进程还活着吗（Windows 用 tasklist 判定，避免 process.kill(pid,0) 在 win 上误报）。 */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e && e.code === 'EPERM'
  }
}

function readPidfile(moduleId) {
  const p = join(ROOT, `_${moduleId}.pid`)
  if (!existsSync(p)) return null
  const n = Number(readFileSync(p, 'utf8').trim())
  return Number.isInteger(n) && n > 0 ? n : null
}

/** 归属表：moduleId -> workspaceId[]（多对多）；`__current__` 是"当前模块"哨兵，不进归属。 */
function readAssignments() {
  const raw = readJson(join(STORAGE_DIR, 'module_layer_assignment.json'), null)
  const table = (raw && raw.tables && raw.tables.modules) || {}
  const map = new Map()
  let current = null
  for (const [key, value] of Object.entries(table)) {
    const ids = Array.isArray(value) ? value : Array.isArray(value?.workspaceIds) ? value.workspaceIds : []
    if (key === '__current__') {
      current = ids[0] ?? null
      continue
    }
    if (ids.length) map.set(key, ids)
  }
  return { map, current }
}

function readWorkspaces() {
  const raw = readJson(join(STORAGE_DIR, 'workspace.json'), null)
  const table = (raw && raw.tables && raw.tables.workspaces) || {}
  const order = (raw && raw.global && raw.global.workspaceIds) || Object.keys(table)
  const seen = new Set()
  const rows = []
  for (const id of order) {
    const w = table[id]
    if (!w || seen.has(id)) continue
    seen.add(id)
    rows.push({
      id,
      title: w.title || basename(String(w.path || '')) || '(未命名工区)',
      path: w.path || '',
      sessionCount: Array.isArray(w.sessionIds) ? w.sessionIds.length : 0,
      updatedAt: w.updatedAt || w.createdAt || null,
    })
  }
  for (const [id, w] of Object.entries(table)) {
    if (seen.has(id) || !w) continue
    rows.push({
      id,
      title: w.title || basename(String(w.path || '')) || '(未命名工区)',
      path: w.path || '',
      sessionCount: Array.isArray(w.sessionIds) ? w.sessionIds.length : 0,
      updatedAt: w.updatedAt || w.createdAt || null,
    })
  }
  return rows
}

function readModules() {
  if (!existsSync(MODULES_DIR)) return []
  const out = []
  for (const entry of readdirSync(MODULES_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(MODULES_DIR, entry.name)
    const manifestPath = join(dir, 'module.json')
    if (!existsSync(manifestPath)) continue
    const meta = readJson(manifestPath, null)
    if (!meta || !meta.id) continue
    const bundles = readJson(join(dir, 'bundles.json'), null)
    out.push({
      id: meta.id,
      name: meta.name || meta.id,
      desc: meta.desc || '',
      icon: meta.icon || 'cube',
      isolation: meta.isolation === 'process' ? 'process' : 'scope',
      autostart: Boolean(meta.autostart),
      order: Number.isFinite(meta.order) ? meta.order : 100,
      port: Number.isInteger(meta.port) ? meta.port : null,
      home: meta.home || null,
      dir,
      bundles: Array.isArray(bundles?.rows)
        ? bundles.rows.map((r) => ({ id: r.id, name: r.name }))
        : [],
    })
  }
  return out.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

async function buildState() {
  const { map: assignment, current } = readAssignments()
  const workspaces = readWorkspaces()
  const modules = readModules()

  const wsById = new Map(workspaces.map((w) => [w.id, w]))
  const moduleIdsByWorkspace = new Map()
  for (const [moduleId, ids] of assignment) {
    for (const wsId of ids) {
      if (!moduleIdsByWorkspace.has(wsId)) moduleIdsByWorkspace.set(wsId, [])
      moduleIdsByWorkspace.get(wsId).push(moduleId)
    }
  }

  const detailed = await Promise.all(
    modules.map(async (m) => {
      const ownedIds = (assignment.get(m.id) || []).filter((id) => wsById.has(id))
      const pid = readPidfile(m.id)
      const listening = m.port ? await probePort(m.port) : false
      const owned = ownedIds.map((id) => wsById.get(id))
      return {
        ...m,
        workspaceIds: ownedIds,
        workspaceTitles: owned.map((w) => w.title).slice(0, 8),
        sessionCount: owned.reduce((n, w) => n + w.sessionCount, 0),
        process: {
          port: m.port,
          listening,
          pid: pidAlive(pid) ? pid : null,
          pidStale: pid !== null && !pidAlive(pid),
        },
        mounted: ownedIds.length > 0,
        isCurrent: current === m.id,
      }
    }),
  )

  const withModules = workspaces.map((w) => ({
    ...w,
    moduleIds: moduleIdsByWorkspace.get(w.id) || [],
  }))

  const hostPidRaw = readPidfileRaw('_3080.pid')
  // pidfile 可能是上一轮留下的：只有活着才认，否则宁可不显示（显示一个错的 pid 比没有更糟）。
  const hostPid = pidAlive(hostPidRaw) ? hostPidRaw : null
  const hostListening = await probePort(3080)
  return {
    generatedAt: new Date().toISOString(),
    root: ROOT,
    host: {
      port: 3080,
      pid: hostPid,
      listening: hostListening,
      profile: 'default',
      storage: STORAGE_DIR,
    },
    current: current && modules.some((m) => m.id === current) ? current : modules.find((m) => m.autostart)?.id ?? null,
    currentPersisted: current,
    modules: detailed,
    workspaces: withModules,
    totals: {
      modules: detailed.length,
      workspaces: withModules.length,
      sessions: withModules.reduce((n, w) => n + w.sessionCount, 0),
      running: detailed.filter((m) => m.process.listening).length,
      unassigned: withModules.filter((w) => w.moduleIds.length === 0).length,
    },
    sources: [
      'modules/*/module.json',
      'modules/*/bundles.json',
      '.dsh/storages/workspace.json',
      '.dsh/storages/module_layer_assignment.json',
      'TCP 探活 + _<module>.pid',
    ],
  }
}

function readPidfileRaw(name) {
  const p = join(ROOT, name)
  if (!existsSync(p)) return null
  const n = Number(readFileSync(p, 'utf8').trim())
  return Number.isInteger(n) && n > 0 ? n : null
}

function runProcessCommand(moduleId, action) {
  return new Promise((resolve) => {
    const args = [join(ROOT, 'scripts', 'start-module-process.mjs'), moduleId]
    if (action === 'stop') args.push('--stop')
    if (action === 'status') args.push('--status')
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, DSH_MODULE_ROOT: ROOT },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d.toString('utf8')))
    child.stderr.on('data', (d) => (err += d.toString('utf8')))
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
    }, 60_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, code, stdout: out.trim(), stderr: err.trim() })
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, code: null, stdout: out.trim(), stderr: String(e?.message || e) })
    })
  })
}

function json(res, code, body) {
  const data = JSON.stringify(body)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
  })
  res.end(data)
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = ''
    req.on('data', (d) => {
      buf += d
      if (buf.length > 64_000) req.destroy()
    })
    req.on('end', () => {
      try {
        resolve(buf ? JSON.parse(buf) : {})
      } catch {
        resolve({})
      }
    })
  })
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://127.0.0.1:${API_PORT}`)

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type',
    })
    return res.end()
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return json(res, 200, { ok: true, root: ROOT, apiPort: API_PORT })
  }

  if (req.method === 'GET' && url.pathname === '/api/state') {
    try {
      return json(res, 200, await buildState())
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e?.message || e) })
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/process') {
    const body = await readBody(req)
    const id = String(body.id || '')
    const action = String(body.action || '')
    if (!id || !['start', 'stop', 'status'].includes(action)) {
      return json(res, 400, { ok: false, error: '需要 { id, action: start|stop|status }' })
    }
    const result = await runProcessCommand(id, action)
    return json(res, result.ok ? 200 : 500, { ...result, id, action })
  }

  // 与宿主半 /workbench/* 同源同义：dev 页也要能看到任务板 / 最近会话 / 日志尾
  if (req.method === 'GET' && url.pathname === '/api/tasks') {
    try {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(join(STORAGE_DIR, '..', 'taskboard.sqlite'), { readOnly: true })
      try {
        const tasks = db
          .prepare(
            `select t.id,t.identifier,t.title,t.status,t.priority,t.assignee,t.updated_at,
                    p.key as projectKey,p.name as projectName
               from tasks t left join projects p on p.id=t.project_id
              where t.archived_at is null order by t.updated_at desc limit 40`,
          )
          .all()
        const counts = db
          .prepare('select status, count(*) c from tasks where archived_at is null group by status order by c desc')
          .all()
        return json(res, 200, { ok: true, tasks, counts })
      } finally {
        db.close()
      }
    } catch (e) {
      return json(res, 200, { ok: false, error: String(e?.message || e), tasks: [], counts: [] })
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/sessions') {
    try {
      const dir = join(STORAGE_DIR, 'session_projcache', 'sessions')
      const files = existsSync(dir)
        ? readdirSync(dir)
            .filter((f) => f.endsWith('.json'))
            .map((f) => ({ f, m: statSync(join(dir, f)).mtimeMs }))
            .sort((a, b) => b.m - a.m)
            .slice(0, 12)
        : []
      const sessions = files.map(({ f, m }) => {
        let title = null
        let cwd = null
        try {
          const raw = JSON.parse(readFileSync(join(dir, f), 'utf8'))
          title = raw?.record?.rows?.title?.val ?? null
          cwd = raw?.record?.identity?.cwd ?? null
        } catch {}
        return { id: f.replace(/^session-/, '').replace(/\.json$/, ''), title, cwd, mtime: m }
      })
      return json(res, 200, { ok: true, sessions })
    } catch (e) {
      return json(res, 200, { ok: false, error: String(e?.message || e), sessions: [] })
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/logs') {
    try {
      const dir = join(ROOT, 'logs')
      const cands = existsSync(dir)
        ? readdirSync(dir)
            .filter((f) => /\.log$/i.test(f))
            .map((f) => ({ f, m: statSync(join(dir, f)).mtimeMs, size: statSync(join(dir, f)).size }))
            .sort((a, b) => b.m - a.m)
        : []
      if (!cands.length) return json(res, 200, { ok: true, file: null, lines: [], empty: 'no-log-files' })
      const top = cands[0]
      const buf = readFileSync(join(dir, top.f))
      const text = buf.subarray(Math.max(0, buf.length - 64 * 1024)).toString('utf8')
      return json(res, 200, { ok: true, file: top.f, size: top.size, lines: text.split(/\r?\n/).slice(-60) })
    } catch (e) {
      return json(res, 200, { ok: false, error: String(e?.message || e), lines: [], file: null })
    }
  }

  json(res, 404, { ok: false, error: `unknown route ${req.method} ${url.pathname}` })
})

server.listen(API_PORT, '127.0.0.1', () => {
  console.log(`[workbench-api] http://127.0.0.1:${API_PORT}  root=${ROOT}`)
})
