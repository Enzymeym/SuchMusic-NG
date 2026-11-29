/**
 * 单曲特征提取：把「头部 / 尾部」两个 PCM 窗口转成一次性的特征值。
 *
 * 与实时路径（transition-controller.prepareNext）保持同一套 DSP 与同一套
 * 落点吸附规则，保证离线分析与播放时实时计算的结果可比。
 *
 * 时间轴约定：`TailDecay` / `BeatGrid` 里的时间一律是**相对整曲开头**的秒/相位，
 * 因此从尾部窗口算出来的结果必须整体平移 `tailStartSec`。
 */

import {
  BPM_ANALYSIS_WINDOW_SEC,
  CONTENT_ANALYSIS_SEC,
  GRID_MIN_CONFIDENCE,
  HEAD_ANALYSIS_SEC,
  TAIL_ANALYSIS_SEC,
  analyzeContentStartAsync,
  analyzeHead,
  analyzeKeyAsync,
  analyzeTail,
  estimateBeatGrid,
  estimateBpm
} from '../../../shared/audio/transition-dsp'
import type { TrackFeatures } from '../../../shared/albumTransition/types'
import type { DecodedWindows } from './decoder'

/** 把相位平移到整曲时间轴（模一个拍周期） */
function shiftPhase(phaseSec: number, offsetSec: number, beatPeriodSec: number): number {
  if (!(beatPeriodSec > 0)) return phaseSec
  return (((phaseSec + offsetSec) % beatPeriodSec) + beatPeriodSec) % beatPeriodSec
}

/**
 * 由解码窗口提取特征。
 * @param beatAlign 是否启用节拍对齐（决定落点是否吸附到小节头，与实时路径同源）
 */
export async function analyzeTrackWindows(
  filePath: string,
  title: string,
  windows: DecodedWindows,
  beatAlign = true
): Promise<TrackFeatures> {
  const { head, tail, sampleRate, durationMs, tailStartSec } = windows

  const headSec = head.length / sampleRate
  const headEnd = Math.min(CONTENT_ANALYSIS_SEC, headSec)

  // ===== 头部 =====
  const headBpm = headSec > 0 ? estimateBpm(head, sampleRate, 0, headEnd) : 0
  const headKey = headSec > 0 ? await analyzeKeyAsync(head, sampleRate, headEnd) : null
  const headGrid = headSec > 0 ? estimateBeatGrid(head, sampleRate, 0, headEnd, headBpm || 0) : null
  const headFeature = analyzeHead(head, sampleRate, HEAD_ANALYSIS_SEC)
  const audioContentStart = headSec > 0
    ? await analyzeContentStartAsync(head, sampleRate, CONTENT_ANALYSIS_SEC)
    : 0

  // 与实时路径一致：落点吸附到小节头，且最多提前一拍（避免截掉首句）
  let nextDownbeatSec = audioContentStart
  if (beatAlign && headGrid && headGrid.bpm > 0 && headGrid.confidence >= GRID_MIN_CONFIDENCE) {
    const periodMs = headGrid.beatPeriodSec * 1000
    const anchorMs = headGrid.phaseSec * 1000
    const barStepMs = periodMs * 4
    const contentMs = audioContentStart * 1000
    const k = Math.round((contentMs - anchorMs) / barStepMs)
    let candMs = anchorMs + k * barStepMs
    if (candMs < contentMs - periodMs) candMs += barStepMs
    if (candMs >= 0 && candMs <= durationMs) {
      nextDownbeatSec = candMs / 1000
    }
  }

  // ===== 尾部 =====
  const tailSec = tail.length / sampleRate
  const tailDecay = analyzeTail(tail, sampleRate, TAIL_ANALYSIS_SEC)
  // 平移到整曲时间轴
  tailDecay.decayStartSec =
    tailDecay.decayStartSec >= 0 ? tailDecay.decayStartSec + tailStartSec : -1
  if (tailDecay.onsets && tailDecay.onsets.length > 0) {
    tailDecay.onsets = tailDecay.onsets.map((t) => t + tailStartSec)
  }

  const tailBpm =
    tailSec > 0
      ? estimateBpm(tail, sampleRate, Math.max(0, tailSec - BPM_ANALYSIS_WINDOW_SEC), tailSec)
      : 0
  const tailKey = tailSec > 0 ? await analyzeKeyAsync(tail, sampleRate, TAIL_ANALYSIS_SEC) : null

  if (tailSec > 0) {
    const grid = estimateBeatGrid(tail, sampleRate, 0, tailSec, tailBpm || 0)
    if (grid.bpm > 0) {
      tailDecay.grid = {
        ...grid,
        phaseSec: shiftPhase(grid.phaseSec, tailStartSec, grid.beatPeriodSec)
      }
    }
  }

  return {
    filePath,
    title,
    durationMs,
    tailBpm,
    headBpm,
    tailKey,
    headKey,
    headPeakRms: headFeature.peakRms,
    tail: tailDecay,
    headGrid: headGrid && headGrid.bpm > 0 ? headGrid : null,
    contentStartSec: audioContentStart,
    nextDownbeatSec
  }
}
