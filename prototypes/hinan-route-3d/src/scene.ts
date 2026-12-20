// 3D 表示。データの座標は東がx・北がy（m）。three.js では X=東, Y=高さ, Z=南 にする。
import * as THREE from 'three'
import { MapControls } from 'three/examples/jsm/controls/MapControls.js'
import type { AppData, Mode, Shelter } from './types'
import { NO_DEPTH } from './types'
import type { Leg } from './graph'
import { edgeDepth } from './graph'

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
const NEUTRAL = new THREE.Color('#e9e6df')
const NO_DATA = new THREE.Color('#c9c9c9')

export function depthColor(d: number | null): THREE.Color {
  if (d === null) return NO_DATA
  for (const b of DEPTH_BANDS) if (d < b.max) return new THREE.Color(b.color)
  return NO_DATA
}

const ROAD_WIDTH: Record<string, number> = {
  primary: 16, trunk: 16, secondary: 12, tertiary: 9, residential: 5.5, unclassified: 5.5,
  living_street: 4, service: 3.5, pedestrian: 4, footway: 2, path: 2, steps: 2, cycleway: 2, track: 3, unknown: 3,
}

export type CameraMode = 'free' | 'follow' | 'eye'

export class Scene3D {
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly camera: THREE.PerspectiveCamera
  readonly controls: MapControls
  private buildingMesh!: THREE.Mesh
  private buildingColors: Record<'neutral' | 'flood' | 'surge', THREE.BufferAttribute> = {} as never
  private waterMeshes: Partial<Record<'flood' | 'surge', THREE.Mesh>> = {}
  private waterUniform = { uLevel: { value: 0 } }
  private rankMesh: THREE.Mesh | null = null
  private timelineOn = false
  private routeGroup = new THREE.Group()
  private routeMat: THREE.MeshBasicMaterial | null = null
  private markerGroup = new THREE.Group()
  private homeMarker: THREE.Group
  readonly avatar: THREE.Group
  private labels: { el: HTMLElement; pos: THREE.Vector3 }[] = []
  private labelLayer: HTMLElement
  cameraMode: CameraMode = 'free'
  private hasHome = false
  private mode: Mode = 'flood'
  private ground: THREE.Mesh
  private needsRender = true

  constructor(private canvas: HTMLCanvasElement, private data: AppData, labelLayer: HTMLElement) {
    this.labelLayer = labelLayer
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.scene.background = new THREE.Color('#dfe9f1')
    this.scene.fog = new THREE.Fog('#dfe9f1', 1500, 7000)
    this.camera = new THREE.PerspectiveCamera(50, 1, 1, 12000)
    this.camera.position.set(300, 1500, 1700)
    this.controls = new MapControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.maxPolarAngle = Math.PI * 0.47
    this.controls.minDistance = 30
    this.controls.maxDistance = 6000
    this.controls.addEventListener('change', () => (this.needsRender = true))

    this.scene.add(new THREE.HemisphereLight('#ffffff', '#b9b4a8', 1.9))
    const sun = new THREE.DirectionalLight('#fff5e0', 1.6)
    sun.position.set(-600, 900, 400)
    this.scene.add(sun)

    const g = data.meta.grid
    const w = g.nx * g.size
    const h = g.ny * g.size
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(w + 3000, h + 3000), new THREE.MeshLambertMaterial({ color: '#f1eee8' }))
    this.ground.rotation.x = -Math.PI / 2
    this.ground.position.set(g.x0 + w / 2, -0.05, -(g.y0 + h / 2))
    this.scene.add(this.ground)

    this.buildWater()
    this.buildRoads()
    this.buildBuildings()
    this.scene.add(this.routeGroup, this.markerGroup)
    this.homeMarker = this.makeHome()
    this.homeMarker.visible = false
    this.scene.add(this.homeMarker)
    this.avatar = this.makeAvatar()
    this.avatar.visible = false
    this.scene.add(this.avatar)
    this.resize()
    window.addEventListener('resize', () => this.resize())
  }

  resize() {
    const r = this.canvas.parentElement!.getBoundingClientRect()
    this.renderer.setSize(r.width, r.height, false)
    this.camera.aspect = r.width / Math.max(1, r.height)
    this.camera.updateProjectionMatrix()
    this.needsRender = true
  }

  invalidate() {
    this.needsRender = true
  }

  // ---------------------------------------------------------------- 地物
  private buildBuildings() {
    const pos: number[] = []
    const nor: number[] = []
    const cols = { neutral: [] as number[], flood: [] as number[], surge: [] as number[] }
    const idx: number[] = []
    const c = new THREE.Color()
    for (const b of this.data.buildings) {
      const ring = b[6]
      const n = ring.length / 2
      const hgt = b[0] === null ? 0.3 : b[0] / 10 // 高さが無い建物は外形だけを地面に描く
      const shade = 0.93 + (Math.min(hgt, 120) / 120) * 0.07
      const cn = c.copy(NEUTRAL).multiplyScalar(shade).toArray()
      const cf = depthColor(b[1] === null ? null : b[1] / 100).toArray()
      const cs = depthColor(b[2] === null ? null : b[2] / 100).toArray()
      const push = (x: number, y: number, z: number, nx: number, ny: number, nz: number, k: number) => {
        pos.push(x, y, z)
        nor.push(nx, ny, nz)
        cols.neutral.push(cn[0] * k, cn[1] * k, cn[2] * k)
        cols.flood.push(cf[0] * k, cf[1] * k, cf[2] * k)
        cols.surge.push(cs[0] * k, cs[1] * k, cs[2] * k)
      }
      // 壁
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n
        const x0 = ring[i * 2] / 10, z0 = -ring[i * 2 + 1] / 10
        const x1 = ring[j * 2] / 10, z1 = -ring[j * 2 + 1] / 10
        const dx = x1 - x0, dz = z1 - z0
        const l = Math.hypot(dx, dz) || 1
        const nx = -dz / l, nz = dx / l
        const base = pos.length / 3
        push(x0, 0, z0, nx, 0, nz, 0.86)
        push(x1, 0, z1, nx, 0, nz, 0.86)
        push(x1, hgt, z1, nx, 0, nz, 0.97)
        push(x0, hgt, z0, nx, 0, nz, 0.97)
        idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
      }
      // 屋根
      const contour: THREE.Vector2[] = []
      for (let i = 0; i < n; i++) contour.push(new THREE.Vector2(ring[i * 2] / 10, ring[i * 2 + 1] / 10))
      const base = pos.length / 3
      for (const p of contour) push(p.x, hgt, -p.y, 0, 1, 0, 1)
      for (const t of THREE.ShapeUtils.triangulateShape(contour, [])) idx.push(base + t[0], base + t[1], base + t[2])
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3))
    for (const k of ['neutral', 'flood', 'surge'] as const) this.buildingColors[k] = new THREE.Float32BufferAttribute(cols[k], 3)
    geo.setAttribute('color', this.buildingColors.neutral)
    geo.setIndex(idx)
    this.buildingMesh = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true }))
    this.scene.add(this.buildingMesh)
  }

  private buildRoads() {
    const { nodes, edges } = this.data.roads
    const cls = this.data.meta.roadClasses
    const pos: number[] = []
    const col: number[] = []
    const road = new THREE.Color('#ffffff')
    const bridge = new THREE.Color('#d9c7a3')
    for (const e of edges) {
      const pts: [number, number][] = [nodes[e[0]]]
      for (let i = 0; i < e[10].length; i += 2) pts.push([e[10][i], e[10][i + 1]])
      pts.push(nodes[e[1]])
      const hw = (ROAD_WIDTH[cls[e[3]]] ?? 3) / 2
      const c = e[4] ? bridge : road
      const y = e[4] ? 0.25 : 0.1
      for (let i = 0; i < pts.length - 1; i++) {
        const [ax, ay] = pts[i], [bx, by] = pts[i + 1]
        const l = Math.hypot(bx - ax, by - ay)
        if (l < 0.01) continue
        const px = (-(by - ay) / l) * hw, py = ((bx - ax) / l) * hw
        const v = [ax + px, ay + py, ax - px, ay - py, bx - px, by - py, ax + px, ay + py, bx - px, by - py, bx + px, by + py]
        for (let k = 0; k < 12; k += 2) {
          pos.push(v[k], y, -v[k + 1])
          col.push(c.r, c.g, c.b)
        }
      }
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3))
    this.scene.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide })))
  }

  private buildWater() {
    // 川・運河（平常時の水面）
    const mat = new THREE.MeshBasicMaterial({ color: '#a8cbe6', side: THREE.DoubleSide })
    for (const w of this.data.water) {
      const shape = new THREE.Shape()
      for (let i = 0; i < w.p.length; i += 2) {
        if (i === 0) shape.moveTo(w.p[i], w.p[i + 1])
        else shape.lineTo(w.p[i], w.p[i + 1])
      }
      const m = new THREE.Mesh(new THREE.ShapeGeometry(shape), mat)
      m.rotation.x = -Math.PI / 2
      m.position.y = 0.02
      this.scene.add(m)
    }
  }

  /** 想定浸水深のグリッドから水面のメッシュを作る。データの無いマスには水面を張らない */
  private waterMesh(kind: 'flood' | 'surge'): THREE.Mesh {
    const cached = this.waterMeshes[kind]
    if (cached) return cached
    const g = this.data.meta.grid
    const d = this.data.depth[kind]
    const pos = new Float32Array(g.nx * g.ny * 3)
    const dep = new Float32Array(g.nx * g.ny)
    for (let j = 0; j < g.ny; j++) {
      for (let i = 0; i < g.nx; i++) {
        const k = j * g.nx + i
        pos[k * 3] = g.x0 + i * g.size
        pos[k * 3 + 2] = -(g.y0 + j * g.size)
        dep[k] = d[k] === NO_DEPTH ? -1 : d[k] / 100
      }
    }
    const idx: number[] = []
    for (let j = 0; j < g.ny - 1; j++) {
      for (let i = 0; i < g.nx - 1; i++) {
        const a = j * g.nx + i, b = a + 1, c = a + g.nx, e = c + 1
        if (dep[a] < 0 || dep[b] < 0 || dep[c] < 0 || dep[e] < 0) continue
        if (dep[a] + dep[b] + dep[c] + dep[e] <= 0) continue
        idx.push(a, b, c, b, e, c)
      }
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    geo.setAttribute('depth', new THREE.BufferAttribute(dep, 1))
    geo.setIndex(idx)
    const mat = new THREE.ShaderMaterial({
      uniforms: this.waterUniform,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      vertexShader: `
        attribute float depth;
        uniform float uLevel;
        varying float vD;
        void main() {
          vD = depth * uLevel;
          vec3 p = position;
          p.y = vD;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }`,
      fragmentShader: `
        varying float vD;
        void main() {
          if (vD < 0.03) discard;
          float t = clamp(vD / 5.0, 0.0, 1.0);
          vec3 shallow = vec3(0.42, 0.66, 0.86);
          vec3 deep = vec3(0.10, 0.30, 0.58);
          gl_FragColor = vec4(mix(shallow, deep, t), 0.5 + 0.3 * t);
        }`,
    })
    const m = new THREE.Mesh(geo, mat)
    m.frustumCulled = false
    m.renderOrder = 5
    m.visible = false
    this.scene.add(m)
    this.waterMeshes[kind] = m
    return m
  }

  private makeHome(): THREE.Group {
    const g = new THREE.Group()
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 1.2, 60, 8), new THREE.MeshBasicMaterial({ color: '#1a56b0' }))
    pole.position.y = 30
    const top = new THREE.Mesh(new THREE.SphereGeometry(7, 16, 12), new THREE.MeshBasicMaterial({ color: '#1a56b0' }))
    top.position.y = 64
    g.add(pole, top)
    return g
  }

  private makeAvatar(): THREE.Group {
    // 身長 1.7m の人型。浸水深との比較に使う
    const g = new THREE.Group()
    const mat = new THREE.MeshLambertMaterial({ color: '#e8590c' })
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.22, 0.75, 4, 10), mat)
    body.position.y = 0.95
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.14, 12, 10), mat)
    head.position.y = 1.56
    const legs = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.12, 0.55, 8), mat)
    legs.position.y = 0.28
    g.add(body, head, legs)
    // 遠くからでも位置が分かるようにする目印
    const beacon = new THREE.Mesh(
      new THREE.ConeGeometry(1.4, 3.2, 12),
      new THREE.MeshBasicMaterial({ color: '#e8590c', transparent: true, opacity: 0.9 }),
    )
    beacon.rotation.x = Math.PI
    beacon.position.y = 6
    beacon.name = 'beacon'
    g.add(beacon)
    return g
  }

  // ---------------------------------------------------------------- 表示の切り替え
  setMode(mode: Mode) {
    this.mode = mode
    const key = !this.timelineOn && (mode === 'flood' || mode === 'surge') ? mode : 'neutral'
    this.buildingMesh.geometry.setAttribute('color', this.buildingColors[key])
    for (const k of ['flood', 'surge'] as const) {
      const m = this.waterMeshes[k]
      if (m) m.visible = false
    }
    if (!this.timelineOn && (mode === 'flood' || mode === 'surge')) this.waterMesh(mode).visible = this.waterUniform.uLevel.value > 0
    this.needsRender = true
  }

  /** 水位。0=水なし, 1=想定されている最大の浸水深 */
  setWaterLevel(level: number) {
    this.waterUniform.uLevel.value = level
    if (!this.timelineOn && (this.mode === 'flood' || this.mode === 'surge')) this.waterMesh(this.mode).visible = level > 0
    this.needsRender = true
  }

  /**
   * 時刻ごとの浸水深の区分を水面として描く（浸水ナビ）。null で消す。
   * 区分には深さの幅しかないので、水面は各区分の下限の高さに描く。
   */
  setRanks(ranks: Uint8Array | null, floor: number[]) {
    if (!ranks) {
      if (this.rankMesh) this.rankMesh.visible = false
      if (this.timelineOn) {
        this.timelineOn = false
        this.setMode(this.mode)
      }
      this.needsRender = true
      return
    }
    const g = this.data.meta.grid
    if (!this.rankMesh) {
      const n = g.nx * g.ny
      const pos = new Float32Array(n * 3)
      for (let j = 0; j < g.ny; j++) {
        for (let i = 0; i < g.nx; i++) {
          const k = j * g.nx + i
          pos[k * 3] = g.x0 + i * g.size
          pos[k * 3 + 2] = -(g.y0 + j * g.size)
        }
      }
      const idx: number[] = []
      for (let j = 0; j < g.ny - 1; j++) {
        for (let i = 0; i < g.nx - 1; i++) {
          const a = j * g.nx + i
          idx.push(a, a + 1, a + g.nx, a + 1, a + g.nx + 1, a + g.nx)
        }
      }
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
      geo.setAttribute('wet', new THREE.BufferAttribute(new Float32Array(n), 1))
      geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3))
      geo.setIndex(idx)
      const mat = new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        vertexShader: `
          attribute float wet;
          attribute vec3 color;
          varying float vWet;
          varying vec3 vColor;
          void main() {
            vWet = wet;
            vColor = color;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }`,
        fragmentShader: `
          varying float vWet;
          varying vec3 vColor;
          void main() {
            if (vWet < 0.5) discard;
            gl_FragColor = vec4(vColor, 0.62);
          }`,
      })
      this.rankMesh = new THREE.Mesh(geo, mat)
      this.rankMesh.frustumCulled = false
      this.rankMesh.renderOrder = 5
      this.scene.add(this.rankMesh)
    }
    const geo = this.rankMesh.geometry
    const pos = geo.getAttribute('position') as THREE.BufferAttribute
    const wet = geo.getAttribute('wet') as THREE.BufferAttribute
    const col = geo.getAttribute('color') as THREE.BufferAttribute
    const palette = RANK_COLORS.map((c) => new THREE.Color(c))
    for (let k = 0; k < ranks.length; k++) {
      const r = ranks[k]
      pos.setY(k, r === 0 ? 0 : Math.max(0.15, floor[r]))
      wet.setX(k, r === 0 ? 0 : 1)
      const c = palette[r]
      col.setXYZ(k, c.r, c.g, c.b)
    }
    pos.needsUpdate = wet.needsUpdate = col.needsUpdate = true
    this.rankMesh.visible = true
    if (!this.timelineOn) {
      this.timelineOn = true
      this.setMode(this.mode)
    }
    this.needsRender = true
  }

  setHome(x: number, y: number) {
    this.homeMarker.position.set(x, 0, -y)
    this.hasHome = true
    this.homeMarker.visible = this.cameraMode === 'free'
    this.needsRender = true
  }

  setShelters(all: Shelter[], mode: Mode, highlighted: Shelter[], selected: Shelter | null) {
    this.markerGroup.clear()
    for (const l of this.labels) l.el.remove()
    this.labels = []
    const on = new THREE.MeshBasicMaterial({ color: '#1f8a4c' })
    const off = new THREE.MeshBasicMaterial({ color: '#9aa39d' })
    const geo = new THREE.CylinderGeometry(9, 9, 3, 6)
    for (const s of all) {
      const ok = s.kinds.includes(mode)
      const hi = highlighted.includes(s)
      const m = new THREE.Mesh(geo, ok ? on : off)
      m.position.set(s.x, hi ? 90 : 60, -s.y)
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.8, 0.8, hi ? 90 : 60, 6), ok ? on : off)
      pole.position.set(s.x, (hi ? 90 : 60) / 2, -s.y)
      this.markerGroup.add(m, pole)
      if (hi) {
        const el = document.createElement('div')
        el.className = 'label' + (s === selected ? ' selected' : '')
        el.textContent = s.name
        this.labelLayer.appendChild(el)
        this.labels.push({ el, pos: new THREE.Vector3(s.x, 96, -s.y) })
      }
    }
    this.needsRender = true
  }

  /** 経路を描く。注意点のある区間は色を変える */
  setRoute(legs: Leg[] | null, mode: Mode) {
    this.routeGroup.clear()
    if (!legs) {
      this.needsRender = true
      return
    }
    const pos: number[] = []
    const col: number[] = []
    const base = new THREE.Color('#1565c0')
    const warn = new THREE.Color('#d32f2f')
    const mid = new THREE.Color('#ef6c00')
    const off = new THREE.Color('#6b7785')
    for (const leg of legs) {
      let c = base
      if (!leg.edge) c = off
      else {
        const d = edgeDepth(leg.edge, mode)
        if (leg.edge[4] || leg.edge[5]) c = mid
        if (d !== null && d >= 0.5) c = d >= 3 ? warn : mid
      }
      const hw = 2.2
      for (let i = 0; i < leg.pts.length - 1; i++) {
        const [ax, ay] = leg.pts[i], [bx, by] = leg.pts[i + 1]
        const l = Math.hypot(bx - ax, by - ay)
        if (l < 0.01) continue
        const px = (-(by - ay) / l) * hw, py = ((bx - ax) / l) * hw
        const v = [ax + px, ay + py, ax - px, ay - py, bx - px, by - py, ax + px, ay + py, bx - px, by - py, bx + px, by + py]
        for (let k = 0; k < 12; k += 2) {
          pos.push(v[k], 0.6, -v[k + 1])
          col.push(c.r, c.g, c.b)
        }
      }
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3))
    // 上から見るときは建物ごしにも経路が見えるようにし、歩く視点では建物に隠れるようにする
    this.routeMat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, depthTest: this.cameraMode !== 'free', transparent: true, opacity: 0.92 })
    const m = new THREE.Mesh(geo, this.routeMat)
    m.renderOrder = 10
    this.routeGroup.add(m)
    this.needsRender = true
  }

  /** 範囲がおさまるように上から見る */
  frame(points: [number, number][]) {
    const box = new THREE.Box2()
    for (const p of points) box.expandByPoint(new THREE.Vector2(p[0], -p[1]))
    const c = box.getCenter(new THREE.Vector2())
    const size = Math.max(box.getSize(new THREE.Vector2()).length(), 250)
    this.controls.target.set(c.x, 0, c.y)
    this.camera.position.set(c.x - size * 0.15, size * 0.95, c.y + size * 0.75)
    this.controls.update()
    this.needsRender = true
  }

  /** 画面上の点から地面の座標を得る */
  pick(clientX: number, clientY: number): { x: number; y: number } | null {
    const r = this.canvas.getBoundingClientRect()
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1)
    const ray = new THREE.Raycaster()
    ray.setFromCamera(ndc, this.camera)
    const hit = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3())
    return hit ? { x: hit.x, y: -hit.z } : null
  }

  /** 視点の高さ(m)。「目線」のとき水面より下かどうかの判定に使う */
  get eyeHeight() {
    return this.camera.position.y
  }

  /** 歩く人を置き、カメラを追従させる */
  placeAvatar(x: number, y: number, heading: number) {
    this.avatar.visible = true
    this.avatar.position.set(x, 0, -y)
    this.avatar.rotation.y = -heading + Math.PI
    const beacon = this.avatar.getObjectByName('beacon')!
    beacon.visible = this.cameraMode === 'free'
    beacon.scale.setScalar(this.cameraMode === 'free' ? 6 : 1)
    if (this.cameraMode !== 'free') {
      const fx = Math.sin(heading), fz = -Math.cos(heading)
      const back = this.cameraMode === 'follow' ? 16 : 4.2
      const up = this.cameraMode === 'follow' ? 9 : 2.1
      const want = new THREE.Vector3(x - fx * back, up, -y - fz * back)
      this.camera.position.lerp(want, 0.12)
      const look = new THREE.Vector3(x + fx * 10, 1.2, -y + fz * 10)
      this.controls.target.lerp(look, 0.2)
      this.camera.lookAt(this.controls.target)
    }
    this.needsRender = true
  }

  setCameraMode(m: CameraMode) {
    const was = this.cameraMode
    this.cameraMode = m
    this.controls.enabled = m === 'free'
    this.homeMarker.visible = m === 'free' && this.hasHome
    this.markerGroup.visible = m === 'free'
    if (this.routeMat) this.routeMat.depthTest = m !== 'free'
    if (m === 'free' && was !== 'free' && this.avatar.visible) {
      // 歩く視点から戻るときは、歩いている人の上空へ引く
      const a = this.avatar.position
      this.controls.target.set(a.x, 0, a.z)
      this.camera.position.set(a.x - 70, 190, a.z + 150)
      this.controls.update()
    }
    this.needsRender = true
  }

  hideAvatar() {
    this.avatar.visible = false
    this.needsRender = true
  }

  render() {
    if (this.cameraMode === 'free') this.controls.update()
    if (!this.needsRender) return
    this.needsRender = false
    this.renderer.render(this.scene, this.camera)
    const r = this.canvas.getBoundingClientRect()
    for (const l of this.labels) {
      const p = l.pos.clone().project(this.camera)
      const show = p.z < 1 && Math.abs(p.x) < 1.1 && Math.abs(p.y) < 1.1
      l.el.style.display = show ? '' : 'none'
      if (show) l.el.style.transform = `translate(-50%,-100%) translate(${((p.x + 1) / 2) * r.width}px,${((1 - p.y) / 2) * r.height}px)`
    }
  }
}
