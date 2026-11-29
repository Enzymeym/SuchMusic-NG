<script setup lang="ts">
import { ref, nextTick, onMounted, onUnmounted, computed, watch, defineAsyncComponent } from 'vue'
import { useRoute } from 'vue-router'
import {
  NConfigProvider,
  NGlobalStyle,
  NNotificationProvider,
  NMessageProvider,
  NDialogProvider
} from 'naive-ui'
import 'mingcute_icon/font/Mingcute.css'
import { themeOverridesRef, setPrimaryColor } from './themes'
import { globalTintScheme } from './themes/globalTint'
import { useGlobalTint } from './composables/useGlobalTint'
import { useSettingsStore } from './stores/settingsStore'
import { usePlayerStore } from './stores/playerStore'
import { usePlaylistStore } from './stores/playlistStore'
import { useLocalMusicStore } from './stores/localMusicStore'
import { useAutoNaiveTheme } from './themes/autoNaiveTheme'
import PluginUpdateNotifier from './components/common/PluginUpdateNotifier.vue'
// 首次引导仅在需要时展示，改为按需加载以降低启动内存
const SetupWizard = defineAsyncComponent(() => import('./components/common/SetupWizard.vue'))
import SplashScreen from './components/common/SplashScreen.vue'
import { useSetupWizardStore } from './stores/setupWizardStore'
import { audioEngine } from './audio/audio-engine'
import { getTransitionController } from './audio/transition-controller'
import { useVolumeBalanceAutoAnalyze } from './composables/useVolumeBalanceAutoAnalyze'
import { useSystemVolume } from './composables/useSystemVolume'
import { debounce } from './utils/performance'

const UpdateNotification = defineAsyncComponent(
  () => import('./components/common/UpdateNotification.vue')
)

// 初始化主题主色为默认值，后续由设置中的主题色控制
setPrimaryColor('#2C8EFD')

// 从设置中读取用户配置的主题色并应用
const settingsStore = useSettingsStore()
const setupWizardStore = useSetupWizardStore()
if (!settingsStore.appearance.themeColorFollowsCover && settingsStore.appearance.customThemeColor) {
  setPrimaryColor(settingsStore.appearance.customThemeColor)
}

const { theme, isDark } = useAutoNaiveTheme()

const route = useRoute()
const isDesktopLyric = computed(() => route.name === 'desktop-lyric')
// 任务栏播控窗口与桌面歌词一样，属于无边框透明辅助窗口：
// 不能渲染不透明启动画面（否则启动瞬间会盖住任务栏区域），也不需要主题包裹
const isTaskbarControl = computed(() => route.name === 'taskbar-control')
const isAuxWindow = computed(() => isDesktopLyric.value || isTaskbarControl.value)

// 深色模式下统一深化 NaiveUI 组件背景，与窗口深黑便捷基底对齐，并带轻微描边
const providerOverrides = computed(() => {
  const base = themeOverridesRef.value
  if (isAuxWindow.value) return base

  // 全局着色优先：整套 Naive 组件配色（底色 / 面板 / 文字 / 强调色）都来自封面衍生方案
  const tint = globalTintScheme.value
  if (tint) {
    return {
      ...base,
      common: {
        ...base.common,
        primaryColor: tint.accent,
        primaryColorHover: tint.accentHover,
        primaryColorPressed: tint.accentPressed,
        primaryColorSuppl: tint.accentHover,
        bodyColor: tint.bg,
        cardColor: tint.surface,
        modalColor: tint.surfaceElevated,
        popoverColor: tint.surfaceElevated,
        tableColor: tint.surfaceElevated,
        actionColor: tint.surfaceMuted,
        inputColor: tint.surfaceMuted,
        tagColor: tint.surfaceMuted,
        hoverColor: tint.surfaceMuted,
        borderColor: tint.border,
        dividerColor: tint.divider,
        textColorBase: tint.text1,
        textColor1: tint.text1,
        textColor2: tint.text2,
        textColor3: tint.text3,
        placeholderColor: tint.text3
      }
    }
  }

  if (!isDark.value) return base
  // 普通深色：把「页面底」压到近黑、把「卡片/浮层」提亮，靠亮度差而不是描边来分层，
  // 否则 cardColor 与 bodyColor 只差两三个色阶，内容会糊在背景里。
  return {
    ...base,
    common: {
      ...base.common,
      bodyColor: '#0a0a0e',
      cardColor: '#17171e',
      modalColor: '#1b1b23',
      popoverColor: '#1b1b23',
      tableColor: '#141419',
      actionColor: '#1f1f27',
      inputColor: '#1a1a21',
      borderColor: 'rgba(255,255,255,0.13)',
      dividerColor: 'rgba(255,255,255,0.09)'
    }
  }
})

const playerStore = usePlayerStore()
const playlistStore = usePlaylistStore()
const localMusicStore = useLocalMusicStore()

// 初始化时恢复播放器状态
playerStore.loadPlayerState()

// 初始化时加载歌单数据（确保右键菜单在任何页面都可用）
playlistStore.loadFromStorage()

// 启动时自动扫描本地音乐，确保专辑/歌手页面数据完整
localMusicStore.scanMusic().catch(() => { /* 静默失败，用户可手动扫描 */ })

// 音量平衡：曲库新增 / 历史未分析歌曲在后台自动完成响度分析（仅主窗口）
if (!isAuxWindow.value) useVolumeBalanceAutoAnalyze()

// 系统音量轮询：低频增压力度联动 / 低音量补偿的实际响度都依赖它。
// 必须在启动时挂上（而不是等用户打开音效面板），否则持久化的「跟随系统音量」
// 要等到弹窗打开过一次才真正生效。
if (!isAuxWindow.value) useSystemVolume()

// 全局着色：监听封面取色并写入全局 CSS 变量（辅助窗口不参与）
if (!isAuxWindow.value) useGlobalTint()

// 开屏动画状态控制
const appReady = ref(false)
const splashHidden = ref(false)

function handleSplashFadeOutComplete() {
  splashHidden.value = true
}

// 监听关键状态变化并保存，使用统一的防抖工具函数

// 使用防抖函数优化保存操作，避免频繁触发
const debouncedSavePlayerState = debounce(() => {
  playerStore.savePlayerState()
}, 1000) // 1秒防抖

// 监听关键状态变化并保存
watch(
  () => [
    playerStore.currentSong?.id,
    playerStore.playMode,
    playerStore.volume,
    playerStore.playlist.length // 仅监听长度变化，避免频繁触发
  ],
  () => {
    debouncedSavePlayerState()
  }
)

// 定期保存播放进度（每 5 秒一次），并在暂停/停止时立即保存
let saveInterval: ReturnType<typeof setInterval> | null = null
watch(
  () => playerStore.isPlaying,
  (playing) => {
    if (playing) {
      // 开始播放，启动定时保存
      if (saveInterval) clearInterval(saveInterval)
      saveInterval = setInterval(() => {
        // 只写进度（几字节），不再每 5s 序列化整条播放队列
        playerStore.savePosition()
      }, 5000)
    } else {
      // 停止播放，清除定时器并立即保存一次
      if (saveInterval) {
        clearInterval(saveInterval)
        saveInterval = null
      }
      playerStore.savePlayerState()
    }
  },
  { immediate: true }
)

// 重启设置向导
function handleRestartSetupWizard() {
  setupWizardStore.reset()
  setTimeout(() => {
    setupWizardStore.start()
  }, 100)
}

// 在组件卸载时清除定时器和事件监听器
onUnmounted(() => {
  if (saveInterval) {
    clearInterval(saveInterval)
    saveInterval = null
  }

  // 确保设置已保存
  settingsStore.saveSettings()

  // 清除事件监听器（仅主窗口注册过）
  if (!isAuxWindow.value) {
    window.electron.ipcRenderer.removeAllListeners('player:control')
    window.electron.ipcRenderer.removeAllListeners('plugin:hot-updated')
  }
  window.removeEventListener('setup-wizard:restart', handleRestartSetupWizard)
})

onMounted(() => {
  if (!isAuxWindow.value) {
    window.electron.ipcRenderer.on('player:control', (_, action: any) => {
      // 任务栏播控拖动进度条：action 为对象 { action:'seek', positionMs }
      if (action && typeof action === 'object' && action.action === 'seek') {
        if (playerStore.currentSong && typeof action.positionMs === 'number') {
          audioEngine.seek(action.positionMs).then(() => {
            playerStore.setPosition(action.positionMs)
          })
        }
        return
      }
      switch (action) {
        case 'play':
          if (!playerStore.isPlaying) {
            if (playerStore.currentSong) {
              audioEngine.play().then((success) => {
                if (success) playerStore.setPlaying(true)
              })
            }
          }
          break
        case 'pause':
          if (playerStore.isPlaying) {
            audioEngine.pause().then(() => {
              playerStore.setPlaying(false)
            })
          }
          break
        case 'toggle':
          if (playerStore.isPlaying) {
            audioEngine.pause().then(() => {
              playerStore.setPlaying(false)
            })
          } else if (playerStore.currentSong) {
            audioEngine.play().then((success) => {
              if (success) playerStore.setPlaying(true)
            })
          }
          break
        case 'next':
          // 中断智能过渡流程，走现有快速切换路径（与 PlayerBar.handleNext 对齐）
          getTransitionController().abort()
          playerStore.setTransitioning(false)
          playerStore.playNext()
          break
        case 'prev':
          // 中断智能过渡流程，走现有快速切换路径（与 PlayerBar.handlePrev 对齐）
          getTransitionController().abort()
          playerStore.setTransitioning(false)
          playerStore.playPrev()
          break
        case 'toggle-lock':
          settingsStore.playback.desktopLyricsLocked = !settingsStore.playback.desktopLyricsLocked
          break
      }
    })

    // 首次使用引导流程：仅显示设置向导
    // 使用 requestAnimationFrame 确保 DOM 完全渲染后再开始
    const startSetupWizard = () => {
      if (!setupWizardStore.isCompleted) {
        setupWizardStore.start()
      }
    }

    // 等待两帧确保 DOM 渲染完成，然后标记应用就绪
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        startSetupWizard()
        // 应用就绪后触发开屏淡出
        nextTick(() => {
          appReady.value = true
        })
      })
    })
  } else {
    // 桌面歌词 / 任务栏播控窗口：不开屏、不跑首次引导、不注册主窗口的播放控制监听
    appReady.value = true
  }

  // 监听全局事件：允许从设置等位置重新启动设置向导
  window.addEventListener('setup-wizard:restart', handleRestartSetupWizard)
})


</script>

<template>
  <template v-if="!isAuxWindow">
    <SplashScreen :visible="!appReady" @fade-out-complete="handleSplashFadeOutComplete" />
  </template>

  <n-config-provider :theme="isAuxWindow ? null : theme" :theme-overrides="providerOverrides">
    <n-global-style v-if="!isAuxWindow" />
    <n-notification-provider>
      <n-message-provider>
        <n-dialog-provider>
          <!-- 更新弹窗 / 插件通知 / 首次引导只属于主窗口：
               桌面歌词、任务栏播控是无边框透明辅助窗口，同样加载本 App.vue，
               若不屏蔽，更新弹窗会以 500×40 的尺寸糊在任务栏播控窗里。 -->
          <template v-if="!isAuxWindow">
            <update-notification />
            <PluginUpdateNotifier />
            <SetupWizard />
          </template>
          <router-view v-show="splashHidden || isAuxWindow" />
        </n-dialog-provider>
      </n-message-provider>
    </n-notification-provider>
  </n-config-provider>
</template>
