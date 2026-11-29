/**
 * 分析用流式解码：只保留「头部 / 尾部」两个窗口，内存与曲长无关。
 *
 * 为什么不用 `decode_audio_to_pcm`（整曲）：5 分钟立体声约 85MB，
 * 串行分析一张十几首的专辑会不断制造大对象。流式解码把峰值压到
 * headSec + tailSec 两段单声道窗口（约 10MB），与曲目数量无关。
 *
 * 本文件运行在 utilityProcess 内，**不碰 electron.app**：原生模块绝对路径
 * 由主进程通过 init 消息传入，这里直接 require。
 */

import { normalizePcmData } from '../nativeDecoder'

/** 子进程侧需要的最小解码器接口 */
export interface StreamDecoder {
  decode_audio_stream?: (path: string, cb: (chunk: unknown) => void) => void
  decodeAudioStream?: (path: string, cb: (chunk: unknown) => void) => void
}

/** 解码出的分析窗口 */
export interface DecodedWindows {
  /** 头部窗口（单声道，覆盖曲目开头 headSec 秒） */
  head: Float32Array
  /** 尾部窗口（单声道，覆盖曲目结尾 tailSec 秒） */
  tail: Float32Array
  sampleRate: number
  durationMs: number
  /** 尾部窗口在整曲中的起始时间（秒） */
  tailStartSec: number
}

const DEFAULT_TIMEOUT_MS = 90_000
/** 流式解码单块帧数（与主进程 ipc/volumeBalance.ts 的判据保持一致） */
const FRAMES_PER_CHUNK = 2048

/** 按绝对路径加载解码器（子进程内） */
export function loadDecoderFromPath(modulePath: string): StreamDecoder {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require(modulePath) as StreamDecoder & { default?: StreamDecoder }
  const fn = mod?.decode_audio_stream ?? mod?.decodeAudioStream ?? mod?.default?.decode_audio_stream
  if (typeof fn !== 'function') {
    throw new Error('解码器未导出 decode_audio_stream')
  }
  return { decode_audio_stream: fn }
}

const readStreamFn = (
  decoder: StreamDecoder
): ((path: string, cb: (chunk: unknown) => void) => void) | undefined =>
  decoder.decode_audio_stream ?? decoder.decodeAudioStream

/**
 * 流式解码并抽取头部 / 尾部窗口。
 * @throws 解码器不可用、文件无法解码、超时
 */
export function decodeWindows(
  decoder: StreamDecoder,
  filePath: string,
  headSec: number,
  tailSec: number,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<DecodedWindows> {
  const stream = readStreamFn(decoder)
  if (!stream) return Promise.reject(new Error('解码器不支持流式解码'))

  return new Promise<DecodedWindows>((resolve, reject) => {
    let sampleRate = 0
    let headCap = 0
    let tailCap = 0
    let headBuf: Float32Array | null = null
    let tailBuf: Float32Array | null = null
    let headLen = 0
    let tailWrite = 0
    let totalFrames = 0
    let settled = false

    const timer = setTimeout(() => fail(new Error('解码超时')), timeoutMs)

    function fail(error: Error): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    }

    function finish(): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!headBuf || !tailBuf || sampleRate <= 0 || totalFrames <= 0) {
        reject(new Error('未解出任何音频数据'))
        return
      }
      // 尾部环形缓冲按写入顺序展开
      const keep = Math.min(totalFrames, tailCap)
      const tail = new Float32Array(keep)
      if (keep > 0) {
        const start = (tailWrite - keep + tailCap) % tailCap
        for (let i = 0; i < keep; i++) {
          tail[i] = tailBuf[(start + i) % tailCap]
        }
      }
      const durationSec = totalFrames / sampleRate
      resolve({
        head: headBuf.subarray(0, headLen),
        tail,
        sampleRate,
        durationMs: Math.round(durationSec * 1000),
        tailStartSec: Math.max(0, durationSec - keep / sampleRate)
      })
    }

    /** 把交错块下混为单声道并写入两个窗口 */
    function push(data: Float32Array, channels: number): void {
      const frames = Math.floor(data.length / channels)
      if (frames <= 0) return

      for (let f = 0; f < frames; f++) {
        let sum = 0
        const base = f * channels
        for (let c = 0; c < channels; c++) sum += data[base + c]
        const mono = sum / channels

        // 头部窗口（只写一次，之后 headLen 即到顶）
        if (headLen < headCap && headBuf) headBuf[headLen++] = mono

        // 尾部环形缓冲
        if (tailBuf) {
          tailBuf[tailWrite] = mono
          tailWrite = (tailWrite + 1) % tailCap
        }
      }
      totalFrames += frames
    }

    try {
      stream(filePath, (chunkRaw: unknown) => {
        if (settled) return
        const chunk = chunkRaw as {
          data?: unknown
          channels?: number
          sample_rate?: number
          sampleRate?: number
          finished?: boolean
        } | null

        const data = normalizePcmData(chunk?.data)
        if (data && data.length > 0) {
          if (sampleRate <= 0) {
            const sr = Number(chunk?.sample_rate ?? chunk?.sampleRate)
            sampleRate = Number.isFinite(sr) && sr > 0 ? sr : 44_100
            headCap = Math.max(1, Math.floor(headSec * sampleRate))
            tailCap = Math.max(1, Math.floor(tailSec * sampleRate))
            headBuf = new Float32Array(headCap)
            tailBuf = new Float32Array(tailCap)
          }
          const channels = Math.max(1, Number(chunk?.channels) || 2)
          push(data instanceof Float32Array ? data : Float32Array.from(data as ArrayLike<number>), channels)
        }

        // 与主进程流式判据一致：显式 finished，或出现未满块
        const isLast =
          !!chunk?.finished ||
          (data && data.length > 0 && data.length < FRAMES_PER_CHUNK * Math.max(1, Number(chunk?.channels) || 2))
        if (isLast) finish()
      })
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
  })
}
