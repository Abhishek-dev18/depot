import { DurableObject } from 'cloudflare:workers'
import type { Env } from './index'
import { isDepotId, provesRegistration, toBase64 } from './register'

/**
 * Depot's relay (protocol.md §7) as a Durable Object. Behaves as
 * signal/ does, and is held to it: the Go server's own tests run against
 * this one in CI.
 *
 * The difference that shapes this file is hibernation. A phone keeps its
 * socket open all day and says almost nothing, so the object is evicted
 * between messages while the sockets stay up. Whatever has to survive
 * that lives in each socket's attachment, and the maps below are only an
 * index, rebuilt from the attachments every time the object wakes.
 */

interface Envelope {
  type: string
  sessionId?: string
  depotId?: string
  clientId?: string
  reason?: string
  payload?: unknown
}

type Role = 'none' | 'pairing' | 'depot' | 'client'

/** What one socket is, as kept in its attachment. */
interface Peer {
  ip: string
  role: Role
  /** pairing: which room, which side of it, and whether both are in. */
  sessionId?: string
  side?: 'client' | 'depot'
  joined?: boolean
  expiresAt?: number
  /** depot, client */
  depotId?: string
  clientId?: string
  /** When this route was made; the newest wins if a clientId has two. */
  routedAt?: number
  /** The nonce to be signed, and for which id. Single use. */
  nonce?: string
  nonceFor?: string
  /** A depotId this socket asked to be told about. */
  watching?: string
}

interface Room {
  client?: WebSocket
  depot?: WebSocket
}

const MAX_MESSAGE = 64 * 1024
/** Ids are 22-44 characters; this only keeps an attachment within its limit. */
const MAX_ID = 256
const MINUTE = 60_000

export class Relay extends DurableObject<Env> {
  private peers = new Map<WebSocket, Peer>()
  private rooms = new Map<string, Room>()
  private depots = new Map<string, WebSocket>()
  private routes = new Map<string, Map<string, WebSocket>>()
  private watchers = new Map<string, Set<WebSocket>>()
  /** Messages of one socket are handled strictly in order. */
  private tails = new WeakMap<WebSocket, Promise<void>>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    const sql = ctx.storage.sql
    sql.exec('CREATE TABLE IF NOT EXISTS pairings (ip TEXT NOT NULL, at INTEGER NOT NULL)')
    sql.exec(
      'CREATE TABLE IF NOT EXISTS revoked (depot TEXT, client TEXT, PRIMARY KEY (depot, client)) WITHOUT ROWID',
    )

    for (const ws of ctx.getWebSockets()) {
      const peer = ws.deserializeAttachment() as Peer | null
      if (peer) this.index(ws, peer)
    }
    // Revocations last as long as the Depot's registration, as in signal/.
    // A restart drops every socket without a close event, so what those
    // Depots left behind is cleared here.
    for (const { depot } of sql.exec<{ depot: string }>('SELECT DISTINCT depot FROM revoked').toArray()) {
      if (!this.depots.has(depot)) this.forgetRevocations(depot)
    }
    this.settle()
  }

  async fetch(request: Request): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
    this.save(server, { ip: request.headers.get('CF-Connecting-IP') ?? 'unknown', role: 'none' })
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    // Checking a registration is asynchronous, and nothing sent after it
    // may overtake it.
    const next = (this.tails.get(ws) ?? Promise.resolve()).then(() => this.receive(ws, raw))
    this.tails.set(ws, next.catch(() => {}))
    await next
  }

  webSocketClose(ws: WebSocket): void {
    this.recall(ws)
    this.remove(ws)
  }

  webSocketError(ws: WebSocket): void {
    this.recall(ws)
    this.remove(ws)
  }

  /**
   * If it was this socket closing that woke the object, it was already
   * gone from getWebSockets when the index was rebuilt, and nobody would
   * be told it had left. Its attachment still says what it was.
   */
  private recall(ws: WebSocket): void {
    if (this.peers.has(ws)) return
    const peer = ws.deserializeAttachment() as Peer | null
    if (!peer || (peer.role === 'depot' && this.depots.has(peer.depotId!))) return
    this.index(ws, peer)
  }

  /**
   * After waking: whoever was talking to a socket that is no longer there
   * is told so, as they would have been had the object been awake.
   */
  private settle(): void {
    for (const depotId of [...this.routes.keys()]) {
      if (this.depots.has(depotId)) continue
      for (const client of this.routes.get(depotId)!.values()) this.fail(client, 'depot_offline')
      this.dropRoutes(depotId)
    }
    for (const [sessionId, room] of [...this.rooms]) {
      const left = room.client && room.depot ? undefined : (room.client ?? room.depot)
      const peer = left && this.peers.get(left)
      if (!left || !peer?.joined) continue
      this.save(left, { ip: peer.ip, role: 'none', watching: peer.watching })
      this.send(left, { type: 'peer_left', sessionId })
    }
  }

  /** Pairing rooms nobody joined in time (§3.1). */
  async alarm(): Promise<void> {
    const now = Date.now()
    for (const [sessionId, room] of [...this.rooms]) {
      const peer = room.client && this.peers.get(room.client)
      if (!peer || peer.joined || (peer.expiresAt ?? 0) > now) continue
      this.rooms.delete(sessionId)
      this.save(room.client!, { ip: peer.ip, role: 'none', watching: peer.watching })
      this.fail(room.client!, 'session_expired')
    }
    await this.scheduleExpiry()
  }

  // --- Dispatch ---

  private async receive(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const peer = this.peers.get(ws)
    if (!peer) return // superseded or already gone
    const e = decode(raw)
    if (!e) return this.fail(ws, 'bad_envelope')

    switch (e.type) {
      case 'hello':
        return this.hello(ws, peer, e)
      case 'join':
        return this.join(ws, peer, e)
      case 'register':
        return this.register(ws, peer, e)
      case 'connect':
        return this.route(ws, peer, e)
      case 'watch':
        return this.watch(ws, peer, e)
      case 'revoke':
        return this.revoke(ws, peer, e)
      default:
        // Opaque, and none of the relay's business beyond where it goes.
        return this.relay(ws, peer, e)
    }
  }

  private async hello(ws: WebSocket, peer: Peer, e: Envelope): Promise<void> {
    if (!e.sessionId) return this.fail(ws, 'bad_envelope')
    if (!this.allowPairing(peer.ip)) return this.fail(ws, 'rate_limited')
    if (this.rooms.has(e.sessionId)) return this.fail(ws, 'already_connected')

    this.save(ws, {
      ...peer,
      role: 'pairing',
      side: 'client',
      sessionId: e.sessionId,
      joined: false,
      expiresAt: Date.now() + Number(this.env.SESSION_TTL_MS ?? 120_000),
    })
    await this.scheduleExpiry()
    this.send(ws, { type: 'session_created', sessionId: e.sessionId })
  }

  private join(ws: WebSocket, peer: Peer, e: Envelope): void {
    if (!e.sessionId) return this.fail(ws, 'bad_envelope')
    const room = this.rooms.get(e.sessionId)
    const client = room?.client
    if (!room || !client) return this.fail(ws, 'session_not_found')
    if (room.depot) return this.fail(ws, 'session_full')

    this.save(client, { ...this.peers.get(client)!, joined: true })
    this.save(ws, { ...peer, role: 'pairing', side: 'depot', sessionId: e.sessionId, joined: true })
    this.send(client, { type: 'peer_joined', sessionId: e.sessionId })
    this.send(ws, { type: 'peer_joined', sessionId: e.sessionId })
  }

  private async register(ws: WebSocket, peer: Peer, e: Envelope): Promise<void> {
    const depotId = e.depotId
    if (!isDepotId(depotId)) return this.fail(ws, 'bad_envelope')

    if (e.payload === undefined) {
      const nonce = toBase64(crypto.getRandomValues(new Uint8Array(32)))
      this.save(ws, { ...peer, nonce, nonceFor: depotId })
      return this.send(ws, { type: 'register_challenge', depotId, payload: { nonce } })
    }

    // Spent before it is checked, so a wrong answer cannot be retried.
    const { nonce, nonceFor, ...rest } = peer
    this.save(ws, rest)
    if (nonceFor !== depotId || !(await provesRegistration(depotId, nonce, e.payload))) {
      return this.fail(ws, 'unauthorized')
    }
    const current = this.peers.get(ws)
    if (!current) return // hung up while that was being checked

    // The same phone back on a new socket, usually after losing the
    // network. The old one is retired first so that its closing does not
    // take the new registration, or its routes, with it.
    const old = this.depots.get(depotId)
    this.save(ws, { ...current, role: 'depot', depotId })
    if (old && old !== ws) {
      this.peers.delete(old)
      old.serializeAttachment(null)
      this.fail(old, 'already_connected')
      close(old)
    }

    this.send(ws, { type: 'registered', depotId })
    const waiting = this.watchers.get(depotId) ?? new Set()
    this.watchers.delete(depotId)
    for (const watcher of waiting) {
      const w = this.peers.get(watcher)
      if (w) this.save(watcher, { ...w, watching: undefined })
      this.send(watcher, { type: 'depot_online', depotId })
    }
  }

  private route(ws: WebSocket, peer: Peer, e: Envelope): void {
    const { depotId, clientId } = e
    if (!depotId || !clientId) return this.fail(ws, 'bad_envelope')
    const depot = this.depots.get(depotId)
    if (!depot) return this.fail(ws, 'depot_offline')
    const revoked = this.ctx.storage.sql
      .exec('SELECT 1 FROM revoked WHERE depot = ? AND client = ?', depotId, clientId)
      .toArray()
    if (revoked.length) return this.fail(ws, 'client_revoked')

    this.save(ws, { ...peer, role: 'client', depotId, clientId, routedAt: Date.now() })
    this.send(depot, { type: 'incoming', clientId, payload: e.payload })
  }

  private watch(ws: WebSocket, peer: Peer, e: Envelope): void {
    if (!e.depotId) return this.fail(ws, 'bad_envelope')
    if (this.depots.has(e.depotId)) {
      return this.send(ws, { type: 'depot_online', depotId: e.depotId })
    }
    this.save(ws, { ...peer, watching: e.depotId })
  }

  /**
   * A routing shortcut only (§6): what makes a revocation hold is the
   * Depot refusing the handshake.
   */
  private revoke(ws: WebSocket, peer: Peer, e: Envelope): void {
    if (peer.role !== 'depot' || !peer.depotId || !e.clientId) return this.fail(ws, 'bad_envelope')
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO revoked VALUES (?, ?)', peer.depotId, e.clientId)
    const route = this.routes.get(peer.depotId)?.get(e.clientId)
    if (!route) return
    this.routes.get(peer.depotId)!.delete(e.clientId)
    // routedAt goes too, so waking up does not bring the route back.
    const client = this.peers.get(route)
    if (client) this.save(route, { ...client, routedAt: undefined })
    this.fail(route, 'client_revoked')
  }

  private relay(ws: WebSocket, peer: Peer, e: Envelope): void {
    const { type, payload } = e
    switch (peer.role) {
      case 'pairing': {
        if (!peer.joined) return this.fail(ws, 'no_route')
        const room = this.rooms.get(peer.sessionId!)
        const other = peer.side === 'client' ? room?.depot : room?.client
        if (other) this.send(other, { type, payload })
        return
      }
      case 'client': {
        const depot = this.depots.get(peer.depotId!)
        if (!depot) return this.fail(ws, 'depot_offline')
        return this.send(depot, { type, clientId: peer.clientId, payload })
      }
      case 'depot': {
        if (!e.clientId) return this.fail(ws, 'bad_envelope')
        const client = this.routes.get(peer.depotId!)?.get(e.clientId)
        if (!client) return this.fail(ws, 'no_route')
        return this.send(client, { type, payload })
      }
      default:
        return this.fail(ws, 'no_route')
    }
  }

  // --- State ---

  /** Records what a socket is, in its attachment and in the index. */
  private save(ws: WebSocket, peer: Peer): void {
    const before = this.peers.get(ws)
    if (before) this.unindex(ws, before)
    ws.serializeAttachment(peer)
    this.index(ws, peer)
  }

  private index(ws: WebSocket, peer: Peer): void {
    this.peers.set(ws, peer)
    if (peer.watching) {
      const set = this.watchers.get(peer.watching) ?? new Set()
      this.watchers.set(peer.watching, set.add(ws))
    }
    if (peer.role === 'pairing') {
      const room = this.rooms.get(peer.sessionId!) ?? {}
      room[peer.side!] = ws
      this.rooms.set(peer.sessionId!, room)
    } else if (peer.role === 'depot') {
      this.depots.set(peer.depotId!, ws)
    } else if (peer.role === 'client' && peer.routedAt !== undefined) {
      const routes = this.routes.get(peer.depotId!) ?? new Map<string, WebSocket>()
      const rival = routes.get(peer.clientId!)
      if (!rival || (this.peers.get(rival)?.routedAt ?? 0) <= peer.routedAt) routes.set(peer.clientId!, ws)
      this.routes.set(peer.depotId!, routes)
    }
  }

  private unindex(ws: WebSocket, peer: Peer): void {
    this.peers.delete(ws)
    if (peer.watching) {
      const set = this.watchers.get(peer.watching)
      set?.delete(ws)
      if (!set?.size) this.watchers.delete(peer.watching)
    }
    if (peer.role === 'pairing') {
      const room = this.rooms.get(peer.sessionId!)
      if (room?.[peer.side!] === ws) delete room[peer.side!]
      if (room && !room.client && !room.depot) this.rooms.delete(peer.sessionId!)
    } else if (peer.role === 'depot') {
      if (this.depots.get(peer.depotId!) === ws) this.depots.delete(peer.depotId!)
    } else if (peer.role === 'client') {
      const routes = this.routes.get(peer.depotId!)
      if (routes?.get(peer.clientId!) === ws) routes.delete(peer.clientId!)
      if (!routes?.size) this.routes.delete(peer.depotId!)
    }
  }

  /** A socket has gone: tell whoever was talking to it. */
  private remove(ws: WebSocket): void {
    const peer = this.peers.get(ws)
    if (!peer) return
    const room = peer.role === 'pairing' ? this.rooms.get(peer.sessionId!) : undefined
    const wasDepot = peer.role === 'depot' && this.depots.get(peer.depotId!) === ws
    this.unindex(ws, peer)

    if (room) {
      // A room is single use, so one side leaving ends it for both.
      this.rooms.delete(peer.sessionId!)
      const other = room.client ?? room.depot
      if (other) this.send(other, { type: 'peer_left', sessionId: peer.sessionId })
    } else if (wasDepot) {
      this.forgetRevocations(peer.depotId!)
      for (const client of this.routes.get(peer.depotId!)?.values() ?? []) this.fail(client, 'depot_offline')
      this.dropRoutes(peer.depotId!)
    } else if (peer.role === 'client') {
      const depot = this.depots.get(peer.depotId!)
      if (depot) this.send(depot, { type: 'peer_left', clientId: peer.clientId })
    }
  }

  /** Routes belong to one registration; the next one starts with none. */
  private dropRoutes(depotId: string): void {
    for (const client of [...(this.routes.get(depotId)?.values() ?? [])]) {
      const peer = this.peers.get(client)
      if (peer) this.save(client, { ...peer, routedAt: undefined })
    }
    this.routes.delete(depotId)
  }

  private forgetRevocations(depotId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM revoked WHERE depot = ?', depotId)
  }

  /** §7: ten pairing sessions per address per minute. */
  private allowPairing(ip: string): boolean {
    const sql = this.ctx.storage.sql
    const now = Date.now()
    sql.exec('DELETE FROM pairings WHERE at <= ?', now - MINUTE)
    const { n } = sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM pairings WHERE ip = ?', ip).one()
    if (n >= Number(this.env.PAIRINGS_PER_MINUTE ?? 10)) return false
    sql.exec('INSERT INTO pairings VALUES (?, ?)', ip, now)
    return true
  }

  private async scheduleExpiry(): Promise<void> {
    let next = Infinity
    for (const { client } of this.rooms.values()) {
      const peer = client && this.peers.get(client)
      if (peer && !peer.joined) next = Math.min(next, peer.expiresAt ?? Infinity)
    }
    if (next !== Infinity) await this.ctx.storage.setAlarm(next)
  }

  private send(ws: WebSocket, e: Envelope): void {
    try {
      ws.send(JSON.stringify(e))
    } catch {
      // Closing; its close event does the tidying.
    }
  }

  private fail(ws: WebSocket, reason: string): void {
    this.send(ws, { type: 'error', reason })
  }
}

function close(ws: WebSocket): void {
  try {
    ws.close(1000, 'superseded')
  } catch {
    // Already closed.
  }
}

function decode(raw: string | ArrayBuffer): Envelope | null {
  if (typeof raw !== 'string' || raw.length > MAX_MESSAGE) return null
  let e: unknown
  try {
    e = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof e !== 'object' || e === null || Array.isArray(e)) return null
  const { type, sessionId, depotId, clientId, payload } = e as Record<string, unknown>
  if (typeof type !== 'string') return null
  for (const id of [sessionId, depotId, clientId]) {
    if (id !== undefined && (typeof id !== 'string' || id.length > MAX_ID)) return null
  }
  return { type, sessionId, depotId, clientId, payload } as Envelope
}
