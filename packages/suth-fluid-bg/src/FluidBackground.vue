<script setup lang="ts">
/**
 * Thin Vue adapter over `FluidBackgroundEngine`.
 *
 * The component exists so the background can be dropped into a template with
 * `v-bind`; it deliberately keeps no state of its own beyond the host element
 * and the engine instance. All per-frame values live inside the engine, never in
 * a `ref` — a reactive hit per frame would defeat the whole point.
 */

import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { FluidBackgroundEngine } from './engine';
import type { FluidBackend, FluidBackgroundOptions, FluidColorSource } from './types';

const props = withDefaults(
  defineProps<{
    /** Cover image URL used for colour extraction. */
    cover?: string | null;
    /** Explicit palette; takes priority according to `colorSource`. */
    colors?: string[] | null;
    /** Default `'auto'`. */
    colorSource?: FluidColorSource;
    /** Seed for blob motion and the fallback palette. */
    seed?: number | string;
    /** `0..3`, default `1`. */
    speed?: number;
    /** `0..2`, default `1`. */
    intensity?: number;
    /** `0..1`, default `0.6`. */
    blur?: number;
    /** Freeze the animation, keep the last frame. Default `false`. */
    paused?: boolean;
    /** Palette cross-fade in ms. Default `1400`. */
    transitionMs?: number;
    /** Backing-store scale, `0.3..1`. Default `0.7`. */
    renderScale?: number;
    /** Frame cap, default `60`; `0` = uncapped. */
    maxFps?: number;
    /** Default `true`. */
    respectReducedMotion?: boolean;
    /** Extra edge dimming, `0..1`. Default `0`. */
    vignette?: number;
  }>(),
  {
    cover: null,
    colors: null,
    colorSource: 'auto',
    seed: 0,
    speed: 1,
    intensity: 1,
    blur: 0.6,
    paused: false,
    transitionMs: 1400,
    renderScale: 0.7,
    maxFps: 60,
    respectReducedMotion: true,
    vignette: 0,
  },
);

const emit = defineEmits<{
  (e: 'ready', backend: FluidBackend): void;
  (e: 'palette', colors: string[]): void;
  (e: 'error', message: string): void;
}>();

const host = ref<HTMLDivElement | null>(null);
const engine = shallowRef<FluidBackgroundEngine | null>(null);

/** Only the option-shaped props; used to forward reactive changes. */
const optionPatch = computed<Partial<FluidBackgroundOptions>>(() => ({
  cover: props.cover,
  colors: props.colors,
  colorSource: props.colorSource,
  seed: props.seed,
  speed: props.speed,
  intensity: props.intensity,
  blur: props.blur,
  paused: props.paused,
  transitionMs: props.transitionMs,
  renderScale: props.renderScale,
  maxFps: props.maxFps,
  respectReducedMotion: props.respectReducedMotion,
  vignette: props.vignette,
}));

onMounted(() => {
  const element = host.value;
  if (!element) return;

  const instance = new FluidBackgroundEngine({
    ...optionPatch.value,
    onReady: (backend) => emit('ready', backend),
    onPalette: (colors) => emit('palette', colors),
    onError: (message) => emit('error', message),
  });

  engine.value = instance;
  instance.mount(element);
});

watch(optionPatch, (next) => {
  engine.value?.setOptions(next);
});

onBeforeUnmount(() => {
  engine.value?.destroy();
  engine.value = null;
});

function setPalette(colors: string[], transitionMs?: number): void {
  engine.value?.setPalette(colors, transitionMs);
}

function setCover(url: string | null): Promise<void> {
  return engine.value?.setCover(url) ?? Promise.resolve();
}

function setPaused(paused: boolean): void {
  engine.value?.setPaused(paused);
}

function pause(): void {
  engine.value?.pause();
}

function resume(): void {
  engine.value?.resume();
}

function getPalette(): string[] {
  return engine.value?.getPalette() ?? [];
}

function redraw(): void {
  engine.value?.redraw();
}

function getBackend(): FluidBackend | null {
  return engine.value?.backend ?? null;
}

defineExpose({ setPalette, setCover, setPaused, pause, resume, getPalette, redraw, getBackend });
</script>

<template>
  <div ref="host" class="fluid-bg" />
</template>

<style scoped>
.fluid-bg {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #0b0b10;
  /* Keep the canvas' paint work away from the rest of the layout. */
  contain: layout paint style;
}
</style>
