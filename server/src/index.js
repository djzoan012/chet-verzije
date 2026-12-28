const SCOPES = 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging'
/** Older calls and messages have already been announced. */
const FRESH_MS = 60_000

const services = {
  token: 'https://oauth2.googleapis.com/token',
  firestore: 'https://firestore.googleapis.com/v1',
  messaging: 'https://fcm.googleapis.com/v1',
}

class Refused extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env)
    } catch (e) {
      if (e instanceof Refused) return new Response(e.message, { status: e.status })
      console.error(e.message)
      return new Response('Server error', { status: 500 })
    }
  },
}

async function handle(request, env) {
  const path = new URL(request.url).pathname
  if (request.method === 'GET' && path === '/') return health(env)
  const token = request.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1]
  if (request.method === 'GET' && path === '/relay') return relay(env, token)
  if (request.method !== 'POST' || (path !== '/call' && path !== '/message')) throw new Refused(404, 'Not found')

  const body = await request.json().catch(() => null)
  const id = path === '/call' ? body?.id : body?.chat
  if (!token) throw new Refused(401, 'Sign in')
  if (typeof id !== 'string' || !/^[\w-]{1,200}$/.test(id)) throw new Refused(400, 'Bad id')

  const service = connect(env)
  const notice = path === '/call' ? await aboutCall(service, token, id) : await aboutMessage(service, token, id)
  const sent = await deliver(service, notice)
  return Response.json({ sent })
}

async function health(env) {
  const text = (body, status) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  try {
    await accessToken(connect(env))
  } catch (e) {
    console.error(e.message)
    return text('Ključ FIREBASE_KLJUC nije ispravan. Nalepi ceo tekst fajla iz Firebase-a.', 500)
  }
  if (!env.POSREDNIK) return text('Chet server radi.', 200)
  try {
    await relayServers(env)
  } catch (e) {
    console.error(e.message)
    return text('Obaveštenja rade, ali adresa u polju POSREDNIK nije ispravna.', 500)
  }
  return text('Chet server radi.', 200)
}

/**
 * Read as the sender, so Firestore checks the signature of the token and the rules decide whether this
 * person belongs to the call or chat. Only after that may the token's own contents be trusted.
 */
async function readAsSender(service, token, path) {
  const response = await fetch(`${service.urls.firestore}/${service.documents}/${path}`, { headers: { Authorization: `Bearer ${token}` } })
  if ([400, 401, 403, 404].includes(response.status)) throw new Refused(403, 'Not allowed')
  if (!response.ok) throw new Error(`Firestore ${response.status}`)
  const { fields } = await response.json()
  const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
  return { fields, sender: JSON.parse(atob(payload)).sub }
}

/** Servers that carry a call between phones that cannot reach each other directly, from a free Metered account. */
async function relayServers(env) {
  let url
  try {
    url = new URL(env.POSREDNIK.trim())
  } catch {
    throw new Error('POSREDNIK is not an address')
  }
  if (url.protocol !== 'https:' && url.origin !== env.TEST_URLS?.relay) throw new Error('POSREDNIK is not a safe address')
  const response = await fetch(url)
  if (!response.ok) throw new Error(`Relay ${response.status}`)
  const servers = await response.json()
  return { iceServers: servers.map((server) => ({ ...server, urls: [server.urls].flat() })) }
}

async function relay(env, token) {
  if (!token) throw new Refused(401, 'Sign in')
  let person
  try {
    person = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub
  } catch {
    throw new Refused(403, 'Not allowed')
  }
  if (typeof person !== 'string' || !/^\w{1,128}$/.test(person)) throw new Refused(403, 'Not allowed')
  // Only a person with a Chet number may use the relay. This also has Firestore check the token.
  await readAsSender(connect(env), token, `users/${person}`)
  return Response.json(env.POSREDNIK ? await relayServers(env) : { iceServers: [] })
}

const isFresh = (time) => Math.abs(Date.now() - Date.parse(time)) < FRESH_MS

async function aboutCall(service, token, id) {
  const { fields, sender } = await readAsSender(service, token, `calls/${id}`)
  if (fields.caller.stringValue !== sender || fields.state.stringValue !== 'ringing' || !isFresh(fields.createdAt.timestampValue)) {
    throw new Refused(409, 'Not ringing')
  }
  const to = fields.callee.stringValue
  return { to, ttl: '40s', data: { type: 'call', to, call: id } }
}

async function aboutMessage(service, token, chat) {
  const { fields, sender } = await readAsSender(service, token, `chats/${chat}`)
  if (fields.lastSenderId.stringValue !== sender || !isFresh(fields.updatedAt.timestampValue)) throw new Refused(409, 'No new message')
  const to = fields.members.arrayValue.values.map((v) => v.stringValue).find((member) => member !== sender)
  // Not "from": Google refuses a message with that name in its data.
  const number = fields.names.mapValue.fields[sender].stringValue
  return { to, ttl: '86400s', data: { type: 'message', to, chat, sender, number, text: fields.lastMessage.stringValue } }
}

/** Returns on how many phones the person was told. */
async function deliver(service, { to, ttl, data }) {
  const Authorization = `Bearer ${await accessToken(service)}`
  const found = await fetch(`${service.urls.firestore}/${service.documents}:runQuery`, {
    method: 'POST',
    headers: { Authorization },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'devices' }],
        where: { fieldFilter: { field: { fieldPath: 'uid' }, op: 'EQUAL', value: { stringValue: to } } },
        limit: 10,
      },
    }),
  })
  if (!found.ok) throw new Error(`Devices ${found.status}`)
  const devices = (await found.json()).flatMap((row) => row.document?.name ?? [])
  const sent = await Promise.all(devices.map(async (name) => {
    const response = await fetch(`${service.urls.messaging}/projects/${service.key.project_id}/messages:send`, {
      method: 'POST',
      headers: { Authorization, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token: name.split('/').pop(), data, android: { priority: 'HIGH', ttl } } }),
    })
    if (response.ok) return true
    const { error } = await response.json().catch(() => ({}))
    const gone = error?.details?.some((detail) => detail.errorCode === 'UNREGISTERED')
    // The app was removed from that phone, or its owner signed out.
    if (gone) await fetch(`${service.urls.firestore}/${service.documents}/devices/${encodeURIComponent(name.split('/').pop())}`, { method: 'DELETE', headers: { Authorization } })
    else console.error(`Messaging ${response.status} ${error?.message}`)
    return false
  }))
  return sent.filter(Boolean).length
}

function connect(env) {
  const key = readKey(env.FIREBASE_KLJUC)
  return { key, urls: { ...services, ...env.TEST_URLS }, documents: `projects/${key.project_id}/databases/(default)/documents` }
}

function readKey(text) {
  try {
    return JSON.parse(text)
  } catch {
    // Without the parser's own message, which quotes the key.
    throw new Error('FIREBASE_KLJUC is not the text of a key file')
  }
}

/** Kept while Cloudflare keeps this copy of the server running. */
let access = null

async function accessToken({ key, urls }) {
  const now = Math.floor(Date.now() / 1000)
  if (access && access.key === key.private_key_id && access.until > now + 60) return access.token
  const response = await fetch(urls.token, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: await sign({ iss: key.client_email, scope: SCOPES, aud: services.token, iat: now, exp: now + 3600 }, key.private_key),
    }),
  })
  if (!response.ok) throw new Error(`Google sign-in ${response.status}`)
  const { access_token, expires_in } = await response.json()
  access = { key: key.private_key_id, token: access_token, until: now + expires_in }
  return access_token
}

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

async function sign(claims, pem) {
  const rsa = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0))
  const key = await crypto.subtle.importKey('pkcs8', der, rsa, false, ['sign'])
  const encode = (value) => base64url(new TextEncoder().encode(JSON.stringify(value)))
  const text = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}`
  return `${text}.${base64url(new Uint8Array(await crypto.subtle.sign(rsa, key, new TextEncoder().encode(text))))}`
}
