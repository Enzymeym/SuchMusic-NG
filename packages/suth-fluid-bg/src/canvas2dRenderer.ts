/**
 * Canvas 2D backend — used when WebGL is unavailable, blocked, or the fragment
 * uniform budget is too small.
 *
 * The field is low-frequency by construction, so it is *evaluated on a tiny
 * grid* (short side 24 cells) and then blown up, instead of being painted with
 * nine full-screen radial gradients. That has three consequences worth noting:
 *
 *   - No additive blending. The old path used `lighter` with nine ~0.14-alpha
 *     gradients, which pinned the centre at `1.05 × mean(palette)` and made
 *     every pixel approach the same washed-out colour.
 *   - Cost is now dominated by the final blit, not by the maths: ~1000 cells ×
 *     9 blobs is a rounding error next to one full-screen drawImage.
 *   - The upscale is a single bilinear step. Chaining 2× steps is mathematically
 *     an identity for bilinear filtering, so the extra passes buy nothing; the
 *     blockiness is removed by a blur on the 2× intermediate instead, which is
 *     where it costs ~20µs rather than 4M pixels.
 */

import {
  BLOB_COUNT,
  K_COL,
  K_COV,
  K_LOCAL_FLOOR,
  LOCAL_MIX,
  WARP_AMP_A,
  WARP_AMP_B,
} from './field';
import { mulberry32 } from './random';
import type { RGB } from './color';
import type { FluidBackend, FluidFrame, FluidRenderer } from './types';

/** Cells along the shorter viewport axis. */
const GRID_SHORT = 28;

/** Low-pass radius applied on the 2× intermediate, in its own pixels. */
const GRID_BLUR = 1.6;

/**
 * Extra cells evaluated outside the viewport on every side.
 *
 * `ctx.filter = blur(1.6px)` feathers everything it draws, including the source
 * edge. One intermediate pixel covers half a cell (the intermediate is 2× the
 * grid), so a 1.6px blur needs ~3 cells of apron to keep its feather off the
 * visible area — 4 leaves a margin.
 */
const APRON = 4;

/** Ambient lift above the centre, matching the shader. */
const LIFT = 0.16;
const LIFT_FALLOFF = 4.2;

/** Vignette floor at `vignette = 0`; extra dimming scales the remainder. */
const VIGNETTE_FLOOR = 0.9;

/** Fallback colour for an out-of-range palette slot. */
const ZERO: RGB = [0, 0, 0];

const NOISE_TILE = 96;
const NOISE_ALPHA = 0.045;

function cssColor(rgb: RGB, alpha: number): string {
  const r = Math.round(Math.min(1, Math.max(0, rgb[0])) * 255);
  const g = Math.round(Math.min(1, Math.max(0, rgb[1])) * 255);
  const b = Math.round(Math.min(1, Math.max(0, rgb[2])) * 255);
  return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(4)})`;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Matches `shoulder()` in the fragment shader: linear below 0.86. */
function shoulder(v: number): number {
  return v <= 0.86 ? v : 0.86 + 0.14 * (1 - Math.exp(-(v - 0.86) / 0.14));
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export class Canvas2dRenderer implements FluidRenderer {
  readonly kind: FluidBackend = 'canvas2d';

  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;

  private grid: HTMLCanvasElement | null = null;
  private gridCtx: CanvasRenderingContext2D | null = null;
  private mid: HTMLCanvasElement | null = null;
  private midCtx: CanvasRenderingContext2D | null = null;
  private image: ImageData | null = null;
  private gridW = 0;
  private gridH = 0;
  private supportsFilter = false;

  private noise: CanvasPattern | null = null;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    if (!ctx) throw new Error('Canvas 2D is not available');
    this.ctx = ctx;
    this.noise = this.createNoisePattern();
  }

  get lost(): boolean {
    return false;
  }

  private createNoisePattern(): CanvasPattern | null {
    if (typeof document === 'undefined') return null;

    const tile = createCanvas(NOISE_TILE, NOISE_TILE);
    const tileCtx = tile.getContext('2d');
    if (!tileCtx) return null;

    const image = tileCtx.createImageData(NOISE_TILE, NOISE_TILE);
    const rng = mulberry32(0x51ed270b);
    for (let i = 0; i < image.data.length; i += 4) {
      const v = 118 + Math.round(rng() * 60);
      image.data[i] = v;
      image.data[i + 1] = v;
      image.data[i + 2] = v;
      image.data[i + 3] = 255;
    }
    tileCtx.putImageData(image, 0, 0);

    return this.ctx.createPattern(tile, 'repeat');
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
  }

  /** (Re)allocates the evaluation grid; only touched when the aspect changes. */
  private ensureGrid(gridW: number, gridH: number): void {
    if (this.grid && this.image && this.gridW === gridW && this.gridH === gridH) return;

    // Extra cells on every side ("apron"). The blur below feathers whatever it
    // draws into transparency at the canvas border; without the apron that
    // feather lands inside the visible area and the ambient backdrop shows
    // through as a ~30px grey frame after the upscale.
    const padW = gridW + APRON * 2;
    const padH = gridH + APRON * 2;

    const grid = this.grid ?? createCanvas(padW, padH);
    grid.width = padW;
    grid.height = padH;
    const gridCtx = grid.getContext('2d');
    if (!gridCtx) throw new Error('Canvas 2D grid context unavailable');

    const mid = this.mid ?? createCanvas(gridW * 2, gridH * 2);
    mid.width = gridW * 2;
    mid.height = gridH * 2;
    const midCtx = mid.getContext('2d');
    if (!midCtx) throw new Error('Canvas 2D intermediate context unavailable');

    this.grid = grid;
    this.gridCtx = gridCtx;
    this.mid = mid;
    this.midCtx = midCtx;
    this.image = gridCtx.createImageData(padW, padH);
    this.gridW = gridW;
    this.gridH = gridH;
    this.supportsFilter = typeof midCtx.filter === 'string';
  }

  /**
   * Evaluates the field into the grid's ImageData. This is the single place the
   * density is decided: because it is written at grid resolution, any dither
   * added here would be magnified into a visible block pattern on upscale.
   */
  private fillGrid(frame: FluidFrame): void {
    const image = this.image;
    const gridCtx = this.gridCtx;
    if (!image || !gridCtx) return;

    const data = image.data;
    const gw = this.gridW;
    const gh = this.gridH;
    const aspect = frame.aspect > 0 ? frame.aspect : gw / gh;
    const blobs = frame.blobs;
    const colors = frame.colors;
    const count = Math.min(blobs.length, BLOB_COUNT);
    const ambient = frame.background;
    const eps = Math.max(frame.epsilon, 1e-6);
    // Corner distance in the same (x-compressed) metric the shader uses.
    const vc = Math.hypot(0.62 * aspect * 0.5, 0.5);
    const floor = VIGNETTE_FLOOR - 0.08 * Math.min(1, Math.max(0, frame.vignette));
    // Domain warp, term for term identical to `warpField` in the shader: the two
    // backends have to agree or swapping them changes the look.
    const phase = frame.phase;
    const warp = Math.max(0, frame.warp);
    const glowX = 0.1 * Math.sin(phase + 0.5);
    const glowY = 0.36 + 0.06 * Math.sin(2 * phase + 1.1);

    let offset = 0;
    // `gw`/`gh` are the *visible* cell counts; the bitmap carries an `APRON`
    // ring of extra cells, so cell (0, 0) sits well outside the viewport.
    for (let gy = 0; gy < gh + APRON * 2; gy++) {
      // ImageData is y-down, field space is y-up.
      const py = 0.5 - (gy - APRON + 0.5) / gh;

      for (let gx = 0; gx < gw + APRON * 2; gx++, offset += 4) {
        const px = ((gx - APRON + 0.5) / gw - 0.5) * aspect;

        // Warped sample position. Everything that queries the blobs uses it;
        // the glow and the vignette stay on the plain coordinate.
        const a1 = Math.sin(py * 3.1 + phase);
        const a2 = Math.sin(px * 2.7 - phase + 1.7);
        const b1 = Math.sin((py + 0.32 * a1) * 6.4 - 2 * phase);
        const b2 = Math.cos((px + 0.32 * a2) * 5.7 + 2 * phase + 0.9);
        const wx = px + (a1 * WARP_AMP_A + b1 * WARP_AMP_B) * warp;
        const wy = py + (a2 * WARP_AMP_A + b2 * WARP_AMP_B) * warp;

        let accWR = 0;
        let accWG = 0;
        let accWB = 0;
        let wW = 0;
        let accNR = 0;
        let accNG = 0;
        let accNB = 0;
        let wN = 0;

        for (let i = 0; i < count; i++) {
          const blob = blobs[i];
          if (!blob) continue;
          const r = blob.radius > 1e-4 ? blob.radius : 1e-4;
          const dx = (wx - blob.x) / r;
          const dy = (wy - blob.y) / r;
          const q = dx * dx + dy * dy;

          const color = colors[blob.slot % colors.length] ?? ZERO;

          // Wide kernel: the smooth base layer (matches the shader's accW).
          const ww = blob.weight * Math.exp(-q * K_COV);
          wW += ww;
          accWR += color[0] * ww;
          accWG += color[1] * ww;
          accWB += color[2] * ww;

          // Narrow kernel: local hue.
          const wn = blob.weight * Math.exp(-q * K_COL);
          wN += wn;
          accNR += color[0] * wn;
          accNG += color[1] * wn;
          accNB += color[2] * wn;
        }

        const cov = wW / (wW + eps);
        const invW = wW > 1e-6 ? 1 / wW : 0;
        const invN = wN > 1e-5 ? 1 / wN : 0;
        // Same trust curve as the shader's `wl`: without it a corner with no
        // nearby blob gets `local` ≈ black mixed in at half strength.
        const mixN = invN > 0 ? LOCAL_MIX * cov * (wN / (wN + K_LOCAL_FLOOR)) : 0;

        let cr = ambient[0] + (accWR * invW - ambient[0]) * cov;
        let cg = ambient[1] + (accWG * invW - ambient[1]) * cov;
        let cb = ambient[2] + (accWB * invW - ambient[2]) * cov;

        if (mixN > 0) {
          cr += (accNR * invN - cr) * mixN;
          cg += (accNG * invN - cg) * mixN;
          cb += (accNB * invN - cb) * mixN;
        }

        const lift = 1 + LIFT * Math.exp(-Math.hypot(px - glowX, py - glowY) * LIFT_FALLOFF);
        const dim = 1 + (floor - 1) * smoothstep(0.72, 1, Math.hypot(px * 0.62, py) / vc);

        data[offset] = shoulder(cr * lift * dim) * 255;
        data[offset + 1] = shoulder(cg * lift * dim) * 255;
        data[offset + 2] = shoulder(cb * lift * dim) * 255;
        data[offset + 3] = 255;
      }
    }

    gridCtx.putImageData(image, 0, 0);
  }

  draw(frame: FluidFrame): void {
    if (this.disposed) return;

    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (w < 1 || h < 1) return;

    const aspect = frame.aspect > 0 ? frame.aspect : w / h;
    const gridW = aspect >= 1 ? Math.max(2, Math.round(GRID_SHORT * aspect)) : GRID_SHORT;
    const gridH = aspect >= 1 ? GRID_SHORT : Math.max(2, Math.round(GRID_SHORT / aspect));

    this.ensureGrid(gridW, gridH);
    this.fillGrid(frame);

    const grid = this.grid;
    const mid = this.mid;
    const midCtx = this.midCtx;
    if (!grid || !mid || !midCtx) return;

    // Flood the intermediate with the ambient colour first: the blur below
    // feathers the grid's border into transparency, and without a backdrop that
    // would read as a dark 1px frame once upscaled.
    midCtx.globalCompositeOperation = 'source-over';
    midCtx.filter = 'none';
    midCtx.fillStyle = cssColor(frame.background, 1);
    midCtx.fillRect(0, 0, mid.width, mid.height);
    if (this.supportsFilter) midCtx.filter = `blur(${GRID_BLUR}px)`;
    // The apron ring is blitted outside the canvas, so the blur below feathers
    // off-canvas instead of leaving a translucent border that the ambient
    // backdrop would show through once upscaled.
    const cellW = mid.width / gridW;
    const cellH = mid.height / gridH;
    midCtx.imageSmoothingEnabled = true;
    midCtx.drawImage(
      grid,
      -APRON * cellW,
      -APRON * cellH,
      mid.width + 2 * APRON * cellW,
      mid.height + 2 * APRON * cellH,
    );
    midCtx.filter = 'none';

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.fillStyle = cssColor(frame.background, 1);
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mid, 0, 0, w, h);

    // No second vignette pass here: `fillGrid` already applies the shader's
    // `dim` term per cell. Stacking a radial gradient on top made this backend
    // 10-18% darker in the corners than the WebGL one, which read as a grey
    // patch rather than as depth.

    if (this.noise) {
      ctx.globalAlpha = NOISE_ALPHA;
      ctx.fillStyle = this.noise;
      ctx.fillRect(0, 0, w, h);
      ctx.globalAlpha = 1;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.noise = null;
    this.grid = null;
    this.gridCtx = null;
    this.mid = null;
    this.midCtx = null;
    this.image = null;
    // Dropping the reference to a huge bitmap matters more than an explicit
    // clear; shrink it so the memory is reclaimable immediately.
    this.canvas.width = 1;
    this.canvas.height = 1;
  }
}
