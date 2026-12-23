/**
 * The Signal URL travels inside the pairing QR (protocol.md §3.1), so it
 * has to be an address the *phone* can reach. A hardcoded localhost put a
 * URL in the QR that resolves to the phone itself, and the Depot then
 * failed to connect to nothing in particular.
 */

/**
 * Derived from the page's own address, so opening this app at a LAN
 * address produces a QR that works.
 *
 * A page served over HTTPS is the deployed one, where the relay sits
 * behind the same address (cloudflare/). A browser would refuse ws://
 * from there in any case.
 */
export function defaultSignalUrl(location: Pick<Location, 'protocol' | 'host' | 'hostname'> = window.location): string {
  try {
    if (location.protocol === 'https:') return `wss://${location.host}/ws`
    return `ws://${location.hostname}:8080/ws`
  } catch {
    return 'ws://localhost:8080/ws'
  }
}

/** Addresses that mean "this machine", and so cannot travel in a QR. */
export function isLoopbackSignalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}
