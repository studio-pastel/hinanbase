// 上から見た平面の地図。道路・建物の外形・水部・想定浸水深の色・経路・避難場所・名前を、1枚のキャンバスに描く。
// 北が常に上。
import type { AppData, Mode, Shelter } from './types'
import type { Leg } from './graph'

/** 洪水ハザードマップで広く使われている浸水深の色分け（国の手引きの配色に合わせた） */
export const DEPTH_BANDS = [
  { max: 0.5, color: '#F7F5A9', label: '0.5m未満' },
  { max: 3, color: '#FFD8C0', label: '0.5〜3m' },
  { max: 5, color: '#FFB7B7', label: '3〜5m' },
  { max: 10, color: '#FF9191', label: '5〜10m' },
  { max: Infinity, color: '#F285C9', label: '10m以上' },
]
/** 区分の番号（0=浸水なし, 1=0.5m未満 … 6=20m以上）ごとの色 */
export const RANK_COLORS = ['#ffffff', '#F7F5A9', '#FFD8C0', '#FFB7B7', '#FF9191', '#F285C9', '#DC7ADC']
const NO_DEPTH = 65535

/** free: 指で動かす。bird: 歩いている位置を追いかける */
export type CameraMode = 'free' | 'bird'
export type PlaceKind = 'station' | 'bridge' | 'water' | 'town'

const ROAD_WIDTH: Record<string, number> = {
  primary: 16, trunk: 16, secondary: 12, tertiary: 9, residential: 5.5, unclassified: 5.5,
  living_street: 4, service: 3.5, pedestrian: 4, footway: 2, path: 2, steps: 2, cycleway: 2, track: 3, unknown: 3,
}
const FONT = '"Hiragino Sans", "Noto Sans JP", "Yu Gothic UI", system-ui, sans-serif'
const WALK_PPM = 2.4

interface RoadShape { pts: number[]; w: number; name: string | null; x0: number; x1: number; y0: number; y1: number }
interface Poly { p: number[]; x0: number; x1: number; y0: number; y1: number }

function rgb(hex: string): [number, number, number] {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)]
}
function bbox(p: number[]): [number, number, number, number] {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
  for (let k = 0; k < p.length; k += 2) {
    if (p[k] < x0) x0 = p[k]
    if (p[k] > x1) x1 = p[k]
    if (p[k + 1] < y0) y0 = p[k + 1]
    if (p[k + 1] > y1) y1 = p[k + 1]
  }
  return [x0, x1, y0, y1]
}

/** 上に重なる場所の名前と凡例の高さ(px) */
const TOP = 118
/** 画面が広いとき、左下に重なる面の幅(px) */
const SIDE = 420

export class Map2D {
  cameraMode: CameraMode = 'free'
  private ctx: CanvasRenderingContext2D
  private W = 1
  private H = 1
  private dpr = 1
  private cx = 0
  private cy = 0
  private ppm = 0.2
  private inset = 0
  private dirty = true
  private anim: { x0: number; y0: number; p0: number; x1: number; y1: number; p1: number; t: number; dur: number; done: () => void } | null = null

  private roads: RoadShape[] = []
  private buildings: Poly[] = []
  private waters: Poly[] = []
  private tintCv = document.createElement('canvas')
  private tintOn = false
  private tintWanted = false
  private mode: Mode = 'flood'
  private level = 0
  private ranks: Uint8Array | null = null

  private home: { x: number; y: number } | null = null
  private homeOn = true
  private shelters: { s: Shelter; rank: 0 | 1 | 2 }[] = []
  private route: [number, number][][] = []
  private signs: { x: number; y: number; text: string; kind: 'signal' | 'street' | 'turn' }[] = []
  private places: { x: number; y: number; text: string; kind: PlaceKind }[] = []
  private avatar: { x: number; y: number; heading: number } | null = null

  constructor(private canvas: HTMLCanvasElement, private data: AppData, _labels?: HTMLElement) {
    this.ctx = canvas.getContext('2d')!
    const { nodes, edges, names } = data.roads
    const cls = data.meta.roadClasses
    for (const e of edges) {
      const pts = [nodes[e[0]][0], nodes[e[0]][1], ...e[10], nodes[e[1]][0], nodes[e[1]][1]]
      const [x0, x1, y0, y1] = bbox(pts)
      this.roads.push({ pts, w: ROAD_WIDTH[cls[e[3]]] ?? 3, name: names[e[9]] ?? null, x0, x1, y0, y1 })
    }
    this.roads.sort((a, b) => a.w - b.w)
    for (const b of data.buildings) {
      const p = b[6].map((v) => v / 10)
      const [x0, x1, y0, y1] = bbox(p)
      this.buildings.push({ p, x0, x1, y0, y1 })
    }
    for (const w of data.water) {
      const [x0, x1, y0, y1] = bbox(w.p)
      this.waters.push({ p: w.p, x0, x1, y0, y1 })
    }
    const g = data.meta.grid
    this.tintCv.width = g.nx
    this.tintCv.height = g.ny
    this.cx = g.x0 + (g.nx * g.size) / 2
    this.cy = g.y0 + (g.ny * g.size) / 2
    this.resize()
    window.addEventListener('resize', () => this.resize())
    this.bindInput()
  }

  // ---------------------------------------------------------------- 画面と座標
  resize() {
    const r = this.canvas.parentElement!.getBoundingClientRect()
    this.dpr = Math.min(window.devicePixelRatio || 1, 2)
    this.W = Math.max(1, r.width)
    this.H = Math.max(1, r.height)
    this.canvas.width = Math.round(this.W * this.dpr)
    this.canvas.height = Math.round(this.H * this.dpr)
    this.dirty = true
  }

  /** 画面の下側で、案内などに隠れている高さ(px) */
  setBottomInset(px: number) {
    if (Math.abs(px - this.inset) < 2) return
    this.inset = Math.min(px, this.H * 0.6)
    this.dirty = true
  }

  invalidate() {
    this.dirty = true
  }

  private get left() {
    return this.W > 720 ? SIDE : 0
  }
  private get midX() {
    return (this.W + this.left) / 2
  }
  private get midY() {
    return TOP + (this.H - this.inset - TOP) / 2
  }
  private sx(x: number) {
    return this.midX + (x - this.cx) * this.ppm
  }
  private sy(y: number) {
    return this.midY - (y - this.cy) * this.ppm
  }

  /** 画面の点 → 地図の座標(m) */
  pick(clientX: number, clientY: number): { x: number; y: number } | null {
    const r = this.canvas.getBoundingClientRect()
    return { x: this.cx + (clientX - r.left - this.midX) / this.ppm, y: this.cy - (clientY - r.top - this.midY) / this.ppm }
  }

  private bindInput() {
    const c = this.canvas
    const ptr = new Map<number, { x: number; y: number }>()
    let pinch = 0
    c.style.touchAction = 'none'
    c.addEventListener('pointerdown', (e) => {
      ptr.set(e.pointerId, { x: e.clientX, y: e.clientY })
      c.setPointerCapture(e.pointerId)
      pinch = 0
    })
    c.addEventListener('pointermove', (e) => {
      const p = ptr.get(e.pointerId)
      if (!p) return
      const dx = e.clientX - p.x, dy = e.clientY - p.y
      p.x = e.clientX
      p.y = e.clientY
      if (ptr.size === 1) {
        if (this.cameraMode === 'bird') return
        this.anim = null
        this.cx -= dx / this.ppm
        this.cy += dy / this.ppm
      } else if (ptr.size === 2) {
        const [a, b] = [...ptr.values()]
        const d = Math.hypot(a.x - b.x, a.y - b.y)
        if (pinch > 0) this.zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, d / pinch)
        pinch = d
      }
      this.dirty = true
    })
    const up = (e: PointerEvent) => {
      ptr.delete(e.pointerId)
      pinch = 0
    }
    c.addEventListener('pointerup', up)
    c.addEventListener('pointercancel', up)
    c.addEventListener('wheel', (e) => {
      e.preventDefault()
      this.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.0015))
    }, { passive: false })
  }

  private zoomAt(clientX: number, clientY: number, f: number) {
    const before = this.pick(clientX, clientY)!
    this.anim = null
    this.ppm = Math.min(8, Math.max(0.06, this.ppm * f))
    if (this.cameraMode !== 'bird') {
      const after = this.pick(clientX, clientY)!
      this.cx += before.x - after.x
      this.cy += before.y - after.y
    }
    this.dirty = true
  }

  /** 拡大する(f>1)・縮小する(f<1) */
  zoomBy(f: number) {
    const r = this.canvas.getBoundingClientRect()
    this.zoomAt(r.left + this.midX, r.top + this.midY, f)
  }

  private fit(points: [number, number][]): { x: number; y: number; p: number } {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
    for (const [x, y] of points) {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
    }
    const w = Math.max(60, x1 - x0), h = Math.max(60, y1 - y0)
    const p = Math.min((this.W - this.left - 70) / w, (this.H - this.inset - TOP - 70) / h, 3.2)
    return { x: (x0 + x1) / 2, y: (y0 + y1) / 2, p: Math.max(0.06, p) }
  }

  /** 点の集まりが収まるように、すぐ合わせる */
  frame(points: [number, number][]) {
    if (!points.length) return
    const f = this.fit(points)
    this.anim = null
    this.cx = f.x
    this.cy = f.y
    this.ppm = f.p
    this.dirty = true
  }

  private go(x: number, y: number, p: number, seconds: number): Promise<void> {
    return new Promise((done) => {
      this.anim = { x0: this.cx, y0: this.cy, p0: this.ppm, x1: x, y1: y, p1: p, t: 0, dur: Math.max(0.01, seconds), done }
    })
  }

  flyToPoints(points: [number, number][], seconds: number): Promise<void> {
    const f = this.fit(points)
    return this.go(f.x, f.y, f.p, seconds)
  }

  /** その地点を、およそ span(m) の幅が見える大きさで映す */
  flyToPoint(x: number, y: number, span: number, seconds: number): Promise<void> {
    return this.go(x, y, Math.min(this.W, this.H - this.inset) / Math.max(40, span * 0.8), seconds)
  }

  flyAbove(x: number, y: number, span: number, seconds: number): Promise<void> {
    return this.flyToPoint(x, y, span, seconds)
  }

  // ---------------------------------------------------------------- 表示するもの
  setMode(mode: Mode) {
    this.mode = mode
    this.refreshTint()
  }

  /** 想定浸水深の色を、水位を重ねていないときも出すかどうか */
  setTint(on: boolean) {
    this.tintWanted = on
    this.refreshTint()
  }

  /** 想定の深さに対する割合（0〜1）。0 は水位を重ねていない */
  setWaterLevel(level: number) {
    this.level = level
    this.refreshTint()
  }

  /** 時間ごとの浸水（区分の番号）。null でやめる */
  setRanks(ranks: Uint8Array | null, _floor: number[]) {
    this.ranks = ranks
    this.refreshTint()
  }

  private refreshTint() {
    const g = this.data.meta.grid
    const ctx = this.tintCv.getContext('2d')!
    const img = ctx.createImageData(g.nx, g.ny)
    const d = this.mode === 'flood' || this.mode === 'surge' ? this.data.depth[this.mode] : this.mode === 'quake' ? this.data.depth.tsunami : null
    this.tintOn = false
    if (this.ranks) {
      const cols = RANK_COLORS.map(rgb)
      for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
        const r = this.ranks[j * g.nx + i]
        if (!r) continue
        const o = ((g.ny - 1 - j) * g.nx + i) * 4
        const c = cols[Math.min(r, cols.length - 1)]
        img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2]; img.data[o + 3] = 215
      }
      this.tintOn = true
    } else if (d && (this.tintWanted || this.level > 0)) {
      const lv = this.level > 0 ? this.level : 1
      const cols = DEPTH_BANDS.map((b) => rgb(b.color))
      for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
        const v = d[j * g.nx + i]
        if (v === NO_DEPTH) continue
        const m = (v / 100) * lv
        if (m < 0.01) continue
        const o = ((g.ny - 1 - j) * g.nx + i) * 4
        const c = cols[DEPTH_BANDS.findIndex((b) => m < b.max)]
        img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2]; img.data[o + 3] = 215
      }
      this.tintOn = true
    }
    ctx.putImageData(img, 0, 0)
    this.dirty = true
  }

  setHome(x: number, y: number) {
    this.home = { x, y }
    this.dirty = true
  }

  showHome(on: boolean) {
    this.homeOn = on
    this.dirty = true
  }

  setShelters(all: Shelter[], _mode: Mode, highlighted: Shelter[], selected: Shelter | null) {
    this.shelters = all.map((s) => ({ s, rank: s === selected ? 2 : highlighted.includes(s) ? 1 : 0 }))
    this.shelters.sort((a, b) => a.rank - b.rank)
    this.dirty = true
  }

  setPlaces(list: { x: number; y: number; text: string; kind: PlaceKind }[]) {
    this.places = list
    this.dirty = true
  }

  setSigns(list: { x: number; y: number; text: string; kind: 'signal' | 'street' | 'turn' }[]) {
    this.signs = list
    this.dirty = true
  }

  setRoute(legs: Leg[] | null, _mode: Mode) {
    this.route = legs ? legs.map((l) => l.pts) : []
    this.dirty = true
  }

  /** 歩いている位置の印 */
  placeAvatar(x: number, y: number, heading: number, _moving = false, _dt = 0, _pace = 1) {
    if (!this.avatar || this.avatar.x !== x || this.avatar.y !== y || this.avatar.heading !== heading) this.dirty = true
    this.avatar = { x, y, heading }
  }

  hideAvatar() {
    this.avatar = null
    this.dirty = true
  }

  setCameraMode(m: CameraMode) {
    this.cameraMode = m
    this.dirty = true
  }

  // ---------------------------------------------------------------- 描く
  render(dt = 0.016) {
    if (this.anim) {
      const a = this.anim
      a.t = Math.min(1, a.t + dt / a.dur)
      const e = a.t < 0.5 ? 2 * a.t * a.t : 1 - Math.pow(-2 * a.t + 2, 2) / 2
      this.cx = a.x0 + (a.x1 - a.x0) * e
      this.cy = a.y0 + (a.y1 - a.y0) * e
      this.ppm = Math.exp(Math.log(a.p0) + (Math.log(a.p1) - Math.log(a.p0)) * e)
      this.dirty = true
      if (a.t >= 1) {
        this.anim = null
        a.done()
      }
    } else if (this.cameraMode === 'bird' && this.avatar) {
      const k = Math.min(1, dt * 4)
      const nx = this.cx + (this.avatar.x - this.cx) * k, ny = this.cy + (this.avatar.y - this.cy) * k
      const target = Math.max(this.ppm, WALK_PPM)
      const np = this.ppm + (target - this.ppm) * Math.min(1, dt * 2.5)
      if (Math.abs(nx - this.cx) + Math.abs(ny - this.cy) > 0.01 || Math.abs(np - this.ppm) > 0.001) this.dirty = true
      this.cx = nx
      this.cy = ny
      this.ppm = np
    }
    if (!this.dirty) return
    this.dirty = false
    this.draw()
  }

  private draw() {
    const c = this.ctx, p = this.ppm
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    c.fillStyle = '#f1eee8'
    c.fillRect(0, 0, this.W, this.H)
    const vx0 = this.cx - this.midX / p, vx1 = this.cx + (this.W - this.midX) / p
    const vy1 = this.cy + this.midY / p, vy0 = this.cy - (this.H - this.midY) / p
    const seen = (o: { x0: number; x1: number; y0: number; y1: number }) => o.x1 >= vx0 && o.x0 <= vx1 && o.y1 >= vy0 && o.y0 <= vy1
    const path = (pts: number[], close = false) => {
      c.moveTo(this.sx(pts[0]), this.sy(pts[1]))
      for (let k = 2; k < pts.length; k += 2) c.lineTo(this.sx(pts[k]), this.sy(pts[k + 1]))
      if (close) c.closePath()
    }

    // 水部
    c.fillStyle = '#a9cdee'
    c.beginPath()
    for (const w of this.waters) if (seen(w)) path(w.p, true)
    c.fill()

    // 道路。細い道は、拡大したときだけ
    const minW = p < 0.25 ? 9 : p < 0.6 ? 5 : p < 1.1 ? 3.5 : 0
    const vis = this.roads.filter((r) => r.w >= minW && seen(r))
    c.lineCap = 'round'
    c.lineJoin = 'round'
    let w = -1
    const stroke = (casing: boolean) => {
      w = -1
      for (const r of vis) {
        if (r.w !== w) {
          if (w >= 0) c.stroke()
          w = r.w
          c.beginPath()
          const px = Math.max(casing ? 0 : 1, r.w * p)
          c.lineWidth = casing ? px + 2 : px
          c.strokeStyle = casing ? '#d6d0c6' : r.w <= 2 ? '#e6e0d5' : '#ffffff'
        }
        if (casing && r.w * p < 3) continue
        path(r.pts)
      }
      if (w >= 0) c.stroke()
    }
    if (p > 0.5) stroke(true)
    stroke(false)

    // 想定浸水深の色
    if (this.tintOn) {
      const g = this.data.meta.grid
      c.globalAlpha = 0.72
      c.imageSmoothingEnabled = p < 1.2
      c.drawImage(this.tintCv, this.sx(g.x0 - g.size / 2), this.sy(g.y0 + (g.ny - 0.5) * g.size), g.nx * g.size * p, g.ny * g.size * p)
      c.globalAlpha = 1
    }

    // 建物の外形
    if (p > 0.22) {
      c.fillStyle = this.tintOn ? 'rgba(226,220,209,0.78)' : '#e2dcd1'
      c.beginPath()
      for (const b of this.buildings) if (seen(b)) path(b.p, true)
      c.fill()
      if (p > 0.9) {
        c.strokeStyle = '#cbc3b5'
        c.lineWidth = 1
        c.stroke()
      }
    }

    // 経路
    if (this.route.length) {
      const all: number[] = []
      for (const leg of this.route) for (const q of leg) all.push(q[0], q[1])
      c.beginPath()
      path(all)
      c.strokeStyle = '#ffffff'
      c.lineWidth = 11
      c.stroke()
      c.strokeStyle = '#2563eb'
      c.lineWidth = 7
      c.stroke()
    }

    // ---- 印と名前。重なるものは後から置かない
    const taken: [number, number, number, number][] = []
    const free = (x: number, y: number, hw: number, hh: number) => !taken.some((q) => Math.abs(q[0] - x) < q[2] + hw && Math.abs(q[1] - y) < q[3] + hh)
    const inView = (x: number, y: number) => x > -40 && x < this.W + 40 && y > -20 && y < this.H + 20
    const text = (t: string, x: number, y: number, size: number, color: string, opt: { weight?: number; italic?: boolean; force?: boolean } = {}) => {
      c.font = `${opt.italic ? 'italic ' : ''}${opt.weight ?? 600} ${size}px ${FONT}`
      const hw = c.measureText(t).width / 2 + 4, hh = size / 2 + 3
      if (!inView(x, y) || (!opt.force && !free(x, y, hw, hh))) return false
      taken.push([x, y, hw, hh])
      c.textAlign = 'center'
      c.textBaseline = 'middle'
      c.lineWidth = 3.5
      c.strokeStyle = 'rgba(255,255,255,0.92)'
      c.strokeText(t, x, y)
      c.fillStyle = color
      c.fillText(t, x, y)
      return true
    }
    const plate = (t: string, x: number, y: number, bg: string, fg: string, size = 12) => {
      c.font = `700 ${size}px ${FONT}`
      const tw = c.measureText(t).width, hw = tw / 2 + 8, hh = size / 2 + 5
      if (!inView(x, y) || !free(x, y, hw, hh)) return
      taken.push([x, y, hw, hh])
      c.fillStyle = bg
      c.beginPath()
      c.roundRect(x - hw, y - hh, hw * 2, hh * 2, hh)
      c.fill()
      c.strokeStyle = '#ffffff'
      c.lineWidth = 1.5
      c.stroke()
      c.fillStyle = fg
      c.textAlign = 'center'
      c.textBaseline = 'middle'
      c.fillText(t, x, y + 0.5)
    }
    const dot = (x: number, y: number, r: number, fill: string, ring = 2.5) => {
      c.beginPath()
      c.arc(x, y, r, 0, Math.PI * 2)
      c.fillStyle = fill
      c.fill()
      c.strokeStyle = '#ffffff'
      c.lineWidth = ring
      c.stroke()
    }

    // 避難場所
    for (const { s, rank } of this.shelters) {
      const x = this.sx(s.x), y = this.sy(s.y)
      if (!inView(x, y)) continue
      if (rank === 0) {
        if (p > 0.12) dot(x, y, p > 0.6 ? 5 : 3.5, '#7fa88f', 1.5)
      } else dot(x, y, rank === 2 ? 11 : 7.5, rank === 2 ? '#15803d' : '#4d9b6c')
    }
    // 自宅
    if (this.home && this.homeOn) dot(this.sx(this.home.x), this.sy(this.home.y), 8, '#0f172a', 3)
    // 曲がる地点
    for (const s of this.signs) if (s.kind === 'turn') dot(this.sx(s.x), this.sy(s.y), 5, '#ffffff', 0), (c.strokeStyle = '#2563eb'), (c.lineWidth = 3), c.stroke()
    // 歩いている位置
    if (this.avatar) {
      const x = this.sx(this.avatar.x), y = this.sy(this.avatar.y)
      c.beginPath()
      c.arc(x, y, 22, 0, Math.PI * 2)
      c.fillStyle = 'rgba(37,99,235,0.18)'
      c.fill()
      // 進む向き
      const h = this.avatar.heading
      c.beginPath()
      c.moveTo(x + Math.sin(h) * 19, y - Math.cos(h) * 19)
      c.lineTo(x + Math.sin(h + 2.5) * 10, y - Math.cos(h + 2.5) * 10)
      c.lineTo(x + Math.sin(h - 2.5) * 10, y - Math.cos(h - 2.5) * 10)
      c.closePath()
      c.fillStyle = '#2563eb'
      c.fill()
      dot(x, y, 9, '#2563eb', 3.5)
      taken.push([x, y, 20, 20])
    }

    // 名前：選んだ避難場所 → 候補 → 曲がる向き → 交差点 → 駅 → 川 → 通り → 町 → 橋 → ほかの避難場所
    for (const { s, rank } of this.shelters) if (rank === 2) plate(s.name, this.sx(s.x), this.sy(s.y) - 26, '#15803d', '#ffffff', 13)
    if (this.home && this.homeOn && p > 0.3) text('自宅', this.sx(this.home.x), this.sy(this.home.y) - 19, 12, '#0f172a', { weight: 700 })
    for (const { s, rank } of this.shelters) if (rank === 1) text(s.name, this.sx(s.x), this.sy(s.y) - 17, 12, '#166534', { weight: 700 })
    if (p > 0.8) for (const s of this.signs) if (s.kind === 'turn') plate(s.text, this.sx(s.x), this.sy(s.y) - 17, '#f59e0b', '#1f1300', 11.5)
    if (p > 0.9) for (const s of this.signs) if (s.kind === 'signal') plate(s.text, this.sx(s.x), this.sy(s.y) + 16, '#1d4ed8', '#ffffff', 11)
    const place = (kind: PlaceKind) => this.places.filter((q) => q.kind === kind)
    if (p > 0.2) for (const q of place('station')) text(q.text, this.sx(q.x), this.sy(q.y), 12.5, '#1e293b', { weight: 700 })
    for (const q of place('water')) text(q.text, this.sx(q.x), this.sy(q.y), 12.5, '#2563a8', { italic: true })
    if (p > 0.9) {
      for (const s of this.signs) if (s.kind === 'street') text(s.text, this.sx(s.x), this.sy(s.y), 12, '#57534e')
      // 経路のまわり以外の通りの名前。太い道から、同じ名前は1回だけ
      const used = new Set(this.signs.filter((s) => s.kind === 'street').map((s) => s.text))
      for (let k = vis.length - 1, n = 0; k >= 0 && n < 14; k--) {
        const r = vis[k]
        if (!r.name || used.has(r.name) || r.w < 5) continue
        const m = Math.floor(r.pts.length / 4) * 2
        const x = this.sx((r.pts[m] + r.pts[m - 2 < 0 ? 0 : m - 2]) / 2), y = this.sy((r.pts[m + 1] + r.pts[m - 2 < 0 ? 1 : m - 1]) / 2)
        if (x < 30 || x > this.W - 30 || y < 90 || y > this.H - this.inset - 10) continue
        if (text(r.name, x, y, 11.5, '#78716c')) {
          used.add(r.name)
          n++
        }
      }
    }
    if (p > 0.12 && p < 1.3) for (const q of place('town')) text(q.text, this.sx(q.x), this.sy(q.y), 12.5, '#8a8172', { weight: 500 })
    if (p > 0.8) for (const q of place('bridge')) text(q.text, this.sx(q.x), this.sy(q.y), 11, '#64748b', { weight: 500 })
    if (p > 0.7) for (const { s, rank } of this.shelters) if (rank === 0) text(s.name, this.sx(s.x), this.sy(s.y) - 13, 11, '#3f6b52', { weight: 500 })
  }
}
