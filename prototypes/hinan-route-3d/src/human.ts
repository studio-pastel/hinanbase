// 歩く人の模型。身長 1.7m。関節ごとに部品を分け、歩く動きを付ける。
import * as THREE from 'three'

export class Human {
  readonly group = new THREE.Group()
  private body = new THREE.Group()
  private legs: { hip: THREE.Group; knee: THREE.Group }[] = []
  private arms: { shoulder: THREE.Group; elbow: THREE.Group }[] = []
  private torso: THREE.Group
  private phase = 0

  constructor() {
    const mat = (c: string) => new THREE.MeshLambertMaterial({ color: c })
    const skin = mat('#e8b796')
    const jacket = mat('#e8590c') // 目立つ色の上着
    const pants = mat('#2b3a55')
    const shoe = mat('#2a2a2a')
    const hair = mat('#2b2420')
    const pack = mat('#5d6b78')
    const limb = (r1: number, r2: number, len: number, m: THREE.Material) => {
      const g = new THREE.Mesh(new THREE.CapsuleGeometry((r1 + r2) / 2, len - (r1 + r2), 4, 10), m)
      g.position.y = -len / 2
      g.castShadow = true
      return g
    }

    // 腰（高さ 0.92m）を基準に組み立てる
    this.body.position.y = 0.92
    this.group.add(this.body)

    const hips = new THREE.Mesh(new THREE.CapsuleGeometry(0.13, 0.12, 4, 10), pants)
    hips.rotation.z = Math.PI / 2
    hips.castShadow = true
    this.body.add(hips)

    this.torso = new THREE.Group()
    this.torso.position.y = 0.05
    this.body.add(this.torso)
    const chest = new THREE.Mesh(new THREE.CapsuleGeometry(0.15, 0.3, 4, 12), jacket)
    chest.scale.set(1.15, 1, 0.78)
    chest.position.y = 0.28
    chest.castShadow = true
    this.torso.add(chest)
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.05, 0.08, 8), skin)
    neck.position.y = 0.56
    this.torso.add(neck)
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.105, 16, 14), skin)
    head.scale.set(0.92, 1.1, 1)
    head.position.y = 0.69
    head.castShadow = true
    this.torso.add(head)
    const hairCap = new THREE.Mesh(new THREE.SphereGeometry(0.11, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.55), hair)
    hairCap.scale.set(0.95, 1.1, 1.04)
    hairCap.position.set(0, 0.7, 0.008)
    this.torso.add(hairCap)
    // 非常持ち出し袋
    const bag = new THREE.Mesh(new THREE.BoxGeometry(0.27, 0.36, 0.14), pack)
    bag.position.set(0, 0.3, 0.17)
    bag.castShadow = true
    this.torso.add(bag)

    for (const side of [-1, 1]) {
      const hip = new THREE.Group()
      hip.position.set(side * 0.09, -0.02, 0)
      hip.add(limb(0.075, 0.06, 0.44, pants))
      const knee = new THREE.Group()
      knee.position.y = -0.43
      knee.add(limb(0.055, 0.045, 0.43, pants))
      const foot = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.07, 0.24), shoe)
      foot.position.set(0, -0.44, -0.06)
      foot.castShadow = true
      knee.add(foot)
      hip.add(knee)
      this.body.add(hip)
      this.legs.push({ hip, knee })

      const shoulder = new THREE.Group()
      shoulder.position.set(side * 0.2, 0.47, 0)
      shoulder.rotation.z = side * 0.07
      shoulder.add(limb(0.05, 0.042, 0.3, jacket))
      const elbow = new THREE.Group()
      elbow.position.y = -0.29
      elbow.add(limb(0.04, 0.035, 0.27, jacket))
      const hand = new THREE.Mesh(new THREE.SphereGeometry(0.04, 8, 8), skin)
      hand.position.y = -0.29
      elbow.add(hand)
      shoulder.add(elbow)
      this.torso.add(shoulder)
      this.arms.push({ shoulder, elbow })
    }
    this.pose(0, 0)
  }

  /** 進行方向は模型の -Z。amount は 0=立ち止まり, 1=歩いている */
  private pose(phase: number, amount: number) {
    this.legs.forEach((leg, i) => {
      const p = phase + (i ? Math.PI : 0)
      const swing = Math.sin(p)
      leg.hip.rotation.x = swing * 0.52 * amount
      // 足が後ろから前へ振り出される間だけ膝を曲げる
      leg.knee.rotation.x = -Math.max(0, Math.cos(p)) * 0.95 * amount - 0.04
    })
    this.arms.forEach((arm, i) => {
      const p = phase + (i ? 0 : Math.PI)
      arm.shoulder.rotation.x = Math.sin(p) * 0.42 * amount
      arm.elbow.rotation.x = 0.25 + Math.max(0, Math.sin(p)) * 0.3 * amount
    })
    this.body.position.y = 0.92 - Math.abs(Math.sin(phase)) * 0.025 * amount + 0.012 * amount
    this.torso.rotation.x = -0.05 * amount
    this.torso.rotation.y = Math.sin(phase) * 0.09 * amount
  }

  /** dt 秒ぶん動かす。歩幅に合わせ、1秒に約1.8歩 */
  update(dt: number, moving: boolean, pace = 1) {
    if (moving) this.phase += dt * 1.8 * Math.PI * pace
    this.pose(this.phase, moving ? 1 : 0)
  }
}
