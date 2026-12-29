import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { isIPv4 } from 'node:net'

const loopback = ip => ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(ip)
const ipv4 = ip => ip?.replace(/^::ffff:/i,'')
function privateAddress(ip) {
  if (!isIPv4(ip)) return false
  const [a,b]=ip.split('.').map(Number)
  return a===10 || (a===172 && b>=16 && b<=31) || (a===192 && b===168)
}

// Use the socket peer and destination. Never accept a proxy's claim of local access.
export function connection(req) {
  if (req.user?.profile?.handle!=='default-user' || !req.user.profile.admin) return
  const {headers,socket}=req
  if (headers['x-taverngpt']!=='1' || !req.is('application/json')) return
  if (Object.keys(headers).some(h=>h==='forwarded'||h.startsWith('x-forwarded-')||h==='x-real-ip'||h==='via')) return
  const host=headers.host
  if (!host || headers.origin!==(socket.encrypted?'https://':'http://')+host) return
  if (loopback(socket.remoteAddress) && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host))
    return {phone:true}
  const peer=ipv4(socket.remoteAddress), local=ipv4(socket.localAddress)
  if (!privateAddress(peer) || !privateAddress(local) || !req.session) return
  const port=socket.localPort
  const defaultPort=socket.encrypted?443:80
  if (host!==local+(port===defaultPort?'':':'+port)) return
  return {phone:false,peer,origin:headers.origin}
}

// Keep one browser grant in memory. ST signs the per-browser session cookie.
// No OpenAI credential, pairing code or client address goes into ST settings.
export function pairing(now=Date.now) {
  let challenge,grant
  const active=()=>Boolean(grant && now()<grant.until)
  return {
    active,
    pending:()=>Boolean(challenge && challenge.attempts>0 && now()<challenge.until),
    clear() { grant=challenge=undefined },
    issue() {
      const code=String(randomInt(100000000)).padStart(8,'0')
      challenge={code,until:now()+120000,attempts:5}
      return code
    },
    accept(device,session,code) {
      if (device.phone || !challenge || now()>=challenge.until || challenge.attempts<=0) return false
      challenge.attempts--
      if (typeof code!=='string' || !/^[0-9]{8}$/.test(code) ||
          !timingSafeEqual(Buffer.from(code),Buffer.from(challenge.code))) return false
      challenge=undefined
      session.tavernGPT=randomBytes(32).toString('hex')
      grant={...device,id:session.tavernGPT,until:now()+12*3600000}
      return true
    },
    matches(device,session) {
      return active() && grant.id===session.tavernGPT && grant.peer===device.peer && grant.origin===device.origin
    },
  }
}
