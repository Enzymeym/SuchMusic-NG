import { describe, expect, it } from 'vitest'
import { buildGlobalTintScheme } from '../globalTint'
import { getContrastRatio } from '../../utils/imageColors'
import type { ImageColorPalette } from '../../utils/imageColors'

/** 极简色相（仅用于断言"色相没跑偏"） */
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

function hueDelta(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360
  return diff > 180 ? 360 - diff : diff
}

const palette = (main: string, secondary: string, third: string): ImageColorPalette => ({
  main,
  secondary,
  third,
  neutral: '#808080',
  neutralVariant: '#a0a0a0'
})

/** 覆盖几个有代表性的封面色：高饱和 / 低饱和 / 极亮 / 极暗 */
const CASES: ImageColorPalette[] = [
  palette('#e23b3b', '#f2a13b', '#7b1f1f'),
  palette('#2e7ef7', '#63c7d8', '#132f5c'),
  palette('#f5d90a', '#f7f0b0', '#6b5c00'),
  palette('#7f7f7f', '#9a9a9a', '#5c5c5c'),
  palette('#0a0a0a', '#1c1c1c', '#2a2a2a')
]

describe('全局着色方案', () => {
  it.each(CASES.map((c) => [c.main, c] as const))(
    '%s：深浅两种模式的文字对比度都达标',
    (_main, p) => {
      for (const isDark of [true, false]) {
        const scheme = buildGlobalTintScheme(p, { isDark, strength: 0.65 })
        expect(getContrastRatio(scheme.text1, scheme.surface)).toBeGreaterThanOrEqual(7)
        expect(getContrastRatio(scheme.text2, scheme.surface)).toBeGreaterThanOrEqual(4.5)
        expect(getContrastRatio(scheme.text3, scheme.surface)).toBeGreaterThanOrEqual(4.5)
        // 实心强调色按钮默认白字，必须可读
        expect(getContrastRatio(scheme.accent, '#ffffff')).toBeGreaterThanOrEqual(4.5)
        // 强调文字画在面板上
        expect(getContrastRatio(scheme.accentText, scheme.surface)).toBeGreaterThanOrEqual(4.5)
      }
    }
  )

  it('保持封面主色的色相（不跑偏到别的颜色）', () => {
    const p = palette('#e23b3b', '#f2a13b', '#7b1f1f')
    const scheme = buildGlobalTintScheme(p, { isDark: true, strength: 0.65 })
    expect(hueDelta(hueOf(scheme.bg), hueOf(p.main))).toBeLessThan(18)
    expect(hueDelta(hueOf(scheme.surface), hueOf(p.main))).toBeLessThan(18)
  })

  it('强度越高，背景离中性底越远', () => {
    const p = palette('#2e7ef7', '#63c7d8', '#132f5c')
    const soft = buildGlobalTintScheme(p, { isDark: true, strength: 0 })
    const strong = buildGlobalTintScheme(p, { isDark: true, strength: 1 })
    const chromaOf = (hex: string): number => {
      const s = hex.replace('#', '')
      const r = parseInt(s.slice(0, 2), 16)
      const g = parseInt(s.slice(2, 4), 16)
      const b = parseInt(s.slice(4, 6), 16)
      return Math.max(r, g, b) - Math.min(r, g, b)
    }
    expect(chromaOf(strong.bg)).toBeGreaterThan(chromaOf(soft.bg))
    expect(chromaOf(strong.surface)).toBeGreaterThan(chromaOf(soft.surface))
  })

  it('近灰封面也会补出可辨识的彩度，不会得到一片脏灰', () => {
    const scheme = buildGlobalTintScheme(palette('#7f7f7f', '#9a9a9a', '#5c5c5c'), {
      isDark: false,
      strength: 0.65
    })
    const s = scheme.bg.replace('#', '')
    const r = parseInt(s.slice(0, 2), 16)
    const g = parseInt(s.slice(2, 4), 16)
    const b = parseInt(s.slice(4, 6), 16)
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeGreaterThan(2)
  })

  it('非法强度会被钳制到 0-1，不产生 NaN 颜色', () => {
    for (const strength of [-3, 0, 0.5, 9, Number.NaN]) {
      const scheme = buildGlobalTintScheme(palette('#2e7ef7', '#63c7d8', '#132f5c'), {
        isDark: true,
        strength
      })
      expect(scheme.bg).toMatch(/^#[0-9a-f]{6}$/i)
      expect(scheme.overlay).toMatch(/^rgba\(\d+, \d+, \d+, 0?\.?\d+\)$/)
      expect(scheme.overlay).not.toContain('NaN')
    }
  })
})
