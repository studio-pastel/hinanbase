import { describe, expect, it } from 'vitest'
import { PHASES, stepsFor } from '../src/guide'

describe('地震直後の行動', () => {
  it('住まいに合わない項目は出さない', () => {
    const house = PHASES.flatMap((p) => stepsFor(p, 'house', [])).map((s) => s.text).join('')
    expect(house).not.toContain('エレベーター')
    const high = PHASES.flatMap((p) => stepsFor(p, 'highrise', [])).map((s) => s.text).join('')
    expect(high).toContain('エレベーター')
  })

  it('家族を選ぶと項目が増える', () => {
    const base = PHASES.flatMap((p) => stepsFor(p, 'lowrise', [])).length
    const pet = PHASES.flatMap((p) => stepsFor(p, 'lowrise', ['pet'])).length
    expect(pet).toBeGreaterThan(base)
  })

  it('どの段階にも、条件なしで出る項目がある', () => {
    for (const p of PHASES) expect(stepsFor(p, 'house', []).length).toBeGreaterThan(0)
  })
})
