/**
 * How fast bytes are moving now, rather than on average since the click.
 *
 * An average includes the time spent waiting for the first byte, so a
 * large file showed half its real speed at the start and crept upwards
 * for the rest of the transfer. This looks at the last few seconds only.
 */
const WINDOW_MS = 4000
/** Less than this and the figure is noise. */
const MIN_SPAN_MS = 400

export class SpeedWindow {
  private marks: { at: number; bytes: number }[] = []

  /** `bytes` is the running total. */
  add(bytes: number, at: number): void {
    this.marks.push({ at, bytes })
    // One mark from before the window is kept, so it is always spanned.
    while (this.marks.length > 2 && at - this.marks[1].at >= WINDOW_MS) this.marks.shift()
  }

  /** Forgets what came before, as after a pause. */
  restart(): void {
    this.marks = []
  }

  /** Bytes per second, or undefined until there is enough to go on. */
  current(): number | undefined {
    if (this.marks.length < 2) return undefined
    const first = this.marks[0]
    const last = this.marks[this.marks.length - 1]
    const span = last.at - first.at
    return span < MIN_SPAN_MS ? undefined : ((last.bytes - first.bytes) * 1000) / span
  }
}

/** Where the time went in one download, for the log. */
export interface TransferTiming {
  bytes: number
  /** From asking for the first piece to having the last. */
  totalMs: number
  /** How long this browser was checking and storing pieces. */
  browserBusyMs: number
  /** From a phone new enough to say: how long it was held up by a full channel. */
  phoneWaitingMs?: number
}

/** Less than this fits in the buffers, and says nothing about anyone's speed. */
const ENOUGH_BYTES = 32_000_000

/**
 * Names what held a transfer back.
 *
 * A sender kept waiting is one that had the next piece ready and nowhere
 * to put it, so the connection was the limit — unless the receiving end
 * was itself flat out. A sender that hardly waited was the slow one.
 */
export function limitedBy(t: TransferTiming): 'connection' | 'phone' | 'browser' | 'unknown' {
  if (t.totalMs <= 0 || t.bytes < ENOUGH_BYTES) return 'unknown'
  if (t.browserBusyMs / t.totalMs > 0.8) return 'browser'
  if (t.phoneWaitingMs === undefined) return 'unknown'
  return t.phoneWaitingMs / t.totalMs > 0.5 ? 'connection' : 'phone'
}
