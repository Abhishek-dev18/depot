interface Props {
  onReconnect: () => void
  onPairAgain: () => void
}

/** Disconnected with the button. Still paired, so coming back is one click. */
export function LeftPanel({ onReconnect, onPairAgain }: Props) {
  return (
    <div className="pairwrap">
      <div className="pairhead">
        <div className="pairttl">Disconnected</div>
        <p className="pairsub">This browser is still paired with your phone. Reconnect whenever you like.</p>
      </div>
      <button className="btn-primary" onClick={onReconnect}>
        Reconnect
      </button>
      <button className="wnav-action" onClick={onPairAgain}>
        Pair a different phone
      </button>
    </div>
  )
}
