/**
 * The glow field: geometry for the blobs that make up the background.
 *
 * Both renderers consume the *same* sampled blob array, so the WebGL and Canvas
 * 2D paths are visually interchangeable instead of two separately tuned effects.
 *
 * Coordinate convention
 * ---------------------
 * "Field space": one unit equals the viewport **height**, origin at the centre.
 * The visible area is therefore `x ∈ [-aspect/2, aspect/2]`, `y ∈ [-0.5, 0.5]`.
 * A blob's `radius` is also expressed in field units, already multiplied by
 * `min(aspect, 1)`, which means the renderers can use `r_px = radius * height`
 * and get circular blobs on every aspect ratio.
 */

import { mulberry32, randomRange } from './random';
import type { FluidBlob } from './types';

export const BLOB_COUNT = 9;

/**
 * Wide kernel: drives both coverage and the "base" colour layer.
 *
 * This used to be 6, which made `exp(-6q)` fall to 1.5% at the corners of a
 * 16:9 viewport. `cov` there was 0.26, so those corners showed 74% `uAmbient` —
 * and `uAmbient` is the *palette mean*, i.e. a grey smear whenever the cover
 * has more than one hue. That is the "grey patch" the field still showed in
 * whichever corner the blobs happened to drift away from.
 *
 * At 2.2 the corner weight is ~20%, `cov` stays above 0.9 and the falloff is
 * gentle enough that no visible seam forms between blobs.
 */
export const K_COV = 2.2;

/**
 * Narrow kernel: the *local* colour layer, mixed on top of the wide-kernel
 * base.
 *
 * Direction matters here, and it is counter-intuitive. A normalised blend
 * `Σ(w·c)/Σw` converges on the arithmetic mean of the palette as the kernel
 * gets *wider* — nine blobs then all contribute roughly equally at every pixel
 * and the field turns into one colour with a gradient. Narrowing the kernel is
 * what pushes the blend toward a soft `argmax`, i.e. actual colour regions.
 *
 * The history of this value is the whole story: 12 → 8 → 6.5 was walked in
 * order to kill hard seams, and each step bought smoothness by spending colour
 * separation. At 6.5 with the radii below, every pixel sits under 6–9 blobs of
 * near-equal weight, so distinct hues average out — which is exactly the
 * "the colours all look the same" report.
 *
 * 10 pulls each blob's effective influence back to ≈0.55 × `radius` (weight at
 * the rim is `e^-10 ≈ 5e-5`), so a blob owns a readable territory. The seams
 * this reintroduces are no longer static: the domain warp (see `WARP_AMP_A`)
 * deforms every boundary continuously, so the eye reads them as the moving edge
 * of a liquid instead of a join between two discs.
 */
export const K_COL = 10;

/**
 * Weight of the local layer in the final colour, `0..1`.
 *
 * The wide-kernel `base` underneath is a very smooth average — it is what keeps
 * the corners from going grey, but every percent of it that survives the mix is
 * a percent of contrast removed from the whole screen. 0.82 leaves just enough
 * base to guarantee full coverage everywhere while letting the local hue
 * dominate, which is what makes two neighbouring colours actually read as two
 * colours.
 */
export const LOCAL_MIX = 0.82;

/**
 * Amplitude of the low-frequency domain warp, in field units (1 = viewport
 * height).
 *
 * This is what separates "a gradient that breathes" from "liquid". A normalised
 * blend of nine wide kernels is very nearly *translation invariant*: sliding a
 * centre changes almost no pixel, so moving the blobs alone reads as a static
 * image whose brightness pulses. Displacing the *sampling coordinate* instead
 * deforms every boundary at once, which is the only cheap cue the eye reads as
 * flow. 0.125 ≈ 12% of the viewport height — clearly visible, still smooth.
 */
export const WARP_AMP_A = 0.125;

/**
 * Amplitude of the high-frequency warp octave. Lower frequency content reads as
 * "big slow shapes"; this finer layer is what makes the edges look like they are
 * being stirred rather than merely pushed.
 *
 * Kept deliberately small. Its gradient is amplified by the phase coupling in
 * `warpField` (spatial freq 6.4 × the 0.32 offset term ≈ ×10.8), so at 0.035 the
 * combined |d(pw)/dp| stays just under 1. Above 1 the mapping folds, and a fold
 * in an otherwise smooth field shows up as a crease — i.e. exactly the hard
 * boundary this renderer is trying to avoid.
 */
export const WARP_AMP_B = 0.035;

/**
 * Angular speed of the warp phase, in rad/s (period ≈ 24 s).
 *
 * Every term in the warp is a whole multiple of this one phase, which is what
 * lets the engine wrap it to `0..2π` instead of shipping an ever-growing clock
 * to the shader. `mediump float` has a 10-bit mantissa, so a millisecond counter
 * alive for an hour quantises to whole seconds and the motion visibly stutters;
 * a bounded phase cannot. The wrapped pattern repeats every 24 s, but the blobs
 * themselves drift on unrelated frequencies, so the composite never loops.
 */
export const WARP_OMEGA = 0.26;

const TAU = Math.PI * 2;

/** Warp phase in `0..2π`, derived from the speed-scaled animation clock. */
export function warpPhase(timeMs: number): number {
  const raw = (timeMs * 0.001 * WARP_OMEGA) % TAU;
  return raw < 0 ? raw + TAU : raw;
}

/**
 * Mass at which the local layer is trusted at 50%.
 *
 * `local` is a normalised mean, so it is only meaningful while the narrow kernel
 * still carries weight there. In a corner that no blob is near, `wloc` falls to
 * ~1e-9 and `local` collapses to black; at `LOCAL_MIX` that corner gets painted
 * at 46% brightness, which reads as a grey patch in all four corners.
 *
 * Lowered from 0.006 to 0.003 when `K_COL` went to 10: the narrower kernel
 * halves `wloc` at any given distance, and at the old half-point the local layer
 * switched itself off well inside the visible area — the outer third of the
 * screen fell back to the wide kernel's average, i.e. precisely the "colours
 * fade into one another near the edges" half of the flat look.
 */
export const K_LOCAL_FLOOR = 0.003;

/**
 * Fraction of the centre coverage used as the `cov` half-point. Equivalent to
 * giving `uAmbient` this much weight in the normalised blend, so it is kept
 * small: with the wide kernel a corner still accumulates ~20% of the centre
 * weight, and at 0.012 that puts `cov ≈ 0.95` there instead of the 0.26 the old
 * narrow kernel produced. Ambient is a numeric guard now, not a visible
 * participant — the vignette supplies the depth instead.
 *
 * Lowered from 0.018 when the domain warp landed: the warp moves the sampling
 * point by up to ~0.18 field units, so a corner can now sample a position just
 * outside the viewport and lose coverage it used to have. The extra margin keeps
 * `uAmbient` invisible there instead of letting it creep back in as a corner
 * haze.
 */
const EPS_RATIO = 0.012;

export interface BlobSpec {
  /** Phases for the two-octave Lissajous drift. */
  phase: [number, number, number, number];
  /** Angular frequencies in rad/s, both very slow by design. */
  freq: [number, number];
  /** Amplitude components; `A2`/`B2` are the secondary octave. */
  orbit: [number, number, number, number];
  /** Radius before the `blur` multiplier, in min-dimension units. */
  baseRadius: number;
  /** Normalised so all weights sum to 1. */
  weight: number;
  /** Palette index this blob samples. */
  slot: number;
}

export interface BlobSampleOptions {
  intensity: number;
  blur: number;
  aspect: number;
}

/** Multi-octave drift amplitude at `intensity = 1`. */
const SPREAD = 0.62;

/** Slow global translation of the whole cluster, so it never feels pinned. */
const CLUSTER_DRIFT = 0.11;

/**
 * Radius breathing amplitude at `intensity = 1`.
 *
 * Swelling and shrinking is what makes the field read as *fluid*: with a wide
 * coverage kernel a pure translation barely changes any pixel (the weighted mean
 * is translation-invariant once the blobs overlap), so moving the centres alone
 * looks almost static. Modulating the radii moves the boundaries themselves.
 */
const RADIUS_BREATH = 0.16;

/**
 * Soft horizontal limit for a blob centre, as an inset from the viewport edge
 * in field units.
 *
 * `sx` peaks at ~0.9, so `sx · SPREAD · aspect` reaches `1.19` on a 16:9 screen
 * whose half-width is `0.89` — most of the time four of the nine centres sat
 * *outside* the viewport, which means their colour only ever entered the frame
 * as a patch pinned to a corner. Any blob that happened to carry a muted colour
 * then showed up as a grey block in that corner.
 *
 * Applied as `limit · tanh(raw / limit)` rather than a clamp: tanh is linear for
 * small offsets (the composition is untouched) and saturates smoothly near the
 * edge, so a blob never "hits a wall".
 */
const X_INSET = 0.03;

export function createBlobSpecs(seed: number): BlobSpec[] {
  const rng = mulberry32(seed);

  // Shuffle the palette slots once per seed so blob order != palette order.
  const slots: number[] = [];
  for (let i = 0; i < BLOB_COUNT; i++) slots.push(i % BLOB_COUNT);
  for (let i = slots.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const a = slots[i];
    const b = slots[j];
    if (a === undefined || b === undefined) continue;
    slots[i] = b;
    slots[j] = a;
  }

  const specs: BlobSpec[] = [];
  for (let i = 0; i < BLOB_COUNT; i++) {
    const a1 = randomRange(rng, 0.34, 0.62);
    const b1 = randomRange(rng, 0.34, 0.62);

    specs.push({
      phase: [randomRange(rng, 0, Math.PI * 2), randomRange(rng, 0, Math.PI * 2), randomRange(rng, 0, Math.PI * 2), randomRange(rng, 0, Math.PI * 2)],
      freq: [randomRange(rng, 0.14, 0.3), randomRange(rng, 0.14, 0.3)],
      orbit: [a1, a1 * randomRange(rng, 0.25, 0.45), b1, b1 * randomRange(rng, 0.25, 0.45)],
      // Deliberately small: a blob whose radius approaches a full viewport
      // height covers the whole screen on its own, and nine of those average
      // out to the palette mean. `radius / mean spacing ≈ 3` is the window
      // where the field reads as layered colour instead of one flat wash.
      //
      // Pulled in from 0.46–0.72 together with `K_COL` 6.5 → 10. Overlap, not
      // the kernel alone, is what flattens the palette: at the old radii the
      // nine discs covered ≈2× the viewport area and every pixel was an average
      // of six of them. Smaller discs plus a tighter kernel mean a pixel is
      // usually governed by two or three colours instead of the whole palette.
      baseRadius: randomRange(rng, 0.42, 0.62),
      weight: randomRange(rng, 0.55, 1),
      slot: slots[i] ?? i,
    });
  }

  // Normalise weights so the additive accumulation is exposure-stable
  // regardless of how many/which blobs the seed produced.
  const total = specs.reduce((sum, spec) => sum + spec.weight, 0) || 1;
  for (const spec of specs) spec.weight /= total;

  return specs;
}

/**
 * Sample blob positions for a given (already speed-scaled) time.
 *
 * Called once per frame; nine sin/cos pairs is a rounding error next to a
 * single full-screen fill, so there is no need to cache anything.
 */
export function sampleBlobs(
  specs: BlobSpec[],
  timeMs: number,
  options: BlobSampleOptions,
  out?: FluidBlob[],
): FluidBlob[] {
  const t = timeMs / 1000;

  const intensity = clampNumber(options.intensity, 0, 2);
  // A hard floor on the spread: at `intensity = 0` every blob would sit on the
  // origin and the field would collapse into a single flat colour block.
  const spread = SPREAD * (0.25 + 0.75 * intensity);
  const radiusScale = 0.72 + 0.55 * clampNumber(options.blur, 0, 1);
  const aspect = Math.max(0.2, options.aspect);
  const minExtent = Math.min(aspect, 1);
  // Portrait viewports shrink the field to a narrow column, so the corner
  // coverage of an unboosted radius lands ~10% lower than on landscape. This
  // brings both extremes back to the same look.
  const portraitBoost = aspect < 1 ? 1.25 : 1;

  // Cluster drift, deliberately slower than the individual orbits (but not so
  // slow that it is invisible: 0.031 rad/s was a 200-second cycle).
  const driftX = Math.cos(t * 0.058 + 1.7) * CLUSTER_DRIFT * intensity;
  const driftY = Math.sin(t * 0.051 + 0.4) * CLUSTER_DRIFT * intensity;

  const target = out ?? [];
  target.length = specs.length;

  // Blob centres are soft-limited so none of them parks off-screen (see X_INSET).
  const xLimit = Math.max(0.15, aspect * 0.5 - X_INSET);
  const yLimit = Math.max(0.15, 0.5 - X_INSET);

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    if (!spec) continue;

    const [p0, p1, p2, p3] = spec.phase;
    const [f0, f1] = spec.freq;
    const [a1, a2, b1, b2] = spec.orbit;

    const sx = a1 * Math.sin(t * f0 + p0) + a2 * Math.sin(t * f0 * 0.47 + p1);
    const sy = b1 * Math.cos(t * f1 + p2) + b2 * Math.cos(t * f1 * 0.61 + p3);

    // Two detuned sines multiplied together: the product never repeats on the
    // position period, so the swell reads as organic rather than as a pulse.
    const breathe =
      1 +
      RADIUS_BREATH *
        intensity *
        Math.sin(t * f0 * 1.15 + p1) *
        Math.sin(t * f1 * 0.73 + p3);

    const existing = target[i];
    const x = xLimit * Math.tanh(((sx * spread + driftX) * aspect) / xLimit);
    const y = yLimit * Math.tanh((sy * spread + driftY) / yLimit);
    const radius = spec.baseRadius * radiusScale * minExtent * portraitBoost * breathe;

    if (existing) {
      existing.x = x;
      existing.y = y;
      existing.radius = radius;
      existing.weight = spec.weight;
      existing.slot = spec.slot;
    } else {
      target[i] = { x, y, radius, weight: spec.weight, slot: spec.slot };
    }
  }

  return target;
}

/**
 * Half-point of the coverage ramp, measured from the *centre* coverage of the
 * current frame.
 *
 * `wsum` at the centre scales with `radius² / K`, and `radius` swings by ~1.8×
 * across the `blur` range, so a constant epsilon would let the centre coverage
 * drift from 0.91 to 0.98 and visibly change how flat the field looks. Passing
 * a per-frame epsilon pins `cov(0, 0)` at ≈0.99 for every option combination,
 * while corners stay purely geometric.
 */
export function coverageEpsilon(blobs: FluidBlob[]): number {
  let ref = 0;
  for (let i = 0; i < blobs.length; i++) {
    const blob = blobs[i];
    if (!blob) continue;
    const r2 = blob.radius * blob.radius;
    if (r2 <= 0) continue;
    ref += blob.weight * Math.exp((-K_COV * (blob.x * blob.x + blob.y * blob.y)) / r2);
  }
  const eps = EPS_RATIO * ref;
  return eps > 1e-5 ? eps : 5e-3;
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 1;
  return value < min ? min : value > max ? max : value;
}
