<script setup lang="ts">
import { ref, watch, nextTick, computed, defineAsyncComponent, h } from 'vue'
import { useRouter } from 'vue-router'
import { usePlayerStore } from '../../stores/playerStore'
import { useLocalMusicStore } from '../../stores/localMusicStore'
import { useSettingsStore } from '../../stores/settingsStore'
import { audioEngine } from '../../audio/audio-engine'
// 仅打开时才展示的弹窗，按需加载以降低播放页初始内存
const SoundEffectsModal = defineAsyncComponent(() => import('../common/SoundEffectsModal.vue'))
const LyricSearchModal = defineAsyncComponent(() => import('../common/LyricSearchModal.vue'))
import defaultCover from '@renderer/assets/default-cover.png'
import {
  NIcon,
  NSlider,
  NButton,
  NDropdown,
  NPopover,
  NModal
} from 'naive-ui'
import LyricPlayer from '../common/PlayerLyrics/LyricPlayer.vue'
import ShinyText from '../common/ShinyText.vue'
const BackgroundRender = defineAsyncComponent(() => import('../common/AMLL/BackgroundRender.vue'))
// 流体渐变背景（WebGL 主 + Canvas2D 兜底），仅在背景样式为 fluid 时加载
const FluidBackground = defineAsyncComponent(
  () => import('suth-fluid-bg').then((m) => m.FluidBackground)
)
import AudioVisualizer from '../common/AudioVisualizer.vue'
import AudioVisualizerControls from '../common/AudioVisualizerControls.vue'

// 导入拆分后的模块
import { usePlayerControls } from './PlayerPage/usePlayerControls'
import { usePlayerProgress } from './PlayerPage/usePlayerProgress'
import { usePlayerVolume } from './PlayerPage/usePlayerVolume'
import { usePlayerTheme } from './PlayerPage/usePlayerTheme'
import { usePlayerLyrics } from './PlayerPage/usePlayerLyrics'
import { useWindowActive } from '../../composables/useWindowActive'
import { resolveQualityLabel } from '../../utils/quality'

// 初始化各模块
const player = usePlayerStore()
const localMusicStore = useLocalMusicStore()
const settingsStore = useSettingsStore()
const router = useRouter()

// 窗口可见性：最小化/隐藏时暂停背景渲染与歌词逐帧动画，降低后台 CPU/GPU 与内存占用
const windowActive = useWindowActive()

/**
 * 当前歌曲高清封面按需加载：
 * 本地音乐库统一常驻 256px 缩略图（列表/历史等场景足够），
 * 播放页大图与背景需要原始封面，故在切歌时按需读取该曲目高清封面并替换，
 * 缓存受 LRU 容量限制，避免高清封面在整库规模上常驻内存。
 */
watch(
  () =>
    [
      // 播放页由 PlayerBar 常驻挂载（模板根是 v-if），组件本身始终存活，
      // 因此必须显式判断「页面是否展开」，否则每次切歌都会去读原图并解码数 MB 位图
      player.isPlayerPageShown,
      player.currentSong?.id,
      player.currentSong?.filePath,
      player.currentSong?.cover
    ] as const,
  async ([shown, id, filePath, cover]) => {
    if (!shown) return
    if (id == null || !filePath) return
    // 已经是缓存中的高清封面则跳过，避免 loop
    if (cover && cover === localMusicStore.getFullCoverUrl(id)) return
    // 仅当当前封面为空或为本地封面(blob:/file:)时才补全，避免覆盖歌词搜索等在线封面
    if (cover && !cover.startsWith('blob:') && !cover.startsWith('file:')) return
    const url = await localMusicStore.loadFullCover(id, filePath)
    if (url && player.currentSong?.id === id && player.currentSong?.cover !== url) {
      player.setCover(url)
    }
  },
  { immediate: true }
)

/**
 * 播放页背景预模糊缩略图。
 *
 * 原先 `.bg-image` 直接对全屏大图做 CSS `filter: blur(100px)`：每帧都要由 GPU
 * 对 ~200 万像素做一次大半径高斯卷积，是播放页最贵的属性之一。
 * 这里改为先在 ~256px 的小画布上把模糊「烘焙」进图片，再让 CSS 把它放大铺满。
 * 模糊半径按画布宽度的 5% 计算（≈ 原 1920 宽下 100px 的视觉等效），
 * 卷积成本降到约 1/30，且之后是完全静态的位图，不再占用 GPU 合成开销。
 *
 * 跨域封面（在线 CDN 未返回 CORS 头）会使 canvas 被污染导致 toDataURL 抛异常，
 * 此时返回空串，模板回退到原图 + CSS 模糊，保证观感不丢。
 */
const blurredBgUrl = ref('')

async function bakeBlurredBackground(src: string): Promise<string> {
  if (!src) return ''

  const img = new Image()
  img.crossOrigin = 'anonymous'
  img.src = src
  try {
    if (typeof img.decode === 'function') {
      await img.decode()
    } else {
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('image load failed'))
      })
    }
  } catch {
    return ''
  }
  if (!img.naturalWidth || !img.naturalHeight) return ''

  // 缩到最长边 256px，保留原始宽高比
  const MAX_EDGE = 256
  const scale = Math.min(1, MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight))
  const w = Math.max(1, Math.round(img.naturalWidth * scale))
  const h = Math.max(1, Math.round(img.naturalHeight * scale))

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''

  // 外扩 20% 绘制，避免模糊后边缘出现透明羽化
  const over = Math.round(w * 0.2)
  const blurPx = Math.max(2, w * 0.05)
  ctx.filter = `blur(${blurPx.toFixed(1)}px) brightness(0.6)`
  ctx.drawImage(img, -over / 2, -over / 2, w + over, h + over)

  try {
    return canvas.toDataURL('image/jpeg', 0.7)
  } catch {
    // canvas 被跨域图片污染
    return ''
  }
}

watch(
  () => [player.isPlayerPageShown, player.currentSong?.cover] as const,
  async ([shown, cover]) => {
    if (!shown) return
    blurredBgUrl.value = await bakeBlurredBackground(cover || defaultCover)
  },
  { immediate: true }
)

/**
 * 播放页背景图地址（唯一来源）。
 * 模板里以它为 `:key` 驱动交叉淡入淡出：烘焙结果晚于切歌到达，
 * 因此淡入恰好发生在「新背景真正可用」的那一帧，旧背景一直保留到那时，
 * 不会出现中间的空底或误闪。
 */
const bgImageSrc = computed(() => blurredBgUrl.value || player.currentSong?.cover || defaultCover)

const {
  isControlsVisible,
  isFullscreen,
  // @ts-ignore: template ref
  playerPageRef,
  toggleFullscreen,
  togglePlay,
  handlePrev,
  handleNext,
  isFavorite,
  toggleFavorite,
  modeIcon,
  addToPlaylistDropdownOptions,
  handleAddToPlaylistSelect,
  handleTouchStart,
  handleTouchMove,
  handleTouchEnd,
  closePage,
  pauseHideControls,
  resumeHideControls
} = usePlayerControls()

const {
  progressPercent,
  displayTime,
  formatTime,
  handleProgressUpdate,
  startDrag,
  endDrag
} = usePlayerProgress()

const {
  showVolumePopover,
  volumePercent,
  volumeIcon,
  toggleVolumePopover
} = usePlayerVolume()

const {
  playerThemeColor,
  coverPalette,
  playerPageStyle
} = usePlayerTheme()

/**
 * 流体背景使用的调色板。
 * 直接复用播放页已有的封面取色结果（同一份缓存），而不是让背景组件自己再去拉封面：
 * 背景组件走的是 `<img crossOrigin>` + canvas 采样，在线 CDN 不返回 CORS 头时
 * canvas 会被污染，只能退回中性灰。这里的颜色已经由主进程/本地缓存取好，稳定可用。
 */
const fluidBackgroundColors = computed(() =>
  coverPalette.value.length ? coverPalette.value : [playerThemeColor.value]
)

const {
  currentTime,
  lyricsData,
  hasLyrics,
  translatedLyricsData,
  lyricsMode,
  lyricsBaseFontSize,
  leftPanelFlex,
  rightPanelFlex,
  lyricsFontFamily,
  activePageIndex,
  handleMainScroll,
  scrollToPage,
  fetchingLyrics,
  markManualLyricsSelected
} = usePlayerLyrics()

// 向父组件发送事件（用于打开发送播放列表抽屉）
const emit = defineEmits<{
  (e: 'open-playlist'): void
}>()

/**
 * 当前曲目实际音质徽章文案（不可判定时为空，不显示）。
 * 优先用播放对象携带的元数据；旧队列 / 历史记录快照缺少字段时，
 * 本地曲目再回查曲库最新元数据，避免展示与本曲无关的写死标签。
 */
const currentQuality = computed(() => {
  const song = player.currentSong
  if (!song) return ''
  const direct = resolveQualityLabel(song)
  if (direct) return direct
  if (song.source !== 'local' && !song.filePath) return ''
  const local = localMusicStore.songs.find(
    (s) =>
      (!!song.filePath && s.filePath === song.filePath) ||
      (song.source === 'local' && song.id != null && String(s.id) === String(song.id))
  )
  return local ? resolveQualityLabel(local) : ''
})

/**
 * 交叉淡入淡出仅在智能过渡过程中使用，其他切歌场景使用默认缩放淡化
 */
const useCrossfadeTransition = computed(() => player.isTransitioning)

/**
 * 可视化工件层高度：随「大小」设置同步放大（0.5–1.5 倍基准 60px）。
 * 之前图层高度写死 60px，而可视化画布会按大小放大，导致高强度/大尺寸下
 * 频谱柱超出图层被 overflow 裁掉（表现为「强度开高就显示不全」）。
 */
const visualizerLayerHeight = computed(
  () => `${Math.round(60 * Math.min(Math.max(settingsStore.playback.visualizerSize, 0.5), 1.5))}px`
)

/**
 * 歌词模式状态：隐藏封面，歌曲信息移到歌词顶部居中，歌词居中显示
 */
const isLyricsMode = ref(false)

/**
 * 切换歌词模式
 */
const toggleLyricsMode = () => {
  isLyricsMode.value = !isLyricsMode.value
}

/**
 * 快捷跳转到设置中的「歌词设置」分区
 */
const openLyricsSettings = () => {
  window.dispatchEvent(new CustomEvent('open-settings', { detail: { section: 'lyrics' } }))
}

// 更多菜单显示状态（移动端和桌面端独立）
const showMobileMoreMenu = ref(false)
const showDesktopMoreMenu = ref(false)

// 音效调节弹窗
const showSoundEffectsModal = ref(false)

/** 音频可视化设置弹窗 */
const showVisualizerModal = ref(false)

/** 歌词搜索选择弹窗 */
const showLyricSearchModal = ref(false)

/**
 * 处理用户从搜索结果中选择歌词
 * @param result 歌词结果
 */
const handleLyricSelect = async (result: {
  lyrics: string
  translatedLyrics: string
  romanLyrics: string
  wySongId?: string
  coverUrl?: string
  applyCover?: boolean
  applySongInfo?: boolean
  source?: 'netease' | 'qq'
  mid?: string
  name?: string
  artists?: string
  album?: string
}): Promise<void> => {
  markManualLyricsSelected()
  if (result.lyrics) {
    player.setLyrics(result.lyrics)
  }
  if (result.translatedLyrics) {
    player.setTranslatedLyrics(result.translatedLyrics)
  }

  const filePath = player.currentSong?.filePath
  const songId = player.currentSong?.id

  // 更新播放器当前歌曲信息（内存中即时生效）
  if (result.applySongInfo && player.currentSong) {
    if (result.name) player.currentSong.title = result.name
    if (result.artists) player.currentSong.artist = result.artists
    if (result.album) player.currentSong.album = result.album
  }

  if (result.applyCover && result.coverUrl) {
    player.setCover(result.coverUrl)
  }

  // 同步更新本地音乐库中对应歌曲信息
  const localSong = localMusicStore.songs.find((s) => s.id === songId)
  if (localSong) {
    if (result.applySongInfo) {
      if (result.name) localSong.name = result.name
      if (result.artists) localSong.ar = result.artists.split(' / ').map((n) => ({ name: n.trim() }))
      if (result.album) {
        if (!localSong.al) {
          localSong.al = { name: result.album }
        } else {
          localSong.al.name = result.album
        }
      }
    }
    if (result.applyCover && result.coverUrl) {
      localSong.picUrl = result.coverUrl
      if (localSong.al) {
        localSong.al.picUrl = result.coverUrl
      }
    }
  }

  if (filePath) {
    if (result.applySongInfo) {
      try {
        await window.electron.ipcRenderer.invoke('local-music:write-song-info', filePath, {
          title: result.name,
          artist: result.artists,
          album: result.album,
          lyrics: result.lyrics,
          coverUrl: result.applyCover ? result.coverUrl : undefined
        })
      } catch (e) {
        console.warn('[PlayerPage] Failed to write song info to audio file:', e)
      }
    } else if (result.applyCover && result.coverUrl) {
      try {
        await window.electron.ipcRenderer.invoke(
          'local-music:write-cover',
          filePath,
          result.coverUrl
        )
      } catch (e) {
        console.warn('[PlayerPage] Failed to write cover to audio file:', e)
      }
    }
  }

  showLyricSearchModal.value = false
}

/**
 * 歌词偏移预设选项
 */
const lyricsOffsetOptions = computed(() => {
  const offsets = [-2.0, -1.0, -0.5, 0, 0.5, 1.0, 2.0]
  return offsets.map((offset) => ({
    label: offset === 0 ? '0s（默认）' : (offset > 0 ? `+${offset}s` : `${offset}s`),
    key: `lyrics-offset-${offset}`,
    offset
  }))
})

/**
 * 播放速度预设选项
 */
const playbackRateOptions = computed(() => {
  const rates = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0]
  const active = settingsStore.playback.playbackRate
  return rates.map((rate) => {
    const current = Math.abs(rate - active) < 1e-3
    const base = rate === 1.0 ? '1.0x（正常）' : `${rate}x`
    return {
      label: current ? `${base} · 当前` : base,
      key: `playback-rate-${rate}`,
      rate
    }
  })
})

/**
 * 生成下拉菜单选项图标（mingcute 字体图标）
 */
const menuIcon = (cls: string) => () => h('i', { class: cls })

/**
 * 更多菜单选项（整合可视化 / 音效设置 / 更多功能入口）
 */
const moreMenuOptions = computed(() => [
  {
    label: '音频可视化',
    key: 'visualizer',
    icon: menuIcon('mgc_wave_line')
  },
  {
    label: '音效设置',
    key: 'sound-effects',
    icon: menuIcon('mgc_settings_2_line')
  },
  {
    type: 'divider' as const,
    key: 'divider-0'
  },
  {
    label: '歌词偏移',
    key: 'lyrics-offset-header',
    icon: menuIcon('mgc_time_line'),
    children: lyricsOffsetOptions.value
  },
  {
    label: '播放速度',
    key: 'playback-rate-header',
    icon: menuIcon('mgc_fast_forward_line'),
    children: playbackRateOptions.value
  },
  {
    type: 'divider' as const,
    key: 'divider-1'
  },
  {
    label: '搜索同名歌曲',
    key: 'search-same-name',
    icon: menuIcon('mgc_search_line'),
    disabled: !player.currentSong?.title
  }
])

/**
 * 处理更多菜单选择
 * @param key 选项键值
 */
const handleMoreMenuSelect = (key: string) => {
  showMobileMoreMenu.value = false
  showDesktopMoreMenu.value = false

  // 音频可视化设置
  if (key === 'visualizer') {
    showVisualizerModal.value = true
    return
  }

  // 音效设置
  if (key === 'sound-effects') {
    showSoundEffectsModal.value = true
    return
  }

  if (key.startsWith('lyrics-offset-')) {
    const offset = parseFloat(key.replace('lyrics-offset-', ''))
    settingsStore.playback.lyricsOffset = offset
    return
  }

  if (key.startsWith('playback-rate-')) {
    const rate = parseFloat(key.replace('playback-rate-', ''))
    settingsStore.playback.playbackRate = rate
    audioEngine.setPlaybackRate(rate)
    return
  }

  if (key === 'search-same-name') {
    const title = player.currentSong?.title
    if (title) {
      router.push({ path: '/search', query: { q: title } })
    }
    return
  }
}

// 抽屉目标元素
const drawerTarget = ref('body')
watch(
  () => player.isPlayerPageShown,
  async (val) => {
    if (val) {
      await nextTick()
      setTimeout(() => {
        drawerTarget.value = '#player-page-container'
      }, 50)
    } else {
      drawerTarget.value = 'body'
    }
  },
  { immediate: true }
)
</script>

<template>
  <Teleport to="body">
    <Transition name="player-slide">
      <div
        v-if="player.isPlayerPageShown"
        id="player-page-container"
        class="player-page"
        ref="playerPageRef"
        :style="playerPageStyle"
        @touchstart="handleTouchStart"
        @touchmove="handleTouchMove"
        @touchend="handleTouchEnd"
      >
        <!-- Background Layer：根据设置切换旧背景与 AMLL 动态背景 -->
        <!-- 窗口隐藏时整层 display:none：静态模糊背景同样占用一个合成层 -->
        <div v-show="windowActive" class="player-bg">
          <template v-if="settingsStore.playback.playerBackgroundStyle === 'amll'">
            <!-- 垫底层：AMLL 画布是带 alpha 的 WebGL 画布，且渲染器每帧先
                 clearColor(0,0,0,0) 再画，首个封面/无封面状态下整体是透明的
                 （新封面 alpha 从 0 起淡入约 500ms）。没有这层不透明底就会直接
                 透出主界面的列表与侧边栏，看起来像背景漏了。 -->
            <img
              v-if="blurredBgUrl"
              :src="blurredBgUrl"
              class="bg-image bg-image--base"
              alt=""
              aria-hidden="true"
            />
            <BackgroundRender
              :album="player.currentSong?.cover || defaultCover"
              :playing="player.isPlaying && windowActive"
              :has-lyric="!!lyricsData"
              :flow-speed="settingsStore.playback.dynamicBackgroundFlowSpeed"
              :fps="settingsStore.playback.dynamicBackgroundFps"
              :audio-reactive="settingsStore.playback.dynamicBackgroundAudioReactive"
              :render-scale="settingsStore.playback.dynamicBackgroundRenderScale"
            />
            <div class="bg-mask"></div>
          </template>
          <!-- 流体渐变背景：颜色取封面主色，靠 domain warp 让色块持续弯曲流动 -->
          <template v-else-if="settingsStore.playback.playerBackgroundStyle === 'fluid'">
            <FluidBackground
              :colors="fluidBackgroundColors"
              color-source="theme"
              :seed="player.currentSong?.id ?? 0"
              :speed="settingsStore.playback.fluidBackgroundSpeed"
              :blur="settingsStore.playback.fluidBackgroundBlur"
              :intensity="settingsStore.playback.fluidBackgroundIntensity"
              :vignette="settingsStore.playback.fluidBackgroundVignette"
              :max-fps="settingsStore.playback.dynamicBackgroundFps"
              :render-scale="settingsStore.playback.dynamicBackgroundRenderScale"
              :paused="!(player.isPlaying && windowActive)"
            />
            <div class="bg-mask"></div>
          </template>
          <template v-else>
            <!-- 切歌时交叉淡入淡出：新旧两张背景图重叠，新图淡入、旧图同步淡出 -->
            <Transition name="bg-fade">
              <img
                :key="bgImageSrc"
                :src="bgImageSrc"
                class="bg-image"
                :class="{ 'bg-image--fallback': !blurredBgUrl }"
              />
            </Transition>
            <div class="bg-mask"></div>
          </template>
        </div>

        <!-- 音频可视化层 -->
        <div
          v-if="settingsStore.playback.visualizerEnabled"
          class="visualizer-layer"
          :class="{ 'fade-out': isControlsVisible }"
          :style="{ '--visualizer-layer-height': visualizerLayerHeight }"
        >
          <AudioVisualizer
            :size="settingsStore.playback.visualizerSize"
            :intensity="settingsStore.playback.visualizerIntensity"
          />
        </div>

        <!-- Content Layer -->
        <div class="player-content">
          <!-- Header -->
          <div class="page-header" :class="{ 'hide-controls': !isControlsVisible }">
            <div class="header-left">
              <n-button text class="header-btn" @click="toggleLyricsMode">
                <n-icon size="24">
                  <i :class="isLyricsMode ? 'mgc_text_line' : 'mgc_menu_line'"></i>
                </n-icon>
              </n-button>
            </div>
            <div class="header-right">
              <n-button text class="header-btn" @click="toggleFullscreen">
                <n-icon size="24">
                  <i
                    :class="isFullscreen ? 'mgc_fullscreen_exit_line' : 'mgc_fullscreen_2_line'"
                  ></i>
                </n-icon>
              </n-button>
              <n-button v-if="!isFullscreen" text class="header-btn" @click="closePage">
                <n-icon size="24"><i class="mgc_down_line"></i></n-icon>
              </n-button>
            </div>
          </div>

          <!-- Main Area (Split View) -->
          <div class="main-area-wrapper">
            <Transition
              :name="useCrossfadeTransition ? 'song-crossfade' : 'song-switch'"
              :mode="useCrossfadeTransition ? undefined : 'out-in'"
            >
              <div
                :key="player.currentSong?.id || 'empty'"
                class="main-area"
                :class="{ 'lyrics-mode': isLyricsMode, 'no-lyrics': !hasLyrics }"
                @scroll="handleMainScroll"
              >
              <!-- Left Panel: Cover & Info (隐藏于歌词模式下) -->
              <div v-if="!isLyricsMode" class="left-panel" :style="{ flex: leftPanelFlex }">
                <div class="cover-wrapper">
                  <img
                    :src="player.currentSong?.cover || defaultCover"
                    class="main-cover"
                    :class="{ 'is-playing': player.isPlaying }"
                  />
                  <!-- 智能过渡提示：嵌在封面左下角，带渐变黑色遮罩 -->
                  <Transition name="cover-overlay">
                    <div v-if="player.isTransitioning" class="cover-transition-overlay">
                      <ShinyText
                        text="正在智能过渡"
                        :speed="2.5"
                        color="rgba(255, 255, 255, 0.6)"
                        shine-color="#ffffff"
                      >
                        <template #prefix>
                          <i class="mgc_ease_in_out_control_point_line"></i>
                        </template>
                      </ShinyText>
                    </div>
                  </Transition>
                </div>

                <div class="info-wrapper">
                  <div class="song-title">{{ player.currentSong?.title || '未选择歌曲' }}</div>
                  <div v-if="currentQuality || hasLyrics" class="tags-row">
                    <span v-if="currentQuality" class="tag-badge">{{ currentQuality }}</span>
                    <span v-if="hasLyrics" class="tag-badge">LRC</span>
                  </div>
                  <div class="artist-row">
                    <n-icon size="16"><i class="mgc_user_3_line"></i></n-icon>
                    <span>{{ player.currentSong?.artist || '未知歌手' }}</span>
                  </div>
                  <div v-if="player.currentSong?.album" class="album-row">
                    <n-icon size="16"><i class="mgc_album_line"></i></n-icon>
                    <span>{{ player.currentSong?.album }}</span>
                  </div>
                </div>
              </div>

              <!-- Right Panel: Lyrics -->
              <div
                v-if="hasLyrics || isLyricsMode"
                class="right-panel"
                :class="{ 'lyrics-mode': isLyricsMode }"
                :style="{ flex: rightPanelFlex }"
              >
                <!-- 歌词模式下的歌曲信息（顶部居中） -->
                <div v-if="isLyricsMode" class="lyrics-mode-info">
                  <div class="song-title">{{ player.currentSong?.title || '未选择歌曲' }}</div>
                  <div class="artist-row">
                    <span>{{ player.currentSong?.artist || '未知歌手' }}</span>
                  </div>
                  <div v-if="player.currentSong?.album" class="album-row">
                    <span>{{ player.currentSong?.album }}</span>
                  </div>
                </div>

                <div
                  v-if="hasLyrics"
                  class="lyrics-placeholder"
                  :class="[
                    { 'fullscreen-lyrics': isFullscreen },
                    settingsStore.playback.lyricsAutoSize
                      ? 'lyrics-auto-size'
                      : 'lyrics-manual-size'
                  ]"
                  :style="{ fontFamily: lyricsFontFamily }"
                >
                  <LyricPlayer
                    :lyrics="lyricsData"
                    :translated-lyrics="translatedLyricsData"
                    :current-time="currentTime"
                    :mode="lyricsMode"
                    :font-size="lyricsBaseFontSize"
                    :active-line-color="playerThemeColor"
                    :loading="fetchingLyrics"
                  />
                </div>

                <!-- Side Tools (Right Edge) -->
                <div
                  v-if="hasLyrics && player.currentSong?.id"
                  class="side-tools"
                  :class="{ 'hide-controls': !isControlsVisible }"
                >
                  <n-button
                    text
                    class="side-btn"
                    :focusable="false"
                    @click="showLyricSearchModal = true"
                  >
                    <n-icon size="22"><i class="mgc_search_2_line"></i></n-icon>
                  </n-button>
                  <n-button
                    text
                    class="side-btn"
                    :focusable="false"
                    title="歌词设置"
                    @click="openLyricsSettings"
                  >
                    <n-icon size="22"><i class="mgc_settings_2_line"></i></n-icon>
                  </n-button>
                </div>
              </div>
            </div>
          </Transition>
          </div>

          <!-- Mobile Swipe Indicator（歌词模式或无歌词时隐藏） -->
          <div v-if="!isLyricsMode && hasLyrics" class="mobile-indicator">
            <div
              class="dot"
              :class="{ active: activePageIndex === 0 }"
              @click="scrollToPage(0)"
            ></div>
            <div
              class="dot"
              :class="{ active: activePageIndex === 1 }"
              @click="scrollToPage(1)"
            ></div>
          </div>

          <!-- Footer Control Area -->
          <div
            class="footer-area"
            :class="{ 'hide-controls': !isControlsVisible }"
            @mouseenter="pauseHideControls"
            @mouseleave="resumeHideControls"
          >
            <!-- Top Actions (Mobile Only) -->
            <div class="mobile-top-actions">
              <n-button text circle @click="toggleFavorite" class="mobile-action-btn">
                <n-icon size="24" :color="isFavorite ? '#ef5350' : undefined">
                  <i :class="isFavorite ? 'mgc_heart_fill' : 'mgc_heart_line'"></i>
                </n-icon>
              </n-button>
              <n-dropdown
                trigger="click"
                :options="addToPlaylistDropdownOptions"
                @select="handleAddToPlaylistSelect"
                :to="drawerTarget"
                class="player-page-dropdown"
              >
                <n-button text circle class="mobile-action-btn">
                  <n-icon size="24"><i class="mgc_add_circle_line"></i></n-icon>
                </n-button>
              </n-dropdown>
              <n-dropdown
                trigger="click"
                :options="moreMenuOptions"
                :show="showMobileMoreMenu"
                :to="drawerTarget"
                class="player-page-dropdown"
                @select="handleMoreMenuSelect"
                @update:show="(val: boolean) => showMobileMoreMenu = val"
              >
                <n-button text circle class="mobile-action-btn">
                  <n-icon size="24"><i class="mgc_more_2_line"></i></n-icon>
                </n-button>
              </n-dropdown>
            </div>

            <!-- Left Actions (Desktop) -->
            <div class="footer-left desktop-only">
              <n-button v-if="!isFullscreen" quaternary class="action-btn" @click="closePage">
                <n-icon size="24" style="transform: translateX(-5px) translateY(1px)"
                  ><i class="mgc_down_line"></i
                ></n-icon>
              </n-button>
              <n-dropdown
                trigger="click"
                :options="addToPlaylistDropdownOptions"
                @select="handleAddToPlaylistSelect"
                :to="drawerTarget"
                class="player-page-dropdown"
              >
                <n-button quaternary class="action-btn">
                  <n-icon size="24" style="transform: translateX(-5px) translateY(0.5px)"
                    ><i class="mgc_add_circle_line"></i
                  ></n-icon>
                </n-button>
              </n-dropdown>
            </div>

            <!-- Center Controls -->
            <div class="footer-center">
              <div class="control-buttons">
                <n-button text class="control-btn" @click="player.togglePlayMode()">
                  <n-icon size="20"><i :class="modeIcon"></i></n-icon>
                </n-button>
                <n-button quaternary circle @click="handlePrev">
                  <n-icon size="24"><i class="mgc_skip_previous_fill"></i></n-icon>
                </n-button>
                <div class="play-pause-btn" @click="togglePlay">
                  <n-icon size="24">
                    <i :class="player.isPlaying ? 'mgc_pause_line' : 'mgc_play_fill'"></i>
                  </n-icon>
                </div>
                <n-button quaternary circle @click="handleNext">
                  <n-icon size="24"><i class="mgc_skip_forward_fill"></i></n-icon>
                </n-button>
                <n-button text circle @click="toggleFavorite" class="desktop-favorite-btn">
                  <n-icon size="20" :color="isFavorite ? '#ef5350' : undefined">
                    <i :class="isFavorite ? 'mgc_heart_fill' : 'mgc_heart_line'"></i>
                  </n-icon>
                </n-button>
                <n-button
                  text
                  circle
                  @click="emit('open-playlist')"
                  class="mobile-playlist-btn"
                  style="display: none"
                >
                  <n-icon size="20"><i class="mgc_playlist_line"></i></n-icon>
                </n-button>
              </div>

              <div class="progress-bar-row">
                <span class="time-text">{{ displayTime }}</span>
                <div class="slider-container">
                  <n-slider
                    :value="progressPercent"
                    :tooltip="false"
                    @update:value="handleProgressUpdate"
                    @dragstart="startDrag"
                    @dragend="endDrag"
                  />
                </div>
                <span class="time-text">{{
                  formatTime((player.currentSong?.durationMs || 0) / 1000)
                }}</span>
              </div>
            </div>

            <!-- Right Actions -->
            <div class="footer-right desktop-only">
              <n-dropdown
                trigger="click"
                :options="moreMenuOptions"
                :show="showDesktopMoreMenu"
                :to="drawerTarget"
                class="player-page-dropdown"
                @select="handleMoreMenuSelect"
                @update:show="(val: boolean) => showDesktopMoreMenu = val"
              >
                <n-button quaternary class="action-btn" title="更多设置">
                  <n-icon size="22"><i class="mgc_settings_2_line"></i></n-icon>
                </n-button>
              </n-dropdown>
              <div class="volume-control">
                <n-popover v-model:show="showVolumePopover" trigger="manual" :show-arrow="false" overlay-class="player-page-volume-popover" :placement="'top'" :to="drawerTarget">
                  <template #trigger>
                    <n-button style="width: 40px; height: 40px" quaternary class="action-btn" @click="toggleVolumePopover">
                      <n-icon size="22"><i :class="volumeIcon"></i></n-icon
                    ></n-button>
                  </template>
                  <div class="volume-slider-container">
                    <div class="volume-value">{{ volumePercent }}%</div>
                    <n-slider
                      v-model:value="volumePercent"
                      :vertical="true"
                      :min="0"
                      :max="100"
                      :tooltip="false"
                      class="volume-slider"
                      style="width: 4px; height: 100px; min-height: 100px; flex-shrink: 0;"
                    />
                  </div>
                </n-popover>
              </div>
              <n-button quaternary class="action-btn" @click="emit('open-playlist')">
                <n-icon size="22"><i class="mgc_playlist_line"></i></n-icon>
              </n-button>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>

  <!-- 音效调节弹窗 -->
  <SoundEffectsModal v-model:show="showSoundEffectsModal" />

  <!-- 音频可视化设置弹窗 -->
  <n-modal
    v-model:show="showVisualizerModal"
    :mask-closable="true"
    :close-on-esc="true"
    preset="card"
    title="音频可视化设置"
    :style="{ width: '340px' }"
  >
    <AudioVisualizerControls />
  </n-modal>

  <!-- 歌词搜索选择弹窗 -->
  <LyricSearchModal
    v-model:show="showLyricSearchModal"
    :title="player.currentSong?.title || ''"
    :artist="player.currentSong?.artist || ''"
    :current-cover="player.currentSong?.cover"
    @select="handleLyricSelect"
  />
</template>

<style scoped lang="scss">
@use './PlayerPage/PlayerPage.scss';
</style>

<style lang="scss">
/* ===== 播放页下拉菜单（半透明磨砂玻璃） ===== */
.player-page-dropdown.n-dropdown {
  /* 覆盖 naive-ui 主题变量（其以 inline style 注入，需 !important 提升优先级）：
     半透明深色底 + 播放页强调色文字 */
  --n-color: transparent !important; /* 根菜单背景交由 ::before 磨砂层承载 */
  --n-box-shadow: 0 12px 40px rgba(0, 0, 0, 0.4) !important;
  --n-border-radius: 12px !important;
  --n-padding: 4px 2px !important; /* 垂直内边距不变，水平内边距收紧 */
  --n-option-color-hover: rgba(255, 255, 255, 0.1) !important;
  --n-option-color-active: rgba(255, 255, 255, 0.16) !important;
  --n-option-text-color: var(--player-accent-color, rgba(255, 255, 255, 0.88)) !important;
  --n-option-text-color-hover: #fff !important;
  --n-option-text-color-active: #fff !important;
  --n-option-text-color-child-active: #fff !important;
  --n-prefix-color: var(--player-accent-color, rgba(255, 255, 255, 0.72)) !important;
  --n-suffix-color: var(--player-accent-color, rgba(255, 255, 255, 0.72)) !important;
  --n-divider-color: rgba(255, 255, 255, 0.12) !important;

  border: 1px solid rgba(255, 255, 255, 0.08);

  /* 磨砂玻璃层：用伪元素承载，避免根元素成为 backdrop root 而阻断子菜单的模糊 */
  &::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: 0;
    border-radius: inherit;
    background: rgba(12, 12, 18, 0.4);
    backdrop-filter: blur(20px) saturate(1.3);
    -webkit-backdrop-filter: blur(20px) saturate(1.3);
  }

  /* 选项与分隔线绘制在磨砂层之上 */
  .n-dropdown-option,
  .n-dropdown-divider {
    position: relative;
    z-index: 1;
  }

  /* 子菜单：独立磨砂玻璃（根元素无 backdrop-filter，子菜单可直接模糊页面背景） */
  .n-dropdown-menu {
    background-color: rgba(12, 12, 18, 0.4);
    border: 1px solid rgba(255, 255, 255, 0.08);
    backdrop-filter: blur(20px) saturate(1.3);
    -webkit-backdrop-filter: blur(20px) saturate(1.3);
  }

  /* 选项主体：透出磨砂背景 */
  .n-dropdown-option-body {
    border-radius: 8px;
  }

  /* 悬停高亮：内缩圆角药丸，保持半透明不遮挡磨砂质感 */
  .n-dropdown-option-body::before {
    top: 2px;
    bottom: 2px;
    left: 6px;
    right: 6px;
    border-radius: 8px;
  }

  .n-dropdown-divider {
    margin: 2px 8px;
  }
}

/* ===== 播放页音量弹窗 =====
   弹层节点由 naive-ui 创建，不带组件 scope 属性，故此块为全局样式且不使用 :deep()。
   固定 rail / fill 宽度与 handle 尺寸，保证 0%–100% 各音量下竖条宽度一致
   （此前 handle 使用 naive 默认 18px，远宽于 4px 轨道，100% 时手柄停在顶端
   导致「音量条宽度不一致」）。 */
.player-page-volume-popover {
  background: rgba(0, 0, 0, 0.8);
  border-radius: 8px;
  padding: 16px;
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);

  .volume-slider-container {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;

    .volume-value {
      font-size: 12px;
      color: #fff;
      min-width: 40px;
      text-align: center;
    }

    .volume-slider {
      width: 4px !important;
      height: 100px !important;
      min-height: 100px !important;
      flex-shrink: 0 !important;

      .n-slider-rail {
        width: 4px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.25);
      }

      .n-slider-rail__fill {
        width: 4px;
        border-radius: 999px;
        background: var(--player-accent-color, #fff);
      }

      .n-slider-handle {
        width: 12px;
        height: 12px;
        background: var(--player-accent-color, #fff);
        border: 2px solid rgba(0, 0, 0, 0.35);
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
      }
    }
  }
}
</style>

