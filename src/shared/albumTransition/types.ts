/**
 * 专辑过渡分析：跨进程共享类型契约
 *
 * 主进程子进程（utilityProcess）负责解码 + 特征提取 + 全组合评分，
 * 结果经 library_meta 持久化，渲染进程读取后注入过渡引擎的计划缓存。
 */

import type { BeatGrid, MusicKey, TailDecay, TransitionPlan } from '../audio/transition-dsp'

/** DSP 决策逻辑版本：算法调整时递增，旧缓存自动失效（不匹配视为未分析） */
export const ALBUM_TRANSITION_DSP_VERSION = 1

/** 单曲特征：整曲只解码一次，全组合复用 */
export interface TrackFeatures {
  /** 本地文件绝对路径（过渡对的主键） */
  filePath: string
  title: string
  durationMs: number
  /** 结尾 BPM（0 = 无法估计） */
  tailBpm: number
  /** 开头 BPM（0 = 无法估计） */
  headBpm: number
  /** 结尾调性 */
  tailKey: MusicKey | null
  /** 开头调性 */
  headKey: MusicKey | null
  /** 开头窗口峰值 RMS（0~1），决定长过渡是否会与上扬的开头"撞车" */
  headPeakRms: number
  /** 结尾衰减特征（含尾部拍网格） */
  tail: TailDecay
  /** 开头拍网格（落点吸附用） */
  headGrid: BeatGrid | null
  /** 开头内容起点（秒，跳前奏） */
  contentStartSec: number
  /** 开头落点（秒，已吸附到小节头） */
  nextDownbeatSec: number
}

/** 过渡策略标识 */
export type TransitionStrategyId =
  | 'smart-grid'
  | 'tail-decay'
  | 'fixed-2s'
  | 'fixed-4s'
  | 'fixed-6s'
  | 'skip-intro'
  | 'energy-gated'

/** 单次双曲分析任务 */
export interface AlbumTransitionTask {
  filePath: string
  title: string
}

/** 单个有向过渡对的分析结果 */
export interface AlbumTransitionPair {
  /** 来源曲目路径 */
  from: string
  /** 目标曲目路径 */
  to: string
  /** 决策选中的策略 */
  strategy: TransitionStrategyId
  /** 该策略产出的计划（已可直接交给过渡引擎执行） */
  plan: TransitionPlan
  /** 综合评分（0~1） */
  score: number
  /** 各维度得分明细（用于 UI 解释「为何选它」） */
  factors: Record<string, number>
  /** 次优策略（对比参考） */
  runnerUp?: { strategy: TransitionStrategyId; score: number }
}

/** 专辑级分析结果（整体写入 library_meta） */
export interface AlbumTransitionAnalysis {
  albumKey: string
  albumName: string
  albumArtist: string
  analyzedAt: number
  /** DSP 版本，不匹配时渲染层视为未分析 */
  dspVersion: number
  trackCount: number
  /** 有向过渡对（N*(N-1) 条，剔除不可行后可能更少） */
  pairs: AlbumTransitionPair[]
  summary: {
    avgScore: number
    best: { from: string; to: string; score: number } | null
    worst: { from: string; to: string; score: number } | null
    /** 覆盖到至少一条可行过渡的曲目数 */
    coveredTracks: number
  }
}

/** 分析进度（主进程 → 渲染进程广播） */
export interface AlbumTransitionProgress {
  albumKey: string
  phase: 'decode' | 'scoring'
  done: number
  total: number
  /** 当前处理的曲目名 */
  currentTitle?: string
}

/** 分析完成/失败事件 */
export interface AlbumTransitionDoneEvent {
  albumKey: string
  success: boolean
  error?: string
  analysis?: AlbumTransitionAnalysis
}

// ====== 子进程消息协议（typed union） ======

export interface AlbumTransitionInitPayload {
  albumKey: string
  albumName: string
  albumArtist: string
  tasks: AlbumTransitionTask[]
  /** 由主进程解析好的 .node 绝对路径（子进程直接 require，避免依赖 electron.app） */
  decoderModulePath: string
  /** 用户配置的基准过渡时长（毫秒） */
  userTransitionMs: number
  /** 是否启用节拍对齐 */
  beatAlignEnabled: boolean
}

export type AlbumTransitionChildMessage =
  | { type: 'ready' }
  | { type: 'progress'; progress: AlbumTransitionProgress }
  | { type: 'result'; analysis: AlbumTransitionAnalysis }
  | { type: 'error'; error: string }

export type AlbumTransitionHostCommand =
  | { type: 'init'; payload: AlbumTransitionInitPayload }
  | { type: 'cancel' }
