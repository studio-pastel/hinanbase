// 破堤後の時間ごとの浸水のひろがり（浸水ナビ）。画面には依存しない。
import type { Meta } from './types'

export interface Scenario {
  id: string
  river: string
  /** 想定破堤点。例:「荒川右岸 21.00k」 */
  location: string
  scale: string
  /** 破堤からの経過時間（分）。データのある時刻だけ */
  minutes: number[]
  /** 時刻ごとの浸水深の区分（連長圧縮）。null は「前の時刻と同じ」 */
  frames: (number[] | null)[]
  /** マスごとの、初めて浸水が現れる時刻の番号（連長圧縮）。-1 は「この想定では浸水しない」 */
  arrive: number[]
  max: number[]
}

export interface TimelineData {
  source: string
  rankLabels: string[]
  /** 区分ごとの深さの下限(m) */
  rankFloor: number[]
  scenarios: Scenario[]
}

function unpack<T extends Uint8Array | Int16Array>(rle: number[], out: T): T {
  let k = 0
  for (let i = 0; i < rle.length; i += 2) {
    out.fill(rle[i], k, k + rle[i + 1])
    k += rle[i + 1]
  }
  return out
}

/**
 * 表示する時間を、破堤から hours 時間までに絞る。
 * それより後に初めて浸水が現れるマスは「この時間内には届かない」扱いになる。
 */
export function limitHours(data: TimelineData, hours: number): TimelineData {
  return {
    ...data,
    scenarios: data.scenarios.map((sc) => {
      const n = sc.minutes.filter((m) => m <= hours * 60).length
      if (n === sc.minutes.length) return sc
      return {
        ...sc,
        minutes: sc.minutes.slice(0, n),
        frames: sc.frames.slice(0, n),
        arrive: sc.arrive.map((v, i) => (i % 2 === 0 && v >= n ? -1 : v)),
      }
    }),
  }
}

export class Timeline {
  private frameCache = new Map<string, Uint8Array>()
  private arriveCache = new Map<number, Int16Array>()
  private n: number

  constructor(readonly data: TimelineData, private grid: Meta['grid']) {
    this.n = grid.nx * grid.ny
  }

  /** その時刻の、マスごとの区分 */
  frame(s: number, i: number): Uint8Array {
    const sc = this.data.scenarios[s]
    while (i > 0 && sc.frames[i] === null) i--
    const key = `${s}:${i}`
    let f = this.frameCache.get(key)
    if (!f) {
      f = unpack(sc.frames[i] ?? [0, this.n], new Uint8Array(this.n))
      this.frameCache.set(key, f)
    }
    return f
  }

  private cell(x: number, y: number): number {
    const g = this.grid
    const i = Math.round((x - g.x0) / g.size)
    const j = Math.round((y - g.y0) / g.size)
    return i < 0 || j < 0 || i >= g.nx || j >= g.ny ? -1 : j * g.nx + i
  }

  rankAt(s: number, i: number, x: number, y: number): number {
    const c = this.cell(x, y)
    return c < 0 || i < 0 ? 0 : this.frame(s, i)[c]
  }

  /** 経過時間に対応する時刻の番号。最初の時刻より前は -1 */
  frameAt(s: number, minute: number): number {
    const m = this.data.scenarios[s].minutes
    let k = -1
    for (let i = 0; i < m.length && m[i] <= minute; i++) k = i
    return k
  }

  /**
   * その地点に浸水が届く時間帯（分）。データは飛び飛びの時刻なので
   * 「after より後、by まで」の幅で返す。届かない想定なら null。
   */
  arrival(s: number, x: number, y: number): { after: number; by: number } | null {
    let a = this.arriveCache.get(s)
    if (!a) {
      a = unpack(this.data.scenarios[s].arrive, new Int16Array(this.n))
      this.arriveCache.set(s, a)
    }
    const c = this.cell(x, y)
    if (c < 0 || a[c] < 0) return null
    const m = this.data.scenarios[s].minutes
    return { after: a[c] > 0 ? m[a[c] - 1] : 0, by: m[a[c]] }
  }
}

export function formatSpan(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)}分`
  const h = Math.floor(minutes / 60)
  const m = Math.round(minutes % 60)
  if (h < 24) return m ? `${h}時間${m}分` : `${h}時間`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d}日${h % 24}時間` : `${d}日`
}
