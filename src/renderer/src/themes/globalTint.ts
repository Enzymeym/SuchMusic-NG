import { ref } from 'vue'
import type { Ref } from 'vue'
import { hexToRgb, hexToRgba, mixHexColor, rgbToHex } from '../utils/color'
import { getContrastRatio, hslToRgb, rgbToHsl, type ImageColorPalette } from '../utils/imageColors'

/**
 * 全局着色方案（由封面取色派生）
 *
 * 与「主题色跟随封面」（只改主色）不同，这里派生的是整套界面配色：
 * 窗口背景、页面底色、面板、抬升面板、描边、三级文字与强调色。
 * 所有颜色都保持封面主色的色相，只调整饱和度与明度，
 * 因此切换歌曲时整块界面会一起变色，而不是只有按钮换色。
 */
export interface GlobalTintScheme {
  isDark: boolean
  /** 窗口最底层背景 */
  bg: string
  /** 页面容器底色（列表页 sticky 头部等） */
  pageBg: string
  /** 面板：侧栏、底栏、卡片 */
  surface: string
  /** 抬升面板：弹窗、浮层、下拉菜单 */
  surfaceElevated: string
  /** 次级填充：输入框、hover 底色 */
  surfaceMuted: string
  /** 下陷面板：弹窗页脚、分段选项卡、缩略图占位 */
  surfaceSunken: string
  /** 低透明度叠层：首页卡片、列表行 hover 等「透明卡片」底色 */
  overlay: string
  /** 叠层 hover 态 */
  overlayHover: string
  /** 弱描边：不抢结构线的细边框 */
  borderSoft: string
  /** 描边 */
  border: string
  /** 分隔线 */
  divider: string
  /** 主文字 */
  text1: string
  /** 次要文字 */
  text2: string
  /** 三级文字 / 占位符 */
  text3: string
  /** 实心按钮底色（已保证白字 ≥ 4.5:1） */
  accent: string
  accentHover: string
  accentPressed: string
  /** 面板上的强调文字 / 图标色（与面板底色 ≥ 4.5:1） */
  accentText: string
  /** 选中态淡底 */
  accentSoft: string
}

/** 当前生效的着色方案，供 NConfigProvider 生成 Naive UI 主题覆盖 */
export const globalTintScheme: Ref<GlobalTintScheme | null> = ref(null)

/** 写入 <html> 的 CSS 变量名，与 styles/global-tint.css 的默认值一一对应 */
const TINT_VAR_NAMES = [
  '--tint-bg',
  '--tint-page-bg',
  '--tint-surface',
  '--tint-surface-elevated',
  '--tint-surface-muted',
  '--tint-surface-sunken',
  '--tint-overlay',
  '--tint-overlay-hover',
  '--tint-border-soft',
  '--tint-border',
  '--tint-divider',
  '--tint-text-1',
  '--tint-text-2',
  '--tint-text-3',
  '--tint-accent',
  '--tint-accent-hover',
  '--tint-accent-pressed',
  '--tint-accent-text',
  '--tint-accent-soft'
] as const

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

/**
 * 把 accent 色按比例混入底色。
 * @param base 底色
 * @param accent 封面主色
 * @param amount accent 占比（0-1）
 */
const blend = (base: string, accent: string, amount: number): string =>
  mixHexColor(base, accent, 1 - clamp(amount, 0, 1))

/** 兜底色相（#2C8EFD）：封面与次色都近乎无彩时才用它，避免整套配色落到"随机红" */
const DEFAULT_HUE = 0.594

/**
 * 近灰主色（封面几乎无彩色）借兜底色补上可辨识的彩度，
 * 否则整套界面会变成「脏灰」而不是「着色」。
 * 色相优先取自身，其次取兜底色，最后落到应用默认蓝，绝不取灰阶的 h=0（那是红色）。
 */
const ensureChroma = (hex: string, fallbackHex: string): string => {
  const rgb = hexToRgb(hex)
  if (!rgb) return hex
  const { h, s, l } = rgbToHsl(rgb.r, rgb.g, rgb.b)
  if (s >= 0.22) return hex

  const fallback = hexToRgb(fallbackHex)
  const fallbackHsl = fallback ? rgbToHsl(fallback.r, fallback.g, fallback.b) : null
  const hue = s >= 0.08 ? h : fallbackHsl && fallbackHsl.s >= 0.08 ? fallbackHsl.h : DEFAULT_HUE

  const next = hslToRgb(hue, 0.45, clamp(l, 0.34, 0.62))
  return rgbToHex(next.r, next.g, next.b)
}

/** 把颜色沿亮度轴推向白/黑，直到与目标底色达到目标对比度 */
const ensureContrast = (
  hex: string,
  bg: string,
  target: number,
  direction: 'light' | 'dark'
): string => {
  const pole = direction === 'light' ? '#ffffff' : '#000000'
  let out = hex
  for (let i = 0; i < 16 && getContrastRatio(out, bg) < target; i++) {
    out = mixHexColor(out, pole, 0.7)
  }
  return out
}

/**
 * 实心强调色：固定色相，饱和度不低于 0.5，明度压到按钮档位，
 * 再逐步压暗直到白色文字达到 4.5:1（Naive 主色按钮默认白字）。
 */
const toSolidAccent = (hex: string, isDark: boolean): string => {
  const rgb = hexToRgb(hex)
  if (!rgb) return hex
  const hsl = rgbToHsl(rgb.r, rgb.g, rgb.b)
  const s = Math.max(hsl.s, 0.5)
  let l = clamp(hsl.l, isDark ? 0.46 : 0.38, isDark ? 0.62 : 0.52)
  const toHex = (light: number): string => {
    const c = hslToRgb(hsl.h, s, light)
    return rgbToHex(c.r, c.g, c.b)
  }
  let out = toHex(l)
  for (let i = 0; i < 20 && getContrastRatio(out, '#ffffff') < 4.5; i++) {
    l = Math.max(0.18, l - 0.03)
    out = toHex(l)
  }
  return out
}

/**
 * 由封面调色板生成整套全局配色。
 *
 * @param palette 封面调色板（extractImageColorsCached 的结果）
 * @param options.isDark 是否深色模式
 * @param options.strength 着色强度 0-1，越大封面主色渗透越明显
 */
export const buildGlobalTintScheme = (
  palette: ImageColorPalette,
  options: { isDark: boolean; strength: number }
): GlobalTintScheme => {
  const isDark = options.isDark
  // 强度可能来自被外部改坏的 localStorage：非有限数一律回落到默认档，避免算出 NaN 颜色
  const rawStrength = Number(options.strength)
  const strength = Number.isFinite(rawStrength) ? clamp(rawStrength, 0, 1) : 0.65

  const accentSeed = ensureChroma(palette.main, palette.secondary || palette.main)

  const accent = toSolidAccent(accentSeed, isDark)

  if (isDark) {
    // 深色模式的层次靠「基底亮度」拉开：底层最暗且吃色最多，面板逐级变亮
    const bg = blend('#04040a', accentSeed, 0.06 + 0.22 * strength)
    const pageBg = blend('#07070d', accentSeed, 0.06 + 0.2 * strength)
    const surface = blend('#121219', accentSeed, 0.06 + 0.16 * strength)
    const surfaceElevated = blend('#181820', accentSeed, 0.05 + 0.15 * strength)
    const surfaceMuted = blend('#1e1e27', accentSeed, 0.05 + 0.14 * strength)
    const surfaceSunken = blend('#252530', accentSeed, 0.04 + 0.12 * strength)

    return {
      isDark: true,
      bg,
      pageBg,
      surface,
      surfaceElevated,
      surfaceMuted,
      surfaceSunken,
      overlay: hexToRgba(accentSeed, 0.09 + 0.07 * strength),
      overlayHover: hexToRgba(accentSeed, 0.14 + 0.1 * strength),
      borderSoft: hexToRgba(accentSeed, 0.14 + 0.1 * strength),
      border: hexToRgba(blend('#ffffff', accentSeed, 0.35), 0.12 + 0.1 * strength),
      divider: hexToRgba(blend('#ffffff', accentSeed, 0.35), 0.06 + 0.06 * strength),
      text1: ensureContrast(blend('#ffffff', accentSeed, 0.04), surface, 12, 'light'),
      text2: ensureContrast(blend('#c8c8d4', accentSeed, 0.12), surface, 7, 'light'),
      text3: ensureContrast(blend('#8c8c9a', accentSeed, 0.16), surface, 4.5, 'light'),
      accent,
      accentHover: mixHexColor(accent, '#ffffff', 0.86),
      accentPressed: mixHexColor(accent, '#000000', 0.86),
      accentText: ensureContrast(blend(accentSeed, '#ffffff', 0.3), surface, 4.5, 'light'),
      accentSoft: hexToRgba(accentSeed, 0.16 + 0.1 * strength)
    }
  }

  const bg = blend('#eef0f4', accentSeed, 0.06 + 0.16 * strength)
  const pageBg = blend('#f2f3f7', accentSeed, 0.05 + 0.15 * strength)
  const surface = blend('#ffffff', accentSeed, 0.02 + 0.08 * strength)
  const surfaceElevated = blend('#ffffff', accentSeed, 0.01 + 0.05 * strength)
  const surfaceMuted = blend('#eceef3', accentSeed, 0.06 + 0.14 * strength)
  const surfaceSunken = blend('#f6f6fa', accentSeed, 0.05 + 0.12 * strength)

  return {
    isDark: false,
    bg,
    pageBg,
    surface,
    surfaceElevated,
    surfaceMuted,
    surfaceSunken,
    overlay: hexToRgba(accentSeed, 0.07 + 0.05 * strength),
    overlayHover: hexToRgba(accentSeed, 0.12 + 0.08 * strength),
    borderSoft: hexToRgba(accentSeed, 0.12 + 0.08 * strength),
    border: hexToRgba(blend('#000000', accentSeed, 0.4), 0.1 + 0.08 * strength),
    divider: hexToRgba(blend('#000000', accentSeed, 0.4), 0.06 + 0.05 * strength),
    text1: ensureContrast(blend('#14141b', accentSeed, 0.1), surface, 12, 'dark'),
    text2: ensureContrast(blend('#4b4b57', accentSeed, 0.14), surface, 7, 'dark'),
    text3: ensureContrast(blend('#787885', accentSeed, 0.16), surface, 4.5, 'dark'),
    accent,
    accentHover: mixHexColor(accent, '#ffffff', 0.86),
    accentPressed: mixHexColor(accent, '#000000', 0.86),
    accentText: ensureContrast(blend(accentSeed, '#000000', 0.32), surface, 4.5, 'dark'),
    accentSoft: hexToRgba(accentSeed, 0.12 + 0.08 * strength)
  }
}

/**
 * 把方案写进 <html> 的 CSS 变量；传 null 表示关闭并还原默认。
 * 走内联变量（而非 CSS 类）是为了让默认值继续由 stylesheet 提供，
 * 关闭功能时不会残留任何着色痕迹。
 */
export const applyGlobalTint = (scheme: GlobalTintScheme | null): void => {
  globalTintScheme.value = scheme
  if (typeof document === 'undefined') return
  const root = document.documentElement

  if (!scheme) {
    root.removeAttribute('data-tint')
    for (const name of TINT_VAR_NAMES) root.style.removeProperty(name)
    return
  }

  const style = root.style
  style.setProperty('--tint-bg', scheme.bg)
  style.setProperty('--tint-page-bg', scheme.pageBg)
  style.setProperty('--tint-surface', scheme.surface)
  style.setProperty('--tint-surface-elevated', scheme.surfaceElevated)
  style.setProperty('--tint-surface-muted', scheme.surfaceMuted)
  style.setProperty('--tint-surface-sunken', scheme.surfaceSunken)
  style.setProperty('--tint-overlay', scheme.overlay)
  style.setProperty('--tint-overlay-hover', scheme.overlayHover)
  style.setProperty('--tint-border-soft', scheme.borderSoft)
  style.setProperty('--tint-border', scheme.border)
  style.setProperty('--tint-divider', scheme.divider)
  style.setProperty('--tint-text-1', scheme.text1)
  style.setProperty('--tint-text-2', scheme.text2)
  style.setProperty('--tint-text-3', scheme.text3)
  style.setProperty('--tint-accent', scheme.accent)
  style.setProperty('--tint-accent-hover', scheme.accentHover)
  style.setProperty('--tint-accent-pressed', scheme.accentPressed)
  style.setProperty('--tint-accent-text', scheme.accentText)
  style.setProperty('--tint-accent-soft', scheme.accentSoft)
  root.setAttribute('data-tint', 'on')
}
