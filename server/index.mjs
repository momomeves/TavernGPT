import { homedir } from 'node:os'
import { join } from 'node:path'
import { createPlanClient } from './plan.mjs'
import { privateStore } from './store.mjs'
import { bridge, port } from './bridge.mjs'
import { connection, pairing } from './lan.mjs'

export const info = {
  id:'taverngpt', name:'TavernGPT', description:'Local ChatGPT plan provider for SillyTavern',
}
let stop
export function exit() { stop?.() }

export async function start(router, { directory, request, listenPort=port, lan=false }) {
  let login, lastError
  const pc=pairing()
  const client=createPlanClient({
    name:'TavernGPT', store:privateStore(directory), request,
    openBrowser:url=>login.resolve({url}),
  })
  const relay=await bridge(client,listenPort)
  function revokePC() {
    pc.clear()
    relay.revokeRemote()
  }
  async function refresh() {
    const list=await client.listModels()
    relay.setModels(list)
    if (!list.length) throw new Error('Empty catalog')
  }
  function begin(account) {
    if (login) return {error:'busy'}
    revokePC()
    const pending=Promise.withResolvers()
    const controller=new AbortController()
    login={...pending,controller}
    lastError=undefined
    ;(async()=>{
      try {
        const current=await client.status()
        const state=await client.signIn({account,consent:current.connected&&!current.sharing,signal:controller.signal})
        relay.reset()
        if (state.sharing) {
          try { await refresh() } catch { lastError='catalog' }
        }
      } catch {
        if (!controller.signal.aborted) lastError='login'
      } finally {
        pending.resolve({error:'login'})
        login=undefined
      }
    })()
    return pending.promise
  }
  router.post('/:action',async(req,res)=>{
    res.set('Cache-Control','no-store')
    const device=connection(req)
    if (!device || (!device.phone&&!lan)) return res.status(403).json({error:'local'})
    const action=req.params.action
    try {
      if (!device.phone) {
        if (!['pair','status','ticket'].includes(action)) return res.status(403).json({error:'local'})
        if (action==='pair') {
          if (!pc.accept(device,req.session,req.body?.code))
            return res.status(403).json({remote:true,error:'code'})
          relay.revokeRemote()
        }
        if (!pc.matches(device,req.session))
          return res.status(403).json({remote:true,error:'pair'})
        if (action==='ticket') return res.json(relay.issue(req.body.model,req.body.effort,true))
        return res.json({remote:true,sharing:true,models:relay.models()})
      }
      if (action==='pair-status') return res.json({pending:pc.pending()})
      if (action==='login') return res.json(await begin(req.body.account))
      if (action==='cancel') login?.controller.abort()
      if (action==='logout') {
        revokePC()
        login?.controller.abort()
        relay.reset()
        lastError=undefined
        const {revoked}=await client.signOut()
        return res.json({...await client.status(),models:[],error:revoked?undefined:'revoke'})
      }
      if (login) return res.json({pending:true})
      if (action==='ticket') return res.json(relay.issue(req.body.model,req.body.effort))
      if (action==='unpair') revokePC()
      if (!['status','refresh','cancel','code','unpair'].includes(action)) return res.sendStatus(404)
      const state=await client.status()
      if (action==='refresh') lastError=undefined
      if (!state.sharing) { revokePC(); relay.reset() }
      else if (action==='refresh' || (!relay.models().length&&!lastError)) {
        try { await refresh() } catch { lastError='catalog' }
      }
      const offer=lan && state.sharing && !login && relay.models().length>0
      const code=offer && !pc.active() && action==='code' ? pc.issue() : undefined
      return res.json({...state,models:relay.models(),error:lastError,lan:offer,paired:pc.active(),code})
    } catch { return res.status(500).json({error:'storage'}) }
  })
  return ()=>{login?.controller.abort();relay.close()}
}

export async function init(router) {
  const args=globalThis.COMMAND_LINE_ARGS
  if (args?.disableCsrf) throw new Error('TavernGPT requires CSRF protection')
  stop=await start(router,{directory:join(homedir(),'.taverngpt'),lan:args?.listen===true})
}
