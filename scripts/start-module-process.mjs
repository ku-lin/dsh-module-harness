// process 隔离模块的启动器（通用）。
//
// 用途：isolation:"process" 的模块有自己的 DSH_HOME + 端口，必须另起进程。
// 由 dsh-module-layer 的 /process/start 端点调用，也可手工跑。
//
// 用法：
//   node start-module-process.mjs ark
//   node start-module-process.mjs ark --status      # 只看状态
//   node start-module-process.mjs ark --stop
//
// 设计约束（与 start-3081.mjs 同样的踩坑记录）：
//   - 不用 Start-Process / cmd /c：它们会在启动 shell 退出时带走 node 子进程
//   - 不用 stdout 传结果：改用状态文件，因为 PowerShell 下 stdout 会被编码破坏
//   - ROOT 必须由调用方给（argv/环境变量都可），import.meta.url 与 cwd 都不可信
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { openSync, existsSync, unlinkSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = process.env.DSH_MODULE_ROOT?.trim() || process.cwd()

const args = process.argv.slice(2)
const moduleId = args.find((a) => !a.startsWith('--'))
const mode = args.includes('--stop') ? 'stop' : args.includes('--status') ? 'status' : 'start'

if (!moduleId) {
  console.error('用法: node start-module-process.mjs <moduleId> [--status|--stop]')
  process.exit(2)
}

// ── 读 module.json
const modDir = join(ROOT, 'modules', moduleId)
const modJsonPath = join(modDir, 'module.json')
if (!existsSync(modJsonPath)) {
  console.error(`找不到 ${modJsonPath}`)
  process.exit(2)
}

// 注意：必须去 BOM，PowerShell 的 Set-Content 会写 EF BB BF，JSON.parse 会因此抛错。
const rawMeta = readFileSync(modJsonPath, 'utf8').replace(/^\uFEFF/, '')
let meta
try {
  meta = JSON.parse(rawMeta)
} catch (e) {
  console.error(`module.json 解析失败: ${e.message}`)
  process.exit(2)
}

if (meta.isolation !== 'process') {
  console.error(`模块 ${moduleId} 的 isolation 是 "${meta.isolation}"，不是 process，不该用本脚本`)
  process.exit(2)
}

const testPort = Number(process.env.MODULE_LAYER_PROCESS_TEST_PORT ?? '')
const port = meta.id === 'ark' && Number.isInteger(testPort) && testPort >= 1024 && testPort <= 65535 ? testPort : meta.port
const homeRel = meta.home ?? `modules/${moduleId}/home`
const DSH_HOME = join(ROOT, homeRel)
const profileName = meta.profile ?? moduleId

const require = createRequire(import.meta.url)
const BIN = process.env.DSH_CLI_ENTRY?.trim() || require.resolve('@deepseek-ai/dsh/lib/bin.js')
const OUT = join(ROOT, `_${moduleId}.out.log`)
const ERR = join(ROOT, `_${moduleId}.err.log`)
const STATUS = join(ROOT, `_${moduleId}.status`)
const PIDFILE = join(ROOT, `_${moduleId}.pid`)

const log = (line) => appendFileSync(STATUS, line + '\n', 'utf8')

/** 端口是否已在监听（用 TCP 探测，比 HTTP 更早、更准）。 */
const isListening = async (p) => {
  const net = await import('node:net')
  return await new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: p })
    const done = (v) => { try { sock.destroy() } catch {} ; resolve(v) }
    sock.setTimeout(1200)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

/** 读 pidfile（若存在且进程还活着）。 */
const livePid = () => {
  if (!existsSync(PIDFILE)) return undefined
  const pid = Number(readFileSync(PIDFILE, 'utf8').trim())
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try {
    process.kill(pid, 0)
    return pid
  } catch {
    return undefined
  }
}

if (mode === 'status') {
  const pid = livePid()
  const listening = await isListening(port)
  writeFileSync(STATUS, '', 'utf8')
  log(`module=${moduleId}`)
  log(`port=${port}`)
  log(`pid=${pid ?? '(none)'}`)
  log(`listening=${listening}`)
  log(`home=${DSH_HOME}`)
  process.exit(listening ? 0 : 1)
}

if (mode === 'stop') {
  const pid = livePid()
  writeFileSync(STATUS, '', 'utf8')
  if (pid === undefined) {
    // pid 已不在：可能是"已停"（正常幂等）也可能是"pid 丢了但端口还占"（异常）
    if (await isListening(port)) {
      // 端口还占着但不知道是谁 —— 绝不按端口扫杀（3080 是用户常驻实例）
      log(`WARN: port ${port} still listening but pid unknown; 未强杀`)
      process.exit(1)
    }
    log('no live pid; nothing to stop')
    process.exit(0)
  }

  // 只杀自己记下的 pid，绝不按端口扫杀（3080 是用户的常驻实例，误杀代价极高）
  try {
    process.kill(pid)
  } catch (e) {
    log(`kill failed: ${e.message}`)
  }

  // 等它真的退出 **并且端口真的释放**。
  //
  // 只等 pid 消失是不够的（实测踩到）：进程进入退出流程后 pid 立刻不可 signal，
  // 但监听套接字要再过一会儿才释放。此时若上层去探端口会得到"还在监听"，
  // 与"stop 已成功"矛盾，表现为 flaky。
  const deadline = Date.now() + 20_000
  let pidGone = false
  let portFree = false
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250))
    if (!pidGone) {
      try { process.kill(pid, 0) } catch { pidGone = true }
    }
    if (pidGone) {
      portFree = !(await isListening(port))
      if (portFree) break
    }
  }
  try { unlinkSync(PIDFILE) } catch {}

  if (!pidGone) {
    log(`stop timeout: pid=${pid} 仍未退出`)
    process.exit(1)
  }
  if (!portFree) {
    // pid 退了但端口没放 —— 少见，如实报出来而不是假装成功
    log(`pid=${pid} 已退出，但端口 ${port} 仍被占用`)
    process.exit(1)
  }
  log(`stopped pid=${pid}`)
  process.exit(0)
}

// ── start
if (!existsSync(BIN)) {
  writeFileSync(STATUS, `bin missing: ${BIN}\n`, 'utf8')
  process.exit(1)
}

const already = livePid()
if (already !== undefined && await isListening(port)) {
  writeFileSync(STATUS, `already running pid=${already} port=${port}\n`, 'utf8')
  process.exit(0)
}

writeFileSync(STATUS, `starting ${new Date().toISOString()}\n`, 'utf8')
log(`module=${moduleId} port=${port}`)
log(`root=${ROOT}`)
log(`home=${DSH_HOME}`)
log(`profile=${profileName}`)

for (const f of [OUT, ERR]) {
  if (existsSync(f)) { try { unlinkSync(f) } catch {} }
}
const out = openSync(OUT, 'a')
const err = openSync(ERR, 'a')

const child = spawn(process.execPath, [
  BIN, '--profile', profileName, '--host', '127.0.0.1', '--port', String(port), '--no-open',
], {
  cwd: ROOT,
  detached: true,
  stdio: ['ignore', out, err],
  env: {
    ...process.env,
    DSH_HOME,
    DSH_MODULE_ROOT: ROOT,
  },
})
child.unref()
writeFileSync(PIDFILE, String(child.pid), 'utf8')
log(`spawned pid=${child.pid}`)

const deadline = Date.now() + 120_000
let ready = false
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 700))
  if (await isListening(port)) { ready = true; break }
  // 进程提前死了就别再等
  try { process.kill(child.pid, 0) } catch { break }
}

log(ready ? `ready pid=${child.pid}` : 'timeout-or-died')
if (!ready) {
  log('--- stderr tail ---')
  try {
    const t = readFileSync(ERR, 'utf8').split('\n').slice(-12).join('\n')
    log(t)
  } catch {}
}
process.exit(ready ? 0 : 1)
