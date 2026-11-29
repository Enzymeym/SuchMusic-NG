/**
 * 音频引擎服务（主进程）。
 *
 * WASAPI 走 v2 原生引擎：解码、重采样、DSP、设备输出全部在 Rust 侧完成，
 * JS 只下发控制命令与读取位置。旧的「主进程读环 → 逐块推 PCM 给 WASAPI」
 * 桥接路径已删除（`wasapiService` + `audio-engine:output-audio` 系列 IPC）。
 *
 * 与渲染层的契约保持不变：通道名、返回结构一律沿用，`window.api.audioEngine`
 * 无需感知后端更换。
 */

import { BrowserWindow, ipcMain } from 'electron'
import type { WebContents } from 'electron'
import { readFile } from 'fs/promises'
import { loadNativeModule } from './nativeModuleLoader'

type OutputMode = 'webaudio' | 'wasapi-shared' | 'wasapi-exclusive'
type LoopMode = 'none' | 'one' | 'all'

/** EQ 频段（与 DSP 图的 10 段一致） */
const EQ_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
const EQ_Q = [0.7, 1, 1, 1, 1, 1.41, 1.41, 1.41, 1, 1]

interface EqBandState {
  frequency: number
  preGain: number
  postGain: number
  preQ: number
  postQ: number
  bandType: 'lowShelf' | 'highShelf' | 'peaking' | 'notch'
}

interface CompressorState {
  thresholdDb: number
  ratio: number
  attackMs: number
  releaseMs: number
  kneeDb: number
}

interface LimiterState {
  ceilingDb: number
  releaseMs: number
}

interface EngineEntry {
  id: string
  native: NativeEngine
  ownerId: number
  progressTimer: NodeJS.Timeout | null
  fftRefCount: number
  playing: boolean
  /** 当前曲时长（ms），渲染层「本曲时长」的兜底来源 */
  durationMs: number
}

const engines = new Map<string, EngineEntry>()

/** 播放进度推送间隔（ms） */
const PROGRESS_INTERVAL_MS = 250

let engineCounter = 0
let outputMode: OutputMode = 'wasapi-shared'
let outputDeviceId = ''

interface NativeTrackInfo {
  durationMs: number
  sampleRate: number
  channels: number
  format: string
}

interface NativeDeviceInfo {
  id: string
  name: string
  isDefault: boolean
  deviceType: string
}

interface NativeEngine {
  onEvent(callback: (err: Error | null, payload?: string) => void): void
  load(path: string, autoplay: boolean): NativeTrackInfo
  play(): void
  pause(): void
  stop(): void
  seek(positionMs: number): void
  getPosition(): number
  isPlaying(): boolean
  setVolume(volume: number): void
  getVolume(): number
  setDevice(deviceId: string | undefined, mode: 'Shared' | 'Exclusive'): void
  setEqBand(index: number, gainDb: number, freq?: number): void
  setCompressor(
    enabled: boolean,
    thresholdDb: number,
    knee: number,
    ratio: number,
    attackMs: number,
    releaseMs: number
  ): void
  setLimiter(enabled: boolean, ceilingDb: number, releaseMs: number): void
  setLoudness(gainDb: number, lowShelfDb: number, highShelfDb: number): void
  setVirtualBass(enabled: boolean, wet: number, gamma: number, sigma: number): void
  prepareNext(
    path: string,
    offsetMs: number,
    stretchRatio: number,
    pitchScale?: number,
    stretchHeadSec?: number
  ): NativeTrackInfo
  beginCrossfade(
    durationMs: number,
    startDelayMs: number,
    equalPower: boolean,
    bassSwap: boolean
  ): void
  cancelCrossfade(): void
  setPlaybackRate(rate: number): void
  getPlaybackRate(): number
  getCompressorGainReduction(): number
  getLimiterGainReduction(): number
  setFftCallback(callback: ((err: Error | null, bins?: number[]) => void) | null): void
  shutdown(): void
}

interface NativeModule {
  WasapiEngineV2: {
    new (
      sampleRate: number,
      mode: 'Shared' | 'Exclusive',
      deviceId?: string,
      ringMs?: number
    ): NativeEngine
    probeDevice(
      mode: 'Shared' | 'Exclusive',
      deviceId: string | undefined,
      sampleRate: number
    ): { sampleRate: number; channels: number }
    enumerateDevices(): NativeDeviceInfo[]
  }
  getSystemVolume?: () => number
  getVersion?: () => { version: string; engine?: string }
}

/** 原生模块句柄（失败不缓存，允许「重新检测」后自愈） */
let nativeCache: NativeModule | null = null

function getNative(): NativeModule {
  if (nativeCache) return nativeCache
  const { module } = loadNativeModule({
    label: 'WASAPI',
    filenames: ['audio_napi.node'],
    requiredExports: ['WasapiEngineV2']
  })
  nativeCache = module as NativeModule
  return nativeCache
}

function modeToNative(mode: OutputMode): 'Shared' | 'Exclusive' {
  return mode === 'wasapi-exclusive' ? 'Exclusive' : 'Shared'
}

function getEngine(engineId: string): EngineEntry {
  const engine = engines.get(engineId)
  if (!engine) throw new Error(`音频引擎 ${engineId} 不存在`)
  return engine
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

function startProgress(entry: EngineEntry): void {
  if (entry.progressTimer) return
  entry.progressTimer = setInterval(() => {
    try {
      const position = entry.native.getPosition()
      broadcast('audio-engine:progress', { engineId: entry.id, position })
    } catch {
      // 引擎销毁中：忽略
    }
  }, PROGRESS_INTERVAL_MS)
}

function stopProgress(entry: EngineEntry): void {
  if (!entry.progressTimer) return
  clearInterval(entry.progressTimer)
  entry.progressTimer = null
}

/**
 * 创建引擎实例。
 *
 * 设备在这里**不**打开：首次 `load` 才建立会话。这样设置页/向导的模式校验
 * 不会因为「刚切模式就占住独占设备」而失败，失败也能在真正播放时带上下文报错。
 */
export function createAudioEngine(config?: { mode?: OutputMode; deviceId?: string }): string {
  const native = getNative()
  const mode = config?.mode ?? outputMode
  if (config?.mode) outputMode = config.mode
  if (config?.deviceId !== undefined) outputDeviceId = config.deviceId

  const engineId = `audio_${++engineCounter}_${Date.now()}`
  const instance = new native.WasapiEngineV2(
    48000,
    modeToNative(mode),
    outputDeviceId || undefined,
    4000
  )

  const entry: EngineEntry = {
    id: engineId,
    native: instance,
    ownerId: -1,
    progressTimer: null,
    fftRefCount: 0,
    playing: false,
    durationMs: 0
  }

  // 原生事件 → 渲染层（曲终 / 设备丢失 / 其他错误）
  // napi-rs 的 ThreadsafeFunction 回调是 error-first：JS 侧收到 (err, value)
  instance.onEvent((err: Error | null, payload?: string) => {
    if (err || !payload) return
    try {
      const evt = JSON.parse(payload) as { type: string; message?: string }
      if (evt.type === 'ended') {
        entry.playing = false
        stopProgress(entry)
        broadcast('audio-engine:ended', { engineId })
        return
      }
      if (evt.type === 'crossfadeComplete') {
        // B 已接管输出：解除渲染层的「过渡中」状态并刷新进度源
        broadcast('audio-engine:crossfade-complete', { engineId })
        return
      }
      if (evt.type === 'deviceLost') {
        console.warn('[AudioEngine] 设备丢失:', evt.message)
        broadcast('audio-engine:error', { engineId, message: evt.message ?? '音频设备已失效' })
        return
      }
      if (evt.type === 'error') {
        console.error('[AudioEngine] 原生错误:', evt.message)
        broadcast('audio-engine:error', { engineId, message: evt.message ?? '未知错误' })
      }
    } catch (e) {
      console.warn('[AudioEngine] 无法解析引擎事件:', payload, e)
    }
  })

  engines.set(engineId, entry)
  console.log(`[AudioEngine] 创建引擎 ${engineId}（${mode}）`)
  return engineId
}

export function destroyAudioEngine(engineId: string): void {
  const entry = engines.get(engineId)
  if (!entry) return
  stopProgress(entry)
  try {
    entry.native.shutdown()
  } catch (e) {
    console.warn('[AudioEngine] 关闭引擎失败:', e)
  }
  engines.delete(engineId)
  console.log(`[AudioEngine] 销毁引擎 ${engineId}`)
}

export function destroyAllEngines(): void {
  for (const id of Array.from(engines.keys())) destroyAudioEngine(id)
}

export interface EmergencyStopOptions {
  /** true：同时销毁实例（页面卸载）；false：仅停止（HMR，engineId 仍需有效） */
  destroy?: boolean
}

/** 紧急停止：只处理发起方窗口自己的引擎。 */
export function emergencyStopAll(sender: WebContents, options: EmergencyStopOptions): void {
  const destroy = options.destroy !== false
  for (const [id, entry] of Array.from(engines.entries())) {
    if (entry.ownerId !== -1 && entry.ownerId !== sender.id) continue
    try {
      entry.native.stop()
    } catch {
      // 忽略：进程可能正在退出
    }
    entry.playing = false
    stopProgress(entry)
    if (destroy) destroyAudioEngine(id)
  }
}

// ===== 参数默认值（与 Web Audio 链保持一致，保证两种模式听感接近） =====

const eqBands: EqBandState[] = EQ_FREQS.map((frequency, i) => ({
  frequency,
  preGain: 0,
  postGain: 0,
  preQ: EQ_Q[i],
  postQ: EQ_Q[i],
  bandType: i === 0 ? 'lowShelf' : i === EQ_FREQS.length - 1 ? 'highShelf' : 'peaking'
}))

const state = {
  volume: 1,
  loopMode: 'none' as LoopMode,
  eqEnabled: false,
  compressorEnabled: false,
  compressor: {
    thresholdDb: -24,
    ratio: 4,
    attackMs: 10,
    releaseMs: 100,
    kneeDb: 6
  } as CompressorState,
  limiterEnabled: true,
  limiter: { ceilingDb: -0.3, releaseMs: 50 } as LimiterState,
  loudnessEnabled: false,
  loudness: { enabled: false, compensation: 1, referenceLoudness: -20, direction: 'both' }
}

function applyEq(entry: EngineEntry): void {
  eqBands.forEach((band, i) => {
    const gain = state.eqEnabled ? band.preGain + band.postGain : 0
    try {
      entry.native.setEqBand(i, gain, band.frequency)
    } catch {
      // 引擎尚未建立 DSP 链时忽略
    }
  })
}

function applyCompressor(entry: EngineEntry): void {
  const c = state.compressor
  entry.native.setCompressor(
    state.compressorEnabled,
    c.thresholdDb,
    c.kneeDb,
    c.ratio,
    c.attackMs,
    c.releaseMs
  )
}

function applyLimiter(entry: EngineEntry): void {
  entry.native.setLimiter(state.limiterEnabled, state.limiter.ceilingDb, state.limiter.releaseMs)
}

function applyLoudness(entry: EngineEntry): void {
  const comp = state.loudnessEnabled ? Math.max(0.05, state.loudness.compensation) : 1
  const gainDb = 20 * Math.log10(comp)
  // 低音量补偿：补偿越大，两端搁架抬得越多（与 Web Audio 侧的听感趋势一致）
  const shelf = state.loudnessEnabled ? Math.min(12, Math.max(0, (comp - 1) * 12)) : 0
  entry.native.setLoudness(gainDb, shelf, shelf * 0.8)
}

function applyVolume(entry: EngineEntry): void {
  entry.native.setVolume(state.volume)
}

/** 把当前全部参数推给某个引擎（新建引擎/切换设备后调用）。 */
function applyAll(entry: EngineEntry): void {
  applyVolume(entry)
  applyEq(entry)
  applyCompressor(entry)
  applyLimiter(entry)
  applyLoudness(entry)
}

/** 注册音频引擎 IPC 处理器。 */
export function registerAudioEngineHandlers(): void {
  // 读取音频原始文件（Web Audio 模式由浏览器原生解码）
  ipcMain.handle('audio-engine:read-audio-file', async (_event, filePath: string) => {
    try {
      const buffer = await readFile(filePath)
      return { success: true, data: buffer }
    } catch (error) {
      console.error('[AudioEngine] 读取文件失败:', error)
      return { success: false, error: String(error) }
    }
  })

  // 输出配置：模式/设备变更时同步到已存在的引擎
  ipcMain.handle(
    'audio-engine:set-output-config',
    async (_event, config: { mode: OutputMode; deviceId?: string }) => {
      const modeChanged = config.mode !== outputMode
      outputMode = config.mode
      outputDeviceId = config.deviceId ?? ''

      if (config.mode === 'webaudio') {
        for (const entry of engines.values()) {
          try {
            entry.native.pause()
          } catch {
            // 忽略
          }
          entry.playing = false
          stopProgress(entry)
        }
        return { success: true }
      }

      // 已存在的引擎切设备；失败时把真实原因回传，由渲染层决定是否回退
      for (const entry of engines.values()) {
        try {
          entry.native.setDevice(outputDeviceId || undefined, modeToNative(config.mode))
          applyAll(entry)
        } catch (error) {
          console.warn('[AudioEngine] 切换输出设备失败:', error)
          if (modeChanged) return { success: false, error: String(error) }
        }
      }
      return { success: true }
    }
  )

  // 探测设备（设置页 / 向导的模式校验）：真实打开一次设备后立即关闭
  ipcMain.handle(
    'audio-engine:probe',
    async (_event, config?: { mode?: OutputMode; deviceId?: string }) => {
      try {
        const native = getNative()
        const mode = config?.mode ?? outputMode
        const fmt = native.WasapiEngineV2.probeDevice(
          modeToNative(mode),
          config?.deviceId || undefined,
          48000
        )
        return { success: true, format: { sampleRate: fmt.sampleRate, channels: fmt.channels } }
      } catch (error) {
        return { success: false, error: String(error) }
      }
    }
  )

  // 设备枚举（V2 原生直接枚举，不需要创建引擎）
  ipcMain.handle('audio-engine:enumerate-devices', async () => {
    try {
      const native = getNative()
      const devices = native.WasapiEngineV2.enumerateDevices()
      return { success: true, devices }
    } catch (error) {
      return { success: false, error: String(error), devices: [] }
    }
  })

  ipcMain.handle(
    'audio-engine:create',
    async (event, config?: { mode?: OutputMode; deviceId?: string }) => {
      try {
        const engineId = createAudioEngine(config)
        const entry = getEngine(engineId)
        entry.ownerId = event.sender.id
        applyAll(entry)
        return { success: true, engineId }
      } catch (error) {
        console.error('[AudioEngine] 创建引擎失败:', error)
        return { success: false, error: String(error) }
      }
    }
  )

  ipcMain.handle('audio-engine:destroy', async (_event, engineId: string) => {
    destroyAudioEngine(engineId)
    return { success: true }
  })

  // === 播放控制 ===

  ipcMain.handle('audio-engine:load', async (_event, engineId: string, filePath: string) => {
    try {
      const entry = getEngine(engineId)
      const info = entry.native.load(filePath, false)
      entry.durationMs = info.durationMs
      applyAll(entry)
      return {
        success: true,
        trackInfo: {
          durationMs: info.durationMs,
          sampleRate: info.sampleRate,
          channels: info.channels,
          format: info.format
        }
      }
    } catch (error) {
      console.error('[AudioEngine] 载入失败:', error)
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('audio-engine:play', async (_event, engineId: string) => {
    try {
      const entry = getEngine(engineId)
      entry.native.play()
      entry.playing = true
      startProgress(entry)
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('audio-engine:pause', async (_event, engineId: string) => {
    try {
      const entry = getEngine(engineId)
      entry.native.pause()
      entry.playing = false
      stopProgress(entry)
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  // 兼容旧通道：resume 与 play 语义相同（原生侧无独立 resume 状态）
  ipcMain.handle('audio-engine:resume', async (_event, engineId: string) => {
    try {
      const entry = getEngine(engineId)
      entry.native.play()
      entry.playing = true
      startProgress(entry)
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('audio-engine:stop', async (_event, engineId: string) => {
    try {
      const entry = getEngine(engineId)
      entry.native.stop()
      entry.playing = false
      stopProgress(entry)
      broadcast('audio-engine:progress', { engineId, position: 0 })
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('audio-engine:seek', async (_event, engineId: string, positionMs: number) => {
    try {
      getEngine(engineId).native.seek(positionMs)
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle(
    'audio-engine:seek-and-play',
    async (_event, engineId: string, positionMs: number) => {
      try {
        const entry = getEngine(engineId)
        entry.native.seek(positionMs)
        entry.native.play()
        entry.playing = true
        startProgress(entry)
        return { success: true }
      } catch (error) {
        return { success: false, error: String(error) }
      }
    }
  )

  // === 智能过渡（原生双槽交叉淡化） ===

  ipcMain.handle(
    'audio-engine:prepare-next',
    async (
      _event,
      engineId: string,
      filePath: string,
      offsetMs: number,
      stretchRatio: number,
      pitchScale?: number,
      stretchHeadSec?: number
    ) => {
      try {
        const entry = getEngine(engineId)
        const info = entry.native.prepareNext(
          filePath,
          Number.isFinite(offsetMs) ? Math.max(0, offsetMs) : 0,
          Number.isFinite(stretchRatio) && stretchRatio > 0 ? stretchRatio : 1,
          Number.isFinite(pitchScale) && (pitchScale as number) > 0 ? (pitchScale as number) : 1,
          Number.isFinite(stretchHeadSec) && (stretchHeadSec as number) > 0
            ? (stretchHeadSec as number)
            : 10
        )
        return {
          success: true,
          trackInfo: {
            durationMs: info.durationMs,
            sampleRate: info.sampleRate,
            channels: info.channels,
            format: info.format
          }
        }
      } catch (error) {
        console.warn('[AudioEngine] 预载下一曲失败:', error)
        return { success: false, error: String(error) }
      }
    }
  )

  ipcMain.handle(
    'audio-engine:begin-crossfade',
    async (
      _event,
      engineId: string,
      durationMs: number,
      startDelayMs: number,
      equalPower: boolean,
      bassSwap: boolean
    ) => {
      try {
        getEngine(engineId).native.beginCrossfade(
          Math.max(1, Math.round(durationMs)),
          Math.max(0, Math.round(startDelayMs)),
          equalPower !== false,
          bassSwap !== false
        )
        return { success: true }
      } catch (error) {
        return { success: false, error: String(error) }
      }
    }
  )

  ipcMain.handle('audio-engine:cancel-crossfade', async (_event, engineId: string) => {
    try {
      getEngine(engineId).native.cancelCrossfade()
      return { success: true }
    } catch {
      return { success: true }
    }
  })

  ipcMain.handle(
    'audio-engine:set-playback-rate',
    async (_event, engineId: string, rate: number) => {
      try {
        getEngine(engineId).native.setPlaybackRate(
          Number.isFinite(rate) ? Math.max(0.25, Math.min(4, rate)) : 1
        )
        return { success: true }
      } catch (error) {
        return { success: false, error: String(error) }
      }
    }
  )

  ipcMain.handle('audio-engine:get-playback-rate', async (_event, engineId: string) => {
    try {
      return { success: true, rate: getEngine(engineId).native.getPlaybackRate() }
    } catch {
      return { success: true, rate: 1 }
    }
  })

  ipcMain.handle('audio-engine:get-duration', async (_event, engineId: string) => {
    try {
      return { success: true, durationMs: getEngine(engineId).durationMs }
    } catch {
      return { success: true, durationMs: 0 }
    }
  })

  ipcMain.handle('audio-engine:set-volume', async (_event, engineId: string, volume: number) => {
    try {
      state.volume = Number.isFinite(volume) ? Math.max(0, Math.min(4, volume)) : 1
      applyVolume(getEngine(engineId))
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('audio-engine:get-volume', async (_event, engineId: string) => {
    try {
      return { success: true, volume: getEngine(engineId).native.getVolume() }
    } catch {
      return { success: true, volume: state.volume }
    }
  })

  ipcMain.handle(
    'audio-engine:set-loop-mode',
    async (_event, _engineId: string, mode: LoopMode) => {
      state.loopMode = mode
      return { success: true }
    }
  )

  ipcMain.handle('audio-engine:get-loop-mode', async () => {
    return { success: true, mode: state.loopMode }
  })

  ipcMain.handle('audio-engine:get-position', async (_event, engineId: string) => {
    try {
      return { success: true, position: getEngine(engineId).native.getPosition() }
    } catch {
      return { success: true, position: 0 }
    }
  })

  ipcMain.handle('audio-engine:is-playing', async (_event, engineId: string) => {
    try {
      return { success: true, isPlaying: getEngine(engineId).native.isPlaying() }
    } catch {
      return { success: true, isPlaying: false }
    }
  })

  ipcMain.handle('audio-engine:get-state', async (_event, engineId: string) => {
    try {
      const playing = getEngine(engineId).native.isPlaying()
      return { success: true, state: playing ? 'playing' : 'idle' }
    } catch {
      return { success: false, state: 'idle' }
    }
  })

  // === EQ ===

  ipcMain.handle(
    'audio-engine:set-eq-enabled',
    async (_event, engineId: string, enabled: boolean) => {
      state.eqEnabled = enabled
      applyEq(getEngine(engineId))
      return { success: true }
    }
  )

  ipcMain.handle('audio-engine:is-eq-enabled', async () => {
    return { success: true, enabled: state.eqEnabled }
  })

  ipcMain.handle(
    'audio-engine:set-eq-band',
    async (_event, engineId: string, bandIndex: number, settings: Partial<EqBandState>) => {
      const band = eqBands[bandIndex]
      if (!band) return { success: false, error: `EQ 频段 ${bandIndex} 不存在` }
      if (typeof settings.frequency === 'number') band.frequency = settings.frequency
      if (typeof settings.preGain === 'number') band.preGain = settings.preGain
      if (typeof settings.postGain === 'number') band.postGain = settings.postGain
      if (typeof settings.preQ === 'number') band.preQ = settings.preQ
      if (typeof settings.postQ === 'number') band.postQ = settings.postQ
      if (settings.bandType) band.bandType = settings.bandType
      applyEq(getEngine(engineId))
      return { success: true }
    }
  )

  ipcMain.handle(
    'audio-engine:get-eq-band',
    async (_event, _engineId: string, bandIndex: number) => {
      return { success: true, band: eqBands[bandIndex] ?? null }
    }
  )

  ipcMain.handle('audio-engine:get-eq-bands', async () => {
    return { success: true, bands: eqBands.map((b) => ({ ...b })) }
  })

  ipcMain.handle('audio-engine:set-eq-gains', async (_event, engineId: string, gains: number[]) => {
    gains.forEach((g, i) => {
      if (eqBands[i] && Number.isFinite(g)) eqBands[i].postGain = g
    })
    applyEq(getEngine(engineId))
    return { success: true }
  })

  // === 压缩器 ===

  ipcMain.handle(
    'audio-engine:set-compressor-enabled',
    async (_event, engineId: string, enabled: boolean) => {
      state.compressorEnabled = enabled
      applyCompressor(getEngine(engineId))
      return { success: true }
    }
  )

  ipcMain.handle('audio-engine:is-compressor-enabled', async () => {
    return { success: true, enabled: state.compressorEnabled }
  })

  ipcMain.handle(
    'audio-engine:set-compressor',
    async (_event, engineId: string, params: Partial<CompressorState>) => {
      state.compressor = { ...state.compressor, ...params }
      applyCompressor(getEngine(engineId))
      return { success: true }
    }
  )

  ipcMain.handle('audio-engine:get-compressor', async () => {
    return { success: true, params: { ...state.compressor } }
  })

  ipcMain.handle('audio-engine:get-compressor-gain-reduction', async (_event, engineId) => {
    try {
      return {
        success: true,
        gainReduction: getEngine(engineId).native.getCompressorGainReduction()
      }
    } catch {
      return { success: true, gainReduction: 0 }
    }
  })

  // === 限制器 ===

  ipcMain.handle(
    'audio-engine:set-limiter-enabled',
    async (_event, engineId: string, enabled: boolean) => {
      state.limiterEnabled = enabled
      applyLimiter(getEngine(engineId))
      return { success: true }
    }
  )

  ipcMain.handle('audio-engine:is-limiter-enabled', async () => {
    return { success: true, enabled: state.limiterEnabled }
  })

  ipcMain.handle(
    'audio-engine:set-limiter',
    async (_event, engineId: string, params: Partial<LimiterState>) => {
      state.limiter = { ...state.limiter, ...params }
      applyLimiter(getEngine(engineId))
      return { success: true }
    }
  )

  ipcMain.handle('audio-engine:get-limiter', async () => {
    return { success: true, params: { ...state.limiter } }
  })

  ipcMain.handle('audio-engine:get-limiter-gain-reduction', async (_event, engineId) => {
    try {
      return { success: true, gainReduction: getEngine(engineId).native.getLimiterGainReduction() }
    } catch {
      return { success: true, gainReduction: 0 }
    }
  })

  // === 等响度 ===

  ipcMain.handle(
    'audio-engine:set-loudness',
    async (_event, engineId: string, params: Record<string, unknown>) => {
      state.loudness = { ...state.loudness, ...params }
      applyLoudness(getEngine(engineId))
      return { success: true }
    }
  )

  ipcMain.handle('audio-engine:get-loudness', async () => {
    return { success: true, params: { ...state.loudness } }
  })

  ipcMain.handle(
    'audio-engine:set-loudness-enabled',
    async (_event, engineId: string, enabled: boolean) => {
      state.loudnessEnabled = enabled
      applyLoudness(getEngine(engineId))
      return { success: true }
    }
  )

  ipcMain.handle('audio-engine:is-loudness-enabled', async () => {
    return { success: true, enabled: state.loudnessEnabled }
  })

  // === 低频增压（缺失基频；原生侧在混音后、DSP 链前生效） ===

  ipcMain.handle(
    'audio-engine:set-virtual-bass',
    async (
      _event,
      engineId: string,
      params: { enabled?: boolean; wetGain?: number; gamma?: number; sigma?: number }
    ) => {
      try {
        const entry = getEngine(engineId)
        entry.native.setVirtualBass(
          !!params?.enabled,
          Number(params?.wetGain ?? 0),
          Number(params?.gamma ?? 1),
          Number(params?.sigma ?? 0)
        )
        return { success: true }
      } catch (error) {
        return { success: false, error: String(error) }
      }
    }
  )

  // === FFT 频谱订阅（引用计数，多个订阅方互不干扰） ===

  ipcMain.on('audio-engine:set-fft-callback', (event, engineId: string) => {
    const entry = engines.get(engineId)
    if (!entry) return

    entry.fftRefCount += 1
    const sender = event.sender
    entry.native.setFftCallback((err: Error | null, bins?: number[]) => {
      if (err || !bins) return
      if (!sender.isDestroyed()) sender.send('audio-engine:fft-data', bins)
    })

    sender.once('destroyed', () => {
      entry.fftRefCount = 0
      try {
        entry.native.setFftCallback(null)
      } catch {
        // 引擎已销毁
      }
    })
  })

  ipcMain.on('audio-engine:remove-fft-callback', (_event, engineId: string) => {
    const entry = engines.get(engineId)
    if (!entry) return
    entry.fftRefCount = Math.max(0, entry.fftRefCount - 1)
    if (entry.fftRefCount === 0) {
      try {
        entry.native.setFftCallback(null)
      } catch {
        // 引擎可能已销毁
      }
    }
  })

  // === 系统音量（只读） ===

  ipcMain.handle('system:get-volume', async () => {
    try {
      const native = getNative()
      if (typeof native.getSystemVolume !== 'function') {
        return { success: false, error: 'getSystemVolume 不可用', volume: null }
      }
      return { success: true, volume: native.getSystemVolume() }
    } catch (error) {
      return { success: false, error: String(error), volume: null }
    }
  })

  // === 生命周期 ===

  ipcMain.on(
    'audio-engine:emergency-stop-all',
    (event, options?: EmergencyStopOptions | boolean) => {
      const opts: EmergencyStopOptions =
        typeof options === 'boolean' ? { destroy: options } : (options ?? { destroy: true })
      emergencyStopAll(event.sender, opts)
    }
  )

  ipcMain.handle('audio-engine:reset', async (_event, engineId: string) => {
    try {
      const entry = getEngine(engineId)
      entry.native.stop()
      entry.playing = false
      stopProgress(entry)
      return { success: true }
    } catch (error) {
      return { success: false, error: String(error) }
    }
  })

  ipcMain.handle('audio-engine:get-version', async () => {
    try {
      const native = getNative()
      const info = native.getVersion?.() ?? { version: '0.0.0', engine: 'wasapi-v2' }
      // 渲染层只认 { major, minor, patch }
      const [major = 0, minor = 0, patch = 0] = String(info?.version ?? '0.0.0')
        .split('.')
        .map((n) => parseInt(n, 10) || 0)
      return {
        success: true,
        version: { major, minor, patch, engine: info?.engine ?? 'wasapi-v2' }
      }
    } catch (error) {
      return {
        success: false,
        error: String(error),
        version: { major: 0, minor: 0, patch: 0 }
      }
    }
  })

  console.log('[AudioEngine] IPC handlers 已注册（WASAPI v2）')
}

export default {
  createAudioEngine,
  destroyAudioEngine,
  destroyAllEngines,
  registerAudioEngineHandlers
}
