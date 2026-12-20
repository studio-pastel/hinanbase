// glb を、glTF の JSON（形状は base64 で埋め込み）と画像ファイルに分ける。
// .glb を配れない配信先（拡張子が限られる所）でも使えるようにするため。
//
// 使い方:  node tools/glb_to_gltf.mjs <フォルダ>   （中の *.glb を *.gltf.json ＋ 画像に置き換える）
import fs from 'fs'
import path from 'path'
import { NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer'

const dir = process.argv[2]
await MeshoptDecoder.ready
await MeshoptEncoder.ready
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder, 'meshopt.encoder': MeshoptEncoder })
for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.glb'))) {
  const base = f.slice(0, -4)
  const doc = await io.read(path.join(dir, f))
  doc.getRoot().listTextures().forEach((t, i) => t.setURI(`${base}_${i}.${t.getMimeType() === 'image/png' ? 'png' : t.getMimeType() === 'image/jpeg' ? 'jpg' : 'webp'}`))
  doc.getRoot().listBuffers().forEach((b, i) => b.setURI(`${base}_${i}.bin`))
  const { json, resources } = await io.writeJSON(doc)
  for (const [uri, data] of Object.entries(resources)) {
    if (uri.endsWith('.bin')) {
      const buf = json.buffers.find((b) => b.uri === uri)
      buf.uri = 'data:application/octet-stream;base64,' + Buffer.from(data).toString('base64')
    } else fs.writeFileSync(path.join(dir, uri), data)
  }
  fs.writeFileSync(path.join(dir, `${base}.gltf.json`), JSON.stringify(json))
  fs.unlinkSync(path.join(dir, f))
}
if (fs.existsSync(path.join(dir, 'index.json'))) {
  const p = path.join(dir, 'index.json')
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replaceAll('.glb"', '.gltf.json"'))
}
console.log('done', dir)
