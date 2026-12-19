// 経路の計算と、経路上の注意点の集計。画面には依存しない。
import type { EdgeRow, Mode, Roads, Shelter } from './types'

export interface Household {
  /** 階段を避ける（車いす・ベビーカーなど） */
  avoidSteps: boolean
}

/** 歩く速さ。数値の出典は README「歩く速さ」 */
export const SPEEDS = [
  { id: 'evac', label: '避難時の目安（毎秒1.0m）', mps: 1.0 },
  { id: 'slow', label: '歩行が難しい人・乳幼児連れの目安（毎秒0.5m）', mps: 0.5 },
  { id: 'usual', label: '平常時の徒歩（分速80m）', mps: 80 / 60 },
] as const

export const CLS_STEPS = 'steps'
/** 道路種別から「細い道かもしれない」と言えるもの。実際の幅員ではない */
const THIN_CLASSES = new Set(['footway', 'path', 'steps', 'service', 'pedestrian', 'track'])

export interface Graph {
  roads: Roads
  adj: Int32Array[] // ノードごとの接続エッジ番号
  classes: string[]
  cell: Map<number, number[]> // ノードの空間インデックス
}

const CELL = 60

function cellKey(x: number, y: number) {
  return Math.floor(x / CELL) * 100003 + Math.floor(y / CELL)
}

export function buildGraph(roads: Roads, classes: string[]): Graph {
  const lists: number[][] = roads.nodes.map(() => [])
  roads.edges.forEach((e, i) => {
    lists[e[0]].push(i)
    lists[e[1]].push(i)
  })
  const cell = new Map<number, number[]>()
  roads.nodes.forEach(([x, y], i) => {
    if (!lists[i].length) return
    const k = cellKey(x, y)
    const a = cell.get(k)
    if (a) a.push(i)
    else cell.set(k, [i])
  })
  return { roads, adj: lists.map((l) => Int32Array.from(l)), classes, cell }
}

export function nearestNode(g: Graph, x: number, y: number, maxDist = 400): { node: number; dist: number } | null {
  let best = -1
  let bd = Infinity
  const r = Math.ceil(maxDist / CELL)
  const cx = Math.floor(x / CELL)
  const cy = Math.floor(y / CELL)
  for (let ring = 0; ring <= r; ring++) {
    for (let i = cx - ring; i <= cx + ring; i++) {
      for (let j = cy - ring; j <= cy + ring; j++) {
        if (Math.max(Math.abs(i - cx), Math.abs(j - cy)) !== ring) continue
        for (const n of g.cell.get(i * 100003 + j) ?? []) {
          const [nx, ny] = g.roads.nodes[n]
          const d = Math.hypot(nx - x, ny - y)
          if (d < bd) {
            bd = d
            best = n
          }
        }
      }
    }
    // 見つかった距離より外側の輪は調べなくてよい
    if (best >= 0 && bd <= ring * CELL) break
  }
  return best >= 0 && bd <= maxDist ? { node: best, dist: bd } : null
}

export function edgeDepth(e: EdgeRow, mode: Mode): number | null {
  if (mode === 'flood') return e[7]
  if (mode === 'surge') return e[8]
  return null
}

export type RouteKind = 'shortest' | 'careful'

/** エッジを通る「重み」。careful では注意点のある区間を遠回りしてでも避ける */
export function edgeCost(g: Graph, e: EdgeRow, mode: Mode, kind: RouteKind, hh: Household): number {
  const len = e[2]
  const steps = g.classes[e[3]] === CLS_STEPS
  if (steps && hh.avoidSteps) return len * 200
  if (kind === 'shortest') return len
  let f = 1
  const water = mode === 'flood' || mode === 'surge'
  if (water) {
    const d = edgeDepth(e, mode)
    if (d !== null && d >= 0.5) f += Math.min(d, 5) * 1.5
    if (e[5]) f += 5 // 地下道・アンダーパスは水がたまりやすい
  } else {
    if (e[4]) f += 2 // 橋
    if (e[5]) f += 2
    if (THIN_CLASSES.has(g.classes[e[3]])) f += 0.6
  }
  if (steps) f += 0.3
  return len * f
}

class Heap {
  private k: number[] = []
  private v: number[] = []
  get size() {
    return this.k.length
  }
  push(key: number, val: number) {
    const { k, v } = this
    let i = k.length
    k.push(key)
    v.push(val)
    while (i > 0) {
      const p = (i - 1) >> 1
      if (k[p] <= k[i]) break
      ;[k[p], k[i]] = [k[i], k[p]]
      ;[v[p], v[i]] = [v[i], v[p]]
      i = p
    }
  }
  pop(): [number, number] {
    const { k, v } = this
    const top: [number, number] = [k[0], v[0]]
    const lk = k.pop()!
    const lv = v.pop()!
    if (k.length) {
      k[0] = lk
      v[0] = lv
      let i = 0
      for (;;) {
        const l = i * 2 + 1
        const r = l + 1
        let m = i
        if (l < k.length && k[l] < k[m]) m = l
        if (r < k.length && k[r] < k[m]) m = r
        if (m === i) break
        ;[k[m], k[i]] = [k[i], k[m]]
        ;[v[m], v[i]] = [v[i], v[m]]
        i = m
      }
    }
    return top
  }
}

export interface Tree {
  cost: Float64Array
  prevEdge: Int32Array
}

export function dijkstra(g: Graph, start: number, mode: Mode, kind: RouteKind, hh: Household): Tree {
  const n = g.roads.nodes.length
  const cost = new Float64Array(n).fill(Infinity)
  const prevEdge = new Int32Array(n).fill(-1)
  const h = new Heap()
  cost[start] = 0
  h.push(0, start)
  while (h.size) {
    const [c, u] = h.pop()
    if (c > cost[u]) continue
    for (const ei of g.adj[u]) {
      const e = g.roads.edges[ei]
      const v = e[0] === u ? e[1] : e[0]
      const nc = c + edgeCost(g, e, mode, kind, hh)
      if (nc < cost[v]) {
        cost[v] = nc
        prevEdge[v] = ei
        h.push(nc, v)
      }
    }
  }
  return { cost, prevEdge }
}

/** 経路上の1区間（道路の1エッジ、または自宅・避難場所と道路をつなぐ直線） */
export interface Leg {
  pts: [number, number][]
  len: number
  /** null は「道路データの外」（自宅や避難場所の敷地内） */
  edge: EdgeRow | null
}

export interface Route {
  kind: RouteKind
  shelter: Shelter
  legs: Leg[]
  length: number
  summary: Summary
}

export interface Summary {
  bridges: number // 橋の数（連続する橋区間は1つと数える）
  bridgeLen: number
  tunnelLen: number
  stepsLen: number
  thinLen: number // 道路種別から見て細い道かもしれない長さ
  widthKnownLen: number // 幅員の値がある長さ
  minWidth: number | null
  depthMax: number | null
  depthBands: { lt05: number; lt3: number; lt5: number; ge5: number; unknown: number }
  offRoadLen: number
}

function edgePoints(g: Graph, e: EdgeRow, from: number): [number, number][] {
  const pts: [number, number][] = [g.roads.nodes[e[0]]]
  for (let i = 0; i < e[10].length; i += 2) pts.push([e[10][i], e[10][i + 1]])
  pts.push(g.roads.nodes[e[1]])
  return from === e[0] ? pts : pts.slice().reverse()
}

export function summarize(g: Graph, legs: Leg[], mode: Mode): Summary {
  const s: Summary = {
    bridges: 0,
    bridgeLen: 0,
    tunnelLen: 0,
    stepsLen: 0,
    thinLen: 0,
    widthKnownLen: 0,
    minWidth: null,
    depthMax: null,
    depthBands: { lt05: 0, lt3: 0, lt5: 0, ge5: 0, unknown: 0 },
    offRoadLen: 0,
  }
  let onBridge = false
  for (const leg of legs) {
    const e = leg.edge
    if (!e) {
      s.offRoadLen += leg.len
      s.depthBands.unknown += leg.len
      onBridge = false
      continue
    }
    if (e[4]) {
      if (!onBridge) s.bridges++
      s.bridgeLen += leg.len
    }
    onBridge = !!e[4]
    if (e[5]) s.tunnelLen += leg.len
    const cls = g.classes[e[3]]
    if (cls === CLS_STEPS) s.stepsLen += leg.len
    if (THIN_CLASSES.has(cls)) s.thinLen += leg.len
    if (e[6] !== null) {
      s.widthKnownLen += leg.len
      s.minWidth = s.minWidth === null ? e[6] : Math.min(s.minWidth, e[6])
    }
    const d = edgeDepth(e, mode)
    if (d === null) s.depthBands.unknown += leg.len
    else {
      s.depthMax = s.depthMax === null ? d : Math.max(s.depthMax, d)
      if (d < 0.5) s.depthBands.lt05 += leg.len
      else if (d < 3) s.depthBands.lt3 += leg.len
      else if (d < 5) s.depthBands.lt5 += leg.len
      else s.depthBands.ge5 += leg.len
    }
  }
  return s
}

export interface Home {
  x: number
  y: number
}

function buildRoute(g: Graph, tree: Tree, home: Home, start: { node: number; dist: number }, sh: Shelter, mode: Mode, kind: RouteKind): Route | null {
  if (!isFinite(tree.cost[sh.node])) return null
  const chain: { e: EdgeRow; from: number }[] = []
  let u = sh.node
  while (u !== start.node) {
    const ei = tree.prevEdge[u]
    if (ei < 0) return null
    const e = g.roads.edges[ei]
    const from = e[0] === u ? e[1] : e[0]
    chain.push({ e, from })
    u = from
  }
  chain.reverse()
  const legs: Leg[] = []
  const sn = g.roads.nodes[start.node]
  if (start.dist > 0.5) legs.push({ pts: [[home.x, home.y], sn], len: start.dist, edge: null })
  for (const { e, from } of chain) legs.push({ pts: edgePoints(g, e, from), len: e[2], edge: e })
  if (sh.nodeDist > 0.5) legs.push({ pts: [g.roads.nodes[sh.node], [sh.x, sh.y]], len: sh.nodeDist, edge: null })
  const length = legs.reduce((a, l) => a + l.len, 0)
  return { kind, shelter: sh, legs, length, summary: summarize(g, legs, mode) }
}

export interface Candidate {
  shelter: Shelter
  shortest: Route
  /** 注意点を避けた経路。最短と同じ道になるときは null */
  careful: Route | null
}

export interface Plan {
  mode: Mode
  /** この災害種別で指定されている避難場所の数（データ上） */
  designated: number
  candidates: Candidate[]
}

export function plan(g: Graph, shelters: Shelter[], home: Home, mode: Mode, hh: Household, top = 3): Plan | null {
  const start = nearestNode(g, home.x, home.y)
  if (!start) return null
  const targets = shelters.filter((s) => s.kinds.includes(mode))
  const tShort = dijkstra(g, start.node, mode, 'shortest', hh)
  const tCare = dijkstra(g, start.node, mode, 'careful', hh)
  const cands: Candidate[] = []
  for (const sh of targets) {
    const shortest = buildRoute(g, tShort, home, start, sh, mode, 'shortest')
    if (!shortest) continue
    const careful = buildRoute(g, tCare, home, start, sh, mode, 'careful')
    const same = careful && Math.abs(careful.length - shortest.length) < 1 && careful.legs.length === shortest.legs.length
    cands.push({ shelter: sh, shortest, careful: same ? null : careful })
  }
  cands.sort((a, b) => a.shortest.length - b.shortest.length)
  return { mode, designated: targets.length, candidates: cands.slice(0, top) }
}

/** 経路を1本の折れ線にする。各点に「出発からの距離」と区間番号を付ける */
export interface Polyline {
  pts: [number, number][]
  dist: number[]
  legIndex: number[]
  total: number
}

export function toPolyline(route: Route): Polyline {
  const pts: [number, number][] = []
  const dist: number[] = []
  const legIndex: number[] = []
  let d = 0
  route.legs.forEach((leg, li) => {
    leg.pts.forEach((p, i) => {
      if (pts.length && i === 0) {
        legIndex[legIndex.length - 1] = li
        return
      }
      if (pts.length) {
        const q = pts[pts.length - 1]
        d += Math.hypot(p[0] - q[0], p[1] - q[1])
      }
      pts.push(p)
      dist.push(d)
      legIndex.push(li)
    })
  })
  return { pts, dist, legIndex, total: d }
}

export function pointAt(pl: Polyline, d: number): { x: number; y: number; heading: number; leg: number } {
  d = Math.max(0, Math.min(pl.total, d))
  let lo = 0
  let hi = pl.dist.length - 1
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1
    if (pl.dist[m] <= d) lo = m
    else hi = m
  }
  const a = pl.pts[lo]
  const b = pl.pts[Math.min(lo + 1, pl.pts.length - 1)]
  const seg = pl.dist[Math.min(lo + 1, pl.dist.length - 1)] - pl.dist[lo]
  const t = seg > 0 ? (d - pl.dist[lo]) / seg : 0
  return {
    x: a[0] + (b[0] - a[0]) * t,
    y: a[1] + (b[1] - a[1]) * t,
    heading: Math.atan2(b[0] - a[0], b[1] - a[1]),
    leg: pl.legIndex[lo],
  }
}

export function formatMinutes(meters: number, mps: number): string {
  const min = Math.ceil(meters / mps / 60)
  return min >= 60 ? `${Math.floor(min / 60)}時間${min % 60}分` : `${min}分`
}
