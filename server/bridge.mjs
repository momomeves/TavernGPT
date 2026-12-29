import { createServer } from 'node:http'
import { randomUUID, randomBytes } from 'node:crypto'
import { PlanError } from './plan.mjs'

export const port = 18471
const levels = ['none','minimal','low','medium','high','xhigh','max']

class LocalError extends Error {}

export function prompt(messages) {
  if (!Array.isArray(messages) || !messages.length) throw new LocalError('Пустой запрос / Empty prompt')
  const input = []
  for (const m of messages) {
    if (!['system','developer','user','assistant'].includes(m?.role) || m.tool_calls?.length)
      throw new LocalError('Отключите инструменты / Disable tools')
    const blocks = Array.isArray(m.content) ? m.content : [{type:'text', text:m.content}]
    if (!blocks.every(b => b?.type === 'text' && typeof b.text === 'string'))
      throw new LocalError('Поддерживается только текст / Text only')
    const text = blocks.map(b => b.text).join('\n')
    if (!text.trim()) continue
    const name = ['assistant','user'].includes(m.role) && typeof m.name === 'string' ? m.name.trim() : ''
    input.push({role:m.role === 'system' ? 'developer' : m.role, content:name ? name + ': ' + text : text})
  }
  if (!input.length) throw new LocalError('Пустой запрос / Empty prompt')
  return input
}

function json(res, code, data) {
  res.writeHead(code, {'Content-Type':'application/json', 'Cache-Control':'no-store'})
  res.end(JSON.stringify(data))
}

async function bodyOf(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > 16 * 1024 * 1024) throw new LocalError('Запрос больше 16 МБ / Request exceeds 16 MB')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString())
}

export async function bridge(client, listenPort = port) {
  const tickets = new Map()
  const pending = new Set()
  let models = []
  const server = createServer(async (req,res) => {
    const expected = '127.0.0.1:' + server.address()?.port
    if (req.headers.host !== expected || req.headers.origin || req.headers['sec-fetch-site'])
      return json(res,403,{error:{message:'Local server only'}})
    if (req.method === 'GET' && req.url === '/v1/models') {
      if (!models.length) return json(res,401,{error:{message:'Open Extensions → TavernGPT'}})
      return json(res,200,{object:'list',data:models.map(m=>({id:m.slug,object:'model',name:m.name}))})
    }
    const token = req.headers['x-taverngpt-request']
    const pass = tickets.get(token)
    tickets.delete(token)
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' ||
        !pass || pass.until < Date.now())
      return json(res,403,{error:{message:'Reconnect TavernGPT / Переподключите TavernGPT'}})
    const stop = new AbortController()
    stop.remote=pass.remote
    pending.add(stop)
    res.on('close', () => stop.abort())
    try {
      const body = await bodyOf(req)
      if (body.model !== pass.model || !models.some(m=>m.slug===pass.model))
        throw new LocalError('Проверьте модель / Check selected model')
      if (body.tools?.length || body.response_format || body.n > 1)
        throw new LocalError('Отключите инструменты, JSON и несколько ответов / Use one text response')
      const input = prompt(body.messages)
      const stream = body.stream === true
      const info = { id:'chatcmpl-'+randomUUID(), model:pass.model, created:Math.floor(Date.now()/1000) }
      const send = payload => {
        if (!res.headersSent) res.writeHead(200, {
          'Content-Type':'text/event-stream; charset=utf-8', 'Cache-Control':'no-store',
        })
        res.write('data: '+JSON.stringify(payload)+'\n\n')
      }
      const part = (delta,finish_reason=null) =>
        send({...info,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})
      let started = false
      const result = await client.ask({
        input, model:pass.model, effort:pass.effort, signal:stop.signal,
        onText(text) {
          if (!stream || stop.signal.aborted) return
          part(started ? {content:text} : {role:'assistant',content:text})
          started = true
        },
      })
      if (stop.signal.aborted) return
      if (stream) {
        if (!started) part({role:'assistant',content:result.text})
        part({},'stop')
        res.end('data: [DONE]\n\n')
      } else {
        const u = result.usage
        json(res,200,{...info,object:'chat.completion',
          choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:result.text}}],
          usage:u && {prompt_tokens:u.input_tokens,completion_tokens:u.output_tokens,total_tokens:u.total_tokens}})
      }
    } catch (e) {
      if (res.destroyed) return
      const message = e instanceof LocalError || e instanceof PlanError ? e.message :
        'Ошибка ChatGPT. Проверьте вход и модель / Check sign-in and model'
      const error = {error:{message:'TavernGPT · '+message}}
      if (res.headersSent) res.end('data: '+JSON.stringify(error)+'\n\n')
      else json(res,502,error)
    } finally { pending.delete(stop) }
  })
  await new Promise((ok,fail) => {
    server.once('error',fail)
    server.listen(listenPort,'127.0.0.1',ok)
  })
  function reset() {
    models=[]
    tickets.clear()
    for (const task of pending) task.abort()
  }
  return {
    port:server.address().port,
    setModels(list) { models=list },
    models:()=>models,
    reset,
    revokeRemote() {
      for (const [key,pass] of tickets) if (pass.remote) tickets.delete(key)
      for (const task of pending) if (task.remote) task.abort()
    },
    issue(model,effort,remote=false) {
      const match=models.find(m=>m.slug===model)
      if (!match) return {error:'model'}
      if (effort && (!levels.includes(effort) || (match.efforts?.length && !match.efforts.includes(effort))))
        return {error:'effort'}
      for (const [k,v] of tickets) if (v.until < Date.now()) tickets.delete(k)
      if (tickets.size>=32) return {error:'busy'}
      const ticket=randomBytes(24).toString('hex')
      tickets.set(ticket,{model,effort,remote,until:Date.now()+30000})
      return {ticket}
    },
    close() { reset(); server.close(); server.closeAllConnections() },
  }
}
