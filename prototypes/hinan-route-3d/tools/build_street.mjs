// PLATEAU の道路（LOD3）・都市設備（LOD3）・単独木（LOD3）を、このアプリ用の glb に変換する。
//
// 使い方:  node tools/build_street.mjs <道路のフォルダ> <都市設備のフォルダ> <単独木のフォルダ> public/street
//   各フォルダは tools/fetch_street.py が作る（tileset.json と data/）。
// - 末端のタイルだけを使う
// - 座標を、このアプリの平面座標（東 x・北 y、three.js では X=x, Y=高さ, Z=-y）に直す
// - このアプリは地面の高低差を表示していないので、道路は平らに置く。
//   設備と木は、その場所の道路の高さを 0 として置く
// - 都市高速道路（高架・掘割）は、地面の道路と重なるので入れない。道路より 3m 以上高い所にある設備も入れない
// - 道路は区分（車道・交差部・歩道・島）ごとの色を頂点に持たせる。写真は貼られていない
// - 設備と木の写真は最大 512px に縮める
// - 500m 四方ごとに 1 ファイル。出力は glb。このあと tools/glb_to_gltf.mjs で JSON＋画像に分ける
import fs from 'fs'
import path from 'path'
import sharp from 'sharp'
import draco3d from 'draco3dgltf'
import { MeshoptEncoder } from 'meshoptimizer'
import { NodeIO, Document } from '@gltf-transform/core'
import { KHRDracoMeshCompression, EXTTextureWebP, EXTMeshoptCompression } from '@gltf-transform/extensions'
import { dedup, prune, meshopt, weld } from '@gltf-transform/functions'

const [srcRoad, srcFrn, srcVeg, out] = process.argv.slice(2)
const meta = JSON.parse(fs.readFileSync(path.join(out, '../data/meta.json')))
const O = meta.origin
const io = new NodeIO()
  .registerExtensions([KHRDracoMeshCompression, EXTTextureWebP, EXTMeshoptCompression])
  .registerDependencies({ 'draco3d.decoder': await draco3d.createDecoderModule(), 'meshopt.encoder': MeshoptEncoder })
await MeshoptEncoder.ready

const CELL = 500
const ROAD_COLOR = { 車道部: [0.33, 0.34, 0.36], 車道交差部: [0.35, 0.36, 0.38], 歩道部: [0.7, 0.68, 0.63], 島: [0.58, 0.58, 0.55] }
const ROAD_Y = { 車道部: 0.03, 車道交差部: 0.03, 歩道部: 0.05, 島: 0.05 }
/** 路面に描かれたもの。道路のすぐ上に平らに置く */
const FLAT = new Set(['車道中央線', '停止線', '規制標示', '横断歩道', '車線境界線', '区画線', '道路標示', '車道外側線', '点字ブロック', 'マンホール', '指示標示', 'ハンドホール', '集水桝', '側溝', '路側', '電線共同溝'])

function readB3dm(file) {
  const f = fs.readFileSync(file)
  const [ftj, ftb, btj, btb] = [12, 16, 20, 24].map((o) => f.readUInt32LE(o))
  const bt = JSON.parse(f.subarray(28 + ftj + ftb, 28 + ftj + ftb + btj).toString())
  const g = f.subarray(28 + ftj + ftb + btj + btb)
  const jl = g.readUInt32LE(12)
  const j = JSON.parse(g.subarray(20, 20 + jl).toString())
  const rtc = j.extensions.CESIUM_RTC.center
  delete j.extensions.CESIUM_RTC
  if (!Object.keys(j.extensions).length) delete j.extensions
  j.extensionsUsed = j.extensionsUsed.filter((x) => x !== 'CESIUM_RTC')
  j.extensionsRequired = (j.extensionsRequired ?? []).filter((x) => x !== 'CESIUM_RTC')
  let js = Buffer.from(JSON.stringify(j))
  while (js.length % 4) js = Buffer.concat([js, Buffer.from(' ')])
  const rest = g.subarray(20 + jl)
  const head = Buffer.alloc(20)
  head.write('glTF')
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(20 + js.length + rest.length, 8)
  head.writeUInt32LE(js.length, 12)
  head.write('JSON', 16)
  return { glb: Buffer.concat([head, js, rest]), rtc, attrs: bt.attributes }
}

function geodetic(X, Y, Z) {
  const a = 6378137, f = 1 / 298.257222101, e2 = f * (2 - f)
  const lon = Math.atan2(Y, X), p = Math.hypot(X, Y)
  let lat = Math.atan2(Z, p * (1 - e2)), N = a
  for (let i = 0; i < 5; i++) {
    N = a / Math.sqrt(1 - e2 * Math.sin(lat) ** 2)
    lat = Math.atan2(Z + e2 * N * Math.sin(lat), p)
  }
  return [(lon * 180) / Math.PI, (lat * 180) / Math.PI, p / Math.cos(lat) - N]
}
const lx = (lon) => (lon - O.lon) * O.mx
const ly = (lat) => (lat - O.lat) * O.my

function leavesOf(src) {
  const t = JSON.parse(fs.readFileSync(path.join(src, 'tileset.json')))
  const l = []
  ;(function walk(n) {
    if (n.content?.uri && !n.children?.length) l.push(n.content.uri)
    for (const c of n.children ?? []) walk(c)
  })(t.root)
  return l
}

/** タイルを読み、プリミティブごとに 平面座標 (x, y, 標高)・法線・UV・番号・写真 を返す */
async function* prims(src) {
  for (const uri of leavesOf(src)) {
    const { glb, rtc, attrs } = readB3dm(path.join(src, uri))
    const doc = await io.readBinary(new Uint8Array(glb))
    const [lon0, lat0] = geodetic(...rtc)
    const la = (lat0 * Math.PI) / 180, lo = (lon0 * Math.PI) / 180
    const E = [-Math.sin(lo), Math.cos(lo), 0]
    const N = [-Math.sin(la) * Math.cos(lo), -Math.sin(la) * Math.sin(lo), Math.cos(la)]
    const U = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)]
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
    for (const p of doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives())) {
      const pos = p.getAttribute('POSITION'), bid = p.getAttribute('_BATCHID'), nor = p.getAttribute('NORMAL'), uv = p.getAttribute('TEXCOORD_0')
      const n = pos.getCount(), v = [0, 0, 0]
      const xyz = new Float64Array(n * 3), b = new Uint32Array(n)
      for (let i = 0; i < n; i++) {
        pos.getElement(i, v)
        const q = geodetic(rtc[0] + v[0], rtc[1] - v[2], rtc[2] + v[1])
        xyz[i * 3] = lx(q[0]); xyz[i * 3 + 1] = ly(q[1]); xyz[i * 3 + 2] = q[2]
        b[i] = bid ? bid.getScalar(i) : 0
      }
      let normal = null
      if (nor) {
        normal = new Float32Array(n * 3)
        for (let i = 0; i < n; i++) {
          nor.getElement(i, v)
          const q = [v[0], -v[2], v[1]]
          normal.set([dot(q, E), dot(q, U), -dot(q, N)], i * 3)
        }
      }
      const tex = p.getMaterial()?.getBaseColorTexture()
      yield { xyz, b, normal, uv: uv ? Float32Array.from(uv.getArray()) : null, idx: p.getIndices().getArray(), attrs, image: tex?.getImage() ?? null, color: p.getMaterial()?.getBaseColorFactor() ?? [1, 1, 1, 1] }
    }
  }
}

// ---- 1. 道路。平らに置きながら、道路の高さの格子を作る
const G = 5
const ground = new Map()
const gkey = (x, y) => Math.floor(x / G) * 100003 + Math.floor(y / G)
const note = (x, y, h) => {
  const k = gkey(x, y), c = ground.get(k)
  if (c === undefined || h < c) ground.set(k, h)
}
const cells = new Map() // "i,j" → { road: {pos, col, idx}, parts: [] }
const cellOf = (x, y) => {
  const k = `${Math.floor(x / CELL)},${Math.floor(y / CELL)}`
  if (!cells.has(k)) cells.set(k, { road: { pos: [], col: [] }, parts: [] })
  return cells.get(k)
}
let roadTri = 0, roadSkip = 0
for await (const p of prims(srcRoad)) {
  for (let t = 0; t < p.idx.length; t += 3) {
    const a = p.idx[t], b = p.idx[t + 1], c = p.idx[t + 2]
    const at = p.attrs[p.b[a]]
    if ((at.ancestors?.[0]?.['tran:function'] ?? '').includes('高速')) { roadSkip++; continue }
    const fn = at['tran:function']
    const col = ROAD_COLOR[fn] ?? ROAD_COLOR.車道部, y = ROAD_Y[fn] ?? 0.03
    const P = [a, b, c].map((i) => [p.xyz[i * 3], p.xyz[i * 3 + 1], p.xyz[i * 3 + 2]])
    // 三角形の中を約 2.5m おきに拾って、高さの格子に入れる
    const L = Math.max(Math.hypot(P[1][0] - P[0][0], P[1][1] - P[0][1]), Math.hypot(P[2][0] - P[0][0], P[2][1] - P[0][1]), Math.hypot(P[2][0] - P[1][0], P[2][1] - P[1][1]))
    const s = Math.min(60, Math.max(1, Math.ceil(L / 2.5)))
    for (let u = 0; u <= s; u++) for (let w = 0; w <= s - u; w++) {
      const fu = u / s, fw = w / s, fv = 1 - fu - fw
      note(P[0][0] * fv + P[1][0] * fu + P[2][0] * fw, P[0][1] * fv + P[1][1] * fu + P[2][1] * fw, P[0][2] * fv + P[1][2] * fu + P[2][2] * fw)
    }
    const cell = cellOf((P[0][0] + P[1][0] + P[2][0]) / 3, (P[0][1] + P[1][1] + P[2][1]) / 3)
    for (const q of P) { cell.road.pos.push(q[0], y, -q[1]); cell.road.col.push(...col) }
    roadTri++
  }
}
console.log('road triangles', roadTri, 'skipped (expressway)', roadSkip, 'ground cells', ground.size)

const gcache = new Map()
/** その場所の道路の高さ。近くに道路がなければ null */
function groundAt(x, y) {
  const k = gkey(x, y)
  if (gcache.has(k)) return gcache.get(k)
  const ci = Math.floor(x / G), cj = Math.floor(y / G)
  let best = null
  for (let r = 0; r <= 12 && best === null; r++) {
    for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) {
      if (Math.max(Math.abs(i), Math.abs(j)) !== r) continue
      const h = ground.get((ci + i) * 100003 + (cj + j))
      if (h !== undefined && (best === null || h < best)) best = h
    }
  }
  gcache.set(k, best)
  return best
}

// ---- 2. 設備と木
const stat = { kept: 0, high: 0, noGround: 0 }
async function addParts(src, kind) {
  for await (const p of prims(src)) {
    const n = p.b.length
    // 番号（地物）ごとに、道路からの高さの最小を見る
    const base = new Map()
    const gh = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const g = groundAt(p.xyz[i * 3], p.xyz[i * 3 + 1])
      gh[i] = g === null ? NaN : g
      const rel = g === null ? NaN : p.xyz[i * 3 + 2] - g
      const cur = base.get(p.b[i])
      if (cur === undefined || !(cur <= rel)) base.set(p.b[i], Number.isNaN(rel) ? (cur ?? NaN) : cur === undefined || Number.isNaN(cur) ? rel : Math.min(cur, rel))
    }
    const keep = new Map()
    for (const [b, v] of base) {
      if (Number.isNaN(v)) { stat.noGround++; keep.set(b, false) }
      else if (v > 3) { stat.high++; keep.set(b, false) }
      else { stat.kept++; keep.set(b, true) }
    }
    const idx = []
    for (let t = 0; t < p.idx.length; t += 3) if (keep.get(p.b[p.idx[t]])) idx.push(p.idx[t], p.idx[t + 1], p.idx[t + 2])
    if (!idx.length) continue
    const pos = new Float32Array(n * 3)
    let sx = 0, sy = 0, c = 0
    for (let i = 0; i < n; i++) {
      const b = p.b[i]
      if (!keep.get(b)) continue
      const fn = p.attrs[b]['frn:function']
      const x = p.xyz[i * 3], y = p.xyz[i * 3 + 1]
      // 地物の底を地面に合わせる。路面に描かれたものは道路のすぐ上に平らに置く
      const g = Number.isNaN(gh[i]) ? p.xyz[i * 3 + 2] : gh[i]
      const h = FLAT.has(fn) ? 0.07 : Math.max(0.05, p.xyz[i * 3 + 2] - g - Math.max(0, base.get(b)) + 0.05)
      pos[i * 3] = x; pos[i * 3 + 1] = h; pos[i * 3 + 2] = -y
      sx += x; sy += y; c++
    }
    cellOf(sx / c, sy / c).parts.push({ kind, pos, normal: p.normal, uv: p.uv, idx: Uint32Array.from(idx), image: p.image, color: p.color, flat: false })
  }
}
await addParts(srcFrn, 'frn')
await addParts(srcVeg, 'veg')
console.log('features', stat)

// ---- 3. 書き出し
fs.mkdirSync(out, { recursive: true })
for (const f of fs.readdirSync(out)) fs.unlinkSync(path.join(out, f))
const tiles = []
let bytes = 0
for (const [key, cell] of cells) {
  const [ci, cj] = key.split(',').map(Number)
  const cx = (ci + 0.5) * CELL, cy = (cj + 0.5) * CELL
  const doc = new Document()
  doc.createExtension(EXTTextureWebP).setRequired(true)
  const buf = doc.createBuffer()
  const scene = doc.createScene()
  const rel = (pos) => {
    const a = Float32Array.from(pos)
    for (let i = 0; i < a.length; i += 3) { a[i] -= cx; a[i + 2] += cy }
    return a
  }
  if (cell.road.pos.length) {
    const prim = doc.createPrimitive()
      .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(rel(cell.road.pos)).setBuffer(buf))
      .setAttribute('COLOR_0', doc.createAccessor().setType('VEC3').setArray(Float32Array.from(cell.road.col)).setBuffer(buf))
      .setMaterial(doc.createMaterial('road').setRoughnessFactor(1).setMetallicFactor(0))
    scene.addChild(doc.createNode('road').setMesh(doc.createMesh().addPrimitive(prim)).setTranslation([cx, 0, -cy]))
  }
  const texOf = new Map()
  for (const part of cell.parts) {
    const mat = doc.createMaterial(part.kind).setRoughnessFactor(1).setMetallicFactor(0).setBaseColorFactor(part.color)
    if (part.image) {
      const k = Buffer.from(part.image.buffer, part.image.byteOffset, Math.min(part.image.byteLength, 4096)).toString('base64') + part.image.byteLength
      if (!texOf.has(k)) {
        const img = sharp(part.image)
        const m = await img.metadata()
        const big = Math.max(m.width, m.height)
        const data = await (big > 512 ? img.resize({ width: Math.round((m.width * 512) / big) }) : img).webp({ quality: 74 }).toBuffer()
        texOf.set(k, doc.createTexture().setImage(new Uint8Array(data)).setMimeType('image/webp'))
      }
      mat.setBaseColorTexture(texOf.get(k))
    }
    const prim = doc.createPrimitive()
      .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(rel(part.pos)).setBuffer(buf))
      .setIndices(doc.createAccessor().setType('SCALAR').setArray(part.idx).setBuffer(buf))
      .setMaterial(mat)
    if (part.normal) prim.setAttribute('NORMAL', doc.createAccessor().setType('VEC3').setArray(part.normal).setBuffer(buf))
    if (part.uv) prim.setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(part.uv).setBuffer(buf))
    scene.addChild(doc.createNode(part.kind).setMesh(doc.createMesh().addPrimitive(prim)).setTranslation([cx, 0, -cy]))
  }
  doc.createExtension(EXTMeshoptCompression).setRequired(true)
  await doc.transform(weld(), dedup(), prune(), meshopt({ encoder: MeshoptEncoder, level: 'medium' }))
  const file = `s${tiles.length}.glb`
  const bin = await io.writeBinary(doc)
  fs.writeFileSync(path.join(out, file), bin)
  bytes += bin.length
  tiles.push({ file, x0: ci * CELL, x1: (ci + 1) * CELL, y0: cj * CELL, y1: (cj + 1) * CELL })
}
fs.writeFileSync(path.join(out, 'index.json'), JSON.stringify({
  source: '3D都市モデル（Project PLATEAU）東京都中央区 2025年度 交通（道路）モデル LOD3・都市設備モデル LOD3・植生モデル（単独木）LOD3（国土交通省）',
  tiles,
}))
console.log('tiles', tiles.length, 'total', (bytes / 1e6).toFixed(1), 'MB')
