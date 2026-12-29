import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bridge, prompt } from '../server/bridge.mjs'
import { privateStore } from '../server/store.mjs'
import { createPlanClient } from '../server/plan.mjs'
import { start } from '../server/index.mjs'

const record={host:'test',client:'demo',session:{
  access:'local-test-only',scopes:['chatgpt.tokens.use.direct'],expires:Date.now()+3600000,
}}
const messages=[{role:'system',content:'setting'},{role:'assistant',content:'A'},
  {role:'user',name:'B',content:[{type:'text',text:'Hi'}]}]
const done={type:'response.completed',response:{status:'completed',usage:{total_tokens:10}}}
const delta={type:'response.output_text.delta',delta:'Привет 🌙'}
const model='example'
const sse=events=>new Response(events.map(event=>'data: '+JSON.stringify(event)+'\r\n\r\n').join(''))

async function setup(t) {
  const mock={events:[delta,done],calls:0}
  const client=createPlanClient({
    store:{read:async()=>record},
    async request(url,options) {
      assert.equal(url,'https://api.openai.com/v1/responses')
      assert.equal(options.headers.Authorization,'Bearer '+record.session.access)
      mock.calls++
      mock.sent=JSON.parse(options.body)
      return sse(mock.events)
    },
  })
  const relay=await bridge(client,0)
  t.after(()=>relay.close())
  relay.setModels([{slug:model,name:'Example',efforts:['low','high']}])
  const send=(ticket,extra={})=>fetch('http://127.0.0.1:'+relay.port+'/v1/chat/completions',{
    method:'POST',headers:{'X-TavernGPT-Request':ticket,'Content-Type':'application/json'},
    body:JSON.stringify({model,messages,...extra}),
  })
  return {mock,relay,send,ticket:()=>relay.issue(model,'low').ticket}
}

test('single-use authorization, selected model and text only',async t=>{
  const {mock,relay,send,ticket}=await setup(t)
  assert.equal(relay.issue(model,'medium').error,'effort')
  assert.equal(relay.issue('other','').error,'model')
  assert.equal((await send('invalid')).status,403)
  const once=ticket()
  const reply=await (await send(once)).json()
  assert.equal(reply.choices[0].message.content,delta.delta)
  assert.equal(reply.usage.total_tokens,10)
  assert.deepEqual(mock.sent,{model,stream:true,store:false,reasoning:{effort:'low'},input:[
    {role:'developer',content:'setting'},{role:'assistant',content:'A'},{role:'user',content:'B: Hi'}]})
  assert.equal((await send(once)).status,403)
  for(const extra of [{model:'other'},{n:2},{tools:[{}]},{messages:[]}]){
    assert.equal((await send(ticket(),extra)).ok,false)
  }
  assert.throws(()=>prompt([{role:'user',content:[{type:'image_url'}]}]))
  const old=ticket()
  relay.reset()
  assert.equal((await send(old)).status,403)
  assert.equal(mock.calls,1)
})

test('stream must complete, usage limit errors are redacted',async t=>{
  const {mock,send,ticket}=await setup(t)
  const stream=async()=>(await send(ticket(),{stream:true})).text()
  const result=await stream()
  assert.match(result,/Привет 🌙/)
  assert.match(result,/\[DONE\]/)
  mock.events=[delta]
  assert.match(await stream(),/Stream interrupted/)
  mock.events=[delta,{type:'response.failed',response:{error:{
    code:'subscription_sharing_usage_limit_exceeded',message:'private details',
  }}}]
  const error=await stream()
  assert.match(error,/usage limits/)
  assert.doesNotMatch(error,/private details|\[DONE\]/)
})

test('plugin requires local ST user, origin and custom header, never returns access token',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'taverngpt-'))
  let handler
  const stop=await start({post:(_,fn)=>{handler=fn}},{directory,listenPort:0,
    request:async()=>Response.json({models:[{slug:model,visibility:'list'}]})})
  t.after(async()=>{stop();await rm(directory,{force:true,recursive:true})})
  await privateStore(directory).write(record)
  if (process.platform!=='win32') assert.equal((await stat(join(directory,'session.json'))).mode&0o777,0o600)
  const req={user:{profile:{handle:'default-user',admin:true}},socket:{remoteAddress:'127.0.0.1'},
    headers:{host:'localhost:8000',origin:'http://localhost:8000','x-taverngpt':'1'},
    is:()=>true,params:{action:'status'}}
  const res={set(){},status(){return this},json:value=>value}
  const status=await handler(req,res)
  assert.equal(status.sharing,true)
  assert.equal(JSON.stringify(status).includes(record.session.access),false)
  for(const extra of [{user:null},{socket:{remoteAddress:'192.0.2.1'}},
    {headers:{...req.headers,origin:'https://example.org'}},{headers:{...req.headers,'x-taverngpt':''}}]){
    assert.equal((await handler({...req,...extra},res)).error,'local')
  }
})
