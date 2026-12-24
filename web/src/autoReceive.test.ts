import { beforeEach, describe, expect, it } from 'vitest'
import { forgetFile, isBig, isRemoved, markReceived, markRemoved, nextToReceive, resetReceivedForTests, wasReceived } from './autoReceive'
import { keyFor } from './heldFiles'
import type { DirEntry } from './transport/transferSession'

const file = (name: string, size?: number): DirEntry => ({ handle: name, name, kind: 'file', size, modifiedAt: 1 })
const folder: DirEntry = { handle: 'd', name: 'Camera', kind: 'dir' }
const never = () => false

beforeEach(resetReceivedForTests)

describe('what arrives by itself', () => {
  it('takes a sent file and leaves a folder alone', () => {
    expect(nextToReceive([folder, file('a.jpg', 10)], never, never)?.name).toBe('a.jpg')
    expect(nextToReceive([folder], never, never)).toBeUndefined()
  })

  it('draws the line at 50 MB, inclusive, and does not guess at an unknown size', () => {
    expect(isBig({ size: 50_000_000 })).toBe(false)
    expect(isBig({ size: 50_000_001 })).toBe(true)
    expect(nextToReceive([file('film.mp4', 50_000_001), file('odd')], never, never)).toBeUndefined()
  })

  it('goes past what is already held', () => {
    const a = file('a.jpg', 10)
    const held = (key: string) => key === keyFor(a)
    expect(nextToReceive([a, file('b.jpg', 10)], held, never)?.name).toBe('b.jpg')
  })

  it('does not bring a file back once it has come over, but does bring a changed one', () => {
    const a = file('a.jpg', 10)
    markReceived(keyFor(a))
    expect(nextToReceive([a], never, wasReceived)).toBeUndefined()
    expect(nextToReceive([{ ...a, size: 11 }], never, wasReceived)?.size).toBe(11)
  })
})

it('treats a file as new once the phone has stopped offering it', () => {
  const key = keyFor(file('a.jpg', 10))
  markReceived(key)
  markRemoved(key)
  expect(isRemoved(key)).toBe(true)
  forgetFile(key)
  expect(isRemoved(key)).toBe(false)
  expect(wasReceived(key)).toBe(false)
})
