import { useEffect, useRef, useState } from 'react'
import type { HeldFile } from '../heldFiles'
import { describePreview, retype } from '../preview'
import { looksLikeText } from '../peek'

/** Wide enough for a tile on a sharp screen, and a hundredth of a photograph. */
const THUMB_PX = 360

function FileShape({ name, folder }: { name: string; folder: boolean }) {
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).slice(0, 4).toUpperCase() : ''
  return (
    <span className="thumb-shape">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        {folder ? (
          <path d="M3 6.5h6l2 2.5h10v9.5H3z" />
        ) : (
          <>
            <path d="M6 3h8l4 4v14H6z" />
            <path d="M14 3v4h4" />
          </>
        )}
      </svg>
      {!folder && ext && <span className="thumb-ext">{ext}</span>}
    </span>
  )
}

/**
 * What a file looks like: its picture, a frame of it, or its first lines.
 *
 * Only for files already in this browser. One still on the phone gets its
 * shape, since showing more would mean fetching it to draw a thumbnail.
 */
export function Thumb({ name, held, folder = false }: { name: string; held?: HeldFile; folder?: boolean }) {
  const blob = held?.blob
  const { kind, mime } = describePreview(name, held?.mime)
  const canvas = useRef<HTMLCanvasElement>(null)
  // Remembered against the bytes it was made from, so a file that takes
  // this one's place does not borrow its picture.
  const [drawn, setDrawn] = useState<{ blob: Blob; url?: string; text?: string } | null>(null)
  const ready = blob !== undefined && drawn?.blob === blob ? drawn : null

  useEffect(() => {
    if (!blob) return
    let gone = false
    let url: string | undefined
    void (async () => {
      if (kind === 'image' && mime !== 'image/svg+xml') {
        // Decoded straight to the size it is shown at: a page of phone
        // photographs at full size is gigabytes of bitmap.
        const bitmap = await createImageBitmap(retype(blob, mime), { resizeWidth: THUMB_PX, resizeQuality: 'medium' })
        const el = canvas.current
        if (!gone && el) {
          el.width = bitmap.width
          el.height = bitmap.height
          el.getContext('2d')?.drawImage(bitmap, 0, 0)
          setDrawn({ blob })
        }
        bitmap.close()
      } else if (kind === 'image' || kind === 'video') {
        url = URL.createObjectURL(retype(blob, mime))
        setDrawn({ blob, url })
      } else if (kind === 'text' || kind === 'none') {
        const head = blob.slice(0, 1200)
        if (kind === 'none' && !looksLikeText(new Uint8Array(await head.arrayBuffer()), blob.size > 1200)) return
        const text = await head.text()
        if (!gone) setDrawn({ blob, text })
      }
    })().catch(() => {
      // Its shape stands in, as for anything that cannot be drawn.
    })
    return () => {
      gone = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [blob, kind, mime])

  const isBitmap = blob !== undefined && kind === 'image' && mime !== 'image/svg+xml'
  return (
    <span className="thumb" aria-hidden="true">
      {!ready && <FileShape name={name} folder={folder} />}
      {isBitmap && <canvas ref={canvas} hidden={!ready} />}
      {ready?.url && kind === 'image' && <img src={ready.url} alt="" onError={() => setDrawn(null)} />}
      {ready?.url && kind === 'video' && (
        <video src={`${ready.url}#t=0.1`} preload="metadata" muted playsInline tabIndex={-1} onError={() => setDrawn(null)} />
      )}
      {ready?.text !== undefined && <span className="thumb-text">{ready.text}</span>}
    </span>
  )
}
