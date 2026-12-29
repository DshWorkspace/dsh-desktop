// 仅在 WSL 侧运行，批准本次随机端口、空 Profile 的测试申请。启动凭据不传给桌面驱动。
import { codexProfile } from './codex.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const temp = resolve('.runtime')
await mkdir(temp, { recursive: true })
// 负责创建和回收浏览器数据的进程必须在 Windows 测试 Job 之外，防止异常退出留存测试登录。
async function desktop(origin, approve) {
  const data = await mkdtemp(join(temp, 'desktop-'))
  const launcher = process.env.DESKTOP_TEST || join(process.env.HOME, '.codex/skills/windows-desktop-test/scripts/desktop.py')
  const driver = spawn(launcher, ['--timeout', '100', '--', 'node.exe', 'test/desktop.mjs', basename(data),
    origin || 'mock', ...(process.argv.includes('--stage') ? ['--stage'] : []), ...(origin && process.env.DSH_CODEX_DIR ? ['--codex'] : [])], { stdio: ['ignore', 'pipe', 'inherit'] })
  const finished = once(driver, 'close')
  try {
    for await (const line of createInterface({ input: driver.stdout })) {
      if (line.startsWith('PAIR ')) await approve(line.slice(5))
      else console.log(line)
    }
    assert.equal((await finished)[0], 0)
  } finally {
    await finished
    await rm(data, { recursive: true, force: true, maxRetries: 4 })
  }
}

if (!process.argv.includes('--real-only')) await desktop()
if (process.argv.includes('--mock-only')) process.exit(0)
const home = await mkdtemp(join(temp, 'host-'))
const id = crypto.randomUUID()
const now = new Date().toISOString()
await mkdir(join(home, 'storages'))
await writeFile(join(home, 'storages/workspace.json'), JSON.stringify({
  unit: { name: 'workspace', version: 2 },
  global: { initialized: true, workspaceIds: [id], defaultWorkspaceId: id, archivedSessionIds: [], pinnedSessionIds: [] },
  tables: { workspaces: { [id]: { title: 'Desktop Test', path: home, sessionIds: [], createdAt: now, updatedAt: now } } },
}))
const codex = process.env.DSH_CODEX_DIR ? await codexProfile(home, process.env.DSH_CODEX_DIR) : null
const host = spawn(process.env.DSH_BIN || 'dsh', [codex ? 'test-desktop' : 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
  cwd: home, stdio: ['ignore', 'pipe', 'inherit'],
  env: { ...process.env, HOME: home, DSH_HOME: home, DSH_CODEX_SOCKET: codex?.socketPath || join(home, 'unused.sock'), TMPDIR: home, CODEX_HOME: join(home, 'codex'),
    DEEPSEEK_API_KEY: 'test', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1', CI: '1' },
})
const stopped = once(host, 'close')

async function verify(url) {
  const { origin } = url
  const login = await fetch(url, { redirect: 'manual' })
  assert.equal(login.status, 303)
  const cookie = login.headers.get('set-cookie').split(';')[0]
  async function owner(name, args = {}) {
    const method = 'remoteConnection/' + name
    const response = await fetch(origin + '/api/' + method, {
      method: 'POST', headers: { 'Content-Type': 'application/json', cookie, origin },
      body: JSON.stringify({ type: 'client-request', rpcId: crypto.randomUUID(), method, payload: { args } }),
    })
    assert.equal(response.status, 200, name)
    const { result } = await response.json()
    assert(result.ok, result.error?.message)
    return result.value
  }
  await desktop(origin, async code => {
    const { requests } = await owner('pairingRequests')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].code, code)
    assert.equal(await owner('decidePairing', { id: requests[0].id, decision: 'allow' }), 'approved')
    console.log('测试服务已核对配对码并授权')
  })
  assert.equal((await fetch(origin, { headers: { cookie } })).status, 200)
  console.log('桌面退出后 WSL Host 仍可用')
}

try {
  let url
  for await (const line of createInterface({ input: host.stdout, signal: AbortSignal.timeout(40000) })) {
    if (line.startsWith('dsh web: ')) {
      url = new URL(line.slice(9).trim())
      break
    }
  }
  assert(url, '未取得测试 Host 地址')
  await verify(url)
} finally {
  if (host.exitCode === null) host.kill()
  await stopped
  await codex?.close()
  await rm(home, { recursive: true, force: true })
}
