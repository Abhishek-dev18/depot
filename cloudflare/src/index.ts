import type { Relay } from './relay'

export { Relay } from './relay'

export interface Env {
  RELAY: DurableObjectNamespace<Relay>
  /** The built web client. Absent when only the relay is deployed. */
  ASSETS?: Fetcher
  /** Overridden by the tests; the defaults are protocol.md's. */
  SESSION_TTL_MS?: string
  PAIRINGS_PER_MINUTE?: string
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (pathname === '/healthz') return new Response('ok')
    if (pathname === '/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('expected a WebSocket', { status: 426 })
      }
      // One object for everyone. The two sides of a session only learn
      // which other side they want in their first message, after the
      // socket is already open, so they have to land in the same place.
      return env.RELAY.getByName('relay').fetch(request)
    }
    return env.ASSETS ? env.ASSETS.fetch(request) : new Response('not found', { status: 404 })
  },
} satisfies ExportedHandler<Env>
