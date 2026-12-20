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
  const [meta, buildings, roads, shelters, water, flood, surge, towns] = await Promise.all([
    json<AppData['meta']>('meta.json'),
    json<AppData['buildings']>('buildings.json'),
    json<AppData['roads']>('roads.json'),
    json<AppData['shelters']>('shelters.json'),
    json<AppData['water']>('water.json'),
    grid('depth_flood.json'),
    grid('depth_surge.json'),
    json<AppData['towns']>('towns.json'),
  ])
  // 津波の想定浸水深（東京都）。無ければ「地震」に水の表示を出さない
  let tsunami: Uint16Array | null = null
  try {
    const r = await fetch('./data/depth_tsunami.json')
    if (r.ok) tsunami = Uint16Array.from((await r.json()) as number[])
  } catch {
    tsunami = null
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
  return { meta, buildings, roads, shelters, water, depth: { flood, surge, tsunami }, towns, signals, stations, bridges, waters, exterior }
}

/** その災害の種類で使う想定浸水深の升目。地震は津波の想定。無ければ null */
export function depthGrid(data: AppData, mode: Mode): Uint16Array | null {
  if (mode === 'flood' || mode === 'surge') return data.depth[mode]
  if (mode === 'quake') return data.depth.tsunami
  return null
}

/** その地点の想定浸水深(m)。値の無い地点は null（0 ではない）。津波では「このデータに浸水の升目がない」も null */
export function depthAt(data: AppData, mode: Mode, x: number, y: number): number | null {
  const grid = depthGrid(data, mode)
  if (!grid) return null
  const g = data.meta.grid
  const i = Math.round((x - g.x0) / g.size)
  const j = Math.round((y - g.y0) / g.size)
  if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return null
  const v = grid[j * g.nx + i]
  return v === NO_DEPTH ? null : v / 100
}

export function toLocal(meta: Meta, lon: number, lat: number): { x: number; y: number } {
  return { x: (lon - meta.origin.lon) * meta.origin.mx, y: (lat - meta.origin.lat) * meta.origin.my }
}

export function inArea(meta: Meta, x: number, y: number): boolean {
  const g = meta.grid
  return x >= g.x0 && y >= g.y0 && x <= g.x0 + g.nx * g.size && y <= g.y0 + g.ny * g.size
}
