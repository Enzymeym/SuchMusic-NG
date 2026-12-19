import { describe, expect, it } from 'vitest'
import { repairMojibake, repairMojibakeOptional } from '../textEncoding'
import { normalizeTags } from '../../services/tagReaderCore'

describe('repairMojibake', () => {
  it('repairs GBK tags mislabeled as ISO-8859-1 (issue #4 attachment)', () => {
    // 242.宝贝.mp3 实际 ID3：TIT2 / TPE1 / TALB 都用编码 0(ISO-8859-1) 写 GBK 字节
    expect(repairMojibake('242.±¦±´')).toBe('242.宝贝')
    expect(repairMojibake('ËïÂ¶')).toBe('孙露')
    expect(repairMojibake('ÂÉ¶¯³µÔØÒôÀÖ')).toBe('律动车载音乐')
  })

  it('leaves already-correct Chinese untouched', () => {
    expect(repairMojibake('242.宝贝')).toBe('242.宝贝')
    expect(repairMojibake('孙露')).toBe('孙露')
  })

  it('does not corrupt ordinary Latin-1 accented names', () => {
    expect(repairMojibake('Café')).toBe('Café')
    expect(repairMojibake('Björk')).toBe('Björk')
    expect(repairMojibake('Naïve')).toBe('Naïve')
    expect(repairMojibake('Mötley Crüe')).toBe('Mötley Crüe')
  })

  it('does not turn UTF-8-as-Latin1 mojibake into random Chinese', () => {
    expect(repairMojibake('CafÃ©')).toBe('CafÃ©')
    expect(repairMojibake('ðŸŽµ')).toBe('ðŸŽµ')
  })

  it('ignores plain ASCII and empty values', () => {
    expect(repairMojibake('')).toBe('')
    expect(repairMojibake('242. Track')).toBe('242. Track')
    expect(repairMojibakeOptional(undefined)).toBeUndefined()
    expect(repairMojibakeOptional('ËïÂ¶')).toBe('孙露')
  })

  it('repairs tags at the native reader normalization boundary', () => {
    const tags = normalizeTags({
      title: '242.±¦±´',
      artist: 'ËïÂ¶',
      artists: ['ËïÂ¶'],
      album: 'ÂÉ¶¯³µÔØÒôÀÖ',
      comment: 'good',
      durationMs: 129228
    })
    expect(tags?.title).toBe('242.宝贝')
    expect(tags?.artist).toBe('孙露')
    expect(tags?.artists).toEqual(['孙露'])
    expect(tags?.album).toBe('律动车载音乐')
    expect(tags?.comment).toBe('good')
  })
})
