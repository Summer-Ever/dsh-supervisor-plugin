import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
import {recordIssue,recentIssues} from '../src/debug.mjs'
import {installMode,installStateRoute} from '../src/routes.mjs'
const source=readFileSync(new URL('../lib/client.js',import.meta.url),'utf8')
const piece=source.slice(source.indexOf('function unwrapReply('),source.indexOf('function Editor('))
function client(result,response){
  return vm.runInNewContext(piece+';({request,reportText,readState})',{t:k=>k,scope:{remote:{commands:{execute:async()=>({ok:true,value:{result}})}}},fetch:async()=>response},{filename:'lib/client.js',lineOffset:source.slice(0,source.indexOf('function unwrapReply(')).split('\n').length-1})
}
test('summary followed by HTML login retains both stages without raw data',async()=>{
  const c=client({kind:'success',text:'secret'},{ok:true,status:200,json:async()=>{throw Error('secret')}})
  await assert.rejects(c.request('private-session','save'),e=>{
    const report=c.reportText(e.issues)
    // 写入已生效但回读不可用：第一段标明 WRITE_APPLIED_READBACK_UNAVAILABLE，第二段保留回读失败本身的原因与源码位置。
    assert.match(report,/save\.readback WRITE_APPLIED_READBACK_UNAVAILABLE/);assert.match(report,/NON_JSON HTTP 200 lib\/client\.js:\d+:\d+/)
    assert.doesNotMatch(report,/secret|private-session/);return true
  })
})
test('host command failure survives text-only transport with source location',async()=>{
  let cmd
  installMode({inject(keys,fn){if(keys.includes('commands'))fn({commands:{register:x=>{cmd=x}}})}})
  const rawInput='{secret'
  const reply=await cmd.handler({agent:{session:{id:'one'}},rawInput})
  const error=Object.assign(new SyntaxError('optional syntax diagnostics'),{stack:'SyntaxError: optional syntax diagnostics\n    at handler (file:///C:/dsh-supervisor/src/routes.mjs:294:81)'})
  reply.debug=recordIssue('one','command.parseOrDispatch',error)
  const c=client({kind:reply.kind,text:reply.text,debug:reply.debug})
  await assert.rejects(c.request('one','enable'),e=>{
    const text=c.reportText(e.issues)
    assert.match(text,/command.parseOrDispatch SYNTAX_ERROR src\/routes.mjs:\d+:\d+/);assert.doesNotMatch(text,/secret/);return true
  })
})
test('session history is bounded, isolated and excludes paths and error payloads',()=>{
  const e=Object.assign(Error('Authorization: Bearer secret'),{code:'ESUPERVISORSTALE'})
  e.stack='Error: secret\n    at write (file:///C:/Users/private/dsh-supervisor/src/store.mjs:853:21)'
  for(let i=0;i<10;i++)recordIssue('a','save.persist',e)
  assert.equal(recentIssues('a').length,8);assert.deepEqual(recentIssues('b'),[])
  const text=client().reportText(recentIssues('a'))
  assert.match(text,/ESUPERVISORSTALE src\/store.mjs:853:21/);assert.doesNotMatch(text,/private|secret|Bearer/)
})
test('HTTP 404 missing session has independent diagnostic even before editor loads',async()=>{
  let route,body
  installStateRoute({inject(_,fn){fn({effect:f=>f(),webServer:{register:r=>{route=r}}})}})
  await route.handler({method:'GET',url:'/?session=missing',headers:{host:'localhost'}},{writeHead(){},end:s=>{body=JSON.parse(s)}})
  const c=client(null,{ok:false,status:404,json:async()=>body})
  await assert.rejects(c.readState('missing'),e=>/SESSION_NOT_LOADED/.test(c.reportText(e.issues)))
})
