/**
 * 音质标识归一化与回退
 *
 * 应用内的设置值可能是 128k/192k/320k/flac，而插件声明自己的可用音质列表。
 * 这里把「请求音质」映射到插件实际支持、且不超过请求等级的最高音质。
 */
import { QUALITY_ORDER, type QualityId } from './types'

/** 设为合法 QualityId；未知输入回退 320k */
export function normalizeQuality(input?: string | null): QualityId {
  const v = (input || '').toLowerCase().trim()
  if ((QUALITY_ORDER as string[]).includes(v)) return v as QualityId
  // 应用内的 192k 未纳入插件音质枚举，向上归到 320k
  if (v === '192k') return '320k'
  return '320k'
}

/**
 * 从插件可用音质中选出不超过 requested 的最高项。
 * @param requested 期望音质
 * @param available 插件声明的可用音质
 */
export function pickQuality(requested: QualityId, available?: QualityId[]): QualityId {
  if (!available || available.length === 0) return requested
  const reqIndex = QUALITY_ORDER.indexOf(requested)
  const candidates = available
    .filter((q) => QUALITY_ORDER.includes(q) && QUALITY_ORDER.indexOf(q) <= reqIndex)
    .sort((a, b) => QUALITY_ORDER.indexOf(b) - QUALITY_ORDER.indexOf(a))
  if (candidates.length > 0) return candidates[0]
  // 请求音质低于插件全部可用音质时，退而求其次选最低可用
  const sorted = [...available]
    .filter((q) => QUALITY_ORDER.includes(q))
    .sort((a, b) => QUALITY_ORDER.indexOf(a) - QUALITY_ORDER.indexOf(b))
  return sorted[0] ?? requested
}

/**
 * 澜音 v3 的音质标识是插件自定义字符串（`Provider.qualities` 从低到高排列，无固有等级），
 * 常见写法并不统一（`standard` / `high` / `lossless` / `192k`…）。
 * 这里把它们映射到应用内的音质等级，用于能力展示与音质选择。
 */
const V3_QUALITY_ALIASES: Record<string, QualityId> = {
  low: '128k',
  lq: '128k',
  normal: '128k',
  standard: '128k',
  std: '128k',
  '128k': '128k',
  high: '320k',
  hq: '320k',
  exhigh: '320k',
  better: '320k',
  '192k': '320k',
  '320k': '320k',
  lossless: 'flac',
  sq: 'flac',
  cd: 'flac',
  flac: 'flac',
  hires: 'flac24bit',
  'hi-res': 'flac24bit',
  '24bit': 'flac24bit',
  flac24bit: 'flac24bit',
  atmos: 'atmos',
  atmos_plus: 'atmos_plus',
  master: 'master',
  'master@1': 'master'
}

/** 把插件自报的音质名映射为应用音质等级；未知返回 null */
export function mapDeclaredQuality(name?: string | null): QualityId | null {
  const key = (name ?? '').toLowerCase().trim()
  return key ? (V3_QUALITY_ALIASES[key] ?? null) : null
}

/**
 * 为澜音 v3 的 `tracks.resolve(ref, quality)` 选一个插件认识的音质字符串。
 *
 * 优先级：声明里能按别名精确命中的 → 按应用音质等级在有序声明里取近似的档位。
 * 返回 `undefined` 交给插件默认档位，避免把 `flac` 这种应用内部标识直接丢给插件。
 */
export function requestQualityForV3(requested: QualityId, declared?: string[]): string | undefined {
  const list = (declared ?? []).filter((q): q is string => typeof q === 'string' && q.length > 0)
  if (list.length === 0) return undefined

  // 从高到低找：声明里同时有 `192k` 和 `320k` 时，320k 应命中后者
  const alias = [...list].reverse().find((q) => mapDeclaredQuality(q) === requested)
  if (alias) return alias
  const exact = list.find((q) => q.toLowerCase() === requested.toLowerCase())
  if (exact) return exact

  // 无精确档位：按应用等级做粗略定位（声明顺序从低到高）
  const rank = QUALITY_ORDER.indexOf(requested)
  const last = list.length - 1
  if (rank <= 0) return list[0]
  if (rank === 1) return list[Math.max(0, last - 1)]
  return list[last]
}
