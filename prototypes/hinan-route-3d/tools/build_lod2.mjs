// PLATEAU の建築物 LOD2（外壁写真つき 3D Tiles）を、このアプリ用の glb に変換する。
//
// 使い方:  node tools/build_lod2.mjs <tileset.json と data/ のあるフォルダ> public/lod2
// - 末端のタイルだけを使う（親のタイルは同じ建物の粗い版）
// - 座標を、このアプリの平面座標（東 x・北 y、three.js では X=x, Y=高さ, Z=-y）に直す
// - 地面の高低差は表示していないので、建物ごとに最も低い点を高さ 0 に合わせる
// - 写真は縦横を半分（最大 2048px）に縮め、形状は meshopt で圧縮する
// - 出力は glb。このあと tools/glb_to_gltf.mjs で JSON＋画像に分ける
// - LOD1 の建物（buildings.json）ごとに、どのタイルに LOD2 があるかを index.json に書く
import fs from 'fs'
import path from 'path'
import sharp from 'sharp'
import draco3d from 'draco3dgltf'
import { MeshoptEncoder } from 'meshoptimizer'
import { NodeIO } from '@gltf-transform/core'
import { KHRDracoMeshCompression, EXTTextureWebP, EXTMeshoptCompression } from '@gltf-transform/extensions'
import { dedup, prune, meshopt } from '@gltf-transform/functions'

const [src, out] = process.argv.slice(2)
const meta = JSON.parse(fs.readFileSync(path.join(out, '../data/meta.json')))
const O = meta.origin
const io = new NodeIO()
  .registerExtensions([KHRDracoMeshCompression, EXTTextureWebP, EXTMeshoptCompression])
  .registerDependencies({ 'draco3d.decoder': await draco3d.createDecoderModule(), 'meshopt.encoder': MeshoptEncoder })
await MeshoptEncoder.ready

function readB3dm(file) {
  const f = fs.readFileSync(file)
  const [ftj, ftb, btj, btb] = [12, 16, 20, 24].map((o) => f.readUInt32LE(o))
  const ft = JSON.parse(f.subarray(28, 28 + ftj).toString())
  const bt = JSON.parse(f.subarray(28 + ftj + ftb, 28 + ftj + ftb + btj).toString())
  const btbin = f.subarray(28 + ftj + ftb + btj, 28 + ftj + ftb + btj + btb)
  const g = f.subarray(28 + ftj + ftb + btj + btb)
  const jl = g.readUInt32LE(12)
  const j = JSON.parse(g.subarray(20, 20 + jl).toString())
  const rtc = j.extensions.CESIUM_RTC.center
  // CESIUM_RTC は読み込みライブラリが知らない拡張なので、中心だけ取り出して外す
  delete j.extensions
  j.extensionsUsed = j.extensionsUsed.filter((x) => x !== 'CESIUM_RTC')
  j.extensionsRequired = j.extensionsRequired.filter((x) => x !== 'CESIUM_RTC')
  let js = Buffer.from(JSON.stringify(j))
  while (js.length % 4) js = Buffer.concat([js, Buffer.from(' ')])
  const rest = g.subarray(20 + jl)
  const head = Buffer.alloc(20)
  head.write('glTF')
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(20 + js.length + rest.length, 8)
  head.writeUInt32LE(js.length, 12)
  head.write('JSON', 16)
  const dbl = (k) => Array.from({ length: ft.BATCH_LENGTH }, (_, i) => btbin.readDoubleLE(bt[k].byteOffset + i * 8))
  return { glb: Buffer.concat([head, js, rest]), rtc, n: ft.BATCH_LENGTH, box: ['_xmin', '_xmax', '_ymin', '_ymax'].map(dbl) }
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

const tileset = JSON.parse(fs.readFileSync(path.join(src, 'tileset.json')))
const leaves = []
;(function walk(n) {
  if (n.content?.uri && !n.children?.length) leaves.push(n.content.uri)
  for (const c of n.children ?? []) walk(c)
})(tileset.root)

fs.mkdirSync(out, { recursive: true })
const tiles = []
const feats = [] // [x0, x1, y0, y1, タイル番号]
let bytes = 0
for (const uri of leaves) {
  const { glb, rtc, n, box } = readB3dm(path.join(src, uri))
  const doc = await io.readBinary(new Uint8Array(glb))
  const [lon0, lat0] = geodetic(...rtc)
  const la = (lat0 * Math.PI) / 180, lo = (lon0 * Math.PI) / 180
  const E = [-Math.sin(lo), Math.cos(lo), 0]
  const N = [-Math.sin(la) * Math.cos(lo), -Math.sin(la) * Math.sin(lo), Math.cos(la)]
  const U = [Math.cos(la) * Math.cos(lo), Math.cos(la) * Math.sin(lo), Math.sin(la)]
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
  const cx = lx(lon0), cy = ly(lat0)
  // 1回目：建物ごとの最も低い高さ
  const prims = doc.getRoot().listMeshes().flatMap((m) => m.listPrimitives())
  const ground = new Float64Array(n).fill(Infinity)
  const cache = new Map()
  for (const p of prims) {
    const pos = p.getAttribute('POSITION'), bid = p.getAttribute('_BATCHID')
    const g = new Float64Array(pos.getCount() * 3), v = [0, 0, 0]
    for (let i = 0; i < pos.getCount(); i++) {
      pos.getElement(i, v)
      // glTF は Y が上。地心座標に直すには (x, -z, y)
      const q = geodetic(rtc[0] + v[0], rtc[1] - v[2], rtc[2] + v[1])
      g.set(q, i * 3)
      const b = bid.getScalar(i)
      if (q[2] < ground[b]) ground[b] = q[2]
    }
    cache.set(p, g)
  }
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
  for (const p of prims) {
    const pos = p.getAttribute('POSITION'), bid = p.getAttribute('_BATCHID'), nor = p.getAttribute('NORMAL')
    const g = cache.get(p), v = [0, 0, 0]
    const arr = new Float32Array(pos.getCount() * 3)
    for (let i = 0; i < pos.getCount(); i++) {
      const x = lx(g[i * 3]), y = ly(g[i * 3 + 1])
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
      arr[i * 3] = x - cx
      arr[i * 3 + 1] = g[i * 3 + 2] - ground[bid.getScalar(i)]
      arr[i * 3 + 2] = -(y - cy)
    }
    pos.setArray(arr)
    if (nor) {
      const na = new Float32Array(nor.getCount() * 3)
      for (let i = 0; i < nor.getCount(); i++) {
        nor.getElement(i, v)
        const q = [v[0], -v[2], v[1]]
        na.set([dot(q, E), dot(q, U), -dot(q, N)], i * 3)
      }
      nor.setArray(na)
    }
    p.setAttribute('_BATCHID', null)
  }
  for (const node of doc.getRoot().listNodes()) if (node.getMesh()) node.setTranslation([cx, 0, -cy])
  for (const tex of doc.getRoot().listTextures()) {
    const img = sharp(tex.getImage())
    const m = await img.metadata()
    const w = m.width <= 1024 ? m.width : Math.min(2048, Math.round(m.width / 2))
    tex.setImage(new Uint8Array(await img.resize({ width: w }).webp({ quality: 72 }).toBuffer())).setMimeType('image/webp')
  }
  for (const mat of doc.getRoot().listMaterials()) mat.setRoughnessFactor(1).setMetallicFactor(0)
  // 元の Draco 圧縮は外し、meshopt で圧縮し直す
  for (const e of doc.getRoot().listExtensionsUsed()) if (e.extensionName === 'KHR_draco_mesh_compression') e.dispose()
  await doc.transform(dedup(), prune(), meshopt({ encoder: MeshoptEncoder, level: 'medium' }))
  const i = tiles.length
  const file = `t${i}.glb`
  const buf = await io.writeBinary(doc)
  fs.writeFileSync(path.join(out, file), buf)
  bytes += buf.length
  tiles.push({ file, x0: Math.round(x0), x1: Math.round(x1), y0: Math.round(y0), y1: Math.round(y1) })
  for (let b = 0; b < n; b++) feats.push([lx(box[0][b]), lx(box[1][b]), ly(box[2][b]), ly(box[3][b]), i])
  if (i % 20 === 0) console.log(i, '/', leaves.length, (bytes / 1e6).toFixed(1), 'MB')
}

// LOD1 の建物ごとに、中心を含む LOD2 の建物（外接する四角が最も小さいもの）のタイルを探す
const buildings = JSON.parse(fs.readFileSync(path.join(out, '../data/buildings.json')))
const cover = buildings.map((b) => {
  const r = b[6]
  let x = 0, y = 0
  for (let k = 0; k < r.length; k += 2) { x += r[k] / 10; y += r[k + 1] / 10 }
  x /= r.length / 2; y /= r.length / 2
  let best = -1, area = Infinity
  for (const f of feats) {
    if (x < f[0] || x > f[1] || y < f[2] || y > f[3]) continue
    const a = (f[1] - f[0]) * (f[3] - f[2])
    if (a < area) { area = a; best = f[4] }
  }
  return best
})
fs.writeFileSync(path.join(out, 'index.json'), JSON.stringify({
  source: '3D都市モデル（Project PLATEAU）東京都中央区 2025年度 建築物モデル LOD2（国土交通省）',
  tiles, cover,
}))
console.log('tiles', tiles.length, 'features', feats.length, 'total', (bytes / 1e6).toFixed(1), 'MB', 'LOD1 covered', cover.filter((c) => c >= 0).length, '/', cover.length)
