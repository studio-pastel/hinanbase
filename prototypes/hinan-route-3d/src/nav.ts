// 経路の道案内（通りの名前、交差点の名前、曲がる向き）。画面には依存しない。
import type { Polyline, Route } from './graph'

export interface Signal {
  x: number
  y: number
  name: string
}

export type StepKind = 'start' | 'left' | 'right' | 'straight' | 'street' | 'arrive'

export interface Step {
  /** 出発からの道のり(m) */
  at: number
  kind: StepKind
  /** その地点の交差点名（信号機の名前）。無ければ null */
  signal: string | null
  /** その先の通りの名前。無ければ null */
  street: string | null
  x: number
  y: number
}

export interface Nav {
  steps: Step[]
  /** 経路の近くにある、名前のある交差点 */
  signals: (Signal & { at: number })[]
  /** 区間ごとの通りの名前（道案内に使える名前だけ） */
  legStreet: (string | null)[]
}

/** 道路データの名前のうち、通りの名前として案内に使えるもの。駅構内や店舗の名前などは外す */
export function streetName(n: string | null): string | null {
  if (!n || /[;；]/.test(n) || n.length > 14) return null
  return /(通り|通|橋|坂|道|線|小路|街|大路|ウォーク|デッキ|堤|号)$/.test(n) ? n : null
}

const NEAR = 28 // 交差点の名前を、経路からこの距離(m)以内なら「通る」とみなす
const TURN = (40 * Math.PI) / 180

export function buildNav(route: Route, line: Polyline, names: (string | null)[], signals: Signal[]): Nav {
  const legStreet = route.legs.map((l) => (l.edge ? streetName(names[l.edge[9]]) : null))
  const n = line.pts.length

  // 経路の近くの交差点。経路上で最も近い点の道のりを持つ
  const near: (Signal & { at: number })[] = []
  for (const s of signals) {
    let bd = NEAR
    let at = -1
    for (let i = 0; i < n - 1; i++) {
      const [ax, ay] = line.pts[i]
      const [bx, by] = line.pts[i + 1]
      const len2 = (bx - ax) ** 2 + (by - ay) ** 2
      const t = len2 < 1e-9 ? 0 : Math.max(0, Math.min(1, ((s.x - ax) * (bx - ax) + (s.y - ay) * (by - ay)) / len2))
      const d = Math.hypot(s.x - ax - (bx - ax) * t, s.y - ay - (by - ay) * t)
      if (d < bd) {
        bd = d
        at = line.dist[i] + (line.dist[i + 1] - line.dist[i]) * t
      }
    }
    if (at >= 0) near.push({ ...s, at })
  }
  near.sort((a, b) => a.at - b.at)
  const signalAt = (d: number, r = 30) => {
    let best: string | null = null
    let bd = r
    for (const s of near) {
      if (Math.abs(s.at - d) < bd) {
        bd = Math.abs(s.at - d)
        best = s.name
      }
    }
    return best
  }
  const legAt = (d: number) => {
    const i = line.legEnd.findIndex((e) => e > d + 1e-6)
    return i < 0 ? line.legEnd.length - 1 : i
  }
  /** d より先で最初に出てくる通りの名前（40m先まで） */
  const streetAfter = (d: number) => {
    for (let li = legAt(d + 0.5); li < legStreet.length; li++) {
      if (legStreet[li]) return legStreet[li]
      if (line.legEnd[li] > d + 40) break
    }
    return null
  }

  const steps: Step[] = []
  const first = line.pts[0]
  steps.push({ at: 0, kind: 'start', signal: null, street: streetAfter(0), x: first[0], y: first[1] })
  const heading = (i: number) => Math.atan2(line.pts[i + 1][0] - line.pts[i][0], line.pts[i + 1][1] - line.pts[i][1])
  const turned = new Set<string>()
  for (let i = 1; i < n - 1; i++) {
    let t = heading(i) - heading(i - 1)
    t = ((t + Math.PI * 3) % (Math.PI * 2)) - Math.PI
    if (Math.abs(t) < TURN) continue
    const at = line.dist[i]
    const prev = steps[steps.length - 1]
    // ごく近い2つの折れ（歩道の入り口など）は、まとめて1つにする
    if (prev.kind !== 'start' && at - prev.at < 9 && (prev.kind === 'left' || prev.kind === 'right')) {
      if ((prev.kind === 'right') !== t > 0) steps.pop()
      continue
    }
    let sg = signalAt(at)
    if (sg && turned.has(sg)) sg = null
    if (sg) turned.add(sg)
    // 曲がった先が同じ通りなら、通りの名前は繰り返さない
    const before = legStreet[legAt(Math.max(0, at - 1))]
    const after = streetAfter(at)
    steps.push({ at, kind: t > 0 ? 'right' : 'left', signal: sg, street: after === before ? null : after, x: line.pts[i][0], y: line.pts[i][1] })
  }
  // 曲がらずに通り抜ける、名前のある交差点
  for (const s of near) {
    if (turned.has(s.name) || steps.some((st) => st.signal === s.name)) continue
    if (s.at < 8 || s.at > line.total - 8) continue
    steps.push({ at: s.at, kind: 'straight', signal: s.name, street: streetAfter(s.at), x: s.x, y: s.y })
    turned.add(s.name)
  }
  // 通りの名前が変わるところ（曲がらない場合）
  let cur: string | null = null
  route.legs.forEach((_, li) => {
    const st = legStreet[li]
    if (!st || st === cur) return
    cur = st
    const at = li === 0 ? 0 : line.legEnd[li - 1]
    if (steps.some((x) => Math.abs(x.at - at) < 25 && x.street === st)) return
    const i = Math.max(0, line.dist.findIndex((d) => d >= at))
    steps.push({ at, kind: 'street', signal: null, street: st, x: line.pts[i][0], y: line.pts[i][1] })
  })
  const last = line.pts[n - 1]
  steps.push({ at: line.total, kind: 'arrive', signal: null, street: null, x: last[0], y: last[1] })
  steps.sort((a, b) => a.at - b.at)
  return { steps, signals: near, legStreet }
}

/** 道案内の1行 */
export function stepText(s: Step, dest: string): string {
  const where = s.signal ? `「${s.signal}」交差点を` : ''
  const onto = s.street ? `、${s.street}へ` : ''
  switch (s.kind) {
    case 'start':
      return s.street ? `${s.street}を進む` : '出発'
    case 'left':
      return `${where}左へ${onto}`
    case 'right':
      return `${where}右へ${onto}`
    case 'straight':
      return `${where}直進`
    case 'street':
      return `${s.street}に入る`
    case 'arrive':
      return `${dest}に到着`
  }
}

/** いまの道のりより先の、次の案内 */
export function nextStep(nav: Nav, d: number): Step {
  return nav.steps.find((s) => s.at > d + 2 && s.kind !== 'street') ?? nav.steps[nav.steps.length - 1]
}
