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

/*
 * What has already come over by itself once.
 *
 * One rule covers everything that must not make a file come back: removing
 * it here, clearing the lot, and the store dropping its oldest to make room.
 * In each case the phone may still be offering it, and without this the
 * next listing would fetch it straight back.
 *
 * Kept as hashes, so clearing the files does not leave their names behind.
 */
const RECEIVED_KEY = 'depot:auto-received'
const REMEMBERED = 2000

let receivedOnce: Set<string> | null = null

function load(): Set<string> {
  if (receivedOnce) return receivedOnce
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(RECEIVED_KEY) ?? '[]')
    receivedOnce = new Set(Array.isArray(stored) ? stored.filter((h) => typeof h === 'string') : [])
  } catch {
    receivedOnce = new Set()
  }
  return receivedOnce
}

export function wasReceived(key: string): boolean {
  return load().has(hash(key))
}

export function markReceived(key: string): void {
  const seen = load()
  seen.add(hash(key))
  // A Set keeps insertion order, so this forgets the oldest.
  while (seen.size > REMEMBERED) seen.delete(seen.values().next().value as string)
  try {
    localStorage.setItem(RECEIVED_KEY, JSON.stringify([...seen]))
  } catch {
    // Remembered for this page only.
  }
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
  receivedOnce = null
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
