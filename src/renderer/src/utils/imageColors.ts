// 提取图片主色与中性色的工具函数（纯前端实现）
import { hexToRgb, hexToRgba, mixHexColor, rgbToHex } from './color'

/**
 * 图片颜色调色板接口
 * @property main - 主色（高饱和度）
 * @property secondary - 次主色
 * @property third - 第三色
 * @property neutral - 中性色（灰度/低饱和）
 * @property neutralVariant - 中性色变体（亮/暗）
 */
export interface ImageColorPalette {
  main: string
  secondary: string
  third: string
  neutral: string
  neutralVariant: string
}

/**
 * 提取颜色选项接口
 * @property isLightMode - 是否为浅色模式，浅色模式下会自动调整颜色以保证可读性
 * @property brightnessThreshold - 亮度阈值，默认 0.6，超过此值的颜色会被压暗
 * @property saturationBoost - 饱和度提升系数，默认 1.3，用于提升低饱和度颜色
 * @property darkenFactor - 压暗系数，默认 0.75，用于降低过亮颜色的亮度
 * @property minSaturation - 最小饱和度阈值，默认 0.3，低于此值会提升饱和度
 */
export interface ExtractColorOptions {
  isLightMode?: boolean
  brightnessThreshold?: number
  saturationBoost?: number
  darkenFactor?: number
  minSaturation?: number
}

interface BucketStat {
  rSum: number
  gSum: number
  bSum: number
  count: number
}

interface BucketColor {
  r: number
  g: number
  b: number
  count: number
  saturation: number
  lightness: number
}

const MAX_SAMPLE_SIZE = 96 // 降采样边长，控制计算量
const COLOR_QUANT_SHIFT = 3 // 每通道量化位移（8->5bit）

/**
 * 按最长边把图片尺寸钳制到 MAX_SAMPLE_SIZE（等比）。
 * 所有取色/取文字色的路径都必须经过它：直接用原图尺寸建 canvas + getImageData
 * 会在 1000×1000 封面上产生数 MB 的 ImageData 与同尺寸画布后备存储。
 */
function clampSampleSize(
  naturalWidth: number,
  naturalHeight: number
): { width: number; height: number } {
  if (!naturalWidth || !naturalHeight) return { width: 1, height: 1 }
  if (Math.max(naturalWidth, naturalHeight) <= MAX_SAMPLE_SIZE) {
    return { width: naturalWidth, height: naturalHeight }
  }
  if (naturalWidth >= naturalHeight) {
    return {
      width: MAX_SAMPLE_SIZE,
      height: Math.max(1, Math.round((naturalHeight / naturalWidth) * MAX_SAMPLE_SIZE))
    }
  }
  return {
    width: Math.max(1, Math.round((naturalWidth / naturalHeight) * MAX_SAMPLE_SIZE)),
    height: MAX_SAMPLE_SIZE
  }
}

/**
 * 将 RGB 转为 HSL（0-1）
 * @param r - 红色通道值（0-255）
 * @param g - 绿色通道值（0-255）
 * @param b - 蓝色通道值（0-255）
 * @returns 返回包含 h（色相）、s（饱和度）、l（亮度）的对象
 */
export const rgbToHsl = (r: number, g: number, b: number) => {
  r /= 255
  g /= 255
  b /= 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  let s = 0
  let h = 0

  if (max !== min) {
    const d = max - min
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0)
        break
      case g:
        h = (b - r) / d + 2
        break
      case b:
        h = (r - g) / d + 4
        break
    }
    h /= 6
  }

  return { h, s, l }
}

/**
 * 将 HSL 转为 RGB
 * @param h - 色相（0-1）
 * @param s - 饱和度（0-1）
 * @param l - 亮度（0-1）
 * @returns 返回包含 r、g、b 的对象（0-255）
 */
export const hslToRgb = (h: number, s: number, l: number) => {
  let r: number, g: number, b: number

  if (s === 0) {
    r = g = b = l
  } else {
    const hue2rgb = (p: number, q: number, t: number) => {
      if (t < 0) t += 1
      if (t > 1) t -= 1
      if (t < 1 / 6) return p + (q - p) * 6 * t
      if (t < 1 / 2) return q
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
      return p
    }

    const q = l < 0.5 ? l * (1 + s) : l + s - l * s
    const p = 2 * l - q
    r = hue2rgb(p, q, h + 1 / 3)
    g = hue2rgb(p, q, h)
    b = hue2rgb(p, q, h - 1 / 3)
  }

  return {
    r: Math.round(r * 255),
    g: Math.round(g * 255),
    b: Math.round(b * 255)
  }
}

// 计算两个颜色的欧氏距离（RGB 空间）
const colorDistance = (a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }) => {
  const dr = a.r - b.r
  const dg = a.g - b.g
  const db = a.b - b.b
  return Math.sqrt(dr * dr + dg * dg + db * db)
}

/**
 * 在浅色模式下调整颜色，通过压暗和增加饱和度来保证可读性
 * @param hexColor - 原始 hex 颜色字符串
 * @param options - 调整选项
 * @returns 返回调整后的 hex 颜色字符串
 */
export const adjustColorForLightMode = (
  hexColor: string,
  options?: ExtractColorOptions
): string => {
  const {
    brightnessThreshold = 0.5,
    saturationBoost = 1.5,
    darkenFactor = 0.6,
    minSaturation = 0.35
  } = options || {}

  const rgb = hexToRgb(hexColor)
  if (!rgb) return hexColor

  // 转换为 HSL
  const hsl = rgbToHsl(rgb.r, rgb.g, rgb.b)

  // 如果亮度超过阈值，按比例压暗
  if (hsl.l > brightnessThreshold) {
    const excessBrightness = hsl.l - brightnessThreshold
    const darkenAmount = excessBrightness * (1 - darkenFactor)
    hsl.l = Math.max(0.15, hsl.l - darkenAmount)
  }

  // 如果饱和度低于阈值，提升饱和度
  if (hsl.s < minSaturation) {
    hsl.s = Math.min(1, hsl.s * saturationBoost)
  }

  // 转换回 RGB
  const newRgb = hslToRgb(hsl.h, hsl.s, hsl.l)

  return rgbToHex(newRgb.r, newRgb.g, newRgb.b)
}

// 从 ImageData 中量化颜色并统计直方图
const buildColorBuckets = (imageData: ImageData, sampleStep = 2): BucketColor[] => {
  const { width, height, data } = imageData
  const buckets = new Map<number, BucketStat>()

  for (let y = 0; y < height; y += sampleStep) {
    for (let x = 0; x < width; x += sampleStep) {
      const idx = (y * width + x) * 4
      const r = data[idx]
      const g = data[idx + 1]
      const b = data[idx + 2]
      const a = data[idx + 3]

      // 忽略完全透明像素
      if (a < 32) continue

      const rQ = r >> COLOR_QUANT_SHIFT
      const gQ = g >> COLOR_QUANT_SHIFT
      const bQ = b >> COLOR_QUANT_SHIFT
      const key = (rQ << 10) | (gQ << 5) | bQ

      let stat = buckets.get(key)
      if (!stat) {
        stat = { rSum: 0, gSum: 0, bSum: 0, count: 0 }
        buckets.set(key, stat)
      }
      stat.rSum += r
      stat.gSum += g
      stat.bSum += b
      stat.count++
    }
  }

  const result: BucketColor[] = []
  for (const stat of buckets.values()) {
    const r = stat.rSum / stat.count
    const g = stat.gSum / stat.count
    const b = stat.bSum / stat.count
    const { s, l } = rgbToHsl(r, g, b)
    result.push({
      r,
      g,
      b,
      count: stat.count,
      saturation: s,
      lightness: l
    })
  }

  return result
}

// 按重要性排序颜色（先按出现次数，再按中等亮度优先）
const sortByDominance = (colors: BucketColor[]) => {
  return [...colors].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    const center = 0.5
    const aDist = Math.abs(a.lightness - center)
    const bDist = Math.abs(b.lightness - center)
    return aDist - bDist
  })
}

// 从排序后的颜色列表中选取若干互相差异较大的颜色
const pickDistinctColors = (colors: BucketColor[], maxCount: number, minDistance = 40): BucketColor[] => {
  const picked: BucketColor[] = []
  for (const c of colors) {
    if (!picked.length) {
      picked.push(c)
      if (picked.length >= maxCount) break
      continue
    }
    const tooClose = picked.some((p) => colorDistance(p, c) < minDistance)
    if (!tooClose) {
      picked.push(c)
      if (picked.length >= maxCount) break
    }
  }
  return picked
}

// 根据中性色生成一个亮度略有差异的变体
const deriveNeutralVariant = (neutral: BucketColor | null): string => {
  if (!neutral) return '#808080'
  let factor = neutral.lightness > 0.5 ? 0.75 : 1.25
  factor = Math.max(0.2, Math.min(1.8, factor))
  const r = Math.max(0, Math.min(255, neutral.r * factor))
  const g = Math.max(0, Math.min(255, neutral.g * factor))
  const b = Math.max(0, Math.min(255, neutral.b * factor))
  return rgbToHex(r, g, b)
}

// 将任意图片源加载为 HTMLImageElement（带跨域处理）
export const loadImageSafe = (src: string): Promise<HTMLImageElement> => {
  return new Promise((resolve, reject) => {
    const img = new Image()
    // 优先尝试 anonymous 模式，兼容支持 CORS 的图片源
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => {
      // 第一次失败后尝试移除 crossOrigin 再试一次（某些本地/文件协议场景）
      const img2 = new Image()
      img2.onload = () => resolve(img2)
      img2.onerror = (e) => reject(e)
      img2.src = src
    }
    img.src = src
  })
}

// 将远程图片拉取为 dataURL，尽量绕过 canvas 跨域污染问题
export const fetchImageAsDataURL = async (src: string): Promise<string> => {
  const resp = await fetch(src, { mode: 'cors' })
  if (!resp.ok) {
    throw new Error(`fetch image failed: ${resp.status}`)
  }
  const blob = await resp.blob()
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result as string
      reader.abort()
      resolve(result)
    }
    reader.onerror = (e) => reject(e)
    reader.readAsDataURL(blob)
  })
}

export interface AdaptiveTextColorOptions {
  /** 采样区域，使用相对坐标（0-1），默认全图 */
  region?: { x: number; y: number; w: number; h: number }
  /** 亮度阈值（0-1），默认 0.5，低于阈值返回白色，否则返回黑色 */
  threshold?: number
}

/**
 * `getAdaptiveTextColor` 的有界缓存：播放页/歌词区/歌单头部会反复对同一张封面求文字色，
 * 每次都新建 canvas + getImageData 属于纯浪费。仅缓存字符串 URL（元素身份不稳定）。
 */
const textColorCache = new Map<string, 'black' | 'white'>()
const TEXT_COLOR_CACHE_MAX = 32

/**
 * 计算图片指定区域的平均亮度，返回推荐的前景色
 * @param src - 图片源，可以是 URL 字符串或 HTMLImageElement
 * @param options - 自适应文字颜色选项
 * @returns 返回 'black' 或 'white'
 */
export const getAdaptiveTextColor = async (
  src: string | HTMLImageElement,
  options?: AdaptiveTextColorOptions
): Promise<'black' | 'white'> => {
  const threshold = options?.threshold ?? 0.5
  const region = options?.region ?? { x: 0, y: 0, w: 1, h: 1 }

  const cacheKey =
    typeof src === 'string'
      ? `${src}|${region.x},${region.y},${region.w},${region.h}|${threshold}`
      : null
  if (cacheKey) {
    const hit = textColorCache.get(cacheKey)
    if (hit) {
      // 命中时刷新为最近使用，维持 LRU 顺序
      textColorCache.delete(cacheKey)
      textColorCache.set(cacheKey, hit)
      return hit
    }
  }
  const remember = (value: 'black' | 'white'): 'black' | 'white' => {
    if (!cacheKey) return value
    textColorCache.delete(cacheKey)
    textColorCache.set(cacheKey, value)
    while (textColorCache.size > TEXT_COLOR_CACHE_MAX) {
      const oldest = textColorCache.keys().next().value
      if (oldest === undefined) break
      textColorCache.delete(oldest)
    }
    return value
  }

  let img: HTMLImageElement
  if (typeof src === 'string') {
    img = await loadImageSafe(src)
  } else {
    img = src
  }

  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('canvas 2d context not available')
  }

  const naturalWidth = img.naturalWidth || img.width
  const naturalHeight = img.naturalHeight || img.height
  if (!naturalWidth || !naturalHeight) {
    throw new Error('image has no valid size')
  }

  // 降采样到 MAX_SAMPLE_SIZE，避免大封面（如 1000×1000）整图 getImageData 产生数 MB 的瞬时 ImageData
  const targetWidth = Math.min(naturalWidth, MAX_SAMPLE_SIZE)
  const targetHeight = Math.max(1, Math.round((naturalHeight / naturalWidth) * targetWidth))

  canvas.width = targetWidth
  canvas.height = targetHeight
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight)

  let imageData: ImageData
  try {
    imageData = ctx.getImageData(0, 0, targetWidth, targetHeight)
  } catch (e) {
    if (typeof src === 'string') {
      const dataUrl = await fetchImageAsDataURL(src)
      const img2 = await loadImageSafe(dataUrl)
      const nw = img2.naturalWidth || img2.width
      const nh = img2.naturalHeight || img2.height
      const tw = Math.min(nw, MAX_SAMPLE_SIZE)
      const th = Math.max(1, Math.round((nh / nw) * tw))
      canvas.width = tw
      canvas.height = th
      ctx.clearRect(0, 0, tw, th)
      ctx.drawImage(img2, 0, 0, tw, th)
      try {
        imageData = ctx.getImageData(0, 0, tw, th)
      } catch (e2) {
        throw new Error('failed to read image data (maybe strict CORS), consider using a proxy')
      }
    } else {
      throw new Error('failed to read image data from canvas')
    }
  }

  const { width, height, data } = imageData
  const x0 = Math.max(0, Math.floor(width * region.x))
  const y0 = Math.max(0, Math.floor(height * region.y))
  const x1 = Math.min(width, Math.floor(width * (region.x + region.w)))
  const y1 = Math.min(height, Math.floor(height * (region.y + region.h)))

  let totalLuminance = 0
  let count = 0

  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const idx = (y * width + x) * 4
      const r = data[idx]
      const g = data[idx + 1]
      const b = data[idx + 2]
      const a = data[idx + 3]
      if (a < 32) continue
      const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
      totalLuminance += luminance
      count++
    }
  }

  if (count === 0) return remember('white')
  const avgLuminance = totalLuminance / count
  return remember(avgLuminance < threshold ? 'white' : 'black')
}

/**
 * 从图片中提取主色、中性色等调色板信息
 * @param src - 图片源，可以是 URL 字符串或 HTMLImageElement
 * @param options - 提取选项，包含浅色模式调整参数
 * @returns 返回包含主色、次主色、第三色、中性色等的调色板对象
 */
export const extractImageColors = async (
  src: string | HTMLImageElement,
  options?: ExtractColorOptions
): Promise<ImageColorPalette> => {
  let img: HTMLImageElement

  if (typeof src === 'string') {
    img = await loadImageSafe(src)
  } else {
    img = src
  }

  // 创建画布并降采样绘制图片
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('canvas 2d context not available')
  }

  const naturalWidth = img.naturalWidth || img.width
  const naturalHeight = img.naturalHeight || img.height
  if (!naturalWidth || !naturalHeight) {
    throw new Error('image has no valid size')
  }

  let targetWidth = naturalWidth
  let targetHeight = naturalHeight
  if (Math.max(naturalWidth, naturalHeight) > MAX_SAMPLE_SIZE) {
    if (naturalWidth >= naturalHeight) {
      targetWidth = MAX_SAMPLE_SIZE
      targetHeight = Math.round((naturalHeight / naturalWidth) * MAX_SAMPLE_SIZE)
    } else {
      targetHeight = MAX_SAMPLE_SIZE
      targetWidth = Math.round((naturalWidth / naturalHeight) * MAX_SAMPLE_SIZE)
    }
  }

  canvas.width = targetWidth
  canvas.height = targetHeight
  ctx.clearRect(0, 0, targetWidth, targetHeight)
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight)

  let imageData: ImageData
  try {
    imageData = ctx.getImageData(0, 0, targetWidth, targetHeight)
  } catch (e) {
    // 如果因为跨域导致 canvas 被污染，尝试通过 fetch -> dataURL 的方式重试
    if (typeof src === 'string') {
      const dataUrl = await fetchImageAsDataURL(src)
      const img2 = await loadImageSafe(dataUrl)
      const nw = img2.naturalWidth || img2.width
      const nh = img2.naturalHeight || img2.height
      // 重试分支同样降采样：用原图尺寸 getImageData 会在 1000×1000 封面上
      // 产生 ~4MB ImageData + 同尺寸 canvas 后备存储
      const { width: tw, height: th } = clampSampleSize(nw, nh)
      canvas.width = tw
      canvas.height = th
      ctx.clearRect(0, 0, tw, th)
      ctx.drawImage(img2, 0, 0, tw, th)
      try {
        imageData = ctx.getImageData(0, 0, tw, th)
      } catch (e2) {
        throw new Error('failed to read image data (maybe strict CORS), consider using a proxy')
      }
    } else {
      throw new Error('failed to read image data from canvas')
    }
  }

  const buckets = buildColorBuckets(imageData, 2)
  if (!buckets.length) {
    // 兜底返回一组默认颜色，避免调用方崩溃
    return {
      main: '#808080',
      secondary: '#606060',
      third: '#a0a0a0',
      neutral: '#808080',
      neutralVariant: '#a0a0a0'
    }
  }

  // 按饱和度和亮度区分彩色与中性色
  const chromatic: BucketColor[] = []
  const neutralList: BucketColor[] = []

  for (const c of buckets) {
    // 过滤极端亮/暗像素，避免全黑/全白干扰主色
    if (c.lightness < 0.05 || c.lightness > 0.95) continue
    if (c.saturation < 0.2) {
      neutralList.push(c)
    } else {
      chromatic.push(c)
    }
  }

  const chromaticSorted = sortByDominance(chromatic)
  const neutralSorted = sortByDominance(neutralList)

  const pickedChromatic = pickDistinctColors(chromaticSorted, 3, 45)
  const mainColor = pickedChromatic[0] ?? chromaticSorted[0] ?? buckets[0]
  const secondaryColor = pickedChromatic[1] ?? pickedChromatic[0] ?? mainColor
  const thirdColor = pickedChromatic[2] ?? pickedChromatic[1] ?? secondaryColor

  const neutralColor = neutralSorted[0] ?? mainColor
  const neutralVariantHex = deriveNeutralVariant(neutralSorted[1] ?? neutralColor)

  // 提取原始颜色
  let mainHex = rgbToHex(mainColor.r, mainColor.g, mainColor.b)
  let secondaryHex = rgbToHex(secondaryColor.r, secondaryColor.g, secondaryColor.b)
  let thirdHex = rgbToHex(thirdColor.r, thirdColor.g, thirdColor.b)

  // 如果是浅色模式，对主色、次主色、第三色应用颜色调整
  if (options?.isLightMode) {
    mainHex = adjustColorForLightMode(mainHex, options)
    secondaryHex = adjustColorForLightMode(secondaryHex, options)
    thirdHex = adjustColorForLightMode(thirdHex, options)
  }

  return {
    main: mainHex,
    secondary: secondaryHex,
    third: thirdHex,
    neutral: rgbToHex(neutralColor.r, neutralColor.g, neutralColor.b),
    neutralVariant: neutralVariantHex
  }
}

/**
 * `extractImageColors` 的有界 LRU 缓存包装。
 * 同一封面（尤其是播放页、歌单页、设置页同时订阅同一封面时）会被反复提取，
 * 缓存可避免重复建 canvas / getImageData。键包含明暗模式（调色板随模式不同）。
 */
const paletteCache = new Map<string, ImageColorPalette>()
const PALETTE_CACHE_MAX = 20

/**
 * 带缓存的封面调色板提取
 * @param src - 图片 URL（仅对字符串 URL 缓存；HTMLImageElement 直接透传）
 * @param options - 提取选项
 * @returns 调色板
 */
export const extractImageColorsCached = async (
  src: string,
  options?: ExtractColorOptions
): Promise<ImageColorPalette> => {
  const key = `${options?.isLightMode ? 'L' : 'D'}|${src}`
  const cached = paletteCache.get(key)
  if (cached) {
    // 命中时刷新为最近使用，维持 LRU 顺序
    paletteCache.delete(key)
    paletteCache.set(key, cached)
    return cached
  }
  const palette = await extractImageColors(src, options)
  if (paletteCache.size >= PALETTE_CACHE_MAX) {
    const oldest = paletteCache.keys().next().value
    if (oldest !== undefined) paletteCache.delete(oldest)
  }
  paletteCache.set(key, palette)
  return palette
}


// ====== 按钮前景/背景色（WCAG 对比度） ======

/** 按钮配色（由封面主色派生，保证文字可读） */
export interface AccentButtonPalette {
  /** 实心背景色 */
  bg: string
  /** hover 背景色 */
  hover: string
  /** pressed 背景色 */
  pressed: string
  /** 前景文字色（白 / 近黑，取对比度高者） */
  text: string
  /** 描边色（同色相，低透明度） */
  border: string
  /** 投影色（同色相，低透明度） */
  shadow: string
  /** bg 与 text 的实际对比度（>= 4.5 视为可读） */
  contrastRatio: number
  /** 是否对原始色做了修正（近灰 / 过亮过暗封面） */
  adjusted: boolean
}

/** 默认主色：取色失败 / 封面为默认图时的兜底 */
const FALLBACK_ACCENT = '#2080f0'
/** WCAG AA 正文对比度要求（大号按钮文字按 AA 大文本可放宽到 3，这里统一按 4.5 更稳） */
const DEFAULT_TARGET_CONTRAST = 4.5

/** 单通道 sRGB → 线性光 */
const toLinear = (channel: number): number => {
  const v = channel / 255
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
}

/**
 * 相对亮度（WCAG 2.x 定义，0=纯黑 1=纯白）
 * @param hex - hex 颜色
 */
export const getRelativeLuminance = (hex: string): number => {
  const rgb = hexToRgb(hex)
  if (!rgb) return 0
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b)
}

/**
 * 两色对比度（1~21）
 * @param a - hex 颜色 A
 * @param b - hex 颜色 B
 */
export const getContrastRatio = (a: string, b: string): number => {
  const la = getRelativeLuminance(a)
  const lb = getRelativeLuminance(b)
  const lighter = Math.max(la, lb)
  const darker = Math.min(la, lb)
  return (lighter + 0.05) / (darker + 0.05)
}

/** 与白/近黑中对比度更高的那个文字色 */
const pickTextColor = (bg: string): { text: string; ratio: number } => {
  const white = getContrastRatio(bg, '#ffffff')
  const black = getContrastRatio(bg, '#111111')
  return white >= black ? { text: '#ffffff', ratio: white } : { text: '#111111', ratio: black }
}

/** 以固定色相在亮度轴上二分，找到恰好满足对比度的亮度 */
const solveLightness = (
  h: number,
  s: number,
  from: number,
  to: number,
  text: string,
  target: number
): number | null => {
  const low = Math.min(from, to)
  const high = Math.max(from, to)
  const hexAt = (light: number): string => {
    const c = hslToRgb(h, s, light)
    return rgbToHex(c.r, c.g, c.b)
  }
  const okLo = getContrastRatio(hexAt(low), text) >= target
  const okHi = getContrastRatio(hexAt(high), text) >= target
  // 两端都不满足：该方向上无解
  if (!okLo && !okHi) return null

  let lo = low
  let hi = high
  // 二分逼近「刚好满足」的边界，保留满足侧的端点
  for (let i = 0; i < 18; i++) {
    const mid = (lo + hi) / 2
    const rgb = hslToRgb(h, s, mid)
    const ratio = getContrastRatio(rgbToHex(rgb.r, rgb.g, rgb.b), text)
    const midOk = ratio >= target
    if (midOk === okLo) lo = mid
    else hi = mid
  }
  // 返回满足侧：okLo 时 lo 侧满足，反之 hi 侧满足
  return okLo ? lo : hi
}

/**
 * 由封面主色派生按钮配色：保持色相，只沿亮度轴修正到「文字可读」。
 *
 * 规则：
 * 1. 近灰主色（s < 0.18）先与兜底蓝混合并提饱和度，否则按钮会像脏灰色块；
 * 2. 同时求解「压暗配白字」与「提亮配黑字」两个方向，取改动最小的那个（保住封面主色的观感）；
 * 3. hover / pressed 在 bg 上做 ±5% 亮度微调并二次校验，破坏对比度时退回 bg。
 *
 * @param baseHex - 封面主色（hex）
 * @param options.targetContrast - 目标对比度，默认 4.5
 * @param options.fallbackColor - 兜底主色
 */
export const ensureReadableAccent = (
  baseHex: string,
  options?: { targetContrast?: number; fallbackColor?: string }
): AccentButtonPalette => {
  const target = options?.targetContrast ?? DEFAULT_TARGET_CONTRAST
  const fallback = options?.fallbackColor ?? FALLBACK_ACCENT
  const rgb = hexToRgb(baseHex) || hexToRgb(fallback) || { r: 32, g: 128, b: 240 }

  let { h, s, l } = rgbToHsl(rgb.r, rgb.g, rgb.b)
  let adjusted = false

  // 1. 近灰 → 借兜底色补上色相辨识度
  if (s < 0.18) {
    const fb = hexToRgb(fallback) || { r: 32, g: 128, b: 240 }
    const mixed = hexToRgb(mixHexColor(rgbToHex(rgb.r, rgb.g, rgb.b), fallback, 0.65))
    const base = mixed || fb
    const hsl = rgbToHsl(base.r, base.g, base.b)
    h = hsl.h
    s = Math.max(0.35, hsl.s)
    l = hsl.l
    adjusted = true
  }

  const toHex = (hue: number, sat: number, light: number): string => {
    const c = hslToRgb(hue, Math.min(1, Math.max(0, sat)), Math.min(1, Math.max(0, light)))
    return rgbToHex(c.r, c.g, c.b)
  }

  // 2. 两个方向各自求解，取改动最小者
  const darkenL = solveLightness(h, s, l, Math.max(0, l - 0.55), '#ffffff', target)
  const lightenL = solveLightness(h, s, l, Math.min(1, l + 0.55), '#111111', target)

  let bg = toHex(h, s, l)
  if (darkenL !== null || lightenL !== null) {
    const costDark = darkenL !== null ? Math.abs(darkenL - l) : Infinity
    const costLight = lightenL !== null ? Math.abs(lightenL - l) : Infinity
    const chosenL = costDark <= costLight ? darkenL! : lightenL!
    if (Math.abs(chosenL - l) > 0.01) adjusted = true
    // 提亮到很浅时，适当补饱和度，避免变成灰粉
    const finalS = chosenL > 0.62 ? Math.min(1, Math.max(s, 0.45)) : s
    bg = toHex(h, finalS, chosenL)
  }

  const { text, ratio } = pickTextColor(bg)

  // 3. hover / pressed：亮度微调后二次校验
  const bgLightness = rgbToHsl(
    (hexToRgb(bg) as { r: number; g: number; b: number }).r,
    (hexToRgb(bg) as { r: number; g: number; b: number }).g,
    (hexToRgb(bg) as { r: number; g: number; b: number }).b
  ).l
  const hoverCandidate = toHex(h, s, Math.min(1, bgLightness + (text === '#ffffff' ? 0.06 : -0.06)))
  const pressedCandidate = toHex(h, s, Math.min(1, bgLightness + (text === '#ffffff' ? -0.05 : 0.05)))
  const hover = getContrastRatio(hoverCandidate, text) >= target - 0.2 ? hoverCandidate : bg
  const pressed = getContrastRatio(pressedCandidate, text) >= target - 0.2 ? pressedCandidate : bg

  return {
    bg,
    hover,
    pressed,
    text,
    border: hexToRgba(bg, 0.55),
    shadow: hexToRgba(bg, 0.38),
    contrastRatio: Math.round(ratio * 100) / 100,
    adjusted
  }
}
