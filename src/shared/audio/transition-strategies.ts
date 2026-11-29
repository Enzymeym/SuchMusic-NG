/**
 * 过渡策略：候选生成 + 加权评分（纯函数，无 DOM / 无解码依赖）
 *
 * 一次离线分析里，同一对曲目（A→B）会生成多种可行的过渡策略，
 * 用统一的决策模型打分，选出最优交给过渡引擎执行。
 *
 * 设计约束：
 * - 只消费「特征值」，不碰 PCM —— 因此同一份逻辑可同时被主进程子进程
 *   离线批量跑、被渲染进程复算验证。
 * - `TransitionPlan` 的语义与实时路径完全一致，选中结果可直接执行。
 */

import {
  BEAT_TRIGGER_MARGIN_MS,
  CONTENT_START_MIN_SEC,
  MAX_TRANSITION_MS,
  MIN_TRANSITION_MS,
  computeTransitionPlan,
  type TransitionPlan,
  type TransitionPlanParams
} from './transition-dsp'
import type { TrackFeatures, TransitionStrategyId } from '../albumTransition/types'

/** 评分权重（和为 1） */
export const STRATEGY_WEIGHTS = {
  quality: 0.35,
  key: 0.2,
  tempo: 0.15,
  grid: 0.15,
  energy: 0.1,
  durationFit: 0.05
} as const

/** 决策入参 */
export interface EvaluatePairOptions {
  /** 用户配置的基准过渡时长（毫秒） */
  userTransitionMs: number
  /** 是否启用节拍对齐 */
  beatAlignEnabled: boolean
}

/** 单个候选策略 */
export interface StrategyCandidate {
  strategy: TransitionStrategyId
  plan: TransitionPlan
  score: number
  factors: Record<string, number>
}

/** 一对曲目的决策结果 */
export interface PairDecision {
  best: StrategyCandidate
  runnerUp: StrategyCandidate | null
  candidates: StrategyCandidate[]
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v))

/** 归一化的节奏匹配度（plan.tempoMatch 未命中时按变速比折算） */
function tempoFactor(plan: TransitionPlan): number {
  if (plan.tempoMatch) return 1
  return clamp01(1 - Math.abs(1 - 1 / plan.stretchRatio) * 4)
}

/**
 * 能量安全度：长过渡同时遇到「A 尾仍很响 + B 头一上来就响」会明显糊在一起。
 * 尾部自然衰减越充分、B 头越安静，可用的重叠时长越长。
 */
function energyFactor(from: TrackFeatures, to: TrackFeatures, plan: TransitionPlan): number {
  const overlapSec = plan.transitionDurationMs / 1000
  const tailLoud = clamp01(from.tail.peakRms / 0.25)
  const decayed = from.tail.decayStartSec >= 0 ? clamp01(from.tail.decayRate * 4) : 0
  // A 尾的"可叠放程度"：衰减越明显越安全
  const tailRoom = clamp01(0.35 + 0.65 * decayed)
  const headLoud = clamp01(to.headPeakRms / 0.25)
  const clash = Math.max(headLoud, 0.15) * tailLoud * (1 - 0.5 * decayed)
  return clamp01(1 - (overlapSec / MAX_TRANSITION_MS) * 1.6 * clash * (1 - 0.3 * tailRoom))
}

/** 拍网格对齐度 */
function gridFactor(plan: TransitionPlan): number {
  if (plan.barAligned) return clamp01(0.6 + 0.4 * plan.gridConfidence)
  return plan.gridConfidence > 0 ? 0.3 : 0.15
}

/** 与用户偏好时长的贴近度 */
function durationFactor(plan: TransitionPlan, userMs: number): number {
  const base = Math.max(1000, userMs)
  return clamp01(1 - Math.abs(plan.transitionDurationMs - base) / base)
}

/** 按决策模型给单个候选打分 */
function scoreCandidate(
  candidate: { strategy: TransitionStrategyId; plan: TransitionPlan },
  from: TrackFeatures,
  to: TrackFeatures,
  opts: EvaluatePairOptions
): StrategyCandidate | null {
  const { plan } = candidate
  if (!Number.isFinite(plan.triggerMs) || plan.triggerMs < 0) return null
  if (plan.transitionDurationMs < MIN_TRANSITION_MS) return null
  // 硬约束：淡化必须在曲目结束前完成
  if (plan.triggerMs + plan.transitionDurationMs > from.durationMs + 50) return null

  const factors = {
    quality: clamp01(plan.quality),
    key: clamp01(1 - plan.keyDistance / 4),
    tempo: tempoFactor(plan),
    grid: gridFactor(plan),
    energy: energyFactor(from, to, plan),
    durationFit: durationFactor(plan, opts.userTransitionMs)
  }
  const score =
    STRATEGY_WEIGHTS.quality * factors.quality +
    STRATEGY_WEIGHTS.key * factors.key +
    STRATEGY_WEIGHTS.tempo * factors.tempo +
    STRATEGY_WEIGHTS.grid * factors.grid +
    STRATEGY_WEIGHTS.energy * factors.energy +
    STRATEGY_WEIGHTS.durationFit * factors.durationFit

  return { strategy: candidate.strategy, plan, score: clamp01(score), factors }
}

/** 基础参数（各策略共用，只改「时长 / 触发点 / 落点」几个自由度） */
function baseParams(
  from: TrackFeatures,
  to: TrackFeatures,
  userTransitionMs: number,
  beatAlignEnabled: boolean
): TransitionPlanParams {
  return {
    durationMs: from.durationMs,
    tail: from.tail,
    currentBpm: from.tailBpm,
    nextBpm: to.headBpm,
    currentKey: from.tailKey,
    nextKey: to.headKey,
    contentStartSec: to.contentStartSec,
    nextDownbeatSec: to.nextDownbeatSec,
    userTransitionMs,
    beatAlignEnabled
  }
}

/** 把计划收窄到给定的时长 / 触发点，并保证不越过曲目结尾 */
function retime(plan: TransitionPlan, from: TrackFeatures, durationMs: number): TransitionPlan {
  const dur = Math.max(MIN_TRANSITION_MS, Math.min(MAX_TRANSITION_MS, Math.round(durationMs)))
  const maxTrigger = Math.max(0, from.durationMs - dur)
  const triggerMs = Math.min(Math.max(0, plan.triggerMs), maxTrigger)
  return { ...plan, triggerMs, transitionDurationMs: dur }
}

/** 生成某策略下的候选计划（不可行返回 null） */
function buildCandidate(
  strategy: TransitionStrategyId,
  from: TrackFeatures,
  to: TrackFeatures,
  opts: EvaluatePairOptions
): { strategy: TransitionStrategyId; plan: TransitionPlan } | null {
  switch (strategy) {
    case 'smart-grid': {
      const plan = computeTransitionPlan(
        baseParams(from, to, opts.userTransitionMs, opts.beatAlignEnabled)
      )
      return { strategy, plan }
    }

    case 'tail-decay': {
      // A 尾没有自然衰减就没有"顺势切入"的落点，跳过
      if (from.tail.decayStartSec < 0) return null
      const triggerMs = Math.round(from.tail.decayStartSec * 1000)
      const remaining = from.durationMs - triggerMs
      if (remaining < MIN_TRANSITION_MS) return null
      const base = computeTransitionPlan(baseParams(from, to, opts.userTransitionMs, false))
      return { strategy, plan: retime({ ...base, triggerMs }, from, Math.min(opts.userTransitionMs, remaining)) }
    }

    case 'fixed-2s':
    case 'fixed-4s':
    case 'fixed-6s': {
      const dur = strategy === 'fixed-2s' ? 2000 : strategy === 'fixed-4s' ? 4000 : 6000
      if (from.durationMs < dur + MIN_TRANSITION_MS) return null
      const base = computeTransitionPlan(baseParams(from, to, dur, false))
      // 固定时长策略：触发点固定为「曲尾倒数 dur」，不做节拍提前量
      const triggerMs = Math.max(0, from.durationMs - dur)
      return { strategy, plan: { ...retime(base, from, dur), triggerMs, barAligned: false, gridConfidence: 0 } }
    }

    case 'skip-intro': {
      // 只有 B 存在可跳过的前奏时才有意义
      if (to.contentStartSec <= CONTENT_START_MIN_SEC) return null
      if (to.nextDownbeatSec <= 0) return null
      const base = computeTransitionPlan(
        baseParams(from, to, Math.max(5000, opts.userTransitionMs), opts.beatAlignEnabled)
      )
      return { strategy, plan: base }
    }

    case 'energy-gated': {
      // 依尾部能量自动选短/长过渡：安静收尾给短叠放，热闹收尾给长淡化
      const loud = from.tail.peakRms >= 0.06 && from.tail.decayStartSec < 0
      const dur = loud ? 6000 : 1500
      const base = computeTransitionPlan(
        baseParams(from, to, dur, opts.beatAlignEnabled)
      )
      const triggerMs = Math.max(0, from.durationMs - dur - BEAT_TRIGGER_MARGIN_MS)
      return { strategy, plan: retime({ ...base, triggerMs }, from, dur) }
    }

    default:
      return null
  }
}

/** 全部策略（顺序即同分时的优先级） */
export const ALL_STRATEGIES: TransitionStrategyId[] = [
  'smart-grid',
  'skip-intro',
  'energy-gated',
  'tail-decay',
  'fixed-4s',
  'fixed-6s',
  'fixed-2s'
]

/**
 * 对一对曲目做完整决策：生成全部可行策略 → 打分 → 排序
 * @returns 无可行情景时返回 null
 */
export function evaluatePair(
  from: TrackFeatures,
  to: TrackFeatures,
  opts: EvaluatePairOptions
): PairDecision | null {
  // 硬约束：A 太短无法完成淡化；B 太短无法承载落点
  if (from.durationMs < 8000 || to.durationMs < 1500) return null
  if (from.filePath === to.filePath) return null

  const candidates: StrategyCandidate[] = []
  for (const strategy of ALL_STRATEGIES) {
    const built = buildCandidate(strategy, from, to, opts)
    if (!built) continue
    const scored = scoreCandidate(built, from, to, opts)
    if (scored) candidates.push(scored)
  }
  if (candidates.length === 0) return null

  // 稳定排序：分数降序，同分保持 ALL_STRATEGIES 的优先级顺序
  candidates.sort((a, b) => b.score - a.score)
  return { best: candidates[0], runnerUp: candidates[1] ?? null, candidates }
}
