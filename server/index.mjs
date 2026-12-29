import { homedir } from 'node:os'
import { join } from 'node:path'
import { createPlanClient } from './plan.mjs'
import { privateStore } from './store.mjs'
import { bridge, port } from './bridge.mjs'

export const info = {
  id:'taverngpt', name:'TavernGPT', description:'Local ChatGPT plan provider for SillyTavern',
}
let stop
export function exit() { stop?.() }

function local(req) {
  if (req.user?.profile?.handle !== 'default-user' || !req.user.profile.admin) return false
  if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return false
  const host=req.headers.host
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) &&
    ['http://'+host,'https://'+host].includes(req.headers.origin) &&
    req.headers['x-taverngpt']==='1' && req.is('application/json')
}

export async function start(router, { directory, request, listenPort=port }) {
  let login, lastError
  const client=createPlanClient({
    name:'TavernGPT', store:privateStore(directory), request,
    openBrowser:url=>login.resolve({url}),
  })
  const relay=await bridge(client,listenPort)
  async function refresh() {
    const list=await client.listModels()
    relay.setModels(list)
    if (!list.length) throw new Error('Empty catalog')
  }
  function begin(account) {
    if (login) return {error:'busy'}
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
    if (!local(req)) return res.status(403).json({error:'local'})
    const action=req.params.action
    try {
      if (action==='login') return res.json(await begin(req.body.account))
      if (action==='cancel') login?.controller.abort()
      if (action==='logout') {
        login?.controller.abort()
        relay.reset()
        lastError=undefined
        const {revoked}=await client.signOut()
        return res.json({...await client.status(),models:[],error:revoked?undefined:'revoke'})
      }
      if (login) return res.json({pending:true})
      if (action==='ticket') return res.json(relay.issue(req.body.model,req.body.effort))
      if (!['status','refresh','cancel'].includes(action)) return res.sendStatus(404)
      const state=await client.status()
      if (action==='refresh') lastError=undefined
      if (!state.sharing) relay.reset()
      else if (action==='refresh' || (!relay.models().length&&!lastError)) {
        try { await refresh() } catch { lastError='catalog' }
      }
      return res.json({...state,models:relay.models(),error:lastError})
    } catch { return res.status(500).json({error:'storage'}) }
  })
  return ()=>{login?.controller.abort();relay.close()}
}

export async function init(router) {
  stop=await start(router,{directory:join(homedir(),'.taverngpt')})
}
