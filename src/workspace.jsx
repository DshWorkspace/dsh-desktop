import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import './workspace.css'

const act = (type, args) => invoke('tab_action', { action: { type, ...args } })

const icons = {
  new: 'M4 10h12M10 4v12',
  close: 'M5 5l10 10M15 5 5 15',
  refresh: 'M16.6 9a6.7 6.7 0 1 0-1.4 5M17 4v5h-5',
  manage: 'M9 6l2-2a3.6 3.6 0 0 1 5 5l-2 2M6 9l-2 2a3.6 3.6 0 0 0 5 5l2-2M7.5 12.5l5-5',
  clear: 'M3 5h14M8 5V3h4v2M5 5l1 12h8l1-12M8.5 8.5v5M11.5 8.5v5',
  exit: 'M9 3H4v14h5M9 10h8m-3.5-3.5L17 10l-3.5 3.5',
}

function Icon({ name }) {
  return <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name === 'more' ? [4, 10, 16].map(x => <circle key={x} cx={x} cy="10" r="1.35" stroke="none" fill="currentColor" />)
      : <path d={icons[name]} />}
  </svg>
}

const modes = new Map([
  ['aggregate', ['聚合', 'harness-hub']],
  ['codex', ['Codex', 'codex']],
  ['dsh', ['DSH', 'dsh']],
])
const agentIcons = new Set(['claude', 'grok', 'antigravity', 'opencode'])

function label(tab) {
  // ACP 的自定义 ID 与品牌可以不同。网页只提供标识，图稿始终取自本地。
  const agent = tab.mode?.replace(/^acp:/, '')
  const brand = tab.brand ?? agent
  const [name, icon] = modes.get(tab.mode) ?? [agent, agentIcons.has(brand) ? brand : 'agent']
  const caption = tab.title.replace(/\s+—\s+DeepSeek Harness$/, '').trim()
  const text = tab.error ? '加载失败' : tab.loading ? '加载中…' : caption || 'DSH Web'
  const title = name && name !== text ? name + ' · ' + text : text
  return { icon: tab.mode && icon, text, title }
}

const items = [
  ['refresh', '刷新当前页'], ['manage', '管理连接…'], ['clear', '清除登录…'], ['exit', '退出'],
]

function AppMenu({ id, dismiss }) {
  const ref = useRef()
  useLayoutEffect(() => {
    const menu = ref.current
    // 原生子视图按物理像素裁剪，页面缩放与显示器 DPI 相互独立。
    const resize = () => {
      const { left, top, right, bottom } = menu.getBoundingClientRect()
      const start = menu.parentNode.getBoundingClientRect().bottom
      const radius = parseFloat(getComputedStyle(menu).borderRadius)
      const rect = [left, top - start, right, bottom - start, radius].map(n => Math.round(n * devicePixelRatio))
      invoke('menu_region', { id, rect })
    }
    resize()
    menu.querySelector('button').focus()
    const outside = event => {
      if (!menu.contains(event.target) && !event.target.closest('[aria-haspopup="menu"]')) dismiss()
    }
    document.addEventListener('pointerdown', outside)
    window.addEventListener('blur', dismiss)
    window.addEventListener('resize', resize)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('resize', resize)
      invoke('menu_region', { id, rect: null })
    }
  }, [id])

  function navigate(event) {
    if (event.key === 'Escape') {
      dismiss()
      act('focus')
      return
    }
    const buttons = [...ref.current.querySelectorAll('button')]
    const current = buttons.indexOf(document.activeElement)
    const next = { ArrowDown: current + 1, ArrowUp: current - 1, Home: 0, End: -1,
      Tab: current + (event.shiftKey ? -1 : 1) }[event.key]
    if (typeof next === 'number') {
      event.preventDefault()
      buttons[(next + buttons.length) % buttons.length].focus()
    }
  }
  return <div role="menu" aria-label="应用菜单" ref={ref} onKeyDown={navigate}>
    {items.map(([type, text]) => <button key={type} role="menuitem" onClick={() => {
      dismiss()
      act(type)
    }}><Icon name={type} />{text}</button>)}
  </div>
}

function TabList({ tabs, active }) {
  const strip = useRef()
  const drag = useRef(null)
  const [marker, setMarker] = useState(null)
  useLayoutEffect(() => {
    const current = strip.current.querySelector('[aria-selected="true"]')
    const reveal = () => current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(strip.current)
    return () => observer.disconnect()
  }, [active, tabs.map(t => t.id).join(',')])

  // 使用指针捕获取代系统文件拖放，避免把网页的图片拖放和标签排序混在一起。
  function move(event) {
    const from = drag.current
    if (!from || from.pointer !== event.pointerId) return
    if (Math.abs(event.clientX - from.start) < 5 && !from.moved) return
    from.moved = true
    const row = strip.current
    const box = row.getBoundingClientRect()
    if (event.clientX < box.left + 18) row.scrollLeft -= 20
    if (event.clientX > box.right - 18) row.scrollLeft += 20
    const nodes = [...row.children]
    let at = nodes.findIndex(node => {
      const bounds = node.getBoundingClientRect()
      return event.clientX < bounds.left + bounds.width / 2
    })
    if (at < 0) at = nodes.length
    from.index = at > from.indexAtStart ? at - 1 : at
    setMarker(at)
  }

  function finish(event) {
    const from = drag.current
    drag.current = null
    setMarker(null)
    if (!from || event.type === 'pointercancel') return
    if (from.moved) act('move', { id: from.id, index: from.index })
    else act('select', { id: from.id })
  }

  return <div className="tab-list" role="tablist" aria-label="桌面标签" ref={strip}
    onWheel={event => { if (!event.ctrlKey && !event.deltaX) strip.current.scrollLeft += event.deltaY }}>
    {tabs.map((tab, index) => {
      const { icon, text, title } = label(tab)
      return <div key={tab.id} className="tab-container" data-tab-id={tab.id}
        data-marker={marker === index ? 'before'
        : marker === tabs.length && index === marker - 1 ? 'after' : undefined}
        onAuxClick={e => { if (e.button === 1) act('close', { id: tab.id }) }}
        onMouseDown={e => { if (e.button === 1) e.preventDefault() }}>
        <button role="tab" aria-selected={active === tab.id} title={title} aria-label={title}
          tabIndex={active === tab.id ? 0 : -1}
          onPointerDown={e => {
            if (e.button || !e.isPrimary) return
            drag.current = { id: tab.id, start: e.clientX, indexAtStart: index, pointer: e.pointerId }
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={move} onPointerUp={finish} onPointerCancel={finish}
          onKeyDown={e => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') act(e.key === 'ArrowLeft' ? 'previous' : 'next')
            if (e.key === 'Delete') act('close', { id: tab.id })
          }}
          onClick={e => { if (e.detail === 0) act('select', { id: tab.id }) }}>
          {icon && <span className="mode-icon" aria-hidden="true"
            style={{ maskImage: `url("/modes/${icon}-icon.svg")` }} />}
          <span className={tab.error ? 'problem' : 'caption'}>{text}</span>
        </button>
        <button className="close-tab" title="关闭标签" aria-label={'关闭 ' + title}
          onClick={() => act('close', { id: tab.id })}><Icon name="close" /></button>
      </div>
    })}
  </div>
}

export function Workspace({ state: { tabs, barHeight } }) {
  const tab = tabs.items.find(t => t.id === tabs.active)
  const [menu, setMenu] = useState(false)
  useEffect(() => { setMenu(false) }, [tabs.active])
  useEffect(() => {
    // 沿用同一次只读采样，跟随当前页的主题与 ACP 品牌。
    const timer = setInterval(() => { if (!document.hidden) act('appearance') }, 2000)
    return () => clearInterval(timer)
  }, [])
  function contextMenu(event) {
    const target = event.target.closest('[data-tab-id]')
    if (target) {
      globalThis.__contextTab = Number(target.dataset.tabId)
    } else {
      globalThis.__contextTab = null
      event.preventDefault()
    }
  }
  return <div className="workspace" style={{ '--bar-height': barHeight + 'px' }}
    data-scheme={tab.dark === null ? undefined : tab.dark ? 'dark' : 'light'}
    onContextMenu={contextMenu}>
    <nav className="tab-bar" aria-label="桌面" onPointerEnter={() => act('appearance')}>
      <TabList tabs={tabs.items} active={tabs.active} />
      <button className="tool" title="新建标签页 (Ctrl+T)" aria-label="新建标签页" onClick={() => act('new')}>
        <Icon name="new" />
      </button>
      <button className="tool more" title="应用菜单" aria-label="应用菜单" aria-haspopup="menu"
        aria-expanded={menu} onClick={() => setMenu(!menu)}><Icon name="more" /></button>
      {menu && <AppMenu id={tabs.active} dismiss={() => setMenu(false)} />}
    </nav>
    {tab.error && <div className="page-error" role="alert">
      <h1>无法打开此页</h1><p>{tab.error}</p>
      <button className="primary" onClick={() => act('refresh')}>重试</button>
    </div>}
  </div>
}
