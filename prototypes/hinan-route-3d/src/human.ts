// 歩く人のモデル。Microsoft Rocketbox Avatar Library（MIT License）の人体モデルと歩行モーションを使う。
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'

const HEIGHT = 1.72

export class Human {
  readonly group = new THREE.Group()
  private mixer: THREE.AnimationMixer | null = null
  private walk: THREE.AnimationAction | null = null
  private idle: THREE.AnimationAction | null = null
  private moving = false
  /** 読み込みが終わったら呼ぶ（描き直しのため） */
  onReady: () => void = () => {}

  constructor() {
    this.load().catch((e) => console.warn('人のモデルを読み込めませんでした', e))
  }

  private async load() {
    const loader = new GLTFLoader()
    const [person, walk, idle] = await Promise.all(['person', 'walk', 'idle'].map((n) => loader.loadAsync(`./models/${n}.gltf.json`)))
    const model = person.scene
    model.traverse((o) => {
      const m = o as THREE.SkinnedMesh
      if (!m.isMesh) return
      m.castShadow = true
      m.frustumCulled = false // 骨で動くので、元の形の範囲で消されないようにする
      const src = m.material as THREE.MeshStandardMaterial
      m.material = new THREE.MeshLambertMaterial({ map: src.map, alphaTest: src.alphaTest, side: src.side })
    })
    // 身長を合わせ、足を地面に置く
    model.updateMatrixWorld(true)
    const box = new THREE.Box3().setFromObject(model)
    const holder = new THREE.Group()
    holder.add(model)
    holder.scale.setScalar(HEIGHT / (box.max.y - box.min.y))
    model.position.y = -box.min.y
    // モデルは +Z を向いている。このアプリでは進む向きを -Z にしている
    holder.rotation.y = Math.PI
    this.group.add(holder)
    this.mixer = new THREE.AnimationMixer(model)
    // その場で歩くモーション。骨の位置は腰の上下の動きだけ残す
    const clean = (clip: THREE.AnimationClip) => {
      clip.tracks = clip.tracks.filter((t) => !/Footsteps/.test(t.name) && !(t.name.endsWith('.position') && !/Pelvis/.test(t.name)) && !t.name.endsWith('.scale'))
      return clip
    }
    this.walk = this.mixer.clipAction(clean(walk.animations[0]))
    this.idle = this.mixer.clipAction(clean(idle.animations[0]))
    this.idle.play()
    this.walk.play()
    this.walk.setEffectiveWeight(0)
    this.onReady()
  }

  /** dt 秒ぶん動かす。pace は歩調の倍率 */
  update(dt: number, moving: boolean, pace = 1) {
    if (!this.mixer || !this.walk || !this.idle) return
    if (moving !== this.moving) {
      this.moving = moving
      const [a, b] = moving ? [this.walk, this.idle] : [this.idle, this.walk]
      a.enabled = true
      a.setEffectiveWeight(1)
      a.crossFadeFrom(b, 0.3, false)
    }
    this.walk.timeScale = pace
    this.mixer.update(dt)
  }
}
