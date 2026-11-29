/**
 * 音频引擎
 * 统一封装音频播放控制接口。根据当前输出模式自动选择后端：
 * - Web Audio 模式 → 委托给 WebAudioOutputEngine（本地 AudioContext）
 * - WASAPI 模式 → 委托给 Rust 引擎（IPC）
 *
 * 注意：音效处理（EQ、压缩器、限制器）已支持 Web Audio 模式。
 */

import { webAudioOutputEngine } from './web-audio-engine'
import type { CrossfadeOptions } from './web-audio-engine'
import type {
  EqBandSettings,
  CompressorParams,
  LimiterParams,
  LoudnessParams,
  VirtualBassParams,
  SoftClipperParams
} from './web-audio-dsp'
import { WebAudioDspChain } from './web-audio-dsp'
import { computeVirtualBassDrive } from './virtual-bass-presets'
import { isWebAudioMode, isWasapiExclusiveMode } from '../utils/audioOutputModeManager'

/** 渐入时长（毫秒）：播放 / 恢复播放 / 非智能过渡切歌起播 */
const FADE_IN_MS = 260
/** 渐出时长（毫秒）：暂停前淡出 */
const FADE_OUT_MS = 220
/** 切歌时旧曲淡出时长（毫秒）：比暂停更短，避免切歌手感变拖沓 */
const FADE_SWITCH_OUT_MS = 180
/** 包络步进间隔（毫秒）：16ms ≈ 一帧，听感上等同于线性斜坡 */
const FADE_STEP_MS = 16

class AudioEngine {
  private onEndedRef: (() => void) | null = null
  private currentVolume = 1.0
  private volumeBoost = 1.0
  /** 按曲补偿增益（dB，音量平衡功能），默认 0 */
  private trackGainDb = 0
  /**
   * 系统主音量（0..1）；null = 尚未获取。
   * 「低音量补偿」判断的是人耳实际听到的响度，因此要计入系统音量。
   */
  private loudnessSystemVolume: number | null = null

  // ====== 非智能过渡态的音量包络 ======
  //
  // 智能过渡（交叉淡化）之外的所有音量变化都走这套包络：播放/恢复播放渐入、
  // 暂停与切歌渐出、非智能过渡切歌时新曲渐入。包络是乘在「用户音量 × 增强 ×
  // 按曲增益」之上的独立系数，因而不改用户音量语义，也不会写坏持久化值。
  //
  // Web Audio 与 WASAPI 共用同一条步进曲线（16ms/步）：Web Audio 步进写
  // GainNode 足够平滑且无需额外节点，WASAPI 只能经 IPC 改音量，步进是唯一
  // 不改原生的做法。`fadeGeneration` 用于打断进行中的淡变（新的淡变/播放/
  // 停止都会自增），避免两条曲线互相覆盖。
  private fadeEnv = 1
  private fadeGeneration = 0
  /**
   * 本曲自然播放结束的时刻（0 = 未结束）：自然结束后的「切歌」无需再淡出（此时
   * 本来就没声）。用时间戳而非布尔量，避免切歌被取消（isChangingSong 早退）后
   * 标志长期残留，把之后一次真正的手动切歌误判成自然结束。
   */
  private trackEndedAt = 0
  /** 自然结束标记的有效期（毫秒）：超过后视为过期，不再影响切歌淡出 */
  private static readonly ENDED_FLAG_TTL_MS = 3000

  // ====== WASAPI 智能过渡状态 ======
  //
  // 原生引擎的双槽淡化是在设备回调里逐样本混音的，渲染层无法访问那两路音频，
  // 因此这里维护三样东西：
  //  - `wasapiNextBuffer`：**仅供分析**（BPM/调性/人声起点）的解码结果，原生侧
  //    另行按路径解码，两者互不干扰；
  //  - `wasapiNextPrepared`：原生预载是否成功（决定 beginCrossfade 是否可用）；
  //  - `wasapiCrossfading`：淡化进行中，供控制器去重与 UI 展示。
  //
  // 分析用 AudioContext 是独立的、从不连到 destination 的实例：它只做
  // decodeAudioData，不影响输出设备，也不会因为 WASAPI 模式而没有声音。
  private analysisCtx: AudioContext | null = null
  private wasapiNextBuffer: AudioBuffer | null = null
  private wasapiNextPrepared = false
  private wasapiCrossfading = false
  private crossfadeCompleteCb: (() => void) | null = null
  private crossfadeUnsub: (() => void) | null = null

  private getApi() {
    return (window as any).api?.audioEngine
  }

  /**
   * 低音量补偿的响度基准音量 = 软件音量 × 系统音量。
   *
   * 系统音量在 DSP 之后作用于扬声器实际输出（WASAPI 独占模式除外），
   * 只按软件音量判断会低估「听不到低频」的程度。独占模式绕过系统混音器，
   * 系统音量对输出无效，此时只按软件音量。
   */
  private get effectiveLoudnessVolume(): number {
    const software = Math.max(0, Math.min(1, this.currentVolume))
    const sys = this.loudnessSystemVolume
    if (sys == null || isWasapiExclusiveMode()) return software
    return Math.min(1, software * sys)
  }

  /** 确保 Web Audio DSP 链已初始化（懒加载），并立即接入输出链路 */
  private ensureDspChain(): WebAudioDspChain | null {
    if (!webAudioOutputEngine.dspChain) {
      webAudioOutputEngine.dspChain = new WebAudioDspChain()
    }
    // 播放中打开音效面板时立即接线，让参数调整实时生效（无需等下次 doPlay）
    webAudioOutputEngine.attachDspChain(webAudioOutputEngine.dspChain)
    // 新建的 DSP 链需要立刻拿到当前有效音量，低音量补偿才能正确跟随
    webAudioOutputEngine.dspChain.setLoudnessVolume(this.effectiveLoudnessVolume)
    return webAudioOutputEngine.dspChain
  }

  /** 把当前有效音量（软件 × 系统）上报给 DSP 链，供「低音量高低频补偿」计算使用 */
  private syncLoudnessVolume(): void {
    webAudioOutputEngine.dspChain?.setLoudnessVolume(this.effectiveLoudnessVolume)
  }

  /**
   * 上报系统主音量（0..1），供低音量补偿计算实际响度。
   * null = 不可读（非 Windows / 无默认设备 / 未轮询），回退为只按软件音量。
   */
  public setLoudnessSystemVolume(volume: number | null): void {
    const next =
      volume == null || !Number.isFinite(volume) ? null : Math.max(0, Math.min(1, volume))
    if (this.loudnessSystemVolume === next) return
    this.loudnessSystemVolume = next
    this.syncLoudnessVolume()
  }

  /** 检查 Web Audio API 是否可用 */
  public isWebAudioAvailable(): boolean {
    try {
      return (
        typeof AudioContext !== 'undefined' ||
        typeof (window as any).webkitAudioContext !== 'undefined'
      )
    } catch {
      return false
    }
  }

  /** 懒创建只用于解码分析的 AudioContext（不接 destination） */
  private ensureAnalysisContext(): AudioContext | null {
    if (this.analysisCtx) return this.analysisCtx
    try {
      const Ctor = (window as any).AudioContext || (window as any).webkitAudioContext
      if (!Ctor) return null
      this.analysisCtx = new Ctor() as AudioContext
      return this.analysisCtx
    } catch (err) {
      console.warn('[AudioEngine] 创建分析用 AudioContext 失败:', err)
      return null
    }
  }

  /** 原生淡化收尾事件只订阅一次；切到 Web Audio 模式后该通道不会再触发 */
  private ensureCrossfadeSubscription(): void {
    if (this.crossfadeUnsub) return
    const api = this.getApi()
    if (!api?.onCrossfadeComplete) return
    this.crossfadeUnsub = api.onCrossfadeComplete(() => {
      this.wasapiCrossfading = false
      this.wasapiNextPrepared = false
      this.wasapiNextBuffer = null
      try {
        this.crossfadeCompleteCb?.()
      } catch (err) {
        console.error('[AudioEngine] 淡化完成回调异常:', err)
      }
    })
  }

  /**
   * 原生侧预载下一曲到空闲槽（WASAPI 模式）。
   *
   * 必须在 `beginCrossfade` 之前调用：原生淡化的 B 路是解码线程按路径直接
   * 解码的，不接受 PCM 推流，所以这里只传路径 + 起始偏移。
   */
  public async prepareNextTrack(
    filePath: string,
    startOffsetMs = 0,
    stretchRatio = 1,
    opts?: { pitchScale?: number; stretchHeadSec?: number }
  ): Promise<boolean> {
    if (isWebAudioMode()) return true
    const api = this.getApi()
    if (!api?.prepareNext) return false
    try {
      const res = await api.prepareNext(
        filePath,
        Math.max(0, Math.round(startOffsetMs)),
        stretchRatio,
        opts?.pitchScale ?? 1,
        opts?.stretchHeadSec ?? 10
      )
      this.wasapiNextPrepared = res?.success === true
      if (!this.wasapiNextPrepared) {
        console.warn('[AudioEngine] 预载下一曲失败:', res?.error)
      }
      return this.wasapiNextPrepared
    } catch (err) {
      console.warn('[AudioEngine] 预载下一曲异常:', err)
      this.wasapiNextPrepared = false
      return false
    }
  }

  /** 取消正在进行的原生交叉淡化（手动切歌 / 暂停时调用） */
  public cancelCrossfade(): void {
    if (isWebAudioMode()) return
    if (!this.wasapiCrossfading) return
    this.wasapiCrossfading = false
    this.wasapiNextPrepared = false
    const api = this.getApi()
    api?.cancelCrossfade?.().catch?.(() => {})
  }

  // 确保引擎初始化
  public async ensureContext(): Promise<void> {
    if (isWebAudioMode()) return // Web Audio 无需初始化 Rust 引擎
    const api = this.getApi()
    if (!api) return
    try {
      const state = await api.getState().catch(() => null)
      if (!state) {
        await api.create?.()
      }
    } catch (err) {
      console.warn('[AudioEngine] ensureContext failed:', err)
    }
  }

  /**
   * 立即停止当前播放（不做淡出）。
   *
   * 停止会把包络复位到 0 并同步到下层：这样后续任何起播（play / 重新加载）
   * 都会先经过 fadeIn，不会以旧音量硬切出声。
   */
  public async stop(): Promise<void> {
    this.fadeGeneration++
    this.fadeEnv = 0
    this.trackEndedAt = 0
    if (isWebAudioMode()) {
      webAudioOutputEngine.stop()
      await this.applyEffectiveVolume()
      return
    }
    const api = this.getApi()
    if (!api) return
    this.cancelCrossfade()
    await api.stop().catch((err) => {
      console.error('[AudioEngine] stop failed:', err)
    })
    if (api.getEngineId?.()) await this.applyEffectiveVolume()
  }

  /**
   * 淡出后停止：切歌时先让旧曲平滑收尾再换源，替代硬切。
   * 本曲已自然播放结束时跳过淡出（此时已无音频输出，淡出只是白等）。
   */
  public async stopWithFade(durationMs: number = FADE_SWITCH_OUT_MS): Promise<void> {
    const ended =
      this.trackEndedAt > 0 && Date.now() - this.trackEndedAt < AudioEngine.ENDED_FLAG_TTL_MS
    this.trackEndedAt = 0
    if (!ended) {
      const playing = await this.isCurrentlyPlaying().catch(() => false)
      if (playing) await this.runFade(0, durationMs)
    }
    await this.stop()
  }

  // 淡出并停止
  public async fadeOutAndStop(durationMs: number): Promise<void> {
    const done = await this.runFade(0, durationMs)
    if (!done) return
    await this.stop()
  }

  /**
   * 渐入到当前有效音量（播放 / 恢复播放 / 非智能过渡切歌起播）。
   * 与智能过渡的交叉淡化互斥：淡化进行中不应调用（调用方负责先中断过渡）。
   */
  public async fadeIn(durationMs: number = FADE_IN_MS): Promise<void> {
    this.trackEndedAt = 0
    await this.runFade(1, durationMs)
  }

  /** 渐出到静音（暂停前），不改变播放状态 */
  public async fadeOut(durationMs: number = FADE_OUT_MS): Promise<boolean> {
    return this.runFade(0, durationMs)
  }

  /** 标记本曲已自然播放结束（结束回调里调用），供 stopWithFade 跳过无意义的淡出 */
  public markTrackEnded(): void {
    this.trackEndedAt = Date.now()
  }

  /**
   * 音量包络步进。
   * @returns 是否完整走完（被新的淡变/播放/停止打断时返回 false）
   */
  private async runFade(target: number, durationMs: number): Promise<boolean> {
    const generation = ++this.fadeGeneration
    const start = this.fadeEnv
    const end = Math.max(0, Math.min(1, target))
    const dur = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0

    if (dur === 0 || Math.abs(end - start) < 0.001) {
      this.fadeEnv = end
      await this.applyEffectiveVolume()
      return true
    }

    const steps = Math.max(1, Math.round(dur / FADE_STEP_MS))
    const stepMs = dur / steps
    for (let i = 1; i <= steps; i++) {
      if (this.fadeGeneration !== generation) return false
      this.fadeEnv = start + (end - start) * (i / steps)
      await this.applyEffectiveVolume()
      if (i < steps) await new Promise((resolve) => setTimeout(resolve, stepMs))
    }
    return this.fadeGeneration === generation
  }

  // 暂停播放
  public async pause(): Promise<void> {
    // 非智能过渡态：先平滑淡出再挂起（淡出期间仍在正常播放，只是音量下降），
    // 避免直接 suspend/暂停造成的硬切。被新的淡变或播放打断时不继续暂停。
    const done = await this.runFade(0, FADE_OUT_MS)
    if (!done) return
    if (isWebAudioMode()) {
      webAudioOutputEngine.pause()
      return
    }
    const api = this.getApi()
    if (!api) return
    await api.pause().catch((err) => {
      console.error('[AudioEngine] pause failed:', err)
    })
  }

  // 恢复播放
  public async play(): Promise<boolean> {
    // 仅当引擎当前没有在播放时（暂停后恢复 / 停止后首播）才把包络归零，
    // 让本次起播从静音平滑淡入；已在播放时调用 play 属于续播/幂等，不能重来一遍淡入。
    const wasPlaying = await this.isCurrentlyPlaying().catch(() => false)
    if (!wasPlaying) {
      this.fadeGeneration++
      this.fadeEnv = 0
      await this.applyEffectiveVolume()
    }

    if (isWebAudioMode()) {
      let ok = false
      if (webAudioOutputEngine.isPaused) {
        ok = await webAudioOutputEngine.resume()
      } else if (!webAudioOutputEngine.isPlaying && webAudioOutputEngine.isReady) {
        // 引擎已加载但处于"非暂停、未播放"状态（歌曲自然结束 / stop 后）：
        // 从当前位置重新播放，避免 UI 显示播放中而引擎静默的卡死状态
        ok = await webAudioOutputEngine.play(webAudioOutputEngine.getPositionMs() / 1000)
      } else {
        // 未加载任何音频（如重启后恢复失败）：返回 false，
        // 让调用方（togglePlay）走重新加载兜底，避免 UI 显示播放中但无声
        return false
      }
      if (ok) void this.fadeIn()
      return ok
    }
    const api = this.getApi()
    if (!api) return false
    try {
      // 主进程 handler 不抛异常，需显式检查 { success } 结果，避免失败被当作成功
      const result = await api.play()
      if (result === false || (result && typeof result === 'object' && result.success === false)) {
        return false
      }
      void this.fadeIn()
      return true
    } catch {
      return false
    }
  }

  // 恢复引擎
  public async resume(): Promise<void> {
    await this.play()
  }

  /**
   * 跳转到指定位置
   * @param positionMs 目标位置（毫秒）
   * @param startPlaying 是否启动播放，默认为 true
   */
  public async seek(positionMs: number, startPlaying: boolean = true): Promise<void> {
    if (isWebAudioMode()) {
      webAudioOutputEngine.seek(positionMs)
      if (startPlaying) {
        webAudioOutputEngine.play()
      }
      return
    }
    const api = this.getApi()
    if (!api) return
    try {
      if (startPlaying) {
        await api.seekAndPlay(positionMs)
      } else {
        await api.seek(positionMs)
      }
    } catch (err) {
      console.error('[AudioEngine] seek failed:', err)
    }
  }

  // 设置播放结束回调
  public setOnEndedCallback(callback: () => void): void {
    if (isWebAudioMode()) {
      webAudioOutputEngine.setOnEnded(callback)
      return
    }
    const api = this.getApi()
    if (!api) return
    this.onEndedRef = callback
    api.on('audio-engine:ended', callback)
  }

  // 移除播放结束回调
  public removeOnEndedCallback(): void {
    if (isWebAudioMode()) {
      webAudioOutputEngine.setOnEnded(null)
      return
    }
    const api = this.getApi()
    if (!api) return
    if (this.onEndedRef) {
      api.off('audio-engine:ended', this.onEndedRef)
      this.onEndedRef = null
    }
  }

  // 设置全局音量（0.0 - 1.0）
  public async setVolume(volume: number): Promise<void> {
    // 防御 NaN/Infinity：滑块的瞬时值、系统媒体命令等来源可能给出非法数，
    // 一旦写进 currentVolume 会污染后续所有计算（GainNode 被设成 NaN 后永久静音）
    if (!Number.isFinite(volume)) return
    this.currentVolume = Math.max(0, Math.min(1, volume))
    await this.applyEffectiveVolume()
  }

  // 设置音量增强倍数（1.0 - 3.0）
  public async setVolumeBoost(boost: number): Promise<void> {
    this.volumeBoost = Math.max(1, Math.min(3, boost))
    await this.applyEffectiveVolume()
  }

  // 设置按曲补偿增益（dB，音量平衡功能），安全钳制到 ±24 dB
  public async setTrackGainDb(db: number): Promise<void> {
    this.trackGainDb = Math.max(-24, Math.min(24, db))
    await this.applyEffectiveVolume()
  }

  // 应用 effective gain = volume * boost * trackGain 到底层引擎
  private async applyEffectiveVolume(): Promise<void> {
    const trackGain = Math.pow(10, this.trackGainDb / 20)
    /**
     * 有效增益 = 用户音量 × 音量增强 × 按曲补偿，上限 4（+12 dB）防爆音。
     *
     * 这里**不能**给下限（旧实现是 Math.max(0.125, ...)）：
     *  - 音量拉到 0 会被抬到 0.125（-18 dB），静音按钮与「拉到最左」全都失效，
     *    听感就是「音量条调到底还有声音」；
     *  - 0 ~ 12% 这一整段滑块的增益都被夹到同一个值，滑块的这一段完全不起作用。
     * 下限只保留 0，真正的静音必须能被表达。
     */
    const effectiveGain = Math.min(
      4,
      Math.max(0, this.currentVolume * this.volumeBoost * trackGain)
    ) * this.fadeEnv
    if (isWebAudioMode()) {
      webAudioOutputEngine.setVolume(effectiveGain)
      // 音量变化时同步给 DSP，使低音量高低频补偿实时跟随
      this.syncLoudnessVolume()
      return
    }
    const api = this.getApi()
    if (!api) return
    // WASAPI 引擎尚未创建（应用启动早期 / 模式切换前）时按需创建：
    // 只记录不创建会让首曲沿用默认音量（1.0），出现「一开播音量不对」。
    if (!api.getEngineId?.()) {
      const created = await api.create?.()
      if (!created || created.success === false) return
    }
    await api.setVolume(effectiveGain).catch((err) => {
      console.error('[AudioEngine] setVolume failed:', err)
    })
  }

  /**
   * 设置播放速度倍率
   * @param rate 播放速度倍率（0.25 - 4.0）
   */
  public async setPlaybackRate(rate: number): Promise<void> {
    if (isWebAudioMode()) {
      // Web Audio 暂不支持变速
      return
    }
    const api = this.getApi()
    if (!api) return
    await api.setPlaybackRate?.(rate).catch((err) => {
      console.error('[AudioEngine] setPlaybackRate failed:', err)
    })
    // 回读校验：原生变速是「按当前媒体位置重新装载解码器」，一旦这条链路出问题
    // （装载失败、位置换算错误），界面仍显示 1.0x 而实际在别的倍速上播。
    // 把它显式打出来，避免下次又只能靠「听着不对」来定位。
    try {
      const applied = await api.getPlaybackRate?.()
      if (typeof applied === 'number' && Math.abs(applied - rate) > 0.01) {
        console.warn(`[AudioEngine] 倍速未生效：请求 ${rate}x，实际 ${applied}x`)
      }
    } catch {
      // 回读失败不影响播放
    }
  }

  /**
   * 检查当前是否正在播放
   * @returns 是否正在播放
   */
  public async isCurrentlyPlaying(): Promise<boolean> {
    if (isWebAudioMode()) {
      return webAudioOutputEngine.isPlaying
    }
    const api = this.getApi()
    if (!api) return false
    try {
      return await api.isPlaying()
    } catch {
      return false
    }
  }

  /**
   * 获取当前播放位置
   * @returns 当前播放位置（毫秒）
   */
  public async getCurrentPosition(): Promise<number> {
    if (isWebAudioMode()) {
      return webAudioOutputEngine.getPositionMs()
    }
    const api = this.getApi()
    if (!api) return 0
    try {
      return await api.getPosition()
    } catch {
      return 0
    }
  }

  /**
   * 获取当前音量
   * @returns 当前音量（0.0 - 1.0）
   */
  public async getVolume(): Promise<number> {
    // Web Audio 模式不追踪单独音量值，由 GainNode 管理
    if (isWebAudioMode()) return 1
    const api = this.getApi()
    if (!api) return 1
    try {
      return await api.getVolume()
    } catch {
      return 1
    }
  }

  // 配置压限器强度
  public async setLimiterStrength(strength: number): Promise<void> {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (!dsp) return
      if (strength > 0) {
        dsp.setLimiterEnabled(true)
        const ceiling = -0.3 - strength * 2.7
        dsp.setLimiterParams({
          ceiling: Math.max(ceiling, -3),
          release: 50
        })
      } else {
        dsp.setLimiterEnabled(false)
      }
      return
    }
    const api = this.getApi()
    if (!api) return
    try {
      const state = await api.getState().catch(() => null)
      if (!state) return
      if (strength > 0) {
        await api.setLimiterEnabled(true)
        const ceiling = -0.3 - strength * 2.7
        await api.setLimiter({
          ceilingDb: Math.max(ceiling, -3),
          releaseMs: 50
        })
      } else {
        await api.setLimiterEnabled(false)
      }
    } catch (err) {
      console.error('[AudioEngine] setLimiterStrength failed:', err)
    }
  }

  // ====== EQ 控制 ======

  public async setEqEnabled(enabled: boolean): Promise<void> {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setEqEnabled(enabled)
      return
    }
    const api = this.getApi()
    if (!api) return
    try {
      const state = await api.getState().catch(() => null)
      if (!state) return
      await api.setEqEnabled(enabled)
    } catch {
      // 忽略错误
    }
  }

  public async setEqBand(index: number, settings: Partial<EqBandSettings>): Promise<void> {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setEqBand(index, settings)
      return
    }
    const api = this.getApi()
    if (!api) return
    try {
      const state = await api.getState().catch(() => null)
      if (!state) return
      const bandTypeMap: Record<string, string> = {
        lowShelf: 'lowShelf',
        highShelf: 'highShelf',
        peaking: 'peaking',
        notch: 'notch'
      }
      await api.setEqBand(index, {
        frequency: settings.frequency ?? 1000,
        preGain: settings.preGain ?? 0,
        postGain: settings.postGain ?? 0,
        preQ: settings.preQ ?? 1,
        postQ: settings.postQ ?? 1,
        bandType: bandTypeMap[settings.bandType || 'peaking'] || 'peaking'
      })
    } catch {
      // 忽略错误
    }
  }

  public async setEqGains(gains: number[]): Promise<void> {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setEqGains(gains)
      return
    }
    const api = this.getApi()
    if (!api) return
    try {
      const state = await api.getState().catch(() => null)
      if (!state) return
      await api.setEqGains([...gains])
    } catch (e) {
      console.error('[AudioEngine] setEqGains failed:', e)
    }
  }

  // ====== 压缩器控制 ======

  public async setCompressorEnabled(enabled: boolean): Promise<void> {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setCompressorEnabled(enabled)
      return
    }
    const api = this.getApi()
    if (!api) return
    try {
      const state = await api.getState().catch(() => null)
      if (!state) return
      await api.setCompressorEnabled(enabled)
    } catch {
      /* ignore */
    }
  }

  public async setCompressorParams(params: CompressorParams): Promise<void> {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setCompressorParams(params)
      return
    }
    const api = this.getApi()
    if (!api) return
    try {
      const state = await api.getState().catch(() => null)
      if (!state) return
      await api.setCompressor({
        thresholdDb: params.threshold,
        ratio: params.ratio,
        attackMs: params.attack,
        releaseMs: params.release,
        kneeDb: params.knee
      })
    } catch {
      /* ignore */
    }
  }

  public getCompressorGainReduction(): number {
    if (isWebAudioMode()) {
      return webAudioOutputEngine.dspChain?.getCompressorGainReduction() ?? 0
    }
    return 0
  }

  // ====== 限制器控制 ======

  public async setLimiterEnabled(enabled: boolean): Promise<void> {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setLimiterEnabled(enabled)
      return
    }
    const api = this.getApi()
    if (!api) return
    try {
      const state = await api.getState().catch(() => null)
      if (!state) return
      await api.setLimiterEnabled(enabled)
    } catch {
      /* ignore */
    }
  }

  public async setLimiterParams(params: LimiterParams): Promise<void> {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setLimiterParams(params)
      return
    }
    const api = this.getApi()
    if (!api) return
    try {
      const state = await api.getState().catch(() => null)
      if (!state) return
      await api.setLimiter({
        ceilingDb: params.ceiling,
        releaseMs: params.release
      })
    } catch {
      /* ignore */
    }
  }

  public getLimiterGainReduction(): number {
    if (isWebAudioMode()) {
      return webAudioOutputEngine.dspChain?.getLimiterGainReduction() ?? 0
    }
    return 0
  }

  // ====== 等响度控制 ======

  public setLoudnessEnabled(enabled: boolean): void {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setLoudnessEnabled(enabled)
      return
    }
    // Rust 引擎通过 IPC 设置，若不可用则忽略
    const api = this.getApi()
    if (api && typeof api.setLoudnessEnabled === 'function') {
      api.setLoudnessEnabled(enabled).catch(() => {
        /* ignore */
      })
    }
  }

  public async setLoudnessParams(params: LoudnessParams): Promise<void> {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setLoudnessParams(params)
      return
    }
    const api = this.getApi()
    if (!api) return
    try {
      const state = await api.getState().catch(() => null)
      if (!state) return
      if (typeof api.setLoudness === 'function') {
        await api.setLoudness({
          enabled: params.enabled,
          compensation: params.compensation,
          referenceLoudness: params.referenceLoudness ?? -20,
          direction: 'both'
        })
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * 设置声道平衡（L/R 独立增益，dB）。仅 Web Audio 模式支持。
   */
  public setChannelBalance(enabled: boolean, leftDb: number, rightDb: number): void {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setChannelBalance(enabled, leftDb, rightDb)
    }
  }

  // ====== 低频增压控制 ======

  /** WASAPI 模式下缓存的低频增压用户参数 */
  private _wasapiVbParams: VirtualBassParams = {
    enabled: false,
    strength: 3,
    followSystemVolume: true
  }
  /** WASAPI 模式下缓存的系统音量（0..1）；null = 尚未获取到，按满音量 */
  private _wasapiVbSystemVolume: number | null = null

  /** WASAPI 模式：把（档位 + 系统音量）解析成三元组后经 IPC 下发 */
  private pushWasapiVirtualBass(): void {
    const api = this.getApi()
    if (!api || typeof api.setVirtualBass !== 'function') return
    const drive = computeVirtualBassDrive(
      this._wasapiVbParams.strength,
      this._wasapiVbParams.followSystemVolume ? this._wasapiVbSystemVolume : 1,
      this._wasapiVbParams.enabled
    )
    api
      .setVirtualBass({
        enabled: this._wasapiVbParams.enabled,
        wetGain: drive.wet,
        gamma: drive.gamma,
        sigma: drive.sigma
      })
      .catch(() => {
        /* ignore */
      })
  }

  /**
   * 设置低频增压启用状态。
   * Web Audio：走 DSP 链的 such-virtual-bass worklet；
   * WASAPI：渲染端解析出 (wetGain, gamma, sigma) 后经 IPC 下发给 Rust 引擎。
   */
  public setVirtualBassEnabled(enabled: boolean): void {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setVirtualBassEnabled(enabled)
      return
    }
    this._wasapiVbParams = { ...this._wasapiVbParams, enabled }
    this.pushWasapiVirtualBass()
  }

  /**
   * 设置低频增压参数（档位 / 系统音量联动开关）。
   * 档位表与联动曲线只在渲染端解析（virtual-bass-presets.ts 是唯一事实来源）。
   */
  public setVirtualBassParams(params: VirtualBassParams): void {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setVirtualBassParams(params)
      return
    }
    this._wasapiVbParams = { ...this._wasapiVbParams, ...params }
    this.pushWasapiVirtualBass()
  }

  /**
   * 上报当前系统音量（0..1），用于低频增压的力度联动。
   * Web Audio：DSP 链内部换算 wet；WASAPI：立即重发解析后的三元组。
   */
  public setVirtualBassSystemVolume(volume: number): void {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setVirtualBassSystemVolume(volume)
      return
    }
    this._wasapiVbSystemVolume = Math.min(1, Math.max(0, volume))
    if (this._wasapiVbParams.enabled) this.pushWasapiVirtualBass()
  }

  // ====== 软限幅器控制 ======

  public setSoftClipperEnabled(enabled: boolean): void {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setSoftClipperEnabled(enabled)
      return
    }
  }

  public setSoftClipperParams(params: SoftClipperParams): void {
    if (isWebAudioMode()) {
      const dsp = this.ensureDspChain()
      if (dsp) dsp.setSoftClipperParams(params)
      return
    }
  }

  // ====== 音频可视化 ======

  /**
   * 注册 FFT 频谱数据回调
   * - WASAPI 模式：从 Rust 引擎推送，通过 IPC 接收
   * - Web Audio 模式：从 AnalyserNode 读取
   *
   * @param callback 接收归一化频谱数据 [0, 1]，128 bins
   * @returns 取消注册函数
   */
  public onFftData(callback: (spectrum: number[]) => void): () => void {
    if (isWebAudioMode()) {
      return webAudioOutputEngine.onFftData(callback)
    }
    // WASAPI 模式：通过 IPC 回调
    const api = this.getApi()
    if (api?.setFftCallback) {
      return api.setFftCallback(callback)
    }
    return () => {}
  }

  // ====== 动态 EQ 实时分析 ======

  /**
   * 读取 pre-EQ 高分辨率频谱（dB 域）。
   * 仅 Web Audio 模式可用；WASAPI 模式请改用 onFftData（IPC 推送）。
   */
  public readAnalysisSpectrumDb(): Float32Array | null {
    if (!isWebAudioMode()) return null
    return webAudioOutputEngine.readAnalysisSpectrumDb()
  }

  /** 当前引擎采样率（Hz），动态 EQ 计算奈奎斯特频率用；未知时返回 44100 */
  public getSampleRate(): number {
    if (isWebAudioMode()) return webAudioOutputEngine.outputSampleRate
    return 44100
  }

  // ====== Automix 智能过渡（Web Audio 模式） ======

  /**
   * 解码下一曲（Automix 预加载），不打断当前播放
   * 仅 Web Audio 模式支持；其他模式返回 false
   */
  public async loadNextFromArrayBuffer(buffer: ArrayBuffer): Promise<boolean> {
    if (isWebAudioMode()) {
      return webAudioOutputEngine.loadNextFromArrayBuffer(buffer)
    }
    // WASAPI：只为分析解码（BPM / 调性 / 内容起点），播放由原生引擎按路径自己解码
    if (this.wasapiCrossfading) return false
    const ctx = this.ensureAnalysisContext()
    if (!ctx) return false
    try {
      this.wasapiNextBuffer = await ctx.decodeAudioData(buffer)
      return this.wasapiNextBuffer != null
    } catch (err) {
      console.error('[AudioEngine] 下一曲分析解码失败:', err)
      this.wasapiNextBuffer = null
      return false
    }
  }

  /**
   * 加载并解码为当前曲（Automix fade 过渡切歌用）
   * 会停止当前播放；仅 Web Audio 模式支持
   */
  public async loadFromArrayBuffer(buffer: ArrayBuffer): Promise<boolean> {
    if (isWebAudioMode()) {
      return webAudioOutputEngine.loadFromArrayBuffer(buffer)
    }
    return false
  }

  /**
   * 已解码的下一曲 AudioBuffer（供 head 特征分析）；无预加载时返回 null
   */
  public get nextAudioBuffer(): AudioBuffer | null {
    if (isWebAudioMode()) return webAudioOutputEngine.nextAudioBuffer
    return this.wasapiNextBuffer
  }

  /**
   * 当前播放/加载曲目的 AudioBuffer（供智能过渡人声结尾分析）；
   * 仅 Web Audio 模式可用，未加载曲目时返回 null
   */
  public get currentAudioBuffer(): AudioBuffer | null {
    if (!isWebAudioMode()) return null
    return webAudioOutputEngine.currentAudioBuffer
  }

  /**
   * 用变速处理后的缓冲替换预解码的下一曲（Automix BPM 对齐变速用）
   */
  public setNextAudioBuffer(buf: AudioBuffer): void {
    if (isWebAudioMode()) {
      webAudioOutputEngine.setNextAudioBuffer(buf)
      return
    }
    // WASAPI：仅替换分析用缓冲。原生播放不会用到这里的数据
    // （原生变速是解码期重采样，整曲恒定；过渡期的 WSOLA 预拉伸在原生路径不生效）。
    this.wasapiNextBuffer = buf
  }

  /** 当前曲目时长（毫秒）；无已加载曲目返回 0（供过渡调度在元数据缺失时兜底） */
  public getDurationMs(): number {
    if (isWebAudioMode()) return webAudioOutputEngine.getDurationMs()
    return 0
  }

  /**
   * 开始交叉淡化过渡到下一曲（Automix）
   * 前置条件：正在播放且已通过 loadNextFromArrayBuffer 预解码
   * @param durationMs 交叉淡化时长（毫秒）
   * @param nextStartOffsetMs 下一曲起始偏移（毫秒，跳过前奏），默认 0
   * @param startDelayMs 延迟启动（毫秒）：把过渡排程到未来精确音频时刻，默认 0（立即）
   * @param options 曲线类型与低频避让开关
   */
  public beginCrossfade(
    durationMs: number,
    nextStartOffsetMs: number = 0,
    startDelayMs: number = 0,
    options: CrossfadeOptions = {}
  ): boolean {
    // 智能过渡使用引擎内部的双路淡变曲线，主音量包络必须回到满值：
    // 否则上一次暂停/切歌残留的淡出系数会把整段交叉淡化压到听不见。
    this.fadeGeneration++
    if (this.fadeEnv < 1) {
      this.fadeEnv = 1
      void this.applyEffectiveVolume()
    }

    if (isWebAudioMode()) {
      return webAudioOutputEngine.beginCrossfade(
        durationMs,
        nextStartOffsetMs,
        startDelayMs,
        options
      )
    }

    // WASAPI：B 路已在 prepareNextTrack 时按起始偏移载入，这里的
    // nextStartOffsetMs 只影响「歌词落点」的提前量，原生侧无需再传。
    void nextStartOffsetMs
    const api = this.getApi()
    if (!api?.beginCrossfade) return false
    if (!this.wasapiNextPrepared) return false
    if (this.wasapiCrossfading) return false
    this.ensureCrossfadeSubscription()
    this.wasapiCrossfading = true
    api
      .beginCrossfade(
        Math.max(1, Math.round(durationMs)),
        Math.max(0, Math.round(startDelayMs)),
        options.curve !== 'linear',
        options.bassSwap !== false
      )
      .then((res: { success?: boolean; error?: string }) => {
        if (res?.success === false) {
          // 下发失败（引擎未建会话等）：立即退回，让控制器走常规切歌
          this.wasapiCrossfading = false
          this.wasapiNextPrepared = false
          console.warn('[AudioEngine] 启动交叉淡化失败:', res.error)
        }
      })
      .catch((err: unknown) => {
        this.wasapiCrossfading = false
        this.wasapiNextPrepared = false
        console.warn('[AudioEngine] 启动交叉淡化异常:', err)
      })
    return true
  }

  /**
   * 设置交叉淡化完成回调。
   *
   * 不做输出模式守卫：控制器只在 PlayerBar 挂载时 init 一次，若当时是 WASAPI 模式，
   * 带守卫的注册会被直接忽略；之后用户切到 Web Audio 并触发智能过渡时，完成通知
   * 永远无人接收，player.isTransitioning 会一直卡在 true。WebAudioOutputEngine 是
   * 模块级单例，回调仅在其交叉淡化收尾时触发，非 Web Audio 模式下注册不会有任何副作用。
   */
  public setOnCrossfadeComplete(callback: (() => void) | null): void {
    webAudioOutputEngine.setOnCrossfadeComplete(callback)
    this.crossfadeCompleteCb = callback
    if (callback) this.ensureCrossfadeSubscription()
  }

  /** 是否正在交叉淡化过渡中 */
  public get isCrossfading(): boolean {
    if (isWebAudioMode()) return webAudioOutputEngine.isCrossfading
    return this.wasapiCrossfading
  }

  /** 是否已有解码好的下一曲 */
  public get hasNextBuffer(): boolean {
    if (isWebAudioMode()) return webAudioOutputEngine.hasNextBuffer
    return this.wasapiNextPrepared
  }

  /**
   * 注册实时时域帧数据回调（Automix 实时过渡点分析）
   * 仅 Web Audio 模式支持；其他模式返回空函数
   */
  public onTimeDomainData(callback: (data: Float32Array) => void): () => void {
    if (isWebAudioMode()) {
      return webAudioOutputEngine.onTimeDomainData(callback)
    }
    return () => {}
  }
}

// 导出全局单例
export const audioEngine = new AudioEngine()

// 便于外部使用的独立函数
export const onFftData = (callback: (spectrum: number[]) => void): (() => void) =>
  audioEngine.onFftData(callback)

// 默认导出
export default audioEngine
