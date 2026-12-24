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
 * What someone might want to change first, and the addresses this browser
 * needs, which almost nobody does, folded away under Advanced.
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
        <h2>Settings</h2>
        <button className="wnav-action" onClick={onClose}>
          Close
        </button>
      </div>

      <section className="setting">
        <h3>Appearance</h3>
        <div className="theme-choice" role="radiogroup" aria-label="Appearance">
          {(['system', 'light', 'dark'] as ThemePreference[]).map((option) => (
            <button
              key={option}
              role="radio"
              aria-checked={theme === option}
              className={theme === option ? 'theme-option chosen' : 'theme-option'}
              onClick={() => setTheme(option)}
            >
              {option.toUpperCase()}
            </button>
          ))}
        </div>
      </section>

      <section className="setting">
        <h3>Receive files automatically</h3>
        <p>
          Files you send from the phone arrive by themselves, up to {formatBytes(MAX_CACHED_FILE)} each. Larger
          ones, and anything in a shared folder, wait until you ask.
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
      </section>

      <section className="setting">
        <h3>Files kept in this browser</h3>
        <p>
          So they open again without another download: up to {formatBytes(MAX_CACHED_FILE)} each and{' '}
          {formatBytes(MAX_CACHE_TOTAL)} in all, oldest removed first. Clear them if you share this computer.
        </p>
        <div className="cache-row">
          <span className="cache-usage">
            {usage === null
              ? 'Reading…'
              : usage.count === 0
                ? 'Nothing kept'
                : `${usage.count} file${usage.count === 1 ? '' : 's'} · ${formatBytes(usage.bytes)}`}
          </span>
          <button
            className="wnav-action"
            disabled={usage === null}
            onClick={() => void clearAllCached().catch(() => {}).then(readUsage)}
            title="Also removes the pieces kept to resume an interrupted download"
          >
            Clear
          </button>
        </div>
      </section>

      <details className="setting setting-advanced">
        <summary>Advanced</summary>

        <h3>Connection server</h3>
        <p>Where the phone and this browser find each other. It never sees your files. Both must use the same one.</p>
        <label className="signal-url">
          Address
          <input value={signalUrl} onChange={(e) => onSignalUrlChange(e.target.value)} spellCheck={false} />
        </label>
        {isLoopbackSignalUrl(signalUrl) && (
          <p className="signal-url-warning">
            This address goes into the QR code, and on a phone it points at the phone itself. To pair a real
            phone, open this page at your computer&rsquo;s own network address (for example{' '}
            <code>http://192.168.1.11:5173/</code>) and this field will follow.
          </p>
        )}

        <h3>Your own relay (TURN)</h3>
        <p>
          Only for networks that block a direct link. The project&rsquo;s docker-compose.yml runs one. Files stay
          encrypted while they pass through it.
        </p>
        <label className="signal-url">
          Address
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
          Password
          <input
            type="password"
            value={turnConfig.credential}
            onChange={(e) => onTurnConfigChange({ ...turnConfig, credential: e.target.value })}
            spellCheck={false}
          />
        </label>

        {onOpenSimulator && (
          <button className="wnav-action settings-simulator" onClick={onOpenSimulator}>
            Open the phone simulator
          </button>
        )}
      </details>
    </div>
  )
}
