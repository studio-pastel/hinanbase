import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { formatSpan, Timeline } from '../src/timeline'
import type { TimelineData } from '../src/timeline'

const grid = { x0: 0, y0: 0, nx: 2, ny: 1, size: 10, reach: 40 }
const data: TimelineData = {
  source: '',
  rankLabels: [],
  rankFloor: [0, 0, 0.5, 3, 5, 10, 20],
  scenarios: [{
    id: 'a', river: '川', location: '右岸', scale: '',
    minutes: [60, 120, 180],
    frames: [[0, 2], [2, 1, 0, 1], null],
    arrive: [1, 1, -1, 1],
    max: [2, 1, 0, 1],
  }],
}

describe('浸水の時間変化', () => {
  const t = new Timeline(data, grid)

  it('「前の時刻と同じ」は前の時刻の値を返す', () => {
    expect(t.rankAt(0, 2, 0, 0)).toBe(2)
    expect(t.rankAt(0, 0, 0, 0)).toBe(0)
  })

  it('浸水が届く時間を、データのある時刻の幅で返す', () => {
    expect(t.arrival(0, 0, 0)).toEqual({ after: 60, by: 120 })
  })

  it('届かない想定の地点は null', () => {
    expect(t.arrival(0, 10, 0)).toBeNull()
  })

  it('最初の時刻より前は、どの時刻にも当てはめない', () => {
    expect(t.frameAt(0, 30)).toBe(-1)
    expect(t.frameAt(0, 130)).toBe(1)
    expect(t.rankAt(0, -1, 0, 0)).toBe(0)
  })

  it('時間の表記', () => {
    expect(formatSpan(45)).toBe('45分')
    expect(formatSpan(720)).toBe('12時間')
    expect(formatSpan(1800)).toBe('1日6時間')
  })
})

describe('同梱の時系列データ', () => {
  const dir = new URL('../public/data/', import.meta.url)
  const meta = JSON.parse(readFileSync(new URL('meta.json', dir), 'utf8'))
  const tl: TimelineData = JSON.parse(readFileSync(new URL('timeline.json', dir), 'utf8'))

  it('どの時刻もマスの数が合っている', () => {
    const n = meta.grid.nx * meta.grid.ny
    for (const s of tl.scenarios) {
      expect(s.frames.length).toBe(s.minutes.length)
      for (const f of s.frames) {
        if (!f) continue
        let sum = 0
        for (let i = 1; i < f.length; i += 2) sum += f[i]
        expect(sum).toBe(n)
      }
    }
  })
})
