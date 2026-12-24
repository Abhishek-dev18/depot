import { formatBytes, formatEta, formatRate } from '../format'

export interface TransferState {
  name: string
  bytesReceived: number
  bytesTotal: number
  startedAt: number
  updatedAt: number
  /**
   * Which part of the job this is. Bytes only move in the middle one, and
   * the other two can take many seconds for a large file.
   */
  phase: 'preparing' | 'moving' | 'saving'
  /** Bytes per second lately; absent until it is known. */
  rate?: number
  paused?: boolean
}

/**
 * `.xfer` — the floating transfer readout from the interface spec.
 *
 * Rate and ETA cover the last few seconds: a per-chunk figure swings too
 * much to read, and an average since the click counts the time before the
 * first byte and so understates the speed throughout.
 */
export function TransferCard({
  transfer,
  direction = 'down',
  canPause = false,
  onPause,
  canCancel = false,
  onCancel,
}: {
  transfer: TransferState
  /** Up is §5.10; the readout is the same, the words are not. */
  direction?: 'down' | 'up'
  /** Whether the phone app is new enough to be paused. */
  canPause?: boolean
  onPause?: (paused: boolean) => void
  canCancel?: boolean
  onCancel?: () => void
}) {
  const { bytesReceived, bytesTotal, phase, paused = false } = transfer
  const rate = transfer.rate ?? 0
  const remaining = Math.max(0, bytesTotal - bytesReceived)
  const percent = bytesTotal > 0 ? Math.min(100, Math.round((bytesReceived / bytesTotal) * 100)) : 0

  return (
    <div className="xfer">
      <div className={direction === 'up' ? 'xh xh-up' : 'xh'}>
        <div className="xt" title={transfer.name}>
          {direction === 'up' ? '↑ ' : ''}
          {transfer.name}
        </div>
        <div className="xp">{percent}%</div>
      </div>
      <div className={phase === 'preparing' ? 'bar bar-prep' : 'bar'}>
        <i style={{ width: `${percent}%` }} />
      </div>
      <div className="xm">
        {phase === 'preparing' && <div role="status">Preparing file… {formatBytes(bytesTotal)}</div>}
        {phase === 'saving' && <div role="status">Checking and saving…</div>}
        {phase === 'moving' && (
          <>
            <div role={paused ? 'status' : undefined}>
              <b>{paused ? 'Paused' : formatRate(rate)}</b>
            </div>
            <div>
              <b>{formatBytes(remaining)}</b> left
            </div>
            {!paused && (
              <div>
                <b>{formatEta(remaining, rate)}</b> eta
              </div>
            )}
            <button
              className="xpause"
              onClick={() => onPause?.(!paused)}
              disabled={!canPause}
              title={canPause ? undefined : 'Update the Depot app on the phone to pause transfers'}
            >
              {paused ? 'RESUME' : 'PAUSE'}
            </button>
            <button
              className="xcancel"
              onClick={onCancel}
              disabled={!canCancel}
              title={canCancel ? undefined : 'Update the Depot app on the phone to cancel transfers'}
            >
              CANCEL
            </button>
          </>
        )}
      </div>
    </div>
  )
}
