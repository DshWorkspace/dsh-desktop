import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import './connection.css'
import { Workspace } from './workspace.jsx'

function Connection({ state }) {
  const [address, setAddress] = useState('')
  const [preview, setPreview] = useState(null)
  const target = preview?.address === address ? preview : null
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(null)
  const input = useRef()
  const busy = state?.busy
  const connected = !busy && state.tabs.items.length > 0

  // 标签标题更新也会产生通知，不能因此覆盖正在输入的连接地址。
  useEffect(() => {
    setPreview(previous => previous?.address === state.address ? previous : null)
    setAddress(state.address)
    setError(state.error || '')
    setConfirm(state.askClear ? 'clear' : null)
  }, [state.address, state.error, state.askClear, busy])

  useEffect(() => {
    let current = true
    if (address.trim()) {
      invoke('inspect_address', { address }).then(result => {
        if (current) setPreview({ ...result, address })
      }).catch(() => {})
    }
    return () => { current = false }
  }, [address])

  useEffect(() => {
    if (!document.hidden && !busy && !confirm) input.current?.focus()
  }, [busy, confirm])

  async function run(command, args) {
    setError('')
    try {
      await invoke(command, args)
    } catch (reason) {
      setConfirm(null)
      setError(String(reason))
    }
  }

  async function submit(event) {
    event.preventDefault()
    if (busy) return
    if (confirm === 'clear') return run('clear_login')
    // 粘贴后立即按 Enter 时预览可能仍在传输，提交前仍需按同一个地址做确认。
    if (!target) {
      try {
        const result = await invoke('inspect_address', { address })
        if (input.current?.value !== address) return
        setPreview({ ...result, address })
        if (result.insecure || connected) return setConfirm('connect')
      } catch {
        return setError('请输入有效的 DSH Web 地址或连接链接。')
      }
    } else if (!confirm && (connected || target.insecure)) return setConfirm('connect')
    run('connect', { address, confirmed: confirm === 'connect' })
  }

  function cancel() {
    if (confirm) setConfirm(null)
    else if (connected || busy === 'connect') run('back')
  }

  const clearing = confirm === 'clear' || busy === 'clear'
  const back = confirm ? '取消' : busy === 'connect' ? '停止连接' : connected ? '返回会话' : null
  return <main onKeyDown={event => { if (event.key === 'Escape') cancel() }}
    onContextMenu={event => { if (!event.target.closest('input, textarea')) event.preventDefault() }}>
    <section>
      <header><img width="42" height="42" src="/mark.svg" alt="" />DSH Desktop</header>
      <form onSubmit={submit}>
        <h1>{clearing ? '清除本机登录' : confirm ? '确认连接' : '连接 DSH Web'}</h1>
        {clearing ? <p>这会关闭所有桌面标签并删除此应用保存的地址、登录和站点数据。未发送的内容可能丢失。服务器上的会话和任务会保留。</p>
          : confirm ? <>
            <p>即将连接到 <strong>{target?.origin}</strong></p>
            {target?.insecure && <p className="warning">此连接使用明文 HTTP，登录凭据和会话内容可能被读取。请确认网络和服务可信。</p>}
            {connected && <p>所有桌面标签将关闭，未发送的内容可能丢失。</p>}
          </> : <>
            <p>连接已有服务后，在 DSH 页面登录或配对设备。</p>
            <label htmlFor="address">服务地址或连接链接</label>
            <input id="address" ref={input} autoComplete="off" spellCheck="false" readOnly={!!busy}
              value={address} onFocus={event => event.target.select()}
              onChange={event => { setAddress(event.target.value); setError('') }}
              placeholder="http://127.0.0.1:3080/" />
            <div className="destination">{target && <>连接到 <bdi>{target.origin}</bdi></>}</div>
          </>}
        {error && <div role="alert">{error}</div>}
        <footer>
          {state.saved && !busy && !confirm &&
            <button className="text" type="button" onClick={() => setConfirm('clear')}>清除登录</button>}
          {back && busy !== 'clear' && <button type="button" onClick={cancel}>{back}</button>}
          <button disabled={!!busy} className={clearing ? 'danger' : 'primary'} type="submit">
            {busy ? (clearing ? '清除中…' : '连接中…') : clearing ? '确认清除' :
              confirm ? '继续连接' : state?.error && address === state.address ? '重试' : '连接'}
          </button>
        </footer>
      </form>
    </section>
  </main>
}

function Desktop() {
  const [state, setState] = useState(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    listen('connection-state', ({ payload }) => setState(payload))
      .then(() => invoke('status')).then(setState).catch(() => setFailed(true))
  }, [])
  if (failed) return <main role="alert">连接管理器未能启动，请重启应用。</main>
  if (!state) return null
  return state.managing ? <Connection state={state} /> : <Workspace state={state} />
}

createRoot(document.querySelector('#root')).render(<Desktop />)
