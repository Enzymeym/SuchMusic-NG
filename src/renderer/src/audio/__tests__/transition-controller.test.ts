import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * 智能过渡状态收尾回归测试。
 *
 * 背景：player.isTransitioning 只由 TransitionController.finishTransition() 清除。
 * 一旦引擎的 onCrossfadeComplete 通知丢失（引擎被重建、过渡被中断、收尾触发源耗尽），
 * 状态会永久卡在 true，UI 上的「智能过渡中」直到手动再切一首歌才消失。
 *
 * 这里把控制器之外的依赖全部 mock 掉，只验证状态收尾逻辑本身。
 */
const { playerMock, audioEngineMock } = vi.hoisted(() => {
  const playerMock = {
    transitionEnabled: true,
    transitionType: 'smart',
    transitionDuration: 3000,
    transitionCurve: 'equalPower',
    transitionBassSwap: true,
    transitionBeatAlign: true,
    isPlaying: true,
    isTransitioning: false,
    currentSong: null,
    playlist: [],
    getNextSong: vi.fn(),
    setTransitioning: vi.fn(),
    setTransitionConsumed: vi.fn(),
    setPosition: vi.fn(),
    setDuration: vi.fn(),
    previewTransitionSong: vi.fn(),
    finishTransition: vi.fn()
  }
  const audioEngineMock = {
    isCrossfading: false,
    currentAudioBuffer: null,
    nextAudioBuffer: null,
    setOnCrossfadeComplete: vi.fn(),
    beginCrossfade: vi.fn(() => true),
    cancelCrossfade: vi.fn(),
    prepareNextTrack: vi.fn(async () => true),
    getDurationMs: vi.fn(() => 0),
    loadNextFromArrayBuffer: vi.fn(),
    setNextAudioBuffer: vi.fn()
  }
  return { playerMock, audioEngineMock }
})

vi.mock('../../stores/playerStore', () => ({ usePlayerStore: () => playerMock }))
vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: () => ({ playback: { audioOutputMode: 'webaudio' } })
}))
vi.mock('../../utils/lyric/lyricParser', () => ({ getFirstLyricLineStartSec: () => 0 }))
vi.mock('../audio-engine', () => ({ audioEngine: audioEngineMock }))
vi.mock('../transition-plan-cache', () => ({ lookupPlan: () => null }))
vi.mock('../../../../shared/audio/transition-dsp', () => ({
  BPM_ANALYSIS_WINDOW_SEC: 30,
  BEAT_TRIGGER_MARGIN_MS: 2000,
  CONTENT_ANALYSIS_SEC: 30,
  GRID_MIN_CONFIDENCE: 0.5,
  STRETCH_APPLY_SEC: 10,
  STRETCH_HEAD_SEC: 30,
  TAIL_ANALYSIS_SEC: 30,
  analyzeContentStartAsync: vi.fn(),
  analyzeKeyAsync: vi.fn(),
  analyzeTail: vi.fn(),
  computeTransitionPlan: vi.fn(),
  estimateBeatGrid: vi.fn(),
  estimateBpm: vi.fn(),
  timeStretchPcmAsync: vi.fn()
}))

import { TransitionController } from '../transition-controller'

/** 控制器用 window.setTimeout 排程；node 测试环境下需要补一个指向全局定时器的 window */
const stubWindow = (): void => {
  vi.stubGlobal('window', {
    setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id)
  })
}

describe('TransitionController 过渡状态收尾', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    stubWindow()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    playerMock.isTransitioning = false
    audioEngineMock.isCrossfading = false
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** 取出 init 注册到引擎的完成回调 */
  const getCompleteCallback = (controller: TransitionController): (() => void) => {
    controller.init()
    const calls = audioEngineMock.setOnCrossfadeComplete.mock.calls
    const cb = calls[calls.length - 1]?.[0]
    expect(typeof cb).toBe('function')
    return cb as () => void
  }

  it('完成回调走早退分支时也必须复位 isTransitioning（控制器状态已被中断清空）', () => {
    const controller = new TransitionController()
    const complete = getCompleteCallback(controller)

    playerMock.isTransitioning = true
    // 模拟 abort / 引擎重建：executed 与 pendingSong 都被清掉，只能走早退分支
    complete()

    expect(playerMock.setTransitioning).toHaveBeenCalledWith(false)
  })

  it('正常收到完成回调时完整收尾（更新曲目 + 复位状态）', () => {
    const controller = new TransitionController()
    const complete = getCompleteCallback(controller)
    const next = { id: 2, title: '下一首' }
    ;(controller as any).executed = true
    ;(controller as any).pendingSong = next
    ;(controller as any).pendingIndex = 1
    playerMock.isTransitioning = true

    complete()

    expect(playerMock.finishTransition).toHaveBeenCalledWith(next, 1)
    expect(playerMock.setTransitioning).toHaveBeenCalledWith(false)
    expect((controller as any).pendingSong).toBeNull()
  })

  it('完成通知丢失时由兜底定时器自动清除过渡状态（无需再切一首歌）', () => {
    const controller = new TransitionController()
    getCompleteCallback(controller)
    const next = { id: 2, title: '下一首' }
    ;(controller as any).executed = true
    ;(controller as any).pendingSong = next
    ;(controller as any).pendingIndex = 1
    playerMock.isTransitioning = true
    ;(controller as any).armFinishGuard(0, 1000)

    // 宽限期内不应提前收尾
    vi.advanceTimersByTime(1000 + 1200 - 1)
    expect(playerMock.setTransitioning).not.toHaveBeenCalledWith(false)

    // 完成通知始终没来：兜底接管
    vi.advanceTimersByTime(2)
    expect(playerMock.setTransitioning).toHaveBeenCalledWith(false)
    expect(playerMock.finishTransition).toHaveBeenCalledWith(next, 1)
  })

  it('引擎仍在交叉淡化时兜底续等，不抢在引擎收尾前切走状态', () => {
    const controller = new TransitionController()
    getCompleteCallback(controller)
    ;(controller as any).executed = true
    ;(controller as any).pendingSong = { id: 2, title: '下一首' }
    audioEngineMock.isCrossfading = true
    ;(controller as any).armFinishGuard(0, 1000)

    vi.advanceTimersByTime(1000 + 1200 + 1)
    expect(playerMock.finishTransition).not.toHaveBeenCalled()

    // 引擎收尾后完成通知仍未送达，下一轮检查接管
    audioEngineMock.isCrossfading = false
    vi.advanceTimersByTime(500 + 1)
    expect(playerMock.setTransitioning).toHaveBeenCalledWith(false)
  })

  it('abort / dispose 会清掉未触发的兜底定时器', () => {
    const controller = new TransitionController()
    getCompleteCallback(controller)
    ;(controller as any).executed = true
    ;(controller as any).armFinishGuard(0, 1000)

    controller.abort()
    expect((controller as any).finishTimer).toBeNull()

    ;(controller as any).executed = true
    ;(controller as any).armFinishGuard(0, 1000)
    controller.dispose()
    expect((controller as any).finishTimer).toBeNull()
    expect(audioEngineMock.setOnCrossfadeComplete).toHaveBeenCalledWith(null)
  })
})
