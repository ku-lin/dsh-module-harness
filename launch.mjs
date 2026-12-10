/**
 * 模块「启动/停止子进程 + 独立端口前端」的宿主侧实现。
 *
 * 设计边界（与 ISOLATION.md 的 isolation:"process" 是两条**互不相干**的通道）：
 *   - isolation:"process"：模块自己是一个 DSH 实例（自己的 DSH_HOME + 端口），
 *     由 start-module-process.mjs 拉起，走 /module-layer/process。
 *   - launch：模块的前端是一个**普通应用**，命令/参数/目录/端口全部来自 module.json，
 *     由本文件拉起，走 /module-layer/launch。它不依赖 DSH 运行，DSH 只是按钮。
 *
 * 三条硬规矩（改代码前先读）：
 *   1. **永不按端口杀进程**。3080 是用户的常驻实例，按端口扫杀会误伤。只处理
 *      本注册表自己 spawn 并记录下来的 pid；pid 找不到就只报告，不猜。
 *   2. 端口被占用不静默换端口。报 409 + 占用者（只读 netstat，不杀）。
 *   3. 健康检查只认 HTTP 200；超时先杀进程树再判失败，并把日志尾交回面板。
 */
import { spawn, spawnSync } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { connect } from 'node:net'
import http from 'node:http'

const DEFAULTS = {
  healthPath: '/health',
  healthTimeoutMs: 20_000,
  stopTimeoutMs: 10_000,
  openPath: '/',
  logLines: 40,
}

const STATES = new Set(['stopped', 'starting', 'running', 'stopping', 'failed'])

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const errorText = (error) => (error instanceof Error ? error.message : String(error))

/** 端口是否已在监听（TCP 连接比 HTTP 更早、更准）。 */
export function probePort(port, timeoutMs = 1200) {
  return new Promise((resolvePromise) => {
    if (!Number.isInteger(port) || port <= 0) return resolvePromise(false)
    const sock = connect({ host: '127.0.0.1', port })
    const done = (v) => { try { sock.destroy() } catch {} ; resolvePromise(v) }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

/** 健康检查：只认 200。任何异常都算“还没好”，交给外层超时。 */
export function checkHealth(port, healthPath, timeoutMs = 1500) {
  return new Promise((resolvePromise) => {
    let settled = false
    const done = (value) => { if (!settled) { settled = true; resolvePromise(value) } }
    const req = http.get({ host: '127.0.0.1', port, path: healthPath, timeout: timeoutMs }, (res) => {
      res.resume()
      res.once('end', () => done(res.statusCode === 200))
      res.once('error', () => done(false))
    })
    req.once('timeout', () => { req.destroy(); done(false) })
    req.once('error', () => done(false))
  })
}

/** 只读地找端口占用者（Windows），仅用于报错文案，绝不用于杀进程。 */
function portOwner(port, platform = process.platform) {
  if (platform !== 'win32') return null
  try {
    const netstat = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 4000 })
    const line = String(netstat.stdout ?? '').split(/\r?\n/)
      .find((row) => new RegExp(`^\\s*TCP\\s+127\\.0\\.0\\.1:${port}\\s+.*LISTENING`, 'i').test(row))
    if (!line) return null
    const pid = Number(line.trim().split(/\s+/).pop())
    if (!Number.isInteger(pid) || pid <= 0) return { pid: null, name: null }
    const list = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 4000 })
    const name = String(list.stdout ?? '').split('\n')[0]?.split(',')[0]?.replaceAll('"', '').trim() || null
    return { pid, name }
  } catch { return null }
}

/** 进程身份：用于“上次宿主被强杀后”的清扫，避免 pid 复用误杀。 */
function processIdentity(pid, platform = process.platform) {
  try {
    if (platform === 'win32') {
      const script = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p){$p.CommandLine}`
      const out = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: 6000,
      })
      return String(out.stdout ?? '').trim() || null
    }
    const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    return raw.split('\u0000').filter(Boolean).join(' ')
  } catch { return null }
}

/** 进程创建时间（认领时的第二重身份；pid 复用防护）。 */
function processCreatedAt(pid, platform = process.platform) {
  try {
    if (platform === 'win32') {
      const script = `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p){$p.CreationDate.ToUniversalTime().ToString('o')}`
      const out = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', windowsHide: true, timeout: 6000,
      })
      return String(out.stdout ?? '').trim() || null
    }
    const stat = statSync(`/proc/${pid}`)
    return new Date(stat.birthtimeMs || stat.ctimeMs).toISOString()
  } catch { return null }
}

/** 端口当前监听者的 pid（Windows netstat；认领 READY 行缺失时的兜底）。 */
function listenerPidOf(port, platform = process.platform) {
  try {
    if (platform === 'win32') {
      const out = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
      const line = String(out.stdout ?? '').split(/\r?\n/)
        .find((row) => new RegExp(`^\\s*TCP\\s+127\\.0\\.0\\.1:${port}\\s+.*LISTENING`, 'i').test(row))
      const pid = Number(line?.trim().split(/\s+/).pop())
      return Number.isInteger(pid) && pid > 0 ? pid : null
    }
    const out = spawnSync('sh', ['-c', `lsof -nP -iTCP:${port} -sTCP:LISTEN -t 2>/dev/null | head -n1`], { encoding: 'utf8' })
    const pid = Number(String(out.stdout ?? '').trim())
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch { return null }
}

/** 就绪行：任意 `<APP>_READY {json}`，取 payload.pid。 */
const READY_LINE = /(?:^|\n)([A-Za-z0-9_]+_READY)\s+(\{[^\n]*\})\s*(?:\n|$)/

/**
 * 校验并归一化 module.json 的 launch 块。
 * 非法配置不抛异常：返回 { ok:false, error }，调用方把它显示在卡片上即可。
 */
export function normalizeLaunchConfig(module) {
  const meta = module ?? {}
  const raw = meta.launch
  if (raw === undefined || raw === null) return { ok: false, absent: true, error: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'launch 必须是对象' }
  if (meta.isolation === 'process') {
    return { ok: false, error: 'launch 与 isolation:"process" 冲突：一个模块只能有一条启动通道' }
  }

  const command = typeof raw.command === 'string' ? raw.command.trim() : ''
  if (command === '') return { ok: false, error: 'launch.command 不能为空' }

  const args = raw.args ?? []
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
    return { ok: false, error: 'launch.args 必须是字符串数组' }
  }

  const port = Number(raw.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: `launch.port 必须是 1–65535 的整数，收到: ${String(raw.port)}` }
  }

  const moduleDir = typeof meta.dir === 'string' && meta.dir !== '' ? meta.dir : process.cwd()
  const cwdRaw = typeof raw.cwd === 'string' && raw.cwd.trim() !== '' ? raw.cwd.trim() : moduleDir
  const cwd = isAbsolute(cwdRaw) ? cwdRaw : resolve(moduleDir, cwdRaw)
  if (!existsSync(cwd)) return { ok: false, error: `launch.cwd 不存在: ${cwd}` }
  try {
    if (!statSync(cwd).isDirectory()) return { ok: false, error: `launch.cwd 不是目录: ${cwd}` }
  } catch (error) {
    return { ok: false, error: `launch.cwd 不可读: ${cwd} (${errorText(error)})` }
  }

  // 命令写成了路径就直接核对；只写命令名则交给 PATH（spawn 会报 ENOENT）。
  if (command.includes('/') || command.includes('\\')) {
    const commandPath = isAbsolute(command) ? command : resolve(cwd, command)
    if (!existsSync(commandPath)) return { ok: false, error: `launch.command 不存在: ${commandPath}` }
  }

  const healthPath = typeof raw.healthPath === 'string' && raw.healthPath !== '' ? raw.healthPath : DEFAULTS.healthPath
  if (!healthPath.startsWith('/')) return { ok: false, error: 'launch.healthPath 必须以 / 开头' }

  const openPath = typeof raw.openPath === 'string' && raw.openPath !== '' ? raw.openPath : DEFAULTS.openPath
  if (!openPath.startsWith('/')) return { ok: false, error: 'launch.openPath 必须以 / 开头' }

  const env = raw.env ?? {}
  if (typeof env !== 'object' || Array.isArray(env) || Object.values(env).some((v) => typeof v !== 'string')) {
    return { ok: false, error: 'launch.env 必须是字符串到字符串的对象' }
  }

  const positive = (value, fallback, name) => {
    if (value === undefined) return fallback
    const n = Number(value)
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} 必须是正数`)
    return Math.floor(n)
  }
  let healthTimeoutMs
  let stopTimeoutMs
  let logLines
  try {
    healthTimeoutMs = positive(raw.healthTimeoutMs, DEFAULTS.healthTimeoutMs, 'launch.healthTimeoutMs')
    stopTimeoutMs = positive(raw.stopTimeoutMs, DEFAULTS.stopTimeoutMs, 'launch.stopTimeoutMs')
    logLines = positive(raw.logLines, DEFAULTS.logLines, 'launch.logLines')
  } catch (error) {
    return { ok: false, error: errorText(error) }
  }

  // {port} 只替换 args 与 env 的值；command / cwd 保持原样（避免路径里出现占位符的歧义）。
  const substitute = (value) => value.replaceAll('{port}', String(port))
  const resolvedArgs = args.map(substitute)
  const resolvedEnv = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, substitute(v)]))

  return {
    ok: true,
    config: {
      command, args: resolvedArgs, rawArgs: args, cwd, port, healthPath, openPath,
      title: typeof raw.title === 'string' && raw.title.trim() !== '' ? raw.title.trim() : (meta.name ?? meta.id ?? moduleDir),
      env: resolvedEnv, healthTimeoutMs, stopTimeoutMs, logLines,
      url: `http://127.0.0.1:${port}${openPath}`,
    },
  }
}

/**
 * 启动注册表：内存态 + 磁盘 pidfile（`_launch-<id>.json`）。
 *
 * 为什么要有 pidfile：宿主被任务管理器强杀时收不到任何钩子，子进程会活下来。
 * 下次宿主启动时按 pidfile 做一次“身份核对后清扫”，把上一轮的残留收掉。
 */
export function createLaunchRegistry(options = {}) {
  const root = options.root ?? process.cwd()
  const logger = options.logger ?? console
  const platform = options.platform ?? process.platform
  const deps = {
    spawn: options.spawnProcess ?? spawn,
    probePort: options.probePort ?? probePort,
    checkHealth: options.checkHealth ?? checkHealth,
    pidAlive: options.pidAlive ?? pidAlive,
    identity: options.processIdentity ?? processIdentity,
    createdAt: options.processCreatedAt ?? processCreatedAt,
    findListenerPid: options.findListenerPid ?? ((port) => listenerPidOf(port, platform)),
    killTree: options.killTree ?? ((pid) => killTree(pid, platform)),
    sleep: options.sleep ?? sleep,
    now: options.now ?? (() => Date.now()),
  }
  const logDir = join(root, 'logs', 'launch')
  const records = new Map()   // moduleId -> runtime record
  let disposed = false

  const pidFile = (id) => join(root, `_launch-${id}.json`)
  const logFileOf = (id) => join(logDir, `${id}.log`)

  /**
   * pidfile 里同时记两个 pid：
   *   pid        —— 包装进程（cmd / 启动脚本）
   *   servicePid —— 真实服务进程（READY 行声明的 pid；没 READY 行时用端口监听者兜底）
   * 再记服务进程的命令行与创建时间，供 stop / sweep 做身份核对（防 pid 复用）。
   */
  function writeRecordFile(rec) {
    try {
      mkdirSync(root, { recursive: true })
      const body = {
        id: rec.id, pid: rec.pid, servicePid: rec.servicePid ?? null,
        serviceCmdline: rec.serviceCmdline ?? null, serviceCreatedAt: rec.serviceCreatedAt ?? null,
        port: rec.port, startedAt: rec.startedAt,
        command: rec.command, args: rec.args, cwd: rec.cwd,
        logFile: rec.logFile, url: rec.url,
      }
      // 同步写：进程刚 spawn 就要落盘，否则立刻崩溃时 pidfile 缺失。
      writeFileSync(pidFile(rec.id), JSON.stringify(body, null, 2) + '\n', 'utf8')
    } catch (error) {
      logger.warn?.(`module-layer: launch pidfile 写入失败 ${rec.id}: ${errorText(error)}`)
    }
  }

  function removeRecordFile(id) {
    try { rmSync(pidFile(id), { force: true }) } catch {}
  }

  function readLogTail(file, lines) {
    try {
      if (!existsSync(file)) return []
      const buf = readFileSync(file)
      const text = buf.subarray(Math.max(0, buf.length - 64 * 1024)).toString('utf8')
      return text.split(/\r?\n/).filter((line, index, all) => line !== '' || index < all.length - 1).slice(-lines)
    } catch { return [] }
  }

  function emptyInfo() {
    return { configured: false, state: 'stopped', port: null, url: null, title: null, pid: null, startedAt: null, error: null, code: null, logTail: [], logFile: null, configError: null }
  }

  function describe(module) {
    const id = module?.id
    const normalized = normalizeLaunchConfig(module)
    if (!normalized.ok) {
      const info = emptyInfo()
      info.configured = !normalized.absent
      info.configError = normalized.error
      if (normalized.absent) return info
      // 配置坏了但之前跑过：把运行态一并显示出来，避免“看不见在跑的进程”。
      const rec = records.get(id)
      if (rec) Object.assign(info, snapshot(rec))
      return info
    }
    const config = normalized.config
    const rec = records.get(id)
    const base = {
      configured: true, state: 'stopped', port: config.port, url: config.url, title: config.title,
      pid: null, startedAt: null, error: null, code: null, logTail: [], logFile: logFileOf(id), configError: null,
    }
    if (!rec) return base
    return { ...base, ...snapshot(rec) }
  }

  function snapshot(rec) {
    return {
      state: rec.state, port: rec.port, url: rec.url, title: rec.title, pid: rec.pid,
      servicePid: rec.servicePid ?? null,
      startedAt: rec.startedAt, error: rec.error, code: rec.code,
      logTail: rec.state === 'starting' || rec.state === 'failed' ? rec.logTail : [],
      logFile: rec.logFile,
    }
  }

  function settle(rec, state, code, error) {
    rec.state = state
    rec.code = code ?? null
    rec.error = error ?? null
    if (state === 'failed' || state === 'starting') {
      rec.logTail = readLogTail(rec.logFile, rec.logLines)
    }
  }

  /** 记下真实服务进程的身份（命令行 + 创建时间）；认领时用来防 pid 复用。 */
  async function captureServiceIdentity(rec) {
    if (!rec.servicePid || !deps.pidAlive(rec.servicePid)) return
    try {
      rec.serviceCmdline = deps.identity(rec.servicePid, platform) ?? null
      rec.serviceCreatedAt = deps.createdAt(rec.servicePid, platform) ?? null
      writeRecordFile(rec)
    } catch { /* 身份读不到也不阻塞启动；认领时会因此拒绝 */ }
  }

  /** 扫描 `<APP>_READY {json}`，把 payload.pid 记为真实服务 pid。 */
  function scanReady(rec, chunk) {
    try {
      rec.readyBuf = ((rec.readyBuf ?? '') + chunk.toString('utf8')).slice(-16384)
      const match = READY_LINE.exec(rec.readyBuf)
      if (!match) return
      const payload = JSON.parse(match[2])
      const pid = Number(payload?.pid)
      if (!Number.isInteger(pid) || pid <= 0) return
      if (rec.servicePid === pid) return
      rec.servicePid = pid
      void captureServiceIdentity(rec)
    } catch { /* READY 行不完整或不是 JSON：不影响健康检查主路径 */ }
  }

  /** 包装进程身份：命令行包含 command 且包含全部 args。 */
  function wrapperMatches(rec, pid) {
    const cmdline = deps.identity(pid, platform)
    if (!cmdline) return false
    if (!cmdline.includes(String(rec.command ?? ''))) return false
    return (rec.args ?? []).every((arg) => cmdline.includes(String(arg)))
  }

  /**
   * 真实服务进程身份：优先比对启动时记下的完整命令行；没有记录时退回
   * 「创建时间在启动窗口内 + 命令行含端口」。
   */
  function serviceMatches(rec, pid) {
    const cmdline = deps.identity(pid, platform)
    if (!cmdline) return false
    if (rec.serviceCmdline) {
      const norm = (s) => String(s).replace(/\s+/g, ' ').trim().toLowerCase()
      if (norm(cmdline) === norm(rec.serviceCmdline)) return true
    }
    if (!cmdline.includes(String(rec.port))) return false
    if (!rec.serviceCreatedAt) return true
    const created = deps.createdAt(pid, platform)
    if (!created) return false
    const started = Date.parse(rec.startedAt)
    const born = Date.parse(created)
    if (!Number.isFinite(started) || !Number.isFinite(born)) return false
    return born >= started - 5_000 && born <= started + 180_000
  }

  /** 没有内存记录时，从 pidfile 恢复一条可认领的记录。 */
  function hydrateRecord(id) {
    try {
      const raw = JSON.parse(readFileSync(pidFile(id), 'utf8'))
      if (!raw || !Number.isInteger(Number(raw.pid)) && !Number.isInteger(Number(raw.servicePid))) return null
      return {
        id, state: 'failed', code: 'hydrated', error: null,
        pid: Number(raw.pid) || null,
        servicePid: Number(raw.servicePid) || null,
        serviceCmdline: raw.serviceCmdline ?? null,
        serviceCreatedAt: raw.serviceCreatedAt ?? null,
        port: Number(raw.port) || null,
        startedAt: raw.startedAt ?? null,
        command: raw.command ?? '', args: Array.isArray(raw.args) ? raw.args : [],
        cwd: raw.cwd ?? '', url: raw.url ?? null, logFile: raw.logFile ?? null,
        logLines: 40, stopTimeoutMs: 10_000, logTail: [], stopRequested: false, child: null,
      }
    } catch { return null }
  }

  /** 只杀“本注册表记录过且仍然活着”的 pid；端口永远不参与。 */
  function killTree(pid, plat = platform) {
    if (!pidAlive(pid)) return
    try {
      if (plat === 'win32') {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 10_000 })
      } else {
        try { process.kill(-pid, 'SIGTERM') } catch { process.kill(pid, 'SIGTERM') }
      }
    } catch (error) {
      logger.warn?.(`module-layer: launch kill ${pid} 失败: ${errorText(error)}`)
    }
  }

  async function waitGone(pids, port, timeoutMs) {
    const list = (Array.isArray(pids) ? pids : [pids]).filter((p) => Number.isInteger(p) && p > 0)
    const alive = () => list.some((p) => deps.pidAlive(p))
    const deadline = deps.now() + timeoutMs
    let pidGone = !alive()
    let portFree = false
    while (deps.now() < deadline) {
      pidGone = pidGone || !alive()
      portFree = !(await deps.probePort(port))
      if (pidGone && portFree) return { pidGone, portFree }
      await deps.sleep(150)
    }
    return { pidGone: !alive(), portFree: !(await deps.probePort(port)) }
  }

  async function start(module) {
    const id = module?.id
    if (disposed) return { ok: false, id, code: 'disposed', error: 'module-layer 已卸载' }
    const normalized = normalizeLaunchConfig(module)
    if (!normalized.ok) {
      return { ok: false, id, state: 'failed', code: 'config-invalid', error: normalized.error, configured: !normalized.absent, configError: normalized.error }
    }
    const config = normalized.config
    const existing = records.get(id)
    if (existing && ['starting', 'running', 'stopping'].includes(existing.state)) {
      return { ok: false, id, code: 'already-running', error: `模块 ${id} 的进程已在 ${existing.state} 状态（pid=${existing.pid}）`, ...snapshot(existing), configured: true }
    }

    // 端口预检：占用就报错，绝不静默换端口。
    if (await deps.probePort(config.port)) {
      const owner = portOwner(config.port, platform)
      const who = owner ? `（pid=${owner.pid ?? '?'} ${owner.name ?? '未知进程'}）` : ''
      const error = `端口 ${config.port} 已被占用${who}；请先释放该端口，插件不会自动换端口`
      records.set(id, {
        id, state: 'failed', code: 'port-in-use', error, port: config.port, url: config.url,
        title: config.title, pid: null, startedAt: null, logFile: logFileOf(id), logTail: [],
        logLines: config.logLines, stopTimeoutMs: config.stopTimeoutMs, stopRequested: false, child: null,
      })
      return { ok: false, id, ...describe(module) }
    }

    try { mkdirSync(logDir, { recursive: true }) } catch {}
    const logFile = logFileOf(id)
    let logStream
    try {
      logStream = createWriteStream(logFile, { flags: 'a' })
    } catch (error) {
      records.set(id, {
        id, state: 'failed', code: 'log-failed', error: `日志文件打不开: ${logFile} (${errorText(error)})`,
        port: config.port, url: config.url, title: config.title, pid: null, startedAt: null,
        logFile, logTail: [], logLines: config.logLines, stopTimeoutMs: config.stopTimeoutMs,
        stopRequested: false, child: null,
      })
      return { ok: false, id, ...describe(module) }
    }

    const rec = {
      id, state: 'starting', code: null, error: null, pid: null, port: config.port, url: config.url, title: config.title,
      startedAt: new Date().toISOString(), logFile, logLines: config.logLines, stopTimeoutMs: config.stopTimeoutMs,
      command: config.command, args: config.args, cwd: config.cwd,
      servicePid: null, serviceCmdline: null, serviceCreatedAt: null, readyBuf: '',
      logTail: [], stopRequested: false, child: null,
    }
    records.set(id, rec)
    settle(rec, 'starting')

    let child
    try {
      child = deps.spawn(config.command, config.args, {
        cwd: config.cwd,
        env: { ...process.env, ...config.env },
        windowsHide: true,
        detached: platform !== 'win32',   // POSIX 下便于按进程组整体收掉
        // 用管道而不是直接继承文件句柄：需要旁路扫描 READY 行拿真实服务 pid，
        // 同时把 stdout/stderr 仍原样落到日志文件。
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      try { logStream.end() } catch {}
      settle(rec, 'failed', 'spawn-failed', `启动失败: ${errorText(error)}`)
      return { ok: false, id, ...describe(module) }
    }

    rec.child = child
    rec.pid = child.pid ?? null
    if (rec.pid) writeRecordFile(rec)

    const pump = (chunk) => {
      try { logStream.write(chunk) } catch {}
      scanReady(rec, chunk)
    }
    child.stdout?.on('data', pump)
    child.stderr?.on('data', pump)

    // 立即失败（ENOENT / EACCES）在 error 事件里，窗口很短；start 最多等 800ms 把它带回去。
    const immediate = await new Promise((resolvePromise) => {
      let done = false
      const finish = (value) => { if (!done) { done = true; resolvePromise(value) } }
      child.once('error', (error) => finish({ error }))
      child.once('exit', (code, signal) => finish({ code, signal }))
      deps.sleep(800).then(() => finish(null))
    })
    if (immediate?.error) {
      settle(rec, 'failed', 'spawn-failed', `命令无法启动: ${config.command} (${errorText(immediate.error)})`)
      removeRecordFile(id)
      return { ok: false, id, ...describe(module) }
    }
    // 800ms 内就退出的进程：退出事件已经错过，这里直接判掉，别等到健康检查超时。
    if (immediate?.code !== undefined) {
      settle(rec, 'failed', 'exited', `进程在就绪前退出 (code=${immediate.code ?? 'null'}${immediate.signal ? `, signal=${immediate.signal}` : ''})，见日志`)
      removeRecordFile(id)
      return { ok: false, id, ...describe(module) }
    }
    if (rec.state === 'failed') return { ok: false, id, ...describe(module) }

    child.once('error', (error) => {
      if (rec.state === 'stopping') return
      try { logStream.end() } catch {}
      settle(rec, 'failed', 'spawn-failed', `命令出错: ${errorText(error)}`)
      if (!rec.servicePid) removeRecordFile(id)
      else writeRecordFile(rec)
    })
    child.once('exit', (code, signal) => {
      rec.child = null
      try { logStream.end() } catch {}
      if (rec.state === 'stopping') return           // stop() 自己在等 pid，这里不抢
      const serviceAlive = Boolean(rec.servicePid && deps.pidAlive(rec.servicePid))
      if (rec.state === 'starting') {
        settle(rec, 'failed', 'exited', `包装进程在就绪前退出 (code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})，见日志`)
      } else if (rec.state === 'running') {
        settle(rec, 'failed', 'crashed', `包装进程意外退出 (code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})${serviceAlive ? `；服务进程 pid=${rec.servicePid} 仍在运行，可点“停止”认领` : ''}，见日志`)
      }
      // 关键：异常退出**保留** pidfile。删掉它 = 失去认领残留服务的能力。
      writeRecordFile(rec)
    })

    // 健康检查在后台跑：路由不占长连接，结果通过 /module-layer/events 推给面板。
    void (async () => {
      const deadline = deps.now() + config.healthTimeoutMs
      let healthy = false
      while (deps.now() < deadline && !disposed) {
        if (rec.state !== 'starting') return
        if (await deps.checkHealth(config.port, config.healthPath)) { healthy = true; break }
        await deps.sleep(300)
      }
      if (rec.state !== 'starting') return
      if (healthy) {
        // READY 行没等到（或应用没有 READY）时，用端口监听者兜底记下真实服务 pid。
        if (!rec.servicePid) {
          const listener = await deps.findListenerPid(config.port)
          if (Number.isInteger(listener) && listener > 0) {
            rec.servicePid = listener
            await captureServiceIdentity(rec)
          }
        }
        rec.state = 'running'
        rec.code = null
        rec.error = null
        rec.logTail = []
        logger.info?.(`module-layer: launch ${id} 就绪 :${config.port}`)
        return
      }
      // 超时：先收尸（包装进程 + 已认领的服务进程），再判失败。
      rec.stopRequested = true
      if (rec.pid) deps.killTree(rec.pid)
      if (rec.servicePid && deps.pidAlive(rec.servicePid)) deps.killTree(rec.servicePid)
      await waitGone([rec.pid, rec.servicePid], config.port, config.stopTimeoutMs)
      rec.stopRequested = false
      settle(rec, 'failed', 'health-timeout', `健康检查超时 ${Math.round(config.healthTimeoutMs / 1000)}s：GET ${config.healthPath} 未返回 200`)
      writeRecordFile(rec)   // 保留认领线索，不删 pidfile
    })()

    return { ok: true, id, ...describe(module) }
  }

  async function stop(id, module) {
    let rec = records.get(id)
    if (!rec) rec = hydrateRecord(id)
    const configured = Boolean(module?.launch)
    const configPort = rec?.port ?? (() => {
      const n = normalizeLaunchConfig(module)
      return n.ok ? n.config.port : null
    })()

    if (!rec) {
      // 没有内存记录、也没有 pidfile：如果端口还在监听，说明有进程不归我们认领。
      const busy = configPort ? await deps.probePort(configPort) : false
      if (busy) {
        return {
          ok: false, id, state: 'failed', code: 'no-record', port: configPort, configured,
          error: `没有 ${id} 的启动记录（pidfile 缺失），但端口 ${configPort} 仍在监听；无法确认进程归属，插件不会按端口强杀`,
          logTail: [],
        }
      }
      return { ok: true, id, state: 'stopped', port: configPort, configured, code: null, error: null, logTail: [] }
    }
    if (rec.state === 'stopped') return { ok: true, id, ...snapshot(rec), configured: true }

    records.set(id, rec)
    rec.state = 'stopping'
    rec.stopRequested = true
    rec.logTail = []
    const port = rec.port

    const killed = []
    const skipped = []
    if (rec.pid && deps.pidAlive(rec.pid)) {
      if (wrapperMatches(rec, rec.pid)) { deps.killTree(rec.pid); killed.push(rec.pid) }
      else skipped.push(`包装 pid=${rec.pid} 身份不匹配，未杀`)
    }
    if (rec.servicePid && deps.pidAlive(rec.servicePid)) {
      if (serviceMatches(rec, rec.servicePid)) { deps.killTree(rec.servicePid); killed.push(rec.servicePid) }
      else skipped.push(`服务 pid=${rec.servicePid} 身份不匹配，未杀`)
    }

    const { pidGone, portFree } = await waitGone([rec.pid, rec.servicePid], port, rec.stopTimeoutMs ?? 10_000)
    rec.stopRequested = false

    if (skipped.length) {
      settle(rec, 'failed', 'identity-mismatch', `拒绝杀身份不匹配的进程：${skipped.join('；')}`)
      writeRecordFile(rec)
      return { ok: false, id, ...snapshot(rec), configured: true }
    }
    if (!pidGone) {
      const alive = [rec.pid, rec.servicePid].filter((p) => Number.isInteger(p) && deps.pidAlive(p))
      settle(rec, 'failed', 'stop-timeout', `停止超时：pid=${alive.join(',')} 仍在运行（未按端口强杀）`)
      writeRecordFile(rec)
      return { ok: false, id, ...snapshot(rec), configured: true }
    }
    rec.pid = null
    rec.servicePid = null
    if (!portFree) {
      settle(rec, 'failed', 'orphan', `已记录的进程都退出了，但端口 ${port} 仍被占用（可能是未认领的子进程）；插件不按端口强杀`)
      writeRecordFile(rec)
      return { ok: false, id, ...snapshot(rec), configured: true }
    }
    settle(rec, 'stopped', null, null)
    removeRecordFile(id)
    return { ok: true, id, ...snapshot(rec), configured: true, killed }
  }

  async function status(module) {
    return { ok: true, id: module?.id, ...describe(module) }
  }

  /**
   * 清理上一轮宿主被强杀留下的进程。
   * 只有「pid 活着 + 命令行与记录一致」才杀；核不上就保留文件并告警（绝不做 pid 复用误杀）。
   */
  async function sweep() {
    let files = []
    try { files = readdirSync(root).filter((f) => /^_launch-.+\.json$/.test(f)) } catch { return { killed: [], kept: [] } }
    const killed = []
    const kept = []
    for (const file of files) {
      let record
      try { record = JSON.parse(readFileSync(join(root, file), 'utf8')) } catch { continue }
      const id = record?.id
      const wrapperPid = Number(record?.pid) || null
      const servicePid = Number(record?.servicePid) || null
      if (!id || (!wrapperPid && !servicePid)) { try { rmSync(join(root, file), { force: true }) } catch {} ; continue }
      const alive = [wrapperPid, servicePid].filter((p) => p && deps.pidAlive(p))
      if (!alive.length) { try { rmSync(join(root, file), { force: true }) } catch {} ; continue }

      const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
      const killedHere = []
      const keptReasons = []

      if (wrapperPid && deps.pidAlive(wrapperPid)) {
        const cmdline = deps.identity(wrapperPid, platform)
        const matches = Boolean(cmdline) && cmdline.includes(String(record.command ?? ''))
          && (record.args ?? []).every((arg) => cmdline.includes(String(arg)))
        if (matches) { deps.killTree(wrapperPid, platform); killedHere.push(wrapperPid) }
        else keptReasons.push(`包装 pid=${wrapperPid} ${cmdline ? '命令行与记录不一致' : '身份读不到'}，未杀`)
      }
      if (servicePid && deps.pidAlive(servicePid)) {
        const cmdline = deps.identity(servicePid, platform)
        const matches = Boolean(cmdline) && (
          (record.serviceCmdline && norm(cmdline) === norm(record.serviceCmdline))
          || (!record.serviceCmdline && cmdline.includes(String(record.port)))
        )
        if (matches) { deps.killTree(servicePid, platform); killedHere.push(servicePid) }
        else keptReasons.push(`服务 pid=${servicePid} ${cmdline ? '命令行与记录不一致' : '身份读不到'}，未杀`)
      }

      const { pidGone } = await waitGone([wrapperPid, servicePid], Number(record.port), 5000)
      if (pidGone) {
        killed.push({ id, pids: [wrapperPid, servicePid].filter(Boolean) })
        try { rmSync(join(root, file), { force: true }) } catch {}
      } else {
        kept.push({ id, pids: killedHere, reason: keptReasons.join('；') || '清理超时' })
        logger.warn?.(`module-layer: launch sweep 保留 ${file}：${kept.at(-1).reason}`)
      }
    }
    if (killed.length) logger.info?.(`module-layer: launch sweep 清理 ${killed.length} 个遗留进程`)
    return { killed, kept }
  }

  // 宿主正常退出（process.exit 前）的兜底：同步 taskkill，异步来不及。
  const onExit = () => {
    for (const rec of records.values()) {
      for (const pid of [rec.pid, rec.servicePid]) {
        if (!pid || !deps.pidAlive(pid)) continue
        try {
          if (platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 })
          else { try { process.kill(-pid, 'SIGTERM') } catch { process.kill(pid, 'SIGTERM') } }
        } catch {}
      }
    }
  }
  process.on('exit', onExit)

  async function disposeAll() {
    if (disposed) return { stopped: [] }
    disposed = true
    const stopped = []
    const deadline = deps.now() + 8000
    await Promise.all([...records.values()].map(async (rec) => {
      const pids = [rec.pid, rec.servicePid].filter((p) => p && deps.pidAlive(p))
      if (!pids.length) return
      for (const pid of pids) deps.killTree(pid)
      const budget = Math.max(500, Math.min(4000, deadline - deps.now()))
      const { pidGone } = await waitGone(pids, rec.port, budget)
      if (pidGone) { stopped.push(rec.id); try { rmSync(pidFile(rec.id), { force: true }) } catch {} }
    }))
    try { process.off('exit', onExit) } catch {}
    return { stopped }
  }

  return { describe, start, stop, status, sweep, disposeAll, normalize: normalizeLaunchConfig, records }
}

export { DEFAULTS as LAUNCH_DEFAULTS, STATES as LAUNCH_STATES }