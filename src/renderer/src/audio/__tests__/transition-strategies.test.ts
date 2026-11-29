import { describe, expect, it } from 'vitest'
import { ALL_STRATEGIES, evaluatePair, type EvaluatePairOptions } from '../../../../shared/audio/transition-strategies'
import type { TrackFeatures } from '../../../../shared/albumTransition/types'
import type { MusicKey } from '../../../../shared/audio/transition-dsp'

const key = (root: number, mode: 'major' | 'minor' = 'major'): MusicKey => ({
  root,
  mode,
  name: 'C',
  camelot: mode === 'major' ? '8B' : '8A',
  confidence: 0.8
})

function track(overrides: Partial<TrackFeatures> = {}): TrackFeatures {
  return {
    filePath: '/music/a.flac',
    title: 'A',
    durationMs: 240_000,
    tailBpm: 120,
    headBpm: 120,
    tailKey: key(0),
    headKey: key(0),
    headPeakRms: 0.04,
    tail: { peakRms: 0.18, decayStartSec: 232, decayRate: 0.6, onsets: [230, 232, 234] },
    headGrid: null,
    contentStartSec: 0,
    nextDownbeatSec: 0,
    ...overrides
  }
}

const opts: EvaluatePairOptions = { userTransitionMs: 3000, beatAlignEnabled: true }

describe('evaluatePair 约束', () => {
  it('正常一对曲目能产出决策', () => {
    const decision = evaluatePair(track(), track({ filePath: '/music/b.flac' }), opts)
    expect(decision).not.toBeNull()
    expect(decision!.best.score).toBeGreaterThan(0)
    expect(decision!.best.score).toBeLessThanOrEqual(1)
  })

  it('来源曲过短（< 8s）时放弃', () => {
    const decision = evaluatePair(
      track({ durationMs: 6000 }),
      track({ filePath: '/music/b.flac' }),
      opts
    )
    expect(decision).toBeNull()
  })

  it('目标曲过短（< 1.5s）时放弃', () => {
    const decision = evaluatePair(
      track(),
      track({ filePath: '/music/b.flac', durationMs: 1000 }),
      opts
    )
    expect(decision).toBeNull()
  })

  it('同一文件不与自己配对', () => {
    expect(evaluatePair(track(), track(), opts)).toBeNull()
  })

  it('所有候选都必须能在曲目结束前完成淡化', () => {
    const decision = evaluatePair(track(), track({ filePath: '/music/b.flac' }), opts)!
    for (const candidate of decision.candidates) {
      expect(candidate.plan.triggerMs + candidate.plan.transitionDurationMs).toBeLessThanOrEqual(
        240_000 + 50
      )
    }
  })
})

describe('候选策略生成', () => {
  it('尾部有自然衰减时才产出 tail-decay', () => {
    const withDecay = evaluatePair(track(), track({ filePath: '/music/b.flac' }), opts)!
    expect(withDecay.candidates.map((c) => c.strategy)).toContain('tail-decay')

    const noDecay = evaluatePair(
      track({ tail: { peakRms: 0.2, decayStartSec: -1, decayRate: 0, onsets: [] } }),
      track({ filePath: '/music/b.flac' }),
      opts
    )!
    expect(noDecay.candidates.map((c) => c.strategy)).not.toContain('tail-decay')
  })

  it('目标曲有前奏时才产出 skip-intro', () => {
    const withIntro = evaluatePair(
      track(),
      track({ filePath: '/music/b.flac', contentStartSec: 12, nextDownbeatSec: 12.5 }),
      opts
    )!
    expect(withIntro.candidates.map((c) => c.strategy)).toContain('skip-intro')

    const withoutIntro = evaluatePair(track(), track({ filePath: '/music/b.flac' }), opts)!
    expect(withoutIntro.candidates.map((c) => c.strategy)).not.toContain('skip-intro')
  })

  it('固定时长策略的触发点恰好是"曲尾倒数该时长"', () => {
    const decision = evaluatePair(track(), track({ filePath: '/music/b.flac' }), opts)!
    const fixed4 = decision.candidates.find((c) => c.strategy === 'fixed-4s')
    expect(fixed4).toBeDefined()
    expect(fixed4!.plan.triggerMs).toBe(240_000 - 4000)
    expect(fixed4!.plan.transitionDurationMs).toBe(4000)
  })

  it('候选策略顺序稳定且无重复', () => {
    const decision = evaluatePair(track(), track({ filePath: '/music/b.flac' }), opts)!
    const ids = decision.candidates.map((c) => c.strategy)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(ALL_STRATEGIES).toContain(id)
  })
})

describe('决策模型', () => {
  it('best 分数不低于 runnerUp', () => {
    const decision = evaluatePair(track(), track({ filePath: '/music/b.flac' }), opts)!
    if (decision.runnerUp) {
      expect(decision.best.score).toBeGreaterThanOrEqual(decision.runnerUp.score)
    }
  })

  it('相同输入结果稳定（幂等）', () => {
    const a = evaluatePair(track(), track({ filePath: '/music/b.flac' }), opts)!
    const b = evaluatePair(track(), track({ filePath: '/music/b.flac' }), opts)!
    expect(a.best.strategy).toBe(b.best.strategy)
    expect(a.best.score).toBeCloseTo(b.best.score, 10)
  })

  it('尾部安静 + 开头安静时 energy 因子更高', () => {
    const quiet = evaluatePair(
      track({ tail: { peakRms: 0.16, decayStartSec: 234, decayRate: 0.9, onsets: [] }, headPeakRms: 0 }),
      track({ filePath: '/music/b.flac', headPeakRms: 0.01 }),
      opts
    )!
    const loud = evaluatePair(
      track({ tail: { peakRms: 0.3, decayStartSec: -1, decayRate: 0, onsets: [] } }),
      track({ filePath: '/music/b.flac', headPeakRms: 0.3 }),
      opts
    )!
    expect(quiet.best.factors.energy).toBeGreaterThan(loud.best.factors.energy)
  })

  it('factors 各维度都落在 0~1', () => {
    const decision = evaluatePair(track(), track({ filePath: '/music/b.flac' }), opts)!
    for (const value of Object.values(decision.best.factors)) {
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThanOrEqual(1)
    }
  })
})
