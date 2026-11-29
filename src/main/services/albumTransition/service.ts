/**
 * 专辑过渡分析服务（主进程侧）
 *
 * 只做四件事：解析原生解码器路径 → fork 子进程 → 转发进度 → 把结果写进
 * `library_meta`。真正的解码与评分全在 `albumTransition/entry.ts`。
 */

import { BrowserWindow, utilityProcess, type UtilityProcess } from 'electron'
import { join } from 'path'
import {
  ALBUM_TRANSITION_CHANNELS,
  ALBUM_TRANSITION_META_PREFIX
} from '../../../shared/albumTransition/channels'
import {
  ALBUM_TRANSITION_DSP_VERSION,
  type AlbumTransitionAnalysis,
  type AlbumTransitionChildMessage,
  type AlbumTransitionDoneEvent,
  type AlbumTransitionHostCommand,
  type AlbumTransitionProgress,
  type AlbumTransitionTask
} from '../../../shared/albumTransition/types'
import { getLibraryDb, getMeta, setMeta } from '../library/db'
import { tryLoadNativeModule } from '../nativeModuleLoader'

/** 启动分析的入参 */
export interface StartAlbumAnalysisInput {
  albumKey: string
  albumName: string
  albumArtist: string
  tracks: AlbumTransitionTask[]
  userTransitionMs: number
  beatAlignEnabled: boolean
}

interface RunningJob {
  albumKey: string
  child: UtilityProcess | null
  killed: boolean
}

let job: RunningJob | null = null

/** 子进程脚本路径：与 index.js 同目录（多入口产物，见 electron.vite.config.ts） */
function scriptPath(): string {
  return join(__dirname, 'album-transition.js')
}

/** 广播到所有窗口（窗口销毁时忽略） */
function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      win.webContents.send(channel, payload)
    } catch {
      /* 窗口正在销毁，忽略 */
    }
  }
}

/** 解析 symphonia 解码器绝对路径（失败返回 null） */
function resolveDecoderPath(): string | null {
  const loaded = tryLoadNativeModule({
    label: 'symphonia_napi_decoder',
    filenames: ['symphonia_napi_decoder.node']
  })
  return loaded?.path ?? null
}

function metaKey(albumKey: string): string {
  return `${ALBUM_TRANSITION_META_PREFIX}${albumKey}`
}

/** 读取已保存的分析结果（版本不符 / 解析失败一律视为未分析） */
export function getAlbumAnalysis(albumKey: string): AlbumTransitionAnalysis | null {
  const conn = getLibraryDb()
  if (!conn || !albumKey) return null
  try {
    const raw = getMeta(conn, metaKey(albumKey))
    if (!raw) return null
    const parsed = JSON.parse(raw) as AlbumTransitionAnalysis
    if (parsed?.dspVersion !== ALBUM_TRANSITION_DSP_VERSION) return null
    if (!Array.isArray(parsed.pairs)) return null
    return parsed
  } catch (error) {
    console.warn('[album-transition] 读取分析结果失败:', error)
    return null
  }
}

/** 撤销：删除已保存结果 */
export function clearAlbumAnalysis(albumKey: string): boolean {
  const conn = getLibraryDb()
  if (!conn || !albumKey) return false
  try {
    conn.prepare('DELETE FROM library_meta WHERE key = ?').run(metaKey(albumKey))
    return true
  } catch (error) {
    console.warn('[album-transition] 删除分析结果失败:', error)
    return false
  }
}

/** 是否有分析在进行 */
export function isAlbumAnalysisRunning(): boolean {
  return !!job
}

/** 取消当前分析（子进程可能卡在同步 DSP 里，给 3s 宽限后强杀） */
export function cancelAlbumAnalysis(): void {
  const current = job
  if (!current) return
  try {
    current.child?.postMessage({ type: 'cancel' } satisfies AlbumTransitionHostCommand)
  } catch {
    /* ignore */
  }
  setTimeout(() => {
    finishJob(current, { albumKey: current.albumKey, success: false, error: '已取消' })
  }, 3000)
}

function finishJob(current: RunningJob, event: AlbumTransitionDoneEvent): void {
  // 身份校验：同一专辑的重算会替换 job，旧任务的回调必须失效
  if (job !== current) return
  job = null
  if (!current.killed) {
    current.killed = true
    try {
      current.child?.kill()
    } catch {
      /* ignore */
    }
  }
  broadcast(ALBUM_TRANSITION_CHANNELS.done, event)
}

/**
 * 启动分析。
 * @returns `{ started: false, error }` 表示未能启动（解码器缺失 / 参数非法 / 进程启动失败）
 */
export function startAlbumAnalysis(
  input: StartAlbumAnalysisInput
): { started: boolean; error?: string } {
  const { albumKey, tracks } = input
  if (!albumKey) return { started: false, error: '缺少专辑标识' }
  if (!Array.isArray(tracks) || tracks.length < 2) {
    return { started: false, error: '可用曲目不足 2 首，无法分析过渡' }
  }

  // 同一时刻只允许一个分析任务：新的请求直接顶掉旧的
  if (job) cancelAlbumAnalysis()

  const decoderModulePath = resolveDecoderPath()
  if (!decoderModulePath) {
    return { started: false, error: '未找到本地解码器，请先运行 `npm run build:native` 后重启应用' }
  }

  let child: UtilityProcess | null = null
  try {
    child = utilityProcess.fork(scriptPath(), [], {
      serviceName: 'such-music-album-transition'
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[album-transition] 启动分析进程失败:', error)
    return { started: false, error: `启动分析进程失败：${message}` }
  }

  const current: RunningJob = { albumKey, child, killed: false }
  job = current

  let lastProgressAt = 0
  const post = (command: AlbumTransitionHostCommand): void => {
    try {
      child?.postMessage(command)
    } catch (error) {
      console.warn('[album-transition] 向分析进程发消息失败:', error)
    }
  }

  child.on('message', (message: unknown) => {
    const msg = message as AlbumTransitionChildMessage
    if (!msg || typeof msg !== 'object') return

    switch (msg.type) {
      case 'ready':
        post({
          type: 'init',
          payload: {
            albumKey,
            albumName: input.albumName,
            albumArtist: input.albumArtist,
            tasks: tracks,
            decoderModulePath,
            userTransitionMs: input.userTransitionMs,
            beatAlignEnabled: input.beatAlignEnabled
          }
        })
        break

      case 'progress': {
        // 节流 150ms，避免 IPC 刷屏
        const now = Date.now()
        if (now - lastProgressAt < 150) return
        lastProgressAt = now
        const progress: AlbumTransitionProgress = msg.progress
        broadcast(ALBUM_TRANSITION_CHANNELS.progress, progress)
        break
      }

      case 'result': {
        const analysis = msg.analysis
        analysis.albumKey = albumKey
        analysis.albumName = input.albumName
        analysis.albumArtist = input.albumArtist
        const conn = getLibraryDb()
        if (conn) {
          try {
            setMeta(conn, metaKey(albumKey), JSON.stringify(analysis))
          } catch (error) {
            console.error('[album-transition] 保存分析结果失败:', error)
          }
        } else {
          console.warn('[album-transition] 曲库不可用，分析结果仅本次会话有效')
        }
        finishJob(current, { albumKey, success: true, analysis })
        break
      }

      case 'error':
        console.error('[album-transition] 分析进程报错:', msg.error)
        finishJob(current, { albumKey, success: false, error: msg.error })
        break

      default:
        break
    }
  })

  child.on('exit', (code: number) => {
    finishJob(current, {
      albumKey,
      success: false,
      error: `分析进程异常退出（code ${code}）`
    })
  })

  // 看门狗：极度保守的上限，防止解码卡死导致任务永远挂着
  const watchdogMs = Math.min(30 * 60_000, Math.max(120_000, tracks.length * 90_000))
  setTimeout(() => {
    finishJob(current, { albumKey, success: false, error: '分析超时' })
  }, watchdogMs).unref?.()

  return { started: true }
}
