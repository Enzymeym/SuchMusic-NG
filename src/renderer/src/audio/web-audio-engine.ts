/**
 * Web Audio API 音频输出引擎
 *
 * 使用浏览器内置 AudioContext 进行音频播放，作为跨平台音频输出后端。
 * 与 WASAPI 不同，此引擎直接在渲染进程运行，无需主进程桥接。
 *
 * 数据流：
 *   browser decodeAudioData → AudioBuffer → AudioBufferSourceNode
 *     → 子增益（gainA/gainB，交叉淡化） → masterGain（用户音量）
 *     → (optional) WebAudioDspChain → 系统输出
 *
 * 双音源结构（Automix 智能过渡）：
 *   sourceA/gainA = 当前曲，sourceB/gainB = 下一曲
 *   通过 AudioParam 精确时间调度实现交叉淡化，sourceB 完成后提升为当前源
 */

import { WebAudioDspChain } from './web-audio-dsp'
import { buildEqualPowerCurves, buildLinearCurves, type FadeCurves } from '../../../shared/audio/transition-dsp'

/** 低频避让（bass swap）高通频率下限（Hz）：约等于全通 */
const BASS_SWAP_HP_MIN = 20
/** 低频避让（bass swap）高通频率上限（Hz）：淡出期把低频基本移除，避免两轨低频叠加 */
const BASS_SWAP_HP_MAX = 250
/** 交叉淡化曲线分段数：用折线逼近等功率曲线（等功率为曲线，需多点拟合） */
const FADE_CURVE_SEGMENTS = 64
/**
 * 交叉淡化重叠区预留的峰值余量（幅度系数）。
 *
 * 等功率曲线满足 cos²+sin²=1（功率恒定），但两轨在 50% 处各自的幅度都是 0.707，
 * 若两轨内容相关（同类素材、同相低频、都被母带压到 0 dBFS 附近），叠加幅度可达
 * 1.414（+3 dB）→ 超过满刻度被硬削波，听感就是"过渡时爆音/失真"。
 * 这里在中点把双轨幅度按该系数收一点，使最坏叠加不超过 1.0；曲线形状用
 * sin⁴ 收窄，让这点衰减只集中在重叠区中部，两端（单一曲目独奏）仍是 1.0，
 * 不会让整段过渡变小。置为 1 可恢复"纯等功率"的旧行为。
 */
const CROSSFADE_HEADROOM = Math.SQRT1_2

/** 交叉淡化选项 */
export interface CrossfadeOptions {
  /** 淡变曲线类型（默认等功率） */
  curve?: 'equalPower' | 'linear'
  /** 是否启用低频避让 bass swap（默认启用） */
  bassSwap?: boolean
}

export class WebAudioOutputEngine {
  private audioContext: AudioContext | null = null

  // ====== 双音源结构 ======
  /** 当前曲音源 */
  private sourceA: AudioBufferSourceNode | null = null
  /** 下一曲音源（交叉淡化用） */
  private sourceB: AudioBufferSourceNode | null = null
  /** 用户音量节点（DSP 链/输出的入口），替代原 gainNode 语义 */
  private masterGain: GainNode | null = null
  /**
   * 最近一次设定的用户音量。
   *
   * GainNode 可能晚于音量设置才创建（AudioContext 懒初始化，例如交叉淡化预解码
   * 先建上下文），此时 setVolume 无处可写。记住该值并在每次新建 GainNode 时套用，
   * 否则新上下文一律从 1.0 起播 —— 表现为「音量条是 30%，一开声却是满音量」。
   */
  private masterVolume = 1
  /** 当前曲子增益（交叉淡化用），初始 1 */
  private gainA: GainNode | null = null
  /** 下一曲子增益（交叉淡化用），初始 1 */
  private gainB: GainNode | null = null
  /** 当前曲低频避让高通滤波（bass swap），默认 20Hz 全通 */
  private filterA: BiquadFilterNode | null = null
  /** 下一曲低频避让高通滤波（bass swap） */
  private filterB: BiquadFilterNode | null = null
  /** 交叉淡化实际起播时刻（context.currentTime 基准）；用于延迟排程期间的位置换算 */
  private crossfadeStartAt = 0
  /** 交叉淡化预计结束时刻（context.currentTime 基准）；用于「起播前收尾」时重排兜底 */
  private crossfadeEndAt = 0
  /** 交叉淡化下一曲起始偏移（秒） */
  private crossfadeOffsetSec = 0

  private audioBuffer: AudioBuffer | null = null
  /** 下一曲解码缓冲（Automix 预加载，不打断当前播放） */
  private nextBuffer: AudioBuffer | null = null

  /** Web Audio DSP 处理链（懒初始化） */
  dspChain: WebAudioDspChain | null = null

  // ====== 音频可视化 ======

  private analyserNode: AnalyserNode | null = null

  /** attachDspChain 幂等标记：当前已接线的 DSP 链与输出端 */
  private dspAttachTarget: WebAudioDspChain | null = null
  private dspAttachDest: AudioNode | null = null

  // ====== 动态 EQ 分析 tap（pre-EQ，高分辨率） ======
  /**
   * 专用频谱分析节点：从 masterGain 引出（DSP 链之前），不接 destination。
   * fftSize=2048（bin 宽 ~21.5Hz @44.1k），保证 32/64/125Hz 低频段有足够分辨率
   * —— 可视化用的 analyserNode（fftSize=256，bin 宽 ~172Hz）低频完全糊掉。
   * pre-EQ 取样可避免"自己提升自己"的反馈回路。
   */
  private analysisTap: AnalyserNode | null = null
  private analysisTapBuffer: Float32Array<ArrayBuffer> | null = null
  /** 分析 tap 的静音输出端（保证 AnalyserNode 被渲染线程驱动） */
  private analysisTapSink: GainNode | null = null

  /** 确保 pre-EQ 分析 tap 存在并接到 masterGain（connect 对同一对是幂等的） */
  private ensureAnalysisTap(): void {
    if (!this.audioContext || !this.masterGain) return
    if (!this.analysisTap) {
      const tap = this.audioContext.createAnalyser()
      tap.fftSize = 2048
      tap.smoothingTimeConstant = 0.6
      this.analysisTap = tap
      this.analysisTapBuffer = new Float32Array(tap.frequencyBinCount)
      // AnalyserNode 必须位于"有输出"的支路上才会被渲染线程驱动；
      // 串一个 0 增益 GainNode 到 destination，保证有数据且完全静音。
      const silent = this.audioContext.createGain()
      silent.gain.value = 0
      tap.connect(silent)
      silent.connect(this.audioContext.destination)
      this.analysisTapSink = silent
    }
    // doPlay / attachDspChain 会调用 masterGain.disconnect() 清掉全部输出，
    // 这里每次重连保证 tap 始终在线（幂等，无副作用）
    try {
      this.masterGain.connect(this.analysisTap)
    } catch {
      /* ignore */
    }
  }

  /** 当前 AudioContext 采样率（Hz）；未创建时返回 44100 */
  get outputSampleRate(): number {
    return this.audioContext?.sampleRate || 44100
  }

  /**
   * 读取 pre-EQ 频谱（dB 域，Float32Array，frequencyBinCount 长度）。
   * 供动态 EQ 实时分析使用；上下文未就绪返回 null。
   */
  readAnalysisSpectrumDb(): Float32Array | null {
    if (!this.audioContext || !this.masterGain) return null
    this.ensureAnalysisTap()
    if (!this.analysisTap || !this.analysisTapBuffer) return null
    this.analysisTap.getFloatFrequencyData(this.analysisTapBuffer)
    return this.analysisTapBuffer
  }

  private fftCallbacks: Array<(spectrum: number[]) => void> = []
  private timeDomainCallbacks: Array<(data: Float32Array) => void> = []
  private timeDomainBuffer: Float32Array<ArrayBuffer> | null = null
  private fftRafId: number | null = null

  /**
   * 注册 FFT 频谱数据回调（Web Audio 模式）
   * 通过 AnalyserNode 获取实时频谱，RAF 轮询
   *
   * @param callback 接收归一化频谱数据 [0, 1]，128 bins
   * @returns 取消注册函数
   */
  onFftData(callback: (spectrum: number[]) => void): () => void {
    this.fftCallbacks.push(callback)
    if (this.fftCallbacks.length === 1) {
      this.ensureAnalyserNode()
      this.startFftLoop()
    }
    return () => {
      this.fftCallbacks = this.fftCallbacks.filter((cb) => cb !== callback)
      if (this.fftCallbacks.length === 0 && this.timeDomainCallbacks.length === 0) {
        this.stopFftLoop()
      }
    }
  }

  /**
   * 注册实时时域帧数据回调（Web Audio 模式）
   * 与 onFftData 共享同一个 RAF 循环，每次 tick 同时读取频谱与时域数据
   *
   * @param callback 接收 Float32Array 时域采样（fftSize=256 时 256 个采样，快照语义，共享实例）
   * @returns 取消注册函数
   */
  onTimeDomainData(callback: (data: Float32Array) => void): () => void {
    this.timeDomainCallbacks.push(callback)
    if (this.timeDomainCallbacks.length === 1) {
      this.ensureAnalyserNode()
      this.startFftLoop()
    }
    return () => {
      this.timeDomainCallbacks = this.timeDomainCallbacks.filter((cb) => cb !== callback)
      if (this.fftCallbacks.length === 0 && this.timeDomainCallbacks.length === 0) {
        this.stopFftLoop()
      }
    }
  }

  /** 确保 AnalyserNode 已插入音频链路 */
  private ensureAnalyserNode(): void {
    if (this.analyserNode || !this.audioContext || !this.masterGain) return

    const analyser = this.audioContext.createAnalyser()
    analyser.fftSize = 256
    analyser.smoothingTimeConstant = 0.8

    // 插入到 masterGain 和 destination 之间，建立持久连接避免每次 doPlay 重复 connect
    this.analyserNode = analyser
    this.analyserNode.connect(this.audioContext.destination)
    this.timeDomainBuffer = new Float32Array(analyser.fftSize)
  }

  /**
   * 音频上下文就绪后，若已有注册的 FFT/时域回调则补建 AnalyserNode 并启动读取循环。
   *
   * 解决时序问题：onFftData/onTimeDomainData 可能在 audioContext 创建之前被注册
   * （如 TransitionController.init 在 PlayerBar.onMounted 中调用，此时尚未加载歌曲），
   * 此时 ensureAnalyserNode 因 audioContext 为空而跳过，startFftLoop 也因 analyserNode
   * 为空而立即退出。之后歌曲加载创建 audioContext，但无人再次调用初始化，
   * 导致回调永远不触发。本方法在 audioContext 创建后被调用，弥补这一缺口。
   */
  private restoreAnalyserIfNeeded(): void {
    if (this.fftCallbacks.length === 0 && this.timeDomainCallbacks.length === 0) return
    this.ensureAnalyserNode()
    if (this.analyserNode && this.fftRafId === null) {
      this.startFftLoop()
    }
  }

  /** 启动 RAF 频谱/时域读取循环 */
  private startFftLoop(): void {
    if (this.fftRafId !== null) return // 防止重复启动
    const buffer = new Uint8Array(128)
    const normalized = new Array<number>(128)
    // 限帧：AnalyserNode 的数据在 ~30fps 下已足够可视化，
    // 无需跟随 60fps 的 rAF，省掉一半的 getByteFrequencyData + 归一化
    const FRAME_INTERVAL_MS = 33
    let lastReadAt = 0
    const tick = (now: number) => {
      if (
        !this.analyserNode ||
        (this.fftCallbacks.length === 0 && this.timeDomainCallbacks.length === 0)
      ) {
        this.fftRafId = null
        return
      }
      // 窗口隐藏时跳过读取（播放继续，只是不再算可视化）
      if (!document.hidden && now - lastReadAt >= FRAME_INTERVAL_MS) {
        lastReadAt = now
        // FFT 频谱数据（喂给 onFftData 回调）
        if (this.fftCallbacks.length > 0) {
          this.analyserNode.getByteFrequencyData(buffer)
          for (let i = 0; i < 128; i++) {
            normalized[i] = buffer[i] / 255
          }
          for (const cb of this.fftCallbacks) {
            cb(normalized)
          }
        }
        // 实时时域帧数据（喂给 onTimeDomainData 回调）
        if (this.timeDomainCallbacks.length > 0 && this.timeDomainBuffer) {
          this.analyserNode.getFloatTimeDomainData(this.timeDomainBuffer)
          for (const cb of this.timeDomainCallbacks) {
            cb(this.timeDomainBuffer)
          }
        }
      }
      this.fftRafId = requestAnimationFrame(tick)
    }
    this.fftRafId = requestAnimationFrame(tick)
  }

  /** 停止 RAF 频谱读取循环 */
  private stopFftLoop(): void {
    if (this.fftRafId !== null) {
      cancelAnimationFrame(this.fftRafId)
      this.fftRafId = null
    }
  }

  private _isPlaying = false
  private _isPaused = false
  private _pausedOffset = 0 // 暂停时的播放位置（秒）
  /** 进行中的 suspend Promise：快速 pause→play 时 play 需先等待其完成，避免竞态 */
  private _pendingSuspend: Promise<void> | null = null
  private _startTime = 0 // context.currentTime 记录
  private _sampleRate = 44100
  private _channels = 2
  private _duration = 0 // 音频总时长（秒）

  private onEndedCallback: (() => void) | null = null

  // ====== 交叉淡化状态 ======

  private _isCrossfading = false
  private onCrossfadeCompleteRef: (() => void) | null = null
  /** 兜底定时器：防止 sourceA 异常未触发 onended 导致卡死 */
  private crossfadeFallbackTimer: number | null = null

  // ====== 初始化与销毁 ======

  /**
   * 初始化 AudioContext 和 GainNode
   * @param sampleRate 采样率（Hz）
   * @param channels 声道数
   */
  init(sampleRate: number, channels: number): void {
    this.dispose()

    const AudioContextClass = (window as any).AudioContext || (window as any).webkitAudioContext
    const ctx = new AudioContextClass({ sampleRate })
    const gain = ctx.createGain()
    // 套用已记录的用户音量（而非固定 1.0），避免新建上下文把音量重置为满
    gain.gain.value = this.masterVolume
    // 注意：masterGain 的输出连接统一由 doPlay/attachDspChain 路由，
    // 这里不再直连 destination，避免与后续 analyser/DSP 链路形成多路并联（重音根因）
    this.audioContext = ctx
    this.masterGain = gain

    this._sampleRate = sampleRate
    this._channels = channels

    this.restoreAnalyserIfNeeded()
  }

  /**
   * 加载 PCM 数据并创建 AudioBuffer
   * @param pcmData f32 交错 PCM 数据
   * @param sampleRate 采样率
   * @param channels 声道数
   */
  loadPcm(pcmData: Float32Array, sampleRate: number, channels: number): boolean {
    if (!this.audioContext || !this.masterGain) {
      return false
    }

    this.stop()

    // 显式释放旧 AudioBuffer
    this.audioBuffer = null

    this._sampleRate = sampleRate
    this._channels = channels

    const sampleCount = Math.floor(pcmData.length / channels)
    this.audioBuffer = this.audioContext.createBuffer(channels, sampleCount, sampleRate)
    this._duration = sampleCount / sampleRate

    // 交错 PCM → 分离声道
    if (channels === 1) {
      this.audioBuffer.copyToChannel(pcmData as Float32Array<ArrayBuffer>, 0)
    } else {
      // 多声道：直接写入 AudioBuffer 的声道 buffer，避免中间数组分配
      const channelBufs: Float32Array[] = []
      for (let ch = 0; ch < channels; ch++) {
        channelBufs.push(this.audioBuffer.getChannelData(ch))
      }
      for (let i = 0; i < sampleCount; i++) {
        for (let ch = 0; ch < channels; ch++) {
          channelBufs[ch][i] = pcmData[i * channels + ch]
        }
      }
    }

    return true
  }

  /**
   * 从原始音频文件 Buffer 加载（使用浏览器原生解码器）
   * MP3/FLAC/OGG/WAV 等常见格式均支持，无需 Rust 端解码
   * 首次调用自动创建 AudioContext
   * @param buffer 原始音频文件 Buffer
   * @returns Promise，解析成功返回 true
   */
  async loadFromArrayBuffer(buffer: ArrayBuffer): Promise<boolean> {
    let ctx = this.audioContext
    let gain = this.masterGain

    // 自动初始化（首次调用时创建 AudioContext + GainNode）
    if (!ctx) {
      const AudioContextClass = (window as any).AudioContext || (window as any).webkitAudioContext
      ctx = new AudioContextClass() as AudioContext
      gain = ctx.createGain()
      gain.gain.value = this.masterVolume
      this.audioContext = ctx
      this.masterGain = gain
      this.restoreAnalyserIfNeeded()
    }

    // 确保 AudioContext 处于运行状态（某些环境可能自动挂起）
    if (ctx.state === 'suspended') {
      await ctx.resume()
    }

    this.stop()

    // 显式释放旧 AudioBuffer（大块 PCM 数据 ~84MB/首），
    // 避免 decodeAudioData 异步解码期间旧 buffer 仍占内存
    this.audioBuffer = null

    // 释放可能残留的预解码缓冲：本次为常规（非交叉淡化）加载，说明播放上下文已切换，
    // 旧的下一曲预加载缓冲不再需要，若不清理会长期驻留（~84MB/首）。
    this.nextBuffer = null

    try {
      this.audioBuffer = await ctx.decodeAudioData(buffer)
      this._sampleRate = this.audioBuffer.sampleRate
      this._channels = this.audioBuffer.numberOfChannels
      this._duration = this.audioBuffer.duration
      return true
    } catch (err) {
      console.error('[WebAudioEngine] decodeAudioData 失败:', err)
      return false
    }
  }

  /**
   * 解码下一曲（Automix 预加载），不打断当前播放、不影响 sourceA
   * 首次调用自动创建 AudioContext（参考 loadFromArrayBuffer 的自动初始化逻辑）
   * @param buffer 原始音频文件 Buffer
   * @returns 解码成功与否
   */
  async loadNextFromArrayBuffer(buffer: ArrayBuffer): Promise<boolean> {
    // 交叉淡化进行中：nextBuffer 此刻正是"在飞的下一曲"，覆盖它会让
    // finalizeCrossfade 把错误的缓冲提升为当前曲（听感上是串曲/错歌）。
    if (this._isCrossfading) {
      console.warn('[WebAudioEngine] 交叉淡化进行中，忽略新的下一曲预解码')
      return false
    }

    let ctx = this.audioContext

    // 自动初始化（首次调用时创建 AudioContext + GainNode）
    if (!ctx) {
      const AudioContextClass = (window as any).AudioContext || (window as any).webkitAudioContext
      ctx = new AudioContextClass() as AudioContext
      const gain = ctx.createGain()
      gain.gain.value = this.masterVolume
      this.audioContext = ctx
      this.masterGain = gain
      this.restoreAnalyserIfNeeded()
    }

    // 确保 AudioContext 处于运行状态（某些环境可能自动挂起）
    if (ctx.state === 'suspended') {
      await ctx.resume()
    }

    try {
      const decoded = await ctx.decodeAudioData(buffer)
      // 解码期间可能已经开始了一次交叉淡化：此时 nextBuffer 已被占用，
      // 直接丢弃本次解码结果，交由下一轮预解码重新准备。
      if (this._isCrossfading) {
        console.warn('[WebAudioEngine] 解码期间进入交叉淡化，丢弃本次预解码结果')
        return false
      }
      this.nextBuffer = decoded
      return true
    } catch (err) {
      console.error('[WebAudioEngine] decodeAudioData 失败 (loadNext):', err)
      this.nextBuffer = null
      return false
    }
  }

  /**
   * 释放资源
   */
  dispose(): void {
    this.stop()
    this.stopFftLoop()
    if (this.dspChain) {
      this.dspChain.dispose()
      this.dspChain = null
    }
    if (this.analyserNode) {
      this.analyserNode.disconnect()
      this.analyserNode = null
    }
    if (this.analysisTap) {
      try {
        this.analysisTap.disconnect()
      } catch {
        /* ignore */
      }
      this.analysisTap = null
      this.analysisTapBuffer = null
    }
    if (this.analysisTapSink) {
      try {
        this.analysisTapSink.disconnect()
      } catch {
        /* ignore */
      }
      this.analysisTapSink = null
    }
    if (this.audioContext) {
      this.audioContext.close().catch((err) => {
        console.warn('[WebAudioEngine] AudioContext close failed:', err)
      })
      this.audioContext = null
    }
    this.masterGain = null
    this.gainA = null
    this.gainB = null
    this.filterA = null
    this.filterB = null
    this.crossfadeStartAt = 0
    this.crossfadeOffsetSec = 0
    this.crossfadeEndAt = 0
    this.audioBuffer = null
    this.nextBuffer = null
    // 注意：不要在这里清空 onCrossfadeCompleteRef。它属于上层控制器的逻辑订阅，
    // 不是 AudioContext 资源；切换输出模式 / HMR 重建上下文时若顺手清掉，
    // 控制器（只在挂载时 init 一次）将永远收不到交叉淡化完成通知，
    // player.isTransitioning 会卡在 true。注销只由 TransitionController.dispose 负责。
    this._isPlaying = false
    this._isPaused = false
  }

  /**
   * 将 DSP 链立即接入输出链路（播放中打开音效面板时实时生效）。
   * 若 AudioContext 尚未就绪，仅记录引用，待 doPlay 时统一路由。
   */
  attachDspChain(chain: WebAudioDspChain): void {
    this.dspChain = chain
    if (this.audioContext && this.masterGain) {
      const finalDest = this.analyserNode ?? this.audioContext.destination
      // 幂等保护：动态 EQ 每拍都会走 ensureDspChain → attachDspChain，
      // 若无条件 disconnect/connect，会每秒数十次反复断线重连（爆音风险，
      // 且会把 pre-EQ 分析 tap 一起摘掉）。同一链 + 同一输出端时直接返回。
      if (this.dspAttachTarget === chain && this.dspAttachDest === finalDest) return
      // 断开 masterGain 全部旧输出，确保仅保留唯一输出路径
      try {
        this.masterGain.disconnect()
      } catch {
        /* 忽略 */
      }
      chain.connect(this.masterGain, finalDest)
      this.dspAttachTarget = chain
      this.dspAttachDest = finalDest
    }
  }

  // ====== 播放控制 ======

  /**
   * 开始/恢复播放
   * @param offsetSeconds 从指定秒数开始播放（用于 seek），默认 0
   * @returns 是否成功进入播放状态
   */
  async play(offsetSeconds: number = 0): Promise<boolean> {
    if (!this.audioContext || !this.audioBuffer || !this.masterGain) {
      return false
    }

    // 等待上一次 suspend 完成，避免快速 pause→play 时 AudioContext 被冻结（外部媒体控制栏续播竞态）
    if (this._pendingSuspend) {
      await this._pendingSuspend.catch(() => {})
      this._pendingSuspend = null
    }

    // 确保 AudioContext 运行 — 即使 resume 失败也要尝试播放（start 会在挂起的 context 上排队）
    if (this.audioContext.state === 'suspended') {
      try {
        await this.audioContext.resume()
      } catch (err) {
        console.warn('[WebAudioEngine] AudioContext resume failed, attempting playback:', err)
      }
    }

    this.doPlay(offsetSeconds)
    return true
  }

  /** 实际执行播放的内部方法 */
  private doPlay(offsetSeconds: number): void {
    if (!this.audioContext || !this.audioBuffer || !this.masterGain) return

    // 停止当前 playback（如果有）
    this.stopSourceNode()

    // 防御性：若仍处于交叉淡化（正常流程下 play 前应已打断），先清理
    if (this._isCrossfading) {
      this.interruptCrossfade()
    }

    const ctx = this.audioContext

    // 确保子增益 + 低频避让滤波存在（懒创建；AudioNode.connect 对同一输出/输入对是幂等的）
    if (!this.gainA) {
      this.gainA = ctx.createGain()
      this.gainA.gain.value = 1.0
      this.gainA.connect(this.masterGain)
    }
    if (!this.filterA) {
      this.filterA = ctx.createBiquadFilter()
      this.filterA.type = 'highpass'
      this.filterA.frequency.value = BASS_SWAP_HP_MIN
      this.filterA.Q.value = 0.707
      this.filterA.connect(this.gainA)
    }

    this.sourceA = ctx.createBufferSource()
    this.sourceA.buffer = this.audioBuffer

    // 连接链路：sourceA -> filterA(bass swap) -> gainA -> masterGain -> [可选 DSP 链] -> [可选 AnalyserNode] -> destination
    // 用户音量（masterGain）放在 DSP 链之前，让限制器/软限幅器捕获 boost 后的峰值
    this.sourceA.connect(this.filterA)

    // 单一路径路由：先断开 masterGain 的全部旧输出（可能残留 init 遗留的 destination 直连），
    // 避免干/湿双路并联导致的「重音」及「EQ 被干声掩盖听不出效果」
    try {
      this.masterGain.disconnect()
    } catch {
      /* 忽略 */
    }

    // AnalyserNode 已在 ensureAnalyserNode 中建立到 destination 的持久连接
    const finalDest = this.analyserNode ?? ctx.destination

    if (this.dspChain) {
      // DSP 链的 connect() 已优化为复用内部节点，仅在首次时构建
      // 此处仅重新连线 masterGain → DSP 链 → finalDest
      this.dspChain.connect(this.masterGain, finalDest)
      // 记下已接线状态，避免后续 attachDspChain 重复断线重连
      this.dspAttachTarget = this.dspChain
      this.dspAttachDest = finalDest
    } else {
      this.masterGain.connect(finalDest)
      this.dspAttachTarget = null
      this.dspAttachDest = null
    }

    const now = ctx.currentTime
    // 复位子增益与低频避让滤波（清掉可能残留的自动化）
    try {
      this.gainA.gain.cancelScheduledValues(now)
    } catch {
      /* 忽略 */
    }
    this.gainA.gain.value = 1.0
    if (this.filterA) {
      try {
        this.filterA.frequency.cancelScheduledValues(now)
      } catch {
        /* 忽略 */
      }
      this.filterA.frequency.value = BASS_SWAP_HP_MIN
    }

    const offset = this._pausedOffset > 0 ? this._pausedOffset : offsetSeconds
    this._pausedOffset = 0

    this.attachSourceEndedHandler(this.sourceA)

    this.sourceA.start(0, offset)
    this._startTime = ctx.currentTime - offset
    this._isPlaying = true
    this._isPaused = false
  }

  /**
   * 暂停播放（保持 position）
   */
  pause(): void {
    if (!this.audioContext || !this._isPlaying) {
      return
    }

    // 先捕获播放位置再打断过渡：交叉淡化期间需按下一曲时间轴计算位置。
    // getPositionSeconds 依赖 _isPlaying=true 才会计算，若先置 false 将永远读到 _pausedOffset
    const pos = this.getPositionSeconds()

    // 若处于交叉淡化中，打断并清理（复位增益、停止 sourceB；下一曲已出声时切到其时间轴）
    this.interruptCrossfade()

    this._pausedOffset = Math.max(0, pos)
    this._isPaused = true
    this._isPlaying = false

    if (this.audioContext.state === 'running') {
      // 记录 suspend Promise，供 play() 在快速 pause→play 时先等待其完成
      this._pendingSuspend = this.audioContext.suspend().catch(() => {
        /* 忽略 suspend 失败 */
      })
    }
  }

  /**
   * 恢复播放
   */
  async resume(): Promise<boolean> {
    if (!this.audioContext || !this._isPaused) {
      return false
    }
    return this.play()
  }

  /**
   * 停止播放并重置
   */
  stop(): void {
    // 若处于交叉淡化中，先打断（复位增益、停止 sourceB、清空 nextBuffer）
    this.interruptCrossfade()
    this.stopSourceNode()
    this._isPlaying = false
    this._isPaused = false
    this._pausedOffset = 0
    this._pendingSuspend = null
    this._startTime = 0
  }

  /**
   * 跳转到指定位置
   * @param positionMs 目标位置（毫秒）
   */
  seek(positionMs: number): void {
    // 先打断交叉淡化：若下一曲已出声，这里会把播放上下文切到下一曲，
    // 之后按最终时间轴的时长钳制目标位置才正确（否则会拿上一曲的时长做上限）
    this.interruptCrossfade()
    const offsetSeconds = Math.max(0, Math.min(positionMs / 1000, this._duration))
    this.stopSourceNode()
    this._pausedOffset = offsetSeconds
    this._isPlaying = false
    this._isPaused = false
  }

  // ====== 音频控制 ======

  /**
   * 设置输出音量/增益
   * @param volume 音量增益（>= 0.0，可大于 1.0 用于增强）
   */
  setVolume(volume: number): void {
    // 记录最新值：GainNode 可能尚未创建（AudioContext 懒初始化），
    // 创建时会用 masterVolume 初始化，避免新上下文从满音量起播
    this.masterVolume = Number.isFinite(volume) ? Math.max(0, volume) : this.masterVolume
    if (this.masterGain) {
      this.masterGain.gain.value = this.masterVolume
    }
  }

  // ====== 交叉淡化（Automix 智能过渡） ======

  /**
   * 开始交叉淡化过渡到下一曲
   * 前置条件：正在播放（sourceA 活跃）且 nextBuffer 存在，否则返回 false
   *
   * 使用 AudioParam 精确时间调度（非 JS 定时器步进）：
   * - 淡变曲线为等功率（cos/sin）或线性，用折线（多点 linearRamp）逼近；
   * - 支持 startDelayMs 把过渡排程到未来某个精确音频时刻，消除「轮询粒度」带来的
   *   触发抖动（调用方在临近触发点时一次性排程，之后不再依赖轮询精度）；
   * - 可选低频避让（bass swap）：淡出曲低频先撤、淡入曲低频后进，避免两轨低频叠加。
   *
   * @param durationMs 交叉淡化时长（毫秒）
   * @param nextStartOffsetMs 下一曲起始偏移（毫秒），用于跳过前奏；默认 0（从头播放）
   * @param startDelayMs 延迟启动（毫秒）：0 = 立即；>0 = 排程到 ctx.currentTime + delay 起播
   * @param options 曲线类型与低频避让开关
   * @returns 是否成功启动
   */
  beginCrossfade(
    durationMs: number,
    nextStartOffsetMs: number = 0,
    startDelayMs: number = 0,
    options: CrossfadeOptions = {}
  ): boolean {
    if (!this.audioContext || !this.masterGain) return false
    if (!this._isPlaying || !this.sourceA) return false
    if (!this.nextBuffer) return false
    if (this._isCrossfading) return false

    const ctx = this.audioContext
    const now = ctx.currentTime
    const dur = Math.max(0, durationMs / 1000)
    const delay = Math.max(0, startDelayMs / 1000)
    const startAt = now + delay
    const endAt = startAt + dur

    // 下一曲起始偏移（跳过前奏），钳制在缓冲时长内
    const offsetSec = Math.max(
      0,
      Math.min(nextStartOffsetMs / 1000, Math.max(0, this.nextBuffer.duration - 0.01))
    )

    const curveType = options.curve ?? 'equalPower'
    const bassSwap = options.bassSwap ?? true
    const curves: FadeCurves =
      curveType === 'linear'
        ? buildLinearCurves(FADE_CURVE_SEGMENTS)
        : buildEqualPowerCurves(FADE_CURVE_SEGMENTS)

    // 等功率曲线在两轨内容相关时叠加幅度会超过满刻度（见 CROSSFADE_HEADROOM），
    // 这里把重叠区中部按余量收一点，避免过渡时被硬削波成爆音。
    // 线性曲线本身满足 fadeOut+fadeIn=1（幅度互补），不存在该问题，不做处理。
    if (curveType !== 'linear' && CROSSFADE_HEADROOM < 1) {
      const n = curves.fadeOut.length
      for (let i = 0; i < n; i++) {
        const t = n > 1 ? i / (n - 1) : 0
        const s = Math.sin(Math.PI * t)
        const trim = 1 - (1 - CROSSFADE_HEADROOM) * s * s * s * s
        curves.fadeOut[i] *= trim
        curves.fadeIn[i] *= trim
      }
    }

    // 确保 gainB / filterB 节点存在（懒创建；AudioNode.connect 对同一输出/输入对是幂等的）
    if (!this.gainB) {
      this.gainB = ctx.createGain()
      this.gainB.gain.value = 1.0
      this.gainB.connect(this.masterGain)
    }
    if (!this.filterB) {
      this.filterB = ctx.createBiquadFilter()
      this.filterB.type = 'highpass'
      this.filterB.frequency.value = BASS_SWAP_HP_MIN
      this.filterB.Q.value = 0.707
      this.filterB.connect(this.gainB)
    }

    // 创建并接线 sourceB（下一曲）：sourceB -> filterB(bass swap) -> gainB -> masterGain
    const srcB = ctx.createBufferSource()
    srcB.buffer = this.nextBuffer
    srcB.connect(this.filterB)
    this.sourceB = srcB

    try {
      // 淡变曲线：gainA 1→0，gainB 0→1
      if (this.gainA) {
        this.applyFadeCurve(this.gainA.gain, curves.fadeOut, now, startAt, dur)
      }
      this.applyFadeCurve(this.gainB.gain, curves.fadeIn, now, startAt, dur)

      // 低频避让（bass swap）：A 淡出期把低频快速切掉（20→250Hz）；
      // B 起播时高频进入（250Hz），到淡入结束回落全通（→20Hz），低频后进。
      if (bassSwap && this.filterA && this.filterB) {
        const midAt = startAt + dur * 0.5
        this.filterA.frequency.cancelScheduledValues(now)
        this.filterA.frequency.setValueAtTime(this.filterA.frequency.value, now)
        this.filterA.frequency.linearRampToValueAtTime(BASS_SWAP_HP_MAX, midAt)

        this.filterB.frequency.cancelScheduledValues(now)
        this.filterB.frequency.setValueAtTime(BASS_SWAP_HP_MAX, startAt)
        this.filterB.frequency.linearRampToValueAtTime(BASS_SWAP_HP_MIN, endAt)
      }

      // 记录交叉淡化实际起播/结束时刻与偏移：延迟窗口内位置仍报当前曲，起播后才切到下一曲时间轴
      this.crossfadeStartAt = startAt
      this.crossfadeEndAt = endAt
      this.crossfadeOffsetSec = offsetSec
      this._isCrossfading = true

      // 兜底：sourceA 异常未触发 onended 时强制收尾（finalizeCrossfade 幂等，可防重入）
      this.scheduleCrossfadeFallback((delay + dur) * 1000 + 200)

      srcB.start(startAt, offsetSec)
    } catch (err) {
      // 调度或启动失败：清理本次交叉淡化产生的状态，避免"UI 已切换但音频无过渡"的半损坏状态
      this._isCrossfading = false
      this.crossfadeStartAt = 0
      this.crossfadeEndAt = 0
      this.crossfadeOffsetSec = 0
      if (this.crossfadeFallbackTimer !== null) {
        clearTimeout(this.crossfadeFallbackTimer)
        this.crossfadeFallbackTimer = null
      }
      try {
        if (this.gainA) {
          this.gainA.gain.cancelScheduledValues(now)
          this.gainA.gain.value = 1.0
        }
        if (this.gainB) {
          this.gainB.gain.cancelScheduledValues(now)
          this.gainB.gain.value = 1.0
        }
        if (this.filterA) {
          this.filterA.frequency.cancelScheduledValues(now)
          this.filterA.frequency.value = BASS_SWAP_HP_MIN
        }
        if (this.filterB) {
          this.filterB.frequency.cancelScheduledValues(now)
          this.filterB.frequency.value = BASS_SWAP_HP_MIN
        }
      } catch {
        /* 忽略清理异常 */
      }
      try {
        srcB.onended = null
        srcB.stop()
      } catch {
        /* 可能未启动 */
      }
      srcB.disconnect()
      if (this.sourceB === srcB) this.sourceB = null
      return false
    }
    return true
  }

  /**
   * 用折线（多点 linearRampToValueAtTime）逼近淡变曲线。
   * 相比 setValueCurveAtTime，linearRamp 的取消语义（cancelScheduledValues 按 endTime）
   * 与既有实现一致，seek/pause 打断时不会残留未取消的曲线。
   * @param param 目标 AudioParam
   * @param curve 归一化曲线值（长度 ≥2）
   * @param now 当前 ctx 时刻（固定起点用）
   * @param startAt 曲线起点时刻
   * @param dur 曲线时长（秒）
   */
  private applyFadeCurve(
    param: AudioParam,
    curve: Float32Array,
    now: number,
    startAt: number,
    dur: number
  ): void {
    const n = curve.length
    if (n < 2) return
    param.cancelScheduledValues(now)
    // 起播前保持当前值，避免延迟窗口内沿用上一次的残留自动化
    if (startAt > now) param.setValueAtTime(param.value, now)
    // 起播时刻必须钉到曲线起点 curve[0]。
    // 旧实现只在 startAt > now 时才钉 curve[0]，于是 startDelayMs === 0（进度轮询
    // 正好跨过触发点）时，gainB 会从它的初始值 1.0 开始做第一段斜坡 —— 等于下一曲
    // 在起播瞬间以满音量爆出一小段（约 fadeMs/64，3 秒过渡约 47ms），并与仍在满音量
    // 淡出的当前曲叠加到 +6 dB，被硬削波，听感就是"非常严重的爆音"。
    param.setValueAtTime(curve[0], Math.max(now, startAt))
    for (let i = 1; i < n; i++) {
      const t = Math.max(now, startAt) + (dur * i) / (n - 1)
      param.linearRampToValueAtTime(curve[i], t)
    }
  }

  /**
   * 设置交叉淡化完成回调
   * 当 sourceB 提升为当前源（过渡完成）时触发
   * @param callback 回调函数
   */
  setOnCrossfadeComplete(callback: (() => void) | null): void {
    this.onCrossfadeCompleteRef = callback
  }

  /**
   * 是否正在交叉淡化过渡中
   */
  get isCrossfading(): boolean {
    return this._isCrossfading
  }

  /**
   * 是否已有解码好的下一曲（Automix 预加载）
   */
  get hasNextBuffer(): boolean {
    return this.nextBuffer !== null
  }

  /**
   * 已解码的下一曲 AudioBuffer（Automix 预加载，供 head 特征分析使用）
   * 与 nextBuffer 指向同一对象；无预加载时返回 null
   */
  get nextAudioBuffer(): AudioBuffer | null {
    return this.nextBuffer
  }

  /**
   * 当前播放/加载曲目的 AudioBuffer（Automix 人声结尾分析用）
   * 只读引用，调用方不得修改或 detach；未加载曲目时为 null
   */
  get currentAudioBuffer(): AudioBuffer | null {
    return this.audioBuffer
  }

  /**
   * 用变速处理后的缓冲替换预解码的下一曲（Automix BPM 对齐变速用）
   * @param buf 变速后的 AudioBuffer
   */
  setNextAudioBuffer(buf: AudioBuffer): void {
    this.nextBuffer = buf
  }

  /**
   * 排程交叉淡化收尾兜底（可重复排程，重排前清掉旧定时器）。
   * 收尾触发源只有两个：sourceA.onended 与本定时器；「起播前收尾」早退时
   * 若不续期，两个触发源会同时耗尽，交叉淡化永不收尾。
   */
  private scheduleCrossfadeFallback(delayMs: number): void {
    if (this.crossfadeFallbackTimer !== null) {
      clearTimeout(this.crossfadeFallbackTimer)
      this.crossfadeFallbackTimer = null
    }
    this.crossfadeFallbackTimer = window.setTimeout(() => {
      this.crossfadeFallbackTimer = null
      this.finalizeCrossfade()
    }, Math.max(0, delayMs))
  }

  /**
   * 交叉淡化收尾（幂等）：将 sourceB 提升为当前源
   * 由 sourceA 自然结束（onended）或兜底定时器触发
   */
  private finalizeCrossfade(): void {
    if (!this._isCrossfading) return // 幂等保护，防止兜底与 onended 重入

    const now = this.audioContext?.currentTime ?? 0
    // sourceB 尚未起播就收尾（当前曲提前结束 / 触发点计算偏差）时不能交换槽位：
    // 此时把未起播的 sourceB 提升为当前源会让播放"凭空跳到下一曲开头"，
    // 位置时间轴也会错乱。交给兜底定时器在真正起播后再收尾。
    if (this.crossfadeStartAt > 0 && now < this.crossfadeStartAt) {
      console.warn(
        '[WebAudioEngine] 交叉淡化在起播前收尾，延后至起播后再处理',
        { now, startAt: this.crossfadeStartAt }
      )
      // 必须给兜底续期：sourceA 的 onended 本次已被消耗（只会触发一次），
      // 原兜底定时器也可能已到期。若不续期就再无触发源，交叉淡化永远不收尾，
      // 完成回调不会送达，上层的过渡状态会永久卡住。
      const waitMs =
        this.crossfadeEndAt > now
          ? (this.crossfadeEndAt - now) * 1000 + 200
          : (this.crossfadeStartAt - now) * 1000 + 200
      this.scheduleCrossfadeFallback(waitMs)
      return
    }

    this._isCrossfading = false

    if (this.crossfadeFallbackTimer !== null) {
      clearTimeout(this.crossfadeFallbackTimer)
      this.crossfadeFallbackTimer = null
    }

    // 停止并断开已结束的 sourceA
    if (this.sourceA) {
      try {
        this.sourceA.onended = null
        this.sourceA.stop()
      } catch {
        // 已自然结束，忽略
      }
      this.sourceA.disconnect()
      this.sourceA = null
    }

    // 槽位交换：sourceB 提升为当前源
    this.sourceA = this.sourceB
    this.sourceB = null
    if (this.sourceA) {
      // 恢复常规结束语义（自然结束 → _isPlaying=false + onEndedCallback）
      this.attachSourceEndedHandler(this.sourceA)
    }

    // 子增益角色交换：原 gainB（已 ramp 到 1）接管当前曲；原 gainA 复位备用
    const oldGainA = this.gainA
    this.gainA = this.gainB
    this.gainB = oldGainA
    if (this.gainA) {
      try {
        this.gainA.gain.cancelScheduledValues(now)
      } catch {
        /* 忽略 */
      }
      this.gainA.gain.value = 1.0
    }
    if (this.gainB) {
      try {
        this.gainB.gain.cancelScheduledValues(now)
      } catch {
        /* 忽略 */
      }
      this.gainB.gain.value = 1.0
    }

    // 低频避让滤波同步交换并复位为全通（bass swap 只作用于过渡期）
    const oldFilterA = this.filterA
    this.filterA = this.filterB
    this.filterB = oldFilterA
    for (const f of [this.filterA, this.filterB]) {
      if (!f) continue
      try {
        f.frequency.cancelScheduledValues(now)
      } catch {
        /* 忽略 */
      }
      f.frequency.value = BASS_SWAP_HP_MIN
    }

    // 位置时间轴落到下一曲：起播时刻 - 起始偏移，使 position = 曲内位置
    if (this.crossfadeStartAt > 0) {
      this._startTime = this.crossfadeStartAt - this.crossfadeOffsetSec
    }
    this.crossfadeStartAt = 0
    this.crossfadeEndAt = 0
    this.crossfadeOffsetSec = 0

    // audioBuffer 引用指向下一曲，同步元数据
    // 兜底：nextBuffer 意外缺失时以已接管的 sourceA.buffer 为准，
    // 否则 audioBuffer 仍指向上一曲，attachSourceEndedHandler 的
    // "sourceA.buffer === audioBuffer" 判定永远不成立，本曲播完不再触发 onEnded，
    // 播放会静默卡死（UI 显示播放中、实际没有声音也不再切歌）。
    const promotedBuffer = this.nextBuffer ?? this.sourceA?.buffer ?? null
    if (promotedBuffer) {
      this.audioBuffer = promotedBuffer
      this._duration = this.audioBuffer.duration
      this._sampleRate = this.audioBuffer.sampleRate
      this._channels = this.audioBuffer.numberOfChannels
    }
    this.nextBuffer = null

    const cb = this.onCrossfadeCompleteRef
    // 注意：不能在此置空回调。控制器依赖每次交叉淡化完成通知来复位
    // isTransitioning / active / executed 等状态并开启下一曲过渡循环；
    // 若置空，首次过渡之后的完成事件无人处理，控制器卡死（isTransitioning
    // 恒为 true），歌曲自然结束时 handleSongEnd 被阻塞，引擎静默。
    cb?.()
  }

  /**
   * 打断交叉淡化（stop/seek/pause/dispose/loadFromArrayBuffer 共用）
   * 复位子增益与低频避让滤波、停止并断开 sourceB、清空 nextBuffer、清除兜底定时器。
   *
   * 若打断发生在 sourceB **已经起播之后**（交叉淡化中段被打断，如暂停/拖动进度），
   * 则把当前曲缓冲提升为下一曲：此时用户听到的就是下一曲，暂停后恢复/seek 都必须
   * 落在下一曲的时间轴上，否则会"恢复播放却放出上一首"、位置与总时长也对不上。
   */
  private interruptCrossfade(): void {
    if (!this._isCrossfading) return
    this._isCrossfading = false

    if (this.crossfadeFallbackTimer !== null) {
      clearTimeout(this.crossfadeFallbackTimer)
      this.crossfadeFallbackTimer = null
    }

    const now = this.audioContext?.currentTime ?? 0
    // 下一曲是否已经真正出声（延迟排程窗口内被中断时为 false）
    const nextAudible =
      this.crossfadeStartAt > 0 && now >= this.crossfadeStartAt && this.nextBuffer !== null

    if (this.gainA) {
      try {
        this.gainA.gain.cancelScheduledValues(now)
      } catch {
        /* 忽略 */
      }
      this.gainA.gain.value = 1.0
    }
    if (this.gainB) {
      try {
        this.gainB.gain.cancelScheduledValues(now)
      } catch {
        /* 忽略 */
      }
      this.gainB.gain.value = 1.0
    }

    // 复位低频避让滤波为全通（取消未完成的 frequency 自动化）
    for (const f of [this.filterA, this.filterB]) {
      if (!f) continue
      try {
        f.frequency.cancelScheduledValues(now)
      } catch {
        /* 忽略 */
      }
      f.frequency.value = BASS_SWAP_HP_MIN
    }

    // 停止并断开 sourceB
    if (this.sourceB) {
      try {
        this.sourceB.onended = null
        this.sourceB.stop()
      } catch {
        // 可能已经停止
      }
      this.sourceB.disconnect()
      this.sourceB = null
    }

    // 下一曲已出声：把播放上下文切到下一曲，保证暂停/恢复/seek 落在正确的时间轴
    if (nextAudible && this.nextBuffer) {
      this.audioBuffer = this.nextBuffer
      this._duration = this.audioBuffer.duration
      this._sampleRate = this.audioBuffer.sampleRate
      this._channels = this.audioBuffer.numberOfChannels
      this._startTime = this.crossfadeStartAt - this.crossfadeOffsetSec
    }

    // 清空交叉淡化排程状态（延迟窗口内被中断时，未起播的 sourceB 已被 stop 取消）
    this.crossfadeStartAt = 0
    this.crossfadeEndAt = 0
    this.crossfadeOffsetSec = 0
    this.nextBuffer = null

    // 注意：这里**不能**触发 onEndedCallback。
    // 中断（stop/pause/seek/切歌）不是「歌曲自然结束」，把中断当成 ended 会让上层
    // handleSongEnd 误以为本曲播完而切到下一首：切歌 → load → stop → 再触发 ended
    // 的连锁反应会表现为「一直自动切歌/反复过渡」，而两首歌同时出声就是严重爆音。
  }

  // ====== 状态查询 ======

  /** 是否正在播放 */
  get isPlaying(): boolean {
    return this._isPlaying
  }

  /** 是否处于暂停状态 */
  get isPaused(): boolean {
    return this._isPaused
  }

  /** 是否已初始化 */
  get isReady(): boolean {
    return this.audioContext !== null && this.audioBuffer !== null
  }

  /**
   * 获取当前播放位置（毫秒）
   */
  getPositionMs(): number {
    if (!this.audioContext) return 0
    if (this._isPaused) {
      return Math.round(this._pausedOffset * 1000)
    }
    if (!this._isPlaying) {
      return this._pausedOffset > 0 ? Math.round(this._pausedOffset * 1000) : 0
    }
    return Math.round(this.getPositionSeconds() * 1000)
  }

  /**
   * 获取当前播放位置（秒）
   */
  getPositionSeconds(): number {
    if (!this.audioContext || !this._isPlaying) return this._pausedOffset
    const now = this.audioContext.currentTime
    // 交叉淡化：起播后位置切到下一曲时间轴；起播前（延迟排程窗口）仍报当前曲位置
    if (this._isCrossfading && this.crossfadeStartAt > 0 && now >= this.crossfadeStartAt) {
      return Math.max(0, now - this.crossfadeStartAt + this.crossfadeOffsetSec)
    }
    const elapsed = now - this._startTime
    return Math.max(0, elapsed)
  }

  /**
   * 获取音频总时长（毫秒）
   */
  getDurationMs(): number {
    return Math.round(this._duration * 1000)
  }

  /**
   * 获取采样率
   */
  get sampleRate(): number {
    return this._sampleRate
  }

  /**
   * 获取声道数
   */
  get channels(): number {
    return this._channels
  }

  // ====== 事件回调 ======

  /**
   * 设置播放结束回调
   * @param callback 回调函数
   */
  setOnEnded(callback: (() => void) | null): void {
    this.onEndedCallback = callback
  }

  // ====== 内部方法 ======

  /**
   * 为音频源挂载结束处理
   * 交叉淡化中 sourceA 自然结束即视为过渡完成（收尾提升 sourceB）；
   * 常规结束则复位播放状态并触发 onEndedCallback
   */
  private attachSourceEndedHandler(src: AudioBufferSourceNode): void {
    src.onended = () => {
      if (this._isCrossfading) {
        // 交叉淡化收尾：sourceA 自然结束，sourceB 已接管播放（_isPlaying 保持 true）
        this.finalizeCrossfade()
        return
      }
      this._isPlaying = false
      this._isPaused = false
      if (this.sourceA?.buffer === this.audioBuffer) {
        this.onEndedCallback?.()
      }
    }
  }

  /**
   * 停止并清理当前/待播 source 节点（双源）
   */
  private stopSourceNode(): void {
    if (this.sourceA) {
      try {
        this.sourceA.onended = null
        this.sourceA.stop()
      } catch {
        // 可能已经停止
      }
      this.sourceA.disconnect()
      this.sourceA = null
    }
    if (this.sourceB) {
      try {
        this.sourceB.onended = null
        this.sourceB.stop()
      } catch {
        // 可能已经停止
      }
      this.sourceB.disconnect()
      this.sourceB = null
    }
  }
}

/** 全局 Web Audio 引擎单例 */
export const webAudioOutputEngine = new WebAudioOutputEngine()

export default webAudioOutputEngine
