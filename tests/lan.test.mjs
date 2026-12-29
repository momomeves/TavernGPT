import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connection, pairing } from '../server/lan.mjs'
import { start } from '../server/index.mjs'
import { privateStore } from '../server/store.mjs'
import { bridge } from '../server/bridge.mjs'

const device=(peer,host)=>{
  const address=host+':8000'
  return {socket:{localAddress:host,remoteAddress:peer,localPort:8000},
    user:{profile:{handle:'default-user',admin:true}},session:{},is:()=>true,
    headers:{host:address,origin:'http://'+address,'x-taverngpt':'1'}}
}
const phone=device('127.0.0.1','127.0.0.1')
const pc=device('10.2.3.4','10.2.3.5')
const model='example'

test('only direct connections with matching LAN origin and socket are eligible',()=>{
  assert.equal(connection(phone).phone,true)
  assert.equal(connection(pc).phone,false)
  const mapped={...pc,socket:{...pc.socket,remoteAddress:'::ffff:10.2.3.4'}}
  assert.equal(connection(mapped).peer,'10.2.3.4')
  for (const other of [device('203.0.113.1','10.2.3.5'),device('10.2.3.4','127.0.0.1'),
    device('10.2.3.4','203.0.113.3'),{...pc,headers:phone.headers},
    {...pc,headers:{...pc.headers,origin:'http://other.example'}},
    {...pc,headers:{...pc.headers,'x-forwarded-for':'127.0.0.1'}},
    {...phone,headers:{...phone.headers,forwarded:'for=10.2.3.4'}},
    {...pc,session:undefined},{...pc,socket:{...pc.socket,localPort:9000}}]){
    assert.equal(connection(other),undefined)
  }
})

test('short-lived code, attempt limit, single use and browser binding',()=>{
  let now=0
  const p=pairing(()=>now),browser={},client=connection(pc)
  const first=p.issue()
  now+=120000
  assert.equal(p.accept(client,browser,first),false)
  const second=p.issue()
  for(let i=0;i<5;i++) assert.equal(p.accept(client,browser,'bad'),false)
  assert.equal(p.accept(client,browser,second),false)
  const code=p.issue()
  assert.match(code,/^\d{8}$/)
  assert.equal(p.accept(client,browser,code),true)
  assert.equal(p.accept(client,{},code),false)
  assert.equal(p.matches(client,browser),true)
  assert.equal(p.matches(client,{}),false)
  assert.equal(p.matches({...client,peer:'10.2.3.6'},browser),false)
  now+=12*3600000
  assert.equal(p.matches(client,browser),false)
})

test('phone alone manages credentials, a paired browser gets only models and tickets',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'taverngpt-test-'))
  let handler
  const stop=await start({post:(_,fn)=>{handler=fn}},{directory,listenPort:0,lan:true,
    request:async()=>Response.json({models:[{slug:model,visibility:'list'}]})})
  t.after(async()=>{stop();await rm(directory,{force:true,recursive:true})})
  await privateStore(directory).write({host:'test',client:'demo',session:{
    access:'private-test',scopes:['chatgpt.tokens.use.direct'],expires:Date.now()+3600000}})
  const res={set(){},status(){return this},json:value=>value}
  const call=(req,action,body={})=>handler({...req,params:{action},body},res)
  assert.equal((await call(pc,'ticket',{model})).error,'pair')
  const {code}=await call(phone,'code')
  assert.match(code,/^\d{8}$/)
  const joined=await call(pc,'pair',{code})
  assert.equal(joined.sharing,true)
  assert.deepEqual(Object.keys(joined).sort(),['models','remote','sharing'])
  assert.ok(!JSON.stringify(pc.session).includes('private-test'))
  for (const action of ['login','logout','refresh','unpair','code','pair-status','cancel'])
    assert.equal((await call(pc,action)).error,'local')
  assert.equal((await call(phone,'status')).paired,true)
  assert.ok((await call(pc,'ticket',{model})).ticket)
  assert.equal((await call({...pc,session:{}},'ticket',{model})).error,'pair')
  await call(phone,'unpair')
  assert.equal((await call(pc,'ticket',{model})).error,'pair')
  assert.ok((await call(phone,'ticket',{model})).ticket)
  const next=await call(phone,'code')
  await call(pc,'pair',{code:next.code})
  await call(phone,'logout')
  assert.equal((await call(pc,'ticket',{model})).error,'pair')
})

test('revoking PC removes unused remote tickets without affecting phone',async t=>{
  const relay=await bridge({ask:async()=>({text:'ok'})},0)
  t.after(()=>relay.close())
  relay.setModels([{slug:model}])
  const send=ticket=>fetch('http://127.0.0.1:'+relay.port+'/v1/chat/completions',{
    method:'POST',headers:{'X-TavernGPT-Request':ticket,'Content-Type':'application/json'},
    body:JSON.stringify({model,messages:[{role:'user',content:'hi'}]}),
  })
  const local=relay.issue(model,'').ticket, remote=relay.issue(model,'',true).ticket
  relay.revokeRemote()
  assert.equal((await send(remote)).status,403)
  assert.equal((await send(local)).status,200)
})
