import './style.css'
import { depthAt, inArea, loadData, toLocal } from './data'
import { buildGraph, formatMinutes, plan, pointAt, SPEEDS, toPolyline } from './graph'
import type { Candidate, Graph, Plan, Polyline, Route, RouteKind } from './graph'
import { HOUSING_LABEL, MEMBER_LABEL, PHASES, SOURCES, stepsFor } from './guide'
import type { Housing, Member } from './guide'
import { DEPTH_BANDS, RANK_COLORS, Scene3D } from './scene'
import { formatSpan, Timeline } from './timeline'
import type { TimelineData } from './timeline'
import type { CameraMode } from './scene'
import { MODE_LABEL } from './types'
import type { AppData, Mode, Town } from './types'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
const m = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)}km` : `${Math.round(v)}m`)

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

let data: AppData
let graph: Graph
let scene: Scene3D
let current: Plan | null = null
let selected = 0
let kind: RouteKind = 'shortest'
let picking = false
/** 自宅の建物を地図で選んでいる間は、経路に合わせてカメラを動かさない */
let pinning = false

// シミュレーションの状態
const sim = { line: null as Polyline | null, dist: 0, playing: false, rate: 20, water: 0, waterAnim: false }

// 浸水の時間変化（浸水ナビ）。minute は「破堤からの経過時間」、depart は歩きはじめた時刻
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
  if (!a) return 'この想定では届かない'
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
    <p class="note">この経路を歩く時間の目安は ${walk} です。上は、特定の地点の堤防が切れたという想定ごとの結果で、データは10分〜数時間おきのため幅で示しています。実際にどこが、いつ切れるかは分かりません。水が届くまでの時間を「余裕」と考えず、自治体の避難情報が出た時点で動いてください。</p>`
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
  scene.setTint(settings.tint)
  applyTimeline()
  draw(!pinning)
  renderRoute()
  renderSim()
  renderLegend()
}

function draw(frame = true) {
  const r = activeRoute()
  const cands = current?.candidates.map((c) => c.shelter) ?? []
  scene.setShelters(data.shelters, settings.mode, cands, r?.shelter ?? null)
  scene.setRoute(pinning ? null : (r?.legs ?? null), settings.mode)
  if (settings.home) scene.setHome(settings.home.x, settings.home.y)
  if (r && frame) scene.frame(r.legs.flatMap((l) => l.pts))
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

function renderRoute() {
  const el = $('tab-route')
  const modes = (Object.keys(MODE_LABEL) as Mode[])
    .map((k) => `<button class="chip" data-mode="${k}" aria-pressed="${settings.mode === k}">${MODE_LABEL[k]}</button>`).join('')
  let body = ''
  if (!settings.home) {
    body = `<p class="lead">地図をタップして、自宅の位置を選んでください。</p>
      <div class="row"><button class="btn" id="sample">サンプル（勝どき）</button><button class="btn" id="sample2">サンプル（日本橋浜町）</button></div>
      <p class="hint">勝どきは高潮、日本橋浜町は洪水（荒川の堤防が切れた場合の時間変化）を試すのに向いています。</p>`
  } else if (!current) {
    body = '<p class="lead">近くに道路データがありません。別の地点を選んでください。</p>'
  } else if (!current.candidates.length) {
    body = `<p class="lead">この範囲には、「${MODE_LABEL[settings.mode]}」に対応する指定緊急避難場所が、国土地理院のデータに登録されていません。</p>
      <p>登録がないだけで、自治体が別の形で避難先を定めていることがあります。お住まいの自治体の公式情報で確かめてください。</p>`
  } else {
    const cards = current.candidates.map((c: Candidate, i) => `
      <button class="card" data-cand="${i}" aria-pressed="${i === selected}">
        <b>${esc(c.shelter.name)}</b>
        <span>${m(c.shortest.length)}・${formatMinutes(c.shortest.length, speed().mps)}</span>
        <small>${esc(c.shelter.muni.replace('東京都', ''))}</small>
      </button>`).join('')
    const c = current.candidates[selected]
    const r = activeRoute()!
    const kinds = c.careful
      ? `<div class="seg" role="group" aria-label="経路の選び方">
          <button data-kind="shortest" aria-pressed="${kind === 'shortest'}">最短 ${m(c.shortest.length)}</button>
          <button data-kind="careful" aria-pressed="${kind === 'careful'}">注意点を避ける ${m(c.careful.length)}</button>
        </div>`
      : '<p class="hint">注意点を避ける経路は、最短の経路と同じです。</p>'
    body = `<p class="count">「${MODE_LABEL[settings.mode]}」に対応する指定緊急避難場所：範囲内 ${current.designated}か所。近い順に${current.candidates.length}か所</p>
      <div class="cards">${cards}</div>
      ${kinds}
      <div class="result">
        <p class="big">${m(r.length)}<span>徒歩 約${formatMinutes(r.length, speed().mps)}</span></p>
        <p class="hint">${esc(c.shelter.addr)}${c.shelter.note ? `／${esc(c.shelter.note)}` : ''}</p>
        ${summaryRows(r)}
        ${arrivalBlock(r)}
        <button class="btn primary" id="go-sim">この道を3Dで歩いてみる</button>
      </div>`
  }
  el.innerHTML = `
    <button class="link" id="to-intro">← はじめの画面（見たいものを選ぶ）へ</button>
    <div class="chips" role="group" aria-label="災害の種類">${modes}</div>
    <div class="row">
      <button class="btn" id="pick" aria-pressed="${picking}">${settings.home ? '自宅を選び直す' : '地図で自宅を選ぶ'}</button>
      <button class="btn" id="locate">現在地を使う</button>
    </div>
    <div class="row">
      <label>歩く速さ <select id="speed">${SPEEDS.map((s) => `<option value="${s.id}" ${s.id === settings.speed ? 'selected' : ''}>${s.label}</option>`).join('')}</select></label>
      <label class="check"><input type="checkbox" id="steps" ${settings.avoidSteps ? 'checked' : ''}/> 階段を避ける</label>
    </div>
    ${body}
    <p class="note">所要時間は距離を歩く速さで割った目安で、混雑・信号・がれき・浸水による遅れを含みません。経路は道路データから機械的に求めたもので、通れることを保証しません。</p>`
  el.querySelectorAll<HTMLElement>('[data-mode]').forEach((b) => (b.onclick = () => {
    settings.mode = b.dataset.mode as Mode
    selected = 0
    kind = 'shortest'
    save()
    recompute()
  }))
  el.querySelectorAll<HTMLElement>('[data-cand]').forEach((b) => (b.onclick = () => {
    selected = Number(b.dataset.cand)
    kind = 'shortest'
    stopSim()
    draw()
    renderRoute()
    renderSim()
  }))
  el.querySelectorAll<HTMLElement>('[data-kind]').forEach((b) => (b.onclick = () => {
    kind = b.dataset.kind as RouteKind
    stopSim()
    draw()
    renderRoute()
    renderSim()
  }))
  $('pick').onclick = () => {
    picking = !picking
    if (picking) toast('地図をタップして、自宅の位置を選んでください')
    renderRoute()
  }
  $('locate').onclick = () => locate()
  $('to-intro').onclick = () => openOnboard(settings.home ? 2 : 1)
  $<HTMLSelectElement>('speed').onchange = (e) => {
    settings.speed = (e.target as HTMLSelectElement).value
    save()
    renderRoute()
    renderSim()
  }
  $<HTMLInputElement>('steps').onchange = (e) => {
    settings.avoidSteps = (e.target as HTMLInputElement).checked
    save()
    recompute()
  }
  const sample = document.getElementById('sample')
  if (sample) sample.onclick = () => setHome(toLocal(data.meta, 139.7772, 35.6578))
  const sample2 = document.getElementById('sample2')
  if (sample2) sample2.onclick = () => {
    settings.mode = 'flood'
    setHome(toLocal(data.meta, 139.7905, 35.687))
  }
  const go = document.getElementById('go-sim')
  if (go) go.onclick = () => {
    showTab('sim')
    startSim()
  }
}

function setHome(p: { x: number; y: number }, name: string | null = null): boolean {
  if (!inArea(data.meta, p.x, p.y)) {
    toast(`この試作が対応しているのは${data.meta.area}とその周辺だけです`)
    return false
  }
  settings.home = { x: Math.round(p.x), y: Math.round(p.y) }
  settings.homeName = name
  picking = false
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

// ---------------------------------------------------------------- 3Dで歩く
function startSim() {
  const r = activeRoute()
  if (!r) return
  sim.line = toPolyline(r)
  sim.dist = simStart(r)
  sim.playing = true
  tl.depart = tl.minute
  tl.playing = false
  if (scene.cameraMode === 'free') scene.setCameraMode('follow')
  renderSim()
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
  $('hud').hidden = true
  $('legend').hidden = false
  $('view').classList.remove('underwater')
}

function profileSvg(r: Route): string {
  // 経路に沿った想定浸水深の断面。値のない区間は灰色の帯で示す
  const W = 320, H = 70
  let x = 0
  const max = Math.max(3, r.summary.depthMax ?? 0)
  const parts: string[] = []
  for (const leg of r.legs) {
    const w = (leg.len / r.length) * W
    const d = leg.edge ? (settings.mode === 'flood' ? leg.edge[7] : leg.edge[8]) : null
    if (d === null) parts.push(`<rect x="${x.toFixed(1)}" y="${H - 4}" width="${Math.max(w, 0.5).toFixed(1)}" height="4" fill="#c9c9c9"/>`)
    else {
      const h = (d / max) * (H - 8)
      parts.push(`<rect x="${x.toFixed(1)}" y="${(H - h).toFixed(1)}" width="${Math.max(w, 0.5).toFixed(1)}" height="${h.toFixed(1)}" fill="${d >= 3 ? '#d32f2f' : d >= 0.5 ? '#ef6c00' : '#6aa8db'}"/>`)
    }
    x += w
  }
  const yPerson = H - (1.7 / max) * (H - 8)
  return `<svg viewBox="0 0 ${W} ${H}" class="profile" role="img" aria-label="経路に沿った想定浸水深">
    ${parts.join('')}
    <line x1="0" x2="${W}" y1="${yPerson}" y2="${yPerson}" stroke="#333" stroke-dasharray="3 3" stroke-width="0.7"/>
    <text x="2" y="${yPerson - 2}" font-size="8" fill="#333">大人の身長 1.7m</text>
    <line id="profile-pos" x1="0" x2="0" y1="0" y2="${H}" stroke="#12355b" stroke-width="1.5"/>
  </svg>`
}

function renderSim() {
  const el = $('tab-sim')
  const r = activeRoute()
  if (!r) {
    el.innerHTML = '<p class="lead">先に「ルート」で自宅と避難場所を選んでください。</p>'
    return
  }
  const water = settings.mode === 'flood' || settings.mode === 'surge'
  const rates = [1, 20, 60, 120]
  const cams: [CameraMode, string][] = [['follow', '後ろから'], ['eye', '目線'], ['free', '上から']]
  el.innerHTML = `
    <p class="count">${esc(r.shelter.name)} まで ${m(r.length)}・徒歩 約${formatMinutes(r.length, speed().mps)}</p>
    <div class="row">
      <button class="btn primary" id="play">${sim.playing ? '一時停止' : sim.line ? '再開' : '歩きはじめる'}</button>
      <button class="btn" id="restart">最初から</button>
    </div>
    <input type="range" id="scrub" min="0" max="1000" value="0" aria-label="経路上の位置" />
    <div class="row wrap">
      <span class="lbl">再生の速さ</span>
      <div class="seg">${rates.map((v) => `<button data-rate="${v}" aria-pressed="${sim.rate === v}">${v}倍</button>`).join('')}</div>
    </div>
    <div class="row wrap">
      <span class="lbl">視点</span>
      <div class="seg">${cams.map(([k, t]) => `<button data-cam="${k}" aria-pressed="${scene.cameraMode === k}">${t}</button>`).join('')}</div>
    </div>
    ${water ? `<div class="row"><label class="check"><input type="checkbox" id="tint" ${settings.tint ? 'checked' : ''}/> 建物を想定浸水深で色分けする</label></div>` : ''}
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
    <p class="note">スライダーの時刻に家を出たとして歩きます。${esc(timeline.data.scenarios[tl.scn].location)} 地点の堤防が切れた、という1つの想定（${esc(timeline.data.scenarios[tl.scn].scale)}）で、実際にどこが、いつ切れるかは分かりません。データにあるのは深さの区分だけなので、<b>水面は各区分の下限の高さ</b>に描いています（0.5〜3m なら 0.5m）。時刻は10分〜数時間おきで、その間の変化は分かりません。</p>` : ''}` : ''}
    ${water && !tlActive() ? `
    <h3>想定されている浸水の深さを重ねる</h3>
    <div class="row">
      <input type="range" id="water" min="0" max="100" value="${Math.round(sim.water * 100)}" aria-label="水位（想定最大に対する割合）" />
      <output id="water-out">${Math.round(sim.water * 100)}%</output>
    </div>
    <div class="row">
      <button class="btn" id="water-anim">水位を上げてみる</button>
      <button class="btn" id="water-off">水を消す</button>
    </div>
    <p class="note">100%が、${settings.mode === 'flood' ? '想定最大規模の洪水' : '東京都の高潮浸水想定'}での浸水の深さです。水が増えていく速さは公開データに含まれていないため、<b>水位の上がり方は見せ方であって、予測ではありません。</b>実際には、浸水が始まる前に避難を終えることが前提です。</p>
    ${profileSvg(r)}
    <p class="hint">経路に沿った想定浸水深（左が自宅、右が避難場所。灰色はデータのない区間）</p>` : `
    <p class="note">${settings.mode === 'quake' ? '地震のあとは、建物や塀の倒壊、火災、液状化などで道がふさがることがあります。この表示は平常時の街の形で、被害のようすは再現していません。' : '大規模な火事では、風向きと延焼の方向で安全な経路が変わります。この表示は平常時の街の形です。'}</p>`}`
  $('play').onclick = () => {
    if (!sim.line) startSim()
    else {
      if (sim.dist >= simEnd(r, sim.line.total) - 0.01) sim.dist = simStart(r)
      sim.playing = !sim.playing
      renderSim()
    }
  }
  $('restart').onclick = startSim
  const scrub = $<HTMLInputElement>('scrub')
  scrub.oninput = () => {
    if (!sim.line) {
      startSim()
      sim.playing = false
    }
    sim.dist = (Number(scrub.value) / 1000) * sim.line!.total
    sim.playing = false
    $('play').textContent = '再開'
  }
  el.querySelectorAll<HTMLElement>('[data-rate]').forEach((b) => (b.onclick = () => {
    sim.rate = Number(b.dataset.rate)
    el.querySelectorAll('[data-rate]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
  }))
  el.querySelectorAll<HTMLElement>('[data-cam]').forEach((b) => (b.onclick = () => {
    scene.setCameraMode(b.dataset.cam as CameraMode)
    el.querySelectorAll('[data-cam]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
  }))
  const tint = document.getElementById('tint') as HTMLInputElement | null
  if (tint) tint.onchange = () => {
    settings.tint = tint.checked
    save()
    scene.setTint(settings.tint)
    renderLegend()
  }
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
      if (!a) return toast('この想定では、自宅の地点に浸水は届きません')
      tl.playing = false
      setTlMinute(a.by)
    }
  }
  if (water && !tlActive()) {
    const w = $<HTMLInputElement>('water')
    w.oninput = () => {
      sim.waterAnim = false
      setWater(Number(w.value) / 100)
    }
    $('water-anim').onclick = () => {
      sim.water = 0
      sim.waterAnim = true
    }
    $('water-off').onclick = () => {
      sim.waterAnim = false
      setWater(0)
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

function updateHud(dt: number) {
  const hud = $('hud')
  const r = activeRoute()
  if (!sim.line || !r) return
  const p = pointAt(sim.line, sim.dist)
  scene.placeAvatar(p.x, p.y, p.heading, sim.playing, dt, Math.sqrt(Math.min(sim.rate, 4)))
  const leg = r.legs[p.leg]
  const tags: string[] = []
  if (leg?.edge) {
    if (leg.edge[4]) tags.push('<em class="warn">橋</em>')
    if (leg.edge[5]) tags.push('<em class="warn">地下道・アンダーパス</em>')
    if (graph.classes[leg.edge[3]] === 'steps') tags.push('<em class="warn">階段</em>')
    const name = data.roads.names[leg.edge[9]]
    if (name) tags.push(`<em>${esc(name)}</em>`)
  }
  let depth = ''
  if (tlActive()) {
    applyTimeline()
    const now = tlNow()
    const rank = timeline!.rankAt(tl.scn, timeline!.frameAt(tl.scn, now), p.x, p.y)
    scene.setGauge(timeline!.data.rankFloor[rank], rank === 0 ? '' : `浸水 ${timeline!.data.rankLabels[rank]}`)
    depth = `<div class="depth">破堤から ${formatSpan(now)}<br/>この地点の浸水 <b>${timeline!.data.rankLabels[rank]}</b></div>`
  } else if (settings.mode === 'flood' || settings.mode === 'surge') {
    const d = depthAt(data, settings.mode, p.x, p.y)
    scene.setGauge(d, d === null ? '' : `想定 ${d.toFixed(1)}m`)
    depth = `<div class="depth">この地点の想定浸水深 <b>${d === null ? 'データなし' : `${d.toFixed(1)}m`}</b>${d === null ? '' : `<span>${depthWords(d)}</span>`}</div>`
  }
  else scene.setGauge(null)
  const dHere = depthAt(data, settings.mode, p.x, p.y)
  const under = !tlActive() && scene.cameraMode !== 'free' && dHere !== null && dHere * sim.water > scene.eyeHeight
  $('view').classList.toggle('underwater', under)
  if (under) tags.unshift('<em class="warn">視点が水面より下です</em>')
  const sec = sim.dist / speed().mps
  $('legend').hidden = true
  hud.hidden = false
  hud.innerHTML = `<div class="time">${Math.floor(sec / 60)}分${String(Math.floor(sec % 60)).padStart(2, '0')}秒<span>あと ${m(Math.max(0, simEnd(r, sim.line.total) - sim.dist))}</span></div>${depth}<div class="tags">${tags.join('')}</div>`
  const scrub = document.getElementById('scrub') as HTMLInputElement | null
  if (scrub && document.activeElement !== scrub) scrub.value = String(Math.round((sim.dist / sim.line.total) * 1000))
  const pos = document.getElementById('profile-pos')
  if (pos) {
    const x = String((sim.dist / sim.line.total) * 320)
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
    save()
    renderGuide()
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
    <p class="lead">対象は<b>${meta.area}</b>です。3Dの街のデータがそろっている自治体に限って作っています。</p>
    <h3>使っているデータ</h3>
    <ul class="sources">${meta.sources.map((s) => `<li><b>${esc(s.what)}</b><br/>${esc(s.name)}（${esc(s.by)}、${esc(s.license)}）<small>${esc(s.via)}</small></li>`).join('')}
      ${data.lod2 ? `<li><b>外壁写真つきの建物</b><br/>${esc(data.lod2.source)}（国土交通省、CC BY 4.0）<small>外壁と屋根の写真は航空写真から作られたもので、路上の目線ではぼやけて見えます。近くの建物だけ読み込み、遠くは箱の形で表示します。</small></li>` : ''}
      <li><b>歩く人のモデルと歩行の動き</b><br/>Microsoft Rocketbox Avatar Library（Microsoft、MIT License）</li>
      <li><b>地面と屋根の写真</b><br/>${esc(data.photo.source)}（国土地理院、国土地理院コンテンツ利用規約）<small>撮影の時期は場所によって異なり、いまの街並みと違うことがあります。</small></li>
      <li><b>町名の一覧と代表点</b><br/>Geolonia 住所データ（株式会社Geolonia、CC BY 4.0）<small>元データは国土交通省 位置参照情報ほか。</small></li>
      <li><b>番（街区）ごとの位置</b><br/>Overture Maps の住所データ（OpenAddresses 収録の東京都のデータ、CC BY 4.0）<small>番までの位置で、号（建物ごと）の位置はありません。自宅の建物は地図で選んでください。</small></li></ul>
    <h3>このアプリで分かること・分からないこと</h3>
    <ul class="plain">
      <li>建物 ${data.buildings.length.toLocaleString()}棟のうち、洪水の想定浸水深の値があるのは ${nFlood.toLocaleString()}棟、高潮は ${nSurge.toLocaleString()}棟です。値のない建物は灰色で示し、0mとは扱いません（区域の外なのか、調べられていないのかを、このデータでは区別できません）。</li>
      <li>洪水の想定は次の流域のものです：${meta.rivers.map(esc).join('、')}。内水氾濫と津波の想定は入っていません。</li>
      <li>道路と地面の浸水深は、${meta.grid.reach}m以内にある建物の値の平均から求めています。道路そのものを測った値ではありません。</li>
      <li>道路 ${data.roads.edges.length.toLocaleString()}区間のうち、幅員の値があるのは ${nWidth}区間だけです。3D表示の道の太さは種別ごとの見た目で、実際の幅ではありません。</li>
      <li>指定緊急避難場所は2023年12月時点のデータです。その後の変更は反映されていません。登録のない自治体もあります。</li>
      <li>時間ごとの浸水のひろがりは、浸水ナビ（国土地理院）の、荒川の堤防が切れた場合の想定です。建物の色に使っている洪水の想定（隅田川・神田川など）とは別の川の想定で、深さは区分（0.5m未満、0.5〜3m など）でしか分かりません。</li>
      <li>地面の高低差は表示していません。</li>
      <li>近くの建物は PLATEAU の外壁写真つきモデル（LOD2）です。遠くの建物と、LOD2 の無い建物は箱の形で、その外壁の色と窓は見た目のための模様です。</li>
      <li>建物の壁の白い線と濡れた色は、その場所の水面の高さです。歩く人の横の標尺は0.5mごとの赤白で、青い印がその地点の想定の深さです。</li>
    </ul>
    <h3>歩く速さ</h3>
    <p>毎秒1.0m と 毎秒0.5m は、消防庁「津波避難対策推進マニュアル検討会報告書」が避難の計画づくりで示している目安です。分速80m は不動産の表示で使われる平常時の徒歩の基準です。</p>
    <p class="note">これは試作です。公的な避難計画やハザードマップの代わりにはなりません。災害時は自治体の公式情報に従ってください。</p>`
}

function renderLegend() {
  // 自動の案内の間は、凡例は時間変化の色分けのときだけ出す
  $('legend').classList.toggle('min', story.on && !tlActive())
  if (tlActive()) {
    const sc = timeline!.data.scenarios[tl.scn]
    $('legend').innerHTML = `<b>${esc(sc.location)} の堤防が切れた場合（浸水ナビ）</b>${timeline!.data.rankLabels.slice(1).map((l, i) => `<span><i style="background:${RANK_COLORS[i + 1]}"></i>${l}</span>`).join('')}`
    return
  }
  const water = (settings.mode === 'flood' || settings.mode === 'surge') && settings.tint
  $('legend').innerHTML = water
    ? `<b>${MODE_LABEL[settings.mode]}の想定浸水深</b>${DEPTH_BANDS.map((b) => `<span><i style="background:${b.color}"></i>${b.label}</span>`).join('')}<span><i style="background:#c9c9c9"></i>データなし</span>`
    : `<span><i style="background:#1f8a4c"></i>「${MODE_LABEL[settings.mode]}」に対応する避難場所</span><span><i style="background:#9aa39d"></i>対応していない避難場所</span>`
}

function showTab(name: string) {
  for (const t of ['route', 'sim', 'guide', 'about']) {
    $(`tab-${t}`).hidden = t !== name
    document.querySelector(`[data-tab="${t}"]`)!.setAttribute('aria-selected', String(t === name))
  }
  if (name !== 'sim' && sim.line) {
    sim.playing = false
  }
}


// ---------------------------------------------------------------- はじめの画面と、自動で進む案内
type StoryKind = 'surge' | 'flood' | 'quake'
const STORIES: { id: StoryKind | 'guide'; title: string; text: string }[] = [
  { id: 'surge', title: '高潮で、街はどこまで沈むか', text: '想定されている深さまで水を重ね、避難場所まで歩きます' },
  { id: 'flood', title: '堤防が切れたら、水はいつ届くか', text: '荒川の堤防が切れた想定で、浸水のひろがりを時間を追って見ます' },
  { id: 'quake', title: '地震のあと、避難場所まで歩く', text: '最寄りの避難場所までの道のりを、街の中を歩いて確かめます' },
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
  document.body.classList.add('story-on')
  scene.resize()
  renderPin(false)
  scene.flyAbove(p.x, p.y, 230, 1.6)
}

function renderPin(chosen: boolean) {
  const el = $('story')
  el.hidden = false
  el.innerHTML = `
    <p class="stepno">2 / 3</p>
    <p class="cap">${chosen ? 'この位置を自宅にします' : '自宅の建物をタップしてください'}</p>
    <p class="sub">${esc(pinName ?? '')} のあたりを表示しています。青い印が自宅の位置です。${chosen ? '違うときは、もう一度タップしてください。' : '指で動かして探せます（2本指で拡大）。'}</p>
    <div class="row">
      <button class="btn" id="pin-back">戻る</button>
      <button class="btn ${chosen ? 'primary' : ''}" id="pin-ok">${chosen ? 'ここで決定' : '印の位置のまま進む'}</button>
    </div>`
  scene.setBottomInset(el.offsetHeight)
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
  $('story').hidden = true
  scene.setBottomInset(0)
  const el = $('onboard')
  el.hidden = false
  if (step === 1) {
    el.innerHTML = `<div class="sheet">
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
      <h1>何を見ますか</h1>
      <p class="hint">選ぶと、すぐに3Dの映像が始まります。${settings.homeName ? `場所：${esc(settings.homeName)}` : ''}</p>
      <div class="choices">${STORIES.map((s) => `<button data-story="${s.id}"><b>${s.title}</b><span>${s.text}</span></button>`).join('')}</div>
      <div class="row">
        <button class="btn" id="ob-back">場所を選び直す</button>
        <button class="btn" id="ob-detail">自分で操作する</button>
      </div>
    </div>`
    el.querySelectorAll<HTMLElement>('[data-story]').forEach((b) => (b.onclick = () => {
      el.hidden = true
      const id = b.dataset.story as StoryKind | 'guide'
      if (id === 'guide') {
        leaveStory()
        showTab('guide')
      } else runStory(id)
    }))
    $('ob-back').onclick = () => openOnboard(1)
    $('ob-detail').onclick = () => {
      el.hidden = true
      leaveStory()
      showTab('route')
      if (!settings.seenHelp) openTutorial()
    }
  }
}

/** 案内を終えて、自分で操作する画面にする */
function leaveStory() {
  story.run++
  story.on = false
  $('story').hidden = true
  document.body.classList.remove('story-on')
  scene.setBottomInset(0)
  scene.resize()
  draw(false)
  renderRoute()
  renderSim()
  renderLegend()
}

function caption(cap: string, sub = '') {
  story.cap = cap
  story.sub = sub
  renderStory()
}

function renderStory() {
  const el = $('story')
  el.hidden = !story.on
  if (!story.on) return
  const cams: [CameraMode, string][] = [['follow', '背後'], ['eye', '目線'], ['free', '上空']]
  const rates = [1, 3, 10, 30]
  const walk = story.phase === 'walk'
  el.innerHTML = `
    <p class="cap">${esc(story.cap)}</p>
    ${story.sub ? `<p class="sub">${esc(story.sub)}</p>` : ''}
    ${walk ? `<div class="row">
      <button class="btn" id="st-play">${sim.playing ? '一時停止' : '再開'}</button>
      <div class="seg" role="group" aria-label="視点">${cams.map(([k, t]) => `<button data-cam="${k}" aria-pressed="${scene.cameraMode === k}">${t}</button>`).join('')}</div>
    </div>
    <div class="row"><span class="lbl">速さ</span><div class="seg" role="group" aria-label="再生の速さ">${rates.map((v) => `<button data-rate="${v}" aria-pressed="${sim.rate === v}">${v}倍</button>`).join('')}</div></div>` : ''}
    <div class="row">
      ${story.phase === 'end' ? '<button class="btn" id="st-again">もう一度</button>' : ''}
      <button class="btn" id="st-other">ほかを見る</button>
      <button class="btn" id="st-detail">くわしく見る</button>
    </div>`
  scene.setBottomInset(el.offsetHeight)
  $('st-other').onclick = () => openOnboard(2)
  $('st-detail').onclick = () => {
    leaveStory()
    showTab('route')
    if (!settings.seenHelp) openTutorial()
  }
  const again = document.getElementById('st-again')
  if (again) again.onclick = () => runStory(story.kind)
  const play = document.getElementById('st-play')
  if (play) play.onclick = () => {
    sim.playing = !sim.playing
    play.textContent = sim.playing ? '一時停止' : '再開'
  }
  el.querySelectorAll<HTMLElement>('[data-cam]').forEach((b) => (b.onclick = () => {
    scene.setCameraMode(b.dataset.cam as CameraMode)
    el.querySelectorAll('[data-cam]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
  }))
  el.querySelectorAll<HTMLElement>('[data-rate]').forEach((b) => (b.onclick = () => {
    sim.rate = Number(b.dataset.rate)
    el.querySelectorAll('[data-rate]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)))
  }))
}

/** 歩き終えたとき（案内の途中なら、まとめを出す） */
function storyArrived() {
  if (!story.on || story.phase !== 'walk') return
  const r = activeRoute()
  story.phase = 'end'
  // 着いたら上空に引いて、歩いた道のり全体を見せる
  scene.setCameraMode('free')
  if (r) scene.flyToPoints(r.legs.flatMap((l) => l.pts), 2.5)
  caption(
    r ? `${r.shelter.name} に着きました。${m(r.length)}・徒歩 約${formatMinutes(r.length, speed().mps)}` : '着きました',
    '時間は距離を歩く速さで割った目安で、混雑・信号・がれき・浸水による遅れを含みません。「くわしく見る」で、ほかの避難場所や経路の注意点を確かめられます。',
  )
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
  document.body.classList.add('story-on')
  scene.resize()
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
      caption('高潮で想定されている深さまで、水を重ねます', '東京都の高潮浸水想定です。水位の上がり方は見せ方で、予測ではありません。')
      sim.water = 0
      sim.waterAnim = true
      await pause(8.6)
      const d = depthAt(data, 'surge', home.x, home.y)
      caption(
        d === null ? 'ご自宅の地点には、想定浸水深のデータがありません' : `ご自宅の地点の想定浸水深は ${d.toFixed(1)}m（${depthWords(d)}）`,
        d === null ? '区域の外なのか、調べられていないのかは、このデータでは区別できません。' : '家の前の道に、身長1.7mの人と標尺（赤白0.5mごと）を立てます。青い印がその地点の想定の深さです。',
      )
      // 家の前の道に人と標尺を立てて、深さを見比べられるようにする
      const r0 = activeRoute()
      if (r0 && d !== null) {
        const leg = r0.legs.find((l) => l.edge)
        const [px, py] = leg ? leg.pts[0] : [home.x, home.y]
        const [qx, qy] = leg ? leg.pts[1] : [home.x, home.y + 1]
        scene.showHome(false)
        const dp = depthAt(data, 'surge', px, py) ?? d
        scene.setGauge(dp, `想定 ${dp.toFixed(1)}m`)
        scene.placeAvatar(px, py, Math.atan2(qx - px, qy - py), false, 0)
        await scene.flyTo(scene.clearView(px, py, 14, Math.max(4.5, d + 2.5)), scene.camera.position.clone().set(px, Math.max(1.4, d * 0.6), -py), 3)
        ok()
        await pause(5)
        scene.hideAvatar()
        scene.setGauge(null)
        scene.showHome(true)
      } else await pause(4.5)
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
          arr ? `ご自宅の地点には、${arrivalText(arr)}に水が届く想定です` : 'この想定では、ご自宅の地点に水は届きません',
          arr ? '水が届くまでの時間を「余裕」と考えず、自治体の避難情報が出た時点で動いてください。' : 'ほかの地点の堤防が切れた場合や、ほかの川の想定では、結果が変わります。',
        )
        await pause(5.5)
      }
    }

    const r = activeRoute()
    if (!r) {
      story.phase = 'end'
      caption(
        current ? `この範囲には、「${MODE_LABEL[settings.mode]}」に対応する指定緊急避難場所が、国土地理院のデータに登録されていません` : '近くに道路のデータがなく、経路を求められませんでした',
        current ? '登録がないだけで、自治体が別の形で避難先を定めていることがあります。自治体の公式情報で確かめてください。' : '「くわしく見る」から、地図をタップして自宅の位置を選び直してください。',
      )
      return
    }
    caption(
      `最寄りの避難場所は ${r.shelter.name}。${m(r.length)}・徒歩 約${formatMinutes(r.length, speed().mps)}`,
      kind === 'quake' ? '平常時の街の形です。建物の倒壊や火災による通行止めは再現していません。' : kind === 'surge' ? '想定の深さの水を重ねたまま、道のりをたどります。' : '水が来る前に歩く想定で、道のりをたどります。',
    )
    await scene.flyToPoints(r.legs.flatMap((l) => l.pts), 2.8)
    ok()
    await pause(3)
    sim.waterAnim = false
    setWater(kind === 'surge' ? 1 : 0)
    if (tlActive()) setTlMinute(timeline!.data.scenarios[tl.scn].minutes[0])
    sim.rate = 3
    startSim()
    story.phase = 'walk'
    caption(`${r.shelter.name} へ歩いています`, kind === 'surge' ? '赤白の標尺は0.5mごと。青い印が、その地点の想定の深さです。実際には、水が来る前に避難を終えることが前提です。' : 'その地点の浸水の想定や、橋・階段を左上に表示します。')
  } catch (e) {
    if (e !== CANCEL) throw e
  }
}

function kind_reset() {
  kind = 'shortest'
}

function openTutorial() {
  const el = $('tutorial')
  el.hidden = false
  el.innerHTML = `<div class="sheet">
    <h1>使い方</h1>
    <ol class="howto">
      <li><b>町と番を選ぶ → 地図で自宅の建物をタップ → 見たいものを選ぶ</b><span>選ぶとすぐに3Dの映像が始まります。「ほかを見る」でいつでも選び直せます。</span></li>
      <li><b>街を動かす</b><span>スマートフォン：1本指で移動、2本指で回転・拡大。パソコン：ドラッグで移動、右ドラッグで回転、ホイールで拡大。歩いている間は「上空」の視点で動かせます。</span></li>
      <li><b>歩く映像</b><span>視点は「背後」「目線」「上空」。速さも変えられます。左上に、経過時間・残りの距離・その地点の浸水の想定が出ます。</span></li>
      <li><b>くわしく見る</b><span>ほかの避難場所、経路の注意点（橋・階段・想定浸水深）、歩く速さ、水位の重ね合わせ。自宅の位置は「自宅を選び直す」を押してから地図をタップします。</span></li>
      <li><b>色とマーク</b><span>青い丸＝自宅。緑の柱＝選んだ災害に対応する指定緊急避難場所（灰色は対応していない場所）。経路の橙＝橋・地下道・想定浸水0.5m以上、赤＝3m以上。</span></li>
    </ol>
    <p class="note">これは試作で、公的な避難計画やハザードマップの代わりにはなりません。災害時は自治体の公式情報に従ってください。</p>
    <button class="btn primary" id="tut-close">閉じる</button>
  </div>`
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
    if (r.ok) timeline = new Timeline((await r.json()) as TimelineData, data.meta.grid)
  } catch {
    timeline = null
  }
  const canvas = $<HTMLCanvasElement>('canvas')
  scene = new Scene3D(canvas, data, $('labels'))
  $('loading').remove()

  document.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) => (b.onclick = () => showTab(b.dataset.tab!)))

  // 地図のタップで自宅を選ぶ（ドラッグとは区別する）
  let down: { x: number; y: number } | null = null
  canvas.addEventListener('pointerdown', (e) => (down = { x: e.clientX, y: e.clientY }))
  canvas.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return
    if (!picking && !pinning && settings.home) return
    const p = scene.pick(e.clientX, e.clientY)
    if (!p) return
    if (pinning) {
      if (setHome(p, pinName)) renderPin(true)
    } else setHome(p, settings.homeName)
  })

  renderGuide()
  renderAbout()
  recompute()
  $('help').onclick = openTutorial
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
          const b = document.getElementById('play')
          if (b) b.textContent = 'もう一度歩く'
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
