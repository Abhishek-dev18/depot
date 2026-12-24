import { useEffect, useRef, useState } from 'react'
import { formatBytes } from '../format'
import type { HeldFile } from '../heldFiles'
import { peek, readText } from '../peek'
import { describePreview, retype } from '../preview'

interface Props {
  file: HeldFile
  onClose: () => void
  /** Ask the Depot for it again, for when the held copy is not what is wanted. */
  onRefetch: () => void
}

/**
 * A look at a file that already arrived, without asking for it twice.
 *
 * The preview URL is its own object URL, separate from the row's save
 * URL, because it points at a re-typed view of the same bytes — see
 * preview.ts for why the type is asserted rather than sniffed. It is
 * revoked when this closes; the save URL outlives it.
 */
export function PreviewOverlay({ file, onClose, onRefetch }: Props) {
  const preview = describePreview(file.name, file.mime)
  // A media element that fails to decode renders nothing at all — no
  // icon, no message, just an empty panel. That is indistinguishable
  // from a preview that never opened, and it is what "the preview does
  // not show" looks like from the outside whatever the real cause was.
  const [failed, setFailed] = useState<string | null>(null)
  const [text, setText] = useState<{ text: string; cut: boolean; label?: string } | null>(null)
  /** Looked inside a file with no element of its own, and found nothing to show. */
  const [opaque, setOpaque] = useState(false)
  const [unreadable, setUnreadable] = useState(false)
  const closeRef = useRef<HTMLButtonElement>(null)

  // Created by the same effect that revokes it, and never during a
  // render.
  //
  // It used to be a useMemo, on the reasoning that a render needs the
  // handle immediately and state would cost a frame. The frame is real;
  // the correctness is not negotiable. React may mount a component, tear
  // it down and mount it again — StrictMode does exactly that on every
  // mount in development — and a cleanup that revokes a URL the render
  // phase created leaves the next mount holding a dead handle, because a
  // memo whose dependencies have not changed has nothing to recompute.
  //
  // What that looks like from the outside is the whole reason this is
  // written down: the panel opens, the <img> points at a revoked blob,
  // its onError fires, and the user is told the bytes do not decode —
  // about a file that decodes perfectly well, that was verified against
  // the Depot's own hash on the way in, and that had displayed correctly
  // a moment earlier.
  const needsUrl = preview.kind !== 'none' && preview.kind !== 'text'
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!needsUrl) return
    const created = URL.createObjectURL(retype(file.blob, preview.mime))
    /* eslint-disable react-hooks/set-state-in-effect --
       The rule is aimed at state derived from props, which belongs in
       the render. This is the result of acquiring a resource that has to
       be released again, and the acquisition and the release have to sit
       in one effect or they will not stay paired — which is the bug this
       replaced. One extra render on open is the price. */
    setUrl(created)
    // A new handle is a new attempt: a failure recorded against the one
    // before it would keep the element off the screen for ever.
    setFailed(null)
    /* eslint-enable react-hooks/set-state-in-effect */
    return () => {
      URL.revokeObjectURL(created)
      // Cleared as well as revoked: between a teardown and the mount
      // that follows it, a render still holding the old string would
      // point an element at a handle that no longer resolves.
      setUrl(null)
    }
  }, [file.blob, needsUrl, preview.mime])

  const lookInside = preview.kind === 'none' && !preview.undecodable

  // The browser's own answer about the container, asked before trying.
  // '' means "maybe" — it will not commit until it sees the codecs — so
  // only a flat 'no' is worth pre-empting.
  const playable =
    preview.kind === 'video' || preview.kind === 'audio'
      ? (document.createElement(preview.kind).canPlayType(preview.mime) || 'no')
      : 'n/a'

  useEffect(() => {
    if (preview.kind !== 'text' && !lookInside) return
    let cancelled = false
    void (lookInside ? peek(file.blob, file.name) : readText(file.blob)).then(
      (body) => {
        if (cancelled) return
        if (body) setText(body)
        else setOpaque(true)
      },
      () => {
        if (cancelled) return
        if (lookInside) setOpaque(true)
        else setUnreadable(true)
      },
    )
    return () => {
      cancelled = true
    }
  }, [file.blob, file.name, preview.kind, lookInside])

  // Escape closes, and focus starts on the close button, so the overlay
  // can be dismissed without reaching for the mouse.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    closeRef.current?.focus()
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div
      className="pv"
      role="dialog"
      aria-modal="true"
      aria-label={`Preview of ${file.name}`}
      // A click on the backdrop dismisses; a click on the panel must not
      // bubble up and dismiss it from underneath itself.
      onClick={onClose}
    >
      <div className="pv-panel" onClick={(e) => e.stopPropagation()}>
        <div className="pv-bar">
          <span className="pv-tag">RECEIVED</span>
          <span className="pv-name" title={file.name}>
            {file.name}
          </span>
          <span className="pv-size">{formatBytes(file.size)}</span>
          {!file.persisted && (
            <span className="pv-note" title="Too large to keep — it will need fetching again after a reload">
              NOT KEPT
            </span>
          )}
          <a className="pv-act" href={file.url} download={file.name}>
            SAVE
          </a>
          <button className="pv-act pv-act-quiet" onClick={onRefetch}>
            FETCH AGAIN
          </button>
          <button ref={closeRef} className="pv-close" onClick={onClose} aria-label="Close preview">
            ✕
          </button>
        </div>

        <div className={`pv-body pv-body-${text ? 'text' : preview.kind}`}>
          {failed !== null && (
            <div className="pv-none">
              <b>This browser could not open it.</b>
              <span>{failed}</span>
              <span className="pv-detail">
                {formatBytes(file.size)} · sent as {preview.mime} · verified against the Depot&rsquo;s hash
              </span>
              <span>The file itself is fine — save it and open it in something else.</span>
            </div>
          )}

          {preview.kind === 'image' && url && failed === null && (
            <img
              src={url}
              alt={file.name}
              onError={() => setFailed('The bytes arrived but do not decode as an image in this browser.')}
            />
          )}

          {preview.kind === 'video' && url && failed === null && (
            <video
              src={url}
              controls
              preload="metadata"
              onError={() =>
                setFailed(
                  playable === 'no'
                    ? `This browser has no decoder for ${preview.mime}. Chrome and Edge play more formats than Firefox does.`
                    : `This browser could not decode the video. Its container says ${preview.mime}, but the codec inside it is what matters, and phone recordings are not all the same.`,
                )
              }
            />
          )}

          {preview.kind === 'audio' && url && failed === null && (
            <audio
              src={url}
              controls
              onError={() => setFailed(`This browser has no decoder for ${preview.mime}.`)}
            />
          )}

          {/* The only framed kind, and deliberately not sandboxed — see
              preview.ts. The asserted type is what keeps a document from
              running here; a sandbox attribute adds nothing to that and
              breaks the browser's PDF viewer completely. */}
          {preview.kind === 'pdf' && url && <iframe className="pv-frame" src={url} title={file.name} />}

          {preview.kind === 'text' && unreadable && (
            <div className="pv-none">
              <b>Not readable as text.</b>
              <span>The name says text but the bytes disagree. Save it to look properly.</span>
            </div>
          )}

          {text !== null && (
            <div className="pv-read">
              {(text.label || text.cut) && (
                <p className="pv-label">
                  {[text.label, text.cut && 'only the beginning is shown, download it for the rest']
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              )}
              <pre className="pv-text">{text.text}</pre>
            </div>
          )}

          {(preview.kind === 'text' || lookInside) && !unreadable && !opaque && text === null && (
            <div className="pv-none">Reading…</div>
          )}

          {preview.kind === 'none' && (opaque || preview.undecodable) && failed === null && (
            <div className="pv-none">
              <b>
                {preview.undecodable
                  ? `${preview.undecodable} is not a format browsers can draw.`
                  : 'No preview for this kind of file.'}
              </b>
              <span>It is here and verified — save it to open it in something that knows how.</span>
              <span className="pv-detail">
                {file.name} · {formatBytes(file.size)}
                {file.mime ? ` · the Depot calls it ${file.mime}` : ' · the Depot did not say what it is'}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
