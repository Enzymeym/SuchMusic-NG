import { describe, expect, it } from 'vitest'
import {
  formatQuality,
  normalizeQualityLabel,
  pickAudioQualityFields,
  resolveQualityLabel
} from '../quality'

describe('quality labels', () => {
  it('classifies lossy bitrates by real bitrate (never fake Hi-Res)', () => {
    expect(formatQuality(324000, 44100, undefined, 'mp3')).toBe('HQ')
    expect(formatQuality(192000, 44100, undefined, 'mp3')).toBe('HQ')
    expect(formatQuality(128000, 44100, undefined, 'mp3')).toBe('LQ')
    expect(formatQuality(999000, 44100, undefined, 'mp3')).toBe('SQ')
  })

  it('marks lossless codecs as SQ even when bitrate is under 800kbps', () => {
    expect(formatQuality(700000, 44100, 16, 'flac')).toBe('SQ')
    expect(formatQuality(650000, 48000, 16, 'ALAC')).toBe('SQ')
    expect(formatQuality(1000000, 44100, 16, 'wav')).toBe('SQ')
  })

  it('only labels Hi-Res for high-res specs', () => {
    expect(formatQuality(2304000, 48000, 24, 'flac')).toBe('Hi-Res')
    expect(formatQuality(2000000, 96000, 16, 'flac')).toBe('Hi-Res')
  })

  it('normalizes platform quality strings and derives when missing', () => {
    expect(normalizeQualityLabel('SQ无损音质')).toBe('SQ')
    expect(normalizeQualityLabel('HQ高音质')).toBe('HQ')
    expect(normalizeQualityLabel('标准音质')).toBe('LQ')
    expect(normalizeQualityLabel('臻品母带')).toBe('Hi-Res')
    expect(resolveQualityLabel({ bitrate: 324000, sampleRate: 44100, codec: 'mp3' })).toBe('HQ')
    expect(resolveQualityLabel({ quality: 'SQ无损音质' })).toBe('SQ')
  })

  it('picks quality fields for player songs', () => {
    const fields = pickAudioQualityFields({
      bitrate: 324000,
      sampleRate: 44100,
      codec: 'mp3'
    })
    expect(fields.quality).toBe('HQ')
    expect(fields.bitrate).toBe(324000)
    expect(fields.codec).toBe('mp3')
  })
})
