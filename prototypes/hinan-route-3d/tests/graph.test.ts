import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { buildGraph, formatMinutes, plan, pointAt, summarize, toPolyline } from '../src/graph'
import type { EdgeRow, Roads, Shelter } from '../src/types'

const CLS = ['residential', 'steps', 'footway']
// 0 --100m-- 1 --100m-- 2   （1-2 は橋で浸水深 2m）
// 0 --150m-- 3 --150m-- 2   （遠回り、浸水深 0.1m）
const edge = (a: number, b: number, l: number, o: Partial<{ c: number; br: 0 | 1; fd: number | null; w: number | null }> = {}): EdgeRow =>
  [a, b, l, o.c ?? 0, o.br ?? 0, 0, o.w ?? null, o.fd === undefined ? 0.1 : o.fd, null, 0, []]
const roads: Roads = {
  nodes: [[0, 0], [100, 0], [200, 0], [100, 112]],
  names: [null],
  edges: [edge(0, 1, 100), edge(1, 2, 100, { br: 1, fd: 2 }), edge(0, 3, 150), edge(3, 2, 150)],
}
const shelter = (kinds: string[]): Shelter => ({ name: 'A小学校', addr: '', muni: '', x: 200, y: 5, node: 2, nodeDist: 5, kinds, note: null })
const hh = { avoidSteps: false }

describe('経路', () => {
  const g = buildGraph(roads, CLS)

  it('最短の経路と、注意点を避けた経路を別々に出す', () => {
    const p = plan(g, [shelter(['flood'])], { x: 0, y: 0 }, 'flood', hh)!
    const c = p.candidates[0]
    expect(c.shortest.length).toBeCloseTo(205)
    expect(c.shortest.summary.bridges).toBe(1)
    expect(c.shortest.summary.depthMax).toBe(2)
    expect(c.careful!.length).toBeCloseTo(305)
    expect(c.careful!.summary.bridges).toBe(0)
  })

  it('その災害に対応していない避難場所は候補にしない', () => {
    const p = plan(g, [shelter(['quake'])], { x: 0, y: 0 }, 'flood', hh)!
    expect(p.designated).toBe(0)
    expect(p.candidates).toHaveLength(0)
  })

  it('浸水深のない区間を 0m と数えず「不明」に入れる', () => {
    const legs = [{ pts: [[0, 0], [100, 0]] as [number, number][], len: 100, edge: edge(0, 1, 100, { fd: null }) }]
    const s = summarize(g, legs, 'flood')
    expect(s.depthMax).toBeNull()
    expect(s.depthBands.unknown).toBe(100)
    expect(s.depthBands.lt05).toBe(0)
  })

  it('幅員の値がないときは最小幅を null のままにする', () => {
    const p = plan(g, [shelter(['quake'])], { x: 0, y: 0 }, 'quake', hh)!
    expect(p.candidates[0].shortest.summary.minWidth).toBeNull()
    expect(p.candidates[0].shortest.summary.widthKnownLen).toBe(0)
  })

  it('経路上の位置を距離から求める', () => {
    const p = plan(g, [shelter(['flood'])], { x: 0, y: 0 }, 'flood', hh)!
    const line = toPolyline(p.candidates[0].shortest)
    expect(line.total).toBeCloseTo(205)
    const at = pointAt(line, 150)
    expect(at.x).toBeCloseTo(150)
    expect(at.leg).toBe(1)
  })

  it('所要時間は切り上げる', () => {
    expect(formatMinutes(601, 1)).toBe('11分')
    expect(formatMinutes(7200, 1)).toBe('2時間0分')
  })
})

describe('同梱データ', () => {
  const dir = new URL('../public/data/', import.meta.url)
  const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), 'utf8'))
  const meta = load('meta.json')
  const real: Roads = load('roads.json')
  const shelters: Shelter[] = load('shelters.json')
  const g = buildGraph(real, meta.roadClasses)

  it('月島から洪水・地震の避難場所へ経路が引ける', () => {
    const home = { x: (139.7823 - meta.origin.lon) * meta.origin.mx, y: (35.6633 - meta.origin.lat) * meta.origin.my }
    for (const mode of ['flood', 'quake'] as const) {
      const p = plan(g, shelters, home, mode, hh)!
      expect(p.candidates.length).toBe(3)
      expect(p.candidates[0].shortest.length).toBeGreaterThan(50)
      expect(p.candidates[0].shortest.length).toBeLessThan(1500)
    }
  })

  it('階段を避ける設定では、候補の経路に階段が入らない', () => {
    const home = { x: (139.7823 - meta.origin.lon) * meta.origin.mx, y: (35.6633 - meta.origin.lat) * meta.origin.my }
    const p = plan(g, shelters, home, 'quake', { avoidSteps: true })!
    for (const c of p.candidates) expect(c.shortest.summary.stepsLen).toBe(0)
  })
})

describe('曲がりの少ない経路', () => {
  // 0 →(100m 直進)→ 3 と、0 → 1 → 2 → 3 のジグザグ（合計 98m）。短いジグザグより直進を選ぶ
  const nodes: [number, number][] = [[0, 0], [30, 20], [60, -15], [100, 0], [-50, 0]]
  const E = (a: number, b: number, len: number): import('../src/types').EdgeRow => [a, b, len, 0, 0, 0, null, null, null, 0, []]
  const g2 = buildGraph({ nodes, names: [null], edges: [E(4, 0, 50), E(0, 3, 100), E(0, 1, 36), E(1, 2, 46), E(2, 3, 16)] }, ['residential'])
  it('わずかに短いジグザグより、まっすぐな道を選ぶ', () => {
    const sh = { name: 'S', addr: '', muni: '', x: 100, y: 0, node: 3, nodeDist: 0, kinds: ['quake'], note: null }
    const p = plan(g2, [sh], { x: -50, y: 0 }, 'quake', { avoidSteps: false })!
    expect(p.candidates[0].shortest.length).toBeCloseTo(150)
  })
  it('歩く線は数mの折れをならすが、道のりの長さは変えない', () => {
    const g3 = buildGraph({ nodes: [[0, 0], [100, 0]], names: [null], edges: [[0, 1, 104, 0, 0, 0, null, null, null, 0, [50, 2, 52, -2]]] }, ['residential'])
    const sh = { name: 'S', addr: '', muni: '', x: 100, y: 0, node: 1, nodeDist: 0, kinds: ['quake'], note: null }
    const line = toPolyline(plan(g3, [sh], { x: 0, y: 0 }, 'quake', { avoidSteps: false })!.candidates[0].shortest)
    expect(line.pts.length).toBe(2)
    expect(line.total).toBeGreaterThan(100)
  })
})

import { limitHours, Timeline } from '../src/timeline'

describe('浸水の時間変化を24時間までに絞る', () => {
  const grid = { x0: 0, y0: 0, nx: 2, ny: 1, size: 10, reach: 40 }
  const data = {
    source: '',
    rankLabels: ['なし', '0.5m未満'],
    rankFloor: [0, 0.01],
    scenarios: [{ id: 'a', river: '', location: '', scale: '', minutes: [60, 1440, 2880], frames: [[1, 1, 0, 1], null, [1, 2]], arrive: [0, 1, 2, 1], max: [1, 2] }],
  }
  it('24時間より後の時刻を落とし、その後に届くマスは届かない扱いにする', () => {
    const tl = new Timeline(limitHours(data, 24), grid)
    expect(tl.data.scenarios[0].minutes).toEqual([60, 1440])
    expect(tl.arrival(0, 0, 0)).toEqual({ after: 0, by: 60 })
    expect(tl.arrival(0, 10, 0)).toBeNull()
  })
})

import { figureWords, figuresSvg } from '../src/figures'

describe('浸水の深さと人の比較', () => {
  it('深さごとの一言', () => {
    expect(figureWords(0.3)).toEqual({ adult: 'ひざより下', child: '身長の約25%', stroller: '座面より下', wheelchair: '座面より下' })
    expect(figureWords(0.5).wheelchair).toBe('座面より上')
    expect(figureWords(1.2).child).toBe('身長より深い')
  })
  it('データがないときは水も一言も描かない', () => {
    const s = figuresSvg(null)
    expect(s).not.toContain('fill-opacity="0.5"')
    expect(s).not.toContain('浸水なし')
  })
})
