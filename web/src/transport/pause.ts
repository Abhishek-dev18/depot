/**
 * One transfer's pause button: thrown by the page, watched by whichever
 * end of the transfer runs here.
 */
export class PauseSwitch {
  private on = false
  private readonly watchers = new Set<(paused: boolean) => void>()
  private since = 0
  private total = 0

  get paused(): boolean {
    return this.on
  }

  set(paused: boolean): void {
    if (paused === this.on) return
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

  /** Resolves when not paused, or after `maxMs` either way. */
  async whileRunning(maxMs: number): Promise<void> {
    if (!this.on) return
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        stop()
        resolve()
      }
      const timer = setTimeout(done, maxMs)
      const stop = this.onChange(done)
    })
  }
}
