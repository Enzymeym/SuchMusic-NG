<template>
  <div
    v-if="album && localSongs.length > 0"
    class="album-detail"
    :class="{ collapsed: isCollapsed }"
    :style="accentVars"
  >
    <n-scrollbar
      ref="scrollbarRef"
      style="height: 100%"
      :x-scrollable="false"
      @scroll="handleScroll"
    >
      <div ref="scrollContentRef" class="album-scroll-content">
        <!-- 封面模糊环境层：让页头与封面同色，避免白/黑底上的"贴图感" -->
        <div class="bg-layer" aria-hidden="true">
          <img :src="albumCover" class="bg-image" alt="" />
          <div class="bg-mask"></div>
        </div>

        <div class="header-section">
          <div class="header-content">
            <div class="cover-wrapper">
              <img
                :src="albumCover"
                class="cover-img"
                loading="lazy"
                decoding="async"
                alt=""
                @error="onCoverError"
              />
            </div>

            <div class="info-wrapper">
              <div class="title-row">
                <h1 class="album-title" :title="album.name">{{ album.name }}</h1>
                <n-tooltip v-if="analysis" trigger="hover" placement="bottom">
                  <template #trigger>
                    <span class="trans-badge" tabindex="0">
                      <i class="mgc_wave_line"></i>
                      智能过渡
                    </span>
                  </template>
                  {{ badgeTooltip }}
                </n-tooltip>
              </div>

              <div class="artist-row">
                <span class="artist-name">{{ albumArtist }}</span>
                <span v-if="albumYear" class="dot">·</span>
                <span v-if="albumYear" class="album-year">{{ albumYear }}</span>
              </div>

              <div class="meta-row">
                <span>{{ localSongs.length }} 首</span>
                <span v-if="totalDurationText" class="dot">·</span>
                <span v-if="totalDurationText">{{ totalDurationText }}</span>
                <template v-if="analysis">
                  <span class="dot">·</span>
                  <span class="meta-accent">
                    已分析 {{ analysis.pairs.length }} 组过渡，平均质量
                    {{ (analysis.summary.avgScore * 100).toFixed(0) }}%
                  </span>
                </template>
              </div>

              <div class="actions-row">
                <n-button
                  round
                  size="large"
                  :color="accentPalette.bg"
                  :text-color="accentPalette.text"
                  :theme-overrides="playButtonOverrides"
                  :style="{ boxShadow: `0 8px 24px ${accentPalette.shadow}` }"
                  @click="playAll"
                >
                  <template #icon>
                    <n-icon><i class="mgc_play_fill"></i></n-icon>
                  </template>
                  播放
                </n-button>

                <!-- 分析进行中 -->
                <div v-if="running" class="analysis-running">
                  <n-progress
                    type="line"
                    :percentage="progressPercent"
                    :show-indicator="false"
                    :height="4"
                    :color="accentPalette.bg"
                    rail-color="rgba(128,128,128,0.25)"
                    class="analysis-bar"
                  />
                  <span class="analysis-text">{{ progressText }}</span>
                  <n-button text size="small" @click="cancelAnalyze">取消</n-button>
                </div>

                <!-- 未分析 -->
                <n-button
                  v-else-if="!analysis"
                  round
                  size="large"
                  secondary
                  :disabled="!canAnalyze"
                  @click="startAnalyze"
                >
                  <template #icon>
                    <n-icon><i class="mgc_wave_line"></i></n-icon>
                  </template>
                  一键分析
                </n-button>

                <!-- 已分析 -->
                <template v-else>
                  <n-button round size="large" secondary @click="startAnalyze">
                    <template #icon>
                      <n-icon><i class="mgc_refresh_2_line"></i></n-icon>
                    </template>
                    重新分析
                  </n-button>
                  <n-popconfirm @positive-click="undoAnalysis">
                    <template #trigger>
                      <n-button round size="large" quaternary title="撤销分析结果">
                        <template #icon>
                          <n-icon><i class="mgc_delete_2_line"></i></n-icon>
                        </template>
                      </n-button>
                    </template>
                    撤销后智能过渡将回落到实时计算，确定撤销？
                  </n-popconfirm>
                </template>
              </div>

              <div v-if="!canAnalyze" class="hint-row">本地可用曲目不足 2 首，无法分析过渡</div>
            </div>
          </div>
        </div>

        <div class="list-section">
          <SongList
            :songs="songsForList"
            :loading="false"
            :current-playing-song-id="player.currentSong?.id ?? null"
            :transparent-header="true"
            item-variant="plain"
            @song-click="handleSongClick"
          />
        </div>
      </div>
    </n-scrollbar>
  </div>

  <div v-else class="empty-state">
    <n-empty :description="emptyText">
      <template #extra>
        <n-button style="margin-top: 8px" @click="router.push('/album')">返回专辑</n-button>
      </template>
    </n-empty>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  NButton,
  NEmpty,
  NIcon,
  NPopconfirm,
  NProgress,
  NScrollbar,
  NTooltip,
  useMessage
} from 'naive-ui'
import type { ScrollbarInst } from 'naive-ui'
import defaultCover from '@renderer/assets/default-cover.png'
import SongList from '../components/common/SongList.vue'
import { usePlaylistTheme } from '../composables/usePlaylistTheme'
import { albumCache, type AlbumInfo } from '../stores/albumCache'
import { useLocalMusicStore } from '../stores/localMusicStore'
import { usePlayerStore } from '../stores/playerStore'
import { useAlbumTransitionStore } from '../stores/albumTransitionStore'

defineOptions({ name: 'album-detail' })

interface AlbumTrack {
  id: string | number
  title: string
  artist: string
  cover?: string
  album?: string
  filePath?: string
  durationMs?: number
  year?: number
}

const route = useRoute()
const router = useRouter()
const player = usePlayerStore()
const localMusic = useLocalMusicStore()
const albumTransition = useAlbumTransitionStore()
const message = useMessage()

const albumName = computed(() => String(route.params.name ?? ''))

/**
 * 滚动位置记忆：该页不在 keep-alive include 里（`:key="route.fullPath"` 也会强制重建），
 * 用模块级 Map 保住"返回上一页再进来"的滚动位置。
 */
const scrollPositions = new Map<string, number>()

/** n-scrollbar 实例：原生条已被隐藏，滚动位置只能通过 scrollTo 读写 */
const scrollbarRef = ref<ScrollbarInst | null>(null)
const scrollY = ref(0)

/**
 * 页头收缩用「带记忆的迟滞状态」，不能用 scrollY 的硬二值 computed：
 * 页头在流内 sticky，收缩会减少约 170px 文档高度；若滚动锚定反过来修正 scrollTop，
 * 单阈值会让 collapsed 在 180px 附近两帧一次地翻转（肉眼即「来回抖」）。
 */
const COLLAPSE_ENTER = 180
const COLLAPSE_EXIT = 140
/** 页头展开/收缩的实测高度差，只用于短专辑保护 */
const COLLAPSE_DELTA = 170
const collapsed = ref(false)
const isCollapsed = computed<boolean>(() => collapsed.value)
/** 内容层 ref：用于取到 n-scrollbar 的真实滚动容器（恢复位置时读 scrollHeight） */
const scrollContentRef = ref<HTMLElement | null>(null)

const getScrollContainer = (): HTMLElement | null =>
  scrollContentRef.value?.closest<HTMLElement>('.n-scrollbar-container') ?? null

/** 短专辑保护：折叠会削掉约 170px 可滚动高度，不够就别折叠（否则 scrollTop 被钳制、塌一下又弹回） */
const canCollapse = (el: HTMLElement | null): boolean => {
  if (!el) return true
  const maxScroll = el.scrollHeight - el.clientHeight
  return maxScroll >= COLLAPSE_ENTER + COLLAPSE_DELTA + 20
}

const handleScroll = (e: Event): void => {
  const el = e.target as HTMLElement | null
  if (!el) return
  const y = el.scrollTop
  scrollY.value = y
  scrollPositions.set(albumName.value, y)

  if (collapsed.value) {
    // 收缩态要退到 140 以下才展开，40px 回差吃掉边界抖动
    collapsed.value = y > COLLAPSE_EXIT
  } else if (y >= COLLAPSE_ENTER) {
    // 只在「准备进入收缩」这一刻读一次布局，避免每个 scroll 事件强制同步布局
    collapsed.value = canCollapse(el)
  }
}

/** 恢复/重置滚动位置；内容尚未撑开时会被钳制，故统一放到 nextTick 之后 */
const restoreScroll = (top: number): void => {
  scrollbarRef.value?.scrollTo({ top, behavior: 'auto' })
}

/**
 * 从 scrollPositions 恢复位置：深链或曲库异步加载时 n-scrollbar 可能还没挂载，
 * 必须等一帧再取实例，否则 scrollTo 打在 null 上。
 */
const restoreSavedScroll = async (): Promise<void> => {
  const saved = scrollPositions.get(albumName.value)
  if (!saved) return
  await nextTick()
  // nextTick 在微任务里、浏览器绘制之前完成：这里定好折叠态，首帧就不会「先展开再收缩」；
  // 同时复用短专辑保护，避免返回短专辑时错误收缩造成一次跳动。
  collapsed.value = saved >= COLLAPSE_ENTER && canCollapse(getScrollContainer())
  // scrollY 交给容器自身的 scroll 事件更新：若内容不够高被钳制到 0，收缩态才不会错位
  restoreScroll(saved)
}

/**
 * 数据来源：内存缓存优先；缓存未命中（刷新 / 深链）时回落到 localMusicStore.albumList。
 * 之前只读缓存，导致 F5 或直接打开 /album/xxx 永远是"未找到专辑"。
 */
const album = computed<AlbumInfo | null>(() => {
  const name = albumName.value
  if (!name) return null
  const cached = albumCache.get(name)
  if (cached) return cached
  const found = localMusic.albumList.find((a) => a.name === name)
  if (!found) return null
  return {
    name: found.name,
    artist: found.artist,
    cover: found.cover,
    playCount: found.playCount,
    songs: found.songs as unknown as AlbumInfo['songs']
  }
})

/** 仅本地可用曲目：有真实文件路径且不是 http(s) 在线地址 */
const localSongs = computed<AlbumTrack[]>(() => {
  const list = (album.value?.songs ?? []) as AlbumTrack[]
  return list.filter((s) => !!s.filePath && !/^https?:\/\//.test(s.filePath))
})

const albumArtist = computed(() => localSongs.value[0]?.artist || album.value?.artist || '未知歌手')

/** 稳定的专辑键：歌手 + 专辑名（同名不同歌手不会互相覆盖） */
const albumKey = computed(() => `${albumArtist.value}||${albumName.value}`)

const coverFailed = ref(false)
const albumCover = computed(() => {
  if (coverFailed.value) return defaultCover
  const firstWithCover = localSongs.value.find((s) => s.cover)
  return firstWithCover?.cover || album.value?.cover || defaultCover
})

const onCoverError = (): void => {
  coverFailed.value = true
}

const albumYear = computed(() => {
  for (const s of localSongs.value) {
    if (s.year) return s.year
  }
  return undefined
})

const totalDurationText = computed(() => {
  const total = localSongs.value.reduce((sum, s) => sum + (s.durationMs || 0), 0)
  if (total <= 0) return ''
  const minutes = Math.round(total / 60000)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`
})

const { accentPalette } = usePlaylistTheme(() => albumCover.value)

/** 页头/按钮共享的取色变量（配合 :style 注入，替代散落的内联颜色） */
const accentVars = computed(() => ({
  '--album-accent': accentPalette.value.bg,
  '--album-accent-text': accentPalette.value.text,
  '--album-accent-soft': accentPalette.value.border,
  '--album-accent-shadow': accentPalette.value.shadow
}))

const playButtonOverrides = computed(() => ({
  colorHover: accentPalette.value.hover,
  colorPressed: accentPalette.value.pressed,
  colorFocus: accentPalette.value.hover,
  textColorHover: accentPalette.value.text,
  textColorPressed: accentPalette.value.text,
  textColorFocus: accentPalette.value.text
}))

const songsForList = computed(() => {
  return localSongs.value.map((s) => ({
    id: s.id ?? '',
    name: s.title,
    al: s.album ? { name: s.album } : undefined,
    ar: [{ name: s.artist || '未知歌手' }],
    dt: s.durationMs,
    picUrl: s.cover || defaultCover,
    filePath: s.filePath
  }))
})

// ====== 一键分析 ======

const analysis = computed(() => albumTransition.analysisOf(albumKey.value))
const running = computed(() => albumTransition.isRunning(albumKey.value))
const canAnalyze = computed(() => localSongs.value.length >= 2)

const progressPercent = computed(() => {
  const p = running.value ? albumTransition.running?.progress : null
  if (!p || !p.total) return 0
  return Math.min(100, Math.round((p.done / p.total) * 100))
})

const progressText = computed(() => {
  const p = albumTransition.running?.progress
  if (!p) return '准备分析…'
  const label = p.phase === 'decode' ? '解码分析' : '策略评分'
  const current = p.currentTitle ? ` · ${p.currentTitle}` : ''
  return `${label} ${p.done}/${p.total}${current}`
})

const badgeTooltip = computed(() => {
  const a = analysis.value
  if (!a) return ''
  const time = new Date(a.analyzedAt).toLocaleString()
  return `已分析 ${a.pairs.length} 组过渡 · 覆盖 ${a.summary.coveredTracks}/${a.trackCount} 首 · 平均质量 ${(a.summary.avgScore * 100).toFixed(0)}% · ${time}`
})

const emptyText = computed(() =>
  album.value ? '该专辑暂无本地可用曲目' : '未找到专辑'
)

const startAnalyze = async (): Promise<void> => {
  if (!canAnalyze.value) {
    message.warning('本地可用曲目不足 2 首，无法分析过渡')
    return
  }
  const result = await albumTransition.analyze(
    albumKey.value,
    albumName.value,
    albumArtist.value,
    localSongs.value.map((s) => ({ filePath: s.filePath!, title: s.title }))
  )
  if (!result.started) {
    message.error(result.error || '无法启动分析')
  }
}

const cancelAnalyze = async (): Promise<void> => {
  await albumTransition.cancel()
  message.info('已取消分析')
}

const undoAnalysis = async (): Promise<void> => {
  const ok = await albumTransition.clear(albumKey.value)
  if (ok) message.success('已撤销该专辑的分析结果')
  else message.error('撤销失败')
}

// ====== 播放 ======

const playAll = (): void => {
  if (!localSongs.value.length) return
  const list = localSongs.value.map((s) => ({
    id: s.id,
    title: s.title,
    artist: s.artist,
    cover: s.cover || defaultCover,
    durationMs: s.durationMs || 0,
    album: s.album,
    filePath: s.filePath,
    lyrics: ''
  }))
  player.setPlaylist(list)
  player.setCurrentSong(list[0])
}

const handleSongClick = (song: { id?: string | number; filePath?: string }): void => {
  if (!localSongs.value.length) return
  const list = localSongs.value.map((s) => ({
    id: s.id,
    title: s.title,
    artist: s.artist,
    cover: s.cover || defaultCover,
    durationMs: s.durationMs || 0,
    album: s.album,
    filePath: s.filePath,
    lyrics: ''
  }))
  const target = list.find((s) => String(s.id) === String(song.id))
  if (!target) return
  if (player.playlist.length !== list.length || player.playlist[0]?.id !== list[0]?.id) {
    player.setPlaylist(list)
  }
  player.setCurrentSong(target)
}

// ====== 生命周期 ======

onMounted(async () => {
  player.loadHistory()
  if (albumKey.value) {
    // 页面挂载即把已保存的分析结果注入过渡计划缓存
    void albumTransition.load(albumKey.value)
  }
  await restoreSavedScroll()
})

onBeforeUnmount(() => {
  scrollPositions.set(albumName.value, scrollY.value)
})

// 专辑切换（同一路由不同参数）时重载分析结果并回到顶部
watch(albumKey, (key) => {
  if (key) void albumTransition.load(key)
  scrollY.value = 0
  collapsed.value = false
  restoreScroll(0)
})

// 曲库异步加载完成后，深链也能自愈（首次进入时 albumList 可能还是空的）
watch(
  () => localMusic.albumList.length,
  () => {
    if (album.value) void restoreSavedScroll()
  }
)
</script>

<style scoped>
.album-detail {
  position: relative;
  height: 100%;
  /* 滚动交给内部 n-scrollbar：原生条不再出现（覆盖式细轨，不占布局宽度） */
  overflow: hidden;
}

/* n-scrollbar 的内容层：沿用原来的定位参照（bg-layer）与顶部留白 */
.album-scroll-content {
  position: relative;
  padding-top: 64px;
  box-sizing: border-box;
  /*
   * 关键：页头在流内 sticky，收缩会让内容总高度减少约 170px。
   * Chromium 默认滚动锚定会反向修正 scrollTop 以「保持可见列表不动」，
   * 与单阈值 collapsed 形成两帧一次的翻转循环（阈值附近来回抖）。
   * 这里把整个内容子树排除出锚点候选，斩断反馈环。
   */
  overflow-anchor: none;
}

/* 双保险：n-scrollbar 真正的滚动容器也关掉锚定 */
.album-detail :deep(.n-scrollbar-container) {
  overflow-anchor: none;
}

/* ====== 封面环境层 ====== */
.bg-layer {
  position: absolute;
  inset: 0 0 auto 0;
  height: 420px;
  pointer-events: none;
  overflow: hidden;
  z-index: 0;
}

.bg-image {
  width: 100%;
  height: 100%;
  object-fit: cover;
  filter: blur(64px) saturate(150%);
  transform: scale(1.15);
  opacity: 0.5;
}

.bg-mask {
  position: absolute;
  inset: 0;
  background: linear-gradient(
    to bottom,
    rgba(0, 0, 0, 0.12) 0%,
    rgba(0, 0, 0, 0.02) 45%,
    var(--n-body-color, #07070b) 100%
  );
}

html[data-theme='light'] .bg-image {
  opacity: 0.34;
}

html[data-theme='light'] .bg-mask {
  background: linear-gradient(
    to bottom,
    rgba(255, 255, 255, 0.5) 0%,
    rgba(255, 255, 255, 0.72) 45%,
    var(--n-body-color, #ffffff) 100%
  );
}

/* ====== 页头 ====== */
.header-section {
  position: sticky;
  top: 0;
  z-index: 2;
  padding: 24px 32px 20px;
  /* 只对布局属性做过渡；毛玻璃交给常驻伪元素的 opacity */
  transition: padding 0.35s cubic-bezier(0.4, 0, 0.2, 1);
}

/*
 * 磨砂层常驻（模糊半径恒定）：以前 collapsed 时把 none → blur(24px) 也放进
 * transition，Chromium 每帧重新栅格化模糊纹理、反复创建/销毁合成层，表现为闪一下。
 * 现在只淡入淡出 opacity，不插值 backdrop-filter。
 */
.header-section::before {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 0;
  background: color-mix(in srgb, var(--n-body-color, #07070b) 72%, transparent);
  backdrop-filter: blur(24px) saturate(140%);
  opacity: 0;
  transition: opacity 0.24s ease;
  pointer-events: none;
}

html[data-theme='light'] .header-section::before {
  background: rgba(255, 255, 255, 0.72);
}

.header-content {
  display: flex;
  gap: 24px;
  /* 两态统一 flex-end：切换 align-items 会让整块信息区瞬间跳位 */
  align-items: flex-end;
  position: relative;
  z-index: 1;
  max-width: 1400px;
  margin: 0 auto;
}

.cover-wrapper {
  flex-shrink: 0;
  width: 208px;
  height: 208px;
  border-radius: 14px;
  overflow: hidden;
  box-shadow:
    0 12px 40px var(--album-accent-shadow, rgba(0, 0, 0, 0.35)),
    0 0 0 1px rgba(255, 255, 255, 0.06);
  transition:
    width 0.35s cubic-bezier(0.4, 0, 0.2, 1),
    height 0.35s cubic-bezier(0.4, 0, 0.2, 1),
    border-radius 0.35s ease;
}

.cover-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  transition: transform 0.45s cubic-bezier(0.4, 0, 0.2, 1);
}

.cover-wrapper:hover .cover-img {
  transform: scale(1.04);
}

.info-wrapper {
  flex: 1;
  min-width: 0;
  padding-bottom: 4px;
}

.title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.album-title {
  margin: 0;
  font-size: 34px;
  line-height: 1.2;
  font-weight: 700;
  color: var(--n-text-color);
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  transition: font-size 0.35s cubic-bezier(0.4, 0, 0.2, 1);
}

/* 智能过渡徽标 */
.trans-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.2px;
  color: var(--album-accent-text, #fff);
  background: var(--album-accent, #2080f0);
  box-shadow: 0 2px 10px var(--album-accent-shadow, rgba(0, 0, 0, 0.3));
  cursor: default;
  user-select: none;
}

.trans-badge i {
  font-size: 13px;
}

.artist-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  font-size: 14px;
  color: var(--n-text-color-2);
}

.artist-name {
  font-weight: 500;
  color: var(--n-text-color);
}

.dot {
  opacity: 0.5;
}

.album-year {
  color: var(--n-text-color-3);
}

.meta-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
  font-size: 13px;
  color: var(--n-text-color-3);
}

.meta-accent {
  color: var(--album-accent, #2080f0);
  font-weight: 500;
}

.actions-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 20px;
  min-height: 40px;
  transition: margin-top 0.35s cubic-bezier(0.4, 0, 0.2, 1);
}

.hint-row {
  margin-top: 10px;
  font-size: 12px;
  color: var(--n-text-color-3);
}

/*
 * 次要信息行：以前 collapsed 时 display:none，瞬间抽掉 40~50px，
 * 与 0.35s 的封面/内边距过渡叠加成「先跳一格再缓动」。
 * interpolate-size 让 height:auto → 0 可过渡（Chromium 129+ / Electron 39）；
 * 老引擎退化为高度瞬切 + opacity 淡出，不会比原来更差。
 */
.artist-row,
.meta-row,
.hint-row {
  interpolate-size: allow-keywords;
  height: auto;
  overflow: hidden;
  transition:
    height 0.35s cubic-bezier(0.4, 0, 0.2, 1),
    margin-top 0.35s cubic-bezier(0.4, 0, 0.2, 1),
    opacity 0.22s ease;
}

/* 分析进度 */
.analysis-running {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  max-width: 460px;
}

.analysis-bar {
  flex: 1;
  min-width: 120px;
}

.analysis-text {
  font-size: 12px;
  color: var(--n-text-color-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 240px;
}

/* 收缩态：滚过阈值后页头压扁成工具栏 */
.album-detail.collapsed .header-section {
  padding: 10px 32px;
}

.album-detail.collapsed .header-section::before {
  opacity: 1;
}

.album-detail.collapsed .cover-wrapper {
  /* 60px 与收缩后的信息区高度（标题 20 + margin 6 + 按钮行 40）接近，
     flex-end 下封面不会明显下沉；高度差也降到 ≈166 < 进入阈值 180 */
  width: 60px;
  height: 60px;
  border-radius: 8px;
  box-shadow: 0 4px 14px var(--album-accent-shadow, rgba(0, 0, 0, 0.3));
}

.album-detail.collapsed .album-title {
  font-size: 17px;
  -webkit-line-clamp: 1;
}

.album-detail.collapsed .artist-row,
.album-detail.collapsed .meta-row,
.album-detail.collapsed .hint-row {
  height: 0;
  margin-top: 0;
  opacity: 0;
}

/* 只改可过渡的 margin-top：按钮行高度恒定，不再瞬间缩 12px */
.album-detail.collapsed .actions-row {
  margin-top: 6px;
}

/* ====== 列表 ====== */
.list-section {
  position: relative;
  z-index: 1;
  padding: 8px 24px 32px;
  max-width: 1400px;
  margin: 0 auto;
}

/* 本页已有 sticky 页头；透明表头再粘 top:0 只会藏在磨砂层后透出深色文字 */
.list-section :deep(.song-list-header) {
  position: static;
}

.empty-state {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding-top: 64px;
}

@media (max-width: 900px) {
  .header-section {
    padding: 16px 20px;
  }

  .cover-wrapper {
    width: 140px;
    height: 140px;
  }

  .album-title {
    font-size: 24px;
  }

  .list-section {
    padding: 8px 12px 24px;
  }
}
</style>
