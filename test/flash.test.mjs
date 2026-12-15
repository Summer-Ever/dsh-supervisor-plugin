import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { inbox } from '../src/inbox.mjs'
const home = mkdtempSync(path.join(tmpdir(), 'flash-test-'))
process.env.SUPERVISOR_HOME = home
test.after(() => { if (path.dirname(home) === tmpdir() && /^flash-test-\w{6}$/.test(path.basename(home))) rmSync(home,{recursive:true}) })
const { apply } = await import('../index.js')
const { rememberJob, leadBrief } = await import('../src/lead.mjs')
const jobs = await import('../src/subordinates.mjs')
const db = await import('../src/store.mjs')

test('20 callbacks become 4 followups, approval remains immediate', async () => {
  const normal = [], urgent = []
  const send = inbox({agents:{get:()=>({status:'running', followup:m=>normal.push(m), steer:m=>urgent.push(m)})}},10)
  const batch = Array.from({length:20}, (_,i)=>send('lead','child-'+i,'done','test'))
  send('lead','ask','need-approval','approval')
  assert.equal(urgent.length,1)
  assert.ok((await Promise.all(batch)).every(Boolean))
  assert.equal(normal.length,4)
  assert.equal(new Set(normal.flatMap(m=>m.content[0].text.match(/child-\d+/g))).size,20)
})

test('30 old submissions rotate, newest stays visible', () => {
  for(let i=0;i<30;i++) {
    const id = 'task-'+i
    jobs.registerSubordinate({sessionId:id,supervisor:'many',task:id})
    jobs.updateSubordinate(id,{status:'done',closedAt:1})
    rememberJob('many',id)
  }
  const cfg = db.loadSessionConfig('many')
  const pages = Array.from({length:6},()=>leadBrief(cfg))
  assert.ok(pages.every(p=>p.includes('task-29')))
  assert.equal(new Set(pages.join('\n').match(/task-\d+/g)).size,30)
})

test('Flash dispatch has no plugin concurrency cap and reports paging risk once', async()=>{
  const tools={}, events={}, msgs=[]
  let section
  const ctx={inject(_,fn){fn(ctx)},on(k,fn){(events[k]??=[]).push(fn)},tools:{register(t){tools[t.name]=t}},systemPrompt:{section(s){section=s}},agents:{get:()=>({followup:m=>msgs.push(m)})},subagents:{startActivation:()=>({result:new Promise(()=>{})})}}
  apply(ctx,{watch:false})
  // 夹具身份准备：dispatch_batch / status 属管理类工具，要求调用会话已在登记表里启用主管模式
  // （index.js requireSupervisor → supervisorToolVerdict），否则报「当前会话未启用主管模式」。
  const reg=db.loadRegistry()
  reg.sessions.flash={...(reg.sessions.flash||{}),supervisor:true,enabled:true}
  await db.saveRegistry(reg)
  const exec=id=>({agent:{session:{id,meta:{}},options:{model:'deepseek-v4.1-flash'},ctx:{tools:{guard:()=>()=>{}}}}})
  const call=async(name,args)=>tools['supervisor_'+name].execute(args,exec('flash'))
  const batchSize=15
  const batch=await call('dispatch_batch',{tasks:Array.from({length:batchSize},(_,i)=>({task:'check '+i}))})
  assert.deepEqual(batch.failed,[])
  assert.equal(batch.dispatched.length,batchSize)
  const id=batch.dispatched[0].child_id
  const emit=(name,args)=>events['session/event'].forEach(fn=>fn({id},{type:'tool/call',data:{name,arguments:args}}))
  for(let i=0;i<8;i++) emit('read',{file_path:'./big.ts',offset:i*200+1})
  assert.match(section.text(exec(id)),/暂停顺序翻页/)
  const status=await call('status',{child_id:id})
  assert.equal(status.budget.activity.streak,8)
  assert.equal(status.closed,false)
  assert.equal(msgs.length,1)
  emit('pwsh',{command:'npm test'})
  assert.doesNotMatch(section.text(exec(id)),/暂停顺序翻页/)
})