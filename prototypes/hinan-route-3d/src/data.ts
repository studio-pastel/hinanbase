import type { AppData, Meta, Mode } from './types'
import { NO_DEPTH } from './types'

async function json<T>(name: string): Promise<T> {
  const r = await fetch(`./data/${name}`)
  if (!r.ok) throw new Error(`${name} を読み込めませんでした`)
  return r.json()
}

async function grid(name: string): Promise<Uint16Array> {
  return Uint16Array.from(await json<number[]>(name))
}

export async function loadData(): Promise<AppData> {
  const [meta, buildings, roads, shelters, water, flood, surge, towns, photo] = await Promise.all([
    json<AppData['meta']>('meta.json'),
    json<AppData['buildings']>('buildings.json'),
    json<AppData['roads']>('roads.json'),
    json<AppData['shelters']>('shelters.json'),
    json<AppData['water']>('water.json'),
    grid('depth_flood.json'),
    grid('depth_surge.json'),
    json<AppData['towns']>('towns.json'),
    fetch('./photo/photo.json').then((r) => {
      if (!r.ok) throw new Error('photo.json を読み込めませんでした')
      return r.json() as Promise<AppData['photo']>
    }),
  ])
  // 外壁写真つきの建物は大きいので同梱しない配り方もある。無ければ箱の建物だけで表示する
  let lod2: AppData['lod2'] = null
  try {
    const r = await fetch('./lod2/index.json')
    if (r.ok) lod2 = await r.json()
  } catch {
    lod2 = null
  }
  // 道路・設備・木（PLATEAU LOD3）も、同梱されていなければ使わない
  let street: AppData['street'] = null
  try {
    const r = await fetch('./street/index.json')
    if (r.ok) street = await r.json()
  } catch {
    street = null
  }
  // 交差点の名前は無くても動かす
  let signals: AppData['signals'] = []
  let stations: AppData['stations'] = []
  let bridges: AppData['bridges'] = []
  let waters: AppData['waters'] = []
  try {
    const r = await fetch('./data/places.json')
    if (r.ok) {
      const j = await r.json()
      signals = j.signals ?? []
      stations = j.stations ?? []
      bridges = j.bridges ?? []
      waters = j.waters ?? []
    }
  } catch {
    signals = []
  }
  // 外観写真は、見つかった施設の分だけある
  let exterior: AppData['exterior'] = {}
  try {
    const r = await fetch('./shelters/exterior.json')
    if (r.ok) exterior = await r.json()
  } catch {
    exterior = {}
  }
  return { meta, buildings, roads, shelters, water, depth: { flood, surge }, photo, towns, lod2, street, signals, stations, bridges, waters, exterior }
}

/** その地点の想定浸水深(m)。近くに値を持つ建物が無い地点は null（0 ではない） */
export function depthAt(data: AppData, mode: Mode, x: number, y: number): number | null {
  if (mode !== 'flood' && mode !== 'surge') return null
  const g = data.meta.grid
  const i = Math.round((x - g.x0) / g.size)
  const j = Math.round((y - g.y0) / g.size)
  if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return null
  const v = data.depth[mode][j * g.nx + i]
  return v === NO_DEPTH ? null : v / 100
}

export function toLocal(meta: Meta, lon: number, lat: number): { x: number; y: number } {
  return { x: (lon - meta.origin.lon) * meta.origin.mx, y: (lat - meta.origin.lat) * meta.origin.my }
}

export function inArea(meta: Meta, x: number, y: number): boolean {
  const g = meta.grid
  return x >= g.x0 && y >= g.y0 && x <= g.x0 + g.nx * g.size && y <= g.y0 + g.ny * g.size
}
