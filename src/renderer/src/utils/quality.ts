const LOSSLESS_CODEC_RE =
  /(flac|ape|alac|wav|wave|aiff?|dsd|dsf|dff|wv|wavpack|tta|tak|pcm|truehd|mlp)/i

/** codec 是否可判定为无损容器/编码 */
export function isLosslessCodec(codec?: string): boolean {
  return !!codec && LOSSLESS_CODEC_RE.test(codec)
}

export const formatQuality = (
  bitrate?: number,
  sampleRate?: number,
  bitsPerSample?: number,
  codec?: string
): string => {
  if (!bitrate && !sampleRate && !bitsPerSample && !codec) return ''
  const kbps = bitrate ? bitrate / 1000 : 0
  const khz = sampleRate ? sampleRate / 1000 : 0

  // 24bit 及以上直接算 Hi-Res：无损高码率常见 kbps 并不高（如 24bit/48kHz FLAC）
  if (khz >= 88.2 || kbps >= 2500 || (bitsPerSample ?? 0) >= 24) return 'Hi-Res'
  // 无损格式即使压缩率低（如 16bit/44.1kHz FLAC 约 500~800kbps）也应标 SQ，
  // 不能按码率门槛掉到 HQ
  if (isLosslessCodec(codec)) return 'SQ'
  if (kbps >= 800) return 'SQ'
  if (kbps >= 192) return 'HQ'
  return 'LQ'
}

/** 统一在线平台音质文案 / 本地档位为界面徽章文案 */
export function normalizeQualityLabel(quality?: string): string {
  if (!quality) return ''
  const raw = quality.trim()
  if (!raw) return ''
  switch (raw) {
    case 'Standard':
    case '标准音质':
    case 'LQ':
      return 'LQ'
    case 'HQ':
    case 'HQ高音质':
      return 'HQ'
    case 'SQ':
    case 'SQ无损音质':
      return 'SQ'
    case 'Hi-Res':
    case '臻品母带':
      return 'Hi-Res'
    default:
      return raw
  }
}

export interface AudioQualityMeta {
  quality?: string
  codec?: string
  bitrate?: number
  sampleRate?: number
  bitsPerSample?: number
}

/**
 * 从歌曲元数据解析实际音质徽章文案（空串表示无法判定，不显示）。
 * 优先使用已标明的 quality；缺失时按码率/采样率/位深/编码推导。
 */
export function resolveQualityLabel(meta?: AudioQualityMeta | null): string {
  if (!meta) return ''
  const declared = normalizeQualityLabel(meta.quality)
  if (declared) return declared
  return formatQuality(meta.bitrate, meta.sampleRate, meta.bitsPerSample, meta.codec)
}

/**
 * 把歌曲对象上的音质相关字段整理进播放器歌曲，避免播放页只能写死标签。
 * quality 统一归一成 LQ/HQ/SQ/Hi-Res；其余技术参数原样透传。
 */
export function pickAudioQualityFields(meta?: AudioQualityMeta | null): AudioQualityMeta {
  if (!meta) return {}
  const quality = resolveQualityLabel(meta)
  return {
    quality: quality || undefined,
    codec: meta.codec,
    bitrate: meta.bitrate,
    sampleRate: meta.sampleRate,
    bitsPerSample: meta.bitsPerSample
  }
}

/**
 * 技术参数文案，用于文件夹/歌曲详情等需要「说清楚这到底是什么文件」的地方。
 * 例：`FLAC · 24bit/96kHz · 2304kbps`
 */
export const formatTechSpec = (track: {
  codec?: string
  bitsPerSample?: number
  sampleRate?: number
  bitrate?: number
}): string => {
  const parts: string[] = []
  if (track.codec) parts.push(track.codec)
  if (track.bitsPerSample && track.sampleRate) {
    parts.push(`${track.bitsPerSample}bit/${Math.round(track.sampleRate / 100) / 10}kHz`)
  } else if (track.sampleRate) {
    parts.push(`${Math.round(track.sampleRate / 100) / 10}kHz`)
  }
  if (track.bitrate) parts.push(`${Math.round(track.bitrate / 1000)}kbps`)
  return parts.join(' · ')
}

export const calculateBitrate = (size: number, duration: number): number => {
  if (!size || !duration || duration <= 0) return 0
  return (size * 8) / duration
}
