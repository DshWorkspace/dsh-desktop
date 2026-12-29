// 由 windows-desktop-test 启动，仅操作本次子进程和它独占的 WebView2 目录。
import { strict as assert } from 'node:assert'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'

assert.equal(process.env.AGENT_TEST_DESKTOP, 'WinSta0\\AgentTest')
const exe = resolve('artifacts/DSH Desktop/DSH Desktop.exe')
assert.match(process.argv[2], /^desktop-[A-Za-z0-9]{6}$/)
const data = resolve('.runtime', process.argv[2])
const entry = join(data, 'connection.txt')
let client, browser, page, manager

function native(action, ...args) {
  assert.equal(client.exitCode, null)
  return execFileSync('python.exe', ['-I', '-B', 'test/window.py', String(client.pid), action, ...args],
    { encoding: 'utf8', windowsHide: true }).trim()
}

async function until(check, name) {
  const end = Date.now() + 12500
  do {
    const value = await check()
    if (value) return value
    await delay(120)
  } while (Date.now() < end)
  throw Error('等待超时 ' + name)
}

async function open() {
  const port = createServer()
  port.listen(0, '127.0.0.1')
  await once(port, 'listening')
  const debug = port.address().port
  port.close()
  const env = {
    ...process.env, DSH_DESKTOP_TEST_DIR: data,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + debug,
    TEMP: data, TMP: data,
  }
  client = spawn(exe, [], { env, stdio: 'inherit' })
  const url = 'http://127.0.0.1:' + debug
  await until(async () => {
    assert.equal(client.exitCode, null, '应用意外退出')
    const pages = await fetch(url + '/json/list').then(r => r.json()).catch(() => [])
    return pages.filter(p => p.type === 'page').length === 2 && pages.some(p => p.url.includes('tauri.localhost'))
  }, 'WebView2')
  browser = await chromium.connectOverCDP(url)
  await until(() => {
    const views = browser.contexts().flatMap(c => c.pages())
    manager = views.find(p => p.url().includes('tauri.localhost'))
    page = views.find(p => p !== manager)
    return manager && page
  }, '连接页和工作区')
  manager.setDefaultTimeout(6000)
  page.setDefaultTimeout(8000)
  await manager.locator('.destination bdi').waitFor({state:'attached'})
  return env
}

async function close() {
  const exit = once(client, 'exit')
  native('close')
  assert.equal((await exit)[0], 0)
  await browser.close()
}

async function connect(address, switching = false) {
  await manager.locator('#address').fill(address)
  await until(async () => await manager.locator('.destination').textContent() === '连接到 ' + new URL(address).origin, '地址预览')
  await manager.locator('button.primary').click()
  if (switching) {
    await manager.getByText('继续连接', { exact: true }).click()
  }
}

async function visible(view) {
  await until(() => view.evaluate(() => !document.hidden).catch(() => false), '切换页面')
}

async function mock() {
  const host = createServer((req, res) => {
    if (req.url === '/pending') return
    if (req.url === '/error') return res.writeHead(503).end()
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<textarea></textarea><a href="/next">next</a><a href="/popup" target="_blank">popup</a><iframe srcdoc="<b>预览</b>"></iframe>')
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const origin = 'http://127.0.0.1:' + host.address().port
  const env = await open()
  const address = manager.locator('#address')
  assert.equal(await address.inputValue(), 'http://127.0.0.1:3080/')
  await visible(manager)
  await delay(200)
  native('capture', '.runtime/connection.png')
  await manager.locator('section').screenshot({path:'.runtime/form.png'})
  console.log('连接页已就绪')
  await connect('http://192.168.1.2:3080/')
  await manager.locator('.warning').waitFor()
  await manager.getByText('取消', { exact: true }).click()
  await connect(origin + '/pending')
  await manager.getByText('停止连接', { exact: true }).click()
  await manager.locator('button.primary:enabled').waitFor()
  await connect(origin + '/error')
  await manager.getByText(/HTTP 503/).waitFor()
  assert(!existsSync(entry))
  console.log('HTTP 提示、取消与 503 恢复通过')
  const saved = origin + '/proxy/?mode=aggregate'
  await connect(saved + '&token=test#login')
  await page.waitForSelector('textarea')
  await visible(page)
  assert.equal(readFileSync(entry, 'utf8'), saved)
  await page.frameLocator('iframe').getByText('预览').waitFor()
  await page.locator('textarea').fill('未发送草稿')
  native('manage')
  await visible(manager)
  await manager.getByText('返回会话', { exact: true }).click()
  await visible(page)
  assert.equal(await page.locator('textarea').inputValue(), '未发送草稿')
  await page.getByText('next', { exact: true }).click()
  await page.waitForURL(origin + '/next')
  await page.getByText('popup', { exact: true }).click()
  await page.waitForURL(origin + '/popup')
  await page.locator('textarea').fill('刷新')
  native('refresh')
  await until(async () => await page.locator('textarea').inputValue() === '', '刷新会话页')
  await page.evaluate(() => { localStorage.setItem('test', 'ok'); document.cookie = 'test=ok; Max-Age=600; path=/' })
  console.log('真实网页、入口脱敏与取消管理通过')
  native('resize')
  native('maximize')
  const placement = JSON.parse(native('placement'))
  assert.equal(placement[1], 3)
  const second = spawn(exe, [], { env, stdio: 'inherit' })
  assert.equal((await once(second, 'exit'))[0], 0)
  await close()
  assert((await fetch(origin)).ok)
  await open()
  await page.waitForSelector('textarea')
  await visible(page)
  assert.equal(page.url(), saved)
  assert.deepEqual(JSON.parse(native('placement')).slice(1), placement.slice(1))
  assert.equal(await page.evaluate(() => localStorage.getItem('test')), 'ok')
  assert.match(await page.evaluate(() => document.cookie), /test=ok/)
  console.log('单实例、窗口还原、重开与存储通过')
  native('manage')
  await visible(manager)
  await connect(origin + '/error', true)
  await manager.getByText(/HTTP 503/).waitFor()
  assert.equal(readFileSync(entry, 'utf8'), saved)
  host.closeAllConnections()
  await new Promise(resolve => host.close(resolve))
  await connect(origin)
  await manager.getByText(/无法打开页面/).waitFor({timeout: 12000})
  assert.equal(readFileSync(entry, 'utf8'), saved)
  host.listen(Number(new URL(origin).port), '127.0.0.1')
  await once(host, 'listening')
  await manager.getByText('重试', {exact: true}).click()
  await visible(page)
  await page.waitForSelector('textarea')
  console.log('服务下线及恢复后重试通过')
  native('clear')
  await manager.getByText('确认清除', { exact: true }).click()
  await until(() => !existsSync(entry), '清除记录')
  await connect(origin)
  await page.waitForSelector('textarea')
  assert.equal(await page.evaluate(() => localStorage.getItem('test')), null)
  assert.equal(await page.evaluate(() => document.cookie), '')
  await close()
  host.close()
  console.log('切换失败、清除 Cookie 与本地存储通过')
}

async function real(origin) {
  await open()
  await connect(origin)
  await visible(page)
  await page.locator('#auth-pair-request').click()
  const code = page.locator('#auth-pair-code')
  await code.waitFor()
  console.log('PAIR ' + (await code.textContent()).replace(/\s/g, ''))
  await page.locator('[data-composer-card]').first().waitFor({ timeout: 20000 })
  const next = page.getByRole('button', { name: /^(Continue|继续)$/ }).first()
  await next.click()
  const editor = page.locator('[data-composer-input][contenteditable=true]').first()
  await editor.click()
  await page.keyboard.insertText('独立窗口 DSH')
  assert.match(await editor.textContent(), /独立窗口 DSH/)
  const upload = page.locator('[data-composer-card] input[type=file]').first()
  await upload.setInputFiles({ name: 'image.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64') })
  const attachments = page.locator('[data-slot="conversation.input.attachments"]')
  await attachments.locator('button').first().waitFor()
  // 不读写系统剪贴板，分别合成网页粘贴和拖放事件，核对真实 DSH 的附件列表变化。
  for (const kind of ['paste', 'drop']) {
    const count = await attachments.locator('button').count()
    await editor.evaluate((element, kind) => {
      const transfer = new DataTransfer()
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = kind === 'paste' ? 'blue' : 'red'
      ctx.fillRect(0, 0, 12, 12)
      const bytes = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), c => c.charCodeAt(0))
      transfer.items.add(new File([bytes], kind + '.png', { type: 'image/png' }))
      if (kind === 'paste') {
        element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }))
      } else {
        for (const event of ['dragenter', 'dragover', 'drop']) {
          element.dispatchEvent(new DragEvent(event, { bubbles: true, cancelable: true, dataTransfer: transfer }))
        }
      }
    }, kind)
    await until(async () => await attachments.locator('button').count() > count, kind + ' 图片附件')
  }
  console.log('DSH 配对、输入、图片选择与网页粘贴和拖放通过')
  await close()
  await open()
  await visible(page)
  await page.locator('[data-composer-card]').first().waitFor({ timeout: 12000 })
  assert.equal(await page.locator('#auth-pair-request').count(), 0)
  console.log('真实 DSH 服务免登录重开通过')
  await close()
}

try {
  if (process.argv[3]) await real(process.argv[3])
  else await mock()
} catch (error) {
  if (client?.exitCode === null) {
    try { native('capture', '.runtime/error.png') } catch {}
    console.error(await manager?.locator('body').innerText({ timeout: 1500 }).catch(() => '连接页不可见'))
    if (page) console.error('工作区状态', await page.evaluate(() => [location.pathname, document.visibilityState, document.body.innerText.slice(0, 300)]).catch(() => '不可用'))
  }
  console.error(error)
  process.exit(1)
}
