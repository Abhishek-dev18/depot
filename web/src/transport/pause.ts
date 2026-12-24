/** What a transfer ends with when it was called off. Not a failure, and not reported as one. */
export class Cancelled extends Error {
  constructor() {
    super('cancelled')
    this.name = 'Cancelled'
  }
}

/**
 * One transfer's pause and cancel buttons: thrown by the page, watched by whichever
 * end of the transfer runs here.
 */
export class PauseSwitch {
  private on = false
  private off = false
  private readonly enders = new Set<() => void>()
  private readonly watchers = new Set<(paused: boolean) => void>()
  private since = 0
  private total = 0

  get paused(): boolean {
    return this.on
  }

  get cancelled(): boolean {
    return this.off
  }

  /** Final, unlike a pause. */
  cancel(): void {
    if (this.off) return
    this.off = true
    for (const end of [...this.enders]) end()
  }

  onCancel(end: () => void): () => void {
    this.enders.add(end)
    return () => {
      this.enders.delete(end)
    }
  }

  set(paused: boolean): void {
    if (paused === this.on || this.off) return
    this.on = paused
    if (paused) this.since = performance.now()
    else this.total += performance.now() - this.since
    for (const watcher of [...this.watchers]) watcher(paused)
  }

  /** How long it has stood paused altogether, which is not transfer time. */
  pausedMs(): number {
    return this.total + (this.on ? performance.now() - this.since : 0)
  }

  onChange(watcher: (paused: boolean) => void): () => void {
    this.watchers.add(watcher)
    return () => {
      this.watchers.delete(watcher)
    }
  }

  /** Resolves when not paused, when cancelled, or after `maxMs` whatever happens. */
  async whileRunning(maxMs: number): Promise<void> {
    if (!this.on || this.off) return
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        stop()
        stopEnd()
        resolve()
      }
      const timer = setTimeout(done, maxMs)
      const stop = this.onChange(done)
      const stopEnd = this.onCancel(done)
    })
  }
}
