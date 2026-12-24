import { useEffect, useState } from 'react'
import { keyFor } from './heldFiles'
import { MAX_CACHED_FILE } from './storage/fileCache'
import type { DirEntry } from './transport/transferSession'

/**
 * Files the phone sends arrive by themselves.
 *
 * Picking a file on the phone while a browser is connected is sending it,
 * and a sent file that waits to be asked for has not been sent. Only those:
 * a shared folder is something to look through, and bringing over every
 * photograph in one because it was opened up would be nobody's intention.
 * In a listing the two are told apart by where they are. What was picked
 * sits at the root; what is in a folder does not (§5.9).
 */

/** Whether a file is brought over by itself, and kept, or only when asked for. */
export function isBig(file: { size?: number }): boolean {
  // An unknown size is treated as big: it cannot be shown to be small.
  return file.size === undefined || file.size > MAX_CACHED_FILE
}

/** The next file to bring over unasked, if there is one. */
export function nextToReceive(
  roots: DirEntry[],
  isHeld: (key: string) => boolean,
  isDone: (key: string) => boolean,
): DirEntry | undefined {
  return roots.find((entry) => {
    if (entry.kind !== 'file' || isBig(entry)) return false
    const key = keyFor(entry)
    return !isHeld(key) && !isDone(key)
  })
}

/** Facts about files, kept between visits. */
interface Marks {
  has: (key: string) => boolean
  add: (key: string) => void
  remove: (key: string) => void
  forgetForTests: () => void
}

const REMEMBERED = 2000

/** Kept as hashes, so clearing the files does not leave their names behind. */
function marks(storageKey: string): Marks {
  let held: Set<string> | null = null
  const load = (): Set<string> => {
    if (held) return held
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
      held = new Set(Array.isArray(stored) ? stored.filter((h) => typeof h === 'string') : [])
    } catch {
      held = new Set()
    }
    return held
  }
  const save = (all: Set<string>) => {
    try {
      localStorage.setItem(storageKey, JSON.stringify([...all]))
    } catch {
      // Remembered for this page only.
    }
  }
  return {
    has: (key) => load().has(hash(key)),
    add: (key) => {
      const all = load()
      all.add(hash(key))
      // A Set keeps insertion order, so this forgets the oldest.
      while (all.size > REMEMBERED) all.delete(all.values().next().value as string)
      save(all)
    },
    remove: (key) => {
      const all = load()
      if (all.delete(hash(key))) save(all)
    },
    forgetForTests: () => {
      held = null
    },
  }
}

/*
 * What has already come over by itself once.
 *
 * One rule covers everything that must not make a file come back: removing
 * it here, clearing the lot, and the store dropping its oldest to make room.
 * In each case the phone may still be offering it, and without this the
 * next listing would fetch it straight back.
 */
const received = marks('depot:auto-received')
export const wasReceived = received.has
export const markReceived = received.add

/*
 * What was removed here while the phone goes on offering it. It is left
 * out of the list, or removing it would look as though nothing happened.
 */
const removed = marks('depot:removed')
export const isRemoved = removed.has
export const markRemoved = removed.add
export const unmarkRemoved = removed.remove

/** The phone stopped offering it, so offering it again is sending it anew. */
export function forgetFile(key: string): void {
  received.remove(key)
  removed.remove(key)
}

/** cyrb53. Not for security, only to avoid storing the name itself. */
function hash(text: string): string {
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
}

export function resetReceivedForTests(): void {
  received.forgetForTests()
  removed.forgetForTests()
}

// --- The switch ---

const SWITCH_KEY = 'depot:auto-receive'
const listeners = new Set<(on: boolean) => void>()

function readAutoReceive(): boolean {
  try {
    return localStorage.getItem(SWITCH_KEY) !== 'off'
  } catch {
    return true
  }
}

function setAutoReceive(on: boolean): void {
  try {
    localStorage.setItem(SWITCH_KEY, on ? 'on' : 'off')
  } catch {
    // Applies for this page even if it cannot be remembered.
  }
  for (const listener of listeners) listener(on)
}

/** On unless switched off, and the same everywhere it is shown. */
export function useAutoReceive(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(readAutoReceive)
  useEffect(() => {
    listeners.add(setOn)
    return () => {
      listeners.delete(setOn)
    }
  }, [])
  return [on, setAutoReceive]
}
