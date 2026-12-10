import * as React from 'react'
import { cn } from '@/lib/utils'
import { makeClient, type Mode, type Info } from '@/clients'

/* ════════════════════════════════════════════════════════════════════════════
   模块工作台

   信息架构（这是本页真正的东西，跟参照页的"数据看板"无关）：
     左：模块坞   —— 4 个模块，隔离方式 / 端口 / 是否挂载 / 归属工区数
     中：主台面   —— 选中模块的就绪检查、加载范围、插件捆绑、进程动作
     右：工区 + 进程 —— 工区便签网格（会话数、归属），以及端口/pid 现状
     上：宿主与总量；下：数据来源与只读边界

   数据全部来自 /api/state（本地后端读磁盘 + 探端口），前端不直连 DSH。
   ════════════════════════════════════════════════════════════════════════════ */

type ModuleRow = {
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

type WorkspaceRow = {
  id: string
  title: string
  path: string
  sessionCount: number
  updatedAt: string | null
  moduleIds: string[]
}

type State = {
  generatedAt: string
  root: string
  host: { port: number; pid: number | null; listening: boolean; profile: string; storage: string }
  current: string | null
  currentPersisted: string | null
  modules: ModuleRow[]
  workspaces: WorkspaceRow[]
  totals: { modules: number; workspaces: number; sessions: number; running: number; unassigned: number }
  sources: string[]
  degraded?: string
}

const ACCENTS = ['#9c8bff', '#7be0a0', '#f2c46b', '#6bd3f2', '#f49ac2', '#a3e635']

function accentForModule(list: ModuleRow[], id: string) {
  const i = list.findIndex((m) => m.id === id)
  return ACCENTS[(i < 0 ? 0 : i) % ACCENTS.length]
}

function moduleStatus(m: ModuleRow): { tone: 'good' | 'idle' | 'warn'; text: string } {
  if (m.isolation === 'process') {
    if (m.process.listening) return { tone: 'good', text: `独立进程运行中 · :${m.port}` }
    if (m.process.pidStale) return { tone: 'warn', text: `pid 残留 · :${m.port}` }
    return { tone: 'idle', text: `独立进程未运行 · :${m.port}` }
  }
  if (m.mounted) return { tone: 'good', text: `已挂载 · ${m.workspaceIds.length} 个工区` }
  return { tone: 'idle', text: m.autostart ? '常驻宿主（未绑定工区）' : '未挂载' }
}

const DOT: Record<'good' | 'idle' | 'warn' | 'bad', string> = {
  good: 'bg-[var(--good)]',
  idle: 'bg-white/30',
  warn: 'bg-[var(--warn)]',
  bad: 'bg-[var(--bad)]',
}

/* ── 面板壳 ─────────────────────────────────────────────────────────────── */
function Panel({
  title,
  aside,
  className,
  bodyClassName,
  children,
}: {
  title: React.ReactNode
  aside?: React.ReactNode
  className?: string
  bodyClassName?: string
  children: React.ReactNode
}) {
  return (
    <section
      className={cn(
        'flex min-h-0 flex-col rounded-2xl border border-[var(--bd)] bg-[var(--card2)]',
        'shadow-[inset_0_1px_0_rgba(255,255,255,.06)] backdrop-blur-xl',
        className,
      )}
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-[var(--bd)] px-3.5 py-2.5">
        <h2 className="text-[12.5px] font-semibold tracking-[0.04em] text-[var(--tx)]">{title}</h2>
        <div className="ml-auto flex items-center gap-2 text-[11px] text-[var(--tx3)]">{aside}</div>
      </header>
      <div className={cn('min-h-0 flex-1', bodyClassName)}>{children}</div>
    </section>
  )
}

function Badge({
  children,
  tone = 'neutral',
}: {
  children: React.ReactNode
  tone?: 'neutral' | 'accent' | 'good' | 'warn'
}) {
  const tones = {
    neutral: 'border-white/12 bg-white/[0.05] text-[var(--tx2)]',
    accent: 'border-[color:rgba(156,139,255,.38)] bg-[var(--acc2)] text-[#cfc6ff]',
    good: 'border-[color:rgba(123,224,160,.32)] bg-[color:rgba(123,224,160,.12)] text-[#b9f2cc]',
    warn: 'border-[color:rgba(242,196,107,.32)] bg-[color:rgba(242,196,107,.12)] text-[#f6dfae]',
  } as const
  return (
    <span className={cn('rounded-full border px-1.5 py-[1px] text-[10.5px] leading-4', tones[tone])}>
      {children}
    </span>
  )
}

/* ── 图标 ───────────────────────────────────────────────────────────────── */
function ModuleIcon({ name, className }: { name: string; className?: string }) {
  const common = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className: cn('h-[18px] w-[18px]', className),
  }
  switch (name) {
    case 'gamepad':
      return (
        <svg {...common}>
          <path d="M7 12h4M9 10v4M15.5 11.2h.01M17.8 13.2h.01" />
          <path d="M6.5 7.5h11a3.5 3.5 0 0 1 3.4 4.3l-1 4.4a2.6 2.6 0 0 1-4.6 1L14 16h-4l-1.3 1.2a2.6 2.6 0 0 1-4.6-1l-1-4.4A3.5 3.5 0 0 1 6.5 7.5Z" />
        </svg>
      )
    case 'shield':
      return (
        <svg {...common}>
          <path d="M12 3.5 19 6v5.5c0 4.3-2.9 7.6-7 9-4.1-1.4-7-4.7-7-9V6l7-2.5Z" />
          <path d="m9.2 12 2 2 3.6-3.8" />
        </svg>
      )
    case 'search':
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="6.2" />
          <path d="m15.6 15.6 3.4 3.4" />
        </svg>
      )
    case 'home':
      return (
        <svg {...common}>
          <path d="M4.5 10.5 12 4l7.5 6.5V19a1 1 0 0 1-1 1h-4v-5h-5v5h-4a1 1 0 0 1-1-1v-8.5Z" />
        </svg>
      )
    default:
      return (
        <svg {...common}>
          <path d="M12 3.5 20 8v8l-8 4.5L4 16V8l8-4.5Z" />
          <path d="M4 8l8 4.5L20 8M12 12.5V20" />
        </svg>
      )
  }
}

/* ── 顶栏 ───────────────────────────────────────────────────────────────── */
function Header({
  state,
  onRefresh,
  refreshing,
  auto,
}: {
  state: State
  onRefresh: () => void
  refreshing: boolean
  auto: boolean
}) {
  const current = state.modules.find((m) => m.id === state.current)
  const stamp = new Date(state.generatedAt)
  const hhmmss = stamp.toLocaleTimeString('zh-CN', { hour12: false })

  return (
    <header className="flex shrink-0 items-center gap-3.5 rounded-2xl border border-[var(--bd)] bg-[var(--bg)] px-4 py-2.5 backdrop-blur-2xl shadow-[inset_0_1px_0_rgba(255,255,255,.07)]">
      <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-[#8b74ff] to-[#2dd4bf] text-[15px] font-semibold text-white/95 shadow-[0_8px_24px_-10px_rgba(139,116,255,.9)]">
        台
      </div>
      <div className="min-w-0">
        <div className="flex items-baseline gap-2">
          <h1 className="text-[16px] font-semibold tracking-[0.02em] text-[var(--tx)]">模块工作台</h1>
          <span className="truncate text-[11px] text-[var(--tx3)]">Module Workbench</span>
        </div>
        <div className="mt-[2px] flex items-center gap-2 text-[11px] text-[var(--tx3)]">
          <span className="font-mono">{state.root}</span>
          <span className="text-white/20">·</span>
          <span>
            宿主 {state.host.port ? `127.0.0.1:${state.host.port}` : '本机 DSH'}
            {state.host.pid ? ` · pid ${state.host.pid}` : ''}
          </span>
          <span className="text-white/20">·</span>
          <span>profile {state.host.profile}</span>
        </div>
      </div>

      <div className="ml-4 flex items-center gap-2">
        {current ? (
          <div className="flex items-center gap-2 rounded-full border border-[color:rgba(156,139,255,.34)] bg-[var(--acc2)] px-3 py-1">
            <span className="text-[10.5px] tracking-[0.08em] text-[#cfc6ff]">当前模块</span>
            <span className="text-[12.5px] font-medium text-white">{current.name}</span>
          </div>
        ) : (
          <div className="rounded-full border border-white/12 bg-white/[0.05] px-3 py-1 text-[11.5px] text-[var(--tx3)]">
            未选模块
          </div>
        )}
      </div>

      <div className="ml-auto flex items-center gap-2">
        <Stat label="模块" value={state.totals.modules} />
        <Stat label="工区" value={state.totals.workspaces} />
        <Stat label="会话" value={state.totals.sessions} />
        <Stat label="运行中" value={state.totals.running} tone="good" />
        <button
          type="button"
          onClick={onRefresh}
          className="flex items-center gap-1.5 rounded-full border border-white/15 bg-white/[0.07] px-3 py-1.5 text-[11.5px] text-[var(--tx2)] transition-colors hover:bg-white/[0.13] hover:text-white"
          title="重新读取磁盘状态并重新探端口"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.8}
            strokeLinecap="round"
            className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')}
          >
            <path d="M20 11a8 8 0 1 0-2.3 5.7" />
            <path d="M20 4.5V11h-6" />
          </svg>
          刷新
        </button>
        <div className="flex items-center gap-1.5 rounded-full border border-white/10 px-2.5 py-1.5 text-[10.5px] text-[var(--tx3)]">
          <span className={cn('h-1.5 w-1.5 rounded-full', auto ? 'bg-[var(--good)]' : 'bg-white/30')} />
          {auto ? '自动 15s' : '已暂停'} · {hhmmss}
        </div>
      </div>
    </header>
  )
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'good' }) {
  return (
    <div className="flex items-baseline gap-1.5 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1">
      <span className="text-[10.5px] text-[var(--tx3)]">{label}</span>
      <span
        className={cn(
          'text-[13.5px] font-semibold tabular-nums',
          tone === 'good' ? 'text-[var(--good)]' : 'text-[var(--tx)]',
        )}
      >
        {value}
      </span>
    </div>
  )
}

/* ── 模块坞 ─────────────────────────────────────────────────────────────── */
function ModuleDock({
  modules,
  selected,
  onSelect,
}: {
  modules: ModuleRow[]
  selected: string | null
  onSelect: (id: string) => void
}) {
  return (
    <Panel
      title="模块坞"
      aside={<span className="tabular-nums">{modules.length} 个</span>}
      className="min-h-0"
      bodyClassName="thin-scroll overflow-y-auto p-2 space-y-1.5"
    >
      {modules.map((m) => {
        const st = moduleStatus(m)
        const active = m.id === selected
        const accent = accentForModule(modules, m.id)
        return (
          <button
            key={m.id}
            type="button"
            onClick={() => onSelect(m.id)}
            className={cn(
              'group w-full rounded-xl border px-3 py-2.5 text-left transition-all',
              active
                ? 'border-[color:rgba(156,139,255,.45)] bg-[var(--acc2)] shadow-[0_10px_30px_-18px_rgba(156,139,255,.9)]'
                : 'border-[var(--bd)] bg-white/[0.025] hover:border-[var(--bd2)] hover:bg-white/[0.06]',
            )}
          >
            <div className="flex items-center gap-2.5">
              <div
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
                style={{
                  color: accent,
                  borderColor: active ? 'rgba(156,139,255,.45)' : 'rgba(255,255,255,.12)',
                  background: active ? 'rgba(156,139,255,.14)' : 'rgba(255,255,255,.05)',
                }}
              >
                <ModuleIcon name={m.icon} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[13.5px] font-medium text-[var(--tx)]">{m.name}</span>
                  {m.isCurrent && <Badge tone="accent">当前</Badge>}
                  {m.autostart && <Badge tone="good">常驻</Badge>}
                </div>
                <div className="truncate text-[10.5px] font-mono text-[var(--tx3)]">{m.id}</div>
              </div>
            </div>

            <div className="mt-2 flex items-center gap-1.5">
              <Badge tone={m.isolation === 'process' ? 'warn' : 'neutral'}>
                {m.isolation === 'process' ? '独立进程' : '常驻内 scope'}
              </Badge>
              {m.port && <Badge>:{m.port}</Badge>}
              <span className="ml-auto flex shrink-0 items-center gap-1 text-[10px] tabular-nums text-[var(--tx3)]">
                <span>{m.workspaceIds.length} 工区</span>
                <span className="text-white/20">·</span>
                <span>{m.sessionCount} 会话</span>
              </span>
            </div>

            <div className="mt-1.5 flex items-center gap-1.5 text-[10.5px] text-[var(--tx2)]">
              <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', DOT[st.tone])} />
              <span className="truncate">{st.text}</span>
            </div>
          </button>
        )
      })}
    </Panel>
  )
}

/* ── 主台面 ─────────────────────────────────────────────────────────────── */
function MainDesk({
  module,
  modules,
  onProcess,
  onModuleAction,
  embed,
  busy,
  notice,
}: {
  module: ModuleRow | null
  modules: ModuleRow[]
  onProcess: (id: string, action: 'start' | 'stop') => void
  onModuleAction: (id: string, kind: 'mount' | 'unmount' | 'switch') => void
  embed: boolean
  busy: string | null
  notice: string | null
}) {
  if (!module) {
    return (
      <Panel title="主台面" className="min-h-0">
        <div className="flex h-full items-center justify-center text-[12.5px] text-[var(--tx3)]">
          左侧选一个模块
        </div>
      </Panel>
    )
  }

  const st = moduleStatus(module)
  const accent = accentForModule(modules, module.id)
  const checks: { label: string; ok: boolean | null; note: string }[] = [
    { label: 'module.json', ok: true, note: module.dir },
    {
      label: '插件捆绑',
      ok: module.bundles.length ? true : null,
      note: module.bundles.length ? module.bundles.map((b) => b.name).join(' · ') : '无捆绑（使用宿主插件集）',
    },
    {
      label: '工区归属',
      ok: module.workspaceIds.length > 0 ? true : false,
      note: module.workspaceIds.length ? `${module.workspaceIds.length} 个工区` : '未绑定任何工区',
    },
    {
      label: '端口监听',
      ok: module.port ? module.process.listening : null,
      note: module.port ? (module.process.listening ? `127.0.0.1:${module.port} 在听` : `127.0.0.1:${module.port} 未监听`) : '常驻内运行，无需独立端口',
    },
  ]
  if (module.isolation === 'process') {
    checks.push({
      label: 'pidfile',
      ok: module.process.pid ? true : module.process.pidStale ? false : null,
      note: module.process.pid ? `pid ${module.process.pid} 存活` : module.process.pidStale ? '残留 pid，进程已退出' : '无 pidfile',
    })
  }

  return (
    <Panel
      title="主台面"
      aside={
        <span className="font-mono text-[10.5px]">
          {module.id} · order {module.order}
        </span>
      }
      className="min-h-0 max-h-[56%] shrink-0"
      bodyClassName="flex min-h-0 flex-col"
    >
      <div className="thin-scroll min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
      {/* 标题区 */}
      <div className="flex items-start gap-3">
        <div
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border"
          style={{ color: accent, borderColor: 'rgba(255,255,255,.14)', background: 'rgba(255,255,255,.06)' }}
        >
          <ModuleIcon name={module.icon} className="h-[22px] w-[22px]" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[19px] font-semibold leading-6 text-[var(--tx)]">{module.name}</h3>
            <Badge tone={module.isolation === 'process' ? 'warn' : 'neutral'}>
              {module.isolation === 'process' ? '隔离：独立进程' : '隔离：常驻内 scope'}
            </Badge>
            {module.autostart && <Badge tone="good">autostart</Badge>}
            {module.isCurrent && <Badge tone="accent">当前模块</Badge>}
          </div>
          <p className="mt-1 text-[12px] leading-5 text-[var(--tx2)]">{module.desc || '（无描述）'}</p>
        </div>
      </div>

      {/* 三格概览 */}
      <div className="grid grid-cols-3 gap-2.5">
        <Metric
          label="隔离方式"
          value={module.isolation === 'process' ? '独立进程' : 'scope'}
          hint={module.isolation === 'process' ? '独立 DSH_HOME + 端口，冷启动约 15s' : '常驻进程内切换，实测 ~0.2ms'}
        />
        <Metric
          label="加载范围"
          value={`${module.workspaceIds.length} 工区`}
          hint={module.workspaceIds.length ? module.workspaceTitles.join(' · ') : '尚未绑定工区（多对多，可跨模块共有）'}
        />
        <Metric
          label="进程"
          value={module.port ? `:${module.port}` : '宿主内'}
          hint={st.text}
          tone={st.tone === 'good' ? 'good' : st.tone === 'warn' ? 'warn' : undefined}
        />
      </div>

      {/* 就绪检查 */}
      <div>
        <SectionTitle>就绪检查</SectionTitle>
        <ul className="mt-2 space-y-1.5">
          {checks.map((c) => (
            <li
              key={c.label}
              className="flex items-center gap-2.5 rounded-lg border border-[var(--bd)] bg-white/[0.025] px-2.5 py-1.5"
            >
              <span
                className={cn(
                  'flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold',
                  c.ok === true && 'bg-[color:rgba(123,224,160,.16)] text-[var(--good)]',
                  c.ok === false && 'bg-[color:rgba(251,113,133,.16)] text-[var(--bad)]',
                  c.ok === null && 'bg-white/[0.07] text-[var(--tx3)]',
                )}
              >
                {c.ok === true ? '✓' : c.ok === false ? '!' : '–'}
              </span>
              <span className="w-[74px] shrink-0 text-[11.5px] text-[var(--tx2)]">{c.label}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-[var(--tx3)]" title={c.note}>
                {c.note}
              </span>
            </li>
          ))}
        </ul>
      </div>

      {/* 加载范围 chips */}
      {module.workspaceTitles.length > 0 && (
        <div>
          <SectionTitle aside={`${module.workspaceIds.length} / 共 27`}>已加载工区</SectionTitle>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {module.workspaceTitles.map((t) => (
              <span
                key={t}
                className="rounded-md border border-[var(--bd)] bg-white/[0.05] px-2 py-1 text-[11px] text-[var(--tx2)]"
              >
                {t}
              </span>
            ))}
            {module.workspaceIds.length > module.workspaceTitles.length && (
              <span className="px-2 py-1 text-[11px] text-[var(--tx3)]">
                +{module.workspaceIds.length - module.workspaceTitles.length}
              </span>
            )}
          </div>
        </div>
      )}

      </div>

      {/* 动作条固定在台面底部，不随内容滚动 */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--bd)] px-4 py-2.5">
        <button
          type="button"
          disabled={!embed || busy === module.id}
          onClick={() => onModuleAction(module.id, 'mount')}
          title={embed ? '把该模块挂载到它已归属的工区（调 /module-layer/mount）' : '独立页没有 DSH 会话，挂载只在内嵌模式可用'}
          className={cn(
            'rounded-lg border px-3 py-1.5 text-[11.5px] transition-colors',
            embed
              ? 'border-[color:rgba(156,139,255,.4)] bg-[var(--acc2)] text-[#cfc6ff] hover:bg-[color:rgba(156,139,255,.28)]'
              : 'cursor-not-allowed border-white/10 bg-white/[0.03] text-white/35',
          )}
        >
          挂载到当前范围
        </button>
        <button
          type="button"
          disabled={!embed || busy === module.id}
          onClick={() => onModuleAction(module.id, 'switch')}
          title={embed ? '把当前模块切成它（调 /module-layer/switch）' : '独立页没有 DSH 会话，切换只在内嵌模式可用'}
          className={cn(
            'rounded-lg border px-3 py-1.5 text-[11.5px] transition-colors',
            embed
              ? 'border-[color:rgba(156,139,255,.4)] bg-white/[0.06] text-[var(--tx)] hover:bg-white/[0.12]'
              : 'cursor-not-allowed border-white/10 bg-white/[0.03] text-white/35',
          )}
        >
          切换为当前模块
        </button>
        {embed && module.mounted && (
          <button
            type="button"
            onClick={() => onModuleAction(module.id, 'unmount')}
            disabled={busy === module.id}
            className="rounded-lg border border-white/15 bg-white/[0.04] px-3 py-1.5 text-[11.5px] text-[var(--tx2)] transition-colors hover:bg-white/[0.1]"
          >
            卸载
          </button>
        )}

        {module.isolation === 'process' && (
          <>
            <button
              type="button"
              onClick={() => onProcess(module.id, 'start')}
              disabled={busy === module.id || module.process.listening}
              className={cn(
                'rounded-lg border px-3 py-1.5 text-[11.5px] transition-colors',
                module.process.listening
                  ? 'cursor-not-allowed border-white/10 bg-white/[0.03] text-white/35'
                  : 'border-[color:rgba(123,224,160,.38)] bg-[color:rgba(123,224,160,.12)] text-[#b9f2cc] hover:bg-[color:rgba(123,224,160,.2)]',
              )}
            >
              {busy === module.id ? '启动中…' : '启动独立进程'}
            </button>
            <button
              type="button"
              onClick={() => onProcess(module.id, 'stop')}
              disabled={busy === module.id || !module.process.listening}
              className={cn(
                'rounded-lg border px-3 py-1.5 text-[11.5px] transition-colors',
                !module.process.listening
                  ? 'cursor-not-allowed border-white/10 bg-white/[0.03] text-white/35'
                  : 'border-[color:rgba(251,113,133,.38)] bg-[color:rgba(251,113,133,.1)] text-[#ffc4cd] hover:bg-[color:rgba(251,113,133,.18)]',
              )}
            >
              停止
            </button>
          </>
        )}
        <span className="ml-auto text-[10.5px] text-[var(--tx3)]">
          {embed ? '内嵌模式：挂载 / 切换 / 进程都走 DSH 自己的路由' : '只读页：挂载 / 切换 / 进程请在 DSH 的模块面板里操作'}
        </span>
      </div>

      {notice && (
        <div className="mx-4 mb-3 shrink-0 whitespace-pre-wrap rounded-lg border border-[var(--bd)] bg-white/[0.04] px-2.5 py-2 font-mono text-[10.5px] leading-5 text-[var(--tx2)]">
          {notice}
        </div>
      )}
    </Panel>
  )
}

function Metric({
  label,
  value,
  hint,
  tone,
}: {
  label: string
  value: string
  hint: string
  tone?: 'good' | 'warn'
}) {
  return (
    <div className="rounded-xl border border-[var(--bd)] bg-white/[0.035] px-3 py-2.5">
      <div className="text-[10.5px] tracking-[0.06em] text-[var(--tx3)]">{label}</div>
      <div
        className={cn(
          'mt-1 text-[15px] font-semibold tabular-nums',
          tone === 'good' && 'text-[var(--good)]',
          tone === 'warn' && 'text-[var(--warn)]',
          !tone && 'text-[var(--tx)]',
        )}
      >
        {value}
      </div>
      <div className="mt-1 line-clamp-2 text-[10.5px] leading-4 text-[var(--tx3)]" title={hint}>
        {hint}
      </div>
    </div>
  )
}

function SectionTitle({ children, aside }: { children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <div className="flex items-baseline gap-2">
      <h4 className="text-[11.5px] font-medium tracking-[0.06em] text-[var(--tx2)]">{children}</h4>
      {aside && <span className="text-[10.5px] tabular-nums text-[var(--tx3)]">{aside}</span>}
    </div>
  )
}

/* ── 工区便签网格 ───────────────────────────────────────────────────────── */
function WorkspaceBoard({
  workspaces,
  modules,
  selectedModule,
}: {
  workspaces: WorkspaceRow[]
  modules: ModuleRow[]
  selectedModule: string | null
}) {
  const [onlyMine, setOnlyMine] = React.useState(false)
  const mine = React.useMemo(
    () => (selectedModule ? workspaces.filter((w) => w.moduleIds.includes(selectedModule)) : []),
    [workspaces, selectedModule],
  )
  const rows = onlyMine && selectedModule ? mine : workspaces
  const unassigned = workspaces.filter((w) => w.moduleIds.length === 0).length

  return (
    <Panel
      title="工区"
      aside={
        <>
          <span className="tabular-nums">
            {rows.length}/{workspaces.length}
          </span>
          <span className="text-white/20">·</span>
          <span>未归属 {unassigned}</span>
          {selectedModule && mine.length > 0 && (
            <button
              type="button"
              onClick={() => setOnlyMine((v) => !v)}
              className={cn(
                'shrink-0 rounded-full border px-2 py-[1px] text-[10.5px] transition-colors',
                onlyMine
                  ? 'border-[color:rgba(156,139,255,.4)] bg-[var(--acc2)] text-[#cfc6ff]'
                  : 'border-white/12 bg-white/[0.05] text-[var(--tx3)] hover:text-white',
              )}
            >
              仅本模块
            </button>
          )}
        </>
      }
      className="min-h-0 flex-1"
      bodyClassName="thin-scroll overflow-y-auto p-2"
    >
      {rows.length === 0 ? (
        <div className="flex h-full items-center justify-center px-4 text-center text-[11.5px] leading-5 text-[var(--tx3)]">
          这个模块还没有绑定工区
          <br />
          （归属是多对多的，可在模块面板里绑定）
        </div>
      ) : (
        <div
          className="grid gap-1.5"
          style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(104px, 1fr))' }}
        >
          {rows.map((w) => {
            const owners = w.moduleIds
              .map((id) => modules.find((m) => m.id === id))
              .filter(Boolean) as ModuleRow[]
            return (
              <div
                key={w.id}
                className="flex h-[74px] flex-col justify-between rounded-xl border border-[var(--bd)] bg-white/[0.035] p-2 transition-colors hover:border-[var(--bd2)] hover:bg-white/[0.07]"
                title={`${w.title}\n${w.path}`}
              >
                <div className="min-w-0">
                  <div className="line-clamp-2 text-[11.5px] font-medium leading-4 text-[var(--tx)]">{w.title}</div>
                  <div className="mt-0.5 truncate font-mono text-[9px] text-[var(--tx3)]">
                    {w.path.replace(/^[A-Za-z]:\\/, '')}
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  {owners.length > 0 ? (
                    owners.slice(0, 3).map((m) => (
                      <span
                        key={m.id}
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ background: accentForModule(modules, m.id) }}
                        title={m.name}
                      />
                    ))
                  ) : (
                    <span className="text-[9.5px] text-[var(--tx2)]">未归属</span>
                  )}
                  <span className="ml-auto rounded bg-white/[0.07] px-1 text-[9.5px] tabular-nums text-[var(--tx2)]">
                    {w.sessionCount} 会话
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Panel>
  )
}

/* ── 进程面板 ───────────────────────────────────────────────────────────── */
function ProcessPanel({
  modules,
  host,
  onProcess,
  busy,
}: {
  modules: ModuleRow[]
  host: State['host']
  onProcess: (id: string, action: 'start' | 'stop') => void
  busy: string | null
}) {
  const procs = modules.filter((m) => m.isolation === 'process' || m.port)
  return (
    <Panel
      title="进程与端口"
      aside={<span>{procs.filter((m) => m.process.listening).length} 在听</span>}
      className="shrink-0"
      bodyClassName="p-2 space-y-1.5"
    >
      <div className="flex items-center gap-2 rounded-lg border border-[color:rgba(156,139,255,.28)] bg-[var(--acc2)] px-2.5 py-1.5">
        <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', host.listening ? DOT.good : DOT.bad)} />
        <span className="text-[11.5px] text-[var(--tx)]">宿主 DSH</span>
        <span className="font-mono text-[10px] text-[var(--tx3)]">{host.port ? `:${host.port}` : '本机'}</span>
        <span className="ml-auto font-mono text-[10px] text-[var(--tx3)]">
          {host.pid ? `pid ${host.pid}` : 'pid —'}
        </span>
        <span className="rounded border border-white/12 px-1.5 text-[9.5px] text-[var(--tx3)]">常驻</span>
      </div>
      {procs.length === 0 && (
        <div className="px-1 py-2 text-[11px] text-[var(--tx3)]">没有需要独立端口的模块</div>
      )}
      {procs.map((m) => {
        const on = m.process.listening
        return (
          <div
            key={m.id}
            className="flex items-center gap-2 rounded-lg border border-[var(--bd)] bg-white/[0.03] px-2.5 py-1.5"
          >
            <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', on ? DOT.good : DOT.idle)} />
            <span className="text-[11.5px] text-[var(--tx)]">{m.name}</span>
            <span className="font-mono text-[10px] text-[var(--tx3)]">:{m.port}</span>
            <span className="ml-auto font-mono text-[10px] text-[var(--tx3)]">
              {on ? `pid ${m.process.pid ?? '—'}` : 'stopped'}
            </span>
            <button
              type="button"
              onClick={() => onProcess(m.id, on ? 'stop' : 'start')}
              disabled={busy === m.id}
              className={cn(
                'rounded border px-1.5 py-[1px] text-[10px] transition-colors',
                on
                  ? 'border-[color:rgba(251,113,133,.32)] text-[#ffc4cd] hover:bg-[color:rgba(251,113,133,.14)]'
                  : 'border-[color:rgba(123,224,160,.32)] text-[#b9f2cc] hover:bg-[color:rgba(123,224,160,.14)]',
                busy === m.id && 'opacity-50',
              )}
            >
              {busy === m.id ? '…' : on ? '停止' : '启动'}
            </button>
          </div>
        )
      })}
    </Panel>
  )
}

/* ── 概览 ───────────────────────────────────────────────────────────────── */
function OverviewPanel({ state }: { state: State }) {
  const scope = state.modules.filter((m) => m.isolation === 'scope').length
  const proc = state.modules.length - scope
  const bound = state.workspaces.filter((w) => w.moduleIds.length > 0).length
  const rows = [
    { label: '模块', value: state.totals.modules, hint: `scope ${scope} · process ${proc}` },
    { label: '工区', value: state.totals.workspaces, hint: `已归属 ${bound} · 未归属 ${state.totals.unassigned}` },
    { label: '会话', value: state.totals.sessions, hint: '落在工区上的会话数' },
    { label: '运行中进程', value: state.totals.running, hint: state.totals.running ? '端口在听' : '全部未启动' },
  ]
  return (
    <Panel title="概览" className="shrink-0" bodyClassName="p-2.5">
      <div className="grid grid-cols-2 gap-1.5">
        {rows.map((r) => (
          <div key={r.label} className="rounded-lg border border-[var(--bd)] bg-white/[0.03] px-2.5 py-2">
            <div className="text-[10.5px] text-[var(--tx3)]">{r.label}</div>
            <div className="mt-0.5 text-[16px] font-semibold tabular-nums text-[var(--tx)]">{r.value}</div>
            <div className="mt-0.5 truncate text-[10px] text-[var(--tx3)]" title={r.hint}>
              {r.hint}
            </div>
          </div>
        ))}
      </div>
    </Panel>
  )
}

/* ── 最近更新 ───────────────────────────────────────────────────────────── */
function RecentPanel({ state }: { state: State }) {
  const rows = React.useMemo(
    () =>
      [...state.workspaces]
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        .slice(0, 6),
    [state.workspaces],
  )
  return (
    <Panel
      title="最近更新工区"
      aside={<span>按 updatedAt</span>}
      className="min-h-0 flex-1"
      bodyClassName="thin-scroll overflow-y-auto p-2 space-y-1.5"
    >
      {rows.map((w) => (
        <div
          key={w.id}
          className="flex items-center gap-2 rounded-lg border border-[var(--bd)] bg-white/[0.025] px-2.5 py-1.5"
        >
          <div className="min-w-0 flex-1">
            <div className="truncate text-[11.5px] text-[var(--tx)]">{w.title}</div>
            <div className="truncate font-mono text-[9.5px] text-[var(--tx3)]">{w.path}</div>
          </div>
          <span className="shrink-0 rounded bg-white/[0.07] px-1 text-[9.5px] tabular-nums text-[var(--tx2)]">
            {w.sessionCount}
          </span>
        </div>
      ))}
      {rows.length === 0 && <div className="px-1 py-2 text-[11px] text-[var(--tx3)]">没有工区</div>}
    </Panel>
  )
}

/* ── 任务 / 会话 / 日志 / 概览（右栏标签页） ────────────────────────────── */
const STATUS_TONE: Record<string, 'good' | 'warn' | 'accent' | 'neutral'> = {
  done: 'good',
  in_progress: 'accent',
  in_review: 'accent',
  todo: 'warn',
  blocked: 'warn',
  backlog: 'neutral',
  canceled: 'neutral',
}

function relTime(ms: number | null | undefined) {
  if (!ms) return '—'
  const d = Date.now() - Number(ms)
  if (!Number.isFinite(d) || d < 0) return '—'
  const m = Math.floor(d / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m} 分钟前`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 小时前`
  return `${Math.floor(h / 24)} 天前`
}

const tail = (p: string | null | undefined, n = 34) => {
  const s = String(p ?? '')
  return s.length > n ? '…' + s.slice(-n) : s
}

function InfoTabs({ state, info }: { state: State; info: Info | null }) {
  const [tab, setTab] = React.useState<'tasks' | 'sessions' | 'logs' | 'overview'>('tasks')
  const tasks = info?.tasks
  const sessions = info?.sessions
  const logs = info?.logs

  const tabs = [
    { id: 'tasks' as const, label: '任务', badge: tasks?.tasks?.length ?? 0 },
    { id: 'sessions' as const, label: '会话', badge: sessions?.sessions?.length ?? 0 },
    { id: 'logs' as const, label: '日志', badge: logs?.lines?.length ?? 0 },
    { id: 'overview' as const, label: '概览', badge: 0 },
  ]

  return (
    <Panel
      title={
        <div className="flex items-center gap-1">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={cn(
                'shrink-0 whitespace-nowrap rounded-md px-1.5 py-1 text-[11.5px] transition-colors',
                tab === t.id
                  ? 'bg-[var(--acc2)] text-[#cfc6ff]'
                  : 'text-[var(--tx3)] hover:bg-white/[0.06] hover:text-[var(--tx)]',
              )}
            >
              {t.label}
              {t.badge > 0 && <span className="ml-1 tabular-nums opacity-60">{t.badge}</span>}
            </button>
          ))}
        </div>
      }
      aside={
        <span className="shrink-0 truncate font-mono text-[9.5px]">
          {tab === 'tasks' ? 'sqlite' : tab === 'sessions' ? 'sessions/*.json' : tab === 'logs' ? 'logs/*.log' : 'module-layer'}
        </span>
      }
      className="min-h-0 flex-1"
      bodyClassName="thin-scroll overflow-y-auto p-2"
    >
      {tab === 'tasks' && (
        <div className="space-y-1.5">
          {tasks?.counts?.length ? (
            <div className="flex flex-wrap gap-1">
              {tasks.counts.map((c) => (
                <Badge key={c.status} tone={STATUS_TONE[c.status] ?? 'neutral'}>
                  {c.status} {c.c}
                </Badge>
              ))}
            </div>
          ) : null}
          {(tasks?.tasks ?? []).map((t) => (
            <div key={t.id} className="flex items-start gap-2 rounded-lg border border-[var(--bd)] bg-white/[0.025] px-2.5 py-1.5">
              <span className="mt-[2px] shrink-0 rounded bg-white/[0.07] px-1 font-mono text-[9.5px] text-[var(--tx2)]">
                {t.identifier}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[11.5px] text-[var(--tx)]" title={t.title}>
                  {t.title}
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[9.5px] text-[var(--tx3)]">
                  <Badge tone={STATUS_TONE[t.status] ?? 'neutral'}>{t.status}</Badge>
                  <span className="truncate">{t.projectKey ?? '—'}</span>
                  <span className="ml-auto shrink-0">{relTime(t.updated_at)}</span>
                </div>
              </div>
            </div>
          ))}
          {!tasks?.tasks?.length && (
            <EmptyState
              text={tasks?.error ? `读取失败：${tasks.error}` : tasks?.empty === 'no-db' ? '没有 taskboard.sqlite' : '任务板里没有未归档任务'}
            />
          )}
        </div>
      )}

      {tab === 'sessions' && (
        <div className="space-y-1.5">
          {(sessions?.sessions ?? []).map((s) => (
            <div key={s.id} className="rounded-lg border border-[var(--bd)] bg-white/[0.025] px-2.5 py-1.5">
              <div className="truncate text-[11.5px] text-[var(--tx)]" title={s.title ?? s.id}>
                {s.title || '（无标题会话）'}
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[9.5px] text-[var(--tx3)]">
                <span className="truncate" title={s.cwd ?? ''}>
                  {tail(s.cwd, 26)}
                </span>
                <span className="ml-auto shrink-0">{relTime(s.mtime)}</span>
              </div>
            </div>
          ))}
          {!sessions?.sessions?.length && (
            <EmptyState text={sessions?.error ? `读取失败：${sessions.error}` : '没有可读的会话文件'} />
          )}
        </div>
      )}

      {tab === 'logs' && (
        <div className="space-y-1">
          {logs?.lines?.length ? (
            <pre className="whitespace-pre-wrap break-all rounded-lg border border-[var(--bd)] bg-black/30 p-2 font-mono text-[9.5px] leading-4 text-[var(--tx2)]">
              {logs.lines.join('\n')}
            </pre>
          ) : (
            <EmptyState text={logs?.error ? `读取失败：${logs.error}` : logs?.empty === 'no-logs-dir' ? '没有 logs 目录' : '日志为空'} />
          )}
        </div>
      )}

      {tab === 'overview' && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-1.5">
            {[
              { label: '模块', value: state.totals.modules, hint: `scope ${state.modules.filter((m) => m.isolation === 'scope').length} · process ${state.modules.filter((m) => m.isolation === 'process').length}` },
              { label: '工区', value: state.totals.workspaces, hint: `未归属 ${state.totals.unassigned}` },
              { label: '会话', value: state.totals.sessions, hint: '落在工区上' },
              { label: '运行中', value: state.totals.running, hint: state.totals.running ? '端口在听' : '全部未启动' },
            ].map((r) => (
              <div key={r.label} className="rounded-lg border border-[var(--bd)] bg-white/[0.03] px-2.5 py-2">
                <div className="text-[10.5px] text-[var(--tx3)]">{r.label}</div>
                <div className="mt-0.5 text-[16px] font-semibold tabular-nums text-[var(--tx)]">{r.value}</div>
                <div className="truncate text-[10px] text-[var(--tx3)]">{r.hint}</div>
              </div>
            ))}
          </div>
          <SectionTitle>最近更新工区</SectionTitle>
          <div className="space-y-1">
            {[...state.workspaces]
              .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
              .slice(0, 5)
              .map((w) => (
                <div key={w.id} className="flex items-center gap-2 rounded-lg border border-[var(--bd)] bg-white/[0.025] px-2.5 py-1.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[11.5px] text-[var(--tx)]">{w.title}</div>
                    <div className="truncate font-mono text-[9.5px] text-[var(--tx3)]">{w.path}</div>
                  </div>
                  <span className="shrink-0 rounded bg-white/[0.07] px-1 text-[9.5px] tabular-nums text-[var(--tx2)]">
                    {w.sessionCount}
                  </span>
                </div>
              ))}
          </div>
        </div>
      )}
    </Panel>
  )
}

function EmptyState({ text }: { text: string }) {
  return (
    <div className="flex h-[88px] items-center justify-center rounded-lg border border-dashed border-white/12 px-3 text-center text-[11px] leading-5 text-[var(--tx3)]">
      {text}
    </div>
  )
}

/* ── 底栏 ───────────────────────────────────────────────────────────────── */
function Footer({ state }: { state: State }) {
  return (
    <footer className="flex shrink-0 flex-wrap items-center gap-2 rounded-2xl border border-[var(--bd)] bg-[var(--bg)] px-3.5 py-2 text-[10.5px] text-[var(--tx3)] backdrop-blur-xl">
      <span className="text-[var(--tx2)]">数据来源</span>
      {state.sources.map((s) => (
        <span key={s} className="rounded border border-white/10 bg-white/[0.04] px-1.5 py-[1px] font-mono">
          {s}
        </span>
      ))}
      <span className="ml-auto">
        只读展示 · 不改任何存储 · 挂载/切换/进程走 DSH 自己的 /module-layer 路由
      </span>
    </footer>
  )
}

/* ── 主体 ───────────────────────────────────────────────────────────────── */
export function Workbench({ mode }: { mode: Mode }) {
  const client = React.useMemo(() => makeClient(mode), [mode])
  const [state, setState] = React.useState<State | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [selected, setSelected] = React.useState<string | null>(null)
  const [refreshing, setRefreshing] = React.useState(false)
  const [auto, setAuto] = React.useState(true)
  const [busy, setBusy] = React.useState<string | null>(null)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [info, setInfo] = React.useState<Info | null>(null)

  const load = React.useCallback(
    async (manual = false) => {
      if (manual) setRefreshing(true)
      try {
        const data = (await client.state()) as State
        setState(data)
        setError(null)
        setSelected((prev) => prev ?? data.current ?? data.modules[0]?.id ?? null)
        void client
          .info()
          .then(setInfo)
          .catch(() => {})
      } catch (e) {
        setError(String((e as Error)?.message || e))
      } finally {
        if (manual) setTimeout(() => setRefreshing(false), 320)
      }
    },
    [client],
  )

  React.useEffect(() => {
    void load()
  }, [load])

  React.useEffect(() => {
    if (!auto) return
    const t = setInterval(() => void load(), 15_000)
    return () => clearInterval(t)
  }, [auto, load])

  const runProcess = React.useCallback(
    async (id: string, action: 'start' | 'stop') => {
      setBusy(id)
      setNotice(`${action === 'start' ? '启动' : '停止'} ${id} …`)
      try {
        const r = await client.process(id, action)
        setNotice(r.message)
      } finally {
        setBusy(null)
        void load()
      }
    },
    [client, load],
  )

  const runModuleAction = React.useCallback(
    async (id: string, kind: 'mount' | 'unmount' | 'switch') => {
      setBusy(id)
      setNotice(`${{ mount: '挂载', unmount: '卸载', switch: '切换' }[kind]} ${id} …`)
      try {
        const r =
          kind === 'mount' ? await client.mount(id) : kind === 'unmount' ? await client.unmount(id) : await client.switchTo(id)
        setNotice(r.message)
      } finally {
        setBusy(null)
        void load()
      }
    },
    [client, load],
  )

  if (!state) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="rounded-2xl border border-[var(--bd)] bg-[var(--bg)] px-5 py-4 text-[12.5px] text-[var(--tx2)] backdrop-blur-xl">
          {error ? `读取状态失败：${error}（确认 workbench 后端 :3210 在跑）` : '正在读取模块状态…'}
        </div>
      </div>
    )
  }

  const selectedModule = state.modules.find((m) => m.id === selected) ?? null

  return (
    <>
      <Header state={state} onRefresh={() => void load(true)} refreshing={refreshing} auto={auto} />
      {state.degraded ? (
        <>
          <div className="rounded-2xl border border-[color:rgba(242,196,107,.35)] bg-[color:rgba(242,196,107,.10)] px-4 py-2.5 text-[11.5px] leading-5 text-[var(--tx2)]">
            <span className="mr-2 font-semibold text-[#f6dfae]">本机未安装 module-layer</span>
            所以「模块坞 / 主台面 / 工区 / 进程」暂时没有数据（{state.degraded}）。下面仍是这台机器的真实数据：任务板、最近会话、日志尾、概览。
          </div>
          <div className="grid min-h-0 flex-1 grid-cols-1 gap-3">
            <InfoTabs state={state} info={info} />
          </div>
        </>
      ) : (
      <div className="grid min-h-0 flex-1 grid-cols-[264px_minmax(0,1fr)_344px] gap-3">
        <ModuleDock modules={state.modules} selected={selected} onSelect={setSelected} />

        {/* 中列：上面是模块详情（主台面），下面是工区看板——工区才是主工作区，给它最大的地方 */}
        <div className="flex min-h-0 flex-col gap-3">
          <MainDesk
            module={selectedModule}
            modules={state.modules}
            onProcess={(id, a) => void runProcess(id, a)}
            onModuleAction={(id, k) => void runModuleAction(id, k)}
            embed={mode !== 'dev'}
            busy={busy}
            notice={notice}
          />
          <WorkspaceBoard workspaces={state.workspaces} modules={state.modules} selectedModule={selected} />
        </div>

        {/* 右列：进程 / 概览 / 最近更新，都是"看着就能判断要不要动手"的信息 */}
        <div className="flex min-h-0 flex-col gap-3">
          <ProcessPanel modules={state.modules} host={state.host} onProcess={(id, a) => void runProcess(id, a)} busy={busy} />
          <InfoTabs state={state} info={info} />
        </div>
      </div>
      )}
      <Footer state={state} />
      {error && (
        <div className="pointer-events-none absolute bottom-16 right-4 rounded-lg border border-[color:rgba(251,113,133,.4)] bg-[color:rgba(251,113,133,.12)] px-3 py-2 text-[11px] text-[#ffc4cd]">
          {error}
        </div>
      )}
    </>
  )
}
