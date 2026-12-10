/** The only navigation entry for the module workbench; workspace locks are view state. */
window.__ModuleLoader__.load({
  id: 'dsh-module-harness',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PANEL = 'module-layer'
    // Cordis returns a fresh context proxy for each service lookup. Patch and
    // deduplicate by its underlying identity, while calls keep their receiver.
    const originalSymbol = Symbol.for('cordis.original')
    const unwrap = object => object?.[originalSymbol] ?? object
    const LOCK_PATH = 'M7 10V7a5 5 0 0 1 10 0v3M6 10h12a1 1 0 0 1 1 1v9H5v-9a1 1 0 0 1 1-1Zm6 4v3'

    function installGate(ctx) {
      let disposed = false
      let snapshot = null
      let revision = 0
      let workspaces = new Map()
      let lockedSessions = new Set()
      let signature = ''
      let ui
      let sessionList
      let rawSessionSnapshot
      let sessionProjection
      const patchedServices = new WeakSet()
      const patchedStores = new WeakSet()
      let projectionRevision = -1
      let frame
      let scheduled = false
      let pulling
      let events
      const restorers = []
      const listeners = new Set()
      const stats = { blocked: 0, evacuated: 0, collapsed: 0, lastError: null }
      const esc = (v) => CSS.escape(String(v))
      const lock = (id) => workspaces.get(String(id))
      const isLocked = (id) => Boolean(lock(id)?.locked || lock(id)?.busy)
      const sessionId = (target) => typeof target === 'string' ? target : target?.sessionId
      const blocked = () => { stats.blocked++; return undefined }
      const getUi = () => ctx.get?.('uiWorkspace')
      const style = document.createElement('style')
      style.id = 'module-workspace-lock-style'
      style.textContent = `
[data-module-locked="true"]{cursor:not-allowed!important;opacity:.67}
[data-module-locked="true"] [data-module-folder]{display:inline-flex!important;color:var(--dsw-alias-label-secondary)!important}
[data-module-locked="true"] [data-module-folder]>svg{display:none!important}
[data-module-locked="true"] [data-module-lock-icon]{display:inline-flex!important;width:16px;height:20px;align-items:center}
[data-module-locked="true"] [class*="_chevron"], [data-module-locked="true"] [class*="_rowActions"]{display:none!important}
[data-module-lock-icon]{display:none}
[data-module-group-locked="true"]>[data-module-header]{display:contents}
[data-module-group-locked="true"]>:not([data-module-header]){display:none!important}
[data-module-session-hidden="true"]{display:none!important}
[data-module-busy="true"]{opacity:.5}
`
      document.head.appendChild(style)

      function wrap(object, name, guard) {
        object = unwrap(object)
        if (!object || typeof object[name] !== 'function') return
        const descriptor = Object.getOwnPropertyDescriptor(object, name)
        const original = object[name]
        object[name] = function (...args) { return guard.call(this, original, args) }
        const installed = object[name]
        restorers.push(() => {
          if (object[name] !== installed) return
          if (descriptor) Object.defineProperty(object, name, descriptor)
          else delete object[name]
        })
      }
      function notifyProjection() {
        for (const listener of listeners) { try { listener() } catch {} }
      }
      function installServices() {
        const next = getUi()
        if (!next) return
        ui = next
        const identity = unwrap(next)
        if (patchedServices.has(identity)) return
        patchedServices.add(identity)
        for (const name of ['openWorkspace', 'openWorkspaceSession', 'connectWorkspace', 'connectBlank']) {
          wrap(ui, name, function (original, args) {
            if (args[0] && isLocked(args[0])) {
              blocked()
              return name.startsWith('open') || name.startsWith('connect') ? Promise.resolve(undefined) : undefined
            }
            return original.apply(this, args)
          })
        }
        wrap(ui, 'createInWorkspace', function (original, args) {
          if (isLocked(args[0]?.workspaceId)) { blocked(); return Promise.resolve(undefined) }
          return original.apply(this, args)
        })
        for (const name of ['openSession', 'replaceMain']) wrap(ui, name, function (original, args) {
          if (lockedSessions.has(sessionId(args[0]))) return blocked()
          return original.apply(this, args)
        })
        wrap(ui, 'startSession', function (original, args) {
          if (args[0] && isLocked(args[0])) return blocked()
          if (!args[0] && snapshot) {
            // The existing service otherwise chooses its most recent (possibly locked) account.
            const current = currentId()
            const chosen = [...workspaces.values()].find(w => !w.locked && !w.busy && w.sessionIds?.includes(current))
              ?? [...workspaces.values()].find(w => !w.locked && !w.busy)
            if (!chosen) { this.clearMain?.(); return blocked() }
            args[0] = chosen.workspaceId
          }
          return original.apply(this, args)
        })
        wrap(ui.view, 'setGroupExpanded', function (original, args) {
          if (args[1] === true && isLocked(args[0])) return blocked()
          return original.apply(this, args)
        })
        sessionList = unwrap(ui.sessions?.list)
        if (sessionList && !patchedStores.has(sessionList) && typeof sessionList.getSnapshot === 'function') {
          patchedStores.add(sessionList)
          const targetStore = sessionList
          const originalSessionSnapshot = targetStore.getSnapshot
          const original = originalSessionSnapshot.bind(targetStore)
          targetStore.getSnapshot = () => {
            const raw = original()
            if (!raw || !Array.isArray(raw.ids) || lockedSessions.size === 0) return raw
            if (raw === rawSessionSnapshot && projectionRevision === revision) return sessionProjection
            rawSessionSnapshot = raw
            projectionRevision = revision
            sessionProjection = {
              ...raw,
              ids: raw.ids.filter(id => !lockedSessions.has(id)),
              byId: Object.fromEntries(Object.entries(raw.byId || {}).filter(([id]) => !lockedSessions.has(id))),
            }
            return sessionProjection
          }
          const installedGet = targetStore.getSnapshot
          restorers.push(() => { if (targetStore.getSnapshot === installedGet) targetStore.getSnapshot = originalSessionSnapshot })
          if (typeof targetStore.subscribe === 'function') {
            const originalSubscribe = targetStore.subscribe
            targetStore.subscribe = function (listener) {
              listeners.add(listener)
              const stop = originalSubscribe.call(this, listener)
              return () => { listeners.delete(listener); stop?.() }
            }
            const installedSub = targetStore.subscribe
            restorers.push(() => { if (targetStore.subscribe === installedSub) targetStore.subscribe = originalSubscribe })
          }
        }
      }
      function currentId() { return ui?.mainReference?.sessionId ?? ui?.selection?.getSnapshot?.()?.sessionId }
      function evacuate() {
        const id = currentId()
        if (!id || !lockedSessions.has(id)) return
        // clearMain releases the view only; no archive, delete or engine interruption.
        const viewingWorkbench = frame?.isConnected && frame.getClientRects().length > 0
        ui.clearMain?.()
        // A workbench action may evict an underlying Session without hiding its progress panel.
        if (viewingWorkbench) ctx.layout?.selectPanel?.(PANEL)
        stats.evacuated++
      }
      function mark(row, info) {
        const busy = Boolean(info?.busy)
        const locked = Boolean(info?.locked || busy)
        if (!locked) {
          if (row.dataset.moduleLocked) {
            delete row.dataset.moduleLocked; delete row.dataset.moduleBusy
            row.removeAttribute('aria-disabled')
            row.draggable = true
            const old = row.dataset.moduleOriginalTitle
            if(old !== undefined) { if(old) row.title=old; else row.removeAttribute('title'); delete row.dataset.moduleOriginalTitle }
          }
        } else {
          if (!row.dataset.moduleLocked) row.dataset.moduleOriginalTitle = row.getAttribute('title') || ''
          row.dataset.moduleLocked = 'true'
          row.dataset.moduleBusy = String(busy)
          row.setAttribute('aria-disabled','true')
          row.draggable = false
          row.title = busy ? '模块正在加载或卸载，工作区暂时不可用' : '所属模块未加载，工作区已锁定'
          if (row.getAttribute('aria-expanded') === 'true') {
            ui?.view?.setGroupExpanded?.(info.workspaceId, false)
            stats.collapsed++
          }
          row.setAttribute('aria-expanded','false')
          const folder = row.querySelector('[class*="_folder"]') || row.firstElementChild
          if (folder) {
            folder.dataset.moduleFolder = 'true'
            if (!folder.querySelector('[data-module-lock-icon]')) {
              const icon = document.createElement('span'); icon.dataset.moduleLockIcon = ''
              const svg = document.createElementNS('http://www.w3.org/2000/svg','svg')
              for(const [k,v] of Object.entries({viewBox:'0 0 24 24',width:'16',height:'16',fill:'none',stroke:'currentColor','stroke-width':'1.7','aria-hidden':'true'})) svg.setAttribute(k,v)
              const path = document.createElementNS('http://www.w3.org/2000/svg','path'); path.setAttribute('d',LOCK_PATH)
              svg.append(path);icon.append(svg);folder.append(icon)
            }
          }
        }
        // Primitives wrap rows in a tooltip span. Mark the group, not arbitrary ancestors.
        const header = row.parentElement
        const group = header?.parentElement
        if (group && (group.className || '').includes('_groupSection')) {
          header.dataset.moduleHeader = ''
          if (locked) group.dataset.moduleGroupLocked = 'true'
          else delete group.dataset.moduleGroupLocked
        }
      }
      function paint() {
        scheduled = false
        if (disposed) return
        installServices()
        evacuate()
        document.querySelectorAll('[data-row-key^="workspace:"]').forEach(row => {
          const id = row.dataset.rowKey.slice('workspace:'.length)
          mark(row, lock(id))
        })
        document.querySelectorAll('[data-row-key^="session:"]').forEach(row => {
          const id = row.dataset.rowKey.slice('session:'.length)
          if (lockedSessions.has(id)) row.dataset.moduleSessionHidden='true'
          else delete row.dataset.moduleSessionHidden
        })
      }
      const schedulePaint = () => { if(!scheduled && !disposed) { scheduled=true; requestAnimationFrame(paint) } }
      function receive(next) {
        if (!next || !Array.isArray(next.workspaces)) return
        if (snapshot && Number(next.revision) < Number(snapshot.revision)) return
        snapshot = next
        stats.lastError = null
        const key=next.workspaces.map(w=>`${w.workspaceId}:${Boolean(w.locked)}:${Boolean(w.busy)}:${(w.sessionIds||[]).join(',')}`).join('|')
        if (key !== signature) {
          signature=key; revision++
          workspaces = new Map(next.workspaces.map(w=>[w.workspaceId,w]))
          // A Session shared by accounts is hidden only when every known account is locked.
          const owned = new Map()
          for (const w of next.workspaces) for (const id of w.sessionIds||[]) {
            const states=owned.get(id)||[];states.push(Boolean(w.locked||w.busy));owned.set(id,states)
          }
          lockedSessions=new Set([...owned].filter(([,states])=>states.every(Boolean)).map(([id])=>id))
          installServices()
          for (const w of next.workspaces) if(w.locked||w.busy) ui?.view?.setGroupExpanded?.(w.workspaceId,false)
          evacuate(); notifyProjection()
        }
        schedulePaint()
      }
      async function pull() {
        if (disposed) return
        if (pulling) return pulling
        pulling = fetch('/module-layer/access',{cache:'no-store'}).then(r=>{if(!r.ok)throw Error(`HTTP ${r.status}`);return r.json()})
          .then(receive).catch(e=>{stats.lastError=String(e?.message||e)}).finally(()=>{pulling=null})
        return pulling
      }
      function rejectEvent(event) {
        const el = event.target instanceof Element ? event.target.closest('[data-row-key]') : null
        if (!el) return
        const key=el.dataset.rowKey||''
        const denied = key.startsWith('workspace:') ? isLocked(key.slice(10)) : key.startsWith('session:') && lockedSessions.has(key.slice(8))
        if (denied) { event.preventDefault();event.stopImmediatePropagation();stats.blocked++ }
      }
      function message(event) {
        if(event.origin!==location.origin || event.source!==frame?.contentWindow) return
        if(event.data?.type==='dsh:module-access') { void pull(); return }
        if(event.data?.type==='dsh:open-workspace') {
          const id=String(event.data.workspaceId||'')
          const w=lock(id)
          if(!w||w.locked||w.busy) return blocked()
          const existing=(ui?.workspaces?.list?.getSnapshot?.()?.items||[]).find(item=>item.workspaceId===id)?.sessionIds||w.sessionIds||[]
          if(existing.length) ui?.openSession?.(existing[0])
          else ui?.openWorkspace?.(id)
        }
      }
      const observer=new MutationObserver(schedulePaint)
      observer.observe(document.body,{childList:true,subtree:true})
      for(const type of ['click','dblclick','keydown','contextmenu','dragstart','pointerdown']) document.addEventListener(type,rejectEvent,true)
      window.addEventListener('message',message)
      const timer=setInterval(()=>{installServices();void pull();schedulePaint()},1000)
      try {
        events=new EventSource('/module-layer/events')
        events.onmessage=e=>{try{receive(JSON.parse(e.data))}catch{}}
      } catch {}
      void pull();installServices();schedulePaint()
      const debug = {
        snapshot:()=>({revision,workspaces:[...workspaces.values()],lockedSessionIds:[...lockedSessions],selectedSession:currentId()||null,...stats}),
        refresh:pull,
        openSession:id=>getUi()?.openSession?.(id),
        openWorkspace:id=>getUi()?.openWorkspace?.(id),
        closeView:()=>getUi()?.clearMain?.(),
      }
      window.__DSH_MODULE_GATE__=debug
      return {
        setFrame:el=>{frame=el},
        dispose:()=>{
          disposed=true;clearInterval(timer);events?.close();observer.disconnect()
          for(const type of ['click','dblclick','keydown','contextmenu','dragstart','pointerdown'])document.removeEventListener(type,rejectEvent,true)
          window.removeEventListener('message',message)
          for(const restore of restorers.reverse())restore()
          document.querySelectorAll('[data-module-locked]').forEach(row=>mark(row,undefined))
          document.querySelectorAll('[data-module-session-hidden],[data-module-group-locked]').forEach(el=>{
            delete el.dataset.moduleSessionHidden;delete el.dataset.moduleGroupLocked
          })
          document.querySelectorAll('[data-module-lock-icon]').forEach(el=>el.remove())
          document.querySelectorAll('[data-module-folder],[data-module-header]').forEach(el=>{delete el.dataset.moduleFolder;delete el.dataset.moduleHeader})
          style.remove()
          if(window.__DSH_MODULE_GATE__===debug)delete window.__DSH_MODULE_GATE__
        },
      }
    }
    function Icon({size=16}) {
      return h('svg',{width:size,height:size,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',strokeWidth:1.6},
        h('rect',{x:3,y:3,width:7,height:7,rx:1.5}),h('rect',{x:14,y:3,width:7,height:7,rx:1.5}),
        h('rect',{x:3,y:14,width:7,height:7,rx:1.5}),h('rect',{x:14,y:14,width:7,height:7,rx:1.5}))
    }
    return {
      inject:['slots'],
      apply(ctx) {
        let gate
        ctx.effect(()=>{gate=installGate(ctx);return()=>gate.dispose()},'module workspace access guard')
        const Page=()=>h('iframe',{
          src:'/workbench/', title:'模块工作台', 'data-module-workbench-frame':'', ref:el=>gate?.setFrame(el),
          style:{width:'100%',height:'100%',border:0,display:'block',background:'transparent'},
        })
        ctx.slots.inject('main',()=>ctx.slots.register({name:'main',key:PANEL},Page))
        ctx.slots.inject('sidebar.panellist',()=>ctx.slots.register({name:'sidebar.panellist',id:PANEL,order:5,label:'模块'},Icon))
      },
    }
  },
})
