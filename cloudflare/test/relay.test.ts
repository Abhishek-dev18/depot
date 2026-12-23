/**
 * What the Go suite cannot reach: the relay being evicted between
 * messages, and the two limits that need their settings changed. The
 * routing itself is covered by running signal/'s tests against this
 * relay — see README.md.
 */
import { env, evictDurableObject, SELF } from 'cloudflare:test'
import { expect, it } from 'vitest'
import { registerSigningBytes, toBase64, fromBase64 } from '../src/register'

interface Message {
  type: string
  reason?: string
  depotId?: string
  clientId?: string
  payload?: { nonce?: string }
}

class Socket {
  private queue: Message[] = []
  private wake?: () => void
  private constructor(readonly ws: WebSocket) {
    ws.addEventListener('message', (e) => {
      this.queue.push(JSON.parse(e.data as string) as Message)
      this.wake?.()
    })
  }
  static async open(ip = crypto.randomUUID()): Promise<Socket> {
    const res = await SELF.fetch('https://relay/ws', {
      headers: { Upgrade: 'websocket', 'CF-Connecting-IP': ip },
    })
    const ws = res.webSocket!
    const socket = new Socket(ws)
    ws.accept()
    return socket
  }
  send(e: object): void {
    this.ws.send(JSON.stringify(e))
  }
  async next(ms = 2000): Promise<Message> {
    const deadline = Date.now() + ms
    while (!this.queue.length) {
      if (Date.now() > deadline) throw new Error('nothing arrived')
      await new Promise<void>((resolve) => {
        this.wake = resolve
        setTimeout(resolve, 50)
      })
    }
    return this.queue.shift()!
  }
}

async function newDepot() {
  const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const depotId = toBase64(new Uint8Array((await crypto.subtle.exportKey('raw', keys.publicKey)) as ArrayBuffer))
  const register = async (s: Socket) => {
    s.send({ type: 'register', depotId })
    const { payload } = await s.next()
    const bytes = registerSigningBytes(depotId, fromBase64(payload!.nonce!)!)
    const sig = toBase64(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, keys.privateKey, bytes)))
    s.send({ type: 'register', depotId, payload: { sig } })
    expect(await s.next()).toMatchObject({ type: 'registered', depotId })
  }
  return { depotId, register }
}

const sleep = () => evictDurableObject(env.RELAY.getByName('relay'))

it('keeps a registered phone reachable, and a session routed, through eviction', async () => {
  const { depotId, register } = await newDepot()
  const phone = await Socket.open()
  await register(phone)
  await sleep()

  const browser = await Socket.open()
  browser.send({ type: 'connect', depotId, clientId: 'c1', payload: { a: 1 } })
  expect(await phone.next()).toEqual({ type: 'incoming', clientId: 'c1', payload: { a: 1 } })
  await sleep()

  phone.send({ type: 'CHALLENGE', clientId: 'c1', payload: { b: 2 } })
  expect(await browser.next()).toEqual({ type: 'CHALLENGE', payload: { b: 2 } })
  await sleep()

  browser.send({ type: 'RESPONSE', payload: { c: 3 } })
  expect(await phone.next()).toEqual({ type: 'RESPONSE', clientId: 'c1', payload: { c: 3 } })
  await sleep()

  phone.ws.close()
  expect(await browser.next()).toMatchObject({ type: 'error', reason: 'depot_offline' })
})

it('tells the phone a browser left, when that is what woke the relay', async () => {
  const { depotId, register } = await newDepot()
  const phone = await Socket.open()
  await register(phone)
  const browser = await Socket.open()
  browser.send({ type: 'connect', depotId, clientId: 'c1' })
  await phone.next()
  await sleep()
  browser.ws.close()
  expect(await phone.next()).toEqual({ type: 'peer_left', clientId: 'c1' })
})

it('ends a pairing for the other side when one leaves while it sleeps', async () => {
  const [client, depot] = [await Socket.open(), await Socket.open()]
  client.send({ type: 'hello', sessionId: 's9' })
  await client.next()
  depot.send({ type: 'join', sessionId: 's9' })
  await client.next()
  await depot.next()
  await sleep()
  depot.ws.close()
  expect(await client.next()).toEqual({ type: 'peer_left', sessionId: 's9' })
})

it('tells a waiting browser the phone is back, after sleeping through the wait', async () => {
  const { depotId, register } = await newDepot()
  const browser = await Socket.open()
  browser.send({ type: 'watch', depotId })
  await new Promise((r) => setTimeout(r, 50))
  await sleep()
  await register(await Socket.open())
  expect(await browser.next()).toEqual({ type: 'depot_online', depotId })
})

it('does not unregister a phone when the socket it replaced finally closes', async () => {
  const { depotId, register } = await newDepot()
  const before = await Socket.open()
  await register(before)
  const after = await Socket.open()
  await register(after)
  expect(await before.next()).toMatchObject({ reason: 'already_connected' })
  before.ws.close()
  await new Promise((r) => setTimeout(r, 50))
  await sleep()

  const browser = await Socket.open()
  browser.send({ type: 'connect', depotId, clientId: 'c1' })
  expect(await after.next()).toMatchObject({ type: 'incoming', clientId: 'c1' })
})

it('remembers a revocation through eviction', async () => {
  const { depotId, register } = await newDepot()
  const phone = await Socket.open()
  await register(phone)
  const browser = await Socket.open()
  browser.send({ type: 'connect', depotId, clientId: 'c1' })
  await phone.next()
  phone.send({ type: 'revoke', clientId: 'c1' })
  expect(await browser.next()).toMatchObject({ reason: 'client_revoked' })
  await sleep()

  phone.send({ type: 'CAPS', clientId: 'c1' })
  expect(await phone.next()).toMatchObject({ reason: 'no_route' })
  browser.send({ type: 'connect', depotId, clientId: 'c1' })
  expect(await browser.next()).toMatchObject({ reason: 'client_revoked' })
})

it('pairs across eviction, and expires a room nobody joins', async () => {
  const [client, depot, late] = [await Socket.open(), await Socket.open(), await Socket.open()]
  client.send({ type: 'hello', sessionId: 's1' })
  expect(await client.next()).toMatchObject({ type: 'session_created' })
  await sleep()
  depot.send({ type: 'join', sessionId: 's1' })
  expect(await client.next()).toMatchObject({ type: 'peer_joined' })
  expect(await depot.next()).toMatchObject({ type: 'peer_joined' })

  const lonely = await Socket.open()
  lonely.send({ type: 'hello', sessionId: 's2' })
  await lonely.next()
  expect(await lonely.next()).toMatchObject({ reason: 'session_expired' })
  late.send({ type: 'join', sessionId: 's2' })
  expect(await late.next()).toMatchObject({ reason: 'session_not_found' })

  // The joined room outlived the same deadline.
  depot.send({ type: 'PAIR_RESPONSE', payload: 1 })
  expect(await client.next()).toEqual({ type: 'PAIR_RESPONSE', payload: 1 })
})

it('limits pairings per address, and only that address', async () => {
  const pair = async (ip: string) => {
    const s = await Socket.open(ip)
    s.send({ type: 'hello', sessionId: crypto.randomUUID() })
    return s.next()
  }
  for (let i = 0; i < 3; i++) expect((await pair('192.0.2.1')).type).toBe('session_created')
  await sleep()
  expect(await pair('192.0.2.1')).toMatchObject({ reason: 'rate_limited' })
  expect((await pair('192.0.2.2')).type).toBe('session_created')
})

it('answers plain requests', async () => {
  expect(await (await SELF.fetch('https://relay/healthz')).text()).toBe('ok')
  expect((await SELF.fetch('https://relay/ws')).status).toBe(426)
})
