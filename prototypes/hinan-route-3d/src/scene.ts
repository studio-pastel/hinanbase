// 3D 表示。データの座標は東がx・北がy（m）。three.js では X=東, Y=高さ, Z=南 にする。
import * as THREE from 'three'
import { MapControls } from 'three/examples/jsm/controls/MapControls.js'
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

export type CameraMode = 'free' | 'follow' | 'eye'

function hash(i: number): number {
  const x = Math.sin(i * 127.1 + 311.7) * 43758.5453
  return x - Math.floor(x)
}

export class Scene3D {
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly camera: THREE.PerspectiveCamera
  readonly controls: MapControls
  private sun: THREE.DirectionalLight
  private shadowFocus = new THREE.Vector3(1e9, 0, 0)
  private shadowHalf = 0
  private wallMesh!: THREE.Mesh
  private roofMeshes: THREE.Mesh[] = []
  private wallColors: Record<'neutral' | 'flood' | 'surge', THREE.BufferAttribute> = {} as never
  private roofColors: Record<'neutral' | 'flood' | 'surge', THREE.BufferAttribute>[] = []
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
    this.scene.add(new THREE.HemisphereLight('#dfeaf5', '#8f8776', 1.35))
    this.sun = new THREE.DirectionalLight('#fff1d8', 2.3)
    this.sun.castShadow = true
    this.sun.shadow.mapSize.set(this.mobile ? 1024 : 2048, this.mobile ? 1024 : 2048)
    this.sun.shadow.bias = -0.0006
    this.sun.shadow.normalBias = 0.6
    this.scene.add(this.sun, this.sun.target)

    this.buildGround()
    this.buildRoads()
    this.buildBuildings()
    this.scene.add(this.routeGroup, this.markerGroup)
    this.homeMarker = this.makeHome()
    this.homeMarker.visible = false
    this.scene.add(this.homeMarker)
    this.human.group.visible = false
    this.scene.add(this.human.group)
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
    sky.renderOrder = -10
    sky.frustumCulled = false
    this.scene.add(sky)
    this.scene.background = new THREE.Color(HORIZON)
  }

  /** 地面。航空写真を貼る。写真の範囲の外は水面の色の板 */
  private buildGround() {
    const g = this.data.meta.grid
    const w = g.nx * g.size
    const h = g.ny * g.size
    const base = new THREE.Mesh(new THREE.PlaneGeometry(w + 9000, h + 9000), new THREE.MeshLambertMaterial({ color: '#8fa3ad' }))
    base.rotation.x = -Math.PI / 2
    base.position.set(g.x0 + w / 2, -0.3, -(g.y0 + h / 2))
    this.scene.add(base)
    const loader = new THREE.TextureLoader()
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

  private buildBuildings() {
    const chunks = this.data.photo.chunks
    const wall = { pos: [] as number[], nor: [] as number[], uv: [] as number[], seed: [] as number[], idx: [] as number[],
      neutral: [] as number[], flood: [] as number[], surge: [] as number[] }
    const roofs = chunks.map(() => ({ pos: [] as number[], uv: [] as number[], idx: [] as number[],
      neutral: [] as number[], flood: [] as number[], surge: [] as number[] }))
    const tones = WALL_TONES.map((c) => new THREE.Color(c))
    this.data.buildings.forEach((b, bi) => {
      const ring = b[6]
      const n = ring.length / 2
      const hgt = b[0] === null ? 0.3 : b[0] / 10 // 高さが無い建物は外形だけを地面に描く
      const seed = hash(bi)
      const tone = tones[Math.floor(hash(bi + 0.5) * tones.length)].toArray()
      const cf = depthColor(b[1] === null ? null : b[1] / 100).toArray()
      const cs = depthColor(b[2] === null ? null : b[2] / 100).toArray()
      let cx = 0, cy = 0
      // 壁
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
      const r = roofs[ci]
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

    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.Float32BufferAttribute(wall.pos, 3))
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(wall.nor, 3))
    geo.setAttribute('wallUv', new THREE.Float32BufferAttribute(wall.uv, 2))
    geo.setAttribute('bseed', new THREE.Float32BufferAttribute(wall.seed, 1))
    for (const k of ['neutral', 'flood', 'surge'] as const) this.wallColors[k] = new THREE.Float32BufferAttribute(wall[k], 3)
    geo.setAttribute('color', this.wallColors.neutral)
    geo.setIndex(wall.idx)
    const mat = new THREE.MeshLambertMaterial({ vertexColors: true })
    // 外壁に窓の並びを描く。窓の位置や数のデータは無いので、階高 約3.3m・間口 約3.2m の見た目上の模様
    mat.onBeforeCompile = (sh) => {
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
    this.wallMesh = new THREE.Mesh(geo, mat)
    this.wallMesh.castShadow = true
    this.wallMesh.receiveShadow = true
    this.scene.add(this.wallMesh)

    const loader = new THREE.TextureLoader()
    roofs.forEach((r, i) => {
      if (!r.idx.length) {
        this.roofColors.push({} as never)
        return
      }
      const rg = new THREE.BufferGeometry()
      rg.setAttribute('position', new THREE.Float32BufferAttribute(r.pos, 3))
      rg.setAttribute('uv', new THREE.Float32BufferAttribute(r.uv, 2))
      const cols = {} as Record<'neutral' | 'flood' | 'surge', THREE.BufferAttribute>
      for (const k of ['neutral', 'flood', 'surge'] as const) cols[k] = new THREE.Float32BufferAttribute(r[k], 3)
      this.roofColors.push(cols)
      rg.setAttribute('color', cols.neutral)
      rg.setIndex(r.idx)
      rg.computeVertexNormals()
      const rm = new THREE.MeshLambertMaterial({ vertexColors: true, color: '#cfcfcf' })
      this.loadPhoto(loader, chunks[i].file, (tex) => {
        rm.map = tex
        rm.color.set('#ffffff')
        rm.needsUpdate = true
        this.needsRender = true
      })
      const mesh = new THREE.Mesh(rg, rm)
      mesh.castShadow = true
      mesh.receiveShadow = true
      this.roofMeshes[i] = mesh
      this.scene.add(mesh)
    })
  }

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
      const y = w <= 2 ? 0.07 : 0.05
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
          vec3 shallow = vec3(0.47, 0.52, 0.47);
          vec3 deep = vec3(0.20, 0.30, 0.34);
          vec3 col = mix(shallow, deep, t);
          float near = 1.0 - smoothstep(60.0, 400.0, vDist);
          float w = wave(vW.xz) * near;
          col += vec3(0.10, 0.12, 0.13) * w * 0.5;
          // 遠くの水面は空を映して明るく見える
          float graze = smoothstep(80.0, 1500.0, vDist);
          col = mix(col, vec3(0.62, 0.72, 0.80), graze * 0.55);
          float alpha = mix(0.55, 0.9, t);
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
    this.wallMesh.geometry.setAttribute('color', this.wallColors[key])
    this.roofMeshes.forEach((m, i) => m.geometry.setAttribute('color', this.roofColors[i][key]))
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
    this.applyColors()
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
    const off = new THREE.Color('#6b7785')
    for (const leg of legs) {
      let c = base
      if (!leg.edge) c = off
      else {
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
    this.routeMat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, depthTest: this.cameraMode !== 'free', transparent: true, opacity: 0.9 })
    const m = new THREE.Mesh(geo, this.routeMat)
    m.renderOrder = 10
    m.frustumCulled = false
    this.routeGroup.add(m)
    this.applyRouteWidth()
  }

  private routeCenter = new Float32Array(0)
  private routeSide: number[] = []

  /** 上から見るときは太く、歩く視点では足もとの細い線にする */
  private applyRouteWidth() {
    const m = this.routeGroup.children[0] as THREE.Mesh | undefined
    if (!m) return
    const walk = this.cameraMode !== 'free'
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
    const hits = ray.intersectObjects([this.wallMesh, ...this.roofMeshes.filter(Boolean)], false)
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
    g.visible = this.cameraMode !== 'eye'
    g.scale.setScalar(this.cameraMode === 'free' ? Math.max(1, this.camera.position.distanceTo(g.position) / 55) : 1)
    this.human.update(dt, moving, pace)
    if (this.cameraMode !== 'free') {
      const h = -g.rotation.y
      const fx = Math.sin(h), fz = -Math.cos(h)
      const eye = this.cameraMode === 'eye'
      const want = eye ? new THREE.Vector3(x + fx * 0.1, 1.58, -y + fz * 0.1) : new THREE.Vector3(x - fx * 6.2, 3.1, -y - fz * 6.2)
      const look = eye ? new THREE.Vector3(x + fx * 12, 1.45, -y + fz * 12) : new THREE.Vector3(x + fx * 5, 1.35, -y + fz * 5)
      const k = this.snap ? 1 : Math.min(1, dt * 4.5)
      this.snap = false
      this.camera.position.lerp(want, k)
      this.controls.target.lerp(look, k)
      this.camera.lookAt(this.controls.target)
    }
    this.needsRender = true
  }

  private snap = false

  setCameraMode(m: CameraMode) {
    const was = this.cameraMode
    this.cameraMode = m
    this.fly?.done()
    this.fly = null
    this.controls.enabled = m === 'free'
    this.homeMarker.visible = m === 'free' && this.hasHome
    this.markerGroup.visible = m === 'free'
    this.roadMesh.visible = m !== 'free'
    if (this.routeMat) this.routeMat.depthTest = m !== 'free'
    this.applyRouteWidth()
    if (m !== 'free' && was === 'free') this.snap = true
    if (m === 'free' && was !== 'free' && this.human.group.visible) {
      // 歩く視点から戻るときは、歩いている人の上空へ引く
      const a = this.human.group.position
      this.controls.target.set(a.x, 0, a.z)
      this.camera.position.set(a.x - 60, 150, a.z + 130)
      this.controls.update()
    }
    this.needsRender = true
  }

  hideAvatar() {
    this.human.group.visible = false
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
    fog.near = Math.max(900, cd * 1.1)
    fog.far = Math.max(6500, cd * 5)
    this.updateShadow()
    this.renderer.render(this.scene, this.camera)
    const r = this.canvas.getBoundingClientRect()
    for (const l of this.labels) {
      const p = l.pos.clone().project(this.camera)
      const show = this.cameraMode === 'free' && p.z < 1 && Math.abs(p.x) < 1.1 && Math.abs(p.y) < 1.1
      l.el.style.display = show ? '' : 'none'
      if (show) l.el.style.transform = `translate(-50%,-100%) translate(${((p.x + 1) / 2) * r.width}px,${((1 - p.y) / 2) * r.height}px)`
    }
  }
}
