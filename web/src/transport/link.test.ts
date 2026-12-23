import { describe, expect, it } from 'vitest'
import { NoDirectLinkError, waitForLink } from './link'

class FakeConnection extends EventTarget {
  connectionState: RTCPeerConnectionState = 'connecting'
  become(state: RTCPeerConnectionState) {
    this.connectionState = state
    this.dispatchEvent(new Event('connectionstatechange'))
  }
}
class FakeChannel extends EventTarget {
  readyState: RTCDataChannelState = 'connecting'
  open() {
    this.readyState = 'open'
    this.dispatchEvent(new Event('open'))
  }
}
const make = (timeoutMs: number) => {
  const pc = new FakeConnection()
  const channels = [new FakeChannel(), new FakeChannel()]
  return { pc, channels, link: waitForLink(pc as never, channels as never, timeoutMs) }
}

describe('waiting for a direct link', () => {
  it('waits for every channel', async () => {
    const { channels, link } = make(1000)
    channels[0].open()
    channels[1].open()
    await expect(link).resolves.toBeUndefined()
  })

  it('gives up when nothing ever happens, which is what no route looks like', async () => {
    const { link } = make(20)
    await expect(link).rejects.toBeInstanceOf(NoDirectLinkError)
  })

  it('gives up at once when the connection says it failed', async () => {
    const { pc, link } = make(60_000)
    pc.become('failed')
    await expect(link).rejects.toBeInstanceOf(NoDirectLinkError)
  })
})
