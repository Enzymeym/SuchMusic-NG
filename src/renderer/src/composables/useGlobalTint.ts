import { watch } from 'vue'
import { useSettingsStore } from '../stores/settingsStore'
import { usePlayerStore } from '../stores/playerStore'
import { useAutoNaiveTheme } from '../themes/autoNaiveTheme'
import { extractImageColorsCached, type ImageColorPalette } from '../utils/imageColors'
import { applyGlobalTint, buildGlobalTintScheme } from '../themes/globalTint'
import { mixHexColor } from '../utils/color'

const FALLBACK_COLOR = '#2C8EFD'

/** 没有封面时，用用户当前主题色捏出一个单调色板，保证「着色」不至于突然消失 */
const paletteFromColor = (hex: string): ImageColorPalette => ({
  main: hex,
  secondary: mixHexColor(hex, '#ffffff', 0.7),
  third: mixHexColor(hex, '#000000', 0.7),
  neutral: mixHexColor(hex, '#888888', 0.5),
  neutralVariant: mixHexColor(hex, '#ffffff', 0.5)
})

/**
 * 全局着色：监听当前歌曲封面 / 明暗模式 / 开关与强度，
 * 提取封面色彩后生成整套配色并写入 <html> 的 CSS 变量。
 *
 * 只在主窗口调用（桌面歌词、任务栏播控是无边框辅助窗口，不应被整体染色）。
 */
export function useGlobalTint(): void {
  const settingsStore = useSettingsStore()
  const playerStore = usePlayerStore()
  const { isDark } = useAutoNaiveTheme()

  /** 递增令牌：切歌过快时丢弃过期的异步取色结果，避免旧封面配色覆盖新封面 */
  let token = 0

  const sync = async (): Promise<void> => {
    const appearance = settingsStore.appearance
    if (!appearance.globalTintEnabled) {
      applyGlobalTint(null)
      return
    }

    const request = ++token
    const strength = appearance.globalTintStrength
    const cover = playerStore.currentSong?.cover
    const buildFallback = (): void => {
      applyGlobalTint(
        buildGlobalTintScheme(paletteFromColor(appearance.customThemeColor || FALLBACK_COLOR), {
          isDark: isDark.value,
          strength
        })
      )
    }

    if (!cover) {
      buildFallback()
      return
    }

    try {
      const palette = await extractImageColorsCached(cover, { isLightMode: !isDark.value })
      if (request !== token) return
      applyGlobalTint(buildGlobalTintScheme(palette, { isDark: isDark.value, strength }))
    } catch (e) {
      if (request !== token) return
      console.error('Failed to build global tint from cover', e)
      buildFallback()
    }
  }

  watch(
    () =>
      [
        settingsStore.appearance.globalTintEnabled,
        settingsStore.appearance.globalTintStrength,
        settingsStore.appearance.customThemeColor,
        playerStore.currentSong?.cover,
        isDark.value
      ] as const,
    () => {
      void sync()
    },
    { immediate: true }
  )
}
