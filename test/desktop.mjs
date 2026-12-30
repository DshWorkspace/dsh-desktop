// 由 windows-desktop-test 启动，仅操作本次子进程和它独占的 WebView2 目录。
import { strict as assert } from 'node:assert'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readFileSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { verifyTabs, openLink, checkMode } from './tabs.mjs'
import { chromium } from 'playwright-core'

assert.equal(process.env.AGENT_TEST_DESKTOP, 'WinSta0\\AgentTest')
const exe = resolve(process.argv.includes('--stage') ? 'src-tauri/target/x86_64-pc-windows-msvc/release/dsh-desktop.exe' : 'artifacts/DSH Desktop/DSH Desktop.exe')
assert.match(process.argv[2], /^desktop-[A-Za-z0-9]{6}$/)
const data = resolve('.runtime', process.argv[2])
const entry = join(data, 'connection.txt')
let client, browser, page, manager, debugUrl

function native(action, ...args) {
  assert.equal(client.exitCode, null)
  return execFileSync('python.exe', ['-I', '-B', 'test/window.py', String(client.pid), action, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 3500 }).trim()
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
  debugUrl = url
  await until(async () => {
    assert.equal(client.exitCode, null, '应用意外退出')
    const pages = await fetch(url + '/json/list').then(r => r.json()).catch(() => [])
    return pages.some(p => p.url.includes('tauri.localhost'))
  }, 'WebView2')
  // 保留 WebView2 的可见性，避免 Playwright 把隐藏的标签伪装成前台。
  browser = await chromium.connectOverCDP(url, { noDefaults: true })
  await until(() => {
    const views = browser.contexts().flatMap(c => c.pages())
    manager = views.find(p => p.url().includes('tauri.localhost'))
    return manager
  }, '本地界面')
  manager.setDefaultTimeout(6000)
  if (existsSync(entry)) page = await activePage()
  else await manager.locator('.destination bdi').waitFor()
  return env
}

function pages() {
  return browser.contexts().flatMap(context => context.pages()).filter(view => view !== manager)
}

async function activePage() {
  await manager.getByRole('tab', { selected: true }).waitFor({timeout: 16000})
  const view = await until(async () => {
    for (const candidate of pages()) {
      if (candidate.url().startsWith('http') && await candidate.evaluate(() => !document.hidden).catch(() => false)) return candidate
    }
  }, '活动网页')
  view.setDefaultTimeout(8000)
  return view
}

async function menu(action) {
  await manager.getByRole('button', { name: '应用菜单' }).click()
  await manager.getByRole('menuitem', { name: action }).click()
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
  let cacheHits = 0
  const host = createServer((req, res) => {
    if (req.url === '/pending') return
    if (req.url === '/error') return res.writeHead(503).end()
    if (req.url === '/cached.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=3600, immutable',
      })
      return res.end(`window.__cacheVer = ${++cacheHits};`)
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<title>服务测试 — DeepSeek Harness</title><script src="/cached.js"></script><style>body{background:#f8f8f8;min-height:2500px}textarea{height:48px}</style><textarea></textarea><a href="/next">next</a><a href="/popup" target="_blank">popup</a><iframe srcdoc="<b>预览</b>"></iframe>')
  })
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const origin = 'http://127.0.0.1:' + host.address().port
  const env = await open()
  const address = manager.locator('#address')
  assert.equal(await address.inputValue(), 'http://127.0.0.1:3080/')
  await visible(manager)
  await delay(200)
  // 连接页仅输入框保留原生右键编辑菜单，非输入区屏蔽默认菜单。
  const connContext = await manager.evaluate(() => {
    const fire = selector => {
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      document.querySelector(selector).dispatchEvent(ev)
      return ev.defaultPrevented
    }
    return { input: fire('#address'), heading: fire('h1') }
  })
  assert.deepEqual(connContext, { input: false, heading: true })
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
  page = await activePage()
  await page.waitForSelector('textarea')
  assert.equal(readFileSync(entry, 'utf8'), saved)
  await manager.getByRole('button', { name: '应用菜单' }).click()
  await manager.getByRole('menu').waitFor()
  await delay(250)
  native('capture', '.runtime/menu.png')
  await manager.keyboard.press('Escape')
  await manager.getByRole('menu').waitFor({state: 'hidden'})
  await page.frameLocator('iframe').getByText('预览').waitFor()
  await page.locator('textarea').fill('未发送草稿')
  await menu('管理连接')
  await visible(manager)
  await manager.getByText('返回会话', { exact: true }).click()
  await visible(page)
  assert.equal(await page.locator('textarea').inputValue(), '未发送草稿')
  await verifyTabs(manager, page, pages, activePage, native, until)
  assert.equal(readFileSync(entry, 'utf8'), saved)
  await page.getByText('next', { exact: true }).click()
  await page.waitForURL(origin + '/next')
  await page.getByText('popup', { exact: true }).click()
  await until(() => pages().length === 2, '同源新标签')
  const popup = await activePage()
  assert.equal(popup.url(), origin + '/popup')
  assert.equal(page.url(), origin + '/next')
  await manager.locator('.tab-container').last().locator('.close-tab').click()
  await visible(page)
  await page.locator('textarea').fill('刷新')
  await menu('刷新当前页')
  await until(async () => await page.locator('textarea').inputValue() === '', '刷新会话页')
  // 壳视图误重载必须被拦截并转发到当前服务页，壳自身不重新加载。
  await manager.evaluate(() => { window.__shellAlive = 'ok' })
  await page.locator('textarea').fill('拦截壳重载')
  await manager.evaluate(() => location.reload())
  await until(async () => await page.locator('textarea').inputValue().catch(() => null) === '', '壳重载转发到服务页')
  assert.equal(await manager.evaluate(() => window.__shellAlive), 'ok')
  // 强制刷新必须绕过 immutable 缓存重新拉取资源。
  const beforeVer = await page.evaluate(() => window.__cacheVer)
  assert(beforeVer >= 1)
  await page.locator('textarea').fill('普通刷新保留缓存')
  await menu('刷新当前页')
  await until(async () => await page.locator('textarea').inputValue().catch(() => null) === '', '普通刷新完成')
  assert.equal(await page.evaluate(() => window.__cacheVer), beforeVer)
  await manager.evaluate(() => window.__TAURI_INTERNALS__.invoke('tab_action', { action: { type: 'refresh', force: true } }))
  await until(async () => await page.evaluate(() => window.__cacheVer).catch(() => 0) > beforeVer, '强制刷新绕过缓存')
  // 验证服务页渲染进程崩溃后转入错误态，点击重试重建新视图并恢复可用。
  const pageCdp = await page.context().newCDPSession(page)
  pageCdp.send('Page.crash').catch(() => {})
  await manager.getByText(/页面进程已意外退出/).waitFor()
  await manager.getByRole('button', { name: '重试' }).click()
  await until(() => page.isClosed(), '崩溃重试后释放旧视图')
  page = await activePage()
  await page.waitForSelector('textarea')
  console.log('服务页渲染进程崩溃重试通过')
  // 验证本地控制视图渲染进程崩溃后自动重载恢复，且不影响前景服务页的未发送草稿。
  await page.locator('textarea').fill('壳崩溃保留草稿')
  await manager.evaluate(() => { window.__beforeShellCrash = 'alive' })
  const shellCdp = await manager.context().newCDPSession(manager)
  shellCdp.send('Page.crash').catch(() => {})
  // Playwright 会将触发过 Page.crash 的 Page 实例永久标记为 crashed，需重新建立 CDP 会话读取重载后的目标。
  await until(async () => {
    const fresh = await chromium.connectOverCDP(debugUrl, { noDefaults: true }).catch(() => null)
    if (!fresh) return false
    const views = fresh.contexts().flatMap(c => c.pages())
    const shell = views.find(p => p.url().includes('tauri.localhost'))
    const ok = shell && await shell.evaluate(() =>
      window.__beforeShellCrash === undefined && document.querySelectorAll('[role=tab]').length === 1
    ).catch(() => false)
    if (!ok) {
      await fresh.close().catch(() => {})
      return false
    }
    const old = browser
    browser = fresh
    manager = shell
    manager.setDefaultTimeout(6000)
    page = await activePage()
    await old.close().catch(() => {})
    return true
  }, '本地控制视图崩溃自动重载恢复')
  assert.equal(await page.locator('textarea').inputValue(), '壳崩溃保留草稿')
  assert.equal(await page.evaluate(() => !document.hidden), true)
  console.log('本地控制视图渲染进程崩溃自愈通过')
  await page.evaluate(() => { localStorage.setItem('test', 'ok'); document.cookie = 'test=ok; Max-Age=600; path=/' })
  console.log('真实网页、入口脱敏、壳重载拦截、强制刷新与取消管理通过')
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
  await menu('管理连接')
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
  page = await activePage()
  await page.waitForSelector('textarea')
  console.log('服务下线及恢复后重试通过')
  await manager.locator('.close-tab').click()
  await manager.locator('#address').waitFor()
  assert.equal(readFileSync(entry, 'utf8'), origin + '/')
  await connect(origin)
  page = await activePage()
  await manager.getByRole('button', {name: '新建标签页'}).click()
  await until(() => pages().length === 2, '清除前的第二个标签')
  await activePage()
  await menu('清除登录')
  await manager.getByText('确认清除', { exact: true }).click()
  await until(() => !existsSync(entry) && pages().length === 0, '清除记录并释放全部页面')
  await connect(origin)
  page = await activePage()
  await page.waitForSelector('textarea')
  assert.equal(await page.evaluate(() => localStorage.getItem('test')), null)
  assert.equal(await page.evaluate(() => document.cookie), '')
  await close()
  host.close()
  console.log('切换失败、清除 Cookie 与本地存储通过')
}

async function real(origin) {
  await open()
  const useCodex = process.argv.includes('--codex')
  await connect(origin + (useCodex ? '/?mode=aggregate' : ''))
  page = await activePage()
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
  if (useCodex) {
    assert.equal(await page.evaluate(() => window.__DSH_CODEX_WEB_MODE__?.mode), 'aggregate')
    await openLink(page, '/?mode=codex')
    await until(() => pages().length === 2, '打开 Codex')
    const review = await activePage()
    await review.getByText('编译检查', {exact: true}).first().click({timeout: 18000})
    await review.getByText('编译检查已完成', {exact: true}).first().waitFor()
    await manager.getByRole('button', {name:'新建标签页'}).click()
    await until(() => pages().length === 3, '第二个 Codex')
    const task = await activePage()
    await task.getByText('专项任务', {exact: true}).first().click({timeout: 18000})
    await task.getByText('专项任务已完成', {exact:true}).first().waitFor()
    await until(async () => (await manager.getByRole('tab').nth(2).getAttribute('title')).includes('专项任务'), '显示任务标题')
    const tabs = manager.getByRole('tab')
    await checkMode(tabs.first(), 'harness-hub', 'DeepSeek Harness', '聚合')
    await checkMode(tabs.nth(1), 'codex', '编译检查', 'Codex')
    await checkMode(tabs.nth(2), 'codex', '专项任务', 'Codex')
    await manager.locator('.tab-bar').screenshot({ path: '.runtime/modes-light.png' })
    native('capture', '.runtime/codex.png')
    await manager.getByRole('tab').nth(1).click()
    await visible(review)
    await review.getByText('编译检查已完成', {exact:true}).first().waitFor()
    await manager.getByRole('tab').first().click()
    await visible(page)
    assert.match(await editor.textContent(), /独立窗口 DSH/)
    await attachments.locator('button').first().waitFor()
    assert.equal(readFileSync(entry,'utf8'), origin + '/?mode=aggregate')
    console.log('聚合页保留输入和附件、Codex 同模式两个独立任务通过')
  }
  await close()
  await open()
  await visible(page)
  await page.locator('[data-composer-card]').first().waitFor({ timeout: 12000 })
  assert.equal(await page.locator('#auth-pair-request').count(), 0)
  assert.equal(pages().length,1)
  console.log('真实 DSH 服务免登录重开通过')
  await close()
}

try {
  if (process.argv[3] !== 'mock') await real(process.argv[3])
  else await mock()
} catch (error) {
  console.error(error)
  if (client?.exitCode === null) {
    try { native('capture', '.runtime/error.png') } catch {}
    console.error(await manager?.locator('body').innerText({ timeout: 1500 }).catch(() => '连接页不可见'))
    console.error('WebViews', await Promise.all(pages().map(p => p.evaluate(() => [location.pathname, document.visibilityState,document.body.innerText.slice(0,340)]).catch(()=>''))))
    if (page) console.error('工作区状态', await page.evaluate(() => [location.pathname, document.visibilityState, document.body.innerText.slice(0, 300)]).catch(() => '不可用'))
  }
  process.exit(1)
}
