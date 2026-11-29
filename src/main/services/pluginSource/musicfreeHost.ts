/**
 * MusicFree 插件宿主
 *
 * MusicFree 插件是一个导出固定函数集的 CommonJS 模块：
 *   module.exports = { platform, version, author, search, getMediaSource, getLyric, ... }
 * 桌面端在主进程的 vm 沙箱里执行，返回值需可序列化。
 *
 * 本宿主只接入「搜索 / 播放地址 / 歌词 / 封面」这条播放主链路；
 * 榜单、推荐歌单、评论等能力暂不暴露（能力列表如实不声明）。
 *
 * 参考：https://musicfree.catcat.work/plugin/protocol.html
 */
import { basename, extname } from 'path'
import { createSandbox, withTimeout, type Sandbox } from './sandbox'
import { normalizeQuality } from './quality'
import type {
  LyricRequest,
  LyricResult,
  PageResult,
  PicResult,
  PluginSourceInfo,
  QualityId,
  ResolveRequest,
  ResolveResult,
  SearchRequest,
  SourceCapability,
  SourceHost,
  SourceTrack
} from './types'

/** 宿主注入的依赖 */
export interface MusicFreeHostDeps {
  onLog?: (level: 'log' | 'warn' | 'error', args: any[]) => void
}

/** 单次插件调用超时 */
const CALL_TIMEOUT_MS = 30000

/** MusicFree 只有一个隐式音源，路由键固定为 `musicfree` */
const SOURCE_KEY = 'musicfree'

/** MusicFree 支持的请求音质档位 */
type MusicFreeQuality = 'low' | 'standard' | 'high' | 'super'

/** 应用音质 → MusicFree 音质 */
const QUALITY_TO_MF: Record<QualityId, MusicFreeQuality> = {
  '128k': 'standard',
  '320k': 'high',
  flac: 'super',
  flac24bit: 'super',
  hires: 'super',
  atmos: 'super',
  atmos_plus: 'super',
  master: 'super'
}

/** 本宿主持有的音质列表（用于设置页下拉） */
const SUPPORTED_QUALITIES: QualityId[] = ['128k', '320k', 'flac', 'flac24bit']

/** MusicFree 插件可以 require 的宿主依赖（官方桌面同样内置这些纯 JS 库） */
const HOST_PROVIDED_MODULES = new Set([
  'axios',
  'dayjs',
  'he',
  'crypto-js',
  'cheerio',
  'qs',
  'big-integer',
  'form-data',
  'https-proxy-agent',
  'webdav'
])

/**
 * 解析插件 require。
 *
 * MusicFree 官方插件普遍在 dist 里保留 `require("axios" | "crypto-js" | "cheerio" | "dayjs" | "he")`，
 * 由宿主提供；只放行这份白名单，避免插件借 `require('child_process')` 逃出沙箱。
 */
function requireHostModule(name: string): any {
  if (!HOST_PROVIDED_MODULES.has(name)) {
    throw new Error(
      `MusicFree 插件 require 了宿主未提供的模块: ${name}（请把该依赖打包进插件单文件）`
    )
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(name)
}

/** 由文件路径生成沙箱名（平台名要等插件执行后才知道） */
function provisionalId(filePath: string): string {
  const raw = basename(filePath, extname(filePath))
  const slug = raw.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 32) || 'plugin'
  return `mf.${slug}`
}

/** 名称 → 稳定的 key（用于插件 id / 音源别名） */
function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
  return slug || 'plugin'
}

/** 跨 realm 对象 → 可结构化克隆的纯数据（失败时退化为空对象） */
function toPlain<T>(value: T, fallback: T): T {
  try {
    return JSON.parse(JSON.stringify(value)) as T
  } catch {
    return fallback
  }
}

/** 歌手字段可能是字符串 / 数组 / 对象 */
function readArtist(item: any): string {
  const raw = item?.artist ?? item?.artists ?? item?.singer
  if (Array.isArray(raw)) return raw.map((a: any) => a?.name ?? String(a)).join(' / ')
  if (raw && typeof raw === 'object') return String(raw.name ?? '')
  return raw ? String(raw) : ''
}

/** 专辑字段可能是字符串 / 对象 */
function readAlbum(item: any): string | undefined {
  const raw = item?.album ?? item?.albumName
  if (raw && typeof raw === 'object') return raw.title ? String(raw.title) : undefined
  return raw ? String(raw) : undefined
}

/** 时长：MusicFree 用 `duration`（毫秒） */
function readDuration(item: any): number | undefined {
  const raw = item?.duration ?? item?.durationMs ?? item?.dt
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

export class MusicFreeSourceHost implements SourceHost {
  readonly kind = 'musicfree' as const
  readonly filePath: string
  readonly id: string
  readonly name: string
  readonly version: string
  readonly author?: string
  readonly homepage?: string
  readonly description?: string

  private api: Record<string, any>
  private sandbox: Sandbox
  /** 封面缓存（搜索/详情返回后供歌词页兜底取图） */
  private coverCache = new Map<string, string>()

  constructor(filePath: string, code: string, deps: MusicFreeHostDeps = {}) {
    this.filePath = filePath

    const exportsObj: Record<string, any> = {}
    const moduleObj = { exports: exportsObj }
    const sandbox = createSandbox(provisionalId(filePath), {
      extra: {
        exports: exportsObj,
        module: moduleObj,
        require: (name: string) => this.requireModule(name),
        // MusicFree 提供的运行环境
        env: {
          appVersion: '1.0.0',
          os: 'windows',
          lang: 'zh-CN',
          getUserVariables: () => ({})
        }
      },
      onLog: deps.onLog,
      logScope: 'MusicFree'
    })

    try {
      // 用户从网页另存的插件可能带 BOM，vm 会把它当非法字符
      sandbox.run(code.replace(/^\uFEFF/, ''), basename(filePath), 8000)
    } catch (err) {
      throw new Error(`MusicFree 插件执行失败: ${(err as Error)?.message ?? String(err)}`)
    }

    const api =
      moduleObj.exports && Object.keys(moduleObj.exports).length > 0
        ? moduleObj.exports
        : exportsObj
    if (!api || typeof api !== 'object' || typeof api.platform !== 'string' || !api.platform) {
      throw new Error('MusicFree 插件未导出有效 platform（需要 module.exports = { platform, ... })')
    }

    this.api = api
    this.sandbox = sandbox
    this.name = api.platform
    this.id = `mf.${slugify(api.platform)}`
    this.version = String(api.version ?? '0.0.0')
    this.author = typeof api.author === 'string' ? api.author : undefined
    this.description = typeof api.description === 'string' ? api.description : undefined
    this.homepage = typeof api.srcUrl === 'string' ? api.srcUrl : undefined
  }

  /**
   * MusicFree 插件只允许运行期依赖纯 JS 库；打包产物通常已内联。
   * `axios` 在 MusicFree 模板里是宿主依赖，这里复用主进程已安装的版本。
   */
  private requireModule(name: string): any {
    return requireHostModule(name)
  }

  async init(): Promise<void> {
    // 模块在构造时已执行完毕，MusicFree 没有额外的激活步骤
  }

  async dispose(): Promise<void> {
    this.sandbox.clearTimers()
    this.coverCache.clear()
  }

  /** 调用插件方法并套上超时与错误前缀 */
  private async call<T>(method: string, args: any[]): Promise<T> {
    const fn = this.api[method]
    if (typeof fn !== 'function') {
      throw new Error(`MusicFree 插件（${this.name}）未实现 ${method}`)
    }
    return withTimeout(
      Promise.resolve(fn.apply(this.api, args)) as Promise<T>,
      CALL_TIMEOUT_MS,
      `MusicFree 插件（${this.name}）${method} 超时`
    )
  }

  // ==================== 能力 ====================

  getCapabilities(): PluginSourceInfo['capabilities'] {
    const actions: string[] = []
    if (typeof this.api.search === 'function') actions.push('search')
    // 没有 getMediaSource 时协议允许回落到 item.url / qualities[q].url
    actions.push('musicUrl')
    if (typeof this.api.getLyric === 'function') actions.push('lyric')
    if (typeof this.api.getMusicInfo === 'function' || typeof this.api.search === 'function') {
      actions.push('pic')
    }
    const source: SourceCapability = {
      key: SOURCE_KEY,
      name: this.name,
      actions,
      qualities: SUPPORTED_QUALITIES
    }
    return {
      sources: [source],
      providers: [
        {
          id: SOURCE_KEY,
          name: this.name,
          protocols: ['musicfree'],
          qualities: SUPPORTED_QUALITIES
        }
      ],
      canSearch: actions.includes('search'),
      canBrowsePlaylist: false
    }
  }

  supports(sourceKey: string | undefined, action: string): boolean {
    // MusicFree 插件只对应自己的音源，不能认领 tx/qq 等其它平台
    if (!this.matchSourceKey(sourceKey)) return false
    const source = this.getCapabilities().sources[0]
    return !!source?.actions.includes(action)
  }

  matchSourceKey(sourceKey: string | undefined): string | undefined {
    const key = (sourceKey ?? '').toLowerCase().trim()
    if (!key) return undefined
    if (key === SOURCE_KEY || key === 'mf' || key === slugify(this.name)) return SOURCE_KEY
    return undefined
  }

  /** MusicFree item → 统一曲目 */
  private itemToTrack(item: any): SourceTrack {
    const id = String(item?.id ?? '')
    const cover =
      typeof item?.artwork === 'string' && item.artwork
        ? item.artwork
        : typeof item?.pic === 'string'
          ? item.pic
          : undefined
    if (cover && id) this.setCoverCache(id, cover)
    // MusicFree 会为每个 item 自动补 platform，插件常用它做判断，持久化时补上
    const ref = toPlain<any>(item, { id })
    if (ref && typeof ref === 'object' && !ref.platform) ref.platform = this.name
    return {
      pluginId: this.id,
      providerId: SOURCE_KEY,
      sourceKey: SOURCE_KEY,
      id,
      // 原样保留 MusicFree item：getMediaSource / getLyric 只认这份数据
      ref,
      title: String(item?.title ?? '未知歌曲'),
      artist: readArtist(item) || '未知歌手',
      album: readAlbum(item),
      coverUrl: cover,
      durationMs: readDuration(item),
      playable: true
    }
  }

  private setCoverCache(id: string, url: string): void {
    this.coverCache.delete(id)
    this.coverCache.set(id, url)
    while (this.coverCache.size > 500) {
      const oldest = this.coverCache.keys().next().value
      if (oldest === undefined) break
      this.coverCache.delete(oldest)
    }
  }

  /** 解析时优先用持久化的 ref，缺失时退化为最小 item */
  private toItem(req: { id: string; ref?: unknown }): any {
    if (req.ref && typeof req.ref === 'object') return toPlain(req.ref, { id: req.id })
    return { id: req.id, platform: this.name }
  }

  // ==================== 曲目能力 ====================

  async search(req: SearchRequest): Promise<PageResult<SourceTrack>> {
    const page = Math.max(1, Number.parseInt(req.cursor ?? '1', 10) || 1)
    const result = await this.call<any>('search', [req.query, page, 'music'])
    const list: any[] = Array.isArray(result?.data)
      ? result.data
      : Array.isArray(result)
        ? result
        : []
    const isEnd = result?.isEnd !== false
    return {
      items: list.map((item) => this.itemToTrack(item)),
      nextCursor: isEnd ? undefined : String(page + 1)
    }
  }

  async resolveUrl(req: ResolveRequest): Promise<ResolveResult> {
    const item = this.toItem(req)
    const quality = QUALITY_TO_MF[normalizeQuality(req.quality)]
    let source: any = null

    if (typeof this.api.getMediaSource === 'function') {
      source = await this.call<any>('getMediaSource', [item, quality])
    }
    if (!source?.url) {
      // 协议回落：插件未实现 getMediaSource 时读取 item 自带地址
      source = item?.qualities?.[quality] ?? (item?.url ? { url: item.url } : null)
    }
    if (!source?.url || typeof source.url !== 'string') {
      throw new Error('MusicFree 插件未返回有效的播放地址')
    }

    const headers: Record<string, string> = { ...(source.headers ?? {}) }
    if (source.userAgent && !Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
      headers['user-agent'] = String(source.userAgent)
    }

    return {
      url: source.url,
      requestHeaders: Object.keys(headers).length ? headers : undefined
    }
  }

  async lyric(req: LyricRequest): Promise<LyricResult | null> {
    if (typeof this.api.getLyric !== 'function') return null
    const result = await this.call<any>('getLyric', [this.toItem(req)])
    if (!result) return null
    // 少数插件直接返回歌词文本
    if (typeof result === 'string') {
      return { lyrics: result, translatedLyrics: '', romanLyrics: '' }
    }
    const lyrics = String(result.rawLrc ?? result.lrc ?? result.lyric ?? '')
    if (!lyrics) return null
    return {
      lyrics,
      translatedLyrics: String(result.translation ?? ''),
      romanLyrics: String(result.romanLrc ?? result.romanization ?? '')
    }
  }

  async pic(req: LyricRequest): Promise<PicResult | null> {
    const cached = this.coverCache.get(req.id)
    if (cached) {
      this.setCoverCache(req.id, cached)
      return { url: cached }
    }
    if (typeof this.api.getMusicInfo === 'function') {
      try {
        const info = await this.call<any>('getMusicInfo', [this.toItem(req)])
        const cover =
          typeof info?.artwork === 'string'
            ? info.artwork
            : typeof info?.pic === 'string'
              ? info.pic
              : undefined
        if (cover) {
          this.setCoverCache(req.id, cover)
          return { url: cover }
        }
      } catch (err) {
        console.warn(`[Source:${this.id}] 获取封面失败:`, err)
      }
    }
    return null
  }
}
