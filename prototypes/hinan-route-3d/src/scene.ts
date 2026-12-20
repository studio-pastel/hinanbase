// 3D 表示。データの座標は東がx・北がy（m）。three.js では X=東, Y=高さ, Z=南 にする。
import * as THREE from 'three'
import { MapControls } from 'three/examples/jsm/controls/MapControls.js'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'
import type { AppData, Mode, Shelter } from './types'
import { NO_DEPTH } from './types'
import type { Leg } from './graph'
import { edgeDepth } from './graph'
import { Human } from './human'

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
const NO_DATA = new THREE.Color('#bdbdbd')

export function depthColor(d: number | null): THREE.Color {
  if (d === null) return NO_DATA
  for (const b of DEPTH_BANDS) if (d < b.max) return new THREE.Color(b.color)
  return NO_DATA
}

const ROAD_WIDTH: Record<string, number> = {
  primary: 16, trunk: 16, secondary: 12, tertiary: 9, residential: 5.5, unclassified: 5.5,
  living_street: 4, service: 3.5, pedestrian: 4, footway: 2, path: 2, steps: 2, cycleway: 2, track: 3, unknown: 3,
}
// 外壁の色。実際の建物の色のデータは無いので、建物ごとに決まった順で割り当てる見た目上の色
const WALL_TONES = ['#d9d4c8', '#cfc8bb', '#e2ded6', '#bfc3c4', '#c9b8a3', '#d6cdbf', '#b9b3aa', '#dcd9d2', '#c4a994', '#aab2b8']
const HORIZON = '#cfe0ee'
type ColorKey = 'neutral' | 'flood' | 'surge'

export type CameraMode = 'free' | 'bird' | 'follow'

function hash(i: number): number {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453
  return x - Math.floor(x)
}

export type PlaceKind = 'station' | 'bridge' | 'water' | 'town'

export class Scene3D {
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly camera: THREE.PerspectiveCamera
  readonly controls: MapControls
  private sun: THREE.DirectionalLight
  private shadowFocus = new THREE.Vector3(1e9, 0, 0)
  private shadowHalf = 0
  /** 箱の建物（LOD1）。外壁写真つきのタイルごとにまとめ、タイルを読み込んだら隠す */
  private lod1: { mesh: THREE.Mesh; tile: number; wall: boolean; cols: Record<ColorKey, THREE.BufferAttribute> }[] = []
  private tiles: { state: 'none' | 'loading' | 'ready'; obj: THREE.Object3D | null }[] = []
  private tileLoader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)
  private tileClock = 0
  private streetTiles: { state: 'none' | 'loading' | 'ready'; obj: THREE.Object3D | null }[] = []
  private streetMat = new THREE.MeshLambertMaterial({ vertexColors: true })
  /** 水面の高さ(0.1m単位)。建物の壁に水の線を描くのに使う */
  private wetData!: Uint8Array<ArrayBuffer>
  private wetTex!: THREE.DataTexture
  private wetUniforms!: { uWet: { value: THREE.Texture }; uGrid: { value: THREE.Vector4 } }
  private ranks: Uint8Array | null = null
  private rankFloor: number[] = []
  private gauge!: THREE.Group
  private gaugeMark!: THREE.Group
  private gaugeLabel!: THREE.Sprite
  private gaugeText = ''
  private roadMesh!: THREE.Mesh
  private waterMeshes: Partial<Record<'flood' | 'surge', THREE.Mesh>> = {}
  private waterUniform = { uLevel: { value: 0 }, uTime: { value: 0 }, uFog: { value: new THREE.Color(HORIZON) } }
  private rankMesh: THREE.Mesh | null = null
  private timelineOn = false
  private tint = false
  private routeGroup = new THREE.Group()
  private routeMat: THREE.MeshBasicMaterial | null = null
  private markerGroup = new THREE.Group()
  private homeMarker: THREE.Group
  private human = new Human()
  private labels: { el: HTMLElement; pos: THREE.Vector3 }[] = []
  cameraMode: CameraMode = 'free'
  /** 上から街を見わたす視点か（自由に動かす視点と、斜め上から追う視点） */
  private get overview() {
    return this.cameraMode === 'free' || this.cameraMode === 'bird'
  }
  private signs: { el: HTMLElement; pos: THREE.Vector3; hw: number }[] = []
  private places: { el: HTMLElement; pos: THREE.Vector3; kind: PlaceKind; hw: number }[] = []
  private birdBearing: number | null = null
  private puck = (() => {
    const g = new THREE.Group()
    const disc = new THREE.Mesh(new THREE.CircleGeometry(10, 48), new THREE.MeshBasicMaterial({ color: '#2563eb', transparent: true, opacity: 0.28, depthTest: false }))
    const ring = new THREE.Mesh(new THREE.RingGeometry(10, 12, 48), new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.95, depthTest: false }))
    for (const m of [disc, ring]) {
      m.rotation.x = -Math.PI / 2
      m.renderOrder = 8
      g.add(m)
    }
    g.visible = false
    return g
  })()
  private hasHome = false
  private mode: Mode = 'flood'
  private needsRender = true
  private fly: { from: THREE.Vector3; to: THREE.Vector3; t0: THREE.Vector3; t1: THREE.Vector3; t: number; dur: number; done: () => void } | null = null
  private mobile = matchMedia('(max-width: 899px)').matches || navigator.maxTouchPoints > 1

  constructor(private canvas: HTMLCanvasElement, private data: AppData, private labelLayer: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap
    this.renderer.shadowMap.autoUpdate = false
    this.scene.fog = new THREE.Fog(HORIZON, 900, 6500)
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.3, 14000)
    this.camera.position.set(300, 1500, 1700)
    this.controls = new MapControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.maxPolarAngle = Math.PI * 0.47
    this.controls.minDistance = 25
    this.controls.maxDistance = 6000
    this.controls.addEventListener('change', () => (this.needsRender = true))

    this.buildSky()
    this.scene.add(new THREE.HemisphereLight('#dfeaf5', '#8f8776', 1.15))
    this.sun = new THREE.DirectionalLight('#fff1d8', 2.7)
    this.sun.castShadow = true
    this.sun.shadow.mapSize.set(this.mobile ? 1024 : 2048, this.mobile ? 1024 : 2048)
    this.sun.shadow.bias = -0.0006
    this.sun.shadow.normalBias = 0.6
    this.scene.add(this.sun, this.sun.target)

    this.buildWet()
    this.buildGround()
    this.buildRoads()
    this.buildBuildings()
    this.buildGauge()
    this.human.onReady = () => (this.needsRender = true)
    this.scene.add(this.routeGroup, this.markerGroup)
    this.homeMarker = this.makeHome()
    this.homeMarker.visible = false
    this.scene.add(this.homeMarker)
    this.human.group.visible = false
    this.scene.add(this.human.group, this.puck)
    this.resize()
    window.addEventListener('resize', () => this.resize())
  }

  resize() {
    const r = this.canvas.parentElement!.getBoundingClientRect()
    this.renderer.setSize(r.width, r.height, false)
    this.camera.aspect = r.width / Math.max(1, r.height)
    // 画面の下に案内が重なるときは、その分だけ絵を上へずらす
    if (this.inset > 0 && r.height > 0) this.camera.setViewOffset(r.width, r.height, 0, Math.min(this.inset, r.height * 0.5) / 2, r.width, r.height)
    else this.camera.clearViewOffset()
    this.camera.updateProjectionMatrix()
    this.needsRender = true
  }

  private inset = 0

  /** 画面の下側で、案内などに隠れている高さ(px) */
  setBottomInset(px: number) {
    if (Math.abs(px - this.inset) < 2) return
    this.inset = px
    this.resize()
  }

  invalidate() {
    this.needsRender = true
  }

  // ---------------------------------------------------------------- 地物
  private buildSky() {
    const geo = new THREE.SphereGeometry(9000, 24, 12)
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: { top: { value: new THREE.Color('#5d9bd6') }, horizon: { value: new THREE.Color(HORIZON) } },
      vertexShader: 'varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: `uniform vec3 top; uniform vec3 horizon; varying vec3 vP;
        void main(){ float h = clamp(normalize(vP).y, 0.0, 1.0); gl_FragColor = vec4(mix(horizon, top, pow(h, 0.55)), 1.0); }`,
    })
    const sky = new THREE.Mesh(geo, mat)
    sky.renderOrder = -40
    sky.frustumCulled = false
    this.scene.add(sky)
    this.scene.background = new THREE.Color(HORIZON)
  }

  /** 地面。航空写真を貼る。写真の範囲の外は水面の色の板 */
  private buildGround() {
    const g = this.data.meta.grid
    const w = g.nx * g.size
    const h = g.ny * g.size
    const base = new THREE.Mesh(new THREE.PlaneGeometry(w + 60000, h + 60000), new THREE.MeshLambertMaterial({ color: '#8fa3ad' }))
    base.rotation.x = -Math.PI / 2
    base.position.set(g.x0 + w / 2, -0.3, -(g.y0 + h / 2))
    // 地面の板は重なっているので、奥行きで比べずに下から順に描く（遠くで縞にならないように）
    const flat = (m: THREE.Mesh, order: number) => {
      const mat = m.material as THREE.Material
      mat.depthWrite = false
      mat.depthTest = false
      m.renderOrder = order
    }
    flat(base, -30)
    this.scene.add(base)
    const loader = new THREE.TextureLoader()
    const wide = this.data.photo.wide
    if (wide) {
      const mat = new THREE.MeshLambertMaterial({ color: '#8fa3ad' })
      loader.load(`./photo/${wide.file}`, (tex) => {
        tex.colorSpace = THREE.SRGBColorSpace
        tex.anisotropy = 4
        mat.map = tex
        mat.color.set('#e4e7ea')
        mat.needsUpdate = true
        this.needsRender = true
      })
      const m = new THREE.Mesh(new THREE.PlaneGeometry(wide.x1 - wide.x0, wide.y1 - wide.y0), mat)
      m.rotation.x = -Math.PI / 2
      m.position.set((wide.x0 + wide.x1) / 2, -0.15, -(wide.y0 + wide.y1) / 2)
      flat(m, -29)
      this.scene.add(m)
    }
    for (const c of this.data.photo.chunks) {
      const mat = new THREE.MeshLambertMaterial({ color: '#d9d9d9' })
      this.loadPhoto(loader, c.file, (tex) => {
        mat.map = tex
        mat.color.set('#ffffff')
        mat.needsUpdate = true
        this.needsRender = true
      })
      const m = new THREE.Mesh(new THREE.PlaneGeometry(c.x1 - c.x0, c.y1 - c.y0), mat)
      m.rotation.x = -Math.PI / 2
      m.position.set((c.x0 + c.x1) / 2, 0, -(c.y0 + c.y1) / 2)
      m.receiveShadow = true
      flat(m, -28)
      this.scene.add(m)
    }
  }

  private photoTex = new Map<string, THREE.Texture>()
  private photoWait = new Map<string, ((t: THREE.Texture) => void)[]>()

  /** 写真を読み込む。スマートフォンでは半分の大きさに縮めてメモリを抑える */
  private loadPhoto(loader: THREE.TextureLoader, file: string, cb: (t: THREE.Texture) => void) {
    const have = this.photoTex.get(file)
    if (have) return cb(have)
    const q = this.photoWait.get(file)
    if (q) {
      q.push(cb)
      return
    }
    this.photoWait.set(file, [cb])
    loader.load(`./photo/${file}`, (tex) => {
      let out: THREE.Texture = tex
      const img = tex.image as HTMLImageElement
      if (this.mobile && img.width > 1024) {
        const cv = document.createElement('canvas')
        cv.width = Math.round(img.width / 2)
        cv.height = Math.round(img.height / 2)
        cv.getContext('2d')!.drawImage(img, 0, 0, cv.width, cv.height)
        out = new THREE.CanvasTexture(cv)
        tex.dispose()
      }
      out.colorSpace = THREE.SRGBColorSpace
      out.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy())
      this.photoTex.set(file, out)
      for (const f of this.photoWait.get(file) ?? []) f(out)
      this.photoWait.delete(file)
    })
  }

  /** 水面の高さを持つテクスチャ。壁や地面の、水面より下の部分を濡れた色にし、水面の位置に線を引く */
  private buildWet() {
    const g = this.data.meta.grid
    this.wetData = new Uint8Array(g.nx * g.ny)
    this.wetTex = new THREE.DataTexture(this.wetData, g.nx, g.ny, THREE.RedFormat, THREE.UnsignedByteType)
    this.wetTex.magFilter = this.wetTex.minFilter = THREE.LinearFilter
    this.wetTex.needsUpdate = true
    this.wetUniforms = {
      uWet: { value: this.wetTex },
      uGrid: { value: new THREE.Vector4(g.x0 - g.size / 2, g.y0 - g.size / 2, g.nx * g.size, g.ny * g.size) },
    }
  }

  private refreshWet() {
    const g = this.data.meta.grid
    const w = this.wetData
    if (this.timelineOn && this.ranks) {
      for (let k = 0; k < w.length; k++) w[k] = Math.min(255, Math.round(this.rankFloor[this.ranks[k]] * 10))
    } else if (this.mode === 'flood' || this.mode === 'surge') {
      const d = this.data.depth[this.mode]
      const lv = this.waterUniform.uLevel.value / 10 // cm → 0.1m
      for (let k = 0; k < w.length; k++) w[k] = d[k] === NO_DEPTH ? 0 : Math.min(255, Math.round(d[k] * lv))
    } else w.fill(0)
    void g
    this.wetTex.needsUpdate = true
  }

  /** いま描いている水面の、その地点での高さ(m) */
  waterHeightAt(x: number, y: number): number {
    const g = this.data.meta.grid
    const i = Math.round((x - g.x0) / g.size), j = Math.round((y - g.y0) / g.size)
    if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return 0
    return this.wetData[j * g.nx + i] / 10
  }

  /** 材質に「水面より下は濡れた色、水面の位置に白い線」を足す */
  private wetPatch<T extends THREE.Material>(mat: T): T {
    const prev = mat.onBeforeCompile
    mat.onBeforeCompile = (sh, r) => {
      prev.call(mat, sh, r)
      Object.assign(sh.uniforms, this.wetUniforms)
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWetPos;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvWetPos = (modelMatrix * vec4(transformed, 1.0)).xyz;')
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWetPos;\nuniform sampler2D uWet;\nuniform vec4 uGrid;')
        .replace('#include <color_fragment>', `#include <color_fragment>
          {
            vec2 wuv = vec2((vWetPos.x - uGrid.x) / uGrid.z, (-vWetPos.z - uGrid.y) / uGrid.w);
            float wh = texture2D(uWet, wuv).r * 25.5;
            if (wh > 0.05 && wuv.x > 0.0 && wuv.x < 1.0 && wuv.y > 0.0 && wuv.y < 1.0) {
              float below = 1.0 - smoothstep(wh - 0.03, wh + 0.03, vWetPos.y);
              diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.38, 0.5, 0.56), below * 0.85);
              float line = 1.0 - smoothstep(0.03, 0.1, abs(vWetPos.y - wh));
              diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.96, 0.99, 1.0), line * 0.9);
            }
          }`)
    }
    // 同じ種類の材質でもシェーダーを分けて作らせる
    const key = mat.customProgramCacheKey.bind(mat)
    mat.customProgramCacheKey = () => key() + '|wet'
    return mat
  }

  private buildBuildings() {
    const chunks = this.data.photo.chunks
    const cover = this.data.lod2?.cover ?? null
    this.tiles = (this.data.lod2?.tiles ?? []).map(() => ({ state: 'none', obj: null }))
    type Acc = { pos: number[]; nor: number[]; uv: number[]; seed: number[]; idx: number[]; neutral: number[]; flood: number[]; surge: number[] }
    const acc = (): Acc => ({ pos: [], nor: [], uv: [], seed: [], idx: [], neutral: [], flood: [], surge: [] })
    const walls = new Map<number, Acc>()
    const roofs = new Map<string, Acc>()
    const get = <K>(m: Map<K, Acc>, k: K) => {
      let a = m.get(k)
      if (!a) m.set(k, (a = acc()))
      return a
    }
    const tones = WALL_TONES.map((c) => new THREE.Color(c))
    this.data.buildings.forEach((b, bi) => {
      const ring = b[6]
      const n = ring.length / 2
      const hgt = b[0] === null ? 0.3 : b[0] / 10 // 高さが無い建物は外形だけを地面に描く
      const seed = hash(bi)
      const tone = tones[Math.floor(hash(bi + 0.5) * tones.length)].toArray()
      const cf = depthColor(b[1] === null ? null : b[1] / 100).toArray()
      const cs = depthColor(b[2] === null ? null : b[2] / 100).toArray()
      const tile = cover ? cover[bi] : -1
      const wall = get(walls, tile)
      let cx = 0, cy = 0
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n
        const x0 = ring[i * 2] / 10, y0 = ring[i * 2 + 1] / 10
        const x1 = ring[j * 2] / 10, y1 = ring[j * 2 + 1] / 10
        cx += x0 / n
        cy += y0 / n
        const dx = x1 - x0, dz = -(y1 - y0)
        const l = Math.hypot(dx, dz) || 1
        const nx = -dz / l, nz = dx / l
        const base = wall.pos.length / 3
        const corners: [number, number, number, number][] = [[x0, 0, -y0, 0], [x1, 0, -y1, l], [x1, hgt, -y1, l], [x0, hgt, -y0, 0]]
        for (const [x, y, z, u] of corners) {
          wall.pos.push(x, y, z)
          wall.nor.push(nx, 0, nz)
          wall.uv.push(u, y)
          wall.seed.push(seed)
          wall.neutral.push(tone[0], tone[1], tone[2])
          wall.flood.push(cf[0], cf[1], cf[2])
          wall.surge.push(cs[0], cs[1], cs[2])
        }
        wall.idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
      }
      // 屋根。建物の中心が入る写真に割り当て、写真の同じ位置の色を貼る
      let ci = chunks.findIndex((c) => cx >= c.x0 && cx < c.x1 && cy >= c.y0 && cy < c.y1)
      if (ci < 0) ci = 0
      const c = chunks[ci]
      const r = get(roofs, `${tile}:${ci}`)
      const contour: THREE.Vector2[] = []
      for (let i = 0; i < n; i++) contour.push(new THREE.Vector2(ring[i * 2] / 10, ring[i * 2 + 1] / 10))
      const base = r.pos.length / 3
      for (const p of contour) {
        r.pos.push(p.x, hgt, -p.y)
        r.uv.push((p.x - c.x0) / (c.x1 - c.x0), (p.y - c.y0) / (c.y1 - c.y0))
        r.neutral.push(1, 1, 1)
        r.flood.push(cf[0], cf[1], cf[2])
        r.surge.push(cs[0], cs[1], cs[2])
      }
      for (const t of THREE.ShapeUtils.triangulateShape(contour, [])) r.idx.push(base + t[0], base + t[1], base + t[2])
    })

    const wallMat = new THREE.MeshLambertMaterial({ vertexColors: true })
    // 外壁写真の無い建物には窓の並びを描く。階高 約3.3m・間口 約3.2m の見た目上の模様
    wallMat.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec2 wallUv;\nattribute float bseed;\nvarying vec2 vWallUv;\nvarying float vSeed;\nvarying float vDist;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWallUv = wallUv;\nvSeed = bseed;\nvDist = length((modelViewMatrix * vec4(position, 1.0)).xyz);')
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec2 vWallUv;\nvarying float vSeed;\nvarying float vDist;')
        .replace('#include <color_fragment>', `#include <color_fragment>
          {
            vec2 cell = vec2(vWallUv.x / 3.2, vWallUv.y / 3.3);
            vec2 f = fract(cell);
            float win = step(0.16, f.x) * step(f.x, 0.84) * step(0.30, f.y) * step(f.y, 0.82);
            float rnd = fract(sin(dot(floor(cell) + vSeed * 91.7, vec2(12.9898, 78.233))) * 43758.5453);
            vec3 glass = mix(vec3(0.16, 0.22, 0.29), vec3(0.45, 0.56, 0.66), rnd * rnd);
            float line = step(f.y, 0.05);
            vec3 detail = mix(diffuseColor.rgb * (1.0 - 0.12 * line), glass, win * 0.9);
            vec3 flat_ = mix(diffuseColor.rgb, vec3(0.3, 0.38, 0.46), 0.36);
            // 窓の1マスが画面の数ピクセルより小さくなる所では、ちらつくので平らな色にする
            float fw = max(fwidth(cell.x), fwidth(cell.y));
            float near = (1.0 - smoothstep(0.18, 0.55, fw)) * (1.0 - smoothstep(400.0, 900.0, vDist));
            diffuseColor.rgb = mix(flat_, detail, near);
            diffuseColor.rgb *= 0.86 + 0.14 * smoothstep(0.0, 4.0, vWallUv.y);
          }`)
    }
    this.wetPatch(wallMat)
    const colsOf = (a: Acc) => ({
      neutral: new THREE.Float32BufferAttribute(a.neutral, 3),
      flood: new THREE.Float32BufferAttribute(a.flood, 3),
      surge: new THREE.Float32BufferAttribute(a.surge, 3),
    })
    for (const [tile, a] of walls) {
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.Float32BufferAttribute(a.pos, 3))
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(a.nor, 3))
      geo.setAttribute('wallUv', new THREE.Float32BufferAttribute(a.uv, 2))
      geo.setAttribute('bseed', new THREE.Float32BufferAttribute(a.seed, 1))
      const cols = colsOf(a)
      geo.setAttribute('color', cols.neutral)
      geo.setIndex(a.idx)
      const mesh = new THREE.Mesh(geo, wallMat)
      mesh.castShadow = mesh.receiveShadow = true
      this.scene.add(mesh)
      this.lod1.push({ mesh, tile, wall: true, cols })
    }
    const loader = new THREE.TextureLoader()
    const roofMats = chunks.map((c) => {
      const rm = new THREE.MeshLambertMaterial({ vertexColors: true, color: '#cfcfcf' })
      this.loadPhoto(loader, c.file, (tex) => {
        rm.map = tex
        rm.color.set('#ffffff')
        rm.needsUpdate = true
        this.needsRender = true
      })
      return rm
    })
    for (const [key, a] of roofs) {
      const [tile, ci] = key.split(':').map(Number)
      const rg = new THREE.BufferGeometry()
      rg.setAttribute('position', new THREE.Float32BufferAttribute(a.pos, 3))
      rg.setAttribute('uv', new THREE.Float32BufferAttribute(a.uv, 2))
      const cols = colsOf(a)
      rg.setAttribute('color', cols.neutral)
      rg.setIndex(a.idx)
      rg.computeVertexNormals()
      const mesh = new THREE.Mesh(rg, roofMats[ci])
      mesh.castShadow = mesh.receiveShadow = true
      this.scene.add(mesh)
      this.lod1.push({ mesh, tile, wall: false, cols })
    }
  }

  /** 外壁写真つきの建物を、見ている場所の近くだけ読み込む。離れたら捨てる */
  private updateTiles(dt: number) {
    this.tileClock -= dt
    if (this.tileClock > 0) return
    this.tileClock = 0.25
    const f = this.controls.target
    const camDist = this.camera.position.distanceTo(f)
    this.updateStreet(f, camDist)
    const info = this.data.lod2?.tiles
    if (!info) return
    const radius = this.tint || camDist > 2200 ? -1 : this.mobile ? 200 : Math.min(650, Math.max(380, camDist * 0.7))
    let loading = this.tiles.filter((t) => t.state === 'loading').length
    const order = info.map((t, i) => {
      const dx = Math.max(t.x0 - f.x, 0, f.x - t.x1), dy = Math.max(t.y0 + f.z, 0, -f.z - t.y1)
      return { i, d: Math.hypot(dx, dy) }
    }).sort((a, b) => a.d - b.d)
    for (const { i, d } of order) {
      const t = this.tiles[i]
      if (d <= radius && t.state === 'none' && loading < 2) {
        loading++
        t.state = 'loading'
        this.tileLoader.load(`./lod2/${info[i].file}`, (gltf) => {
          gltf.scene.traverse((o) => {
            const m = o as THREE.Mesh
            if (!m.isMesh) return
            const src = m.material as THREE.MeshStandardMaterial
            if (src.map) src.map.anisotropy = 4
            // 写真は日陰で暗く写っていることが多いので、少し持ち上げる
            m.material = this.wetPatch(new THREE.MeshLambertMaterial({ map: src.map, color: src.map ? '#ffffff' : '#c9c5bd', emissive: '#ffffff', emissiveMap: src.map, emissiveIntensity: src.map ? 0.22 : 0 }))
            src.dispose()
            m.castShadow = m.receiveShadow = true
          })
          t.obj = gltf.scene
          t.state = 'ready'
          this.scene.add(gltf.scene)
          this.showTile(i, true)
        }, undefined, () => (t.state = 'none'))
      } else if (t.state === 'ready' && (radius < 0 || d > radius * 1.7 + 80)) {
        this.showTile(i, false)
        t.obj!.traverse((o) => {
          const m = o as THREE.Mesh
          if (!m.isMesh) return
          m.geometry.dispose()
          const mat = m.material as THREE.MeshLambertMaterial
          mat.map?.dispose()
          mat.dispose()
        })
        this.scene.remove(t.obj!)
        t.obj = null
        t.state = 'none'
      }
    }
  }

  /** 道路の区分・路面の標示・信号・木（PLATEAU LOD3）を、見ている場所の近くだけ読み込む */
  private updateStreet(f: THREE.Vector3, camDist: number) {
    const info = this.data.street?.tiles
    if (!info) return
    if (!this.streetTiles.length) this.streetTiles = info.map(() => ({ state: 'none', obj: null }))
    const radius = camDist > 2600 ? -1 : this.mobile ? Math.min(450, Math.max(220, camDist * 0.6)) : Math.min(1100, Math.max(450, camDist * 0.9))
    let loading = this.streetTiles.filter((t) => t.state === 'loading').length
    const order = info.map((t, i) => {
      const dx = Math.max(t.x0 - f.x, 0, f.x - t.x1), dy = Math.max(t.y0 + f.z, 0, -f.z - t.y1)
      return { i, d: Math.hypot(dx, dy) }
    }).sort((a, b) => a.d - b.d)
    for (const { i, d } of order) {
      const t = this.streetTiles[i]
      if (d <= radius && t.state === 'none' && loading < 2) {
        loading++
        t.state = 'loading'
        this.tileLoader.load(`./street/${info[i].file}`, (gltf) => {
          gltf.scene.traverse((o) => {
            const m = o as THREE.Mesh
            if (!m.isMesh) return
            const src = m.material as THREE.MeshStandardMaterial
            if (o.parent?.name === 'road' || o.name === 'road') {
              // 道路は区分ごとの色だけ。上向きの面として光を当てる
              m.geometry.computeVertexNormals()
              m.material = this.streetMat
              m.receiveShadow = true
            } else {
              if (src.map) src.map.anisotropy = 4
              m.material = new THREE.MeshLambertMaterial({ map: src.map, color: src.color, side: THREE.DoubleSide })
              m.castShadow = m.receiveShadow = true
            }
            src.dispose()
          })
          t.obj = gltf.scene
          t.state = 'ready'
          this.scene.add(gltf.scene)
          this.renderer.shadowMap.needsUpdate = true
          this.needsRender = true
        }, undefined, () => (t.state = 'none'))
      } else if (t.state === 'ready' && (radius < 0 || d > radius * 1.6 + 150)) {
        t.obj!.traverse((o) => {
          const m = o as THREE.Mesh
          if (!m.isMesh) return
          m.geometry.dispose()
          if (m.material !== this.streetMat) {
            const mat = m.material as THREE.MeshLambertMaterial
            mat.map?.dispose()
            mat.dispose()
          }
        })
        this.scene.remove(t.obj!)
        t.obj = null
        t.state = 'none'
        this.renderer.shadowMap.needsUpdate = true
        this.needsRender = true
      }
    }
  }

  private showTile(i: number, on: boolean) {
    for (const l of this.lod1) if (l.tile === i) l.mesh.visible = !on
    this.renderer.shadowMap.needsUpdate = true
    this.needsRender = true
  }

  /** 歩く人の横に立てる標尺。0.5mごとの赤白と、その地点の水面の高さの印 */
  private buildGauge() {
    const H = 6
    const cv = document.createElement('canvas')
    cv.width = 64
    cv.height = 768
    const c = cv.getContext('2d')!
    for (let k = 0; k < 12; k++) {
      c.fillStyle = k % 2 ? '#ffffff' : '#d32f2f'
      c.fillRect(0, cv.height - (k + 1) * 64, 64, 64)
    }
    c.fillStyle = '#111'
    c.font = 'bold 30px sans-serif'
    c.textAlign = 'center'
    for (let mtr = 1; mtr <= 5; mtr++) c.fillText(`${mtr}m`, 32, cv.height - mtr * 128 + 12)
    const tex = new THREE.CanvasTexture(cv)
    tex.colorSpace = THREE.SRGBColorSpace
    const pole = new THREE.Mesh(new THREE.BoxGeometry(0.16, H, 0.04), new THREE.MeshBasicMaterial({ map: tex }))
    pole.position.y = H / 2
    this.gauge = new THREE.Group()
    this.gauge.add(pole)
    this.gaugeMark = new THREE.Group()
    const bar = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.07, 0.07), new THREE.MeshBasicMaterial({ color: '#0d47a1' }))
    this.gaugeLabel = new THREE.Sprite(new THREE.SpriteMaterial({ depthTest: false, transparent: true }))
    this.gaugeLabel.scale.set(1.7, 0.425, 1)
    this.gaugeLabel.position.set(1.0, 0.32, 0)
    this.gaugeLabel.renderOrder = 20
    this.gaugeMark.add(bar, this.gaugeLabel)
    this.gauge.add(this.gaugeMark)
    this.gauge.visible = false
    this.scene.add(this.gauge)
  }

  /**
   * 標尺に出す深さ。null なら標尺を消す。
   * depth は想定されている深さ(m)、text はその表示（「想定 2.3m」など）
   */
  setGauge(depth: number | null, text = '') {
    this.gaugeOn = depth !== null
    if (depth === null) {
      this.gauge.visible = false
      return
    }
    this.gaugeMark.visible = depth > 0.02
    this.gaugeMark.position.y = depth
    if (text !== this.gaugeText) {
      this.gaugeText = text
      const cv = document.createElement('canvas')
      cv.width = 512
      cv.height = 128
      const c = cv.getContext('2d')!
      c.fillStyle = '#0d47a1'
      c.beginPath()
      c.roundRect(4, 14, 504, 100, 22)
      c.fill()
      c.fillStyle = '#fff'
      c.font = 'bold 60px system-ui, sans-serif'
      c.textAlign = 'center'
      c.textBaseline = 'middle'
      c.fillText(text, 256, 66)
      const old = this.gaugeLabel.material.map
      const tex = new THREE.CanvasTexture(cv)
      tex.colorSpace = THREE.SRGBColorSpace
      this.gaugeLabel.material.map = tex
      this.gaugeLabel.material.needsUpdate = true
      old?.dispose()
    }
  }

  private gaugeOn = false

  /** 歩く視点のときだけ出す路面。写真は地上で見ると粗いので、道の形を重ねる */
  private buildRoads() {
    const { nodes, edges } = this.data.roads
    const cls = this.data.meta.roadClasses
    const pos: number[] = []
    const col: number[] = []
    const road = new THREE.Color('#6f7378')
    const walk = new THREE.Color('#a8a59c')
    const bridge = new THREE.Color('#8a8f96')
    for (const e of edges) {
      const pts: [number, number][] = [nodes[e[0]]]
      for (let i = 0; i < e[10].length; i += 2) pts.push([e[10][i], e[10][i + 1]])
      pts.push(nodes[e[1]])
      const w = ROAD_WIDTH[cls[e[3]]] ?? 3
      const hw = w / 2
      const c = e[4] ? bridge : w <= 2 ? walk : road
      // PLATEAU の道路（区分つき）がある所では、その下に隠れる高さにする
      const y = w <= 2 ? 0.015 : 0.01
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
    geo.computeVertexNormals()
    this.roadMesh = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide, transparent: true, opacity: 0.8 }))
    this.roadMesh.receiveShadow = true
    this.roadMesh.visible = false
    this.scene.add(this.roadMesh)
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
        varying vec3 vW;
        varying float vDist;
        void main() {
          vD = depth * uLevel;
          vec3 p = position;
          p.y = vD;
          vW = p;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          vDist = length(mv.xyz);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform float uTime;
        uniform vec3 uFog;
        varying float vD;
        varying vec3 vW;
        varying float vDist;
        float wave(vec2 p) { return sin(p.x * 0.9 + uTime * 1.3) * sin(p.y * 1.1 - uTime * 1.1) + 0.5 * sin((p.x + p.y) * 2.3 + uTime * 2.0); }
        void main() {
          if (vD < 0.03) discard;
          float t = clamp(vD / 4.0, 0.0, 1.0);
          // 濁った水の色。浅いところは地面が透け、深いところは濃くなる
          vec3 shallow = vec3(0.36, 0.50, 0.55);
          vec3 deep = vec3(0.13, 0.29, 0.42);
          vec3 col = mix(shallow, deep, t);
          float near = 1.0 - smoothstep(60.0, 400.0, vDist);
          float w = wave(vW.xz) * near;
          col += vec3(0.10, 0.12, 0.13) * w * 0.5;
          // 遠くの水面は空を映して明るく見える
          float graze = smoothstep(80.0, 1500.0, vDist);
          col = mix(col, vec3(0.62, 0.72, 0.80), graze * 0.55);
          float alpha = mix(0.72, 0.94, t);
          float fog = smoothstep(900.0, 6500.0, vDist);
          gl_FragColor = vec4(mix(col, uFog, fog), alpha);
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
    const mat = new THREE.MeshBasicMaterial({ color: '#1a56b0' })
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 1.2, 60, 8), mat)
    pole.position.y = 30
    const top = new THREE.Mesh(new THREE.SphereGeometry(7, 16, 12), mat)
    top.position.y = 64
    // 真上から見ても分かるように、地面に輪を描く
    const ring = new THREE.Mesh(new THREE.RingGeometry(13, 19, 32), new THREE.MeshBasicMaterial({ color: '#1a56b0', side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.9 }))
    ring.rotation.x = -Math.PI / 2
    ring.position.y = 1
    ring.renderOrder = 11
    g.add(pole, top, ring)
    return g
  }

  // ---------------------------------------------------------------- 表示の切り替え
  private applyColors() {
    const key = this.tint && !this.timelineOn && (this.mode === 'flood' || this.mode === 'surge') ? this.mode : 'neutral'
    for (const l of this.lod1) l.mesh.geometry.setAttribute('color', l.cols[key])
    this.refreshWet()
    this.needsRender = true
  }

  setMode(mode: Mode) {
    this.mode = mode
    this.applyColors()
    for (const k of ['flood', 'surge'] as const) {
      const m = this.waterMeshes[k]
      if (m) m.visible = false
    }
    if (!this.timelineOn && (mode === 'flood' || mode === 'surge')) this.waterMesh(mode).visible = this.waterUniform.uLevel.value > 0
  }

  /** 建物を想定浸水深で色分けするかどうか。しないときは写真と外壁の色のまま */
  setTint(on: boolean) {
    this.tint = on
    this.tileClock = 0
    this.applyColors()
  }

  /** 水位。0=水なし, 1=想定されている最大の浸水深 */
  setWaterLevel(level: number) {
    this.waterUniform.uLevel.value = level
    if (!this.timelineOn && (this.mode === 'flood' || this.mode === 'surge')) this.waterMesh(this.mode).visible = level > 0
    this.refreshWet()
    this.needsRender = true
  }

  /**
   * 時刻ごとの浸水深の区分を水面として描く（浸水ナビ）。null で消す。
   * 区分には深さの幅しかないので、水面は各区分の下限の高さに描く。
   */
  setRanks(ranks: Uint8Array | null, floor: number[]) {
    if (!ranks) {
      if (this.rankMesh) this.rankMesh.visible = false
      this.ranks = null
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
          // 道路の面（PLATEAU）より上に置く
          pos[k * 3 + 1] = 0.12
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
    this.ranks = ranks
    this.rankFloor = floor
    if (this.timelineOn) this.refreshWet()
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
    this.homeMarker.visible = this.overview
    this.needsRender = true
  }

  /** 自宅の印を一時的に隠す（人と標尺を近くで見せるとき） */
  showHome(on: boolean) {
    this.homeMarker.visible = on && this.hasHome && this.overview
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

  /** 通りと交差点の名前を、その場所に重ねて出す */
  /** 駅・橋・川・町の名前。場所を選ぶ前から出しておく */
  setPlaces(list: { x: number; y: number; text: string; kind: PlaceKind }[]) {
    for (const l of this.places) l.el.remove()
    const order: PlaceKind[] = ['station', 'water', 'town', 'bridge']
    this.places = [...list].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind)).map((s) => {
      const el = document.createElement('div')
      el.className = `place ${s.kind}`
      el.textContent = s.text
      el.style.display = 'none'
      this.labelLayer.appendChild(el)
      return { el, pos: new THREE.Vector3(s.x, s.kind === 'station' ? 4 : 0.5, -s.y), kind: s.kind, hw: s.text.length * 6.5 + (s.kind === 'station' ? 18 : 6) }
    })
    this.needsRender = true
  }

  /** 北が上になる向きからの、カメラの回転（ラジアン） */
  get azimuth() {
    return this.controls.getAzimuthalAngle()
  }

  /** 北を上に戻す（上から見る視点のときだけ） */
  faceNorth() {
    if (this.cameraMode !== 'free') return
    const t = this.controls.target
    const off = this.camera.position.clone().sub(t)
    const flat = Math.hypot(off.x, off.z)
    this.flyTo(new THREE.Vector3(t.x, this.camera.position.y, t.z + flat), t.clone(), 0.6)
  }

  setSigns(list: { x: number; y: number; text: string; kind: 'signal' | 'street' | 'turn' }[]) {
    for (const l of this.signs) l.el.remove()
    this.signs = list.map((s) => {
      const el = document.createElement('div')
      el.className = `sign ${s.kind}`
      el.textContent = s.text
      el.style.display = 'none'
      this.labelLayer.appendChild(el)
      return { el, pos: new THREE.Vector3(s.x, s.kind === 'signal' ? 7 : s.kind === 'turn' ? 3 : 0.5, -s.y), hw: s.text.length * 6.5 + 12 }
    })
    this.needsRender = true
  }

  /** 経路を描く。注意点のある区間は色を変える */
  setRoute(legs: Leg[] | null, mode: Mode) {
    this.routeGroup.clear()
    this.routeMat = null
    this.routeSide = []
    if (!legs) {
      this.needsRender = true
      return
    }
    const pos: number[] = []
    const col: number[] = []
    const base = new THREE.Color('#1976d2')
    const warn = new THREE.Color('#d32f2f')
    const mid = new THREE.Color('#ef6c00')
    for (const leg of legs) {
      let c = base
      // 道路データのない区間（建物の中から道路まで）は、建物を突き抜ける線になるので描かない
      if (!leg.edge) continue
      {
        const d = edgeDepth(leg.edge, mode)
        if (leg.edge[4] || leg.edge[5]) c = mid
        if (d !== null && d >= 0.5) c = d >= 3 ? warn : mid
      }
      for (let i = 0; i < leg.pts.length - 1; i++) {
        const [ax, ay] = leg.pts[i], [bx, by] = leg.pts[i + 1]
        const l = Math.hypot(bx - ax, by - ay)
        if (l < 0.01) continue
        const px = -(by - ay) / l, py = (bx - ax) / l
        // 幅は routeWidth で切り替えるので、中心線と左右の向きを持っておく
        const quad: [number, number, number][] = [[ax, ay, 1], [ax, ay, -1], [bx, by, -1], [ax, ay, 1], [bx, by, -1], [bx, by, 1]]
        for (const [x, y, s] of quad) {
          pos.push(x, 0.35, -y)
          col.push(c.r, c.g, c.b)
          this.routeSide.push(px * s, py * s)
        }
      }
    }
    this.routeCenter = Float32Array.from(pos)
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3))
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3))
    // 建物に隠れる部分は薄く、見えている部分は濃く描く（屋根の上を通っているように見せない）
    const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, transparent: true, opacity: 0.95 }))
    m.renderOrder = 4 // 水面より先に描き、水の下に沈んで見えるようにする
    m.frustumCulled = false
    this.routeMat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.22 })
    const ghost = new THREE.Mesh(geo, this.routeMat)
    ghost.renderOrder = 9
    ghost.frustumCulled = false
    ghost.visible = this.overview
    this.routeGroup.add(m, ghost)
    this.applyRouteWidth()
  }

  private routeCenter = new Float32Array(0)
  private routeSide: number[] = []

  /** 上から見るときは太く、歩く視点では足もとの細い線にする */
  private applyRouteWidth() {
    const m = this.routeGroup.children[0] as THREE.Mesh | undefined
    if (!m) return
    const walk = !this.overview
    const hw = walk ? 0.28 : 2.6
    const y = walk ? 0.11 : 0.35
    const p = m.geometry.getAttribute('position') as THREE.BufferAttribute
    const n = this.routeCenter.length / 3
    const side = this.routeSide
    for (let i = 0; i < n; i++) {
      p.setXYZ(i, this.routeCenter[i * 3] + side[i * 2] * hw, y, this.routeCenter[i * 3 + 2] - side[i * 2 + 1] * hw)
    }
    p.needsUpdate = true
    this.needsRender = true
  }

  /** 範囲がおさまるように上から見る */
  frame(points: [number, number][]) {
    const { pos, target } = this.framing(points)
    this.controls.target.copy(target)
    this.camera.position.copy(pos)
    this.controls.update()
    this.needsRender = true
  }

  private framing(points: [number, number][]) {
    const box = new THREE.Box2()
    for (const p of points) box.expandByPoint(new THREE.Vector2(p[0], -p[1]))
    const c = box.getCenter(new THREE.Vector2())
    const size = Math.max(box.getSize(new THREE.Vector2()).length(), 250)
    return { target: new THREE.Vector3(c.x, 0, c.y), pos: new THREE.Vector3(c.x - size * 0.15, size * 0.95, c.y + size * 0.75) }
  }

  /** カメラをなめらかに動かす（上から見る視点のときだけ）。終わったら resolve する */
  flyTo(pos: THREE.Vector3, target: THREE.Vector3, seconds: number): Promise<void> {
    return new Promise((done) => {
      this.fly?.done()
      this.fly = { from: this.camera.position.clone(), to: pos, t0: this.controls.target.clone(), t1: target, t: 0, dur: seconds, done }
    })
  }

  flyToPoints(points: [number, number][], seconds: number) {
    const f = this.framing(points)
    return this.flyTo(f.pos, f.target, seconds)
  }

  /** 地点をほぼ真上から見る（自宅の建物を選ぶとき） */
  flyAbove(x: number, y: number, height: number, seconds: number) {
    return this.flyTo(new THREE.Vector3(x, height, -y + height * 0.28), new THREE.Vector3(x, 0, -y), seconds)
  }

  /** 地点を斜め上から見る */
  flyToPoint(x: number, y: number, dist: number, seconds: number) {
    return this.flyTo(new THREE.Vector3(x - dist * 0.25, dist * 0.6, -y + dist * 0.75), new THREE.Vector3(x, 0, -y), seconds)
  }

  /** 画面上の点から地面の座標を得る */
  pick(clientX: number, clientY: number): { x: number; y: number } | null {
    const r = this.canvas.getBoundingClientRect()
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1)
    const ray = new THREE.Raycaster()
    ray.setFromCamera(ndc, this.camera)
    // 建物をタップしたときは、その建物の位置にする（地面まで突き抜けると奥にずれる）
    const hits = ray.intersectObjects(this.lod1.map((l) => l.mesh), false)
    if (hits.length) return { x: hits[0].point.x, y: -hits[0].point.z }
    const hit = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3())
    return hit ? { x: hit.x, y: -hit.z } : null
  }

  /** 視点の高さ(m)。水面より下かどうかの判定に使う */
  get eyeHeight() {
    return this.camera.position.y
  }

  /** 歩く人を置き、カメラを追従させる。moving のとき歩く動きを付ける */
  placeAvatar(x: number, y: number, heading: number, moving: boolean, dt: number, pace = 1) {
    const g = this.human.group
    g.position.set(x, 0, -y)
    // 向きは急に変えず、なめらかに回す
    let d = -heading - g.rotation.y
    d = Math.atan2(Math.sin(d), Math.cos(d))
    g.rotation.y += g.visible ? d * Math.min(1, dt * 8) : d
    g.visible = true
    this.avatarOn = true
    // 上空から見るときは小さすぎて見えないので、離れた分だけ大きく描く
    const big = this.cameraMode === 'free' ? Math.max(1, this.camera.position.distanceTo(g.position) / 90) : this.cameraMode === 'bird' ? 4.5 : 1
    g.scale.setScalar(big)
    this.human.update(dt, moving, pace)
    const h = -g.rotation.y
    const fx = Math.sin(h), fz = -Math.cos(h)
    // 標尺は進む向きの右側に立てる
    this.gauge.visible = this.gaugeOn && this.cameraMode !== 'bird'
    this.gauge.position.set(x - fz * 0.75 + fx * 0.3, 0, -y + fx * 0.75 + fz * 0.3)
    this.gauge.rotation.y = g.rotation.y
    this.gauge.scale.setScalar(big)
    // 斜め上から追うときは、足もとに丸い印を置いて見失わないようにする
    this.puck.visible = this.cameraMode === 'bird'
    this.puck.position.set(x, 0.5, -y)
    if (this.cameraMode === 'bird') {
      // 斜め上から追う。進む向きにはゆっくり合わせ、曲がり角で視界が振り回されないようにする
      if (this.birdBearing === null || this.snap) this.birdBearing = h
      let db = h - this.birdBearing
      db = Math.atan2(Math.sin(db), Math.cos(db))
      this.birdBearing += db * Math.min(1, dt * 0.9)
      const bx = Math.sin(this.birdBearing), bz = -Math.cos(this.birdBearing)
      const want = new THREE.Vector3(x - bx * 150, 165, -y - bz * 150)
      const look = new THREE.Vector3(x + bx * 35, 0, -y + bz * 35)
      const k = this.snap ? 1 : Math.min(1, dt * 3.5)
      this.snap = false
      this.camera.position.lerp(want, k)
      this.controls.target.lerp(look, k)
      this.camera.lookAt(this.controls.target)
    } else if (this.cameraMode !== 'free') {
      const water = this.waterHeightAt(x, y)
      const head = new THREE.Vector3(x, 1.5, -y)
      let want: THREE.Vector3
      {
        // 水面より上から見る。後ろに建物があるときは、壁の手前まで寄る
        want = new THREE.Vector3(x - fx * 5.6, Math.max(2.7, water + 1.5), -y - fz * 5.6)
        const dir = want.clone().sub(head)
        const len = dir.length()
        this.camRay.set(head, dir.normalize())
        this.camRay.far = len + 0.6
        const hit = this.camRay.intersectObjects(this.wallMeshes(), false)[0]
        if (hit) want = head.clone().addScaledVector(dir, Math.max(0.8, hit.distance - 0.6)).setY(Math.max(want.y, 2.2))
        // 道が建物の中を通っている区間（通り抜けの通路など）では、屋根の上から見下ろす
        this.camRay.set(new THREE.Vector3(x, 900, -y), new THREE.Vector3(0, -1, 0))
        this.camRay.far = 900
        const roof = this.camRay.intersectObjects(this.roofList(), false)[0]
        if (roof && roof.point.y > 2.5) want = new THREE.Vector3(x - fx * 10, roof.point.y + 28, -y - fz * 10)
      }
      const look = new THREE.Vector3(x + fx * 5, 1.3, -y + fz * 5)
      const k = this.snap ? 1 : Math.min(1, dt * 4.5)
      this.snap = false
      this.camera.position.lerp(want, k)
      this.controls.target.lerp(look, k)
      this.camera.lookAt(this.controls.target)
    }
    this.needsRender = true
  }

  private camRay = new THREE.Raycaster()

  /** 地点 (x, y) を、建物にさえぎられにくい向きから見るカメラの位置を探す */
  clearView(x: number, y: number, dist: number, height: number): THREE.Vector3 {
    const head = new THREE.Vector3(x, 1.5, -y)
    let best = new THREE.Vector3(x - dist * 0.6, height, -y + dist * 0.8)
    let bestFree = -1
    let bestDir = new THREE.Vector3(0, 0, 1)
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2
      const cand = new THREE.Vector3(x + Math.sin(a) * dist, height, -y + Math.cos(a) * dist)
      const dir = cand.clone().sub(head)
      const len = dir.length()
      this.camRay.set(head, dir.normalize())
      this.camRay.far = len
      const hit = this.camRay.intersectObjects(this.wallMeshes(), false)[0]
      const free = hit ? hit.distance : len + 1
      if (free > bestFree) {
        bestFree = free
        best = cand
        bestDir = dir.clone()
      }
      if (!hit) break
    }
    // どの向きも建物に当たるときは、いちばん開けた向きの壁の手前まで寄る
    if (bestFree < dist) best = head.clone().addScaledVector(bestDir, Math.max(7, bestFree - 0.8)).setY(height)
    return best
  }
  private wallList: THREE.Mesh[] | null = null
  private roofs: THREE.Mesh[] | null = null
  private roofList() {
    return (this.roofs ??= this.lod1.filter((l) => !l.wall).map((l) => l.mesh))
  }
  private wallMeshes() {
    return (this.wallList ??= this.lod1.filter((l) => l.wall).map((l) => l.mesh))
  }

  private snap = false

  setCameraMode(m: CameraMode) {
    const was = this.cameraMode
    this.cameraMode = m
    this.fly?.done()
    this.fly = null
    this.controls.enabled = m === 'free'
    this.homeMarker.visible = this.overview && this.hasHome
    this.markerGroup.visible = this.overview
    this.roadMesh.visible = !this.overview
    if (this.routeGroup.children[1]) this.routeGroup.children[1].visible = this.overview
    this.applyRouteWidth()
    if (m !== 'free' && (was === 'free' || m === 'bird' || was === 'bird')) this.snap = true
    if (m === 'free' && was !== 'free' && this.avatarOn) {
      // 歩く視点から戻るときは、歩いている人の上空へ引く
      const a = this.human.group.position
      this.controls.target.set(a.x, 0, a.z)
      this.camera.position.set(a.x - 60, 150, a.z + 130)
      this.controls.update()
    }
    this.needsRender = true
  }

  private avatarOn = false

  hideAvatar() {
    this.puck.visible = false
    this.avatarOn = false
    this.human.group.visible = false
    this.gauge.visible = false
    this.needsRender = true
  }

  /** 影は、見ている場所のまわりだけに落とす。カメラが大きく動いたときだけ作り直す */
  private updateShadow() {
    const focus = this.controls.target
    const dist = this.camera.position.distanceTo(focus)
    const half = Math.min(1600, Math.max(70, dist * 1.1))
    if (focus.distanceTo(this.shadowFocus) < half * 0.25 && Math.abs(half - this.shadowHalf) < half * 0.25) return
    this.shadowFocus.copy(focus)
    this.shadowHalf = half
    const dir = new THREE.Vector3(-0.55, 0.72, 0.42).normalize()
    this.sun.target.position.copy(focus)
    this.sun.position.copy(focus).addScaledVector(dir, 2200)
    const cam = this.sun.shadow.camera
    cam.left = cam.bottom = -half * 1.4
    cam.right = cam.top = half * 1.4
    cam.near = 100
    cam.far = 4200
    cam.updateProjectionMatrix()
    this.sun.target.updateMatrixWorld()
    this.renderer.shadowMap.needsUpdate = true
  }

  render(dt = 0.016) {
    if (this.fly) {
      const f = this.fly
      f.t = Math.min(1, f.t + dt / f.dur)
      const e = f.t < 0.5 ? 2 * f.t * f.t : 1 - Math.pow(-2 * f.t + 2, 2) / 2
      this.camera.position.lerpVectors(f.from, f.to, e)
      this.controls.target.lerpVectors(f.t0, f.t1, e)
      this.camera.lookAt(this.controls.target)
      this.needsRender = true
      if (f.t >= 1) {
        this.fly = null
        f.done()
      }
    } else if (this.cameraMode === 'free') this.controls.update()
    this.updateTiles(dt)
    // 水面は波を動かすので描き続ける
    if (this.waterUniform.uLevel.value > 0 && !this.timelineOn && (this.mode === 'flood' || this.mode === 'surge')) {
      this.waterUniform.uTime.value += dt
      this.needsRender = true
    }
    if (!this.needsRender) return
    this.needsRender = false
    this.homeMarker.scale.setScalar(Math.min(1, Math.max(0.25, this.camera.position.distanceTo(this.homeMarker.position) / 900)))
    // 遠くから見るときは、かすみを遠ざける
    const fog = this.scene.fog as THREE.Fog
    const cd = this.camera.position.distanceTo(this.controls.target)
    fog.near = Math.max(900, cd * 1.6)
    fog.far = Math.max(6500, cd * 7)
    this.updateShadow()
    this.renderer.render(this.scene, this.camera)
    const r = this.canvas.getBoundingClientRect()
    // 画面に置いた名前の範囲。あとから置くものは、重なるなら出さない
    const taken: [number, number, number, number][] = []
    const free = (x: number, y: number, hw: number, hh: number) => !taken.some((q) => Math.abs(q[0] - x) < q[2] + hw && Math.abs(q[1] - y) < q[3] + hh)
    const v = new THREE.Vector3()
    const project = (pos: THREE.Vector3): [number, number] | null => {
      v.copy(pos).project(this.camera)
      return v.z < 1 && Math.abs(v.x) < 1.05 && Math.abs(v.y) < 1.05 ? [((v.x + 1) / 2) * r.width, ((1 - v.y) / 2) * r.height] : null
    }
    // 避難場所の名前。選んでいるものを先に置き、ほかは重なるなら少し上へ逃がす
    const labels = [...this.labels].sort((a, b) => Number(b.el.classList.contains('selected')) - Number(a.el.classList.contains('selected')))
    for (const l of labels) {
      const p = this.overview ? project(l.pos) : null
      l.el.style.display = p ? '' : 'none'
      if (!p) continue
      const hw = (l.el.textContent ?? '').length * 6.5 + 12
      let y = p[1] - 12
      for (let k = 0; k < 4 && !free(p[0], y, hw, 12); k++) y -= 26
      taken.push([p[0], y, hw, 12])
      l.el.style.transform = `translate(-50%,-50%) translate(${p[0]}px,${y}px)`
    }
    // 通りと交差点の名前。近くのものだけ出す
    const reach = this.cameraMode === 'free' ? Math.max(500, cd * 1.6) : this.cameraMode === 'bird' ? 520 : 130
    for (const l of this.signs) {
      const p = this.camera.position.distanceTo(l.pos) < reach ? project(l.pos) : null
      const show = !!p && free(p[0], p[1], l.hw, 10)
      l.el.style.display = show ? '' : 'none'
      if (show) {
        taken.push([p![0], p![1], l.hw, 10])
        l.el.style.transform = `translate(-50%,-50%) translate(${p![0]}px,${p![1]}px)`
      }
    }
    // 駅・橋・川・町の名前。引いているときは町と川と駅、寄ると橋も出す
    const t = this.controls.target
    for (const l of this.places) {
      let on = false
      if (this.cameraMode === 'free') {
        on = l.kind === 'station' ? cd < 3600 : l.kind === 'bridge' ? cd < 1500 : l.kind === 'town' ? cd > 500 && cd < 5200 : true
        on &&= this.camera.position.distanceTo(l.pos) < Math.max(700, cd * 2.4)
      } else if (this.cameraMode === 'bird') {
        on = l.kind !== 'town' && Math.hypot(l.pos.x - t.x, l.pos.z - t.z) < 420
      }
      const p = on ? project(l.pos) : null
      const show = !!p && free(p[0], p[1], l.hw, 10)
      l.el.style.display = show ? '' : 'none'
      if (show) {
        taken.push([p![0], p![1], l.hw, 10])
        l.el.style.transform = `translate(-50%,-50%) translate(${p![0]}px,${p![1]}px)`
      }
    }
  }
}
