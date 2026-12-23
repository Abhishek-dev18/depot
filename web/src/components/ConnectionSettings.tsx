import { useCallback, useEffect, useState } from 'react'
import { useAutoReceive } from '../autoReceive'
import { formatBytes } from '../format'
import { isLoopbackSignalUrl } from '../signalUrl'
import { MAX_CACHED_FILE, MAX_CACHE_TOTAL, cacheUsage, clearAllCached } from '../storage/fileCache'
import type { TurnConfig } from '../transport/webrtc'
import { useThemePreference, type ThemePreference } from '../theme'

interface Props {
  signalUrl: string
  onSignalUrlChange: (value: string) => void
  turnConfig: TurnConfig
  onTurnConfigChange: (value: TurnConfig) => void
  onClose: () => void
  /** Only offered from the Client; the simulator is already here. */
  onOpenSimulator?: () => void
}

/**
 * The two addresses this browser needs: the relay both sides meet
 * through, and optionally a TURN server for when no direct route exists.
 *
 * Kept out of the way rather than on the page — the interface spec's
 * frames have no settings panel in them, because a Client that works does
 * not need one. It opens from the nav, and from the fallback screen that
 * has a reason to send you here.
 */
export function ConnectionSettings({
  signalUrl,
  onSignalUrlChange,
  turnConfig,
  onTurnConfigChange,
  onClose,
  onOpenSimulator,
}: Props) {
  const [usage, setUsage] = useState<{ count: number; bytes: number } | null>(null)
  const [theme, setTheme] = useThemePreference()
  const [autoReceive, setAutoReceive] = useAutoReceive()

  const readUsage = useCallback(() => {
    void cacheUsage().then(setUsage)
  }, [])
  useEffect(readUsage, [readUsage])

  return (
    <div className="settings-panel">
      <div className="settings-head">
        <span className="sl">CONNECTION</span>
        <button className="wnav-action" onClick={onClose}>
          Close
        </button>
      </div>

      <label className="signal-url">
        Signal server
        <input value={signalUrl} onChange={(e) => onSignalUrlChange(e.target.value)} spellCheck={false} />
      </label>
      {isLoopbackSignalUrl(signalUrl) && (
        <p className="hint signal-url-warning">
          This address goes into the QR code, and on a phone it points at the phone itself. To pair a real
          device, open this page at your computer&rsquo;s LAN address (for example{' '}
          <code>http://192.168.1.11:5173/</code>) and this field will follow.
        </p>
      )}

      <p className="hint settings-section-label">
        TURN server — only needed when no direct route exists. See the project&rsquo;s docker-compose.yml to
        run your own, so relayed bytes still cross only machines you chose.
      </p>
      <label className="signal-url">
        URL
        <input
          value={turnConfig.url}
          onChange={(e) => onTurnConfigChange({ ...turnConfig, url: e.target.value })}
          placeholder="turn:turn.example.com:3478"
          spellCheck={false}
        />
      </label>
      <label className="signal-url">
        Username
        <input
          value={turnConfig.username}
          onChange={(e) => onTurnConfigChange({ ...turnConfig, username: e.target.value })}
          spellCheck={false}
        />
      </label>
      <label className="signal-url">
        Credential
        <input
          type="password"
          value={turnConfig.credential}
          onChange={(e) => onTurnConfigChange({ ...turnConfig, credential: e.target.value })}
          spellCheck={false}
        />
      </label>

      <p className="hint settings-section-label">
        Received files — kept in this browser so a reload does not fetch them again, up to{' '}
        {formatBytes(MAX_CACHED_FILE)} each and {formatBytes(MAX_CACHE_TOTAL)} in all, oldest dropped first. They
        never leave this device, but they are file contents sitting in a browser profile, so clear them on a
        shared machine.
      </p>
      <div className="cache-row">
        <span className="cache-usage">
          {usage === null
            ? 'Reading…'
            : usage.count === 0
              ? 'Nothing held'
              : `${usage.count} file${usage.count === 1 ? '' : 's'} · ${formatBytes(usage.bytes)}`}
        </span>
        <button
          className="wnav-action"
          disabled={usage === null}
          onClick={() => void clearAllCached().catch(() => {}).then(readUsage)}
          title="Also drops the pieces kept to resume an interrupted download"
        >
          Clear cache
        </button>
      </div>

      <p className="hint settings-section-label">
        Auto-receive — files sent from the phone come over by themselves, up to {formatBytes(MAX_CACHED_FILE)}{' '}
        each. Larger ones, and anything in a shared folder, wait to be asked for. Turn it off on a computer you
        share.
      </p>
      <div className="theme-choice" role="radiogroup" aria-label="Auto-receive">
        {[true, false].map((on) => (
          <button
            key={String(on)}
            role="radio"
            aria-checked={autoReceive === on}
            className={autoReceive === on ? 'theme-option chosen' : 'theme-option'}
            onClick={() => setAutoReceive(on)}
          >
            {on ? 'ON' : 'OFF'}
          </button>
        ))}
      </div>

      <p className="hint settings-section-label">Appearance</p>
      <div className="theme-choice" role="radiogroup" aria-label="Appearance">
        {(['system', 'light', 'dark'] as ThemePreference[]).map((option) => (
          <button
            key={option}
            role="radio"
            aria-checked={theme === option}
            className={theme === option ? 'theme-option chosen' : 'theme-option'}
            onClick={() => setTheme(option)}
          >
            {option === 'system' ? 'SYSTEM' : option.toUpperCase()}
          </button>
        ))}
      </div>

      {onOpenSimulator && (
        <button className="wnav-action settings-simulator" onClick={onOpenSimulator}>
          Open the Depot simulator
        </button>
      )}
    </div>
  )
}
