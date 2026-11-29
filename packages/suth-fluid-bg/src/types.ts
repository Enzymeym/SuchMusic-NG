/**
 * Public type surface of `suth-fluid-bg`.
 *
 * The renderer is deliberately option-object driven rather than prop-driven at
 * the core level: the engine can be used headlessly (no Vue), and the Vue
 * component is a very thin adapter over it.
 */

/** Which drawing backend actually ended up running. */
export type FluidBackend = 'webgl' | 'canvas2d';

/**
 * Where the palette comes from.
 *
 * - `auto`  : cover if one is available, else theme colours, else seeded palette
 * - `cover` : cover only (seeded palette while the cover is missing/failed)
 * - `theme` : the supplied `colors`, ignoring the cover
 * - `seed`  : never look at the cover, derive everything from `seed`
 */
export type FluidColorSource = 'auto' | 'cover' | 'theme' | 'seed';

/** Image inputs accepted by `extractPalette`. */
export type FluidImageSource =
  | string
  | Blob
  | HTMLImageElement
  | HTMLCanvasElement
  | ImageBitmap
  | OffscreenCanvas;

export interface FluidBackgroundOptions {
  /** Explicit palette. Highest priority when provided (see `colorSource`). */
  colors?: string[] | null;
  /** Cover image URL. Used for colour extraction when `colorSource` allows it. */
  cover?: string | null;
  /** Default `'auto'`. */
  colorSource?: FluidColorSource;

  /** Seed for blob motion AND for the fallback palette. Default `0`. */
  seed?: number | string;

  /** Flow speed multiplier, `0..3`. Default `1`. `0` freezes the drift. */
  speed?: number;
  /** Motion amplitude + glow weight, `0..2`. Default `1`. */
  intensity?: number;
  /** Glow radius / falloff softness, `0..1`. Default `0.6`. */
  blur?: number;

  /** Freeze the animation but keep the last frame painted. Default `false`. */
  paused?: boolean;

  /** Palette cross-fade duration in ms. Default `1400`. `0` = instant. */
  transitionMs?: number;

  /**
   * Backing-store size relative to CSS pixels (after DPR capping), `0.3..1`.
   * Default `0.7`. Lower = softer and cheaper; the CSS upscale supplies blur.
   */
  renderScale?: number;

  /** Frame cap. Default `60`. `0` = uncapped (still vsync-limited). */
  maxFps?: number;

  /**
   * When the OS asks for reduced motion, freeze the drift. Default `true`.
   * Palette transitions still render a single frame so colour updates land.
   */
  respectReducedMotion?: boolean;

  /** Extra dimming applied on top of the palette, `0..1`. Default `0`. */
  vignette?: number;

  onPalette?: (colors: string[]) => void;
  onReady?: (backend: FluidBackend) => void;
  onError?: (message: string) => void;
}

export interface FluidBackgroundController {
  /** `null` until the first successful init. */
  readonly backend: FluidBackend | null;
  readonly ready: boolean;
  /** Current backing-store size in device pixels (debug / playground). */
  readonly bufferSize: { width: number; height: number };

  setOptions(patch: Partial<FluidBackgroundOptions>): void;
  setPalette(colors: string[], transitionMs?: number): void;
  setCover(url: string | null): Promise<void>;
  setPaused(paused: boolean): void;
  pause(): void;
  resume(): void;
  getPalette(): string[];
  /** Force a repaint. Required after a state change while paused. */
  redraw(): void;
  destroy(): void;
}

/** A single glow blob in normalised, aspect-corrected space. */
export interface FluidBlob {
  /** Centre, `0..1` in the aspect-corrected square. */
  x: number;
  y: number;
  /** Radius in the same normalised units (fraction of the short side). */
  radius: number;
  /** Relative influence, normalised so all weights sum to 1. */
  weight: number;
  /** Index into the palette. */
  slot: number;
}

/** Resolved per-frame description handed to a renderer. */
export interface FluidFrame {
  /** Elapsed animation time in ms (already speed-scaled by the caller). */
  time: number;
  /**
   * Domain-warp phase in `0..2π` (see `warpPhase`). Bounded by design: a raw
   * elapsed-time clock loses its fractional part in `mediump`, which turns the
   * flow into visible stutter after a few minutes.
   */
  phase: number;
  /** Domain-warp amplitude multiplier, `0..2`. `0` disables the distortion. */
  warp: number;
  blobs: FluidBlob[];
  /** Palette as `[r, g, b]` in `0..1` sRGB. */
  colors: [number, number, number][];
  /**
   * The colour the field falls back to where blob coverage is thin. A tinted
   * mid-dark colour, *not* black — black is what makes the corners read as a
   * hole instead of as a darker part of the artwork.
   */
  background: [number, number, number];
  /**
   * Half-point of the coverage ramp. Computed per frame so the centre coverage
   * stays constant across `blur` / `intensity` / aspect changes.
   */
  epsilon: number;
  /** Viewport aspect ratio (`width / height`). */
  aspect: number;
  /** Stable seed for dithering. */
  seed: number;
  /** Extra edge dimming, `0..1`. */
  vignette: number;
}

export interface FluidRenderer {
  readonly kind: FluidBackend;
  /** True while the WebGL context is lost; the loop then idles instead of drawing. */
  readonly lost: boolean;
  /** Cache buffer size in device pixels. */
  resize(width: number, height: number): void;
  draw(frame: FluidFrame): void;
  dispose(): void;
}
