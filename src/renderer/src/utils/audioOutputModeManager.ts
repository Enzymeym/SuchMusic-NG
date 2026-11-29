/**
 * 统一音频输出模式管理器
 *
 * 管理三种音频输出模式之间的切换：
 * 1. Web Audio — 使用浏览器内置 AudioContext（跨平台默认）
 * 2. WASAPI Shared — 通过 WASAPI 共享模式输出（仅 Windows）
 * 3. WASAPI Exclusive — 通过 WASAPI 独占模式输出（仅 Windows，最低延迟、bit-perfect）
 *
 * v2 起 WASAPI 由原生引擎整体接管解码/重采样/DSP/输出，这里只负责
 * 「探测可用性 + 切模式 + 创建设备会话」，不再参与 PCM 搬运。
 */

/// 音频输出模式类型
export type AudioOutputMode = 'webaudio' | 'wasapi-shared' | 'wasapi-exclusive'

// 延迟引用，仅运行时调用（与现有 settingsStore ↔ audio-engine 的循环引用模式一致）
import { useSettingsStore } from '../stores/settingsStore'

// ====== 平台检测 ======

/** 是否运行在 Windows 平台 */
export function isWindowsPlatform(): boolean {
  return (
    (typeof process !== 'undefined' && process.platform === 'win32') ||
    (typeof navigator !== 'undefined' && (navigator?.userAgent?.includes('Windows') ?? false))
  )
}

/**
 * 获取当前平台可用的音频输出模式列表。
 *
 * **Windows 端固定使用 WASAPI**：Web Audio 不再作为可选后端（它无法提供
 * 独占/低延迟，也不走原生 DSP 链）。共享/独占只是同一后端下的两种会话方式。
 */
export function getAvailableOutputModes(): AudioOutputMode[] {
  if (isWindowsPlatform()) {
    return ['wasapi-shared', 'wasapi-exclusive']
  }
  return ['webaudio']
}

/**
 * 把输出模式归一到当前平台允许的取值。
 *
 * Windows 上任何来源的 `webaudio`（旧版设置、向导残留、外部调用）都收敛到
 * `wasapi-shared`。所有「写入模式」的入口都应经过这里，避免各调用点各写一套判断。
 */
export function coerceOutputMode(mode: AudioOutputMode): AudioOutputMode {
  if (isWindowsPlatform() && mode === 'webaudio') return 'wasapi-shared'
  return mode
}

/** 获取平台默认音频输出模式 */
export function getDefaultOutputMode(): AudioOutputMode {
  return isWindowsPlatform() ? 'wasapi-shared' : 'webaudio'
}

/**
 * 判断当前音频输出模式是否为 Web Audio（读取设置 store）
 * @returns 是否为 Web Audio 模式；store 不可用时返回 false
 */
export function isWebAudioMode(): boolean {
  // Windows 端恒为 false：即使设置里残留 webaudio，实际输出也必须走 WASAPI。
  // 这一层兜底比「只靠设置迁移」可靠——漏迁移会让播放路径与 UI 判定不一致。
  if (isWindowsPlatform()) return false
  try {
    return useSettingsStore().playback.audioOutputMode === 'webaudio'
  } catch {
    return false
  }
}

/**
 * 判断当前是否为 WASAPI 独占模式。
 *
 * 独占模式下应用绕过系统混音器，系统音量对实际输出无效
 * （用于「低音量补偿」判断是否把系统音量计入实际响度）。
 */
export function isWasapiExclusiveMode(): boolean {
  try {
    return useSettingsStore().playback.audioOutputMode === 'wasapi-exclusive'
  } catch {
    return false
  }
}

/// 音频设备信息接口
export interface AudioDevice {
  id: string
  name: string
  isDefault: boolean
  deviceType: 'render' | 'capture'
}

/// WASAPI 引擎状态
interface WasapiEngineState {
  engineId: string | null
  isRunning: boolean
  isReady: boolean
  deviceName: string
  mode: string
}

/// 模式切换结果
export interface SwitchModeResult {
  success: boolean
  error?: string
  /// 引擎实际使用的设备 ID（可能由默认设备自动补全）
  deviceId?: string
  /// 引擎实际使用的设备名称
  deviceName?: string
  /// 引擎实际生效的模式（独占失败时会回退为共享）
  mode?: AudioOutputMode
}

/**
 * 安全获取音频引擎 API。
 *
 * v2 把设备枚举 / 探测 / 创建都收进了 `audioEngine` 命名空间，
 * 不再有独立的 `wasapi` 命名空间。
 */
interface EngineBridge {
  probe(config?: { mode?: AudioOutputMode; deviceId?: string }): Promise<{
    success: boolean
    error?: string
    format?: { sampleRate: number; channels: number }
  }>
  enumerateDevices(): Promise<{
    success: boolean
    error?: string
    devices?: Array<{ id: string; name: string; isDefault: boolean; deviceType: string }>
  }>
  setOutputConfig(config: { mode: AudioOutputMode; deviceId?: string }): Promise<{
    success: boolean
    error?: string
  }>
  create(config?: { mode?: AudioOutputMode; deviceId?: string }): Promise<{
    success: boolean
    engineId?: string
    error?: string
  }>
  destroy(): Promise<boolean>
  play(): Promise<{ success: boolean; error?: string }>
  stop(): Promise<{ success: boolean; error?: string }>
  getState(): Promise<{ success: boolean; state?: string; error?: string }>
}

function getEngineApi(): EngineBridge | null {
  try {
    return ((window as unknown as { api?: { audioEngine?: EngineBridge } }).api?.audioEngine ??
      null) as EngineBridge | null
  } catch {
    return null
  }
}

/**
 * 清洗 Rust N-API 错误消息，提取人类可读部分
 *
 * 原始格式可能是嵌套的 Rust Debug 输出，例如：
 *   "Error: 创建 WASAPI 客户端失败: InitializationError(\"...\")"
 * 此函数提取最内层的可读消息，同时保留错误码描述。
 */
export function cleanRustError(raw: string): string {
  let cleaned = raw.replace(/^Error:\s*创建\s+WASAPI\s+客户端失败:\s*/, '')
  cleaned = cleaned.replace(/^\w+\("([^"]*)"\)$/, '$1')
  return cleaned || raw
}

/**
 * 音频输出模式管理器。
 *
 * 只负责模式决策与设备选择；实际播放由 `audio-engine.ts` 通过
 * `window.api.audioEngine` 驱动。
 */
export class AudioOutputModeManager {
  /** 当前输出模式 */
  private currentMode: AudioOutputMode = getDefaultOutputMode()

  /** WASAPI 引擎状态 */
  private wasapiState: WasapiEngineState = {
    engineId: null,
    isRunning: false,
    isReady: false,
    deviceName: '',
    mode: 'Shared'
  }

  /** 模式切换回调 */
  private onModeChanged: ((mode: AudioOutputMode) => void) | null = null

  /** WASAPI 是否检测为可用 */
  private wasapiDetected = false

  /** WASAPI 不可用原因 */
  private wasapiUnavailableReason = ''

  private getApi(): EngineBridge {
    const api = getEngineApi()
    if (!api) throw new Error('音频引擎 API 未注入（preload 可能未加载）')
    return api
  }

  /**
   * 清除探测缓存
   *
   * 用户在设置页点击「重新检测」（刚更新完应用 / 刚接上外置声卡）时需要一次真实探测。
   */
  resetWasapiProbe(): void {
    this.wasapiDetected = false
    this.wasapiUnavailableReason = ''
  }

  /**
   * 检查 WASAPI 是否可用：真实打开一次设备再关闭。
   */
  async probeWasapiAvailability(): Promise<{ available: boolean; reason: string }> {
    if (this.wasapiDetected) return { available: true, reason: '' }

    try {
      const api = getEngineApi()
      if (!api) {
        this.wasapiUnavailableReason = '音频引擎 API 未注入（preload 可能未加载）'
        return { available: false, reason: this.wasapiUnavailableReason }
      }
      const mode = isWasapiExclusiveMode() ? 'wasapi-exclusive' : 'wasapi-shared'
      const result = await api.probe({ mode })
      if (result?.success) {
        this.wasapiDetected = true
        this.wasapiUnavailableReason = ''
        return { available: true, reason: '' }
      }
      this.wasapiUnavailableReason = cleanRustError(String(result?.error ?? '未知错误'))
      return { available: false, reason: this.wasapiUnavailableReason }
    } catch (err) {
      this.wasapiUnavailableReason = cleanRustError(String(err))
      return { available: false, reason: this.wasapiUnavailableReason }
    }
  }

  getMode(): AudioOutputMode {
    return this.currentMode
  }

  isWasapiMode(): boolean {
    return this.currentMode === 'wasapi-shared' || this.currentMode === 'wasapi-exclusive'
  }

  isWebAudioMode(): boolean {
    return this.currentMode === 'webaudio'
  }

  isExclusiveMode(): boolean {
    return this.currentMode === 'wasapi-exclusive'
  }

  getWasapiEngineId(): string | null {
    return this.wasapiState.engineId
  }

  /**
   * 枚举所有音频输出设备。
   */
  async enumerateDevices(): Promise<AudioDevice[]> {
    if (!isWindowsPlatform()) return []

    try {
      const api = getEngineApi()
      if (!api) return []
      const result = await api.enumerateDevices()
      if (result?.success && Array.isArray(result.devices)) {
        return result.devices.map((d) => ({
          id: d.id,
          name: d.name,
          isDefault: d.isDefault,
          deviceType: d.deviceType as 'render' | 'capture'
        }))
      }
      if (!this.wasapiUnavailableReason) {
        this.wasapiUnavailableReason = result?.error ?? '未知错误'
      }
      return []
    } catch (err) {
      if (!this.wasapiUnavailableReason) this.wasapiUnavailableReason = String(err)
      return []
    }
  }

  /**
   * 解析实际可用的输出设备（记录为空 / 设备已拔出时回退默认设备）。
   */
  async resolveDeviceId(preferredId?: string): Promise<{ deviceId?: string; deviceName?: string }> {
    if (!isWindowsPlatform()) return {}

    const devices = await this.enumerateDevices()
    if (devices.length === 0) return {}

    const trimmed = (preferredId ?? '').trim()
    const matched = trimmed ? devices.find((d) => d.id === trimmed) : undefined
    if (matched) {
      return { deviceId: matched.id, deviceName: matched.name }
    }

    const fallback = devices.find((d) => d.isDefault) ?? devices[0]
    if (!fallback) return {}

    if (trimmed) {
      console.warn(
        `[AudioOutput] 记录的输出设备不存在，自动改用${fallback.isDefault ? '默认设备' : '首个可用设备'}: ${fallback.name}`
      )
    }
    return { deviceId: fallback.id, deviceName: fallback.name }
  }

  /**
   * 切换到指定音频输出模式。
   *
   * WASAPI 模式会先真实探测设备（打开后立即关闭），再创建引擎；
   * 独占探测失败会自动尝试共享模式（同一后端内的会话降级）；
   * 共享也失败时如实返回错误，不再回退 Web Audio（Windows 端固定 WASAPI）。
   */
  async switchMode(
    mode: AudioOutputMode,
    config?: { sampleRate?: number; channels?: number; deviceId?: string }
  ): Promise<SwitchModeResult> {
    // Windows 端强制 WASAPI：旧调用点传入 webaudio 时归一到共享模式，
    // 而不是静默切到一个该平台不提供的后端。
    mode = coerceOutputMode(mode)

    // 先停掉当前会话，避免两个引擎同时占设备
    if (this.wasapiState.engineId) {
      await this.stopWasapi()
      await this.destroyWasapi()
    }

    if (mode === 'webaudio') {
      this.currentMode = 'webaudio'
      try {
        await getEngineApi()?.setOutputConfig({ mode: 'webaudio' })
      } catch {
        // 忽略：Web Audio 不依赖主进程
      }
      this.onModeChanged?.('webaudio')
      return { success: true, mode: 'webaudio' }
    }

    try {
      const api = this.getApi()
      const resolved = await this.resolveDeviceId(config?.deviceId)

      const attempt = async (
        targetMode: AudioOutputMode,
        deviceId?: string
      ): Promise<{ ok: boolean; error?: string }> => {
        const probe = await api.probe({ mode: targetMode, deviceId })
        if (!probe?.success) {
          return { ok: false, error: cleanRustError(String(probe?.error ?? '未知错误')) }
        }
        await api.setOutputConfig({ mode: targetMode, deviceId })
        const created = await api.create({ mode: targetMode, deviceId })
        if (!created?.success) {
          return { ok: false, error: cleanRustError(String(created?.error ?? '未知错误')) }
        }
        this.wasapiState = {
          engineId: created.engineId ?? null,
          isRunning: false,
          isReady: true,
          deviceName: resolved.deviceName ?? '',
          mode: targetMode === 'wasapi-exclusive' ? 'Exclusive' : 'Shared'
        }
        return { ok: true }
      }

      let result = await attempt(mode, resolved.deviceId)
      let finalMode: AudioOutputMode = mode

      // 独占失败 → 共享（设备被占用 / 不支持独占格式）
      if (!result.ok && mode === 'wasapi-exclusive') {
        console.warn('[AudioOutput] 独占模式不可用，回退共享模式:', result.error)
        result = await attempt('wasapi-shared', resolved.deviceId)
        finalMode = 'wasapi-shared'
      }

      // 指定设备失败 → 系统默认设备
      if (!result.ok && resolved.deviceId) {
        console.warn('[AudioOutput] 指定设备初始化失败，尝试默认设备:', result.error)
        result = await attempt(finalMode, undefined)
      }

      if (result.ok) {
        this.currentMode = finalMode
        this.wasapiDetected = true
        this.wasapiUnavailableReason = ''
        this.onModeChanged?.(finalMode)
        return {
          success: true,
          deviceId: resolved.deviceId,
          deviceName: this.wasapiState.deviceName,
          mode: finalMode
        }
      }

      this.wasapiUnavailableReason = result.error ?? '未知错误'
      // 不再回退 Web Audio：Windows 端固定 WASAPI，失败就如实上报，
      // 由设置页提示用户换设备/模式；悄悄换后端会让「设置」与实际输出不符。
      this.currentMode = finalMode
      this.onModeChanged?.(finalMode)
      return { success: false, error: this.wasapiUnavailableReason }
    } catch (err) {
      const msg = cleanRustError(String(err))
      this.wasapiUnavailableReason = msg
      this.currentMode = mode
      this.onModeChanged?.(mode)
      return { success: false, error: msg }
    }
  }

  /** 启动 WASAPI 音频流（v2 中由播放控制触发，这里只做状态标记）。 */
  async startWasapi(): Promise<{ success: boolean; error?: string }> {
    if (!this.wasapiState.engineId) {
      return { success: false, error: 'WASAPI 未初始化' }
    }
    try {
      const result = await this.getApi().play()
      if (result?.success) this.wasapiState.isRunning = true
      return result ?? { success: false, error: '未知错误' }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  /** 停止 WASAPI 音频流。 */
  async stopWasapi(): Promise<{ success: boolean; error?: string }> {
    if (!this.wasapiState.engineId) return { success: true }
    try {
      const result = await this.getApi().stop()
      this.wasapiState.isRunning = false
      return result ?? { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  }

  /**
   * v2 起 PCM 由原生侧直接消费，渲染层不再推流。
   * 保留方法仅为兼容旧调用点，调用即返回成功。
   */
  async outputAudio(
    data: Float32Array | number[],
    channels: number,
    sampleRate: number
  ): Promise<{ success: boolean; error?: string }> {
    void data
    void channels
    void sampleRate
    return { success: true }
  }

  /** v2 无独立缓冲，flush 恒成功。 */
  async flush(): Promise<{ success: boolean; error?: string }> {
    return { success: true }
  }

  /** 获取 WASAPI 引擎状态。 */
  async getWasapiState(): Promise<WasapiEngineState> {
    if (!this.wasapiState.engineId) return this.wasapiState
    try {
      const result = await this.getApi().getState()
      if (result?.success) {
        this.wasapiState.isRunning = result.state === 'playing'
        this.wasapiState.isReady = true
      }
    } catch {
      // 忽略轮询错误
    }
    return this.wasapiState
  }

  /** 销毁 WASAPI 引擎。 */
  async destroyWasapi(): Promise<void> {
    if (!this.wasapiState.engineId) return
    try {
      await this.getApi().destroy()
    } catch (err) {
      console.warn('[AudioOutput] 销毁引擎失败:', err)
    }
    this.wasapiState = {
      engineId: null,
      isRunning: false,
      isReady: false,
      deviceName: '',
      mode: 'Shared'
    }
  }

  /** 设置模式变更回调。 */
  onModeChange(callback: (mode: AudioOutputMode) => void): void {
    this.onModeChanged = callback
  }

  /** 获取引擎信息描述。 */
  getEngineDescription(): string {
    switch (this.currentMode) {
      case 'webaudio':
        return 'Web Audio API（浏览器内置）'
      case 'wasapi-shared':
        return `WASAPI 共享模式 — ${this.wasapiState.deviceName}`
      case 'wasapi-exclusive':
        return `WASAPI 独占模式 — ${this.wasapiState.deviceName}`
      default:
        return '未知'
    }
  }

  /** 释放所有资源。 */
  async dispose(): Promise<void> {
    await this.stopWasapi()
    await this.destroyWasapi()
  }
}
