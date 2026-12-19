/**
 * 修复「GBK 字节被当作 ISO-8859-1 / Latin-1 解码」产生的乱码标签。
 *
 * 大量中文 MP3 由旧抓轨/刻录工具写入 ID3v2 标签时，编码位标成 ISO-8859-1(0)，
 * 实际字节却是 GBK。lofty / music-metadata / 手动嗅探都按声明解码，结果就是
 * `242.±¦±´`（应为 `242.宝贝`）。这里只在「还原后确实是中文」时才改写，
 * 正常西文（Café / Björk）与已经正确的中文一律原样返回。
 */

const HAS_CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/
const HAS_CJK_GLOBAL = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/g
const HAS_ASCII_ALNUM = /[A-Za-z0-9]/

/**
 * 单个字符串的乱码修复。
 * 幂等：已含中文或无法按 GB18030 解出中文时原样返回。
 */
export function repairMojibake(text: string): string {
  if (!text || HAS_CJK.test(text)) return text

  // 只有全部字符都落在 Latin-1 且至少有一个高位字符，才可能是「GBK 字节被 Latin-1 解码」。
  // GBK 汉字是成对字节：高位字节应成偶数连续段；`Mötley Crüe` 这类西文的重音字母
  // 是孤立高位字节，直接排除（否则 `öt` 会被 GBK 解成「鰐」）。
  let run = 0
  let hasHigh = false
  for (let i = 0; i <= text.length; i++) {
    const code = i < text.length ? text.charCodeAt(i) : 0x20
    if (code > 0xff) return text
    if (code >= 0x80) {
      hasHigh = true
      run++
      continue
    }
    if (run > 0) {
      if (run < 2 || run % 2 !== 0) return text
      run = 0
    }
  }
  if (!hasHigh) return text

  const bytes = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i)

  let decoded: string
  try {
    decoded = new TextDecoder('gb18030', { fatal: true }).decode(bytes)
  } catch {
    return text
  }
  if (!decoded || decoded === text) return text

  const cjkCount = decoded.match(HAS_CJK_GLOBAL)?.length ?? 0
  if (cjkCount === 0) return text

  if (cjkCount === 1) {
    // 单字结果必须没有 ASCII 字母/数字混排（排除 Björk → Bj鰎k 这类西文误判），
    // 且原始串只能正好是两字节（单个 GBK 汉字）；更长的串（表情/UTF-8 乱码）
    // 偶然解成单字时不改写。
    if (HAS_ASCII_ALNUM.test(decoded) || text.length !== 2) return text
    // 例如 `Ã©`（UTF-8 的 é 被 Latin-1 解码）也能按 GBK 解成单个汉字，但原字节本身
    // 是合法 UTF-8 —— 这种 UTF-8 乱码不归这里处理。
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return text
    } catch {
      // 不是合法 UTF-8，继续按 GBK 修复
    }
  }

  return decoded
}

/** 可选字段版本：undefined / 空串原样返回，供元数据合并层直接套用 */
export function repairMojibakeOptional(text: string | undefined | null): string | undefined {
  if (typeof text !== 'string' || !text) return text ?? undefined
  return repairMojibake(text)
}
