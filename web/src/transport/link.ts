/**
 * Waiting for a WebRTC link, and noticing when there is not going to be one.
 *
 * A data channel that never opens says nothing: no error, no close. Waiting
 * only for "open" therefore waited for ever when two networks had no path
 * between them, which is an ordinary outcome with a phone on mobile data
 * (§5.1), and the page sat on "Reaching your Depot" with nothing to offer.
 */

/** Longer than ICE takes to exhaust its candidate pairs on a slow link. */
export const LINK_TIMEOUT_MS = 25_000

const NO_DIRECT_LINK = 'no direct link could be made between this network and the phone’s'

export class NoDirectLinkError extends Error {
  constructor() {
    super(NO_DIRECT_LINK)
    this.name = 'NoDirectLinkError'
  }
}

/** For the screen, which is handed the message rather than the error. */
export function isNoDirectLink(message: string): boolean {
  return message === NO_DIRECT_LINK
}

type Connection = Pick<RTCPeerConnection, 'connectionState' | 'addEventListener' | 'removeEventListener'>
type Channel = Pick<RTCDataChannel, 'readyState' | 'addEventListener' | 'removeEventListener'>

/** Resolves once every channel is open; rejects if the connection fails or time runs out. */
export function waitForLink(
  pc: Connection,
  channels: Channel[],
  timeoutMs: number = LINK_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = (outcome: () => void) => {
      clearTimeout(timer)
      pc.removeEventListener('connectionstatechange', check)
      for (const c of channels) {
        c.removeEventListener('open', check)
        c.removeEventListener('error', fail)
      }
      outcome()
    }
    const fail = () => finish(() => reject(new NoDirectLinkError()))
    const check = () => {
      if (channels.every((c) => c.readyState === 'open')) finish(resolve)
      else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') fail()
    }
    const timer = setTimeout(fail, timeoutMs)
    pc.addEventListener('connectionstatechange', check)
    for (const c of channels) {
      c.addEventListener('open', check)
      c.addEventListener('error', fail)
    }
    check()
  })
}
