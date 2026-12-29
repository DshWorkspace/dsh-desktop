// 挂载已有的 dsh-for-codex 测试套接字，隔离真实用户目录和 App Server。
import { copyFile, mkdir, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export async function codexProfile(home, plugin) {
  const root = resolve(plugin)
  const profile = join(home, 'profiles', 'test-desktop')
  await mkdir(join(profile, 'node_modules'), {recursive: true})
  await symlink(root, join(profile, 'node_modules/dsh-for-codex'), 'dir')
  await copyFile(join(root, 'profile/web-mode.yml'), join(profile, 'cordis.patch.yml'))
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'test-desktop', private: true, dependencies: { 'dsh-for-codex': 'link:' + root },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
  }))

  const { nativeRpc } = await import(join(root, 'test/support/codex-rpc.mjs'))
  const now = Math.floor(Date.now() / 1000)
  const threads = ['编译检查', '专项任务'].map((name, index) => ({
    id: '019c9be0-8500-7447-a6a0-807b09af8ac' + index,
    name, cwd: home, projectId: 'proj', source: 'cli', preview: name,
    status: {type:'idle'}, createdAt: now-index, updatedAt: now-index,
    model: 'gpt-test', modelProvider: 'openai', reasoningEffort: 'medium',
    turns: [{id:'turn'+index,status:'completed',items:[
      {type:'userMessage',id:'u'+index,content:[{type:'text',text:'开始'+name}]},
      {type:'agentMessage',id:'a'+index,text:name+'已完成'},
    ]}],
  }))
  let close
  const { socketPath } = await nativeRpc({after: fn => { close = fn }}, async (method, params) => {
    const thread = threads.find(t => t.id === params?.threadId)
    switch (method) {
      case 'project/list': return {data:[{id:'proj',name:'Desktop Test',roots:[{path:home}]}]}
      case 'thread/list': return {data:params.archived || params.parentThreadId ? [] : threads}
      case 'thread/loaded/list': return {data:threads.map(t => t.id)}
      case 'thread/read': return {thread}
      case 'thread/turns/list': return {data:thread.turns}
      case 'thread/resume': return {thread,model:thread.model,reasoningEffort:'medium',modelProvider:'openai',cwd:home}
      case 'modelProvider/list': return {data:[{id:'openai',name:'OpenAI'}]}
      case 'model/list': return {data:[{model:'gpt-test',displayName:'Test',isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]}
      case 'account/read': return {account:null,requiresOpenaiAuth:false}
      case 'config/read': return {config:{model:'gpt-test'},origins:{}}
      default: return {data:[],items:[],requests:[],queue:[],nextCursor:null}
    }
  })
  return {socketPath,close}
}
