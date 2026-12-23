import { describe, expect, it } from 'vitest'
import { limitedBy, SpeedWindow } from './speed'

describe('SpeedWindow', () => {
  it('says nothing until there is enough to go on', () => {
    const s = new SpeedWindow()
    expect(s.current()).toBeUndefined()
    s.add(0, 1000)
    s.add(100, 1100)
    expect(s.current()).toBeUndefined()
  })

  it('reports the recent speed, not the average', () => {
    const s = new SpeedWindow()
    for (let i = 0; i <= 10; i++) s.add(i * 1000, i * 1000) // 1000 B/s for ten seconds
    for (let i = 1; i <= 50; i++) s.add(10_000 + i * 500, 10_000 + i * 100) // then 5000 B/s
    expect(s.current()).toBeCloseTo(5000, 0)
  })
})

describe('limitedBy', () => {
  const t = { bytes: 100_000_000, totalMs: 1000, browserBusyMs: 100 }
  it('names the slow part', () => {
    expect(limitedBy({ ...t, phoneWaitingMs: 900 })).toBe('connection')
    expect(limitedBy({ ...t, phoneWaitingMs: 50 })).toBe('phone')
    expect(limitedBy({ ...t, browserBusyMs: 950, phoneWaitingMs: 900 })).toBe('browser')
    expect(limitedBy(t)).toBe('unknown')
    expect(limitedBy({ ...t, bytes: 1000, phoneWaitingMs: 0 })).toBe('unknown')
  })
})
