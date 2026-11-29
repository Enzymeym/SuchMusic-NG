import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'

// 音频引擎配置接口
interface AudioEngineConfig {
  sampleRate?: number
  bufferSize?: number
  channels?: number
  enableEq?: boolean
  enableCompressor?: boolean
  enableLimiter?: boolean
  enableLoudness?: boolean
}

// 轨道信息接口
interface TrackInfo {
  durationMs: number
  sampleRate: number
  channels: number
  format: string
}

// 系统媒体控制状态接口
interface MediaControlStatus {
  title?: string
  artist?: string
  album?: string
  cover?: string // data: | http(s): | 本地文件路径 | blob:(渲染层先转 data:)
  durationMs?: number
  playing: boolean
  positionMs?: number
}

// 系统媒体控制命令类型
type MediaControlCommand =
  'play' | 'pause' | 'toggle' | 'next' | 'prev' | 'stop' | 'seek' | 'seekRelative' | 'setVolume'

// EQ 频段设置接口
interface EqBandSettings {
  frequency: number
  preGain: number
  postGain: number
  preQ: number
  postQ: number
  bandType: 'lowShelf' | 'highShelf' | 'peaking' | 'notch'
}

// 压缩器参数接口
interface CompressorParams {
  thresholdDb: number
  ratio: number
  attackMs: number
  releaseMs: number
  kneeDb: number
}

// 限制器参数接口
interface LimiterParams {
  ceilingDb: number
  releaseMs: number
}

// 等响度参数接口
interface LoudnessParams {
  enabled: boolean
  compensation: number
  referenceLoudness: number
  direction: 'low' | 'high' | 'both'
}

// 循环模式类型
type LoopMode = 'none' | 'one' | 'all'

// 引擎状态类型
type EngineState = 'idle' | 'loading' | 'playing' | 'paused' | 'stopped'

// 版本信息接口
interface VersionInfo {
  major: number
  minor: number
  patch: number
}

// 引擎管理器 - 管理引擎实例 ID
class AudioEngineManager {
  private currentEngineId: string | null = null

  /** 正在进行的创建请求（并发调用共享同一个 Promise，避免创建出多个引擎） */
  private creating: Promise<{ success: boolean; engineId?: string; error?: string }> | null = null

  /**
   * 自动创建引擎时使用的默认配置
   * 与 useAudioEngine.initialize() 保持一致：EQ / 压缩器关闭（CPU 开销大），
   * 限制器保留防削波。
   */
  private static readonly DEFAULT_CONFIG: AudioEngineConfig = {
    sampleRate: 44100,
    bufferSize: 512,
    channels: 2,
    enableEq: false,
    enableCompressor: false,
    enableLimiter: true,
    enableLoudness: false
  }

  async create(
    config?: AudioEngineConfig
  ): Promise<{ success: boolean; engineId?: string; error?: string }> {
    // 已创建则复用，避免重复创建导致主进程留下孤儿引擎
    if (this.currentEngineId) {
      return { success: true, engineId: this.currentEngineId }
    }
    // 并发创建（如两个音效面板同时初始化）共享同一个请求
    if (this.creating) return this.creating

    const pending = this.doCreate(config)
    this.creating = pending
    try {
      return await pending
    } finally {
      this.creating = null
    }
  }

  private async doCreate(
    config?: AudioEngineConfig
  ): Promise<{ success: boolean; engineId?: string; error?: string }> {
    const result = await ipcRenderer.invoke('audio-engine:create', config)
    if (result.success) {
      this.currentEngineId = result.engineId
      return { success: true, engineId: result.engineId }
    }
    return { success: false, error: result.error }
  }

  getEngineId(): string | null {
    return this.currentEngineId
  }

  async destroy(): Promise<boolean> {
    if (!this.currentEngineId) return false
    const result = await ipcRenderer.invoke('audio-engine:destroy', this.currentEngineId)
    if (result.success) {
      this.currentEngineId = null
    }
    return result.success
  }

  /**
   * 获取可用的引擎 ID，未初始化时自动创建。
   *
   * 历史实现直接抛错「音频引擎未初始化，请先调用 create()」：应用启动时
   * PlayerBar 恢复上次歌曲的 load 往往早于音效面板的 initialize（或引擎被
   * destroy 过），于是首次播放必然弹出该错误。播放类接口本身都是异步的，
   * 这里改为按需创建即可自愈，创建失败时再抛出真实原因。
   */
  private async ensureEngineId(): Promise<string> {
    if (this.currentEngineId) return this.currentEngineId

    const result = await this.create(AudioEngineManager.DEFAULT_CONFIG)
    if (result.success && result.engineId) return result.engineId

    throw new Error(`音频引擎初始化失败: ${result.error || '未知错误'}`)
  }

  // === 播放控制 ===

  async load(
    filePath: string
  ): Promise<{ success: boolean; trackInfo?: TrackInfo; error?: string }> {
    return ipcRenderer.invoke('audio-engine:load', await this.ensureEngineId(), filePath)
  }

  async play(): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:play', await this.ensureEngineId())
  }

  async pause(): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:pause', await this.ensureEngineId())
  }

  async stop(): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:stop', await this.ensureEngineId())
  }

  async seek(positionMs: number): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:seek', await this.ensureEngineId(), positionMs)
  }

  async seekAndPlay(positionMs: number): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:seek-and-play', await this.ensureEngineId(), positionMs)
  }

  async setVolume(volume: number): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:set-volume', await this.ensureEngineId(), volume)
  }

  // === 智能过渡（原生双槽交叉淡化） / 变速 / 时长 ===

  async prepareNext(
    filePath: string,
    offsetMs = 0,
    stretchRatio = 1,
    pitchScale = 1,
    stretchHeadSec = 10
  ): Promise<{ success: boolean; trackInfo?: TrackInfo; error?: string }> {
    return ipcRenderer.invoke(
      'audio-engine:prepare-next',
      await this.ensureEngineId(),
      filePath,
      offsetMs,
      stretchRatio,
      pitchScale,
      stretchHeadSec
    )
  }

  async beginCrossfade(
    durationMs: number,
    startDelayMs = 0,
    equalPower = true,
    bassSwap = true
  ): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke(
      'audio-engine:begin-crossfade',
      await this.ensureEngineId(),
      durationMs,
      startDelayMs,
      equalPower,
      bassSwap
    )
  }

  async cancelCrossfade(): Promise<{ success: boolean }> {
    return ipcRenderer.invoke('audio-engine:cancel-crossfade', await this.ensureEngineId())
  }

  async setPlaybackRate(rate: number): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:set-playback-rate', await this.ensureEngineId(), rate)
  }

  async getPlaybackRate(): Promise<number> {
    const result = await ipcRenderer.invoke(
      'audio-engine:get-playback-rate',
      await this.ensureEngineId()
    )
    return result.rate ?? 1
  }

  async getDuration(): Promise<number> {
    const result = await ipcRenderer.invoke(
      'audio-engine:get-duration',
      await this.ensureEngineId()
    )
    return result.durationMs ?? 0
  }

  async getVolume(): Promise<number> {
    const result = await ipcRenderer.invoke('audio-engine:get-volume', await this.ensureEngineId())
    return result.volume ?? 1.0
  }

  async setLoopMode(mode: LoopMode): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:set-loop-mode', await this.ensureEngineId(), mode)
  }

  async getLoopMode(): Promise<LoopMode> {
    const result = await ipcRenderer.invoke(
      'audio-engine:get-loop-mode',
      await this.ensureEngineId()
    )
    return result.mode ?? 'none'
  }

  async getPosition(): Promise<number> {
    const result = await ipcRenderer.invoke(
      'audio-engine:get-position',
      await this.ensureEngineId()
    )
    return result.position ?? 0
  }

  /**
   * 获取当前播放位置（毫秒）
   * @returns 当前播放位置（毫秒）
   */
  async getPositionMs(): Promise<number> {
    return this.getPosition()
  }

  async isPlaying(): Promise<boolean> {
    const result = await ipcRenderer.invoke('audio-engine:is-playing', await this.ensureEngineId())
    return result.isPlaying ?? false
  }

  async getState(): Promise<EngineState> {
    const result = await ipcRenderer.invoke('audio-engine:get-state', await this.ensureEngineId())
    return result.state ?? 'idle'
  }

  // === EQ 控制 ===

  async setEqEnabled(enabled: boolean): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:set-eq-enabled', await this.ensureEngineId(), enabled)
  }

  async isEqEnabled(): Promise<boolean> {
    const result = await ipcRenderer.invoke(
      'audio-engine:is-eq-enabled',
      await this.ensureEngineId()
    )
    return result.enabled ?? true
  }

  async setEqBand(
    bandIndex: number,
    settings: Partial<EqBandSettings>
  ): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke(
      'audio-engine:set-eq-band',
      await this.ensureEngineId(),
      bandIndex,
      settings
    )
  }

  async getEqBand(bandIndex: number): Promise<EqBandSettings | null> {
    const result = await ipcRenderer.invoke(
      'audio-engine:get-eq-band',
      await this.ensureEngineId(),
      bandIndex
    )
    return result.band ?? null
  }

  async getEqBands(): Promise<EqBandSettings[]> {
    const result = await ipcRenderer.invoke(
      'audio-engine:get-eq-bands',
      await this.ensureEngineId()
    )
    return result.bands ?? []
  }

  async setEqGains(gains: number[]): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:set-eq-gains', await this.ensureEngineId(), gains)
  }

  // === 压缩器控制 ===

  async setCompressorEnabled(enabled: boolean): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke(
      'audio-engine:set-compressor-enabled',
      await this.ensureEngineId(),
      enabled
    )
  }

  async isCompressorEnabled(): Promise<boolean> {
    const result = await ipcRenderer.invoke(
      'audio-engine:is-compressor-enabled',
      await this.ensureEngineId()
    )
    return result.enabled ?? true
  }

  async setCompressor(params: CompressorParams): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:set-compressor', await this.ensureEngineId(), params)
  }

  async getCompressor(): Promise<CompressorParams> {
    const result = await ipcRenderer.invoke(
      'audio-engine:get-compressor',
      await this.ensureEngineId()
    )
    return result.params ?? { thresholdDb: -24, ratio: 4, attackMs: 10, releaseMs: 100, kneeDb: 6 }
  }

  async getCompressorGainReduction(): Promise<number> {
    const result = await ipcRenderer.invoke(
      'audio-engine:get-compressor-gain-reduction',
      await this.ensureEngineId()
    )
    return result.gainReduction ?? 0
  }

  // === 限制器控制 ===

  async setLimiterEnabled(enabled: boolean): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke(
      'audio-engine:set-limiter-enabled',
      await this.ensureEngineId(),
      enabled
    )
  }

  async isLimiterEnabled(): Promise<boolean> {
    const result = await ipcRenderer.invoke(
      'audio-engine:is-limiter-enabled',
      await this.ensureEngineId()
    )
    return result.enabled ?? true
  }

  async setLimiter(params: LimiterParams): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:set-limiter', await this.ensureEngineId(), params)
  }

  async getLimiter(): Promise<LimiterParams> {
    const result = await ipcRenderer.invoke('audio-engine:get-limiter', await this.ensureEngineId())
    return result.params ?? { ceilingDb: -0.3, releaseMs: 50 }
  }

  async getLimiterGainReduction(): Promise<number> {
    const result = await ipcRenderer.invoke(
      'audio-engine:get-limiter-gain-reduction',
      await this.ensureEngineId()
    )
    return result.gainReduction ?? 0
  }

  // === 等响度控制 ===

  async setLoudness(params: LoudnessParams): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:set-loudness', await this.ensureEngineId(), params)
  }

  async getLoudness(): Promise<LoudnessParams> {
    const result = await ipcRenderer.invoke(
      'audio-engine:get-loudness',
      await this.ensureEngineId()
    )
    return (
      result.params ?? {
        enabled: false,
        compensation: 1.0,
        referenceLoudness: -20,
        direction: 'both'
      }
    )
  }

  async setLoudnessEnabled(enabled: boolean): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke(
      'audio-engine:set-loudness-enabled',
      await this.ensureEngineId(),
      enabled
    )
  }

  async isLoudnessEnabled(): Promise<boolean> {
    const result = await ipcRenderer.invoke(
      'audio-engine:is-loudness-enabled',
      await this.ensureEngineId()
    )
    return result.enabled ?? false
  }

  // === 低频增压（virtual bass）===

  async setVirtualBass(params: {
    enabled: boolean
    wetGain: number
    gamma: number
    sigma: number
  }): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:set-virtual-bass', await this.ensureEngineId(), params)
  }

  // === 生命周期 ===

  /**
   * 读取原始音频文件 Buffer（用于 Web Audio 浏览器原生解码）
   * @param filePath 文件路径
   * @returns 文件原始 Buffer
   */
  async readAudioFile(filePath: string): Promise<{
    success: boolean
    data?: Uint8Array
    error?: string
  }> {
    return ipcRenderer.invoke('audio-engine:read-audio-file', filePath)
  }

  async reset(): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke('audio-engine:reset', await this.ensureEngineId())
  }

  static async getVersion(): Promise<VersionInfo> {
    const result = await ipcRenderer.invoke('audio-engine:get-version')
    return result.version ?? { major: 0, minor: 0, patch: 0 }
  }
}

const audioEngineManager = new AudioEngineManager()

/**
 * 深拷贝成「可结构化克隆」的纯数据。
 *
 * 渲染层传进来的对象可能是 Vue 的响应式 Proxy（例如搜索结果是 `ref([])` 的元素，
 * 读 `song.trackRef` 拿到的是嵌套 Proxy）。这类对象经 contextBridge / ipcRenderer
 * 传给主进程时会直接抛 `An object could not be cloned.`，调用方只能看到一条
 * 莫名其妙的报错。主进程也无法使用函数、Symbol 等不可克隆成员，统一在这里剥掉。
 */
function toCloneable<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T
  if (Array.isArray(value)) return value.map((item) => toCloneable(item, seen)) as unknown as T
  if (seen.has(value as object)) return undefined as unknown as T
  seen.add(value as object)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>)) {
    const v = (value as Record<string, unknown>)[key]
    if (typeof v === 'function' || typeof v === 'symbol') continue
    out[key] = toCloneable(v, seen)
  }
  return out as T
}

/** 在回调函数上挂 channel → 包装函数 的映射，供 on/off 精确移除监听器 */
const IPC_WRAPPER_REGISTRY = '__audioEngineIpcWrappers'

function getIpcRegistry(callback: (...args: any[]) => void): Map<string, (...args: any[]) => void> {
  const holder = callback as unknown as Record<string, Map<string, (...args: any[]) => void>>
  if (!holder[IPC_WRAPPER_REGISTRY]) {
    holder[IPC_WRAPPER_REGISTRY] = new Map()
  }
  return holder[IPC_WRAPPER_REGISTRY]
}

/** audioEngine 允许订阅的通道白名单 */
const AUDIO_ENGINE_CHANNELS = [
  'audio-engine:ended',
  'audio-engine:error',
  'audio-engine:progress',
  'audio-engine:stateChange',
  'audio-engine:crossfade-complete'
]

function audioEngineOn(channel: string, callback: (...args: any[]) => void): void {
  if (!AUDIO_ENGINE_CHANNELS.includes(channel)) return
  // 包装函数按 channel 缓存在 callback 上，否则 off() 用原 callback 永远删不掉监听器
  // （ipcRenderer.removeListener 按函数引用匹配），会导致每次重挂载累积一个监听。
  const registry = getIpcRegistry(callback)
  const prev = registry.get(channel)
  if (prev) ipcRenderer.removeListener(channel, prev)
  const wrapper = (_event: any, ...args: any[]) => callback(...args)
  registry.set(channel, wrapper)
  ipcRenderer.on(channel, wrapper)
}

function audioEngineOff(channel: string, callback: (...args: any[]) => void): void {
  const registry = getIpcRegistry(callback)
  const wrapper = registry.get(channel)
  if (wrapper) {
    ipcRenderer.removeListener(channel, wrapper)
    registry.delete(channel)
    return
  }
  // 兼容直接传入真实监听器（非 audioEngineOn 注册）的调用
  ipcRenderer.removeListener(channel, callback)
}

/** 订阅播放进度推送，返回取消订阅函数 */
function subscribeProgress(
  callback: (payload: { engineId: string; position: number }) => void
): () => void {
  audioEngineOn('audio-engine:progress', callback as (...args: any[]) => void)
  return () => audioEngineOff('audio-engine:progress', callback as (...args: any[]) => void)
}

const api = {
  rustAudio: audioEngineManager,

  /** 内存监控：获取主进程内存统计报告 */
  memory: {
    getReport: () => ipcRenderer.invoke('memory:get-report')
  },

  /**
   * 本地曲库。数据源是主进程 SQLite，渲染层只做展示与搜索。
   * 订阅方法统一返回 unsubscribe 闭包，避免组件重挂载时监听器累积。
   */
  library: {
    bootstrap: () => ipcRenderer.invoke('library:bootstrap'),
    scan: (roots?: string[]) => ipcRenderer.invoke('library:scan', roots),
    cancelScan: () => ipcRenderer.invoke('library:scan-cancel'),
    folderTracks: (folderId: number, options?: Record<string, unknown>) =>
      ipcRenderer.invoke('library:folder-tracks', folderId, toCloneable(options)),
    folderChildren: (parentPath: string) =>
      ipcRenderer.invoke('library:folder-children', parentPath),
    updateFolder: (folderId: number, patch: Record<string, unknown>) =>
      ipcRenderer.invoke('library:folder-update', folderId, toCloneable(patch)),
    reloadTracks: (filePaths: string[]) => ipcRenderer.invoke('library:reload-tracks', filePaths),
    reveal: (filePath: string) => ipcRenderer.invoke('library:reveal', filePath),
    onScanProgress: (callback: (progress: unknown) => void): (() => void) => {
      const wrapper = (_event: unknown, payload: unknown): void => callback(payload)
      ipcRenderer.on('library:scan-progress', wrapper)
      return () => ipcRenderer.removeListener('library:scan-progress', wrapper)
    },
    onScanDone: (callback: (event: unknown) => void): (() => void) => {
      const wrapper = (_event: unknown, payload: unknown): void => callback(payload)
      ipcRenderer.on('library:scan-done', wrapper)
      return () => ipcRenderer.removeListener('library:scan-done', wrapper)
    }
  },

  /**
   * 专辑过渡分析（一键分析）：主进程 utilityProcess 解码 + 评分，结果存 library_meta。
   * 订阅方法同样返回 unsubscribe 闭包。
   */
  albumTransition: {
    analyze: (payload: Record<string, unknown>) =>
      ipcRenderer.invoke('album-transition:analyze', toCloneable(payload)),
    cancel: () => ipcRenderer.invoke('album-transition:cancel'),
    get: (albumKey: string) => ipcRenderer.invoke('album-transition:get', albumKey),
    clear: (albumKey: string) => ipcRenderer.invoke('album-transition:clear', albumKey),
    onProgress: (callback: (progress: unknown) => void): (() => void) => {
      const wrapper = (_event: unknown, payload: unknown): void => callback(payload)
      ipcRenderer.on('album-transition:progress', wrapper)
      return () => ipcRenderer.removeListener('album-transition:progress', wrapper)
    },
    onDone: (callback: (event: unknown) => void): (() => void) => {
      const wrapper = (_event: unknown, payload: unknown): void => callback(payload)
      ipcRenderer.on('album-transition:done', wrapper)
      return () => ipcRenderer.removeListener('album-transition:done', wrapper)
    }
  },

  audioEngine: {
    create: (config?: AudioEngineConfig) => audioEngineManager.create(config),
    destroy: () => audioEngineManager.destroy(),
    getEngineId: () => audioEngineManager.getEngineId(),
    load: (filePath: string) => audioEngineManager.load(filePath),
    play: () => audioEngineManager.play(),
    pause: () => audioEngineManager.pause(),
    stop: () => audioEngineManager.stop(),
    seek: (positionMs: number) => audioEngineManager.seek(positionMs),
    seekAndPlay: (positionMs: number) => audioEngineManager.seekAndPlay(positionMs),
    setVolume: (volume: number) => audioEngineManager.setVolume(volume),
    getVolume: () => audioEngineManager.getVolume(),
    setLoopMode: (mode: LoopMode) => audioEngineManager.setLoopMode(mode),
    getLoopMode: () => audioEngineManager.getLoopMode(),
    getPosition: () => audioEngineManager.getPosition(),
    isPlaying: () => audioEngineManager.isPlaying(),
    getState: () => audioEngineManager.getState(),

    setEqEnabled: (enabled: boolean) => audioEngineManager.setEqEnabled(enabled),
    isEqEnabled: () => audioEngineManager.isEqEnabled(),
    setEqBand: (bandIndex: number, settings: Partial<EqBandSettings>) =>
      audioEngineManager.setEqBand(bandIndex, settings),
    getEqBand: (bandIndex: number) => audioEngineManager.getEqBand(bandIndex),
    getEqBands: () => audioEngineManager.getEqBands(),
    setEqGains: (gains: number[]) => audioEngineManager.setEqGains(gains),

    setCompressorEnabled: (enabled: boolean) => audioEngineManager.setCompressorEnabled(enabled),
    isCompressorEnabled: () => audioEngineManager.isCompressorEnabled(),
    setCompressor: (params: CompressorParams) => audioEngineManager.setCompressor(params),
    getCompressor: () => audioEngineManager.getCompressor(),
    getCompressorGainReduction: () => audioEngineManager.getCompressorGainReduction(),

    setLimiterEnabled: (enabled: boolean) => audioEngineManager.setLimiterEnabled(enabled),
    isLimiterEnabled: () => audioEngineManager.isLimiterEnabled(),
    setLimiter: (params: LimiterParams) => audioEngineManager.setLimiter(params),
    getLimiter: () => audioEngineManager.getLimiter(),
    getLimiterGainReduction: () => audioEngineManager.getLimiterGainReduction(),

    setLoudness: (params: LoudnessParams) => audioEngineManager.setLoudness(params),
    getLoudness: () => audioEngineManager.getLoudness(),
    setLoudnessEnabled: (enabled: boolean) => audioEngineManager.setLoudnessEnabled(enabled),
    isLoudnessEnabled: () => audioEngineManager.isLoudnessEnabled(),

    setVirtualBass: (params: { enabled: boolean; wetGain: number; gamma: number; sigma: number }) =>
      audioEngineManager.setVirtualBass(params),

    /** 读取 Windows 系统主音量（0~1，只读）；不支持/失败时 volume 为 null */
    getSystemVolume: () => ipcRenderer.invoke('system:get-volume'),

    reset: () => audioEngineManager.reset(),

    readAudioFile: (filePath: string) => audioEngineManager.readAudioFile(filePath),

    // === 智能过渡 / 变速 ===
    prepareNext: (
      filePath: string,
      offsetMs = 0,
      stretchRatio = 1,
      pitchScale = 1,
      stretchHeadSec = 10
    ) => audioEngineManager.prepareNext(filePath, offsetMs, stretchRatio, pitchScale, stretchHeadSec),
    beginCrossfade: (durationMs: number, startDelayMs = 0, equalPower = true, bassSwap = true) =>
      audioEngineManager.beginCrossfade(durationMs, startDelayMs, equalPower, bassSwap),
    cancelCrossfade: () => audioEngineManager.cancelCrossfade(),
    setPlaybackRate: (rate: number) => audioEngineManager.setPlaybackRate(rate),
    getPlaybackRate: () => audioEngineManager.getPlaybackRate(),
    getDuration: () => audioEngineManager.getDuration(),

    /** 交叉淡化收尾（原生侧已切到下一曲），返回取消订阅函数 */
    onCrossfadeComplete: (callback: () => void): (() => void) => {
      const fn = callback as (...args: any[]) => void
      audioEngineOn('audio-engine:crossfade-complete', fn)
      return () => audioEngineOff('audio-engine:crossfade-complete', fn)
    },

    /** 同步输出配置（模式 / 设备变更时由设置页调用） */
    setOutputConfig: (config: {
      mode: 'webaudio' | 'wasapi-shared' | 'wasapi-exclusive'
      deviceId?: string
    }) => ipcRenderer.invoke('audio-engine:set-output-config', config),

    /** 枚举 WASAPI 输出设备（v2 原生直接枚举，无需创建引擎） */
    enumerateDevices: () => ipcRenderer.invoke('audio-engine:enumerate-devices'),

    /** 探测设备是否可用（真实打开一次设备后立即关闭） */
    probe: (config?: {
      mode?: 'webaudio' | 'wasapi-shared' | 'wasapi-exclusive'
      deviceId?: string
    }) => ipcRenderer.invoke('audio-engine:probe', config),

    on: audioEngineOn,
    off: audioEngineOff,
    /** 订阅播放进度推送（主进程 250ms 一次），返回取消订阅函数 */
    onProgress: subscribeProgress,

    getGainReductions: async () => {
      const [compressorGR, limiterGR] = await Promise.all([
        audioEngineManager.getCompressorGainReduction().catch(() => 0),
        audioEngineManager.getLimiterGainReduction().catch(() => 0)
      ])
      return { compressorGR, limiterGR }
    },

    getVersion: () => AudioEngineManager.getVersion(),

    setFftCallback: (callback: (spectrum: number[]) => void) => {
      const engineId = audioEngineManager.getEngineId()
      if (!engineId) return () => {}

      let lastFftTime = 0
      const FFT_THROTTLE_MS = 60 // 约 16fps，平衡流畅度与性能

      const handler = (_event: any, spectrum: number[]) => {
        const now = Date.now()
        if (now - lastFftTime < FFT_THROTTLE_MS) return
        lastFftTime = now
        callback(spectrum)
      }
      ipcRenderer.on('audio-engine:fft-data', handler)
      ipcRenderer.send('audio-engine:set-fft-callback', engineId)

      return () => {
        ipcRenderer.removeListener('audio-engine:fft-data', handler)
        // 通知主进程停止从 Rust 引擎推送 FFT 数据
        ipcRenderer.send('audio-engine:remove-fft-callback', engineId)
      }
    }
  },

  // 网易云音乐（搜索 / 播放地址 / 热搜 / 账号登录）
  netease: {
    search: (keywords: string, offset = 0, limit = 30) =>
      ipcRenderer.invoke('netease:search', keywords, offset, limit),
    songUrl: (ids: number[], quality?: string, refresh?: boolean) =>
      ipcRenderer.invoke('netease:song-url', ids, quality, refresh),
    hotSearch: () => ipcRenderer.invoke('netease:hot-search'),
    suggest: (keywords: string) => ipcRenderer.invoke('netease:suggest', keywords),
    loginQr: () => ipcRenderer.invoke('netease:login-qr'),
    loginQrCheck: (unikey: string) => ipcRenderer.invoke('netease:login-qr-check', unikey),
    loginStatus: () => ipcRenderer.invoke('netease:login-status'),
    switchAccount: (userId: string) => ipcRenderer.invoke('netease:switch-account', userId),
    logout: (userId?: string) => ipcRenderer.invoke('netease:logout', userId),
    playlistDetail: (id: number) => ipcRenderer.invoke('netease:playlist-detail', id),
    playlistTracks: (id: number) => ipcRenderer.invoke('netease:playlist-tracks', id),
    userPlaylists: () => ipcRenderer.invoke('netease:user-playlists'),
    dailySongs: () => ipcRenderer.invoke('netease:daily-songs'),
    recommendPlaylists: (limit = 12) => ipcRenderer.invoke('netease:recommend-playlists', limit),
    artistDetail: (id: number) => ipcRenderer.invoke('netease:artist-detail', id),
    artistSongs: (id: number, offset = 0, limit = 200) =>
      ipcRenderer.invoke('netease:artist-songs', id, offset, limit),
    artistAlbums: (id: number, offset = 0, limit = 100) =>
      ipcRenderer.invoke('netease:artist-albums', id, offset, limit),
    albumTracks: (id: number) => ipcRenderer.invoke('netease:album-tracks', id),
    newSongs: (limit = 12) => ipcRenderer.invoke('netease:new-songs', limit),
    toplists: (limit = 6) => ipcRenderer.invoke('netease:toplists', limit),
    topArtists: (limit = 12) => ipcRenderer.invoke('netease:top-artists', limit)
  },

  // 在线音频缓存（缓存目录管理 / 统计 / 清理）
  cache: {
    getInfo: () => ipcRenderer.invoke('audio:get-cache-info'),
    setDir: (dir: string) => ipcRenderer.invoke('audio:set-cache-dir', dir),
    clear: () => ipcRenderer.invoke('audio:clear-cache')
  },

  // 系统媒体控制（三端通用：Windows SMTC / macOS Now Playing / Linux MPRIS）
  mediaControl: {
    update: (status: MediaControlStatus) => ipcRenderer.send('media-control:update', status),
    getStatus: () => ipcRenderer.invoke('media-control:get-status'),
    onCommand: (cb) => {
      const handler = (_event: any, payload: { command: MediaControlCommand; value?: number }) =>
        cb(payload)
      // 保存包装后的 handler 引用，供 offCommand 精确移除对应监听器
      ;(cb as any)._mediaControlHandler = handler
      ipcRenderer.on('media-control:command', handler)
    },
    offCommand: (cb) => {
      ipcRenderer.removeListener('media-control:command', (cb as any)._mediaControlHandler || cb)
    }
  },

  updater: {
    /**
     * 检查更新
     * @param channel 更新通道，'stable' 或 'beta'
     * @returns 更新检查结果
     */
    check: (channel: 'stable' | 'beta') => ipcRenderer.invoke('update:check', channel),
    /**
     * 下载更新包
     * @param url 更新包下载链接
     * @returns 下载结果
     */
    download: (url: string) => ipcRenderer.invoke('update:download', url),
    /**
     * 安装更新
     * @param filePath 更新包本地路径（可选）
     * @returns 安装结果
     */
    install: (filePath?: string) => ipcRenderer.invoke('update:install', filePath),
    /**
     * 获取当前应用版本号
     * @returns 当前版本号
     */
    getCurrentVersion: () => ipcRenderer.invoke('update:getCurrentVersion'),
    /**
     * 清理下载的更新包
     * @returns 清理结果
     */
    cleanup: () => ipcRenderer.invoke('update:cleanup'),
    /**
     * 监听下载进度
     * @param callback 进度回调函数
     */
    onProgress: (
      callback: (progress: {
        downloaded: number
        total: number
        percent: number
        speed: number
      }) => void
    ) => {
      const wrapper = (
        _event: any,
        progress: { downloaded: number; total: number; percent: number; speed: number }
      ) => callback(progress)
      ;(callback as any).__updateProgressWrapper = wrapper
      ipcRenderer.on('update:progress', wrapper)
    },
    /**
     * 移除下载进度监听
     * @param callback 进度回调函数
     */
    offProgress: (
      callback: (progress: {
        downloaded: number
        total: number
        percent: number
        speed: number
      }) => void
    ) => {
      const wrapper = (callback as any).__updateProgressWrapper
      if (wrapper) {
        ipcRenderer.removeListener('update:progress', wrapper)
      }
    }
  },

  // ========== 插件系统（v2） ==========
  plugins: {
    /** 已安装的插件列表 */
    list: () => ipcRenderer.invoke('plugin:list'),
    /** 选择插件文件（只弹文件选择框，不安装） */
    selectFile: () => ipcRenderer.invoke('plugin:select-file'),
    /** 仅解析插件头（安装前预览） */
    inspect: (filePath: string) => ipcRenderer.invoke('plugin:inspect', filePath),
    /** 安装 / 更新 v2 插件 */
    install: (filePath: string) => ipcRenderer.invoke('plugin:install', filePath),
    /** 统一导入：自动识别 v2 / 洛雪 / 澜音 */
    importFile: (filePath: string) => ipcRenderer.invoke('plugin:import', filePath),
    /** 移除插件 */
    remove: (pluginId: string) => ipcRenderer.invoke('plugin:remove', pluginId),
    /** 启用 / 停用 */
    setEnabled: (pluginId: string, enabled: boolean) =>
      ipcRenderer.invoke('plugin:set-enabled', pluginId, enabled),
    /** 重新加载（改完脚本后重跑） */
    reload: (pluginId: string) => ipcRenderer.invoke('plugin:reload', pluginId),
    /** 通过 @updateUrl 检查更新 */
    checkUpdate: (pluginId: string) => ipcRenderer.invoke('plugin:check-update', pluginId),
    /** 读取声明式设置（schema + 当前值） */
    getSettings: (pluginId: string) => ipcRenderer.invoke('plugin:get-settings', pluginId),
    /** 写入一项设置 */
    setSetting: (pluginId: string, key: string, value: any) =>
      ipcRenderer.invoke('plugin:set-setting', pluginId, key, value),
    /** 读取插件日志 */
    getLogs: (pluginId: string, limit?: number) =>
      ipcRenderer.invoke('plugin:logs', pluginId, limit),
    /** 清空插件日志 */
    clearLogs: (pluginId: string) => ipcRenderer.invoke('plugin:clear-logs', pluginId),

    // ========== 事件监听 ==========
    /** 监听插件通知 */
    onNotice: (callback: (data: any) => void) => {
      const handler = (_event: any, data: any) => callback(data)
      ipcRenderer.on('plugin:notice', handler)
      return () => {
        ipcRenderer.removeListener('plugin:notice', handler)
      }
    },
    /** 监听插件日志（全局，供主进程 console 镜像） */
    onLog: (callback: (level: string, ...args: any[]) => void) => {
      const handler = (_event: any, level: string, ...args: any[]) => callback(level, ...args)
      ipcRenderer.on('plugin:log', handler)
      return () => {
        ipcRenderer.removeListener('plugin:log', handler)
      }
    },
    /** 监听批量敏感操作确认请求 */
    onBatchConfirmRequest: (callback: (request: any) => void) => {
      const handler = (_event: any, request: any) => callback(request)
      ipcRenderer.on('plugin:request-batch-confirm', handler)
      return () => {
        ipcRenderer.removeListener('plugin:request-batch-confirm', handler)
      }
    },
    /** 响应批量敏感操作确认 */
    respondBatchConfirm: (response: {
      requestId: string
      confirmed: boolean
      rejectedOpIds?: string[]
      skipSession: boolean
    }) => ipcRenderer.invoke('plugin:batch-confirm-response', response),

    // ========== 歌单操作 ==========
    /** 监听歌单操作请求 */
    onPlaylistOp: (callback: (request: any) => void) => {
      const handler = (_event: any, request: any) => callback(request)
      ipcRenderer.on('plugin:playlist-op', handler)
      return () => {
        ipcRenderer.removeListener('plugin:playlist-op', handler)
      }
    },
    /** 响应歌单操作 */
    respondPlaylistOp: (response: any) =>
      ipcRenderer.invoke('plugin:playlist-op-response', response)
  },

  // ========== 音源插件（洛雪 LX v2 / 澜音 Ceru v2） ==========
  sources: {
    /** 列出已加载的音源插件 */
    list: () => ipcRenderer.invoke('source:list'),
    /** 选择插件文件 */
    selectFile: () => ipcRenderer.invoke('source:select-file'),
    /** 仅解析元信息（校验） */
    inspect: (filePath: string) => ipcRenderer.invoke('source:inspect', filePath),
    /** 加载插件 */
    load: (filePath: string) => ipcRenderer.invoke('source:load', filePath),
    /** 移除插件 */
    remove: (pluginId: string) => ipcRenderer.invoke('source:remove', pluginId),
    /** 启用 / 停用 */
    setEnabled: (pluginId: string, enabled: boolean) =>
      ipcRenderer.invoke('source:set-enabled', pluginId, enabled),
    /** 单插件偏好：启用的音乐源 / 首选音质 */
    setPreferences: (
      pluginId: string,
      patch: { sources?: string[] | null; quality?: string | null }
    ) => ipcRenderer.invoke('source:set-preferences', pluginId, toCloneable(patch)),
    /** 可搜索来源目录（v2 插件的 musicSearch 源 + 澜音 provider） */
    listSources: () => ipcRenderer.invoke('source:list-sources'),
    /** 搜索（统一入口，按 key 路由到对应插件生态） */
    search: (req: any) => ipcRenderer.invoke('source:search', toCloneable(req)),
    /** 解析播放地址 */
    resolveUrl: (req: any) => ipcRenderer.invoke('source:resolve-url', toCloneable(req)),
    /** 获取歌词 */
    lyric: (req: any) => ipcRenderer.invoke('source:lyric', toCloneable(req)),
    /** 获取封面 */
    pic: (req: any) => ipcRenderer.invoke('source:pic', toCloneable(req)),
    /** 歌单：类目（仅澜音） */
    playlistCategories: (pluginId: string) =>
      ipcRenderer.invoke('source:playlist-categories', pluginId),
    /** 歌单：搜索（仅澜音） */
    playlistSearch: (req: any) => ipcRenderer.invoke('source:playlist-search', toCloneable(req)),
    /** 歌单：列表（仅澜音） */
    playlistList: (req: any) => ipcRenderer.invoke('source:playlist-list', toCloneable(req)),
    /** 歌单：曲目明细（仅澜音） */
    playlistGet: (req: any) => ipcRenderer.invoke('source:playlist-get', toCloneable(req)),
    /** QQ 音乐搜索（vkeys API） */
    qqSearch: (query: string, limit = 30, offset = 0) =>
      ipcRenderer.invoke('source:qq-search', { query, limit, offset }),

    /** 监听音源插件通知 */
    onNotice: (callback: (data: any) => void) => {
      const handler = (_event: any, data: any) => callback(data)
      ipcRenderer.on('source:notice', handler)
      return () => {
        ipcRenderer.removeListener('source:notice', handler)
      }
    }
  }
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  ;(window as any).electron = electronAPI
  ;(window as any).api = api
}
