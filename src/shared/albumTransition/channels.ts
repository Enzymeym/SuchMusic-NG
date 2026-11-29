/** 专辑过渡分析的 IPC 通道常量 */

export const ALBUM_TRANSITION_CHANNELS = {
  /** 启动分析（invoke）：{ albumKey, albumName, albumArtist, tracks } */
  analyze: 'album-transition:analyze',
  /** 取消当前分析 */
  cancel: 'album-transition:cancel',
  /** 读取已保存的分析结果（查询，失败返回 null） */
  get: 'album-transition:get',
  /** 撤销（删除已保存结果） */
  clear: 'album-transition:clear',
  /** 进度广播（主进程 → 渲染进程） */
  progress: 'album-transition:progress',
  /** 完成广播（成功/失败） */
  done: 'album-transition:done'
} as const

/** library_meta 中保存分析结果的键前缀 */
export const ALBUM_TRANSITION_META_PREFIX = 'album_transition:'
