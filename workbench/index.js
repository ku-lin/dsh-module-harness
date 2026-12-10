/**
 * dsh-workbench-panel — 宿主半（纯服务端，不注册任何 client 模块）。
 *
 * 为什么不再做 client 插件：DSH 的 client 组装在实机上把我们从 profile bundle 解析成
 * `plugins/??` 的空路径，整页 "Failed to load plugins"。所以工作台改成**宿主自己发一页**：
 *   GET /workbench/            → 单页（挂 assets 里的 app.js）
 *   GET /workbench/app.js      → 打包好的前端
 *   GET /workbench/style.css   → 样式
 *   GET /workbench/state       → 模块/工区/进程（读磁盘 + 探端口，不依赖 module-layer）
 *   GET /workbench/tasks       → 任务板 sqlite
 *   GET /workbench/sessions    → 最近会话文件
 *   GET /workbench/logs        → 日志尾
 * 全部只读；不写任何存储。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildState } from './state.mjs'

export const name = 'workbench-panel'
export const inject = ['webServer']

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const MODULE_ROOT = (process.env.DSH_MODULE_ROOT ?? '').trim() || dirname(PLUGIN_DIR)
const HOME = (process.env.DSH_HOME ?? '').trim() || join(MODULE_ROOT, '.dsh')
const ASSETS = join(PLUGIN_DIR, 'assets')

const sendJson = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

const q = (url, key, dflt, max) => {
  const n = Number(new URL(url, 'http://x').searchParams.get(key))
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : dflt
}

async function readTasks(limit) {
  const file = join(HOME, 'taskboard.sqlite')
  if (!existsSync(file)) return { ok: true, empty: 'no-db', tasks: [], counts: [] }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const tasks = db
      .prepare(
        `select t.id, t.identifier, t.title, t.status, t.priority, t.assignee, t.updated_at,
                p.key as projectKey, p.name as projectName
           from tasks t left join projects p on p.id = t.project_id
          where t.archived_at is null
          order by t.updated_at desc limit ?`,
      )
      .all(limit)
    const counts = db
      .prepare(`select status, count(*) c from tasks where archived_at is null group by status order by c desc`)
      .all()
    return { ok: true, tasks, counts, source: 'taskboard.sqlite' }
  } finally {
    db.close()
  }
}

function readSessions(limit) {
  const dir = join(HOME, 'storages', 'session_projcache', 'sessions')
  if (!existsSync(dir)) return { ok: true, empty: 'no-sessions-dir', sessions: [] }
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const p = join(dir, f)
      let m = 0
      try {
        m = statSync(p).mtimeMs
      } catch {}
      return { p, f, m }
    })
    .sort((a, b) => b.m - a.m)
    .slice(0, limit)
  const sessions = files.map(({ p, f, m }) => {
    let title = null
    let cwd = null
    try {
      const raw = JSON.parse(readFileSync(p, 'utf8'))
      title = raw?.record?.rows?.title?.val ?? null
      cwd = raw?.record?.identity?.cwd ?? null
    } catch {}
    return { id: f.replace(/^session-/, '').replace(/\.json$/, ''), title, cwd, createdAt: null, mtime: m }
  })
  return { ok: true, sessions, source: 'storages/session_projcache/sessions' }
}

function readLogs(lines) {
  const dir = join(MODULE_ROOT, 'logs')
  if (!existsSync(dir)) return { ok: true, empty: 'no-logs-dir', lines: [], file: null }
  const cand = readdirSync(dir)
    .filter((f) => /\.log$/i.test(f))
    .map((f) => {
      const p = join(dir, f)
      let m = 0
      let size = 0
      try {
        const s = statSync(p)
        m = s.mtimeMs
        size = s.size
      } catch {}
      return { f, p, m, size }
    })
    .sort((a, b) => b.m - a.m)
  if (!cand.length) return { ok: true, empty: 'no-log-files', lines: [], file: null }
  const top = cand[0]
  const buf = readFileSync(top.p)
  const text = buf.subarray(Math.max(0, buf.length - 64 * 1024)).toString('utf8')
  return { ok: true, file: top.f, size: top.size, mtime: top.m, lines: text.split(/\r?\n/).slice(-lines) }
}

function sendFile(res, file, type) {
  if (!existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    return res.end('missing asset: ' + file)
  }
  const st = statSync(file)
  res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'cache-control': 'no-store' })
  res.end(readFileSync(file))
}

const sendPage = (res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(PAGE)
}

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="color-scheme" content="light dark"/>
<title>模块工作台</title>
<link rel="stylesheet" href="/workbench/style.css"/>
<style>html,body,#root{height:100%;margin:0}</style>
</head>
<body>
<div id="root"></div>
<script src="/workbench/app.js"></script>
<script>window.WorkbenchApp.mount(document.getElementById('root'),'host')</script>
</body>
</html>`

export function apply(ctx) {
  const host = ctx?.webServer
  if (!host || typeof host.register !== 'function') return
  // Every route belongs to this module's lifetime; this helper has no independent plugin.
  const server = { register(route) {
    return ctx.effect(() => host.register({ ...route, handler(req, res) {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' })
      return route.handler(req,res)
    } }), 'workbench route: ' + route.path)
  } }

  server.register({ kind: 'exact', path: '/workbench', handler: (req, res) => sendPage(res) })
  server.register({ kind: 'exact', path: '/workbench/', handler: (req, res) => sendPage(res) })

  server.register({
    kind: 'exact',
    path: '/workbench/app.js',
    handler: (req, res) => sendFile(res, join(ASSETS, 'workbench-app.js'), 'text/javascript; charset=utf-8'),
  })

  server.register({
    kind: 'exact',
    path: '/workbench/style.css',
    handler: (req, res) => sendFile(res, join(ASSETS, 'style.css'), 'text/css; charset=utf-8'),
  })

  server.register({
    kind: 'exact',
    path: '/workbench/state',
    handler: async (req, res) => {
      try {
        const state = await buildState({ root: MODULE_ROOT, home: HOME })
        state.host.port = req.socket.localPort
        sendJson(res, 200, state)
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    },
  })

  server.register({
    kind: 'exact',
    path: '/workbench/tasks',
    handler: async (req, res) => {
      try {
        sendJson(res, 200, await readTasks(q(req.url, 'limit', 40, 200)))
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String(e?.message ?? e), tasks: [], counts: [] })
      }
    },
  })

  server.register({
    kind: 'exact',
    path: '/workbench/sessions',
    handler: (req, res) => {
      try {
        sendJson(res, 200, readSessions(q(req.url, 'limit', 12, 100)))
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String(e?.message ?? e), sessions: [] })
      }
    },
  })

  server.register({
    kind: 'exact',
    path: '/workbench/logs',
    handler: (req, res) => {
      try {
        sendJson(res, 200, readLogs(q(req.url, 'lines', 60, 400)))
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String(e?.message ?? e), lines: [], file: null })
      }
    },
  })
}
