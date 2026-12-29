import React, { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import './connection.css'

function Connection() {
  const [state, setState] = useState(null)
  const [address, setAddress] = useState('')
  const [preview, setPreview] = useState(null)
  const target = preview?.address === address ? preview : null
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(null)
  const input = useRef()
  const busy = state?.busy
  const connected = state?.connected

  useEffect(() => {
    // 重连和更换地址后仅在本地表单显示脱敏入口，避免下次提交重放邀请。
    function update(next) {
      setState(next)
      setPreview(previous => previous?.address === next.address ? previous : null)
      setAddress(next.address)
      setError(next.error || '')
      setConfirm(next.askClear ? 'clear' : null)
    }
    listen('connection-state', ({ payload }) => update(payload))
      .then(() => invoke('status')).then(update).catch(() => setError('连接管理器未能启动，请重启应用。'))
  }, [])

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
    if (state && !document.hidden && !busy && !confirm) input.current?.focus()
  }, [state, busy, confirm])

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
    if (busy || !state?.available) return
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
  return <main onKeyDown={event => { if (event.key === 'Escape') cancel() }}>
    <section>
      <header><img width="42" height="42" src="/mark.svg" alt="" />DSH Desktop</header>
      <form onSubmit={submit}>
        <h1>{clearing ? '清除本机登录' : confirm ? '确认连接' : '连接 DSH Web'}</h1>
        {clearing ? <p>这会删除此应用保存的服务地址、所有站点的登录和本地数据。未发送的内容可能丢失。服务器上的会话和任务会保留。</p>
          : confirm ? <>
            <p>即将连接到 <strong>{target?.origin}</strong></p>
            {target?.insecure && <p className="warning">此连接使用明文 HTTP，登录凭据和会话内容可能被读取。请确认网络和服务可信。</p>}
            {connected && <p>当前页面将关闭，未发送的内容可能丢失。</p>}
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
          {state?.saved && state.available && !busy && !confirm &&
            <button className="text" type="button" onClick={() => setConfirm('clear')}>清除登录</button>}
          {back && busy !== 'clear' && <button type="button" onClick={cancel}>{back}</button>}
          <button disabled={!!busy || !state?.available} className={clearing ? 'danger' : 'primary'} type="submit">
            {busy ? (clearing ? '清除中…' : '连接中…') : clearing ? '确认清除' :
              confirm ? '继续连接' : state?.error && address === state.address ? '重试' : '连接'}
          </button>
        </footer>
      </form>
    </section>
  </main>
}

createRoot(document.querySelector('#root')).render(<Connection />)
