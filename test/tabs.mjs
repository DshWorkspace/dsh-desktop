import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

// 由真实的链接点击触发 WebView2 NewWindowRequested，原页面保留在内存中。
export async function openLink(page, path) {
  await page.evaluate(path => {
    const link = document.createElement('a')
    link.id = 'test-new-tab'
    link.href = path
    link.target = '_blank'
    link.rel = 'noopener'
    link.textContent = '打开独立页'
    Object.assign(link.style, { position: 'fixed', left: '16px', top: '16px', zIndex: 2147483647 })
    document.body.appendChild(link)
  }, path)
  await page.locator('#test-new-tab').click()
  await page.evaluate(() => document.querySelector('#test-new-tab').remove())
}

// 在实际 WebView2 中核对标签可见文字、图稿加载和辅助名称，避免只检查样式规则。
export async function checkMode(tab, icon, caption, name) {
  const result = await tab.evaluate(async tab => {
    const mark = tab.querySelector('.mode-icon')
    const style = getComputedStyle(mark)
    const image = new Image()
    image.src = style.maskImage.slice(5, -2)
    await image.decode()
    const bounds = mark.getBoundingClientRect()
    return {
      path: new URL(image.src).pathname,
      text: tab.innerText,
      name: tab.getAttribute('aria-label'),
      title: tab.title,
      visible: bounds.width > 0 && bounds.height > 0 && style.backgroundColor === style.color,
    }
  })
  assert.equal(result.path, '/modes/' + icon + '-icon.svg')
  assert.equal(result.text, caption)
  assert.equal(result.visible, true)
  assert.equal(result.name, name + ' · ' + caption)
  assert.equal(result.title, result.name)
}

async function verifyModeChanges(view, selected, until) {
  await view.evaluate(() => {
    window.__DSH_CODEX_WEB_MODE__ = { acpAgents: [{ id: 'team-agent', brand: 'antigravity' }] }
  })
  for (const [mode, icon, name] of [
    ['dsh', 'dsh', 'DSH'], ['acp:claude', 'claude', 'claude'], ['acp:grok', 'grok', 'grok'],
    ['acp:opencode', 'opencode', 'opencode'], ['acp:team-agent', 'antigravity', 'team-agent'],
    ['acp:custom', 'agent', 'custom'], ['codex', 'codex', 'Codex'],
  ]) {
    await view.evaluate(mode => {
      const url = new URL(location.href)
      url.searchParams.set('mode', mode)
      history.replaceState(null, '', url)
    }, mode)
    await until(() => selected.evaluate((tab, suffix) =>
      getComputedStyle(tab.querySelector('.mode-icon')).maskImage.endsWith(suffix), '/' + icon + '-icon.svg")'),
    '切换标签图标 ' + mode)
    await checkMode(selected, icon, '长任务', name)
  }
  console.log('DSH、ACP 品牌、自定义来源和模式切换通过')
}

export async function verifyTabs(manager, first, pages, activePage, native, until) {
  const tabs = manager.getByRole('tab')
  const plus = manager.getByRole('button', { name: '新建标签页' })
  const more = manager.getByRole('button', { name: '应用菜单' })
  const selected = manager.getByRole('tab', { selected: true })
  const origin = new URL(first.url()).origin
  await first.evaluate(() => {
    document.title = '聚合工作区 — DeepSeek Harness'
    localStorage.setItem('shared', 'workspace')
    window.scrollTo(0, 480)
  })
  const initialY = await first.evaluate(() => scrollY)
  assert(initialY > 0)
  await openLink(first, '/proxy/?mode=codex')
  await until(() => pages().length === 2, 'Codex 独立页')
  const second = await activePage()
  assert(second !== first)
  assert.equal(await first.evaluate(() => document.hidden), true)
  assert.equal(await second.evaluate(() => localStorage.getItem('shared')), 'workspace')
  await second.evaluate(() => { document.title = '代码审查' })
  await second.locator('textarea').fill('另一个草稿')
  await plus.click()
  await until(() => pages().length === 3, '同模式多开')
  const third = await activePage()
  assert(third !== second)
  assert.equal(third.url(), origin + '/proxy/?mode=codex')
  assert.equal(await third.locator('textarea').inputValue(), '')
  await third.evaluate(() => {
    document.title = '长任务'
    document.documentElement.style.colorScheme = 'dark'
    document.body.style.background = '#1c1c1e'
    window.scrollTo(0, 320)
  })
  await until(async () => await selected.getAttribute('title') === 'Codex · 长任务', '标签跟随网页标题')
  await until(async () => await manager.locator('.workspace').evaluate(n => getComputedStyle(n).colorScheme) === 'dark', '深色主题')
  await checkMode(tabs.first(), 'harness-hub', '聚合工作区', '聚合')
  await checkMode(tabs.nth(1), 'codex', '代码审查', 'Codex')
  await manager.locator('.tab-bar').screenshot({ path: '.runtime/modes-dark.png' })
  await verifyModeChanges(third, selected, until)
  const before = await third.evaluate(() => [innerHeight, scrollY])
  await more.click()
  assert.equal(await manager.getByRole('menu').evaluate(n => getComputedStyle(n).backgroundColor), 'rgb(41, 42, 45)')
  await manager.keyboard.press('ArrowDown')
  assert.equal(await manager.evaluate(() => document.activeElement.textContent), '管理连接…')
  await delay(150)
  native('capture', '.runtime/tabs-dark.png')
  await manager.keyboard.press('Escape')
  await manager.getByRole('menu').waitFor({ state: 'hidden' })
  assert.deepEqual(await third.evaluate(() => [innerHeight, scrollY]), before)
  console.log('菜单键盘操作通过')
  await tabs.first().click()
  await until(() => first.evaluate(() => !document.hidden), '未切回第一页')
  assert.equal(await first.evaluate(() => scrollY), initialY)
  assert.equal(await first.locator('textarea').inputValue(), '未发送草稿')
  await tabs.nth(1).click()
  await until(() => second.evaluate(() => !document.hidden), '未切回第二页')
  assert.equal(await second.locator('textarea').inputValue(), '另一个草稿')
  // 工作区仅标签项允许弹出标签菜单并记录目标标签，空白区拦截浏览器默认菜单。
  const wsContext = await manager.evaluate(() => {
    const fire = node => {
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
      node.dispatchEvent(ev)
      return { prevented: ev.defaultPrevented, tab: globalThis.__contextTab ?? null }
    }
    const firstTab = document.querySelector('.tab-container')
    const tool = document.querySelector('button.tool')
    const expected = Number(firstTab.dataset.tabId)
    return {
      expected,
      tab: fire(firstTab.querySelector('[role=tab]')),
      tool: fire(tool),
    }
  })
  assert.equal(wsContext.tab.prevented, false)
  assert.equal(wsContext.tab.tab, wsContext.expected)
  assert.equal(wsContext.tool.prevented, true)
  assert.equal(wsContext.tool.tab, null)
  // 后台标签通过真实原生右键菜单触发「强制刷新」，不抢占当前活动页。
  const bgBefore = await first.evaluate(() => window.__cacheVer)
  const rightClick = tabs.first().click({ button: 'right' })
  await delay(250)
  native('popup-click', '0.40')
  await rightClick
  await until(async () => await first.evaluate(() => window.__cacheVer).catch(() => 0) > bgBefore, '后台标签强制刷新')
  assert.equal(await second.evaluate(() => !document.hidden), true)
  assert.equal(await second.locator('textarea').inputValue(), '另一个草稿')
  assert.equal(await first.locator('textarea').inputValue(), '')
  await first.locator('textarea').fill('未发送草稿')
  console.log('阅读位置、输入回切、原生标签右键菜单与后台强制刷新通过')
  const start = await tabs.nth(1).boundingBox()
  const end = await tabs.nth(0).boundingBox()
  await manager.mouse.move(start.x + 18, start.y + 14)
  await manager.mouse.down()
  await manager.mouse.move(end.x + 6, end.y + 14, { steps: 6 })
  await manager.mouse.up()
  await until(async () => (await tabs.first().getAttribute('title')).includes('代码审查'), '拖动排序')
  await until(() => second.evaluate(() => !document.hidden), '未切回第二页')
  console.log('拖动排序通过')
  await tabs.last().click({ button: 'middle' })
  await until(() => third.isClosed(), '中键关闭后台页')
  await until(() => second.evaluate(() => !document.hidden), '未切回第二页')
  console.log('模式共存、独立草稿与阅读位置、深色菜单、拖动排序和中键关闭通过')

  await openLink(second, '/error')
  await manager.getByText(/HTTP 503/).waitFor()
  const failed = pages().find(p => p.url().endsWith('/error'))
  await manager.getByRole('button', { name: '重试' }).click()
  if (failed) await until(() => failed.isClosed(), '重试后释放旧视图')
  await manager.getByText(/HTTP 503/).waitFor()
  await manager.locator('.close-tab').last().click()
  await until(() => first.evaluate(() => !document.hidden), '未切回第一页')
  await openLink(first, '/pending')
  await until(async () => await tabs.count() === 3, '待加载页')
  await tabs.nth(0).click()
  await until(() => second.evaluate(() => !document.hidden), '未切回第二页')
  await manager.locator('.close-tab').last().click()
  await until(() => pages().length === 2, '关闭待加载页')
  const wide = await manager.evaluate(() => innerWidth)
  native('resize')
  await until(async () => await manager.evaluate(() => innerWidth) < wide, '窗口缩小')
  const total = await manager.evaluate(() => Math.ceil(innerWidth / 140) + 1)
  for (let i = 3; i <= total; i++) {
    await plus.click()
    await until(() => pages().length === i, '打开更多标签')
    await activePage()
  }
  const clipped = await manager.locator('.tab-list').evaluate(node => {
    const tab = node.querySelector('[aria-selected=true]').getBoundingClientRect()
    return node.scrollWidth > node.clientWidth && tab.right <= node.getBoundingClientRect().right + 1
  })
  assert(clipped, '溢出时需要滚动到活动标签')
  for (let i = total; i > 2; i--) {
    await manager.locator('.close-tab').last().click()
    // WebView2 的销毁通知和本地标签栏重绘异步到达，二者都应收敛后再点下一页。
    await until(async () => pages().length === i - 1 && await tabs.count() === i - 1,
      '关页后的视图数和标签数应为 ' + (i - 1))
  }
  await tabs.first().click({ button: 'middle' })
  await until(() => second.isClosed(), '关闭排序后的第一页')
  await until(() => first.evaluate(() => !document.hidden), '未切回第一页')
  console.log('单页失败与重试、关闭加载中标签、溢出滚动和视图释放通过')
}
