// 地震直後の行動ガイド。
// 文面は公的機関の一般向け資料を参考に構成した試作で、専門家の監修は受けていない（README 参照）。
// 項目を足す・直すときは、根拠にした資料を SOURCES に書くこと。

export type Housing = 'house' | 'lowrise' | 'highrise'
export type Member = 'infant' | 'elder' | 'wheelchair' | 'pet'

export const HOUSING_LABEL: Record<Housing, string> = {
  house: '戸建て',
  lowrise: 'マンション・アパート（低〜中層）',
  highrise: '高層マンション',
}

export const MEMBER_LABEL: Record<Member, string> = {
  infant: '乳幼児がいる',
  elder: '高齢の家族がいる',
  wheelchair: '車いす・歩行に支えが必要',
  pet: 'ペットがいる',
}

export interface Step {
  text: string
  why?: string
  /** 条件。書いてあるときは、その住まい・家族のときだけ表示する */
  housing?: Housing[]
  member?: Member[]
}

export interface Phase {
  id: string
  when: string
  title: string
  steps: Step[]
}

export const SOURCES = [
  '東京消防庁「地震 その時 10のポイント」',
  '内閣府 防災情報のページ（地震への備え・災害時の行動）',
  '総務省消防庁「地震による被害を防ぐために」',
  '東京都「東京防災」「東京マンション防災」',
  '環境省「人とペットの災害対策ガイドライン」',
]

export const PHASES: Phase[] = [
  {
    id: 'shake',
    when: '揺れている間',
    title: 'まず自分の身を守る',
    steps: [
      { text: '机やテーブルの下にもぐり、頭を守る。物が「落ちてこない・倒れてこない・移動してこない」場所へ。', why: '揺れている間は歩き回るほうがけがをしやすい。' },
      { text: '火を使っていても、無理に消しに行かない。揺れがおさまってから始末する。', why: 'やけどや転倒のおそれがある。多くのガスメーターは強い揺れで自動的にガスを止める。' },
      { text: '背の高い家具、窓ガラス、大型の家電から離れる。' },
      { text: '揺れが大きく長く続くことがある。固定していない家具やコピー機などが大きく動くので、つかまれる場所で姿勢を低くする。', housing: ['highrise'], why: '高い階ほど、ゆっくりした大きな揺れ（長周期地震動）が長く続きやすい。' },
      { text: 'エレベーターの中にいたら、すべての階のボタンを押し、止まった階で降りる。', housing: ['lowrise', 'highrise'] },
      { text: '乳幼児は抱きかかえ、自分の体でおおうようにして頭を守る。', member: ['infant'] },
      { text: '車いすはブレーキをかけ、頭を低くしてクッションや腕で守る。', member: ['wheelchair'] },
    ],
  },
  {
    id: 'after',
    when: '揺れがおさまったら（〜2分）',
    title: '火の始末と出口の確保',
    steps: [
      { text: '火の元を確かめる。火が出ていたら、小さいうちに落ちついて消す。', why: '天井に火が届くほどになったら消火をやめて避難する。' },
      { text: '玄関のドアや窓を開けて、出口を確保する。', why: '建物がゆがむとドアが開かなくなることがある。' },
      { text: '靴かスリッパをはく。床に割れたガラスや食器が散らばっていることがある。' },
      { text: 'あわてて外へ飛び出さない。瓦・窓ガラス・看板などが落ちてくることがある。' },
      { text: '建物が傾いた、大きなひび割れがある、きしむ音がするなど、倒れるおそれを感じたら外へ出る。', housing: ['house'] },
      { text: '避難するときはエレベーターを使わず、階段を使う。', housing: ['lowrise', 'highrise'], why: '余震で止まり、閉じ込められることがある。' },
      { text: '階段での移動が難しい場合は、無理に降りず、近所の人や管理組合に助けを求める。', housing: ['lowrise', 'highrise'], member: ['wheelchair', 'elder'] },
    ],
  },
  {
    id: 'info',
    when: '〜10分',
    title: '正しい情報と家族の無事を確かめる',
    steps: [
      { text: 'ラジオ・テレビ・自治体の発信など、確かな情報源で状況を確かめる。うわさに動かされない。' },
      { text: '海や川の近くでは、津波の情報を確かめる。津波警報・注意報が出たら、すぐに高い所へ。' },
      { text: '家族の無事を確かめる。電話がつながりにくいときは、災害用伝言ダイヤル（171）や災害用伝言板を使う。' },
      { text: '隣近所に声をかけ、閉じ込められた人やけが人がいないか確かめる。' },
      { text: '門や塀、自動販売機、電柱には近寄らない。', why: 'ブロック塀などは余震で倒れることがある。' },
      { text: '排水管が壊れていないと分かるまで、トイレや台所の水を流さない。', housing: ['lowrise', 'highrise'], why: '壊れた配管に流すと、下の階に汚水があふれることがある。' },
      { text: 'ペットを落ちつかせ、キャリーやリードを用意する。逃げ出さないよう、ドアや窓の開け方に気をつける。', member: ['pet'] },
    ],
  },
  {
    id: 'decide',
    when: '10分〜',
    title: 'とどまるか、避難するかを決める',
    steps: [
      { text: '火事が近づいている、建物が倒れそう、自治体から避難の指示が出た、というときは避難する。' },
      { text: '自宅が無事で、火事などの危険がなければ、自宅にとどまること（在宅避難）も選べる。', why: '避難所は、自宅で生活できない人のための場所でもある。' },
      { text: '建物に大きな被害がなければ、在宅避難が基本になる。水・食料・携帯トイレを各家庭で備えておく。', housing: ['highrise'], why: 'エレベーターが長く止まると、上の階との行き来が難しくなる。' },
      { text: '避難の前に、ブレーカーを落とし、ガスの元栓を閉める。', why: '電気が戻ったときに出火する「通電火災」を防ぐ。' },
      { text: '避難は歩いて。荷物は最小限にし、両手を空ける。' },
      { text: '抱っこひもを使い、両手を空ける。ベビーカーは、がれきや段差で進めないことがある。', member: ['infant'] },
      { text: '早めに動く。薬、お薬手帳、補聴器、めがね、入れ歯などを持つ。', member: ['elder'] },
      { text: '段差や階段のない道を、ふだんから確かめておく。このアプリの「階段を避ける」設定で経路を調べられる。', member: ['wheelchair'] },
      { text: 'ペットと一緒に避難する（同行避難）。避難所での受け入れ方は自治体ごとに違うので、事前に確かめておく。', member: ['pet'] },
    ],
  },
]

export function stepsFor(phase: Phase, housing: Housing, members: Member[]): Step[] {
  return phase.steps.filter((s) => {
    if (s.housing && !s.housing.includes(housing)) return false
    if (s.member && !s.member.some((m) => members.includes(m))) return false
    return true
  })
}
