/**
 * 专辑过渡分析子进程入口（由主进程 `utilityProcess.fork` 启动）。
 *
 * 为什么单开进程：整专辑分析是 CPU 密集 + 大量解码，放在主进程会拖慢托盘 / SMTC /
 * 窗口消息；放在渲染进程会抢占 UI 线程。子进程隔离后主进程只做「转发进度 → 写库」。
 *
 * 职责边界：
 * - **不碰 SQLite**（多进程写同一库会撞 WAL 锁），只把结果 postMessage 回主进程；
 * - 原生解码器路径由主进程通过 init 消息传入，本进程不依赖 electron.app；
 * - 同一时刻只有一首曲目的 PCM 窗口在内存里（约 10MB），与曲目数量无关。
 */

import type {
  AlbumTransitionAnalysis,
  AlbumTransitionChildMessage,
  AlbumTransitionHostCommand,
  AlbumTransitionInitPayload,
  AlbumTransitionPair,
  TrackFeatures
} from '../../../shared/albumTransition/types'
import { ALBUM_TRANSITION_DSP_VERSION } from '../../../shared/albumTransition/types'
import {
  CONTENT_ANALYSIS_SEC,
  TAIL_ANALYSIS_SEC
} from '../../../shared/audio/transition-dsp'
import { evaluatePair } from '../../../shared/audio/transition-strategies'
import { analyzeTrackWindows } from './analyzeTrack'
import { decodeWindows, loadDecoderFromPath } from './decoder'

interface ParentPortLike {
  postMessage(message: unknown): void
  on(event: 'message', listener: (event: { data: unknown }) => void): void
}

// utilityProcess 里 `process.parentPort` 一定存在；主进程上下文里它是 null
const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort

if (!parentPort) {
  console.error('[album-transition] 该文件只能在 utilityProcess 中运行')
  process.exit(1)
}

let cancelled = false
let running = false

function send(message: AlbumTransitionChildMessage): void {
  try {
    parentPort!.postMessage(message)
  } catch (error) {
    console.error('[album-transition] 消息发送失败:', error)
  }
}

const nextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** 逐曲解码 + 提特征（单曲失败只跳过，不打断整张专辑） */
async function collectFeatures(
  payload: AlbumTransitionInitPayload,
  onProgress: (done: number, total: number, title: string) => void
): Promise<TrackFeatures[]> {
  const decoder = loadDecoderFromPath(payload.decoderModulePath)
  const features: TrackFeatures[] = []
  const total = payload.tasks.length

  for (let i = 0; i < total; i++) {
    if (cancelled) break
    const task = payload.tasks[i]
    onProgress(i, total, task.title)
    try {
      const windows = await decodeWindows(
        decoder,
        task.filePath,
        CONTENT_ANALYSIS_SEC,
        TAIL_ANALYSIS_SEC
      )
      if (cancelled) break
      const feature = await analyzeTrackWindows(
        task.filePath,
        task.title,
        windows,
        payload.beatAlignEnabled
      )
      features.push(feature)
    } catch (error) {
      console.warn('[album-transition] 单曲分析失败，已跳过:', task.filePath, error)
    }
    onProgress(i + 1, total, task.title)
    // 让出一轮，保证 cancel 消息能被处理
    await nextTick()
  }

  return features
}

/** 全组合（有向）两两配对 → 策略评分 */
async function scorePairs(
  payload: AlbumTransitionInitPayload,
  features: TrackFeatures[]
): Promise<AlbumTransitionPair[]> {
  const pairs: AlbumTransitionPair[] = []
  const n = features.length
  const total = n * (n - 1)
  let done = 0
  let lastReport = 0

  for (let i = 0; i < n; i++) {
    if (cancelled) break
    for (let j = 0; j < n; j++) {
      if (i === j) continue
      const decision = evaluatePair(features[i], features[j], {
        userTransitionMs: payload.userTransitionMs,
        beatAlignEnabled: payload.beatAlignEnabled
      })
      if (decision) {
        pairs.push({
          from: features[i].filePath,
          to: features[j].filePath,
          strategy: decision.best.strategy,
          plan: decision.best.plan,
          score: decision.best.score,
          factors: decision.best.factors,
          runnerUp: decision.runnerUp
            ? { strategy: decision.runnerUp.strategy, score: decision.runnerUp.score }
            : undefined
        })
      }
      done++
      const now = Date.now()
      if (now - lastReport > 200) {
        lastReport = now
        send({
          type: 'progress',
          progress: { albumKey: payload.albumKey, phase: 'scoring', done, total }
        })
      }
    }
    await nextTick()
  }

  return pairs
}

function summarize(pairs: AlbumTransitionPair[], trackCount: number): AlbumTransitionAnalysis['summary'] {
  if (pairs.length === 0) {
    return { avgScore: 0, best: null, worst: null, coveredTracks: 0 }
  }
  let sum = 0
  let best = pairs[0]
  let worst = pairs[0]
  const covered = new Set<string>()
  for (const p of pairs) {
    sum += p.score
    covered.add(p.from)
    covered.add(p.to)
    if (p.score > best.score) best = p
    if (p.score < worst.score) worst = p
  }
  return {
    avgScore: Math.round((sum / pairs.length) * 1000) / 1000,
    best: { from: best.from, to: best.to, score: best.score },
    worst: { from: worst.from, to: worst.to, score: worst.score },
    coveredTracks: Math.min(covered.size, trackCount)
  }
}

async function run(payload: AlbumTransitionInitPayload): Promise<void> {
  if (running) return
  running = true
  try {
    const features = await collectFeatures(payload, (done, total, currentTitle) => {
      send({
        type: 'progress',
        progress: { albumKey: payload.albumKey, phase: 'decode', done, total, currentTitle }
      })
    })

    if (cancelled) return
    if (features.length < 2) {
      send({
        type: 'error',
        error: features.length === 0 ? '没有可分析的曲目（解码全部失败）' : '可用曲目不足 2 首，无法配对'
      })
      return
    }

    send({
      type: 'progress',
      progress: {
        albumKey: payload.albumKey,
        phase: 'scoring',
        done: 0,
        total: features.length * (features.length - 1)
      }
    })

    const pairs = await scorePairs(payload, features)
    if (cancelled) return

    const analysis: AlbumTransitionAnalysis = {
      albumKey: payload.albumKey,
      albumName: payload.albumName,
      albumArtist: payload.albumArtist,
      analyzedAt: Date.now(),
      dspVersion: ALBUM_TRANSITION_DSP_VERSION,
      trackCount: features.length,
      pairs,
      summary: summarize(pairs, features.length)
    }
    send({ type: 'result', analysis })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[album-transition] 分析失败:', error)
    send({ type: 'error', error: message })
  } finally {
    running = false
  }
}

parentPort.on('message', (event: { data: unknown }) => {
  const command = event?.data as AlbumTransitionHostCommand | undefined
  if (!command || typeof command !== 'object') return
  if (command.type === 'init') {
    cancelled = false
    void run(command.payload)
    return
  }
  if (command.type === 'cancel') {
    cancelled = true
  }
})

send({ type: 'ready' })
