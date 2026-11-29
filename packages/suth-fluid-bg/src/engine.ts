/**
 * Engine: owns the canvas, the frame loop, the size/DPR policy and the palette
 * cross-fade. Renderers are pluggable and swappable (WebGL → Canvas 2D).
 *
 * Design rules that are easy to break by accident:
 *  - Nothing that changes every frame is stored in a reactive object.
 *  - `requestAnimationFrame` only runs when there is actually something to
 *    animate (`sync()` recomputes that condition after every state change).
 *  - Reassigning `canvas.width/height` reallocates the drawing buffer, so it is
 *    guarded by an actual size comparison.
 */

import { Canvas2dRenderer } from './canvas2dRenderer';
import { GlRenderer } from './glRenderer';
import {
  clamp,
  easeInOutCubic,
  mixOklch,
  oklchToRgb,
  parseHex,
  rgbToOklch,
  type RGB,
} from './color';
import { coverageEpsilon, createBlobSpecs, sampleBlobs, warpPhase, type BlobSpec } from './field';
import { adaptPalette, extractPalette, paletteFromSeed, paletteNeutral, PALETTE_SIZE } from './palette';
import { normalizeSeed } from './random';
import type {
  FluidBackend,
  FluidBackgroundController,
  FluidBackgroundOptions,
  FluidBlob,
  FluidColorSource,
  FluidFrame,
  FluidRenderer,
} from './types';

/** Hard cap on DPR: past 2× the extra pixels buy nothing perceptually here. */
const MAX_DPR = 2;

const MIN_BUFFER = 16;

/**
 * Neutral tint used before the first palette resolves. Kept around sRGB 0.17
 * rather than near-black: the field mixes toward this colour wherever blob
 * coverage is thin, so a dark value would put a hole in all four corners.
 */
const DEFAULT_BACKGROUND: RGB = [0.17, 0.17, 0.2];

/** Lightness of the ambient fallback, in OKLCH. */
const AMBIENT_L = 0.33;

const TAU = Math.PI * 2;

interface EngineOptions {
  colors: string[] | null;
  cover: string | null;
  colorSource: FluidColorSource;
  seed: number | string;
  speed: number;
  intensity: number;
  blur: number;
  paused: boolean;
  transitionMs: number;
  renderScale: number;
  maxFps: number;
  respectReducedMotion: boolean;
  vignette: number;
  onPalette?: (colors: string[]) => void;
  onReady?: (backend: FluidBackend) => void;
  onError?: (message: string) => void;
}

function createCanvasElement(): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.style.display = 'block';
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  // The background must never eat pointer events (lyrics scrolling, seek bars).
  canvas.style.pointerEvents = 'none';
  canvas.setAttribute('aria-hidden', 'true');
  return canvas;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameStringArray(a: string[] | null | undefined, b: string[] | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class FluidBackgroundEngine implements FluidBackgroundController {
  private container: HTMLElement | null = null;
  private canvas: HTMLCanvasElement;
  private renderer: FluidRenderer | null = null;
  private backendKind: FluidBackend | null = null;
  private readyFlag = false;
  private destroyed = false;

  private opts: EngineOptions;
  private seedValue: number;
  private specs: BlobSpec[];
  private readonly blobBuffer: FluidBlob[] = [];

  private paletteHex: string[] = [];
  private fromColors: RGB[] = [];
  private toColors: RGB[] = [];
  private background: RGB = [...DEFAULT_BACKGROUND];
  /** Displayed ambient at the moment the current fade started. */
  private backgroundFrom: RGB = [...DEFAULT_BACKGROUND];
  private mixStart = 0;
  private mixDuration = 0;
  private paletteToken = 0;

  private time = 0;
  private lastTick = 0;
  private lastDraw = Number.NEGATIVE_INFINITY;
  private rafId = 0;

  private cssWidth = 0;
  private cssHeight = 0;
  private bufWidth = 0;
  private bufHeight = 0;

  private resizeObserver: ResizeObserver | null = null;
  private resizeRaf = 0;
  private dprQuery: MediaQueryList | null = null;
  private dprListener: (() => void) | null = null;
  private motionQuery: MediaQueryList | null = null;
  private motionListener: (() => void) | null = null;

  private hidden = typeof document !== 'undefined' ? document.hidden : false;
  private reducedMotion = false;

  constructor(options: FluidBackgroundOptions = {}) {
    this.opts = {
      colors: options.colors ?? null,
      cover: options.cover ?? null,
      colorSource: options.colorSource ?? 'auto',
      seed: options.seed ?? 0,
      speed: options.speed ?? 1,
      intensity: options.intensity ?? 1,
      blur: options.blur ?? 0.6,
      paused: options.paused ?? false,
      transitionMs: options.transitionMs ?? 1400,
      renderScale: options.renderScale ?? 0.55,
      maxFps: options.maxFps ?? 60,
      respectReducedMotion: options.respectReducedMotion ?? true,
      vignette: options.vignette ?? 0,
      onPalette: options.onPalette,
      onReady: options.onReady,
      onError: options.onError,
    };

    this.seedValue = normalizeSeed(this.opts.seed);
    this.specs = createBlobSpecs(this.seedValue);
    this.canvas = createCanvasElement();
  }

  /* ---------------------------------------------------------------- */
  /* Public controller surface                                         */
  /* ---------------------------------------------------------------- */

  get backend(): FluidBackend | null {
    return this.backendKind;
  }

  get ready(): boolean {
    return this.readyFlag;
  }

  get bufferSize(): { width: number; height: number } {
    return { width: this.bufWidth, height: this.bufHeight };
  }

  mount(container: HTMLElement): void {
    if (this.destroyed) throw new Error('FluidBackgroundEngine has been destroyed');
    if (this.container === container) return;

    this.container = container;
    container.appendChild(this.canvas);

    this.attachObservers();
    this.createRenderer();
    this.measure();
    this.refreshPalette(0, this.opts.transitionMs);
    this.sync();
  }

  setOptions(patch: Partial<FluidBackgroundOptions>): void {
    if (this.destroyed) return;

    const previous = this.opts;

    // Explicit `undefined` checks (not `??`) so that `colors: null` /
    // `cover: null` can actually clear a value, and field-by-field assignment
    // instead of `{ ...previous, ...patch }` because spreading a `Partial`
    // widens every property to `T | undefined`.
    const nextColors = patch.colors === undefined ? previous.colors : patch.colors;
    const nextCover = patch.cover === undefined ? previous.cover : patch.cover;
    const nextSource = patch.colorSource === undefined ? previous.colorSource : patch.colorSource;
    const nextSeed = patch.seed === undefined ? previous.seed : patch.seed;

    this.opts = {
      colors: nextColors,
      cover: nextCover,
      colorSource: nextSource,
      seed: nextSeed,
      speed: patch.speed === undefined ? previous.speed : patch.speed,
      intensity: patch.intensity === undefined ? previous.intensity : patch.intensity,
      blur: patch.blur === undefined ? previous.blur : patch.blur,
      paused: patch.paused === undefined ? previous.paused : patch.paused,
      transitionMs: patch.transitionMs === undefined ? previous.transitionMs : patch.transitionMs,
      renderScale: patch.renderScale === undefined ? previous.renderScale : patch.renderScale,
      maxFps: patch.maxFps === undefined ? previous.maxFps : patch.maxFps,
      respectReducedMotion:
        patch.respectReducedMotion === undefined ? previous.respectReducedMotion : patch.respectReducedMotion,
      vignette: patch.vignette === undefined ? previous.vignette : patch.vignette,
      onPalette: patch.onPalette ?? previous.onPalette,
      onReady: patch.onReady ?? previous.onReady,
      onError: patch.onError ?? previous.onError,
    };

    const seedChanged = normalizeSeed(nextSeed) !== this.seedValue;
    if (seedChanged) {
      this.seedValue = normalizeSeed(nextSeed);
      this.specs = createBlobSpecs(this.seedValue);
    }

    if (patch.renderScale !== undefined) this.applySize();

    // Value comparison, not `!== undefined`: the Vue adapter forwards the whole
    // option set on every prop change, and re-extracting the cover palette
    // whenever a slider moves would be both slow and visually wrong.
    const paletteChanged =
      !sameStringArray(nextColors, previous.colors) ||
      nextCover !== previous.cover ||
      nextSource !== previous.colorSource ||
      seedChanged;

    if (paletteChanged) this.refreshPalette(this.opts.transitionMs, this.opts.transitionMs);

    this.sync();
    this.redrawIfIdle();
  }

  setPalette(colors: string[], transitionMs?: number): void {
    if (this.destroyed) return;
    this.applyPalette(colors, transitionMs ?? this.opts.transitionMs);
    this.sync();
    this.redrawIfIdle();
  }

  async setCover(url: string | null): Promise<void> {
    if (this.destroyed) return;
    this.opts.cover = url;

    if (!url || !this.shouldExtractCover()) {
      this.applyPalette(this.resolveImmediate(), this.opts.transitionMs);
      this.sync();
      this.redrawIfIdle();
      return;
    }

    // Keeps whatever is already on screen (only a cold start shows the neutral
    // field), then cross-fades once the cover palette arrives.
    this.applyPalette(this.resolveImmediate(), this.opts.transitionMs);

    const token = ++this.paletteToken;
    let failed = false;
    const colors = await extractPalette(url, {
      seed: this.opts.seed,
      onFallback: (reason) => {
        failed = true;
        this.reportError(`cover palette unavailable: ${reason}`);
      },
    });
    if (this.destroyed || token !== this.paletteToken) return;
    if (failed) {
      this.sync();
      return;
    }
    this.paletteHex = colors;
    this.applyPalette(colors, this.opts.transitionMs);
    this.reportPalette(colors);
    this.sync();
    this.redrawIfIdle();
  }

  setPaused(paused: boolean): void {
    if (this.destroyed || this.opts.paused === paused) return;
    this.opts.paused = paused;
    if (paused) this.redrawIfIdle();
    this.sync();
  }

  pause(): void {
    this.setPaused(true);
  }

  resume(): void {
    this.setPaused(false);
  }

  getPalette(): string[] {
    return this.paletteHex.slice();
  }

  /** Paint exactly one frame, regardless of the loop state. */
  redraw(): void {
    if (this.destroyed || !this.renderer || this.bufWidth === 0) return;
    this.drawFrame(performance.now());
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    this.stopLoop();
    this.detachObservers();

    this.renderer?.dispose();
    this.renderer = null;
    this.backendKind = null;
    this.readyFlag = false;

    if (this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
    this.container = null;
  }

  /* ---------------------------------------------------------------- */
  /* Renderer setup                                                    */
  /* ---------------------------------------------------------------- */

  /**
   * Diagnostics must not be silent. Every degradation (backend fallback, cover
   * palette blocked) also goes to the console, prefixed, because the most common
   * failure — a CORS-tainted cover — otherwise shows up only as "the background
   * is grey" with nothing to point at.
   */
  private reportError(message: string): void {
    this.opts.onError?.(message);
    if (typeof console !== 'undefined') console.warn(`[suth-fluid-bg] ${message}`);
  }

  /**
   * One line per extracted cover. Without it there is no way to tell "the
   * extraction failed and we are showing the neutral field" from "the extraction
   * worked and the cover really is that muted".
   *
   * Every entry should now read `×1`: the palette guarantees nine distinct hexes,
   * and the dominant colour's area share is expressed as a family of neighbouring
   * shades rather than by repeating one hex (see `distinctSlotColors`). A `×2`
   * here means that guarantee was bypassed.
   */
  private reportPalette(colors: string[]): void {
    if (typeof console === 'undefined') return;
    const counts = new Map<string, number>();
    for (let i = 0; i < colors.length; i++) {
      const hex = colors[i];
      if (!hex) continue;
      counts.set(hex, (counts.get(hex) ?? 0) + 1);
    }
    const summary: string[] = [];
    counts.forEach((count, hex) => summary.push(`${hex}×${count}`));
    console.info('[suth-fluid-bg] cover palette', summary.join(' '));
  }

  private createRenderer(): void {
    const factories: { kind: FluidBackend; make: () => FluidRenderer }[] = [
      { kind: 'webgl', make: () => new GlRenderer(this.canvas) },
      { kind: 'canvas2d', make: () => new Canvas2dRenderer(this.canvas) },
    ];

    for (let i = 0; i < factories.length; i++) {
      const factory = factories[i];
      if (!factory) continue;

      try {
        const renderer = factory.make();
        this.renderer = renderer;
        this.backendKind = renderer.kind;
        this.readyFlag = true;
        this.bufWidth = 0;
        this.bufHeight = 0;
        this.applySize();
        this.opts.onReady?.(renderer.kind);
        return;
      } catch (error) {
        this.reportError(`${factory.kind}: ${errorMessage(error)}`);
        // A canvas that has handed out a WebGL context can never provide a 2D
        // one, so the fallback needs a brand new element.
        this.replaceCanvas();
      }
    }

    this.reportError('no rendering backend available');
  }

  private replaceCanvas(): void {
    const next = createCanvasElement();
    const parent = this.canvas.parentNode;
    if (parent) parent.replaceChild(next, this.canvas);
    this.canvas = next;
    this.bufWidth = 0;
    this.bufHeight = 0;
  }

  /* ---------------------------------------------------------------- */
  /* Sizing                                                            */
  /* ---------------------------------------------------------------- */

  private pixelRatio(): number {
    if (typeof window === 'undefined') return 1;
    return Math.min(window.devicePixelRatio || 1, MAX_DPR);
  }

  private applySize(): void {
    if (!this.renderer) return;

    const scale = clamp(this.opts.renderScale, 0.3, 1);
    const ratio = this.pixelRatio();
    const width = Math.max(MIN_BUFFER, Math.round(this.cssWidth * ratio * scale));
    const height = Math.max(MIN_BUFFER, Math.round(this.cssHeight * ratio * scale));

    if (width === this.bufWidth && height === this.bufHeight) return;

    this.bufWidth = width;
    this.bufHeight = height;
    this.renderer.resize(width, height);
    this.redrawIfIdle();
  }

  private measure(): void {
    const container = this.container;
    if (!container) return;

    const rect = container.getBoundingClientRect();
    const width = rect.width || container.clientWidth || 0;
    const height = rect.height || container.clientHeight || 0;
    if (width <= 0 || height <= 0) return;

    this.cssWidth = width;
    this.cssHeight = height;
    this.applySize();
    this.sync();
  }

  private scheduleMeasure(): void {
    if (this.resizeRaf) return;
    this.resizeRaf = requestAnimationFrame(() => {
      this.resizeRaf = 0;
      this.measure();
      this.redrawIfIdle();
    });
  }

  /* ---------------------------------------------------------------- */
  /* Observers                                                         */
  /* ---------------------------------------------------------------- */

  private attachObservers(): void {
    const container = this.container;
    if (container && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.scheduleMeasure());
      this.resizeObserver.observe(container);
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }

    this.watchPixelRatio();
    this.watchReducedMotion();
  }

  private detachObservers(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;

    if (this.resizeRaf) {
      cancelAnimationFrame(this.resizeRaf);
      this.resizeRaf = 0;
    }

    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }

    this.unwatchPixelRatio();
    this.unwatchReducedMotion();
  }

  private readonly handleVisibilityChange = (): void => {
    this.hidden = document.hidden;
    // Reset the clock so the first frame after returning does not integrate the
    // entire time the tab spent in the background.
    this.lastTick = 0;
    this.sync();
  };

  /**
   * `matchMedia('(resolution: Ndppx)')` flips exactly when the DPR changes —
   * browser zoom, or dragging the window between a retina and a non-retina
   * display. There is no `dprchange` event, so this is the only reliable way.
   */
  private watchPixelRatio(): void {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    this.unwatchPixelRatio();

    const dpr = window.devicePixelRatio || 1;
    const query = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const listener = (): void => {
      this.measure();
      this.watchPixelRatio();
    };

    query.addEventListener('change', listener);
    this.dprQuery = query;
    this.dprListener = listener;
  }

  private unwatchPixelRatio(): void {
    if (this.dprQuery && this.dprListener) {
      this.dprQuery.removeEventListener('change', this.dprListener);
    }
    this.dprQuery = null;
    this.dprListener = null;
  }

  private watchReducedMotion(): void {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    this.unwatchReducedMotion();

    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.reducedMotion = query.matches;

    const listener = (): void => {
      this.reducedMotion = query.matches;
      this.sync();
      this.redrawIfIdle();
    };

    query.addEventListener('change', listener);
    this.motionQuery = query;
    this.motionListener = listener;
  }

  private unwatchReducedMotion(): void {
    if (this.motionQuery && this.motionListener) {
      this.motionQuery.removeEventListener('change', this.motionListener);
    }
    this.motionQuery = null;
    this.motionListener = null;
  }

  /* ---------------------------------------------------------------- */
  /* Palette                                                           */
  /* ---------------------------------------------------------------- */

  private shouldExtractCover(): boolean {
    const source = this.opts.colorSource;
    return Boolean(this.opts.cover) && (source === 'auto' || source === 'cover');
  }

  private resolveImmediate(): string[] {
    const { colors, cover, colorSource, seed } = this.opts;
    const hasColors = Array.isArray(colors) && colors.length > 0;

    if (colorSource === 'seed') return paletteFromSeed(seed);
    if (colorSource === 'theme') return hasColors && colors ? adaptPalette(colors, seed) : paletteFromSeed(seed);

    if (cover) {
      // Never fall back to a seeded palette here: a seeded one is
      // indistinguishable from a successful extraction, so a blocked cover would
      // show confident colours the artwork does not contain.
      //
      // But do not blank out a palette that is already on screen either. Setting
      // the placeholder unconditionally made every track change flash grey for
      // the length of the image round-trip; holding the previous cover's colours
      // and cross-fading when the new ones arrive is both prettier and closer to
      // what a player normally does.
      if (this.paletteHex.length > 0) return this.paletteHex;
      return paletteNeutral();
    }

    if (colorSource === 'cover') return hasColors && colors ? adaptPalette(colors, seed) : paletteNeutral();
    if (hasColors && colors) return adaptPalette(colors, seed);
    return paletteFromSeed(seed);
  }

  private refreshPalette(immediateTransitionMs: number, coverTransitionMs: number): void {
    this.applyPalette(this.resolveImmediate(), immediateTransitionMs);

    if (!this.shouldExtractCover()) return;

    const cover = this.opts.cover;
    if (!cover) return;

    const token = ++this.paletteToken;
    let failed = false;

    void extractPalette(cover, {
      seed: this.opts.seed,
      onFallback: (reason) => {
        failed = true;
        this.reportError(`cover palette unavailable: ${reason}`);
      },
    }).then((colors) => {
      if (this.destroyed || token !== this.paletteToken) return;
      // Keep the neutral placeholder rather than painting invented colours.
      if (failed) return;
      this.paletteHex = colors;
      this.applyPalette(colors, coverTransitionMs);
      this.reportPalette(colors);
      this.sync();
      this.redrawIfIdle();
    });
  }

  private applyPalette(colors: string[], transitionMs: number): void {
    const parsed: RGB[] = [];
    for (let i = 0; i < colors.length; i++) {
      const hex = colors[i];
      if (!hex) continue;
      const rgb = parseHex(hex);
      if (rgb) parsed.push(rgb);
    }

    const next =
      parsed.length > 0
        ? parsed
        : paletteFromSeed(this.opts.seed).map((hex) => parseHex(hex) ?? DEFAULT_BACKGROUND);
    const now = performance.now();

    // Snapshot the currently *displayed* colours so an interrupted fade continues
    // from where the eye already is instead of snapping back to `fromColors`.
    this.fromColors = this.toColors.length > 0 ? this.frameColors(now) : next;
    // Same for the ambient colour: it occupies the corners, where a snap would
    // be more visible than in the centre.
    this.backgroundFrom = this.frameBackground(now);
    this.toColors = next;
    this.paletteHex = colors.slice();

    const duration = this.opts.paused ? 0 : Math.max(0, transitionMs);
    this.mixStart = now;
    this.mixDuration = duration;

    this.recomputeBackground();
    this.opts.onPalette?.(this.paletteHex);
  }

  /**
   * The ambient fallback is what thin blob coverage eases toward, so its
   * lightness sets the floor of the whole image. It used to be
   * `darkest × 0.4` (≈ sRGB 0.05), which is why the corners of the field read
   * as a hole instead of as a darker part of the artwork.
   *
   * Built from the palette's *mean* hue/chroma rather than its darkest entry:
   * the mean is the colour the eye already associates with the cover, and it
   * keeps the corners on the same side of the hue wheel as the field.
   */
  private recomputeBackground(): void {
    const colors = this.toColors;
    if (colors.length === 0) {
      this.background = [...DEFAULT_BACKGROUND];
      return;
    }

    let sumA = 0;
    let sumB = 0;
    let count = 0;
    for (let i = 0; i < colors.length; i++) {
      const color = colors[i];
      if (!color) continue;
      const lch = rgbToOklch(color);
      // Chroma is a vector, not a scalar: averaging the angle directly would
      // fold hues that sit either side of 0 rad onto each other.
      sumA += lch[1] * Math.cos(lch[2]);
      sumB += lch[1] * Math.sin(lch[2]);
      count++;
    }

    if (count === 0) {
      this.background = [...DEFAULT_BACKGROUND];
      return;
    }

    const meanA = sumA / count;
    const meanB = sumB / count;
    const chroma = clamp(Math.hypot(meanA, meanB) * 0.55, 0.03, 0.11);
    const hue = ((Math.atan2(meanB, meanA) % TAU) + TAU) % TAU;

    this.background = oklchToRgb([AMBIENT_L, chroma, hue]);
  }

  private mixProgress(now: number): number {
    if (this.mixDuration <= 0) return 1;
    return clamp((now - this.mixStart) / this.mixDuration, 0, 1);
  }

  private transitionActive(now: number): boolean {
    return this.mixProgress(now) < 1;
  }

  private frameBackground(now: number): RGB {
    const progress = this.mixProgress(now);
    if (progress >= 1) return this.background;
    return mixOklch(this.backgroundFrom, this.background, easeInOutCubic(progress));
  }

  private frameColors(now: number): RGB[] {
    if (this.toColors.length === 0) return [DEFAULT_BACKGROUND];

    const progress = this.mixProgress(now);
    if (progress >= 1) return this.toColors;

    const eased = easeInOutCubic(progress);
    const count = Math.max(this.fromColors.length, this.toColors.length, PALETTE_SIZE);
    const out: RGB[] = [];

    for (let i = 0; i < count; i++) {
      const from = this.fromColors[i % this.fromColors.length] ?? this.toColors[0] ?? DEFAULT_BACKGROUND;
      const to = this.toColors[i % this.toColors.length] ?? from;
      out.push(mixOklch(from, to, eased));
    }
    return out;
  }

  /* ---------------------------------------------------------------- */
  /* Frame loop                                                        */
  /* ---------------------------------------------------------------- */

  private timeScale(): number {
    if (this.reducedMotion && this.opts.respectReducedMotion) return 0;
    const speed = this.opts.speed;
    return Number.isFinite(speed) ? Math.max(0, speed) : 1;
  }

  private shouldRun(now: number): boolean {
    if (this.destroyed || !this.renderer || this.hidden) return false;
    if (this.cssWidth <= 0 || this.cssHeight <= 0) return false;
    if (this.opts.paused) return false;
    return this.timeScale() > 0 || this.transitionActive(now);
  }

  private sync(): void {
    const now = performance.now();
    if (this.shouldRun(now)) this.startLoop();
    else this.stopLoop();
  }

  private startLoop(): void {
    if (this.rafId) return;
    this.lastTick = 0;
    this.rafId = requestAnimationFrame(this.tick);
  }

  private stopLoop(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.lastTick = 0;
  }

  private redrawIfIdle(): void {
    if (this.rafId) return;
    this.redraw();
  }

  private readonly tick = (now: number): void => {
    this.rafId = requestAnimationFrame(this.tick);

    const delta = this.lastTick === 0 ? 16.6667 : Math.min(100, Math.max(0, now - this.lastTick));
    this.lastTick = now;
    this.time += delta * this.timeScale();

    const maxFps = this.opts.maxFps;
    const interval = maxFps > 0 ? 1000 / maxFps - 0.6 : 0;
    const running = this.shouldRun(now);

    // The `|| !running` branch guarantees a final frame at progress === 1 when a
    // palette fade is the only thing keeping the loop alive — otherwise the loop
    // stops one frame early and the colours freeze a hair short of the target.
    if (now - this.lastDraw >= interval || !running) this.drawFrame(now);

    if (!running) this.stopLoop();
  };

  private drawFrame(now: number): void {
    const renderer = this.renderer;
    if (!renderer || renderer.lost || this.bufWidth === 0) return;

    const aspect = this.cssWidth / this.cssHeight;
    const blobs = sampleBlobs(
      this.specs,
      this.time,
      { intensity: this.opts.intensity, blur: this.opts.blur, aspect },
      this.blobBuffer,
    );

    const frame: FluidFrame = {
      time: this.time,
      phase: warpPhase(this.time),
      // Capped at 1.25 even though `intensity` goes to 2: past that the warp
      // mapping folds over itself and the folds read as creases. See WARP_AMP_B.
      warp: Math.min(clamp(this.opts.intensity, 0, 2), 1.25),
      blobs,
      colors: this.frameColors(now),
      background: this.frameBackground(now),
      epsilon: coverageEpsilon(blobs),
      aspect,
      seed: this.seedValue % 997,
      vignette: clamp(this.opts.vignette, 0, 1),
    };

    renderer.draw(frame);
    this.lastDraw = now;
  }
}
