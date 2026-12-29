import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createLocalJWKSet, jwtVerify } from 'jose'

const issuer = 'https://auth.openai.com'
const api = 'https://api.openai.com/v1'
const initial = 'dynamic_agent_client'
const permission = 'chatgpt.tokens.use.direct'
const scope = 'openid profile email offline_access resource.invoke ' + permission
const random = () => randomBytes(32).toString('base64url')
const timeout = (signal, ms) => AbortSignal.any([signal, AbortSignal.timeout(ms)])
const canUse = record => !!record.session?.access && record.session.scopes.includes(permission)

function authorize(params, openBrowser, signal) {
  return new Promise((resolve, reject) => {
    let redirect, done = false
    const server = createServer((req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      const url = URL.parse(req.url, redirect)
      const q = url?.searchParams
      if (done || !url || req.method !== 'GET' ||
          req.headers.host !== new URL(redirect).host ||
          url.origin + url.pathname !== redirect ||
          q.getAll('state').length !== 1 || q.get('state') !== params.state) {
        res.writeHead(400).end('Недействительный запрос')
        return
      }
      res.end('Вернитесь в SillyTavern. / Return to SillyTavern to check sign-in.')
      if (q.has('error')) return finish(new Error('Вход отменён или отклонён'))
      const client = q.get('client_id') ?? params.client_id
      if (!client || client === initial || q.getAll('client_id').length > 1 ||
          (params.client_id !== initial && params.client_id !== client) ||
          q.getAll('code').length !== 1 || !q.get('code')) {
        return finish(new Error('Некорректный ответ авторизации'))
      }
      finish(null, { client, code: q.get('code'), redirect })
    })
    function finish(error, result) {
      if (done) return
      done = true
      signal.removeEventListener('abort', stop)
      server.close()
      if (error) reject(error)
      else resolve(result)
    }
    const stop = () => finish(new Error('Вход остановлен или истекло время'))
    server.on('error', () => finish(new Error('Не удалось запустить callback')))
    server.listen(0, '127.0.0.1', async () => {
      if (done) return server.close()
      redirect = 'http://127.0.0.1:' + server.address().port + '/auth/callback'
      const query = new URLSearchParams({ ...params, redirect_uri: redirect })
      try { await openBrowser(issuer + '/api/accounts/authorize?' + query) }
      catch { finish(new Error('Не удалось открыть браузер')) }
    })
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
  })
}

const unusable = new Set([
  'invalid_grant', 'invalid_refresh_token', 'token_expired',
  'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'
])

async function exchange(fields, signal, request) {
  const res = await request(issuer + '/api/accounts/oauth/token', {
    method: 'POST', redirect: 'error', signal: timeout(signal, 20000),
    body: new URLSearchParams({ ...fields, resource: api })
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error('Ошибка обмена OAuth, HTTP ' + res.status)
    err.invalid = unusable.has(data.error)
    throw err
  }
  return data
}

function session(data, previous) {
  const scopes = typeof data.scope === 'string'
    ? data.scope.split(/\s+/) : previous?.scopes ?? []
  if (scopes.includes(permission) && (!data.access_token || !(data.expires_in > 0)))
    throw new Error('Недостаточно данных для доступа к плану')
  return {
    scopes, access: data.access_token, refresh: data.refresh_token ?? previous?.refresh,
    expires: Date.now() + Number(data.expires_in || 0) * 1000
  }
}

async function login(old, name, openBrowser, signal, request, consent) {
  const verifier = random(), nonce = random()
  const params = {
    client_id: old.client || initial, ext_agent_host_id: old.host,
    ...(!old.client ? { agent_name_hint: name } : {}),
    ...(consent ? { prompt: 'consent' } : {}),
    response_type: 'code', scope, resource: api, state: random(), nonce,
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url')
  }
  const { client, code, redirect } =
    await authorize(params, openBrowser, timeout(signal, 300000))
  const data = await exchange({
    grant_type: 'authorization_code', client_id: client,
    code, code_verifier: verifier, redirect_uri: redirect
  }, signal, request)
  const keys = await request(issuer + '/.well-known/jwks.json', {
    redirect: 'error', signal: timeout(signal, 15000)
  })
  if (!keys.ok) throw new Error('Ключи OpenAI недоступны')
  const { payload } = await jwtVerify(data.id_token,
    createLocalJWKSet(await keys.json()), {
      issuer, audience: client, algorithms: ['RS256', 'ES256'],
      requiredClaims: ['sub', 'exp', 'nonce']
    })
  if (payload.nonce !== nonce || !payload.sub ||
      (old.subject && payload.sub !== old.subject) ||
      (payload.azp && payload.azp !== client))
    throw new Error('Не удалось подтвердить выбранный профиль')
  return { host: old.host, client, subject: payload.sub, session: session(data) }
}

// Only fixed messages may cross the server boundary. Never relay provider error bodies.
export class PlanError extends Error {}

function failure(code, status) {
  if (code === 'subscription_sharing_usage_limit_exceeded')
    return new PlanError('Проверьте лимиты ChatGPT / Check ChatGPT usage limits')
  if (code === 'subscription_sharing_usage_unavailable')
    return new PlanError('Проверка лимитов временно недоступна / Usage check unavailable')
  if (status === 401 || status === 403)
    return new PlanError('Проверьте вход и доступ к модели / Check sign-in and model access')
  return new PlanError(status ? 'OpenAI · HTTP ' + status : 'Генерация не завершена / Incomplete response')
}

async function call(access, signal, request, body) {
  const res = await request(api + (body ? '/responses' : '/models'), {
    method: body ? 'POST' : 'GET', redirect: 'error',
    signal: timeout(signal, body ? 150000 : 20000),
    headers: {
      Authorization: 'Bearer ' + access,
      ...(body ? { 'Content-Type': 'application/json', Accept: 'text/event-stream' } : {})
    },
    body: body && JSON.stringify(body)
  })
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    throw failure(data?.error?.code, res.status)
  }
  return res
}

async function* events(stream) {
  if (!stream) throw new Error('Пустой ответ')
  let pending = ''
  for await (const part of stream.pipeThrough(new TextDecoderStream())) {
    pending += part
    if (pending.length > 4_000_000) throw new Error('Превышен размер буфера события')
    const blocks = pending.split(/\r?\n\r?\n/)
    pending = blocks.pop()
    for (const block of blocks) {
      const data = block.split(/\r?\n/).filter(s => s.startsWith('data:'))
        .map(s => s.slice(5).trimStart()).join('\n')
      if (!data || data === '[DONE]') continue
      let event
      try { event = JSON.parse(data) }
      catch { throw new Error('Повреждён поток ответа') }
      yield event
    }
  }
}

async function readAnswer(res, onText) {
  let text = ''
  for await (const event of events(res.body)) {
    if (event.type === 'response.output_text.delta') {
      text += event.delta
      onText(event.delta)
    }
    if (event.type === 'response.refusal.delta')
      throw new PlanError('Модель отказалась отвечать / Model declined the request')
    if (['error','response.failed','response.incomplete'].includes(event.type))
      throw failure(event.response?.error?.code ?? event.error?.code ?? event.code)
    if (event.type === 'response.completed') {
      const result = event.response
      if (result?.status !== 'completed') throw failure()
      const parts = (result.output ?? []).filter(i => i.type === 'message')
        .flatMap(i => i.content ?? [])
      if (parts.some(p => p.type === 'refusal')) throw new PlanError('Модель отказалась отвечать / Model declined the request')
      const final = parts.filter(p => p.type === 'output_text').map(p => p.text).join('')
      if (!(final || text).trim()) throw new Error('Нет текста ответа')
      return { text: final || text, usage: result.usage }
    }
  }
  throw new PlanError('Поток оборвался / Stream interrupted before response.completed')
}

async function revoke(record, request) {
  if (!record.session?.refresh) return false
  for (const delay of [0, 750]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay))
    try {
      const opts = { redirect: 'error', signal: AbortSignal.timeout(6000) }
      const res = await request(issuer + '/.well-known/openid-configuration', opts)
      if (!res.ok) continue
      const info = await res.json()
      const endpoint = new URL(info.revocation_endpoint)
      if (info.issuer !== issuer || endpoint.origin !== issuer) return false
      const reply = await request(endpoint, {
        ...opts, method: 'POST', body: new URLSearchParams({
          client_id: record.client, token: record.session.refresh,
          token_type_hint: 'refresh_token'
        })
      })
      if (reply.status < 500) return reply.status === 200
    } catch { /* Повтор ограничен двумя попытками. */ }
  }
  return false
}

export function createPlanClient({ name, store, openBrowser, request = fetch }) {
  let queue = Promise.resolve()
  let lifetime = new AbortController()

  function run(fn, cancel = new AbortController().signal) {
    const signal = AbortSignal.any([cancel, lifetime.signal])
    const job = queue.then(async () => {
      signal.throwIfAborted()
      let record = await store.read()
      if (!record) {
        record = { host: 'urn:uuid:' + randomUUID() }
        await store.write(record)
      }
      return fn(record, signal)
    })
    queue = job.catch(() => {})
    return job
  }

  async function access(record, signal) {
    if (!canUse(record)) throw new Error('Требуется разрешение на использование плана')
    const s = record.session
    if (s.expires > Date.now() + 90000) return s.access
    if (!s.refresh) throw new Error('Повторите вход')
    let data
    try {
      data = await exchange({
        grant_type: 'refresh_token', client_id: record.client, refresh_token: s.refresh
      }, signal, request)
    } catch (e) {
      if (e.invalid) {
        await store.write({ ...record, session: null })
        throw new Error('Сеанс истёк. Повторите вход')
      }
      throw e
    }
    const next = { ...record, session: session(data, s) }
    await store.write(next)
    if (!canUse(next)) throw new Error('План больше недоступен')
    return next.session.access
  }

  // Only the active account has credentials. Keep registration IDs after sign-out.
  const registrations = r => r.accounts ?? (r.client ? [{client:r.client,subject:r.subject}] : [])
  const status = r => ({
    connected: !!r.session, sharing: canUse(r),
    count: registrations(r).length, selected: r.selected ?? 0,
  })
  return {
    status: () => run(status),
    signIn({ consent = false, signal, account } = {}) {
      return run(async (old, stop) => {
        const accounts = [...registrations(old)]
        const selected = account === 'new' ? accounts.length : (account ?? old.selected ?? 0)
        if (!Number.isInteger(selected) || selected < 0 || selected > accounts.length ||
            (old.session && selected !== (old.selected ?? 0))) throw new Error('Sign out before switching')
        const target = { host:old.host, ...accounts[selected] }
        const next = await login(target, name, openBrowser, stop, request, consent)
        stop.throwIfAborted()
        if (accounts.some((a,i) => i !== selected && a.client === next.client))
          throw new Error('Choose the existing registration')
        accounts[selected] = { client:next.client, subject:next.subject }
        next.accounts = accounts
        next.selected = selected
        await store.write(next)
        return status(next)
      }, signal)
    },
    listModels(cancel) {
      return run(async (r, signal) => {
        const res = await call(await access(r, signal), signal, request)
        const { models } = await res.json()
        return models.filter(m => m.visibility === 'list' && typeof m.slug === 'string')
          .map(m => ({ slug: m.slug, name: m.display_name || m.slug,
            efforts: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
              .map(v => typeof v === 'string' ? v : v?.effort).filter(v => typeof v === 'string') }))
      }, cancel)
    },
    ask({ model, input, effort, onText = () => {}, signal }) {
      return run(async (r, stop) => {
        const body = { model, input,
          store: false, stream: true }
        if (effort) body.reasoning = { effort }
        const res = await call(await access(r, stop), stop, request, body)
        return readAnswer(res, onText)
      }, signal)
    },
    signOut() {
      lifetime.abort()
      lifetime = new AbortController()
      return run(async r => {
        const revoked = await revoke(r, request)
        await store.write({ ...r, session: null })
        return { revoked }
      })
    }
  }
}
