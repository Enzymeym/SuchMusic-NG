<script setup lang="ts">
import { computed, watch, nextTick, ref, defineAsyncComponent } from 'vue'
import type { LyricLine as CoreLyricLine } from '@applemusic-like-lyrics/core'
import { LyricsView } from 'suth-lyric-kit'
import type { ParsedLyrics, LyricLine as SimpleLyricLine } from 'suth-lyric-kit'
const AMLLLyricPlayer = defineAsyncComponent(() => import('../AMLL/LyricPlayer.vue'))
import type { LyricPlayerRef } from '../AMLL/LyricPlayer.vue'
import { parseLyricsToCore } from '../../../utils/lyric/lyricParser'
import { useSettingsStore } from '../../../stores/settingsStore'
import { usePlayerStore } from '../../../stores/playerStore'
import { useWindowActive } from '../../../composables/useWindowActive'
import { audioEngine } from '../../../audio/audio-engine'
import { getTransitionController } from '../../../audio/transition-controller'

const settingsStore = useSettingsStore()
const playerStore = usePlayerStore()
// 窗口不可见（最小化/隐藏）时暂停歌词逐帧动画，避免后台持续占用
const windowActive = useWindowActive()

const props = defineProps({
  mode: {
    type: String as () => 'apple' | 'suth',
    default: 'suth'
  },
  lyrics: {
    type: [String, Array, Object],
    description: '歌词数据，apple模式为数组，suth模式为字符串或解析后的对象',
    default: () => []
  },
  translatedLyrics: {
    type: String,
    description: '翻译歌词文本',
    default: ''
  },
  currentTime: {
    type: Number,
    default: 0
  },
  fontSize: {
    type: Number,
    default: 32
  },
  lineGap: {
    type: Number,
    default: 12
  },
  activeLineColor: {
    type: String,
    default: '#fff'
  },
  loading: {
    type: Boolean,
    default: false
  }
})

/**
 * 统一解析结果（CoreLyricLine，毫秒时间戳）
 *
 * AMLL 与简洁列表两种渲染都必须基于这一份数据：歌词实际来源是 LRC / YRC（网易云逐字）
 * / TTML / QRC，只有 `parseLyricsToCore` 能全部识别，且会顺带过滤署名行、合并翻译。
 * 曾经简洁列表直接用 suth-lyric-kit 的 `parseLyrics`（只认 `[mm:ss.xx]` 标准 LRC），
 * 关闭 AMLL 后 YRC/TTML/QRC 一个时间戳都匹配不上，整屏歌词变成原始 JSON/时间戳片段，
 * 表现为「关掉 AMLL 就没有歌词」。
 */
const coreLyrics = computed<CoreLyricLine[]>(() => {
  if (Array.isArray(props.lyrics)) return props.lyrics as CoreLyricLine[]
  if (typeof props.lyrics === 'string' && props.lyrics.trim()) {
    const translatedContent =
      props.translatedLyrics || playerStore.currentSong?.translatedLyrics || ''
    return parseLyricsToCore(props.lyrics, translatedContent, playerStore.currentSong?.title)
  }
  return []
})

const appleLyrics = computed<CoreLyricLine[]>(() =>
  props.mode === 'apple' ? coreLyrics.value : []
)

/**
 * CoreLyricLine（毫秒）→ 简洁列表的 ParsedLyrics（秒）
 *
 * 逐词时间必须保留：新的歌词组件靠 `words` 做卡拉OK填充和长音强调，
 * 只给整行时间会退化成「整行一起亮」。
 * - 背景和声行（`isBG`）并入上一行，渲染为主唱下方的小字行；
 * - 对唱行（`isDuet`）靠右对齐。
 */
function toKitLyrics(lines: CoreLyricLine[]): ParsedLyrics {
  const out: SimpleLyricLine[] = []

  for (const line of lines) {
    const coreWords = line.words ?? []
    const words = coreWords
      .filter((w) => (w.word ?? '').length > 0)
      .map((w) => ({
        text: w.word,
        startTime: w.startTime / 1000,
        duration: Math.max(0, (w.endTime - w.startTime) / 1000),
        background: line.isBG || undefined
      }))

    const text =
      words.map((w) => w.text).join('') || (coreWords[0]?.word ?? '')

    // 背景和声行：挂到上一行，单独成行会把主唱和和声拆成两条滚动行
    const prev = out[out.length - 1]
    if (line.isBG && prev) {
      prev.words = [...(prev.words ?? []), ...words]
      continue
    }

    out.push({
      time: line.startTime / 1000,
      text,
      translation: line.translatedLyric || undefined,
      words: words.length ? words : undefined,
      duet: line.isDuet || undefined
    })
  }

  return { lines: out }
}

const suthLyrics = computed<ParsedLyrics | null>(() => {
  if (props.mode !== 'suth') return null
  // 调用方直接传入已解析对象时原样使用（兼容传入 ParsedLyrics 的场景）
  if (props.lyrics && typeof props.lyrics === 'object' && !Array.isArray(props.lyrics)) {
    return props.lyrics as ParsedLyrics
  }
  const lines = coreLyrics.value
  if (!lines.length) return null
  return toKitLyrics(lines)
})

const currentTimeMs = computed(() => Math.round(props.currentTime * 1000))

const hasLyrics = computed(() => {
  if (!props.lyrics) return false
  if (typeof props.lyrics === 'string') return props.lyrics.trim().length > 0
  if (Array.isArray(props.lyrics)) return props.lyrics.length > 0
  return true
})

const showLoading = computed(() => props.loading && !hasLyrics.value)

const enableBlur = computed(() => settingsStore.playback.lyricsBlurEnabled)

const enableSpring = computed(() => settingsStore.playback.lyricsSpringEnabled)

const hidePassedLines = computed(() => settingsStore.playback.amllHidePassedLines)

const wordFadeWidth = computed(() => settingsStore.playback.amllWordFadeWidth)

/** 当前歌词行垂直位置（0.0-1.0，0.5 为居中），仅 Apple 风格歌词生效 */
const alignPosition = computed(() => settingsStore.playback.lyricsAlignPosition / 100)

/**
 * 跳转到指定毫秒位置
 * 手动 seek 会中断智能过渡流程：跳到末尾区域后若仍按原触发点执行交叉淡化，
 * 会出现两首歌同时播放的错觉。
 */
const seekToMs = (targetMs: number) => {
  if (!Number.isFinite(targetMs) || targetMs < 0) return

  const transitionController = getTransitionController()
  if (transitionController.isActive) {
    transitionController.abort()
    playerStore.setTransitioning(false)
  }

  audioEngine.seek(targetMs)
  playerStore.setPosition(targetMs)

  if (!playerStore.isPlaying) {
    void audioEngine.resume()
    playerStore.setPlaying(true)
  }

  // seek 中断了过渡流程：重新武装智能过渡，剩余播放时间仍能触发过渡
  transitionController.rearmAfterSeek()
}

/** 简洁列表（suth-lyric-kit）点击行：事件直接给出秒级时间 */
const handleLyricSeek = (time: number) => {
  seekToMs(Math.round(time * 1000))
}

const handleLineClick = (event: any) => {
  const rawLine =
    event && event.line && typeof event.line.getLine === 'function'
      ? event.line.getLine()
      : event &&
          event.detail &&
          event.detail.line &&
          typeof event.detail.line.getLine === 'function'
        ? event.detail.line.getLine()
        : null

  const startTime = rawLine && typeof rawLine.startTime === 'number' ? rawLine.startTime : null
  if (startTime == null || startTime < 0) return

  seekToMs(Math.round(startTime))
}

/**
 * AMLL 播放器实例引用
 */
const lyricPlayerRef = ref<LyricPlayerRef>()

/**
 * 当启用隐藏已播放歌词时，清洗已播放行的翻译和音译
 * 触发时机：hidePassedLines 切换、歌词数据变更（切歌/切换 AMLL 模式）
 * 通过直接调用 AMLL 播放器的 setLyricLines 实现
 */
watch([hidePassedLines, appleLyrics], ([enabled]) => {
  if (!enabled) return
  nextTick(() => {
    const playerRef = lyricPlayerRef.value?.lyricPlayer
    if (!playerRef?.value) return
    const lines = appleLyrics.value
    if (!lines.length) return
    const now = currentTimeMs.value
    const cleaned = lines.map((line, i) => {
      const endTime = lines[i + 1]?.startTime ?? line.endTime
      if (endTime <= now) {
        return { ...line, translatedLyric: '', romanLyric: '' }
      }
      return line
    })
    playerRef.value.setLyricLines(cleaned)
  })
})
</script>

<template>
  <div class="lyric-player-container lyric-am" :class="{ 'is-suth': mode === 'suth' }">
    <div v-if="showLoading" class="lyric-loading">
      <span>正在加载歌词...</span>
    </div>
    <template v-else>
      <LyricsView
        v-if="mode === 'suth'"
        :lyrics="suthLyrics"
        :current-time="currentTime"
        :font-size="fontSize"
        :line-gap="lineGap"
        :active-color="activeLineColor"
        :enable-blur="enableBlur"
        :enable-spring="enableSpring"
        :is-playing="playerStore.isPlaying && windowActive"
        @seek="handleLyricSeek"
      />
      <AMLLLyricPlayer
        v-else
        ref="lyricPlayerRef"
        :lyric-lines="appleLyrics"
        :current-time="currentTimeMs"
        :playing="playerStore.isPlaying && windowActive"
        :enable-blur="enableBlur"
        :enable-spring="enableSpring"
        :hide-passed-lines="hidePassedLines"
        :word-fade-width="wordFadeWidth"
        :align-position="alignPosition"
        class="am-lyric"
        :style="{
          '--amll-lp-color': 'var(--player-accent-color, rgba(255, 255, 255, 0.95))'
        }"
        @line-click="handleLineClick"
      />
    </template>
  </div>
</template>

<style scoped lang="scss">
.lyric-player-container {
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.lyric-am {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  isolation: isolate;
  /* 投影只给 AMLL 层的深色文字用。suth 歌词组件自己按「焦点行纯白 + 卡拉OK 明暗」
     区分层级，再加一层全屏 drop-shadow 会让每个字后面浮出一层模糊的字。 */
  filter: drop-shadow(0px 4px 6px rgba(0, 0, 0, 0.2));
  mask: linear-gradient(
    180deg,
    hsla(0, 0%, 100%, 0) 0,
    hsla(0, 0%, 100%, 0.6) 5%,
    #fff 10%,
    #fff 75%,
    hsla(0, 0%, 100%, 0.6) 85%,
    hsla(0, 0%, 100%, 0)
  );

  :deep(.am-lyric) {
    width: 100%;
    height: 100%;
    position: absolute;
    left: 0;
    top: 0;
    padding-left: var(--amll-lyric-left-padding, 10px);
    padding-right: 80px;
    div[class^='_interludeDots'] {
      display: flex;
      color: var(--player-accent-color, rgba(255, 255, 255, 0.95));
    }
    @media (max-width: 990px) {
      padding: 0;
      margin-left: 0;
      .amll-lyric-player {
        > div {
          padding-left: 20px;
          padding-right: 20px;
        }
      }
    }
    ._lyricLine_ut4sn_6 {
      color: var(--player-accent-color, var(--amll-lp-color, rgba(255, 255, 255, 0.95)));
    }
  }

  &.align-right {
    :deep(.am-lyric) {
      padding-left: 80px;
      padding-right: var(--amll-lyric-right-padding, 10px);

      @media (max-width: 990px) {
        padding: 0;
        margin-right: -20px;
      }
      @media (max-width: 500px) {
        margin-right: 0;
      }
    }
  }
  &.pure {
    &:not(.duet) {
      text-align: center;

      :deep(.am-lyric) div {
        transform-origin: center;
      }
    }

    :deep(.am-lyric) {
      margin: 0;
      padding: 0 80px;
    }
  }

  :deep(.am-lyric .current),
  :deep(.am-lyric .is-current),
  :deep(.am-lyric .active),
  :deep(.am-lyric .is-active),
  :deep(.am-lyric .lyric-line.current),
  :deep(.am-lyric .lyric-line.is-current) {
    color: var(--player-accent-color, var(--amll-lp-color, rgba(255, 255, 255, 0.95)));
    text-shadow: 0 2px 12px rgba(0, 0, 0, 0.25);
    will-change: transform, opacity, color;
  }

  :deep(.am-lyric [lang]) {
    -webkit-font-smoothing: antialiased;
  }

  :deep(.am-lyric div[class*='lyricMainLine'] span) {
    text-align: start;
  }

  &.is-suth {
    /* suth 歌词组件自带 87%/14% 的自适应布局和顶部渐隐遮罩，
       容器再叠一层就会同时下移又双重羽化。 */
    filter: none;
    mask: none;

    :deep(.lyrics-view) {
      height: 100%;
      top: 0;
    }
  }
}

.lyric-loading {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  justify-content: center;
  color: var(--player-accent-color, var(--amll-lp-color, #efefef));
  font-size: 22px;
}
</style>
