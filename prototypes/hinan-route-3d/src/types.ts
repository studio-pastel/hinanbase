export type Mode = 'flood' | 'surge' | 'quake' | 'fire'

export const MODE_LABEL: Record<Mode, string> = {
  flood: '洪水',
  surge: '高潮',
  quake: '地震',
  fire: '大規模な火事',
}

export interface Meta {
  area: string
  origin: { lon: number; lat: number; mx: number; my: number }
  bbox: [number, number, number, number]
  grid: { x0: number; y0: number; nx: number; ny: number; size: number; reach: number }
  roadClasses: string[]
  rivers: string[]
  sources: { what: string; name: string; by: string; license: string; via: string }[]
}

/** [高さdm, 洪水cm, 高潮cm, 階数, 用途, 耐火, 外形(dm)] 。値が無い項目は null */
export type BuildingRow = [number | null, number | null, number | null, number | null, number, number, number[]]

/** [a, b, 長さm, 種別, 橋, トンネル, 幅員m, 洪水m, 高潮m, 道路名番号, 途中の点] */
export type EdgeRow = [number, number, number, number, 0 | 1, 0 | 1, number | null, number | null, number | null, number, number[]]

export interface Roads {
  nodes: [number, number][]
  names: (string | null)[]
  edges: EdgeRow[]
}

export interface Shelter {
  name: string
  addr: string
  muni: string
  x: number
  y: number
  node: number
  nodeDist: number
  kinds: string[]
  note: string | null
}

export interface WaterPoly {
  n: string | null
  p: number[]
}

export interface AppData {
  meta: Meta
  buildings: BuildingRow[]
  roads: Roads
  shelters: Shelter[]
  water: WaterPoly[]
  /** 想定浸水深グリッド(cm)。65535 は「データなし」 */
  depth: { flood: Uint16Array; surge: Uint16Array }
  /** 航空写真。範囲を分割した画像と、それぞれの位置(m) */
  photo: Photo
  /** 町丁目の名前と代表点(m)。住所の入力に使う */
  towns: Town[]
  /** 外壁写真つきの建物（PLATEAU LOD2）。同梱されていないときは null */
  lod2: Lod2 | null
  /** 道路の区分・路面の標示・信号や柵・木（PLATEAU LOD3）。500m 四方ごと。同梱されていないときは null */
  street: { source: string; tiles: { file: string; x0: number; x1: number; y0: number; y1: number }[] } | null
  /** 名前のある交差点（信号機の名前）。[x, y, 名前] */
  signals: [number, number, string][]
  /** 地図に重ねる名前（駅・橋・川）。[x, y, 名前] */
  stations: [number, number, string][]
  bridges: [number, number, string][]
  waters: [number, number, string][]
  /** 避難場所の外観写真（ある施設だけ）。キーは shelters.json の並び順の番号 */
  exterior: Record<string, ExteriorPhoto>
}

export interface ExteriorPhoto {
  file: string
  author: string
  license: string
  licenseUrl: string
  /** 出典のページ（Wikimedia Commons） */
  page: string
  title: string
}

export interface Lod2 {
  source: string
  tiles: { file: string; x0: number; x1: number; y0: number; y1: number }[]
  /** buildings.json の建物ごとに、LOD2 が入っているタイルの番号。無ければ -1 */
  cover: number[]
}

export interface Photo {
  source: string
  zoom: number
  chunks: { file: string; x0: number; x1: number; y0: number; y1: number }[]
  /** 範囲の外まで覆う粗い写真（引いて見たとき用） */
  wide?: { file: string; x0: number; x1: number; y0: number; y1: number }
}

export interface Town {
  n: string
  x: number
  y: number
  /** 番（街区）ごとの代表点。[番, x, y] */
  b: [string, number, number][]
}

export const NO_DEPTH = 65535
