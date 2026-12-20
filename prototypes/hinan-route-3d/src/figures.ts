// 浸水の深さを、大人・こども・ベビーカー・車椅子と見比べる図。画面には依存しない（SVG の文字列を返す）。

/** 図に描く寸法(m)。 */
export const FIGURES = {
  /** 3D の歩く人と同じ高さ */
  adult: 1.7,
  /** 6歳（小学1年）の全国平均身長。男子116.7cm・女子115.8cm（文部科学省 学校保健統計調査 令和6年度）を丸めた値 */
  child: 1.16,
  /** ベビーカーの座面の高さ。製品によって違う。基準値ではなく、絵を描くための目安 */
  strollerSeat: 0.5,
  /** 車椅子の座面の高さ。JIS T 9201 に座面高さの規定はなく、製品によって違う。絵を描くための目安 */
  wheelchairSeat: 0.45,
}

const S = 40 // 1m を何画素で描くか
const GROUND = 92
const TOP_M = 2.1 // これより深い水は、図の上端まで

/** 深さに対する、それぞれの一言 */
export function figureWords(d: number): { adult: string; child: string; stroller: string; wheelchair: string } {
  const adult = d <= 0 ? '浸水なし' : d < 0.5 ? 'ひざより下' : d < 1 ? 'ひざ〜腰' : d < FIGURES.adult ? '腰〜頭' : '頭より上'
  const child = d <= 0 ? '浸水なし' : d >= FIGURES.child ? '身長より深い' : `身長の約${Math.max(5, Math.round((d / FIGURES.child) * 20) * 5)}%`
  const seat = (h: number) => (d <= 0 ? '浸水なし' : d < h ? '座面より下' : '座面より上')
  return { adult, child, stroller: seat(FIGURES.strollerSeat), wheelchair: seat(FIGURES.wheelchairSeat) }
}

const y = (m: number) => GROUND - m * S

function person(cx: number, h: number): string {
  const head = h * 0.068 * S
  const sh = y(h * 0.82)
  const hip = y(h * 0.5)
  const w = h * 0.13 * S
  return `<circle cx="${cx}" cy="${y(h) + head}" r="${head}"/>
    <rect x="${cx - w}" y="${sh}" width="${w * 2}" height="${hip - sh + 2}" rx="${w * 0.55}"/>
    <rect x="${cx - w}" y="${hip - 2}" width="${w * 0.9}" height="${GROUND - hip + 2}" rx="${w * 0.4}"/>
    <rect x="${cx + w * 0.1}" y="${hip - 2}" width="${w * 0.9}" height="${GROUND - hip + 2}" rx="${w * 0.4}"/>`
}

function stroller(cx: number): string {
  const seat = y(FIGURES.strollerSeat)
  return `<circle cx="${cx - 9}" cy="${GROUND - 4}" r="4"/><circle cx="${cx + 9}" cy="${GROUND - 4}" r="4"/>
    <path d="M${cx - 10} ${seat} h17 v-9 a9 9 0 0 0 -9 -9 h-8 z"/>
    <path d="M${cx - 9} ${GROUND - 6} L${cx - 4} ${seat} M${cx + 9} ${GROUND - 6} L${cx + 4} ${seat} M${cx + 7} ${seat} L${cx + 15} ${y(1.0)} h5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>`
}

function wheelchair(cx: number): string {
  const seat = y(FIGURES.wheelchairSeat)
  const top = 1.28 // 座った人の頭の高さ（絵の目安）
  const head = 4
  return `<circle cx="${cx - 2}" cy="${GROUND - 12}" r="11" fill="none" stroke="currentColor" stroke-width="2.4"/>
    <circle cx="${cx + 13}" cy="${GROUND - 3}" r="3"/>
    <path d="M${cx - 9} ${seat - 16} V${seat} H${cx + 9} V${GROUND - 6}" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${cx - 3}" cy="${y(top) + head}" r="${head}"/>
    <rect x="${cx - 7}" y="${y(top) + head * 2}" width="8" height="${seat - y(top) - head * 2}" rx="3.5"/>
    <rect x="${cx - 6}" y="${seat - 6}" width="15" height="6" rx="3"/>
    <rect x="${cx + 5}" y="${seat - 5}" width="5.5" height="${GROUND - seat - 1}" rx="2.7"/>`
}

/**
 * 深さ d(m) の水を、4つの姿に重ねた図。d が null のときは水を描かない。
 * dark は濃い背景の上に置くとき。
 */
export function figuresSvg(d: number | null, dark = false): string {
  const cols: [number, string, string, string][] = [
    [28, '大人', person(28, FIGURES.adult), 'adult'],
    [83, 'こども', person(83, FIGURES.child), 'child'],
    [138, 'ベビーカー', stroller(136), 'stroller'],
    [193, '車椅子', wheelchair(192), 'wheelchair'],
  ]
  const words = d === null ? null : figureWords(d)
  const level = d === null || d <= 0 ? null : y(Math.min(d, TOP_M))
  const ink = dark ? '#e2e8f0' : '#334155'
  const sub = dark ? '#cbd5e1' : '#64748b'
  const grid = [0.5, 1, 1.5, 2].map((m) => `<line x1="0" x2="220" y1="${y(m)}" y2="${y(m)}" stroke="${sub}" stroke-opacity="0.28" stroke-dasharray="2 3"/><text x="219" y="${y(m) - 2}" text-anchor="end" font-size="7" fill="${sub}">${m}m</text>`).join('')
  return `<svg class="figures" viewBox="0 0 220 122" role="img" aria-label="浸水の深さと、大人・こども・ベビーカー・車椅子の比較">
    ${grid}
    <g fill="${ink}" color="${ink}">${cols.map((c) => c[2]).join('')}</g>
    ${level === null ? '' : `<rect x="0" y="${level}" width="220" height="${GROUND - level}" fill="#2563eb" fill-opacity="0.5"/><line x1="0" x2="220" y1="${level}" y2="${level}" stroke="#60a5fa" stroke-width="1.6"/>`}
    <line x1="0" x2="220" y1="${GROUND}" y2="${GROUND}" stroke="${ink}" stroke-width="1.4"/>
    ${cols.map((c) => `<text x="${c[0]}" y="${GROUND + 11}" text-anchor="middle" font-size="8.5" font-weight="700" fill="${ink}">${c[1]}</text>${words ? `<text x="${c[0]}" y="${GROUND + 22}" text-anchor="middle" font-size="7.5" fill="${sub}">${words[c[3] as keyof typeof words]}</text>` : ''}`).join('')}
  </svg>`
}
