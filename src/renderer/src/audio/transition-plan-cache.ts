/**
 * 过渡计划缓存（离线分析结果 → 实时过渡引擎）
 *
 * 一键分析会为一整张专辑的每一对曲目预计算出 `TransitionPlan`；
 * 播放到这一对时，`transition-controller.prepareNext()` 直接取用，
 * 省掉「BPM / 调性 / 拍网格 / 内容起点」四段实时分析。
 *
 * 键是 `from|to` 的**文件路径**（不是曲目 id）：路径才真正决定音频内容，
 * 跨专辑 / 跨播放列表的同两首歌同样能命中。
 */

import type { TransitionPlan } from '../../../shared/audio/transition-dsp'
import type { AlbumTransitionAnalysis } from '../../../shared/albumTransition/types'

/** 曲线缓存上限：一张 20 首的专辑是 380 对，留出 2~3 张专辑的余量 */
const MAX_ENTRIES = 512

const plans = new Map<string, TransitionPlan>()

const keyOf = (from: string, to: string): string => `${from}\u0000${to}`

/**
 * 把一份专辑分析结果批量注入缓存。
 * @param analysis - 主进程返回的分析结果
 */
export function hydrateFromAnalysis(analysis: AlbumTransitionAnalysis | null | undefined): void {
  if (!analysis || !Array.isArray(analysis.pairs)) return
  for (const pair of analysis.pairs) {
    if (!pair?.from || !pair?.to || !pair.plan) continue
    const key = keyOf(pair.from, pair.to)
    // 重新插入以刷新 LRU 顺序
    plans.delete(key)
    plans.set(key, pair.plan)
  }
  while (plans.size > MAX_ENTRIES) {
    const oldest = plans.keys().next().value
    if (oldest === undefined) break
    plans.delete(oldest)
  }
}

/**
 * 查询预计算的过渡计划
 * @returns 命中返回计划，否则 null（调用方回落实时计算）
 */
export function lookupPlan(
  fromPath: string | null | undefined,
  toPath: string | null | undefined
): TransitionPlan | null {
  if (!fromPath || !toPath) return null
  const key = keyOf(fromPath, toPath)
  const hit = plans.get(key)
  if (!hit) return null
  // 命中即刷新 LRU
  plans.delete(key)
  plans.set(key, hit)
  return hit
}

/** 清空全部缓存（撤销分析时调用） */
export function clearPlans(): void {
  plans.clear()
}

/** 当前缓存条数（调试用） */
export function planCacheSize(): number {
  return plans.size
}
