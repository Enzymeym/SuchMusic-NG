import { describe, expect, it } from 'vitest'
import {
  ensureReadableAccent,
  getContrastRatio,
  getRelativeLuminance
} from '../imageColors'

/** 极简 HSL 色相（仅用于断言"色相没跑偏"） */
function hueOf(hex: string): number {
  const s = hex.replace('#', '')
  const r = parseInt(s.slice(0, 2), 16) / 255
  const g = parseInt(s.slice(2, 4), 16) / 255
  const b = parseInt(s.slice(4, 6), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  if (d === 0) return 0
  let h = 0
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6
  else if (max === g) h = ((b - r) / d + 2) / 6
  else h = ((r - g) / d + 4) / 6
  return h * 360
}

/** 两个色相的环形差值（度） */
function hueDelta(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360
  return diff > 180 ? 360 - diff : diff
}

describe('对比度基础函数', () => {
  it('黑白对比度为 21:1', () => {
    expect(getContrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 1)
  })

  it('同色对比度为 1:1', () => {
    expect(getContrastRatio('#3366cc', '#3366cc')).toBeCloseTo(1, 5)
  })

  it('相对亮度单调：白 > 中灰 > 黑', () => {
    expect(getRelativeLuminance('#ffffff')).toBeCloseTo(1, 3)
    expect(getRelativeLuminance('#000000')).toBeCloseTo(0, 5)
    expect(getRelativeLuminance('#808080')).toBeGreaterThan(0.15)
    expect(getRelativeLuminance('#808080')).toBeLessThan(0.3)
  })

  it('参数顺序无关', () => {
    expect(getContrastRatio('#123456', '#fedcba')).toBeCloseTo(
      getContrastRatio('#fedcba', '#123456'),
      6
    )
  })
})

describe('ensureReadableAccent', () => {
  const cases: Array<{ name: string; hex: string }> = [
    { name: '深紫', hex: '#7b3fa0' },
    { name: '中蓝', hex: '#3a7bd5' },
    { name: '纯红', hex: '#ff0000' },
    { name: '浅黄（需要配深字）', hex: '#f5e6a8' },
    { name: '近灰（需要补辨识度）', hex: '#8a8a8a' },
    { name: '极暗', hex: '#141414' },
    { name: '亮青', hex: '#5ef2e0' }
  ]

  for (const c of cases) {
    it(`${c.name} 的按钮文字对比度 ≥ 4.5`, () => {
      const palette = ensureReadableAccent(c.hex)
      expect(palette.contrastRatio).toBeGreaterThanOrEqual(4.5)
      expect(getContrastRatio(palette.bg, palette.text)).toBeCloseTo(palette.contrastRatio, 1)
    })
  }

  it('保持封面主色的色相（偏移 < 25°）', () => {
    for (const hex of ['#7b3fa0', '#3a7bd5', '#ff0000', '#1f7a4d']) {
      const palette = ensureReadableAccent(hex)
      expect(hueDelta(hueOf(palette.bg), hueOf(hex))).toBeLessThan(25)
    }
  })

  it('近灰主色会被修正并标记 adjusted', () => {
    const palette = ensureReadableAccent('#8a8a8a')
    expect(palette.adjusted).toBe(true)
  })

  it('hover / pressed 不破坏可读性', () => {
    const palette = ensureReadableAccent('#3a7bd5')
    expect(getContrastRatio(palette.hover, palette.text)).toBeGreaterThanOrEqual(4.3)
    expect(getContrastRatio(palette.pressed, palette.text)).toBeGreaterThanOrEqual(4.3)
  })

  it('非法色值退回兜底色而非抛错', () => {
    const palette = ensureReadableAccent('not-a-color')
    expect(palette.bg).toMatch(/^#[0-9a-f]{6}$/i)
    expect(palette.contrastRatio).toBeGreaterThanOrEqual(4.5)
  })
})
