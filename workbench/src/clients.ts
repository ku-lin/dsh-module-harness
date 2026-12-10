/**
 * 数据层。两种模式共用一套 State 形状：
 *   dev   —— 独立跑（vite + server.mjs），走 /api/state，进程启停走 /api/process。
 *   embed —— 内嵌在 DSH 页面里，走同源 /module-layer/* 与 /workspaces（带会话 cookie），
 *            挂载/切换/进程全部调 DSH 自己的端点。
 *
 * 为什么 embed 不做"再开一个后端"：内嵌面板和 DSH 同源同会话，直接调它的路由才是真状态；
 * 另起后端只能读磁盘，读不到"当前模块"这种内存态，挂载也无从谈起。
 */

export type ModuleRow = {
  id: string
  name: string
  desc: string
  icon: string
  isolation: 'scope' | 'process'
  autostart: boolean
  order: number
  port: number | null
  home: string | null
  dir: string
  bundles: { id: string; name: string }[]
  workspaceIds: string[]
  workspaceTitles: string[]
  sessionCount: number
  process: { port: number | null; listening: boolean; pid: number | null; pidStale: boolean }
  mounted: boolean
  isCurrent: boolean
}

export type WorkspaceRow = {
  id: string
  title: string
  path: string
  sessionCount: number
  updatedAt: string | null
  moduleIds: string[]
}

export type State = {
  generatedAt: string
  root: string
  host: { port: number; pid: number | null; listening: boolean; profile: string; storage: string }
  current: string | null
  currentPersisted: string | null
  modules: ModuleRow[]
  workspaces: WorkspaceRow[]
  totals: { modules: number; workspaces: number; sessions: number; running: number; unassigned: number }
  sources: string[]
  /** 本机没装 module-layer 时的降级说明（面板仍可用：任务/会话/日志照常） */
  degraded?: string
}

export type TaskRow = {
  id: string
  identifier: string
  title: string
  status: string
  priority: string | null
  assignee: string | null
  updated_at: number
  projectKey: string | null
  projectName: string | null
}
export type TaskInfo = { ok: boolean; tasks: TaskRow[]; counts: { status: string; c: number }[]; error?: string; empty?: string }
export type SessionRow = { id: string; title: string | null; cwd: string | null; createdAt: number | null; mtime: number }
export type SessionInfo = { ok: boolean; sessions: SessionRow[]; error?: string; empty?: string }
export type LogInfo = { ok: boolean; file: string | null; lines: string[]; size?: number; error?: string; empty?: string }
export type Info = { tasks: TaskInfo | null; sessions: SessionInfo | null; logs: LogInfo | null }

export type Mode = 'dev' | 'embed' | 'host'
export type ProcessAction = 'start' | 'stop'

export type Client = {
  mode: Mode
  state: () => Promise<State>
  info: () => Promise<Info>
  process: (id: string, action: ProcessAction) => Promise<{ ok: boolean; message: string }>
  mount: (id: string) => Promise<{ ok: boolean; message: string }>
  unmount: (id: string) => Promise<{ ok: boolean; message: string }>
  switchTo: (id: string) => Promise<{ ok: boolean; message: string }>
}

const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : [])

async function req(url: string, init?: RequestInit) {
  const r = await fetch(url, { cache: 'no-store', ...init })
  const text = await r.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = { raw: text }
  }
  if (!r.ok) throw new Error(`${url} → HTTP ${r.status} ${body?.error ?? ''}`)
  return body
}

const postJson = (url: string, payload: unknown) =>
  req(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  })

/* ── dev：本地后端 ──────────────────────────────────────────────────────── */
const devClient: Client = {
  mode: 'dev',
  state: () => req('/api/state') as Promise<State>,
  info: async () => {
    const [tasks, sessions, logs] = await Promise.all([
      req('/api/tasks').catch((e) => ({ ok: false, error: String(e?.message || e), tasks: [], counts: [] })),
      req('/api/sessions').catch((e) => ({ ok: false, error: String(e?.message || e), sessions: [] })),
      req('/api/logs').catch((e) => ({ ok: false, error: String(e?.message || e), lines: [], file: null })),
    ])
    return { tasks, sessions, logs } as Info
  },
  process: async (id, action) => {
    const b = await postJson('/api/process', { id, action })
    const text = [b.stdout, b.stderr].filter(Boolean).join('\n').split('\n').slice(-6).join('\n')
    return { ok: Boolean(b.ok), message: `${id} ${action} → ${b.ok ? 'ok' : 'failed (exit ' + b.code + ')'}\n${text}` }
  },
  mount: async () => ({ ok: false, message: 'dev 模式不支持挂载：挂载只在 DSH 内嵌模式可用' }),
  unmount: async () => ({ ok: false, message: 'dev 模式不支持卸载：只在 DSH 内嵌模式可用' }),
  switchTo: async () => ({ ok: false, message: 'dev 模式不支持切换：只在 DSH 内嵌模式可用' }),
}

/* ── embed：DSH 同源路由 ────────────────────────────────────────────────── */

/** 把 /module-layer/state + /module-layer/workspaces 的原始返回规范化成工作台的 State。
 *  实测返回（2026-12-01）：
 *    state: { root, current, modules:[{id,name,isolation,autostart,state,rows,port?,listening?}],
 *             assignments:[], generations, persistence, sidebarFilter, errors }
 *    workspaces: { current, available, persistence, sidebarFilter, forCurrent, ownedIds,
 *                  defaultWorkspaceId, workspaces:[{workspaceId,title,path,sessionCount,modules:[]}] }
 *  module-layer 的 state 不带 desc/icon/order，也不带 workspaceIds——归属要从 assignments
 *  或 workspaces[].modules 反推，所以这里两个来源都吃。 */
const ICON_BY_ID: Record<string, string> = {
  example: 'cube',
}

const idOf = (v: any): string => (typeof v === 'string' ? v : String(v?.id ?? v?.moduleId ?? ''))

function normalize(ml: any, ws: any): State {
  const rawModules = arr<any>(ml?.modules)
  const rawWorkspaces = arr<any>(ws?.workspaces)

  const workspaces: WorkspaceRow[] = rawWorkspaces.map((w) => ({
    id: String(w?.workspaceId ?? w?.id ?? ''),
    title: String(w?.title ?? w?.name ?? w?.workspaceId ?? ''),
    path: String(w?.path ?? ''),
    sessionCount: Number.isFinite(w?.sessionCount) ? Number(w.sessionCount) : arr<string>(w?.sessionIds).length,
    updatedAt: w?.updatedAt ?? w?.createdAt ?? null,
    moduleIds: arr<any>(w?.modules).map(idOf).filter(Boolean),
  }))
  const wsById = new Map(workspaces.map((w) => [w.id, w]))

  // assignments: [{ moduleId, workspaceIds }] 或 { [moduleId]: [...] } 都兼容
  const assign = new Map<string, string[]>()
  const rawAssign = ml?.assignments
  if (Array.isArray(rawAssign)) {
    for (const a of rawAssign) {
      const mid = idOf(a?.moduleId ?? a?.id)
      const ids = arr<string>(a?.workspaceIds ?? a?.workspaces).map(idOf).filter(Boolean)
      if (mid && ids.length) assign.set(mid, ids)
    }
  } else if (rawAssign && typeof rawAssign === 'object') {
    for (const [k, v] of Object.entries(rawAssign)) {
      const ids = arr<string>(v as any).map(idOf).filter(Boolean)
      if (ids.length && k !== '__current__') assign.set(k, ids)
    }
  }
  // 反向补充：workspaces[].modules 里写了归属的也算
  for (const w of workspaces) {
    for (const mid of w.moduleIds) {
      if (!assign.has(mid)) assign.set(mid, [])
      if (!assign.get(mid)!.includes(w.id)) assign.get(mid)!.push(w.id)
    }
  }

  const modules: ModuleRow[] = rawModules.map((m: any, i: number) => {
    const id = idOf(m?.id)
    const ownedIds = (assign.get(id) ?? []).filter((x) => wsById.has(x))
    const owned = ownedIds.map((x) => wsById.get(x)).filter(Boolean) as WorkspaceRow[]
    const port = Number.isFinite(m?.port) ? Number(m.port) : null
    const loaded = String(m?.state ?? '') !== '' && String(m?.state ?? '') !== 'not-loaded'
    return {
      id,
      name: String(m?.name ?? id),
      desc: String(m?.desc ?? m?.description ?? ''),
      icon: String(m?.icon ?? ICON_BY_ID[id] ?? 'cube'),
      isolation: m?.isolation === 'process' ? 'process' : 'scope',
      autostart: Boolean(m?.autostart),
      order: Number.isFinite(m?.order) ? Number(m.order) : i,
      port,
      home: m?.home ?? null,
      dir: String(m?.dir ?? ''),
      bundles: arr<any>(m?.rows)
        .filter((r) => r?.state && r.state !== 'not-loaded')
        .map((r) => ({ id: String(r?.id ?? ''), name: String(r?.name ?? r?.id ?? '') })),
      workspaceIds: ownedIds,
      workspaceTitles: owned.slice(0, 8).map((w) => w.title),
      sessionCount: owned.reduce((n, w) => n + w.sessionCount, 0),
      process: {
        port,
        listening: Boolean(m?.listening),
        pid: Number.isFinite(m?.pid) ? Number(m.pid) : null,
        pidStale: Boolean(m?.pidStale),
      },
      mounted: loaded || ownedIds.length > 0,
      isCurrent: String(ml?.current ?? ws?.current ?? '') === id,
    }
  })

  const current = String(ml?.current ?? ws?.current ?? '') || null
  return {
    generatedAt: new Date().toISOString(),
    root: String(ml?.root ?? ''),
    host: {
      port: Number(location.port || 80),
      pid: null,
      listening: true,
      profile: String(ml?.profile ?? 'web'),
      storage: String(ml?.storage ?? ''),
    },
    current,
    currentPersisted: current,
    modules,
    workspaces,
    totals: {
      modules: modules.length,
      workspaces: workspaces.length,
      sessions: workspaces.reduce((n, w) => n + w.sessionCount, 0),
      running: modules.filter((m) => m.process.listening).length,
      unassigned: workspaces.filter((w) => w.moduleIds.length === 0).length,
    },
    sources: ['/module-layer/state', '/module-layer/workspaces', '/module-layer/{mount,switch,process}'],
  }
}

const embedClient: Client = {
  mode: 'embed',
  state: async () => {
    try {
      const ml = await req('/module-layer/state')
      const ws = await req('/module-layer/workspaces').catch(() => null)
      return normalize(ml, ws)
    } catch (e) {
      // 这台宿主没装 module-layer：不要整块报错，降级成"只有任务/会话/日志"的工作台。
      return {
        generatedAt: new Date().toISOString(),
        root: '',
        host: { port: Number(location.port || 80), pid: null, listening: true, profile: 'web', storage: '' },
        current: null,
        currentPersisted: null,
        modules: [],
        workspaces: [],
        totals: { modules: 0, workspaces: 0, sessions: 0, running: 0, unassigned: 0 },
        sources: [],
        degraded: String((e as Error)?.message || e),
      }
    }
  },
  info: async () => {
    const [tasks, sessions, logs] = await Promise.all([
      req('/workbench/tasks?limit=40').catch((e) => ({ ok: false, error: String(e?.message || e), tasks: [], counts: [] })),
      req('/workbench/sessions?limit=12').catch((e) => ({ ok: false, error: String(e?.message || e), sessions: [] })),
      req('/workbench/logs?lines=60').catch((e) => ({ ok: false, error: String(e?.message || e), lines: [], file: null })),
    ])
    return { tasks, sessions, logs } as Info
  },
  process: async (id, action) => {
    const b = await postJson('/module-layer/launch', { id, action }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
    return { ok: Boolean(b?.ok), message: `${id} ${action} → ${b?.ok ? 'ok' : 'failed'} ${b?.error ?? b?.message ?? ''}`.trim() }
  },
  mount: async (id) => {
    const b = await postJson('/module-layer/mount', { id }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
    return { ok: Boolean(b?.ok), message: `挂载 ${id} → ${b?.ok ? 'ok' : 'failed'} ${b?.error ?? ''}`.trim() }
  },
  unmount: async (id) => {
    const b = await postJson('/module-layer/unmount', { id }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
    return { ok: Boolean(b?.ok), message: `卸载 ${id} → ${b?.ok ? 'ok' : 'failed'} ${b?.error ?? ''}`.trim() }
  },
  switchTo: async (id) => {
    const b = await postJson('/module-layer/switch', { id }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
    return { ok: Boolean(b?.ok), message: `切换 ${id} → ${b?.ok ? 'ok' : 'failed'} ${b?.error ?? ''}`.trim() }
  },
}

/* ── host：由 DSH 宿主半发的页（/workbench/*），不依赖 module-layer ───────── */
const hostClient: Client = {
  mode: 'host',
  state: async () => {
    try {
      const ml = await req('/module-layer/state')
      const ws = await req('/module-layer/workspaces').catch(() => null)
      return normalize(ml, ws)
    } catch {
      return req('/workbench/state') as Promise<State>
    }
  },
  info: async () => {
    const [tasks, sessions, logs] = await Promise.all([
      req('/workbench/tasks?limit=40').catch((e) => ({ ok: false, error: String(e?.message || e), tasks: [], counts: [] })),
      req('/workbench/sessions?limit=12').catch((e) => ({ ok: false, error: String(e?.message || e), sessions: [] })),
      req('/workbench/logs?lines=60').catch((e) => ({ ok: false, error: String(e?.message || e), lines: [], file: null })),
    ])
    return { tasks, sessions, logs } as Info
  },
  process: async (id, action) => {
    const b = await postJson('/module-layer/launch', { id, action }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
    return { ok: Boolean(b?.ok), message: `${id} ${action} → ${b?.ok ? 'ok' : 'failed'} ${b?.error ?? ''}`.trim() }
  },
  mount: async (id) => {
    const b = await postJson('/module-layer/mount', { id }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
    return { ok: Boolean(b?.ok), message: `挂载 ${id} → ${b?.ok ? 'ok' : 'failed'} ${b?.error ?? ''}`.trim() }
  },
  unmount: async (id) => {
    const b = await postJson('/module-layer/unmount', { id }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
    return { ok: Boolean(b?.ok), message: `卸载 ${id} → ${b?.ok ? 'ok' : 'failed'} ${b?.error ?? ''}`.trim() }
  },
  switchTo: async (id) => {
    const b = await postJson('/module-layer/switch', { id }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
    return { ok: Boolean(b?.ok), message: `切换 ${id} → ${b?.ok ? 'ok' : 'failed'} ${b?.error ?? ''}`.trim() }
  },
}

export function makeClient(mode: Mode): Client {
  if (mode === 'embed') return embedClient
  if (mode === 'host') return hostClient
  return devClient
}
