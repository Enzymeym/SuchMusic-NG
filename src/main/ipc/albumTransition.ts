/**
 * 专辑过渡分析 IPC
 *
 * 约定与 `ipc/library.ts` 一致：
 * - `registerAlbumTransitionHandlers()` 统一注册；
 * - 查询类失败返回空值（null / false），写操作类返回结构化结果让渲染层提示。
 */

import { ipcMain } from 'electron'
import { ALBUM_TRANSITION_CHANNELS } from '../../shared/albumTransition/channels'
import {
  cancelAlbumAnalysis,
  clearAlbumAnalysis,
  getAlbumAnalysis,
  startAlbumAnalysis
} from '../services/albumTransition/service'

interface AnalyzePayload {
  albumKey?: unknown
  albumName?: unknown
  albumArtist?: unknown
  tracks?: unknown
  userTransitionMs?: unknown
  beatAlignEnabled?: unknown
}

function toTaskList(raw: unknown): { filePath: string; title: string }[] {
  if (!Array.isArray(raw)) return []
  const tasks: { filePath: string; title: string }[] = []
  for (const item of raw) {
    const entry = item as { filePath?: unknown; title?: unknown }
    const filePath = typeof entry?.filePath === 'string' ? entry.filePath : ''
    if (!filePath || /^https?:\/\//.test(filePath)) continue
    tasks.push({
      filePath,
      title: typeof entry?.title === 'string' ? entry.title : ''
    })
  }
  return tasks
}

export function registerAlbumTransitionHandlers(): void {
  ipcMain.handle(ALBUM_TRANSITION_CHANNELS.analyze, (_event, payload: unknown) => {
    const data = (payload ?? {}) as AnalyzePayload
    const albumKey = typeof data.albumKey === 'string' ? data.albumKey : ''
    if (!albumKey) return { started: false, error: '缺少专辑标识' }

    const tracks = toTaskList(data.tracks)
    if (tracks.length < 2) {
      return { started: false, error: '该专辑本地可用曲目不足 2 首，无法分析过渡' }
    }

    return startAlbumAnalysis({
      albumKey,
      albumName: typeof data.albumName === 'string' ? data.albumName : '',
      albumArtist: typeof data.albumArtist === 'string' ? data.albumArtist : '',
      tracks,
      userTransitionMs:
        typeof data.userTransitionMs === 'number' && Number.isFinite(data.userTransitionMs)
          ? data.userTransitionMs
          : 3000,
      beatAlignEnabled: data.beatAlignEnabled !== false
    })
  })

  ipcMain.handle(ALBUM_TRANSITION_CHANNELS.cancel, () => {
    cancelAlbumAnalysis()
    return true
  })

  ipcMain.handle(ALBUM_TRANSITION_CHANNELS.get, (_event, albumKey: unknown) => {
    const key = typeof albumKey === 'string' ? albumKey : ''
    return getAlbumAnalysis(key)
  })

  ipcMain.handle(ALBUM_TRANSITION_CHANNELS.clear, (_event, albumKey: unknown) => {
    const key = typeof albumKey === 'string' ? albumKey : ''
    return clearAlbumAnalysis(key)
  })
}
