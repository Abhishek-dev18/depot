import { useCallback, useEffect, useRef, useState } from 'react'
import type { DepotConnection } from '../pairing/clientReconnect'
import type { DirEntry } from '../transport/transferSession'
import { formatBytes, formatDay, formatRate, nowMs } from '../format'
import {
  forgetFile,
  isBig,
  isRemoved,
  markReceived,
  markRemoved,
  nextToReceive,
  unmarkRemoved,
  useAutoReceive,
  wasReceived,
} from '../autoReceive'
import { heldFor, keyFor, type HeldFile } from '../heldFiles'
import { previewBlockedReason } from '../preview'
import { useFileDrop } from '../hooks/useFileDrop'
import { CACHE_CLEARED_EVENT, clearAllCached, deleteCachedFile, listCachedFiles, putCachedFile } from '../storage/fileCache'
import { Dialog } from './Dialog'
import { PreviewOverlay } from './PreviewOverlay'
import { Thumb } from './Thumb'
import { TransferCard, type TransferState } from './TransferCard'
import { Cancelled, PauseSwitch } from '../transport/pause'
import { limitedBy, SpeedWindow, type TransferTiming } from '../transport/speed'

/**
 * One file this browser was asked to send to the Depot (§5.10).
 *
 * `storedAs` is what the Depot actually called it, which is not always
 * what was offered — it never overwrites, so a name already taken comes
 * back with something appended.
 */
interface Outgoing {
  id: number
  name: string
  size: number
  to: string
  state: 'waiting' | 'sending' | 'sent' | 'failed' | 'cancelled'
  storedAs?: string
  error?: string
}

/** What a click wanted done with a file once it is here. */
type Then = 'preview' | 'download' | 'keep'

/** A fetch that failed, waiting to be tried again. */
interface Retry {
  entry: DirEntry
  then: Then
  tries: number
  at: number
}

/** How long to leave it before each further try. After the last, it is said. */
const RETRY_AFTER_MS = [2_000, 8_000, 20_000]

/** Writes a held file to the machine, as clicking its DOWNLOAD link does. */
function saveToDisk(file: HeldFile): void {
  const link = document.createElement('a')
  link.href = file.url
  link.download = file.name
  link.click()
}

/** List or grid, as last chosen. */
const VIEW_KEY = 'depot:view'
type View = 'list' | 'grid'

function readView(): View {
  try {
    return localStorage.getItem(VIEW_KEY) === 'grid' ? 'grid' : 'list'
  } catch {
    return 'list'
  }
}

interface Props {
  session: DepotConnection
  depotLabel: string
  onSettings: () => void
  onError: (message: string) => void
  log: (line: string) => void
  /** Reported upward so the nav above can show live throughput. */
  onRate: (bytesPerSecond: number | undefined) => void
}

/** Redrawing for every piece of a large file is work the transfer could be using. */
const REDRAW_EVERY_MS = 150

/** Feeds a transfer card: when to redraw it, and what speed to show. */
function progressMeter(
  set: (update: (prev: TransferState | null) => TransferState | null) => void,
  pause: PauseSwitch,
) {
  const speed = new SpeedWindow()
  let phase: TransferState['phase'] = 'preparing'
  let drawnAt = 0
  pause.onChange((paused) => {
    speed.restart()
    set((prev) => prev && { ...prev, paused, rate: undefined })
  })
  return (next: TransferState['phase'], bytes?: number, total?: number) => {
    const now = nowMs()
    if (next === 'moving' && bytes) speed.add(bytes, now)
    if (next === phase && now - drawnAt < REDRAW_EVERY_MS) return
    phase = next
    drawnAt = now
    set((prev) =>
      prev && {
        ...prev,
        phase: next,
        bytesReceived: next === 'saving' ? prev.bytesTotal : (bytes ?? prev.bytesReceived),
        bytesTotal: total || prev.bytesTotal,
        rate: speed.current(),
        updatedAt: now,
      },
    )
  }
}

/** The transport's reasons are written for the log; this makes one fit to follow another. */
function sentence(reason: string): string {
  return `${reason.charAt(0).toUpperCase()}${reason.slice(1).replace(/\.$/, '')}.`
}

const LIMITED_BY = {
  connection: 'the network was the limit',
  phone: 'the phone was the limit',
  browser: 'this browser was the limit',
  unknown: 'not enough to tell what the limit was',
}

function describeTiming(t: TransferTiming): string {
  const share = (ms: number) => `${Math.round((ms / Math.max(1, t.totalMs)) * 100)}%`
  return (
    `${formatBytes(t.bytes)} in ${(t.totalMs / 1000).toFixed(1)}s, ${formatRate((t.bytes * 1000) / Math.max(1, t.totalMs))} — ` +
    `${LIMITED_BY[limitedBy(t)]} (browser busy ${share(t.browserBusyMs)}` +
    `${t.phoneWaitingMs === undefined ? '' : `, phone waiting ${share(t.phoneWaitingMs)}`})`
  )
}

/**
 * FILES · BROWSE & TRANSFER (§5.9).
 *
 * Every row here came from a handle the Depot minted, so the breadcrumb is
 * a trail of things the phone chose to mention rather than a path this
 * browser composed. There is nothing to sanitise because there is nothing
 * to construct.
 */
export function FilesPanel({ session, depotLabel, onSettings, onError, log, onRate }: Props) {
  const [section, setSection] = useState<'receive' | 'send'>('receive')
  const [view, setView] = useState<View>(readView)
  const [roots, setRoots] = useState<DirEntry[]>([])
  const [trail, setTrail] = useState<DirEntry[]>([])
  const [entries, setEntries] = useState<DirEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [transfer, setTransfer] = useState<TransferState | null>(null)
  const [received, setReceived] = useState<HeldFile[]>([])
  const [pending, setPending] = useState<string | null>(null)
  /** A click made while something else was coming over. */
  const [wanted, setWanted] = useState<{ entry: DirEntry; then: Then } | null>(null)
  /** Whether what earlier visits left in this browser has been read back. */
  const [restored, setRestored] = useState(false)
  const [autoReceive] = useAutoReceive()
  const [retries, setRetries] = useState<Retry[]>([])
  /** Every try failed. Their rows say so, and offer another. */
  const [gaveUp, setGaveUp] = useState<string[]>([])
  /** Marks live outside React; this redraws after changing one directly. */
  const [, redraw] = useState(0)
  /** Left alone by auto-receive: `retries` has it, or every try has failed. */
  const failedRef = useRef(new Set<string>())
  const [previewing, setPreviewing] = useState<string | null>(null)
  // The refusal dialog for a file too large to draw in a tab.
  const [uploading, setUploading] = useState<TransferState | null>(null)
  /**
   * What has been handed to this browser to send, and how each one went.
   *
   * Kept for the session rather than cleared as each finishes: the
   * mirror of the phone's SHARED list, where what you picked stays on
   * screen so you can see what you sent and what it was called at the
   * other end. A Depot never overwrites, so the name it chose is often
   * not the one that was offered, and that is worth saying once rather
   * than leaving to be discovered.
   */
  const [outbox, setOutbox] = useState<Outgoing[]>([])
  const [sendTo, setSendTo] = useState<string | null>(null)
  const [refused, setRefused] = useState<{ title: string; body: string; action?: { label: string; onClick: () => void } } | null>(null)

  // The refresh callbacks fire from outside React and must not capture a
  // stale trail, so the current one is kept in a ref alongside the state.
  const trailRef = useRef<DirEntry[]>([])
  useEffect(() => {
    trailRef.current = trail
  }, [trail])

  // Same reason as the trail above: fetchFile runs outside a render and
  // needs to know what is already held without listing `received` as a
  // dependency, which would rebuild it on every arrival.
  const receivedRef = useRef<HeldFile[]>([])
  useEffect(() => {
    receivedRef.current = received
  }, [received])

  /** The pause button of whatever is moving, each way. */
  const downPause = useRef<PauseSwitch | null>(null)
  const upPause = useRef<PauseSwitch | null>(null)

  const rootsRef = useRef<DirEntry[]>([])
  useEffect(() => {
    // Only what was listed and no longer is: an empty listing on the way
    // in says nothing about what was there last time.
    const now = new Set(roots.map(keyFor))
    for (const entry of rootsRef.current) if (entry.kind === 'file' && !now.has(keyFor(entry))) forgetFile(keyFor(entry))
    rootsRef.current = roots
  }, [roots])

  const urlsRef = useRef<string[]>([])
  /** Cleared before last time's files were read back: they are not to appear. */
  const clearedRef = useRef(false)
  useEffect(
    () => () => {
      for (const url of urlsRef.current) URL.revokeObjectURL(url)
    },
    [],
  )

  // What previous visits left behind. Without this a reload throws away
  // files that are sitting in the browser's own storage, and the user
  // pays the phone's data to fetch them a second time.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const cached = await listCachedFiles()
      if (cancelled) return
      setRestored(true)
      if (cached.length === 0 || clearedRef.current) return
      const restored = cached.map((file) => {
        const url = URL.createObjectURL(file.blob)
        urlsRef.current.push(url)
        return {
          key: file.key,
          name: file.name,
          size: file.size,
          modifiedAt: file.modifiedAt,
          mime: file.mime,
          blob: file.blob,
          url,
          persisted: true,
        }
      })
      setReceived((prev) => [...restored.filter((r) => !prev.some((p) => p.key === r.key)), ...prev])
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const open = useCallback(
    async (next: DirEntry[]) => {
      const handle = next.length === 0 ? '' : next[next.length - 1].handle
      setLoading(true)
      try {
        const listed = await session.list(handle)
        setTrail(next)
        setEntries(listed)
        if (next.length === 0) setRoots(listed)
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    },
    [session, onError],
  )

  /*
   * The first listing, once per session.
   *
   * Deliberately not routed through open(): an effect must not set state
   * synchronously, and it should drop its result if the component goes
   * away mid-request.
   *
   * Its dependencies must all be stable, which is why ClientView hands
   * this component memoised callbacks. They were not, and re-running
   * this effect calls setTrail([]) — so it was silently a "go back to
   * the root" button wired to anything that caused a render: a progress
   * tick, a log line, an upload finishing. Invisible until there was a
   * folder to be thrown out of.
   */
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const listed = await session.list('')
        if (cancelled) return
        setRoots(listed)
        setEntries(listed)
        setTrail([])
      } catch (err) {
        if (!cancelled) onError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [session, onError])

  /**
   * Re-reads whatever is on screen, without the spinner.
   *
   * Used for the Depot saying its shared set changed and for coming back
   * to the tab — both cases where the listing is quietly stale, and
   * showing "Listing…" over content that is about to be almost identical
   * would be a worse lie than the staleness.
   */
  const refresh = useCallback(async (): Promise<DirEntry[] | null> => {
    const handle = trailRef.current.length === 0 ? '' : trailRef.current[trailRef.current.length - 1].handle
    try {
      const listed = await session.list(handle)
      setEntries(listed)
      // The root is read even from inside a folder: it is where files the
      // phone sends turn up, and they arrive wherever this page is.
      setRoots(trailRef.current.length === 0 ? listed : await session.list(''))
      return listed
    } catch {
      // A failed refresh leaves what is already shown; the connection
      // watcher is what notices if the session itself is gone.
      return null
    }
  }, [session])

  // The Depot pushes §5.9's SHARED_CHANGED when a grant or the offered
  // file changes. Without this the browser shows what was true at the
  // moment it connected, which is what made a newly shared file appear
  // only after a reload.
  useEffect(() => session.onChanged(() => void refresh()), [session, refresh])

  // A tab that was in the background may have missed one. §5.9 is
  // explicit that the notice is advisory, so this is the safety net.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [refresh])

  const fetchFile = useCallback(
    async (entry: DirEntry): Promise<HeldFile | Error> => {
      setPending(entry.handle)
      const startedAt = nowMs()
      setTransfer({ name: entry.name, bytesReceived: 0, bytesTotal: entry.size ?? 0, startedAt, updatedAt: startedAt, phase: 'preparing' })
      const pause = new PauseSwitch()
      downPause.current = pause
      const meter = progressMeter(setTransfer, pause)
      try {
        const file = await session.fetch(entry.handle, (e) => {
          if (e.type === 'preparing') meter('preparing', e.bytesReceived, e.bytesTotal)
          if (e.type === 'manifest') meter('moving', 0)
          if (e.type === 'resumed') meter('moving', e.bytesReceived, e.bytesTotal)
          if (e.type === 'chunk-received') meter('moving', e.bytesReceived, e.bytesTotal)
          if (e.type === 'saving') meter('saving')
          if (e.type === 'timing' && e.timing) log(describeTiming(e.timing))
          if (e.type === 'resumed') log(`resuming — ${e.index} of ${e.total} chunk(s) already held`)
          if (e.type === 'chunk-invalid') log(`chunk ${e.index} failed verification, dropped`)
        }, pause)
        const url = URL.createObjectURL(file.blob)
        urlsRef.current.push(url)
        // Keyed from the listing row, never from the manifest.
        //
        // The key's whole job is to be computable before anything has
        // been fetched, so that a listing can be matched against what is
        // already held. Mixing in the manifest's name meant a Depot
        // whose two names differ by so much as a space stored a key that
        // could never be looked up again — every click a fresh transfer,
        // and a RECEIVED list that grew a duplicate each time.
        const key = keyFor(entry)
        const persisted = await putCachedFile({
          key,
          name: file.name,
          size: file.size,
          modifiedAt: entry.modifiedAt,
          mime: entry.mime,
          blob: file.blob,
          receivedAt: nowMs(),
        })
        const held: HeldFile = {
          key,
          name: file.name,
          size: file.size,
          modifiedAt: entry.modifiedAt,
          mime: entry.mime,
          blob: file.blob,
          url,
          persisted,
        }
        // A re-fetch replaces the copy it supersedes rather than sitting
        // beside it: two rows with one name and different bytes is a
        // question nobody can answer from the outside.
        // Handing back the superseded copy's save URL happens here and
        // not inside the updater below. React may call an updater more
        // than once and does so in development on purpose, to catch one
        // that is doing something other than working out the next state
        // — which is how the preview came to be pointed at a handle that
        // had already been given back.
        const previous = receivedRef.current.find((f) => f.key === key)
        if (previous) {
          URL.revokeObjectURL(previous.url)
          urlsRef.current = urlsRef.current.filter((u) => u !== previous.url)
        }
        // Before the state below, which is what the next click reads.
        receivedRef.current = [held, ...receivedRef.current.filter((f) => f.key !== key)]
        setReceived((prev) => [held, ...prev.filter((f) => f.key !== key)])
        markReceived(key)
        unmarkRemoved(key)
        failedRef.current.delete(key)
        log(
          persisted
            ? `${file.name} verified against the manifest and whole-file hash, and kept`
            : `${file.name} verified — too large to keep, so a reload will need it again`,
        )
        return held
      } catch (err) {
        failedRef.current.add(keyFor(entry))
        return err instanceof Error ? err : new Error(String(err))
      } finally {
        setTransfer(null)
        setPending(null)
      }
    },
    [session, log],
  )

  /** True while a queue is running, including between two of its files. */
  const sending = outbox.some((o) => o.state === 'waiting' || o.state === 'sending')

  /** Why this file cannot be drawn, or null. Size is known from the listing. */
  const blockedReason = (file: { size?: number }): string | null =>
    previewBlockedReason(file.size ?? 0)

  /**
   * Does what a click asked for, bringing the file over first if it is not
   * already here. A file in hand is never asked for twice: re-fetching would
   * spend the phone's battery and both ends' data on bytes this browser has.
   */
  const bring = async (entry: DirEntry, then: Then, tries = 0) => {
    setRetries((prev) => prev.filter((r) => r.entry.handle !== entry.handle))
    setGaveUp((prev) => prev.filter((key) => key !== keyFor(entry)))
    const file = heldFor(receivedRef.current, entry) ?? (await fetchFile(entry))
    if (file instanceof Cancelled) {
      log(`${entry.name}: cancelled`)
      return
    }
    if (file instanceof Error) {
      // The pieces that did arrive are kept, so a further try carries on
      // from there. One the phone no longer has is not worth another.
      const wait = file.message === 'no such file' ? undefined : RETRY_AFTER_MS[tries]
      if (wait === undefined) {
        setGaveUp((prev) => [...prev, keyFor(entry)])
        onError(
          file.message === 'no such file'
            ? `${entry.name} is no longer shared on the phone.`
            : `${entry.name} could not be fetched. ${sentence(file.message)}`,
        )
        return
      }
      log(`${entry.name}: ${file.message} — trying again in ${wait / 1000}s`)
      setRetries((prev) => [...prev, { entry, then, tries: tries + 1, at: nowMs() + wait }])
      return
    }
    if (then === 'preview') setPreviewing(file.key)
    if (then === 'download') saveToDisk(file)
  }

  /**
   * A click on a file in the listing. One transfer runs at a time, so a
   * click during another is remembered and goes next, ahead of anything
   * arriving by itself.
   */
  const ask = (entry: DirEntry, then: Then) => {
    if (pending !== null && !heldFor(received, entry)) setWanted({ entry, then })
    else void bring(entry, then)
  }

  /** Clicking the name: show it, or say why it can only be downloaded. */
  const openFile = (entry: DirEntry) => {
    const reason = blockedReason(entry)
    if (reason === null) {
      ask(entry, 'preview')
      return
    }
    setRefused({
      title: 'Too big to preview',
      body: reason,
      action: { label: 'Download', onClick: () => ask(entry, 'download') },
    })
  }

  /*
   * What to bring over next: whatever was clicked, then whatever the phone
   * has sent (see autoReceive.ts). Held back until the files kept from last
   * time are known, or a reload would fetch them all again, and while this
   * browser is sending.
   */
  useEffect(() => {
    if (!restored || pending !== null || sending) return
    const next = wanted
      ? undefined
      : autoReceive
        ? nextToReceive(
            roots,
            (key) => received.some((f) => f.key === key),
            (key) => wasReceived(key) || failedRef.current.has(key),
          )
        : undefined
    const retry = retries.reduce<Retry | undefined>((a, b) => (a && a.at <= b.at ? a : b), undefined)
    if (!wanted && !next && !retry) return
    const now = nowMs()
    const retryFirst = !wanted && retry !== undefined && (!next || retry.at <= now)
    // Out of the effect itself, which must not set state as it runs.
    const timer = setTimeout(
      () => {
        if (wanted) {
          setWanted(null)
          void bring(wanted.entry, wanted.then)
        } else if (retryFirst) {
          void bring(retry.entry, retry.then, retry.tries)
        } else if (next) {
          void bring(next, 'keep')
        }
      },
      retryFirst ? Math.max(0, retry.at - now) : 0,
    )
    return () => clearTimeout(timer)
  })

  /** PREVIEW in the lower list, which never goes back to the Depot. */
  const previewHeld = (file: HeldFile) => {
    const reason = blockedReason(file)
    if (reason !== null) {
      setRefused({
        title: 'Too big to preview',
        body: reason,
        action: { label: 'Download', onClick: () => saveToDisk(file) },
      })
      return
    }
    setPreviewing(file.key)
  }

  /**
   * Ask for it again anyway.
   *
   * The only escape from a Depot that reports neither a size nor a
   * modification time: with nothing to compare, a changed file keeps the
   * same key and the held copy would otherwise stand forever.
   */

  /**
   * Forgets a file that came across: off this page, and out of the
   * browser's storage so a reload does not bring it back. The phone still
   * has it — this is only the copy held here.
   */
  function removeReceived(key: string): void {
    const file = receivedRef.current.find((f) => f.key === key)
    if (file) URL.revokeObjectURL(file.url)
    setPreviewing((p) => (p === key ? null : p))
    setReceived((prev) => prev.filter((f) => f.key !== key))
    // Removed is not "not here yet": the phone may still be offering it.
    markReceived(key)
    if (rootsRef.current.some((e) => keyFor(e) === key)) markRemoved(key)
    void deleteCachedFile(key)
  }

  /** Every copy held here, and every chunk kept to resume a download. */
  function clearReceived(): void {
    // Announces itself; the listener below empties the list.
    clearAllCached().catch(() =>
      onError('This browser would not delete the files it holds. Reload the page and clear them again.'),
    )
  }

  // Cleared from here or from settings, the list follows.
  useEffect(() => {
    const onCleared = () => {
      clearedRef.current = true
      for (const file of receivedRef.current) {
        URL.revokeObjectURL(file.url)
        markReceived(file.key)
      }
      // Off the list as well, whatever the phone goes on offering. What
      // has never come over stays: there is nothing of it here to clear.
      for (const entry of rootsRef.current) {
        if (entry.kind === 'file' && wasReceived(keyFor(entry))) markRemoved(keyFor(entry))
      }
      receivedRef.current = []
      setPreviewing(null)
      setReceived([])
    }
    window.addEventListener(CACHE_CLEARED_EVENT, onCleared)
    return () => window.removeEventListener(CACHE_CLEARED_EVENT, onCleared)
  }, [])
  const refetch = async (key: string) => {
    if (pending) return
    setPreviewing(null)
    // Re-read the listing first, so the copy that comes back is recorded
    // under the Depot's current figures rather than remembered ones.
    const listed = await refresh()
    const entry = listed?.find((e) => e.kind === 'file' && keyFor(e) === key)
    if (!entry) {
      onError('That file is no longer shared on the phone.')
      return
    }
    // Dropped first, so the fetch is not short-circuited by the very copy
    // it is meant to replace.
    setReceived((prev) => prev.filter((f) => f.key !== key))
    const again = await fetchFile(entry)
    if (again instanceof Error && !(again instanceof Cancelled)) onError(`${entry.name} could not be fetched. ${sentence(again.message)}`)
  }

  /**
   * Everywhere this Depot has said it will accept a file.
   *
   * Read from the root listing rather than from wherever the user has
   * browsed to, because sending should not require finding the right
   * folder first — the phone's half of this is one button, and so is
   * this. `writable` is a statement of intent and not an authorisation:
   * the Depot checks the grant again when the PUT lands, so the worst
   * this can do is ask somewhere it will be refused.
   */
  const destinations = roots.filter((entry) => entry.kind === 'dir' && entry.writable === true)
  const sendTarget =
    destinations.find((d) => d.handle === sendTo) ?? (destinations.length > 0 ? destinations[0] : undefined)

  /** Files given to this page to send, in order, that have not gone yet. */
  const [queue, setQueue] = useState<{ id: number; file: File; to: DirEntry }[]>([])

  /**
   * Hands files over to be sent, one after another.
   *
   * In sequence rather than together: two uploads racing share one data
   * channel and one pair of hands at the other end, so they would take the
   * same total time while each looked stuck. More can be added at any time,
   * and a file on its way here is let finish first.
   */
  const sendFiles = (picked: File[]) => {
    if (picked.length === 0) return
    setSection('send')
    if (!sendTarget) {
      onError('Your phone is not accepting files right now.')
      return
    }
    const to = sendTarget
    const added = picked.map((file) => ({ id: nextId.current++, file, to }))
    setQueue((prev) => [...prev, ...added])
    setOutbox((prev) => [
      ...added.map(({ id, file }): Outgoing => ({ id, name: file.name, size: file.size, to: to.name, state: 'waiting' })),
      ...prev,
    ])
  }

  const dropping = useFileDrop((files, folders) => {
    if (folders > 0) onError('Folders cannot be sent yet. Drop the files inside it, or a ZIP of it.')
    sendFiles(files)
  })

  /** What the Depot called the file it most recently accepted. */
  const lastStoredRef = useRef<string | null>(null)
  const sendingRef = useRef(false)
  const nextId = useRef(1)

  const uploadOne = async (file: File, to: DirEntry): Promise<void> => {
    const startedAt = nowMs()
    setUploading({ name: file.name, bytesReceived: 0, bytesTotal: file.size, startedAt, updatedAt: startedAt, phase: 'preparing' })
    const pause = new PauseSwitch()
    upPause.current = pause
    const meter = progressMeter(setUploading, pause)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const stored = await session.send(
        to.handle,
        { name: file.name, bytes, mime: file.type || undefined },
        (e) => {
          if (e.type === 'preparing') meter('preparing', e.bytesSent)
          if (e.type === 'accepted') meter('moving', 0)
          if (e.type === 'chunk-sent') meter('moving', e.bytesSent)
          if (e.type === 'saving') meter('saving')
        },
        pause,
      )
      lastStoredRef.current = stored
      // A Depot never overwrites, so what it stored may not be what was
      // asked for. Saying so beats letting someone find out later.
      log(
        stored === file.name
          ? `${stored} sent to ${to.name}`
          : `sent to ${to.name} as ${stored} — that name was taken`,
      )
      await refresh()
    } catch (err) {
      if (!(err instanceof Cancelled)) {
        onError(`${file.name} could not be sent. ${sentence(err instanceof Error ? err.message : String(err))}`)
      }
      // Rethrown as well as reported: the queue needs to mark this one
      // failed and carry on with the rest.
      throw err
    } finally {
      setUploading(null)
    }
  }

  useEffect(() => {
    if (queue.length === 0 || sendingRef.current || pending !== null) return
    sendingRef.current = true
    const { id, file, to } = queue[0]
    const mark = (patch: Partial<Outgoing>) =>
      setOutbox((prev) => prev.map((o) => (o.id === id ? { ...o, ...patch } : o)))
    // Out of the effect itself, which must not set state as it runs.
    void Promise.resolve().then(async () => {
      mark({ state: 'sending' })
      try {
        await uploadOne(file, to)
        // uploadOne records the name it was stored under; read it back
        // from there rather than duplicating the rule about renaming.
        mark({ state: 'sent', storedAs: lastStoredRef.current ?? file.name })
      } catch (err) {
        // One file failing is not the queue failing: the rest still go.
        if (err instanceof Cancelled) mark({ state: 'cancelled' })
        else mark({ state: 'failed', error: err instanceof Error ? err.message : String(err) })
      } finally {
        sendingRef.current = false
        setQueue((prev) => prev.slice(1))
      }
    })
  })

  // A small file just loads, and its row says so. Only a large one takes
  // long enough for its progress, and a way to pause it, to be worth the room.
  const showsProgress = transfer !== null && isBig({ size: transfer.bytesTotal || undefined })
  const rate = showsProgress && transfer.phase === 'moving' ? transfer.rate : undefined

  useEffect(() => {
    onRate(rate)
  }, [rate, onRate])

  const chooseView = (next: View) => {
    setView(next)
    try {
      localStorage.setItem(VIEW_KEY, next)
    } catch {
      // Applies for this page even if it cannot be remembered.
    }
  }

  /** From inside a folder that takes files, that folder is what is meant. */
  const goSend = () => {
    const here = destinations.find((d) => d.handle === trail[0]?.handle)
    if (here) setSendTo(here.handle)
    setSection('send')
  }

  const goReceive = (to: DirEntry[]) => {
    setSection('receive')
    void open(to)
  }

  /** The phone's own inbox, where what is sent from here lands. */
  const inbox = destinations.find((d) => /\binbox\b/i.test(d.name))
  const inInbox = inbox !== undefined && trail[0]?.handle === inbox.handle

  /*
   * One list. At the top level that is what the phone is sending, then
   * whatever else this browser still holds: from inside a folder, or no
   * longer offered. The two used to be separate, which showed every file
   * twice. The inbox is left to its own icon.
   */
  const atRoot = trail.length === 0
  const listed = atRoot ? entries.filter((e) => e.handle !== inbox?.handle && !isRemoved(keyFor(e))) : entries
  const removedHere = atRoot ? entries.filter((e) => e.kind === 'file' && isRemoved(keyFor(e))) : []
  const rows: { entry: DirEntry; held?: HeldFile; busy: boolean }[] = listed.map((entry) => ({
    entry,
    held: heldFor(received, entry),
    busy: pending === entry.handle,
  }))
  if (atRoot && !loading) {
    for (const held of received) {
      if (entries.some((e) => e.kind === 'file' && keyFor(e) === held.key)) continue
      const { key, name, size, modifiedAt, mime } = held
      rows.push({ entry: { handle: `held:${key}`, kind: 'file', name, size, modifiedAt, mime }, held, busy: false })
    }
  }

  const showRemoved = () => {
    for (const entry of removedHere) unmarkRemoved(keyFor(entry))
    redraw((n) => n + 1)
  }

  const previewFile = previewing === null ? undefined : received.find((f) => f.key === previewing)

  return (
    <div className="wbody">
        {dropping && (
          <div className="dropzone" role="status">
            <div>
              <b>Drop to send</b>
              <span>{sendTarget ? `Into ${sendTarget.name} on your phone` : 'Your phone is not accepting files right now'}</span>
            </div>
          </div>
        )}
        <nav className="side" aria-label="Depot">
          <button
            className={section === 'receive' && !inInbox ? 'si on' : 'si'}
            onClick={() => goReceive([])}
            title="Receive"
            aria-label="Receive"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14" />
            </svg>
          </button>
          <button
            className={section === 'send' ? 'si on' : 'si'}
            onClick={goSend}
            title="Send"
            aria-label="Send"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M5 20h14" />
            </svg>
          </button>
          {inbox && (
            <button
              className={section === 'receive' && inInbox ? 'si on' : 'si'}
              onClick={() => goReceive([inbox])}
              title={inbox.name}
              aria-label={inbox.name}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4 13 6.5 5h11L20 13v6H4z" />
                <path d="M4 13h5l1.5 2.5h3L15 13h5" />
              </svg>
            </button>
          )}
          <button className="si" onClick={onSettings} title="Settings" aria-label="Settings">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
              <circle cx="15" cy="7" r="2" />
              <circle cx="9" cy="17" r="2" />
            </svg>
          </button>
        </nav>

        <div className="main">
          <div className="topbar">
            {/* In words as well as in the panel: an icon alone does not
                tell a newcomer that sending is possible. */}
            <div className="tabs">
              <button className={section === 'receive' ? 'tab on' : 'tab'} onClick={() => setSection('receive')}>
                Receive
              </button>
              <button className={section === 'send' ? 'tab on' : 'tab'} onClick={goSend}>
                Send
              </button>
            </div>
            {section === 'receive' && (
              <div className="viewpick" role="group" aria-label="View">
                {(['list', 'grid'] as const).map((v) => (
                  <button
                    key={v}
                    className={view === v ? 'vp on' : 'vp'}
                    aria-pressed={view === v}
                    onClick={() => chooseView(v)}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path
                        d={
                          v === 'list'
                            ? 'M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1'
                            : 'M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z'
                        }
                      />
                    </svg>
                    {v === 'list' ? 'List' : 'Grid'}
                  </button>
                ))}
              </div>
            )}
          </div>

          {section === 'receive' ? (
            <>
              <div className="crumbrow">
              <div className="crumb">
                <button className="crumb-link" onClick={() => void open([])}>
                  {depotLabel.toUpperCase()}
                </button>
                {trail.map((entry, i) => (
                  <span key={entry.handle}>
                    {' / '}
                    {i === trail.length - 1 ? (
                      <b>{entry.name}</b>
                    ) : (
                      <button className="crumb-link" onClick={() => void open(trail.slice(0, i + 1))}>
                        {entry.name}
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {received.length > 0 && (
                <button
                  className="received-clear"
                  title="Forget every file held in this browser. The phone keeps its copies."
                  onClick={clearReceived}
                >
                  CLEAR ALL
                </button>
              )}
              </div>

              <div className={view === 'grid' ? 'ftable fgrid' : 'ftable'}>
                {view === 'list' && (
                  <div className="fh">
                    <div>NAME</div>
                    <div>SIZE</div>
                    <div>MODIFIED</div>
                  </div>
                )}
                {loading && <div className="fr fr-note">Listing…</div>}
                {!loading && rows.length === 0 && removedHere.length === 0 && (
                  <div className="fr fr-note">
                    {atRoot ? 'Nothing here yet. Share a file on your phone and it shows up here.' : 'Empty.'}
                  </div>
                )}
                {!loading &&
                  rows.map(({ entry, held, busy }) => {
                    const big = isBig(entry)
                    const queued = wanted?.entry.handle === entry.handle
                    const retrying = retries.some((r) => r.entry.handle === entry.handle)
                    const folder = entry.kind === 'dir'
                    const show = () => (held ? previewHeld(held) : openFile(entry))
                    return (
                      <div key={entry.handle} className={busy ? 'fr fr-busy' : 'fr'}>
                        <button
                          className="fr-open"
                          onClick={() => (folder ? void open([...trail, entry]) : show())}
                          title={
                            folder
                              ? undefined
                              : held
                                ? 'Already in this browser — opens without asking the Depot again'
                                : 'Fetch it and open it'
                          }
                        >
                          <span className="n">
                            <Thumb name={entry.name} held={held} folder={folder} />
                            <span className="fn" title={entry.name}>
                              {entry.name}
                            </span>
                          </span>
                          <span className="sz">
                            {folder ? (view === 'grid' ? 'Folder' : '—') : formatBytes(entry.size ?? 0)}
                          </span>
                          <span className="dt">{formatDay(entry.modifiedAt)}</span>
                        </button>
                        <div className="fr-act">
                          {folder ? null : held ? (
                            <>
                              {blockedReason(entry) === null && (
                                <button className="received-act act-preview" onClick={show}>
                                  PREVIEW
                                </button>
                              )}
                              {/* The only thing here that writes to the machine. */}
                              <a
                                className="received-act download held"
                                href={held.url}
                                download={held.name}
                                title="Already in this browser — saves it to this computer"
                              >
                                DOWNLOAD
                              </a>
                              <button
                                className="received-remove"
                                title={`Forget ${held.name} in this browser`}
                                aria-label={`Remove ${held.name}`}
                                onClick={() => removeReceived(held.key)}
                              >
                                ✕
                              </button>
                            </>
                          ) : busy && !big ? (
                            <span className="fr-loading" role="status">
                              Loading…
                            </span>
                          ) : (
                            <button
                              className="fr-fetch"
                              onClick={() => ask(entry, big ? 'download' : 'keep')}
                              disabled={busy || queued}
                              title={
                                big ? 'Bring it over and save it to this computer' : 'Bring it over without opening it'
                              }
                            >
                              {busy
                                ? 'RECEIVING'
                                : queued
                                  ? 'NEXT'
                                  : retrying
                                    ? 'TRYING AGAIN'
                                    : gaveUp.includes(keyFor(entry))
                                      ? 'TRY AGAIN'
                                      : big
                                        ? 'DOWNLOAD'
                                        : 'FETCH'}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
              </div>

              {!loading && removedHere.length > 0 && (
                <p className="removed-note">
                  {removedHere.length === 1 ? '1 file you cleared is' : `${removedHere.length} files you cleared are`}{' '}
                  still shared on the phone.{' '}
                  <button className="removed-show" onClick={showRemoved}>
                    Show {removedHere.length === 1 ? 'it' : 'them'}
                  </button>
                </p>
              )}
            </>
          ) : (
            <div className="sendbox">
              <div className="sl">SEND TO YOUR PHONE</div>
              {destinations.length === 0 ? (
                <p className="sendnote">
                  Your phone is not accepting files. On the phone: <b>Shared folders</b>, pick a
                  folder, then turn on <b>Accept files into this folder</b>. Granting a folder to
                  read from is deliberately not the same question.
                </p>
              ) : (
                <>
                  <div className="sendrow">
                    <label className="upbtn">
                      <input
                        type="file"
                        multiple
                        onChange={(e) => {
                          sendFiles([...(e.target.files ?? [])])
                          e.target.value = ''
                        }}
                      />
                      CHOOSE FILES TO SEND
                    </label>
                    {destinations.length === 1 ? (
                      <span className="uphint">
                        or drop them anywhere on this page. They go into <b>{sendTarget?.name}</b> on your phone.
                      </span>
                    ) : (
                      <label className="sendpick">
                        INTO{' '}
                        <select
                          value={sendTarget?.handle ?? ''}
                          onChange={(e) => setSendTo(e.target.value)}
                        >
                          {destinations.map((d) => (
                            <option key={d.handle} value={d.handle}>
                              {d.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                  {outbox.length > 0 && (
                    <div className="outbox">
                      {outbox.map((o) => (
                        <div key={o.id} className={`out-row out-${o.state}`}>
                          <span className="out-name" title={o.name}>
                            {o.name}
                          </span>
                          <span className="out-size">{formatBytes(o.size)}</span>
                          <span className="out-state">
                            {o.state === 'waiting' && `WAITING · ${o.to.toUpperCase()}`}
                            {o.state === 'sending' && `SENDING → ${o.to.toUpperCase()}`}
                            {o.state === 'sent' &&
                              (o.storedAs && o.storedAs !== o.name
                                ? `SENT AS ${o.storedAs} · THAT NAME WAS TAKEN`
                                : `SENT · IN ${o.to.toUpperCase()}`)}
                            {o.state === 'failed' && (o.error ?? 'FAILED')}
                          {o.state === 'cancelled' && 'CANCELLED'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

      {refused && (
        <Dialog
          title={refused.title}
          body={refused.body}
          action={refused.action}
          onClose={() => setRefused(null)}
        />
      )}
      {previewFile && (
        <PreviewOverlay
          file={previewFile}
          onClose={() => setPreviewing(null)}
          onRefetch={() => void refetch(previewFile.key)}
        />
      )}
      {transfer && showsProgress && <TransferCard transfer={transfer} canPause={session.canPause} onPause={(p) => downPause.current?.set(p)} canCancel={session.canCancel} onCancel={() => downPause.current?.cancel()} />}
      {uploading && <TransferCard
          transfer={uploading}
          direction="up"
          canPause={session.canPause}
          onPause={(p) => upPause.current?.set(p)}
          canCancel={session.canCancel}
          onCancel={() => upPause.current?.cancel()}
        />}
    </div>
  )
}
