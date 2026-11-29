/**
 * 专辑过渡分析状态（渲染层）
 *
 * 职责：
 * 1. 从主进程读回已保存的分析结果，并**立即注入**过渡计划缓存
 *    （这样用户打开过专辑页之后，播这盘专辑的任意两首都会走预计算结果）；
 * 2. 驱动「一键分析」的启动 / 进度 / 取消 / 撤销；
 * 3. 订阅主进程广播（模块级只绑一次，避免组件重挂载累积监听器）。
 *
 * 分析本身完全在主进程 utilityProcess 里跑，这里只做状态镜像。
 */

import { defineStore } from 'pinia'
import type {
  AlbumTransitionAnalysis,
  AlbumTransitionDoneEvent,
  AlbumTransitionProgress
} from '../../../shared/albumTransition/types'
import { clearPlans, hydrateFromAnalysis } from '../audio/transition-plan-cache'
import { usePlayerStore } from './playerStore'

/** 需要分析的曲目（本地可用曲目） */
export interface AlbumAnalysisTrack {
  filePath: string
  title: string
}

interface RunningState {
  albumKey: string
  progress: AlbumTransitionProgress | null
  startedAt: number
}

function hasApi(): boolean {
  return typeof window !== 'undefined' && !!window.api?.albumTransition
}

/** 把主进程返回的未知结构收窄（IPC 边界一律不信任类型） */
function asAnalysis(raw: unknown): AlbumTransitionAnalysis | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as AlbumTransitionAnalysis
  if (!Array.isArray(value.pairs)) return null
  return value
}

let listenersBound = false

export const useAlbumTransitionStore = defineStore('albumTransition', {
  state: () => ({
    /** albumKey → 分析结果 */
    byAlbumKey: {} as Record<string, AlbumTransitionAnalysis>,
    /** 正在跑的任务（同一时刻最多一个） */
    running: null as RunningState | null,
    /** 最近一次失败原因 */
    error: null as string | null
  }),

  getters: {
    /** 某专辑的分析结果（未分析 / DSP 版本不符时为 null） */
    analysisOf: (state) => {
      return (albumKey: string): AlbumTransitionAnalysis | null =>
        state.byAlbumKey[albumKey] ?? null
    },
    /** 某专辑是否正在分析 */
    isRunning: (state) => {
      return (albumKey: string): boolean => state.running?.albumKey === albumKey
    }
  },

  actions: {
    ensureListeners(): void {
      if (listenersBound || !hasApi()) return
      listenersBound = true

      window.api.albumTransition.onProgress((raw) => {
        const progress = raw as AlbumTransitionProgress
        if (!progress?.albumKey) return
        if (!this.running || this.running.albumKey !== progress.albumKey) return
        this.running.progress = progress
      })

      window.api.albumTransition.onDone((raw) => {
        const event = raw as AlbumTransitionDoneEvent
        if (!event?.albumKey) return
        if (this.running && this.running.albumKey === event.albumKey) {
          this.running = null
        }
        if (event.success && event.analysis) {
          const analysis = asAnalysis(event.analysis)
          if (analysis) {
            this.byAlbumKey = { ...this.byAlbumKey, [event.albumKey]: analysis }
            hydrateFromAnalysis(analysis)
            this.error = null
          }
        } else {
          this.error = event.error || '分析失败'
        }
      })
    },

    /** 读回已保存的分析结果并注入计划缓存（页面挂载时调用） */
    async load(albumKey: string): Promise<AlbumTransitionAnalysis | null> {
      if (!albumKey) return null
      this.ensureListeners()
      if (!hasApi()) return null

      const cached = this.byAlbumKey[albumKey]
      if (cached) {
        hydrateFromAnalysis(cached)
        return cached
      }

      try {
        const raw = await window.api.albumTransition.get(albumKey)
        const analysis = asAnalysis(raw)
        if (!analysis) return null
        this.byAlbumKey = { ...this.byAlbumKey, [albumKey]: analysis }
        hydrateFromAnalysis(analysis)
        return analysis
      } catch (error) {
        console.warn('[albumTransition] 读取分析结果失败:', error)
        return null
      }
    },

    /**
     * 启动一键分析
     * @returns `{ started, error }`，started=false 时 error 可直接展示给用户
     */
    async analyze(
      albumKey: string,
      albumName: string,
      albumArtist: string,
      tracks: AlbumAnalysisTrack[]
    ): Promise<{ started: boolean; error?: string }> {
      this.ensureListeners()
      if (!hasApi()) return { started: false, error: '当前环境不支持专辑分析' }

      const player = usePlayerStore()
      this.error = null
      this.running = {
        albumKey,
        progress: null,
        startedAt: Date.now()
      }

      try {
        const result = await window.api.albumTransition.analyze({
          albumKey,
          albumName,
          albumArtist,
          tracks: tracks.map((t) => ({ filePath: t.filePath, title: t.title })),
          userTransitionMs: player.transitionDuration || 3000,
          beatAlignEnabled: player.transitionBeatAlign
        })
        if (!result?.started) {
          this.running = null
          this.error = result?.error || '无法启动分析'
          return { started: false, error: this.error ?? undefined }
        }
        return { started: true }
      } catch (error) {
        this.running = null
        const message = error instanceof Error ? error.message : String(error)
        this.error = message
        return { started: false, error: message }
      }
    },

    /** 取消当前分析 */
    async cancel(): Promise<void> {
      if (!hasApi()) return
      try {
        await window.api.albumTransition.cancel()
      } catch (error) {
        console.warn('[albumTransition] 取消失败:', error)
      } finally {
        this.running = null
      }
    },

    /** 撤销：删除已保存结果 + 清空引擎缓存 */
    async clear(albumKey: string): Promise<boolean> {
      if (!hasApi()) return false
      try {
        const ok = await window.api.albumTransition.clear(albumKey)
        if (!ok) return false
        const next = { ...this.byAlbumKey }
        delete next[albumKey]
        this.byAlbumKey = next
        // 结果已撤销，缓存里的计划必须同步失效，否则引擎仍按旧计划过渡
        clearPlans()
        return true
      } catch (error) {
        console.warn('[albumTransition] 撤销失败:', error)
        return false
      }
    }
  }
})
