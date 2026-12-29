import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { generateKeyPair, exportJWK, SignJWT } from 'jose'
import { createPlanClient } from '../server/plan.mjs'

const issuer='https://auth.openai.com'
const permission='chatgpt.tokens.use.direct'
const {publicKey, privateKey}=await generateKeyPair('ES256')
const jwk=await exportJWK(publicKey)

function fixture() {
  let record, query, counter=0
  const mock={scope:permission, badNonce:false, refreshes:0, revocations:0}
  const store={read:async()=>structuredClone(record),write:async data=>{record=structuredClone(data)}}
  const client=createPlanClient({
    store, name:'TavernGPT',
    async openBrowser(url) {
      query=new URL(url).searchParams
      mock.query=query
      assert.equal(new URL(url).origin,issuer)
      assert.equal(query.get('code_challenge_method'),'S256')
      const target=new URL(query.get('redirect_uri'))
      assert.equal(target.hostname,'127.0.0.1')
      target.searchParams.set('state','wrong')
      assert.equal((await fetch(target)).status,400)
      target.searchParams.set('state',query.get('state'))
      target.searchParams.set('code','test')
      if(query.get('client_id')==='dynamic_agent_client') target.searchParams.set('client_id','demo-'+(++counter))
      if(mock.mismatch) target.searchParams.set('client_id','other')
      if(mock.cancel) target.searchParams.set('error','access_denied')
      assert.equal((await fetch(target)).status,200)
    },
    async request(url,{body,redirect}) {
      assert.equal(redirect,'error')
      if(url===issuer+'/.well-known/jwks.json') return Response.json({keys:[jwk]})
      if(url===issuer+'/.well-known/openid-configuration')
        return Response.json({issuer,revocation_endpoint:issuer+'/revoke'})
      if(String(url)===issuer+'/revoke') {
        mock.revocations++
        assert.equal(body.get('token'),record.session.refresh)
        return new Response(null,{status:200})
      }
      if(url==='https://api.openai.com/v1/models')
        return Response.json({models:[{slug:'public',visibility:'list'},{slug:'hidden',visibility:'hide'}]})
      assert.equal(url,issuer+'/api/accounts/oauth/token')
      if(body.get('grant_type')==='refresh_token'){
        mock.refreshes++
        assert.equal(body.get('refresh_token'),'original')
        if(mock.invalid) return Response.json({error:'invalid_grant'},{status:400})
        return Response.json({access_token:'renewed',refresh_token:'next',expires_in:3600})
      }
      const challenge=createHash('sha256').update(body.get('code_verifier')).digest('base64url')
      assert.equal(challenge,query.get('code_challenge'))
      assert.equal(body.get('redirect_uri'),query.get('redirect_uri'))
      const id_token=await new SignJWT({nonce:mock.badNonce?'invalid':query.get('nonce')})
        .setProtectedHeader({alg:'ES256'}).setIssuer(issuer).setSubject('anonymous')
        .setAudience(body.get('client_id')).setExpirationTime('5m').sign(privateKey)
      return Response.json({id_token,scope:mock.scope,access_token:'local',refresh_token:'original',expires_in:45})
    }
  })
  return {mock,store,client}
}

test('loopback login, serialized refresh, revoke and switching registration',async()=>{
  const {client,store,mock}=fixture()
  const state=await client.signIn()
  assert.equal(state.sharing,true)
  const host=mock.query.get('ext_agent_host_id')
  assert.match(host,/^urn:uuid:/)
  const [models]=await Promise.all([client.listModels(),client.listModels()])
  assert.deepEqual(models.map(m=>m.slug),['public'])
  assert.equal(mock.refreshes,1)
  assert.equal((await store.read()).session.refresh,'next')
  assert.deepEqual(await client.signOut(),{revoked:true})
  assert.equal(mock.revocations,1)
  assert.equal((await store.read()).session,null)
  assert.equal((await client.signIn({account:'new'})).count,2)
  assert.equal(mock.query.get('ext_agent_host_id'),host)
  await client.signOut()
  await client.signIn({account:0})
  assert.equal(mock.query.get('client_id'),'demo-1')
  assert.equal(mock.query.has('agent_name_hint'),false)
  assert.equal((await client.status()).selected,0)
})

test('denial, nonce and client mismatch never replace saved credentials',async()=>{
  const {client,mock,store}=fixture()
  mock.cancel=true
  await assert.rejects(client.signIn())
  mock.cancel=false
  mock.badNonce=true
  await assert.rejects(client.signIn())
  assert.equal((await client.status()).connected,false)
  mock.badNonce=false
  await client.signIn()
  const before=await store.read()
  mock.mismatch=true
  await assert.rejects(client.signIn())
  assert.deepEqual(await store.read(),before)
})

test('no inference without grant, invalid refresh clears session',async()=>{
  const {client,mock}=fixture()
  mock.scope='openid'
  assert.equal((await client.signIn()).sharing,false)
  await assert.rejects(client.listModels())
  assert.equal(mock.refreshes,0)
  mock.scope=permission
  await client.signIn({consent:true})
  assert.equal(mock.query.get('prompt'),'consent')
  mock.invalid=true
  await assert.rejects(client.listModels())
  assert.equal((await client.status()).connected,false)
})
