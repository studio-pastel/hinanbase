import './style.css'
import { depthAt, inArea, loadData, toLocal } from './data'
import { buildGraph, formatMinutes, plan, pointAt, SPEEDS, toPolyline } from './graph'
import type { Candidate, Graph, Plan, Polyline, Route, RouteKind } from './graph'
import { HOUSING_LABEL, MEMBER_LABEL, PHASES, SOURCES, stepsFor } from './guide'
import type { Housing, Member } from './guide'
import { DEPTH_BANDS, RANK_COLORS, Map2D } from './map2d'
import { formatSpan, limitHours, Timeline } from './timeline'
import { FIGURES, figureWords, figuresSvg } from './figures'
import type { TimelineData } from './timeline'
import { MODE_LABEL } from './types'
import amenityDefs from '../../../config/amenity-defs.json'
import type { AppData, Mode, Shelter, Town } from './types'
import { buildNav, nextStep, stepText, streetName } from './nav'
import type { Nav } from './nav'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
const m = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)}km` : `${Math.round(v)}m`)

const svg = (d: string, fill = false) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true" ${fill ? 'fill="currentColor"' : 'fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"'}><path d="${d}"/></svg>`
const ICON = {
  play: svg('M8 5v14l11-7z', true),
  pause: svg('M6 5h4v14H6zM14 5h4v14h-4z', true),
  close: svg('M6 6l12 12M18 6L6 18'),
  prev: svg('M15 5l-7 7 7 7'),
  next: svg('M9 5l7 7-7 7'),
  pin: svg('M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.800-7 11-7 11zM12 12.500a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5z'),
  more: svg('M5 7h14M5 12h14M5 17h14'),
  drop: svg('M12 3.500s6 6.300 6 10.500a6 6 0 0 1-12 0c0-4.200 6-10.500 6-10.500z'),
  straight: svg('M12 20V5M6 11l6-6 6 6'),
  left: svg('M19 20v-6a4 4 0 0 0-4-4H6M10 6l-4 4 4 4'),
  right: svg('M5 20v-6a4 4 0 0 1 4-4h9M14 6l4 4-4 4'),
  arrive: svg('M6 21V4M6 5h11l-2.500 4L17 13H6'),
}
const STEP_ICON: Record<string, string> = { start: ICON.straight, straight: ICON.straight, street: ICON.straight, left: ICON.left, right: ICON.right, arrive: ICON.arrive }

/** 下の操作バーと字幕に隠れる高さを、地図の中心合わせに伝える */
function inset() {
  // 広い画面では下の面は左に寄るので、地図の見える範囲は狭めない
  scene.setBottomInset(window.innerWidth > 720 ? 0 : $('bottom').offsetHeight)
}

// 画面をまたいで覚えておく設定
interface Settings {
  mode: Mode
  home: { x: number; y: number } | null
  homeName: string | null
  tint: boolean
  seenHelp: boolean
  speed: string
  avoidSteps: boolean
  housing: Housing
  members: Member[]
  done: string[]
}
const KEY = 'hinan-route-3d'
const settings: Settings = {
  mode: 'surge', // 中央区では高潮の想定浸水が洪水より広く深い
  home: null,
  homeName: null,
  tint: false,
  seenHelp: false,
  speed: 'evac',
  avoidSteps: false,
  housing: 'lowrise',
  members: [],
  done: [],
  ...JSON.parse(localStorage.getItem(KEY) ?? '{}'),
}
const save = () => localStorage.setItem(KEY, JSON.stringify(settings))

/** 災害の種類の切り替えに出す、ふだんの言葉。指定緊急避難場所の区分（洪水・高潮…）は MODE_LABEL */
const MODE_TAB: Record<Mode, string> = { flood: '大雨', surge: '台風', quake: '地震', fire: '火事' }
const MODE_HINT: Record<Mode, string> = {
  flood: '大雨で川があふれる想定（洪水）',
  surge: '台風で海面が上がる想定（高潮）',
  quake: '揺れのあとに逃げる場所。地図の色は津波の想定（東京都）。倒壊・火災の想定は入っていません',
  fire: '大規模な火事のときに逃げる場所。延焼の想定は、この地図に入っていません',
}
const KIND_LABEL: Record<string, string> = { flood: '洪水', surge: '高潮', quake: '地震', fire: '大規模な火事', tsunami: '津波', inland: '内水氾濫' }

/** 家族の構成から、歩く速さと階段の扱いを決める（「くわしく」で変えられる） */
function applyHousehold() {
  const slow = settings.members.some((k) => k === 'infant' || k === 'elder' || k === 'wheelchair')
  settings.speed = slow ? 'slow' : 'evac'
  settings.avoidSteps = settings.members.some((k) => k === 'infant' || k === 'wheelchair')
}
function householdNote(): string {
  const sp = SPEEDS.find((x) => x.id === settings.speed) ?? SPEEDS[0]
  return `歩く速さ：${sp.label}／階段：${settings.avoidSteps ? '避ける' : '通る'}`
}

/** 水の深さを出す災害の種類か。地震は、津波の想定データがあるときだけ */
function waterMode(): boolean {
  return settings.mode === 'flood' || settings.mode === 'surge' || (settings.mode === 'quake' && !!data.depth.tsunami)
}
const tsunamiMode = () => settings.mode === 'quake' && !!data.depth.tsunami

/** 経路の区間ごとの想定浸水深。洪水・高潮は道路の区間の値、津波は区間の点の升目の最大 */
function legDepth(leg: Route['legs'][number]): number | null {
  if (tsunamiMode()) {
    let mx: number | null = null
    for (const [x, y] of leg.pts) {
      const d = depthAt(data, 'quake', x, y)
      if (d !== null) mx = mx === null ? d : Math.max(mx, d)
    }
    return mx
  }
  return leg.edge ? (settings.mode === 'flood' ? leg.edge[7] : leg.edge[8]) : null
}
function routeDepthMax(r: Route): number | null {
  if (!tsunamiMode()) return r.summary.depthMax
  let mx: number | null = null
  for (const leg of r.legs) {
    const d = legDepth(leg)
    if (d !== null) mx = mx === null ? d : Math.max(mx, d)
  }
  return mx
}
const WATER_NAME = () => (settings.mode === 'quake' ? '津波' : MODE_LABEL[settings.mode])

/**
 * 中央区が「防災拠点（避難所）」としている施設（区の公式ページ「防災拠点（避難所）・副拠点」、2026年12月20日に確認）。
 * 国土地理院のデータにある名前と一致したものだけ。晴海西小学校・晴海西中学校は国土地理院のデータ（2023年12月）に無い。
 * 対象区域・電話などは区のページの利用条件（無断転載不可）のため写していない。
 */
const CHUO_BASES = ['城東小学校', '京橋プラザ', '泰明小学校', '銀座中学校', '中央小学校', '明石小学校', '京橋築地小学校', '京華スクエア', '明正小学校', '常盤小学校', '十思スクエア', '日本橋小学校', '有馬小学校', '久松小学校', '日本橋中学校', '阪本小学校', '佃島小学校', '佃中学校', '月島第一小学校', '月島第二小学校', '月島第三小学校', '晴海中学校', '豊海小学校']
const CHUO_BASE_URL = 'https://www.city.chuo.lg.jp/a0011/bousaianzen/bousai/bousaitaisaku/hinanjo/bousaikyotenfukukyoten.html'
const isChuoBase = (sh: Shelter) => sh.muni.endsWith('中央区') && CHUO_BASES.includes(sh.name)

/** 避難場所について、データから分かること */
function shelterKinds(sh: Shelter): string {
  return sh.kinds.map((k) => KIND_LABEL[k] ?? k).join('・')
}

let data: AppData
let graph: Graph
let scene: Map2D
let current: Plan | null = null
let selected = 0
let kind: RouteKind = 'shortest'
/** いまの経路の道案内（通り・交差点の名前） */
let nav: Nav | null = null
let navLine: Polyline | null = null
let allSignals: { x: number; y: number; name: string }[] = []
/** 自宅の建物を地図で選んでいる間は、経路に合わせてカメラを動かさない */
let pinning = false

// シミュレーションの状態
const sim = { line: null as Polyline | null, dist: 0, playing: false, rate: 3, water: 0, waterAnim: false, figOpen: false }

// 浸水の時間変化（浸水ナビ）。minute は「破堤からの経過時間」、depart は歩きはじめた時刻
/** 浸水の時間変化は、破堤からこの時間までを扱う */
const TL_HOURS = 24
let timeline: Timeline | null = null
const tl = { on: false, scn: 0, minute: 720, depart: 720, playing: false, acc: 0, shown: -2 }

function tlActive(): boolean {
  return tl.on && !!timeline && settings.mode === 'flood'
}

/** いま表示している時刻。歩いている間は、出発時刻に歩いた時間を足す */
function tlNow(): number {
  const r = activeRoute()
  if (!sim.line || !r) return tl.minute
  return tl.depart + Math.max(0, sim.dist - simStart(r)) / speed().mps / 60
}

function applyTimeline() {
  if (!tlActive()) {
    if (tl.shown !== -2) {
      scene.setRanks(null, [])
      tl.shown = -2
      renderLegend()
    }
    return
  }
  const i = timeline!.frameAt(tl.scn, tlNow())
  if (i === tl.shown) return
  const n = data.meta.grid.nx * data.meta.grid.ny
  scene.setRanks(i < 0 ? new Uint8Array(n) : timeline!.frame(tl.scn, i), timeline!.data.rankFloor)
  if (tl.shown === -2) renderLegend()
  tl.shown = i
}

function arrivalText(a: { after: number; by: number } | null): string {
  if (!a) return `破堤から${TL_HOURS}時間までには届かない`
  return a.after === 0 ? `破堤から${formatSpan(a.by)}以内` : `破堤から${formatSpan(a.after)}〜${formatSpan(a.by)}の間`
}

function arrivalBlock(r: Route): string {
  if (!timeline || settings.mode !== 'flood' || !settings.home) return ''
  const walk = formatMinutes(r.length, speed().mps)
  const rows = timeline.data.scenarios.map((sc, s) => {
    const home = timeline!.arrival(s, settings.home!.x, settings.home!.y)
    const dest = timeline!.arrival(s, r.shelter.x, r.shelter.y)
    let first: { after: number; by: number } | null = null
    for (const leg of r.legs) for (const p of leg.pts) {
      const a = timeline!.arrival(s, p[0], p[1])
      if (a && (!first || a.by < first.by)) first = a
    }
    return `<dt>${esc(sc.location)} の堤防が切れた場合（${esc(sc.scale)}）</dt>
      <dd>自宅：${arrivalText(home)}<br/>経路で最も早い地点：${arrivalText(first)}<br/>避難場所：${arrivalText(dest)}</dd>`
  }).join('')
  return `<h3>堤防が切れてから水が届くまで（浸水ナビ）</h3>
    <dl class="summary">${rows}</dl>
    <p class="note">この経路を歩く時間の目安は ${walk} です。上は、特定の地点の堤防が切れたという想定ごとの結果で、データは10分〜3時間おきのため幅で示しています。破堤から${TL_HOURS}時間までを対象にしています。実際にどこが、いつ切れるかは分かりません。水が届くまでの時間を「余裕」と考えず、自治体の避難情報が出た時点で動いてください。</p>`
}

function speed() {
  return SPEEDS.find((s) => s.id === settings.speed) ?? SPEEDS[0]
}

function activeRoute(): Route | null {
  const c = current?.candidates[selected]
  if (!c) return null
  return kind === 'careful' && c.careful ? c.careful : c.shortest
}

function toast(text: string) {
  const t = $('toast')
  t.textContent = text
  t.hidden = false
  clearTimeout((toast as unknown as { h?: number }).h)
  ;(toast as unknown as { h?: number }).h = window.setTimeout(() => (t.hidden = true), 4000)
}

function depthWords(d: number): string {
  if (d < 0.01) return '浸水の想定なし'
  if (d < 0.5) return '大人のひざより下'
  if (d < 1) return '大人のひざ〜腰'
  if (d < 1.7) return '大人の腰〜頭'
  if (d < 3) return '大人の身長をこえる'
  if (d < 5) return '1階がほぼ水没する深さ'
  return '2階まで水没する深さ'
}

// ---------------------------------------------------------------- 経路の計算と表示
function recompute() {
  stopSim()
  if (!settings.home) {
    current = null
  } else {
    current = plan(graph, data.shelters, settings.home, settings.mode, { avoidSteps: settings.avoidSteps })
    if (selected >= (current?.candidates.length ?? 0)) selected = 0
  }
  scene.setMode(settings.mode)
  scene.setTint(true)
  applyTimeline()
  draw(!pinning)
  renderAll()
}

function renderAll() {
  renderPlace()
  renderDock()
  renderRoute()
  renderSim()
  renderLegend()
}

/** 候補の避難場所を選び直す */
function select(i: number) {
  if (!current?.candidates.length) return
  const n = current.candidates.length
  selected = ((i % n) + n) % n
  kind = 'shortest'
  stopSim()
  draw()
  renderAll()
}

function draw(frame = true) {
  const r = activeRoute()
  const cands = current?.candidates.map((c) => c.shelter) ?? []
  scene.setShelters(data.shelters, settings.mode, cands, r?.shelter ?? null)
  scene.setRoute(pinning ? null : (r?.legs ?? null), settings.mode)
  if (settings.home) scene.setHome(settings.home.x, settings.home.y)
  navLine = r && !pinning ? toPolyline(r) : null
  nav = r && navLine ? buildNav(r, navLine, data.roads.names, allSignals) : null
  scene.setSigns(nav && navLine && r ? signsFor(r, navLine, nav) : [])
  if (r && frame) scene.frame(r.legs.flatMap((l) => l.pts))
}

/** 地図に重ねる、通りと交差点の名前 */
function signsFor(r: Route, line: Polyline, nv: Nav): { x: number; y: number; text: string; kind: 'signal' | 'street' | 'turn' }[] {
  const out: { x: number; y: number; text: string; kind: 'signal' | 'street' | 'turn' }[] = []
  // 曲がる地点
  for (const st of nv.steps) if (st.kind === 'left' || st.kind === 'right') out.push({ x: st.x, y: st.y, text: st.kind === 'left' ? '← 左へ' : '右へ →', kind: 'turn' })
  // 経路の近く（120m以内）の交差点
  for (const s of allSignals) {
    let near = false
    for (let i = 0; i < line.pts.length && !near; i++) near = Math.hypot(line.pts[i][0] - s.x, line.pts[i][1] - s.y) < 120
    if (near || nv.signals.some((x) => x.name === s.name)) out.push({ x: s.x, y: s.y, text: s.name, kind: 'signal' })
  }
  // 経路のまわり（90m以内）の通りの名前。同じ名前は140m以上あけて置く
  const placed: { x: number; y: number; text: string }[] = []
  const put = (x: number, y: number, text: string) => {
    if (placed.some((q) => q.text === text && Math.hypot(q.x - x, q.y - y) < 140)) return
    placed.push({ x, y, text })
    out.push({ x, y, text, kind: 'street' })
  }
  // 経路が通る通りの名前。同じ名前が続く区間のまんなかに1つ
  let i = 0
  while (i < r.legs.length) {
    const st = nv.legStreet[i]
    let j = i
    while (j + 1 < r.legs.length && nv.legStreet[j + 1] === st) j++
    if (st) {
      const from = i === 0 ? 0 : line.legEnd[i - 1]
      const p = pointAt(line, (from + line.legEnd[j]) / 2)
      if (line.legEnd[j] - from > 25) put(p.x, p.y, st)
    }
    i = j + 1
  }
  for (const e of data.roads.edges) {
    const st = streetName(data.roads.names[e[9]])
    if (!st || e[2] < 20) continue
    const a = data.roads.nodes[e[0]]
    const b = data.roads.nodes[e[1]]
    const k = e[10].length >> 2
    const mx = e[10].length ? e[10][k * 2] : (a[0] + b[0]) / 2
    const my = e[10].length ? e[10][k * 2 + 1] : (a[1] + b[1]) / 2
    if (line.pts.some((q) => Math.hypot(q[0] - mx, q[1] - my) < 90)) put(mx, my, st)
  }
  return out
}

function renderPlace() {
  const el = $('place')
  el.hidden = !settings.home || pinning || !!sim.line
  if (el.hidden) return
  el.innerHTML = `${ICON.pin}<span>${esc(settings.homeName ?? '選んだ地点')}</span><em>変更</em>`
}

const RATES = [1, 3, 10, 30]

/** 下の操作バー。止まっているときは災害の種類と「歩いてみる」、歩いているときは再生の操作だけ */
function renderDock() {
  const el = $('dock')
  el.hidden = !settings.home || pinning
  $('app').classList.toggle('walking', !!sim.line && !el.hidden)
  if (el.hidden) return inset()
  const r = activeRoute()
  if (story.on && story.phase === 'intro') {
    el.className = ''
    el.innerHTML = '<div class="row"><button class="btn" id="dk-skip" type="button">解説をとばす</button></div>'
    $('dk-skip').onclick = cancelStory
    return inset()
  }
  if (sim.line && r) {
    const total = sim.line.total
    const ticks = nav ? nav.steps.filter((x) => x.kind === 'left' || x.kind === 'right').map((x) => `<i style="left:${((x.at / total) * 100).toFixed(1)}%"><u>${x.kind === 'left' ? '左' : '右'}</u></i>`).join('') : ''
    const water = waterMode()
    el.className = 'walking'
    el.innerHTML = `
      <div class="hud3">
        <div><b id="hud-remain"></b><span>あと</span></div>
        <div><b id="hud-eta"></b><span>到着まで</span></div>
        <button class="icon stop" id="dk-stop" type="button" aria-label="道案内をやめる">${ICON.close}</button>
      </div>
      ${water ? `<div class="here">
        <div class="fig" id="hud-fig"></div>
        <div class="band" id="hud-band"><small>この地点の水位（想定）</small><b id="hud-depth"></b><span id="hud-words"></span></div>
      </div>
      <div class="strip"><p>経路に沿った水位（想定）${tlActive() ? '<em>帯は最大の想定</em>' : ''}</p>${profileSvg(r, true)}</div>` : ''}
      <div class="tline">
        <button class="icon primary" id="dk-play" type="button" aria-label="${sim.playing ? '一時停止' : '再生'}">${sim.playing ? ICON.pause : ICON.play}</button>
        <div class="track"><div class="ticks">${ticks}</div><input type="range" id="scrub" min="0" max="1000" value="${Math.round((sim.dist / total) * 1000)}" aria-label="経路上の位置" /></div>
        <button class="chipbtn" id="dk-rate" type="button" aria-label="再生の速さを切り替える">${sim.rate}倍</button>
      </div>
      <p class="tlnote" id="hud-tl" hidden></p>`
    hud = {}
    $('dk-rate').onclick = () => {
      sim.rate = RATES[(RATES.indexOf(sim.rate) + 1) % RATES.length]
      $('dk-rate').textContent = `${sim.rate}倍`
    }
    $('dk-play').onclick = () => {
      if (sim.dist >= simEnd(r, sim.line!.total) - 0.01) sim.dist = simStart(r)
      sim.playing = !sim.playing
      renderDock()
    }
    $('dk-stop').onclick = () => {
      story.on = false
      caption('')
      stopSim()
      draw()
      renderAll()
    }
    const scrub = $<HTMLInputElement>('scrub')
    scrub.oninput = () => {
      sim.dist = Math.max(simStart(r), Math.min(simEnd(r, sim.line!.total), (Number(scrub.value) / 1000) * sim.line!.total))
      if (sim.playing) {
        sim.playing = false
        $('dk-play').innerHTML = ICON.play
      }
    }
    return inset()
  }
  el.className = ''
  const c = current?.candidates[selected]
  let dest = ''
  if (!c || !r) {
    dest = `<div class="none"><b>${current ? '避難場所の登録がありません' : '近くに道路のデータがありません'}</b><p>${current
      ? `この範囲には、「${MODE_LABEL[settings.mode]}」に対応する指定緊急避難場所が、国土地理院のデータに登録されていません。自治体が別の形で避難先を定めていることがあります。公式情報で確かめてください。`
      : '場所を選び直してください。'}</p></div>`
  } else {
    const idx = data.shelters.indexOf(c.shelter)
    const ext = data.exterior[idx]
    const n = current!.candidates.length
    const dmax = routeDepthMax(r)
    const third = waterMode()
      ? `<div class="d"><b>${dmax === null ? `<small>${tsunamiMode() ? '想定なし' : 'データなし'}</small>` : `${dmax.toFixed(1)}m`}</b><span>${tsunamiMode() ? '経路の津波（最大）' : '経路の最大浸水'}</span></div>`
      : settings.mode === 'quake'
        ? `<div><b><small>${c.shelter.kinds.includes('tsunami') ? '登録あり' : '登録なし'}</small></b><span>津波の指定</span></div>`
        : `<div><b>${r.summary.bridges ? `${r.summary.bridges}か所` : 'なし'}</b><span>橋</span></div>`
    dest = `
    <div class="dest">
      <button class="thumb" id="dk-photo" type="button" aria-label="${esc(c.shelter.name)} をくわしく見る"><img src="./shelters/${ext ? esc(ext.file) : `${idx}.jpg`}" alt="${esc(c.shelter.name)} ${ext ? 'の外観写真' : '付近の航空写真'}" /></button>
      <div class="txt">
        <p class="kicker">「${MODE_LABEL[settings.mode]}」の指定緊急避難場所</p>
        <h2>${esc(c.shelter.name)}</h2>
        <small>${ext ? `写真：${esc(ext.author)}／${esc(ext.license)}` : '航空写真：国土地理院'}</small>
      </div>
      ${n > 1 ? `<div class="pager"><button id="dk-prev" type="button" aria-label="前の候補">${ICON.prev}</button><span>${selected + 1}/${n}</span><button id="dk-next" type="button" aria-label="次の候補">${ICON.next}</button></div>` : ''}
    </div>
    <div class="stats">
      <div><b>${m(r.length)}</b><span>道のり</span></div>
      <div><b>約${formatMinutes(r.length, speed().mps)}</b><span>徒歩</span></div>
      ${third}
    </div>
    <button class="facts" id="dk-facts" type="button"><span><b>逃げられる災害</b>${esc(shelterKinds(c.shelter))}</span><span><b>${isChuoBase(c.shelter) ? '避難所として' : '避難所を兼ねるか'}</b>${isChuoBase(c.shelter) ? '防災拠点（寝泊まりもする場所）' : '未確認'}</span><span><b>トイレ・電源など</b>未確認</span><em>くわしく</em></button>`
  }
  el.innerHTML = `
    <div class="seg modes" role="group" aria-label="災害の種類">${(Object.keys(MODE_LABEL) as Mode[])
      .map((k) => `<button data-mode="${k}" aria-pressed="${settings.mode === k}" type="button">${MODE_TAB[k]}</button>`).join('')}</div>
    <p class="modehint">${MODE_HINT[settings.mode]}</p>
    ${dest}
    ${r && waterMode() ? `<div class="strip"><p>経路に沿った${tsunamiMode() ? '津波の深さ' : '水位'}（想定）${tlActive() ? '<em>色分けは最大の想定。地図は時間ごとの想定を表示中</em>' : ''}</p>${profileSvg(r, false)}<small>${profileWords(r)}</small></div>` : ''}
    <div class="row">
      <button class="btn primary" id="dk-go" type="button" ${r ? '' : 'disabled'}>${ICON.play}<span>道案内をはじめる</span></button>
      <button class="btn" id="dk-more" type="button">${ICON.more}<span>くわしく</span></button>
    </div>`
  const ph = document.getElementById('dk-photo')
  if (ph) ph.onclick = () => showTab('route')
  const facts = document.getElementById('dk-facts')
  if (facts) facts.onclick = () => {
    showTab('route')
    document.getElementById('rt-facts')?.scrollIntoView()
  }
  const prev = document.getElementById('dk-prev')
  if (prev) prev.onclick = () => select(selected - 1)
  const next = document.getElementById('dk-next')
  if (next) next.onclick = () => select(selected + 1)
  el.querySelectorAll<HTMLElement>('[data-mode]').forEach((b) => (b.onclick = () => {
    story.run++
    story.on = false
    caption('')
    settings.mode = b.dataset.mode as Mode
    selected = 0
    kind = 'shortest'
    tl.on = false
    tl.playing = false
    sim.waterAnim = false
    setWater(0)
    save()
    recompute()
  }))
  $('dk-go').onclick = () => {
    story.run++
    story.on = false
    caption('')
    startSim()
  }
  $('dk-more').onclick = () => showTab('route')
  inset()
}

function summaryRows(r: Route): string {
  const s = r.summary
  const rows: string[] = []
  const water = settings.mode === 'flood' || settings.mode === 'surge'
  if (water) {
    const b = s.depthBands
    const known = r.length - b.unknown
    const bar = [
      [b.lt05, DEPTH_BANDS[0].color], [b.lt3, DEPTH_BANDS[1].color], [b.lt5, DEPTH_BANDS[2].color], [b.ge5, DEPTH_BANDS[3].color], [b.unknown, '#c9c9c9'],
    ].map(([len, col]) => `<i style="flex:${len};background:${col}"></i>`).join('')
    rows.push(`<dt>経路沿いの想定浸水深</dt><dd>${s.depthMax === null ? 'データなし' : `最大 ${s.depthMax.toFixed(1)}m（${depthWords(s.depthMax)}）`}
      <div class="bar" aria-hidden="true">${bar}</div>
      <small>0.5m以上の区間 ${m(b.lt3 + b.lt5 + b.ge5)}／データのない区間 ${m(b.unknown)}（全体 ${m(r.length)}、値あり ${m(known)}）</small></dd>`)
    const dd = depthAt(data, settings.mode, r.shelter.x, r.shelter.y)
    rows.push(`<dt>避難場所の地点の想定浸水深</dt><dd>${dd === null ? 'データなし' : `${dd.toFixed(1)}m（${depthWords(dd)}）`}
      ${dd !== null && dd >= 0.5 ? '<small>建物の上の階へ避難する想定の施設かどうか、自治体の情報で確かめてください。</small>' : ''}</dd>`)
    if (s.tunnelLen > 0) rows.push(`<dt>地下道・アンダーパス</dt><dd>${m(s.tunnelLen)}<small>低い場所は水がたまりやすく、浸水時は通れなくなることがあります。</small></dd>`)
  }
  rows.push(`<dt>橋</dt><dd>${s.bridges ? `${s.bridges}か所（計 ${m(s.bridgeLen)}）` : 'なし'}
    ${s.bridges ? `<small>${water ? '川があふれそうなときは、橋を渡る前に水位の情報を確かめてください。' : '地震のあとは、段差や通行止めが生じることがあります。橋を渡らない経路も確かめておくと安心です。'}</small>` : ''}</dd>`)
  rows.push(`<dt>階段</dt><dd>${s.stepsLen > 0 ? m(s.stepsLen) : 'なし'}</dd>`)
  rows.push(`<dt>道の幅</dt><dd>${s.widthKnownLen > 0 ? `幅員の値がある区間 ${m(s.widthKnownLen)}（最小 ${s.minWidth}m）` : '幅員データなし（未確認）'}
    <small>歩道・路地・敷地内通路に分類される区間が ${m(s.thinLen)} あります。種別からの目安で、実際の幅は現地で確かめてください。</small></dd>`)
  if (s.offRoadLen > 30) rows.push(`<dt>道路データのない区間</dt><dd>${m(s.offRoadLen)}<small>自宅や避難場所の敷地内など。直線で結んでいます。</small></dd>`)
  return `<dl class="summary">${rows.join('')}</dl>`
}

/** 「くわしく」の中の、経路のページ */
function renderRoute() {
  const el = $('tab-route')
  let body = ''
  if (!settings.home) {
    body = '<p class="lead">先に、場所を選んでください。</p>'
  } else if (!current) {
    body = '<p class="lead">近くに道路データがありません。別の地点を選んでください。</p>'
  } else if (!current.candidates.length) {
    body = `<p class="lead">この範囲には、「${MODE_LABEL[settings.mode]}」に対応する指定緊急避難場所が、国土地理院のデータに登録されていません。</p>
      <p>登録がないだけで、自治体が別の形で避難先を定めていることがあります。お住まいの自治体の公式情報で確かめてください。</p>`
  } else {
    const cards = current.candidates.map((c: Candidate, i) => `
      <button class="cand" data-cand="${i}" aria-pressed="${i === selected}" type="button">
        <img src="./shelters/${data.exterior[data.shelters.indexOf(c.shelter)]?.file ?? `${data.shelters.indexOf(c.shelter)}.jpg`}" alt="" loading="lazy" />
        <span><b>${esc(c.shelter.name)}</b><small>${m(c.shortest.length)}・徒歩 約${formatMinutes(c.shortest.length, speed().mps)}</small></span>
      </button>`).join('')
    const c = current.candidates[selected]
    const r = activeRoute()!
    const ext = data.exterior[data.shelters.indexOf(c.shelter)]
    const kinds = c.careful
      ? `<div class="seg" role="group" aria-label="経路の選び方">
          <button data-kind="shortest" aria-pressed="${kind === 'shortest'}" type="button">標準 ${m(c.shortest.length)}</button>
          <button data-kind="careful" aria-pressed="${kind === 'careful'}" type="button">注意点を避ける ${m(c.careful.length)}</button>
        </div>`
      : ''
    const steps = nav
      ? nav.steps.filter((s) => s.kind !== 'start' || s.street).map((s) => `<li><span class="ic">${STEP_ICON[s.kind]}</span><span>${esc(stepText(s, r.shelter.name))}</span><small>${s.kind === 'arrive' ? m(r.length) : m(s.at)}</small></li>`).join('')
      : ''
    body = `<p class="count">「${MODE_LABEL[settings.mode]}」に対応する指定緊急避難場所：範囲内 ${current.designated}か所。近い順に${current.candidates.length}か所</p>
      <div class="cands">${cards}</div>
      ${ext ? `<figure class="hero"><img src="./shelters/${esc(ext.file)}" alt="${esc(c.shelter.name)} の外観写真" /><figcaption>外観写真：${esc(ext.author)}（<a href="${esc(ext.licenseUrl)}" target="_blank" rel="noopener">${esc(ext.license)}</a>）。<a href="${esc(ext.page)}" target="_blank" rel="noopener">Wikimedia Commons</a> の写真を縮小して掲載。撮影後に建て替えや改修がされていることがあります。</figcaption></figure>` : ''}
      <figure class="hero"><img src="./shelters/${data.shelters.indexOf(c.shelter)}.jpg" alt="${esc(c.shelter.name)} 付近の航空写真" /><figcaption>${esc(c.shelter.name)} 付近の航空写真（国土地理院）。中央が登録地点。撮影の時期は場所によって異なります。</figcaption></figure>
      <p class="big">${m(r.length)}<span>徒歩 約${formatMinutes(r.length, speed().mps)}</span></p>
      <p class="hint">${esc(c.shelter.addr)}${c.shelter.note ? `／${esc(c.shelter.note)}` : ''}</p>
      ${kinds}
      <h3 id="rt-facts">この避難場所について</h3>
      <dl class="facts">
        <dt>逃げられる災害（指定の区分）</dt><dd>${esc(shelterKinds(c.shelter))}</dd>
        <dt>避難所（寝泊まりする場所）を兼ねるか</dt><dd${isChuoBase(c.shelter) ? '>防災拠点（避難所）' : ' class="unk">未確認'}</dd>
        ${amenityDefs.categories.map((cat) => `<dt>${esc(cat.label_ja)}</dt><dd class="unk">未確認</dd>`).join('')}
      </dl>
      <p class="note">ここは<b>指定緊急避難場所</b>（命を守るために、まず逃げる場所）です。${isChuoBase(c.shelter)
        ? `中央区はこの施設を<b>防災拠点（避難所）</b>にもしています。自宅に住み続けられなくなったときに、一定期間くらす場所です（<a href="${CHUO_BASE_URL}" target="_blank" rel="noopener">中央区「防災拠点（避難所）・副拠点」</a>、2026年12月20日に確認）。防災拠点ごとに対象の町が決まっているので、自分の町の防災拠点は同じページで確かめてください。区は、自宅が無事なら自宅にとどまること（在宅避難）を案内しています。`
        : 'しばらく寝泊まりする「避難所」を兼ねているかどうかは、手元のデータでは分かりません。'}トイレ・冷暖房・電源・備蓄などが実際にあるかを施設ごとに示した公開データは、見つけられていません。「未確認」は「無い」という意味ではありません。自治体の公式情報で確かめてください。</p>
      <h3>道案内</h3>
      <ol class="steps">${steps}</ol>
      <p class="hint">交差点の名前は信号機に付いている名前、通りの名前は道路データの名前です。名前のない道や交差点は、向きだけを示します。</p>
      <h3>経路の注意点</h3>
      ${summaryRows(r)}
      ${arrivalBlock(r)}`
  }
  el.innerHTML = `
    <div class="kv"><span>出発地</span><b>${esc(settings.homeName ?? (settings.home ? '選んだ地点' : '未選択'))}</b><button class="btn sm" id="rt-home" type="button">変更</button></div>
    ${body}
    <h3>設定</h3>
    <div class="row">
      <label>歩く速さ <select id="speed">${SPEEDS.map((s) => `<option value="${s.id}" ${s.id === settings.speed ? 'selected' : ''}>${s.label}</option>`).join('')}</select></label>
    </div>
    <div class="row"><label class="check"><input type="checkbox" id="steps" ${settings.avoidSteps ? 'checked' : ''}/> 階段を避ける</label></div>
    ${settings.home ? '<div class="row"><button class="btn" id="rt-story" type="button">解説をはじめから見る</button></div>' : ''}
    <p class="note">所要時間は距離を歩く速さで割った目安で、混雑・信号・がれき・浸水による遅れを含みません。経路は道路データから機械的に求めたもので、通れることを保証しません。曲がる回数と階段が少なくなる道を選ぶため、距離が最短とは限りません。</p>`
  el.querySelectorAll<HTMLElement>('[data-cand]').forEach((b) => (b.onclick = () => select(Number(b.dataset.cand))))
  el.querySelectorAll<HTMLElement>('[data-kind]').forEach((b) => (b.onclick = () => {
    kind = b.dataset.kind as RouteKind
    stopSim()
    draw()
    renderAll()
  }))
  $('rt-home').onclick = () => {
    closeSheet()
    openOnboard(1)
  }
  const st = document.getElementById('rt-story')
  if (st) st.onclick = () => {
    closeSheet()
    openOnboard(2)
  }
  $<HTMLSelectElement>('speed').onchange = (e) => {
    settings.speed = (e.target as HTMLSelectElement).value
    save()
    renderAll()
  }
  $<HTMLInputElement>('steps').onchange = (e) => {
    settings.avoidSteps = (e.target as HTMLInputElement).checked
    save()
    recompute()
  }
}

function setHome(p: { x: number; y: number }, name: string | null = null): boolean {
  if (!inArea(data.meta, p.x, p.y)) {
    toast(`この試作が対応しているのは${data.meta.area}とその周辺だけです`)
    return false
  }
  settings.home = { x: Math.round(p.x), y: Math.round(p.y) }
  settings.homeName = name
  selected = 0
  kind = 'shortest'
  save()
  recompute()
  return true
}

function locate(then?: () => void) {
  if (!navigator.geolocation) return toast('この端末では現在地を取得できません')
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      if (setHome(toLocal(data.meta, pos.coords.longitude, pos.coords.latitude), '現在地') && then) then()
    },
    () => toast('現在地を取得できませんでした。地図をタップして選んでください'),
    { enableHighAccuracy: true, timeout: 10000 },
  )
}

// ---------------------------------------------------------------- 道案内
function startSim() {
  const r = activeRoute()
  if (!r) return
  sim.line = toPolyline(r)
  sim.dist = simStart(r)
  sim.playing = true
  tl.depart = tl.minute
  tl.playing = false
  if (scene.cameraMode === 'free') scene.setCameraMode('bird')
  renderAll()
}

/** 自宅から道路までを直線で結んだ区間は、建物の中を通るので歩く表示から外す */
function simStart(r: Route): number {
  return r.legs[0] && !r.legs[0].edge ? r.legs[0].len : 0
}

/** 避難場所の建物の中へ直線で入る最後の区間も、歩く表示から外す */
function simEnd(r: Route, total: number): number {
  const last = r.legs[r.legs.length - 1]
  return last && !last.edge && r.legs.length > 1 ? total - last.len : total
}

function stopSim() {
  sim.playing = false
  sim.line = null
  sim.dist = 0
  sim.waterAnim = false
  if (scene) {
    scene.hideAvatar()
    scene.setCameraMode('free')
  }
  navHtml = ''
  $('nav').hidden = true
  $('app').classList.remove('underwater')
}

/** 経路に沿った想定浸水深の帯。左が自宅、右が避難場所。値のない区間は灰色 */
function profileSvg(r: Route, withPos: boolean): string {
  const W = 320, H = 56, B = 6
  const max = Math.max(1, routeDepthMax(r) ?? 0)
  const yOf = (d: number) => H - B - (d / max) * (H - B - 6)
  const parts: string[] = []
  let x = 0
  for (const leg of r.legs) {
    const w = (leg.len / r.length) * W
    const d = legDepth(leg)
    if (d === null && tsunamiMode()) parts.push(`<rect x="${x.toFixed(1)}" y="${H - B}" width="${(w + 0.3).toFixed(1)}" height="${B}" fill="#e2e8f0"/>`)
    else if (d === null) parts.push(`<rect x="${x.toFixed(1)}" y="${H - B}" width="${(w + 0.3).toFixed(1)}" height="${B}" fill="#c9c9c9"/>`)
    else {
      const c = d < 0.01 ? '#e2e8f0' : (DEPTH_BANDS.find((b) => d < b.max) ?? DEPTH_BANDS[DEPTH_BANDS.length - 1]).color
      parts.push(`<rect x="${x.toFixed(1)}" y="${yOf(d).toFixed(1)}" width="${(w + 0.3).toFixed(1)}" height="${(H - yOf(d)).toFixed(1)}" fill="${c}"/>`)
    }
    x += w
  }
  const total = toPolyline(r).total
  const turns = nav ? nav.steps.filter((s) => s.kind === 'left' || s.kind === 'right').map((s) => `<rect x="${((s.at / total) * W - 0.8).toFixed(1)}" y="${H - B}" width="1.6" height="${B}" fill="#ea580c"/>`).join('') : ''
  const y05 = yOf(0.5)
  return `<svg viewBox="0 0 ${W} ${H}" class="profile" preserveAspectRatio="none" role="img" aria-label="経路に沿った想定浸水深">
    ${parts.join('')}${turns}
    <line x1="0" x2="${W}" y1="${y05}" y2="${y05}" stroke="#475569" stroke-dasharray="3 3" stroke-width="0.7"/>
    <text x="${W - 2}" y="${y05 - 2.5}" font-size="8" fill="#475569" text-anchor="end">0.5m</text>
    ${withPos ? `<line id="profile-pos" x1="0" x2="0" y1="0" y2="${H}" stroke="#0f172a" stroke-width="2"/>` : ''}
  </svg>`
}

function profileWords(r: Route): string {
  const d = routeDepthMax(r)
  if (d === null && tsunamiMode()) return 'この経路には、津波の浸水が想定されている升目がありません（浸水しないという保証ではありません）。'
  if (d === null) return 'この経路には、想定浸水深のデータがありません。'
  if (d < 0.01) return 'この経路に、浸水の想定はありません。'
  const w = figureWords(d)
  return `いちばん深い地点で ${d.toFixed(1)}m（大人：${esc(w.adult)}／こども：${esc(w.child)}）。左が自宅、右が避難場所。橙の印は曲がる地点。`
}

/** 「くわしく」の中の、浸水のページ */
function renderSim() {
  const el = $('tab-sim')
  const r = activeRoute()
  if (!r) {
    el.innerHTML = '<p class="lead">先に、場所を選んでください。</p>'
    return
  }
  const water = waterMode()
  const dmax = routeDepthMax(r)
  el.innerHTML = `
    ${timeline && settings.mode === 'flood' ? `
    <h3>堤防が切れたあとの時間の経過（浸水ナビ）</h3>
    <label class="check"><input type="checkbox" id="tl-on" ${tl.on ? 'checked' : ''}/> 時間ごとの浸水のひろがりを表示する</label>
    ${tl.on ? `
    <div class="row"><label>想定 <select id="tl-scn">${timeline.data.scenarios.map((sc, i) => `<option value="${i}" ${i === tl.scn ? 'selected' : ''}>${esc(sc.location)} の堤防が切れた場合</option>`).join('')}</select></label></div>
    <div class="row">
      <input type="range" id="tl-time" min="0" max="${timeline.data.scenarios[tl.scn].minutes.length - 1}" value="${Math.max(0, timeline.frameAt(tl.scn, tl.minute))}" aria-label="破堤からの経過時間" />
      <output id="tl-out">破堤から${formatSpan(tl.minute)}</output>
    </div>
    <div class="row">
      <button class="btn" id="tl-play">${tl.playing ? '止める' : '時間を進める'}</button>
      <button class="btn" id="tl-home">自宅に届く時刻へ</button>
    </div>
    <p class="note">スライダーの時刻に家を出たとして歩きます。${esc(timeline.data.scenarios[tl.scn].location)} 地点の堤防が切れた、という1つの想定（${esc(timeline.data.scenarios[tl.scn].scale)}）で、実際にどこが、いつ切れるかは分かりません。データにあるのは深さの区分だけなので、<b>水面は各区分の下限の高さ</b>に描いています（0.5〜3m なら 0.5m）。時刻は10分〜3時間おきで、その間の変化は分かりません。破堤から${TL_HOURS}時間までを扱い、それより後は表示していません。</p>` : ''}` : ''}
    ${water && !tlActive() ? `
    <h3>経路に沿った想定浸水深</h3>
    <p class="note">${tsunamiMode()
      ? '地図の色と下の帯は、東京都の被害想定（令和4年）にある津波の最大浸水深です。南海トラフ巨大地震（5つのケースの最大）と大正関東地震のうち、大きいほうを出しています。元のデータには浸水する升目（10m四方）だけが載っているので、色のない場所は「このデータに浸水の升目がない」という意味で、浸水しない保証ではありません。<b>津波は流れが強く、同じ深さの洪水より危険です。</b>揺れたら、津波の情報を待たずに高い所へ動くことが前提です。'
      : `地図の色と下の帯は、${settings.mode === 'flood' ? '想定最大規模の洪水' : '東京都の高潮浸水想定'}での浸水の深さです。水が増えていく速さは、このデータには含まれていません。実際には、浸水が始まる前に避難を終えることが前提です。`}</p>
    ${profileSvg(r, false)}
    <p class="hint">左が自宅、右が避難場所。${tsunamiMode() ? '' : '灰色はデータのない区間、'}橙の印は曲がる地点、点線は0.5m。</p>
    <h3>だれにとって、どのくらいの深さか</h3>
    ${dmax === null ? `<p class="note">${tsunamiMode() ? 'この経路には、津波の浸水が想定されている升目がないため、図を出せません。' : 'この経路には想定浸水深のデータがないため、図を出せません。'}</p>` : `
    <div class="figbox">${figuresSvg(dmax)}</div>
    <p class="hint">この経路でいちばん深い地点の想定（${dmax.toFixed(1)}m）を、4つの姿に重ねた図</p>`}
    <ul class="plain">
      <li>大人の男性で試した実験では、ひざの高さ（40〜50cm）までは歩けても、股下（約80cm）で歩きづらくなり、腰（約1m）では歩くのが非常に難しくなります。流れがあると、もっと浅くても歩けません（国土交通省の資料）。</li>
      <li>こどもは、50〜70cmで避難が難しくなるとされています（国土交通省 四国地方整備局の資料）。</li>
      <li>ベビーカーと車椅子については、通れる深さの公的な目安を見つけられませんでした。浅い水でも段差や溝が見えなくなり、車輪が取られます。<b>水が来る前に動くこと</b>が前提です。</li>
      <li>図の寸法：大人 ${FIGURES.adult}m、こども ${FIGURES.child}m（6歳の全国平均身長、学校保健統計調査 令和6年度）。ベビーカーの座面（${FIGURES.strollerSeat}m）と車椅子の座面（${FIGURES.wheelchairSeat}m）は製品によって違い、基準値ではなく絵のための目安です。</li>
    </ul>` : water ? '' : `
    <p class="note">${settings.mode === 'quake' ? '地震のあとは、建物や塀の倒壊、火災、液状化などで道がふさがることがあります。この表示は平常時の街の形で、被害のようすは再現していません。' : '大規模な火事では、風向きと延焼の方向で安全な経路が変わります。この表示は平常時の街の形です。'}</p>`}`
  const tlOn = document.getElementById('tl-on') as HTMLInputElement | null
  if (tlOn) tlOn.onchange = () => {
    tl.on = tlOn.checked
    tl.playing = false
    if (tl.on) setWater(0)
    applyTimeline()
    renderSim()
  }
  const tlTime = document.getElementById('tl-time') as HTMLInputElement | null
  if (tlTime && timeline) {
    const sc = timeline.data.scenarios[tl.scn]
    tlTime.oninput = () => {
      tl.playing = false
      setTlMinute(sc.minutes[Number(tlTime.value)])
    }
    $<HTMLSelectElement>('tl-scn').onchange = (e) => {
      tl.scn = Number((e.target as HTMLSelectElement).value)
      tl.shown = -1
      applyTimeline()
      renderSim()
    }
    $('tl-play').onclick = () => {
      tl.playing = !tl.playing
      if (tl.playing && sim.line) {
        sim.playing = false
      }
      $('tl-play').textContent = tl.playing ? '止める' : '時間を進める'
    }
    $('tl-home').onclick = () => {
      const a = settings.home ? timeline!.arrival(tl.scn, settings.home.x, settings.home.y) : null
      if (!a) return toast(`この想定では、破堤から${TL_HOURS}時間までに自宅の地点へ浸水は届きません`)
      tl.playing = false
      setTlMinute(a.by)
    }
  }
}

/** 表示する時刻（破堤からの分）を変える。歩いている途中なら、その時刻に出発したことにする */
function setTlMinute(minute: number) {
  const r = activeRoute()
  const walked = sim.line && r ? Math.max(0, sim.dist - simStart(r)) / speed().mps / 60 : 0
  tl.minute = minute
  tl.depart = minute - walked
  applyTimeline()
  const o = document.getElementById('tl-out')
  if (o) o.textContent = `破堤から${formatSpan(minute)}`
  const t = document.getElementById('tl-time') as HTMLInputElement | null
  if (t && timeline) t.value = String(Math.max(0, timeline.frameAt(tl.scn, minute)))
}

function setWater(level: number) {
  sim.water = Math.max(0, Math.min(1, level))
  scene.setWaterLevel(sim.water)
  const w = document.getElementById('water') as HTMLInputElement | null
  if (w) w.value = String(Math.round(sim.water * 100))
  const o = document.getElementById('water-out')
  if (o) o.textContent = `${Math.round(sim.water * 100)}%`
}

let navHtml = ''
let hud: Record<string, string> = {}

/** 歩いている間の表示（左上の道案内）と、歩く人・カメラの位置 */
function updateHud(dt: number) {
  const r = activeRoute()
  if (!sim.line || !r) return
  const line = sim.line
  const p = pointAt(line, sim.dist)
  // 向きは少し先を見て決める。短い折れで人とカメラが振り回されないようにする
  const a = pointAt(line, Math.min(line.total, sim.dist + 4))
  const b = pointAt(line, Math.max(0, sim.dist - 1.5))
  const heading = Math.hypot(a.x - b.x, a.y - b.y) > 0.5 ? Math.atan2(a.x - b.x, a.y - b.y) : p.heading
  scene.placeAvatar(p.x, p.y, heading, sim.playing, dt, Math.sqrt(Math.min(sim.rate, 4)))
  const leg = r.legs[p.leg]
  const tags: string[] = []
  if (leg?.edge) {
    if (leg.edge[4]) tags.push('<em class="warn">橋</em>')
    if (leg.edge[5]) tags.push('<em class="warn">地下道・アンダーパス</em>')
    if (graph.classes[leg.edge[3]] === 'steps') tags.push('<em class="warn">階段</em>')
  }
  // 浸水の深さの帯。色は地図の色分けと同じ
  let dNum = ''
  let dWords = ''
  let dColor = '#e2e8f0'
  let dFig: number | null = null
  let tlNote = ''
  if (tlActive()) {
    applyTimeline()
    const now = tlNow()
    const rank = timeline!.rankAt(tl.scn, timeline!.frameAt(tl.scn, now), p.x, p.y)
    const floor = timeline!.data.rankFloor[rank]
    dNum = rank === 0 ? '浸水なし' : timeline!.data.rankLabels[rank]
    dWords = rank === 0 ? 'この時刻、この地点にはまだ水が届いていません' : `区分の下限 ${floor}m で比べると、大人：${figureWords(floor).adult}／こども：${figureWords(floor).child}`
    dColor = rank === 0 ? '#e2e8f0' : RANK_COLORS[rank]
    dFig = rank === 0 ? null : floor
    tlNote = `破堤から ${formatSpan(now)}（${timeline!.data.scenarios[tl.scn].location} の堤防が切れた想定）`
  } else if (waterMode()) {
    const d = depthAt(data, settings.mode, p.x, p.y)
    dNum = d === null ? (tsunamiMode() ? '想定なし' : 'データなし') : `${d.toFixed(1)}m`
    dWords = d === null ? (tsunamiMode() ? 'この地点は、津波の浸水が想定されている升目に入っていません' : 'この地点には想定浸水深のデータがありません') : d < 0.01 ? 'この地点に浸水の想定はありません' : `大人：${figureWords(d).adult}／こども：${figureWords(d).child}`
    dColor = d === null ? '#cbd5e1' : d < 0.01 ? '#e2e8f0' : (DEPTH_BANDS.find((x) => d < x.max) ?? DEPTH_BANDS[DEPTH_BANDS.length - 1]).color
    dFig = d !== null && d >= 0.01 ? d : null
  }
  const remain = Math.max(0, simEnd(r, line.total) - sim.dist)
  let next = ''
  if (nav) {
    const st = nextStep(nav, sim.dist)
    const to = Math.max(0, st.at - sim.dist)
    next = `<div class="next"><span class="ic">${STEP_ICON[st.kind]}</span><div><b>${to > 30 ? m(Math.round(to / 10) * 10) : m(Math.round(to / 5) * 5)}先</b><span>${esc(stepText(st, r.shelter.name))}</span></div></div>`
  }
  const street = nav?.legStreet[p.leg] ?? null
  const html = `${next}
    <div class="now"><b>${street ? esc(street) : '名前のない道'}</b>${tags.length ? `<span class="tags">${tags.join('')}</span>` : ''}</div>`
  const el = $('nav')
  if (html !== navHtml) {
    navHtml = html
    el.innerHTML = html
  }
  el.hidden = false
  // 下の数字。変わったところだけ書き換える
  const set = (id: string, key: string, v: string, apply: (e: HTMLElement) => void) => {
    if (hud[key] === v) return
    const e = document.getElementById(id)
    if (!e) return
    hud[key] = v
    apply(e)
  }
  const etaMin = Math.ceil(remain / speed().mps / 60)
  set('hud-remain', 'remain', remain < 3 ? '到着' : m(Math.round(remain / 5) * 5), (e) => (e.textContent = hud.remain))
  set('hud-eta', 'eta', remain < 3 ? '0分' : `約${etaMin}分`, (e) => (e.textContent = hud.eta))
  set('hud-depth', 'dnum', dNum, (e) => {
    e.textContent = dNum
    e.classList.toggle('txt', !/\dm$/.test(dNum))
  })
  set('hud-words', 'dwords', dWords, (e) => (e.textContent = dWords))
  set('hud-band', 'dcolor', dColor, (e) => e.style.setProperty('--band', dColor))
  set('hud-fig', 'dfig', String(dFig), (e) => (e.innerHTML = figuresSvg(dFig)))
  set('hud-tl', 'tl', tlNote, (e) => {
    e.textContent = tlNote
    e.hidden = !tlNote
  })
  const scrub = document.getElementById('scrub') as HTMLInputElement | null
  if (scrub && document.activeElement !== scrub) scrub.value = String(Math.round((sim.dist / line.total) * 1000))
  const pos = document.getElementById('profile-pos')
  if (pos) {
    const x = String((sim.dist / line.total) * 320)
    pos.setAttribute('x1', x)
    pos.setAttribute('x2', x)
  }
}

// ---------------------------------------------------------------- 地震直後の行動
function renderGuide() {
  const el = $('tab-guide')
  const housing = (Object.keys(HOUSING_LABEL) as Housing[])
    .map((k) => `<button class="chip" data-housing="${k}" aria-pressed="${settings.housing === k}">${HOUSING_LABEL[k]}</button>`).join('')
  const members = (Object.keys(MEMBER_LABEL) as Member[])
    .map((k) => `<button class="chip" data-member="${k}" aria-pressed="${settings.members.includes(k)}">${MEMBER_LABEL[k]}</button>`).join('')
  const phases = PHASES.map((ph) => `
    <section class="phase">
      <h3><span>${ph.when}</span>${ph.title}</h3>
      <ul>${stepsFor(ph, settings.housing, settings.members).map((s, i) => {
        const id = `${ph.id}-${i}-${s.text.slice(0, 8)}`
        return `<li class="${s.housing || s.member ? 'tailored' : ''}"><label><input type="checkbox" data-done="${esc(id)}" ${settings.done.includes(id) ? 'checked' : ''}/>
          <span>${esc(s.text)}${s.why ? `<small>${esc(s.why)}</small>` : ''}</span></label></li>`
      }).join('')}</ul>
    </section>`).join('')
  el.innerHTML = `
    <p class="lead">大きな揺れのあと、何をどの順番でするか。通信できなくても読めます。</p>
    <h3>住まい</h3><div class="chips">${housing}</div>
    <h3>家族</h3><div class="chips">${members}</div>
    ${phases}
    <p class="note">チェックは、平常時に家族で読み合わせた項目の記録に使えます。左に色の線がある項目は、選んだ住まい・家族に合わせて加えたものです。</p>
    <p class="note">この文面は次の資料を参考に構成した試作で、専門家の監修を受けていません：${SOURCES.join('、')}。</p>`
  el.querySelectorAll<HTMLElement>('[data-housing]').forEach((b) => (b.onclick = () => {
    settings.housing = b.dataset.housing as Housing
    save()
    renderGuide()
  }))
  el.querySelectorAll<HTMLElement>('[data-member]').forEach((b) => (b.onclick = () => {
    const k = b.dataset.member as Member
    settings.members = settings.members.includes(k) ? settings.members.filter((x) => x !== k) : [...settings.members, k]
    applyHousehold()
    save()
    renderGuide()
    recompute()
  }))
  el.querySelectorAll<HTMLInputElement>('[data-done]').forEach((c) => (c.onchange = () => {
    const id = c.dataset.done!
    settings.done = c.checked ? [...settings.done, id] : settings.done.filter((x) => x !== id)
    save()
  }))
}

// ---------------------------------------------------------------- データについて
function renderAbout() {
  const meta = data.meta
  const nFlood = data.buildings.filter((b) => b[1] !== null).length
  const nSurge = data.buildings.filter((b) => b[2] !== null).length
  const nWidth = data.roads.edges.filter((e) => e[6] !== null).length
  $('tab-about').innerHTML = `
    <p class="notice"><b>災害時は、自治体の公式情報に従ってください。</b>これは平常時に避難を考えるための試作で、公的な避難計画やハザードマップの代わりにはなりません。</p>
    <p class="lead">対象は<b>${meta.area}</b>です。建物ごとの想定浸水深（PLATEAU）がそろっている自治体に限って作っています。</p>
    <h3>使っているデータ</h3>
    <ul class="sources">${meta.sources.map((s) => `<li><b>${esc(s.what)}</b><br/>${esc(s.name)}（${esc(s.by)}、${esc(s.license)}）<small>${esc(s.via)}</small></li>`).join('')}
      ${Object.keys(data.exterior).length ? `<li><b>避難場所の外観写真（${Object.keys(data.exterior).length}施設）</b><br/>Wikimedia Commons の写真を縮小して掲載<small>${Object.entries(data.exterior).map(([i, e]) => `${esc(data.shelters[Number(i)].name)}：<a href="${esc(e.page)}" target="_blank" rel="noopener">${esc(e.author)}</a>（${esc(e.license)}）`).join('／')}</small><small>外観写真のない施設は、航空写真だけを表示します。</small></li>` : ''}
      <li><b>避難場所の航空写真</b><br/>国土地理院 シームレス空中写真（地理院タイル）（国土地理院、国土地理院コンテンツ利用規約）<small>登録地点を中心に切り出した航空写真です。地上から撮った写真ではありません。</small></li>
      ${data.depth.tsunami ? '<li><b>津波の想定浸水深</b><br/>津波浸水分布（令和4年度 首都直下地震等による東京の被害想定結果）区部・南海トラフ巨大地震（全5ケース最大値）と大正関東地震の浸水深（東京都総務局、CC BY 4.0）<small>10m四方の升目の最大浸水深を、このアプリの12mの升目に合わせ、2つの想定の大きいほうを入れています。川・運河の水面の升目は除いています。到達時間のデータは、読み方を確かめられていないため使っていません。</small></li>' : ''}
      <li><b>交差点の名前</b><br/>Overture Maps（OpenStreetMap 由来）の信号機の名前（ODbL 1.0）<small>名前の付いた信号機がある交差点だけです。</small></li>
      <li><b>駅・橋・川の名前</b><br/>Overture Maps（OpenStreetMap 由来、ODbL 1.0）<small>名前の付いているものだけです。位置は駅の出入口や橋の端ではなく、おおよその中心です。</small></li>
      <li><b>町名の一覧と代表点</b><br/>Geolonia 住所データ（株式会社Geolonia、CC BY 4.0）<small>元データは国土交通省 位置参照情報ほか。</small></li>
      <li><b>番（街区）ごとの位置</b><br/>Overture Maps の住所データ（OpenAddresses 収録の東京都のデータ、CC BY 4.0）<small>番までの位置で、号（建物ごと）の位置はありません。自宅の建物は地図で選んでください。</small></li></ul>
    <h3>このアプリで分かること・分からないこと</h3>
    <ul class="plain">
      <li>建物 ${data.buildings.length.toLocaleString()}棟のうち、洪水の想定浸水深の値があるのは ${nFlood.toLocaleString()}棟、高潮は ${nSurge.toLocaleString()}棟です。値のない建物は灰色で示し、0mとは扱いません（区域の外なのか、調べられていないのかを、このデータでは区別できません）。</li>
      <li>洪水の想定は次の流域のものです：${meta.rivers.map(esc).join('、')}。内水氾濫の想定は入っていません。</li>
      <li>「地震」では、津波の想定浸水深だけを地図に出します。地震の規模による揺れ・倒壊・火災・液状化は入っておらず、経路は平常時の道路で求めています。津波がいつ届くかも出していません。</li>
      <li>道路と地面の浸水深は、${meta.grid.reach}m以内にある建物の値の平均から求めています。道路そのものを測った値ではありません。</li>
      <li>道路 ${data.roads.edges.length.toLocaleString()}区間のうち、幅員の値があるのは ${nWidth}区間だけです。地図の道の太さは種別ごとの見た目で、実際の幅ではありません。</li>
      <li>指定緊急避難場所は2023年12月時点のデータです。その後の変更は反映されていません。登録のない自治体もあります。</li>
      <li>時間ごとの浸水のひろがりは、浸水ナビ（国土地理院）の、荒川の堤防が切れた場合の想定です。建物の色に使っている洪水の想定（隅田川・神田川など）とは別の川の想定で、深さは区分（0.5m未満、0.5〜3m など）でしか分かりません。破堤から${TL_HOURS}時間までを扱い、それより後に水が届く地点は「${TL_HOURS}時間までには届かない」と表示します。</li>
      <li>地面の高低差は扱っていません。坂や段差は、地図にも徒歩の時間にも入っていません。</li>
      <li>地図の建物の形は PLATEAU の建物の外形です。地図の色は、道路と地面の想定浸水深（上の求め方）を12mの升目で塗ったものです。</li>
    </ul>
    <h3>歩く速さ</h3>
    <p>毎秒1.0m と 毎秒0.5m は、消防庁「津波避難対策推進マニュアル検討会報告書」が避難の計画づくりで示している目安です。分速80m は不動産の表示で使われる平常時の徒歩の基準です。</p>
    <p class="note">これは試作です。公的な避難計画やハザードマップの代わりにはなりません。災害時は自治体の公式情報に従ってください。</p>`
}

function renderLegend() {
  const el = $('legend')
  if (tlActive()) {
    const sc = timeline!.data.scenarios[tl.scn]
    el.hidden = false
    el.innerHTML = `<b>${esc(sc.location)} の堤防が切れた場合（浸水ナビ）</b>${timeline!.data.rankLabels.slice(1).map((l, i) => `<span><i style="background:${RANK_COLORS[i + 1]}"></i>${l}</span>`).join('')}`
    return
  }
  const water = waterMode()
  el.hidden = !water
  if (water) el.innerHTML = `<b>${WATER_NAME()}の想定浸水深</b>${DEPTH_BANDS.slice(0, tsunamiMode() ? 2 : 5).map((b) => `<span><i style="background:${b.color}"></i>${b.label}</span>`).join('')}${tsunamiMode() ? '' : '<span><i style="background:#c9c9c9"></i>データなし</span>'}`
}

function showTab(name: string) {
  $('sheet').hidden = false
  for (const t of ['route', 'sim', 'guide', 'about']) {
    $(`tab-${t}`).hidden = t !== name
    document.querySelector(`[data-tab="${t}"]`)!.setAttribute('aria-selected', String(t === name))
  }
}

function closeSheet() {
  $('sheet').hidden = true
}


// ---------------------------------------------------------------- はじめの画面と、自動で進む案内
type StoryKind = 'surge' | 'flood' | 'quake'
const STORIES: { id: StoryKind | 'guide'; title: string; text: string }[] = [
  { id: 'surge', title: '台風の高潮で、どこまで水が来るか', text: '想定されている深さを地図の色で見て、避難場所までたどります' },
  { id: 'flood', title: '堤防が切れたら、水はいつ届くか', text: '荒川の堤防が切れた想定で、浸水のひろがりを時間を追って見ます' },
  { id: 'quake', title: '地震のあと、避難場所まで歩く', text: '最寄りの避難場所までの道のりを、地図でたどります' },
  { id: 'guide', title: '地震の直後に、すること', text: '揺れた瞬間から順番に。住まいと家族に合わせた一覧です' },
]
const story = { on: false, run: 0, kind: 'surge' as StoryKind, phase: 'intro' as 'intro' | 'walk' | 'end', cap: '', sub: '' }
const CANCEL = Symbol('cancel')

let pinName: string | null = null

/** 町を選んだあと、番を選ぶ */
function openBlocks(t: Town) {
  const el = $('onboard')
  const nums = [...new Set(t.b.map((b) => b[0]))]
  el.innerHTML = `<div class="sheet">
    <p class="stepno">1 / 3　${esc(t.n)}</p>
    <h1>何番ですか</h1>
    <p class="hint">住所の「${esc(t.n)} ○番 △号」の、○番を選んでください。次の画面で、地図から自宅の建物を選びます。</p>
    <div class="towns nums">${nums.map((n) => `<button data-num="${esc(n)}">${esc(n)}番</button>`).join('')}</div>
    <div class="row">
      <button class="btn" id="ob-back">町を選び直す</button>
      <button class="btn" id="ob-skip">分からない（地図で探す）</button>
    </div>
  </div>`
  el.querySelectorAll<HTMLElement>('[data-num]').forEach((b) => (b.onclick = () => {
    const hit = t.b.find((x) => x[0] === b.dataset.num)!
    startPin({ x: hit[1], y: hit[2] }, `${t.n}${hit[0]}番`)
  }))
  $('ob-back').onclick = () => openOnboard(1)
  $('ob-skip').onclick = () => startPin({ x: t.x, y: t.y }, t.n)
}

/** 地図を真上近くから見せて、自宅の建物をタップしてもらう */
function startPin(p: { x: number; y: number }, name: string) {
  pinning = true
  pinName = name
  document.body.classList.add('pinning')
  if (!setHome(p, name)) {
    pinning = false
    return
  }
  $('onboard').hidden = true
  renderPin(false)
  scene.flyAbove(p.x, p.y, 230, 1.6)
}

function renderPin(chosen: boolean) {
  const el = $('cap')
  el.hidden = false
  el.innerHTML = `
    <p class="stepno">2 / 3</p>
    <p class="cap">${chosen ? 'この位置を自宅にします' : '自宅の建物をタップしてください'}</p>
    <p class="sub">${esc(pinName ?? '')} のあたりを表示しています。青い印が自宅の位置です。${chosen ? '違うときは、もう一度タップしてください。' : '指で動かして探せます（2本指で拡大）。'}</p>
    <div class="row">
      <button class="btn" id="pin-back" type="button">戻る</button>
      <button class="btn ${chosen ? 'primary' : ''}" id="pin-ok" type="button">${chosen ? 'ここで決定' : '印の位置のまま進む'}</button>
    </div>`
  renderAll()
  $('pin-back').onclick = () => {
    pinning = false
    openOnboard(1)
  }
  $('pin-ok').onclick = () => {
    pinning = false
    openOnboard(2)
  }
}

function openOnboard(step: 1 | 2) {
  pinning = false
  document.body.classList.remove('pinning')
  story.run++
  story.on = false
  stopSim()
  tl.playing = false
  caption('')
  closeSheet()
  draw(false)
  renderAll()
  const el = $('onboard')
  el.hidden = false
  if (step === 1) {
    el.innerHTML = `<div class="sheet">
      <p class="notice"><b>災害時は、自治体の公式情報に従ってください。</b>これは平常時に避難を考えるための試作で、公的な避難計画やハザードマップの代わりにはなりません。</p>
      <p class="stepno">1 / 3</p>
      <h1>お住まいの町を選んでください</h1>
      <p class="hint">この試作が対応しているのは${esc(data.meta.area)}です。</p>
      <input id="town-q" type="search" inputmode="text" autocomplete="off" placeholder="町名を入力（例：勝どき、日本橋浜町）" aria-label="町名" />
      <div id="town-list" class="towns"></div>
      <div class="row">
        <button class="btn" id="ob-locate">現在地を使う</button>
        <button class="btn" id="ob-sample">サンプルで試す（勝どき）</button>
      </div>
      <p class="note">選んだ場所はこの端末の中だけに保存し、外部には送りません。町 → 番 → 地図で自宅の建物をタップ、の順に位置を決めます。</p>
    </div>`
    const list = $('town-list')
    const q = $<HTMLInputElement>('town-q')
    const fill = () => {
      const k = q.value.trim().replace(/\s/g, '')
      const hit = data.towns.filter((t) => t.n.includes(k))
      list.innerHTML = hit.length
        ? hit.map((t) => `<button data-town="${esc(t.n)}">${esc(t.n)}</button>`).join('')
        : `<p class="hint">「${esc(k)}」を含む町名は、${esc(data.meta.area)}の一覧にありません。</p>`
      list.querySelectorAll<HTMLElement>('[data-town]').forEach((b) => (b.onclick = () => {
        const t = data.towns.find((x: Town) => x.n === b.dataset.town)!
        if (t.b.length) openBlocks(t)
        else startPin({ x: t.x, y: t.y }, t.n)
      }))
    }
    q.oninput = fill
    fill()
    $('ob-locate').onclick = () => locate(() => startPin(settings.home!, '現在地'))
    $('ob-sample').onclick = () => {
      if (setHome(toLocal(data.meta, 139.7772, 35.6578), '勝どき（サンプル）')) openOnboard(2)
    }
  } else {
    el.innerHTML = `<div class="sheet">
      <p class="stepno">3 / 3</p>
      <h1>いっしょに避難する人</h1>
      <p class="hint">あてはまるものを選んでください（いくつでも。無ければそのまま進めます）。${settings.homeName ? `場所：${esc(settings.homeName)}` : ''}</p>
      <div class="chips big">${(Object.keys(MEMBER_LABEL) as Member[]).map((k) => `<button class="chip" data-ob-member="${k}" aria-pressed="${settings.members.includes(k)}" type="button">${MEMBER_LABEL[k]}</button>`).join('')}</div>
      <h3>住まい</h3>
      <div class="chips big">${(Object.keys(HOUSING_LABEL) as Housing[]).map((k) => `<button class="chip" data-ob-housing="${k}" aria-pressed="${settings.housing === k}" type="button">${HOUSING_LABEL[k]}</button>`).join('')}</div>
      <p class="note" id="ob-hh">${householdNote()}。乳幼児・高齢の家族・車いすを選ぶと、ゆっくり歩く目安で時間を出します。乳幼児（ベビーカー）と車いすでは、階段を避けた経路にします。あとから「くわしく」で変えられます。この端末の中だけに保存します。</p>
      <div class="row">
        <button class="btn" id="ob-back">場所を選び直す</button>
        <button class="btn primary" id="ob-detail">地図を見る</button>
      </div>
    </div>`
    el.querySelectorAll<HTMLElement>('[data-ob-member]').forEach((b) => (b.onclick = () => {
      const k = b.dataset.obMember as Member
      settings.members = settings.members.includes(k) ? settings.members.filter((x) => x !== k) : [...settings.members, k]
      applyHousehold()
      save()
      b.setAttribute('aria-pressed', String(settings.members.includes(k)))
      $('ob-hh').firstChild!.textContent = `${householdNote()}。乳幼児・高齢の家族・車いすを選ぶと、ゆっくり歩く目安で時間を出します。乳幼児（ベビーカー）と車いすでは、階段を避けた経路にします。あとから「くわしく」で変えられます。この端末の中だけに保存します。`
    }))
    el.querySelectorAll<HTMLElement>('[data-ob-housing]').forEach((b) => (b.onclick = () => {
      settings.housing = b.dataset.obHousing as Housing
      save()
      el.querySelectorAll<HTMLElement>('[data-ob-housing]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
    }))
    $('ob-back').onclick = () => openOnboard(1)
    $('ob-detail').onclick = () => {
      el.hidden = true
      renderGuide()
      recompute()
      const r = activeRoute()
      if (r) scene.flyToPoints(r.legs.flatMap((l) => l.pts), 1.6)
      if (!settings.seenHelp) window.setTimeout(() => coach(), 1700)
    }
  }
}

/** 自動の解説を途中でやめて、ふつうの画面に戻す */
function cancelStory() {
  story.run++
  story.on = false
  sim.waterAnim = false
  tl.playing = false
  tl.on = false
  applyTimeline()
  caption('')
  scene.showHome(true)
  stopSim()
  draw()
  renderAll()
  if (!settings.seenHelp) window.setTimeout(() => coach(), 600)
}

let capTimer = 0

/** 画面下の字幕。sec を渡すと、その秒数で消える */
function caption(cap: string, sub = '', sec = 0) {
  story.cap = cap
  story.sub = sub
  clearTimeout(capTimer)
  if (sec > 0) capTimer = window.setTimeout(() => caption(''), sec * 1000)
  renderCap()
}

function renderCap() {
  const el = $('cap')
  el.hidden = !story.cap
  if (!story.cap) return inset()
  const end = story.phase === 'end'
  el.innerHTML = `
    <p class="cap">${esc(story.cap)}</p>
    ${story.sub ? `<p class="sub">${esc(story.sub)}</p>` : ''}
    ${end ? '<div class="row"><button class="btn" id="cap-again" type="button">もう一度たどる</button><button class="btn" id="cap-close" type="button">閉じる</button></div>' : ''}`
  if (end) {
    $('cap-again').onclick = () => {
      story.phase = 'walk'
      caption('')
      startSim()
    }
    $('cap-close').onclick = () => {
      story.on = false
      story.phase = 'walk'
      caption('')
      if (!settings.seenHelp) window.setTimeout(() => coach(), 600)
    }
  }
  inset()
}

/** 歩き終えたとき。上空に引いて、歩いた道のり全体を見せる */
function storyArrived() {
  const r = activeRoute()
  stopSim()
  story.phase = 'end'
  if (r) scene.flyToPoints(r.legs.flatMap((l) => l.pts), 2.5)
  caption(
    r ? `${r.shelter.name} に着きました。${m(r.length)}・徒歩 約${formatMinutes(r.length, speed().mps)}` : '着きました',
    '時間は距離を歩く速さで割った目安で、混雑・信号・がれき・浸水による遅れを含みません。',
  )
  renderAll()
}

async function runStory(kind: StoryKind) {
  const id = ++story.run
  const ok = () => {
    if (id !== story.run) throw CANCEL
  }
  const pause = async (sec: number) => {
    await new Promise((r) => setTimeout(r, sec * 1000))
    ok()
  }
  const home = settings.home
  if (!home) return openOnboard(1)
  story.on = true
  story.kind = kind
  story.phase = 'intro'
  settings.mode = kind
  selected = 0
  kind_reset()
  tl.on = false
  tl.playing = false
  save()
  recompute()
  setWater(0)
  scene.frame([[home.x - 1400, home.y - 1400], [home.x + 1400, home.y + 1400]])
  try {
    caption('ここが、ご自宅のあたりです', settings.homeName ?? '')
    await scene.flyToPoint(home.x, home.y, 380, 3.5)
    ok()
    await pause(0.8)

    if (kind === 'surge') {
      caption('高潮で想定されている浸水の深さを、地図に色で示しています', '東京都の高潮浸水想定です。色が濃いほど深い想定です。')
      await pause(4.5)
      const d = depthAt(data, 'surge', home.x, home.y)
      caption(
        d === null ? 'ご自宅の地点には、想定浸水深のデータがありません' : `ご自宅の地点の想定浸水深は ${d.toFixed(1)}m（${depthWords(d)}）`,
        d === null ? '区域の外なのか、調べられていないのかは、このデータでは区別できません。' : '道案内の画面では、その地点の深さを、大人・こども・ベビーカー・車椅子の図で見比べられます。',
      )
      await pause(5)
    } else if (kind === 'flood') {
      if (!timeline) {
        caption('浸水の時間変化のデータを読み込めませんでした')
        await pause(3)
      } else {
        // 自宅に最も早く水が届く想定を選ぶ。どれも届かなければ最初の想定
        let best = 0
        let bestBy = Infinity
        timeline.data.scenarios.forEach((_, s) => {
          const a = timeline!.arrival(s, home.x, home.y)
          if (a && a.by < bestBy) {
            bestBy = a.by
            best = s
          }
        })
        const sc = timeline.data.scenarios[best]
        tl.on = true
        tl.scn = best
        tl.shown = -1
        setTlMinute(sc.minutes[0])
        renderLegend()
        caption(`荒川の堤防が ${sc.location} で切れた、という想定です`, '浸水ナビ（国土地理院）のデータです。実際にどこが、いつ切れるかは分かりません。')
        await scene.flyToPoint(home.x, home.y + 300, 2200, 3)
        ok()
        await pause(1.5)
        const arr = timeline.arrival(best, home.x, home.y)
        const last = arr ? Math.min(sc.minutes.length - 1, timeline.frameAt(best, arr.by) + 2) : sc.minutes.length - 1
        for (let i = 0; i <= last; i++) {
          setTlMinute(sc.minutes[i])
          caption(`破堤から ${formatSpan(sc.minutes[i])}`, `${sc.location} の堤防が切れた想定（${sc.scale}）`)
          await pause(0.55)
        }
        caption(
          arr ? `ご自宅の地点には、${arrivalText(arr)}に水が届く想定です` : `この想定では、破堤から${TL_HOURS}時間までに、ご自宅の地点へ水は届きません`,
          arr ? '水が届くまでの時間を「余裕」と考えず、自治体の避難情報が出た時点で動いてください。' : 'ほかの地点の堤防が切れた場合や、ほかの川の想定では、結果が変わります。',
        )
        await pause(5.5)
      }
    }

    const r = activeRoute()
    if (!r) {
      story.on = false
      story.phase = 'walk'
      renderDock()
      caption(
        current ? `この範囲には、「${MODE_LABEL[settings.mode]}」に対応する指定緊急避難場所が、国土地理院のデータに登録されていません` : '近くに道路のデータがなく、経路を求められませんでした',
        current ? '登録がないだけで、自治体が別の形で避難先を定めていることがあります。自治体の公式情報で確かめてください。' : '「くわしく見る」から、地図をタップして自宅の位置を選び直してください。',
      )
      return
    }
    caption(
      `最寄りの避難場所は ${r.shelter.name}。${m(r.length)}・徒歩 約${formatMinutes(r.length, speed().mps)}`,
      kind === 'quake' ? '地図の色は津波の想定です。建物の倒壊や火災による通行止めは入っていません。' : kind === 'surge' ? '地図の色は想定の深さです。道のりをたどります。' : '水が来る前に歩く想定で、道のりをたどります。',
    )
    await scene.flyToPoints(r.legs.flatMap((l) => l.pts), 2.8)
    ok()
    await pause(3)
    sim.waterAnim = false
    setWater(0)
    if (tlActive()) setTlMinute(timeline!.data.scenarios[tl.scn].minutes[0])
    sim.rate = 3
    story.phase = 'walk'
    startSim()
    caption(`${r.shelter.name} へ歩いています`, kind === 'surge' ? '下の図が、いまいる地点の想定の深さです。実際には、水が来る前に避難を終えることが前提です。' : '上に、次に曲がる交差点と通りの名前を表示します。', 8)
  } catch (e) {
    if (e !== CANCEL) throw e
  }
}

function kind_reset() {
  kind = 'shortest'
}

/** はじめての人向けに、実際の画面の上で順に指し示す */
const COACH: { sel: string; title: string; text: string }[] = [
  { sel: '#place', title: '選んだ場所', text: 'ここを押すと、いつでも場所を選び直せます。' },
  { sel: '#dock .dest', title: '最寄りの避難場所', text: '写真、道のり、徒歩の時間、経路でいちばん深い浸水の想定です。矢印でほかの候補に切り替えられます。' },
  { sel: '#dock .modes', title: '災害の種類', text: '大雨（洪水）・台風（高潮）・地震・火事で、逃げる場所と経路が変わります。' },
  { sel: '#dock .strip', title: '経路に沿った水位', text: '自宅から避難場所までの、想定の浸水の深さです。色は地図と同じで、点線が0.5mです。' },
  { sel: '#dk-go', title: '道案内をはじめる', text: '地図の上で道のりをたどります。次に曲がる地点と、その場所の水位を、大人・こども・ベビーカー・車椅子の図で示します。' },
  { sel: '#tools', title: '全体表示と使い方', text: '上の印で、経路の全体が見える位置に戻ります。「？」で、使い方と注意をいつでも読めます。' },
]

function coach(i = 0) {
  let el = document.getElementById('coach')
  const done = () => {
    el?.remove()
    settings.seenHelp = true
    save()
  }
  const step = COACH[i]
  const target = step ? (document.querySelector(step.sel) as HTMLElement | null) : null
  if (!step) return done()
  if (!target || target.offsetParent === null) return coach(i + 1)
  if (!el) {
    el = document.createElement('div')
    el.id = 'coach'
    document.querySelector('main')!.appendChild(el)
  }
  const host = document.querySelector('main')!.getBoundingClientRect()
  const r = target.getBoundingClientRect()
  const pad = 6
  const wide = host.width > 720
  const top = r.top - host.top - pad
  const below = top + r.height + pad * 2 + 170 < host.height
  el.innerHTML = `<div class="hole" style="left:${r.left - host.left - pad}px;top:${top}px;width:${r.width + pad * 2}px;height:${r.height + pad * 2}px"></div>
    <div class="tip" role="dialog" aria-label="${esc(step.title)}" style="${wide ? `left:${Math.max(14, Math.min(r.left - host.left, host.width - 394))}px;right:auto;width:380px;` : ''}${below ? `top:${top + r.height + pad * 2 + 10}px` : `bottom:${host.height - top + 10}px`}">
      <p class="stepno">${i + 1} / ${COACH.length}</p><b>${esc(step.title)}</b><p>${esc(step.text)}</p>
      <div class="row"><button class="btn sm" id="coach-skip" type="button">とばす</button><button class="btn sm primary" id="coach-next" type="button">${i === COACH.length - 1 ? 'はじめる' : '次へ'}</button></div>
    </div>`
  $('coach-skip').onclick = done
  $('coach-next').onclick = () => coach(i + 1)
}

function openTutorial() {
  const el = $('tutorial')
  el.hidden = false
  el.innerHTML = `<div class="sheet">
    <h1>使い方と注意</h1>
    <p class="notice"><b>災害時は、自治体の公式情報に従ってください。</b>これは平常時に避難を考えるための試作で、公的な避難計画やハザードマップの代わりにはなりません。</p>
    <ol class="howto">
      <li><b>場所と家族を選ぶ</b><span>町と番を選び、地図で自宅の建物をタップします。次に、いっしょに避難する人を選びます（歩く速さと階段の扱いが変わります）。左上の場所の名前を押すと、いつでも選び直せます。</span></li>
      <li><b>下の面</b><span>最寄りの指定緊急避難場所です。写真、道のり、徒歩の時間、経路でいちばん深い浸水の想定が出ます。矢印でほかの候補に切り替えられます。</span></li>
      <li><b>経路に沿った水位</b><span>洪水・高潮では、自宅から避難場所までの想定の浸水の深さを帯で示します。色は地図と同じで、点線が0.5m、橙の印が曲がる地点です。</span></li>
      <li><b>道案内をはじめる</b><span>地図の上で道のりをたどります。上に、次に曲がる交差点と通りの名前。下に、いまいる地点の想定の水位を、大人・こども・ベビーカー・車椅子の図で示します。つまみを動かすと、好きな地点に移れます。</span></li>
      <li><b>災害の種類</b><span>下の面で「大雨・台風・地震・火事」を切り替えます。大雨は川があふれる想定（洪水）、台風は海面が上がる想定（高潮）です。地震では、津波の想定の深さを地図に出します（倒壊・火災の想定は入っていません）。</span></li>
      <li><b>地図を動かす</b><span>スマートフォン：1本指で移動、2本指で拡大。パソコン：ドラッグで移動、ホイールで拡大。地図はいつも北が上です。</span></li>
      <li><b>くわしく</b><span>道案内の一覧、経路の注意点、浸水の時間変化、地震直後にすること、データの出典。</span></li>
    </ol>
    <p class="note">地図には、駅・橋・川・町の名前、交差点の名前（青い板）、曲がる地点（橙）を重ねています。右上の印を押すと、経路の全体が見える位置に戻ります。</p>
    <h3>自動の解説を見る</h3>
    <div class="choices">${STORIES.map((s) => `<button data-story="${s.id}" type="button"><b>${s.title}</b><span>${s.text}</span></button>`).join('')}</div>
    <button class="btn primary" id="tut-close" type="button">閉じる</button>
  </div>`
  el.querySelectorAll<HTMLElement>('[data-story]').forEach((b) => (b.onclick = () => {
    el.hidden = true
    settings.seenHelp = true
    save()
    const id = b.dataset.story as StoryKind | 'guide'
    if (id === 'guide') showTab('guide')
    else runStory(id)
  }))
  $('tut-close').onclick = () => {
    el.hidden = true
    settings.seenHelp = true
    save()
  }
}

// ---------------------------------------------------------------- 起動
async function main() {
  try {
    data = await loadData()
  } catch (e) {
    $('loading').textContent = `読み込みに失敗しました。通信できる場所で一度開き直してください。（${(e as Error).message}）`
    return
  }
  graph = buildGraph(data.roads, data.meta.roadClasses)
  // 時間変化のデータは無くても他の機能は動かす
  try {
    const r = await fetch('./data/timeline.json')
    if (r.ok) timeline = new Timeline(limitHours((await r.json()) as TimelineData, TL_HOURS), data.meta.grid)
  } catch {
    timeline = null
  }
  const canvas = $<HTMLCanvasElement>('canvas')
  scene = new Map2D(canvas, data)
  $('loading').remove()
  allSignals = data.signals.map(([x, y, name]) => ({ x, y, name }))
  scene.setPlaces([
    ...data.stations.map(([x, y, text]) => ({ x, y, text, kind: 'station' as const })),
    ...data.waters.map(([x, y, text]) => ({ x, y, text, kind: 'water' as const })),
    ...data.bridges.map(([x, y, text]) => ({ x, y, text, kind: 'bridge' as const })),
    ...data.towns.map((t) => ({ x: t.x, y: t.y, text: t.n, kind: 'town' as const })),
  ])
  $('place').onclick = () => openOnboard(1)
  $('sheet-close').innerHTML = ICON.close
  $('sheet-close').onclick = closeSheet

  document.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) => (b.onclick = () => showTab(b.dataset.tab!)))

  // 地図のタップで自宅を選ぶ（ドラッグとは区別する）
  let down: { x: number; y: number } | null = null
  canvas.addEventListener('pointerdown', (e) => (down = { x: e.clientX, y: e.clientY }))
  canvas.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return
    if (!pinning) return
    const p = scene.pick(e.clientX, e.clientY)
    if (!p) return
    if (setHome(p, pinName)) renderPin(true)
  })

  renderGuide()
  renderAbout()
  recompute()
  $('help').onclick = openTutorial
  $('compass').onclick = () => {
    if (sim.line) return scene.setCameraMode('bird')
    const r = activeRoute()
    if (r) scene.flyToPoints(r.legs.flatMap((l) => l.pts), 0.6)
    else if (settings.home) scene.flyToPoint(settings.home.x, settings.home.y, 600, 0.6)
  }
  openOnboard(settings.home ? 2 : 1)

  let last = performance.now()
  const tick = (now: number) => {
    const dt = Math.min(0.1, (now - last) / 1000)
    last = now
    if (sim.waterAnim) {
      setWater(sim.water + dt / 8)
      if (sim.water >= 1) sim.waterAnim = false
    }
    if (tl.playing && tlActive()) {
      tl.acc += dt
      if (tl.acc > 0.7) {
        tl.acc = 0
        const mins = timeline!.data.scenarios[tl.scn].minutes
        const i = timeline!.frameAt(tl.scn, tl.minute)
        if (i >= mins.length - 1) {
          tl.playing = false
          const b = document.getElementById('tl-play')
          if (b) b.textContent = '時間を進める'
        } else setTlMinute(mins[i + 1])
      }
    }
    if (sim.line) {
      if (sim.playing) {
        sim.dist += speed().mps * sim.rate * dt
        const end = simEnd(activeRoute()!, sim.line.total)
        if (sim.dist >= end) {
          sim.dist = end
          sim.playing = false
          storyArrived()
        }
      }
      updateHud(dt)
    }
    scene.render(dt)
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)

  if ('serviceWorker' in navigator && import.meta.env.PROD) navigator.serviceWorker.register('./sw.js').catch(() => {})
  // 動作確認用
  ;(window as unknown as Record<string, unknown>).__app = { scene, sim, settings, setHome, data, tl, story }
}

main()
