/**
 * Palette extraction and palette synthesis.
 *
 * Strategy: downscale the cover to a 64×64 bitmap, read it into OKLab, run a
 * deterministic k-means, merge the resulting shades back into real colour groups,
 * then rank those groups **by area**. The six biggest groups become the palette;
 * `SLOT_SHARES` then hands the dominant family 3 of the nine slots and the rest
 * 2/1/1/1/1. Every colour is widened into a band that is usable as a full-bleed
 * field (`expandPalette`), and repeats are resolved into distinct shades so no
 * two blobs ever share a hex (`distinctSlotColors`).
 *
 * Two earlier strategies are worth avoiding:
 * - A 5-bit RGB histogram ranked the biggest *buckets*. A dominant gradient is
 *   smeared across dozens of adjacent buckets, so the winners were the flat
 *   accents and the true dominant never surfaced.
 * - Giving every colour exactly one slot meant the renderer's weighted average
 *   pulled the dominant hue 8/9 of the way toward the accents, turning a vivid
 *   sleeve into a muted wash.
 *
 * Hard rule: **no colour may enter the palette unless it is on the cover.**
 * Slots are filled by *shading* the chosen colours (same hue, a step of OKLCH
 * lightness) and by interpolating between them, never by repeating a hex and
 * never by rotating hue; extraction failure yields a neutral field plus a
 * reported reason, never a plausible-looking seeded palette.
 *
 * No dependency, no `<canvas>` in the DOM: everything goes through a detached
 * (or offscreen) 2D context.
 *
 * Cross-origin covers get two attempts: the direct CORS load, then a same-origin
 * proxy (`/__cover_proxy`, see `vite.config.ts`). NetEase's image CDN sends no
 * `Access-Control-Allow-Origin`, so without the second attempt every NetEase
 * track ends up on the neutral field — the pixels are simply unreadable.
 */

import {
  clamp,
  deltaOklab,
  mixOklch,
  oklabToOklch,
  oklchToRgb,
  rgbToHex,
  rgbToOklch,
  parseHex,
  srgbToOklab,
  type OKLab,
  type OKLCH,
  type RGB,
} from './color';
import { hashString, jitter, mulberry32, normalizeSeed, randomRange, type Rng } from './random';
import type { FluidImageSource } from './types';

/**
 * One entry per blob: `field.ts` assigns `slot = i % BLOB_COUNT`, so a mismatch
 * would silently wrap several blobs onto the same colour and flatten the field.
 */
export const PALETTE_SIZE = 9;

/**
 * Sample bitmap edge length. 64×64 = 4096 px. It used to be 40×40, which was too
 * coarse for the clustering pass to separate a gradient-dominant sleeve from its
 * accents.
 */
const SAMPLE_SIZE = 64;

/**
 * k for the k-means pass. Comfortably more than the four or five colours a
 * sleeve actually has, so gradients split into shades instead of being averaged
 * into a single muddy cluster.
 *
 * 12 rather than 10: the accent on a sleeve is often small (a logo, a rim
 * light), and with the extra centroids it gets its own cluster instead of being
 * absorbed by the dominant gradient. That accent is frequently the *only*
 * second hue the artwork has, so losing it collapsed the palette to one hue and
 * a ladder of shades — the "everything looks the same" report.
 */
const CLUSTER_COUNT = 12;

const KMEANS_ITERATIONS = 8;

/**
 * Minimum OKLab distance between two accepted palette entries.
 *
 * 0.075 rather than 0.1: now that `MAX_COLORS` caps the field at three hues,
 * the separation requirement no longer has to do the "don't put two similar
 * colours on screen" job on its own — the cap does. At 0.1 a legitimately
 * distinct secondary (a 25° hue step at similar lightness lands near 0.08) was
 * being rejected, leaving a single hue on screen and, worse, promoting a
 * different colour to second place. Rejection here should only catch colours
 * that are effectively the same.
 */
const MIN_SEPARATION = 0.075;

/**
 * Minimum share of the artwork a cluster must cover. The renderer paints every
 * entry across a large region, so a colour covering 1% of the sleeve reads as a
 * big wrong-looking patch on screen.
 */
const MIN_WEIGHT = 0.012;

/**
 * Hard cap on distinct hues on screen.
 *
 * Three, and the cap is the point: past three hues the field stops reading as
 * "one atmosphere tinted by the artwork" and starts reading as a rainbow. The
 * nine slots are not nine colours — the extra slots are *shades of the same
 * three hues* (see `distinctSlotColors`), which is what a large soft backdrop
 * wants. More hues do buy separation, but separation was never the goal here;
 * coherence was.
 */
const MAX_COLORS = 3;

/** Near-black / near-white pixels are borders, lettering or vignettes. */
const LIGHT_FLOOR = 0.07;
const LIGHT_CEIL = 0.94;

/**
 * Minimum OKLCH chroma for a colour to earn its own blob.
 *
 * A cluster just above `LIGHT_FLOOR` can still be almost perfectly neutral — a
 * white border, grey lettering, a shadow ramp. `adaptForBackground` leaves chroma
 * essentially untouched (so the field never invents a hue the cover lacks), which
 * means such a cluster is painted as an unmistakable **grey blob** in whichever
 * corner its blob happens to drift to. That is the "grey patch" symptom.
 *
 * Clusters below this are skipped; if the whole sleeve is neutral the filter is
 * dropped and the grey field is the honest answer.
 *
 * Raised from 0.03: chroma 0.03 is still visually indistinguishable from grey,
 * and a blob carrying it reads as a grey patch on screen.
 */
const MIN_SLOT_CHROMA = 0.07;

/**
 * How many of the nine slots each colour's *family* gets, dominant first.
 *
 * This is what makes the field read as *the cover's* colour instead of an
 * average of it. Every colour used to get exactly one slot, so the renderer's
 * weighted average pulled the dominant hue 8/9 of the way toward the accents and
 * a vivid sleeve came out as a muted wash.
 *
 * Three families at 4/3/2. The dominant hue owns nearly half the screen, the
 * second a third, and the accent fills the rest — the classic three-tone album
 * backdrop. Ordering still matters (`chosen[0]` is by area), so the biggest mass
 * of the artwork is the biggest mass of the field.
 *
 * The entries must sum to `PALETTE_SIZE` after rounding (4 + 3 + 2 = 9);
 * anything beyond that is truncated, anything short is filled by `growPalette`.
 */
const SLOT_SHARES = [0.45, 0.33, 0.22];

/**
 * Usable band for a full-bleed field.
 *
 * The field sits *behind* lyrics, so the band is deliberately dim: the palette
 * carries the cover's hues, not its exposure. Earlier the ceiling was 0.74 and
 * the chroma ceiling 0.34, which put the brightest blob around sRGB 0.68 at full
 * saturation — legible as album art, but too loud as a backdrop, and it fought
 * the white lyric text for attention.
 *
 * The span still has to stay wide enough that the seven colours remain
 * distinguishable (that was the previous complaint), so the whole window moves
 * down rather than collapsing: 0.25–0.65 is 0.40 of travel, only 0.04 narrower
 * than before.
 *
 * `C_MIN` is deliberately tiny. It used to be 0.06, which forced a visible
 * colour cast onto covers whose dominant tone is genuinely neutral (grey, white,
 * near-black) — the field then showed tinted patches the artwork never had.
 *
 * `C_MAX` is only an outer shell. It is deliberately set *above* what
 * `tameChroma` will ever return, so the real saturation limit lives in one place
 * (the loudness budget below) rather than being split across two constants that
 * would silently disagree. Its job is to stop a caller passing something absurd
 * from reaching the colour maths at all.
 */
const L_MIN = 0.25;
const L_MAX = 0.65;
const C_MIN = 0.02;
const C_MAX = 0.27;

/** Chroma the lift aims for, and how much of the gap to close. */
const CHROMA_TARGET = 0.18;
const CHROMA_LIFT = 0.5;

/**
 * Loudness budget — the parameters of `tameChroma`.
 *
 * The field sits behind lyrics, so its saturation is a *contrast* budget as much
 * as a colour choice: the brighter and more saturated the backdrop, the less the
 * white text can hold its own. These are the numbers that decide where "colour"
 * ends and "glare" begins.
 *
 * - `QUIET_FROM`: below this OKLCH lightness no penalty applies. Dark, saturated
 *   colours read as depth rather than glare, so the whole band under it is left
 *   at full strength.
 * - `VIVID_KNEE` / `VIVID_CAP`: chroma at which the shoulder starts and the value
 *   it asymptotes to, at the *dark* end of the band. `VIVID_CAP - VIVID_KNEE`
 *   sets how soft the shoulder is; raising the cap re-admits one loud hue, raising
 *   the knee quietly desaturates the entire field.
 * - `VIVID_LUMA_DROP`: fraction of the budget the brightest colour gives up. At
 *   0.3 and `L = L_MAX` the knee lands near 0.10 and the cap near 0.14, i.e. the
 *   bright end of the palette is deliberately much quieter than the dark end.
 * - `GAMUT_HEADROOM`: fraction of the sRGB ceiling a background colour may
 *   occupy. Everything above this is displayable but nothing above it is calm.
 */
const QUIET_FROM = 0.42;
const VIVID_KNEE = 0.148;
const VIVID_CAP = 0.2;
const VIVID_LUMA_DROP = 0.3;
const GAMUT_HEADROOM = 0.84;

/**
 * Is this colour outside sRGB? `oklabToSrgb` clamps each channel on its own, so
 * an out-of-gamut request comes back *silently distorted* rather than rejected:
 * the channel that saturates first stops growing while the others keep going,
 * which rotates the hue.
 */
function outOfGamut(rgb: RGB): boolean {
  return (
    rgb[0] <= 0.002 || rgb[0] >= 0.998 ||
    rgb[1] <= 0.002 || rgb[1] >= 0.998 ||
    rgb[2] <= 0.002 || rgb[2] >= 0.998
  );
}

/**
 * Largest chroma sRGB can carry at this lightness and hue.
 *
 * The ceiling varies enormously with both: at `L = 0.65` a magenta reaches
 * `C ≈ 0.30` while a deep blue at `L = 0.25` stops around 0.10. A single
 * absolute cap therefore cannot express "how vivid is this colour allowed to
 * be" — it either lets magenta run wild or starves every blue.
 *
 * 14 bisection steps over `0..0.4` resolve to ~2.4e-5, far below the 8-bit
 * quantisation the palette is finally written out with.
 */
function gamutCeiling(lightness: number, hue: number): number {
  let lo = 0;
  let hi = 0.4;
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) * 0.5;
    if (outOfGamut(oklchToRgb([lightness, mid, hue]))) hi = mid;
    else lo = mid;
  }
  return lo;
}

/**
 * Chroma a background colour is actually allowed to use.
 *
 * "Too loud" is not one number — three effects stack, and each of them was being
 * ignored by the previous implementation, which only backed off until the colour
 * merely *fit* in sRGB:
 *
 * 1. **Gamut edge.** A colour sitting exactly on the sRGB boundary is the most
 *    vivid thing the display can physically produce, i.e. by definition the
 *    loudest possible option. That is what the old back-off converged to. Keeping
 *    `GAMUT_HEADROOM` of the ceiling in reserve never quite goes there.
 * 2. **Absolute chroma.** Past roughly `C = 0.15` a full-bleed field stops
 *    reading as colour and starts reading as glare behind white lyrics; the
 *    shoulder tapers everything above the knee toward `VIVID_CAP`.
 * 3. **Lightness coupling.** At equal chroma a lighter colour looks more
 *    saturated (Helmholtz–Kohlrausch), and a bright saturated field also eats the
 *    contrast the lyrics need. The whole budget therefore shrinks with `L`, so a
 *    dark colour keeps more saturation than a bright one at the same refusal
 *    point — which is also the direction the eye expects.
 *
 * The knee is a `tanh` shoulder, not a clamp: a clamp puts a hard corner in the
 * response, which shows up as two neighbouring palette entries landing on the
 * exact same value and then being rejected as duplicates.
 */
function tameChroma(lightness: number, want: number, hue: number): number {
  const budget = gamutCeiling(lightness, hue) * GAMUT_HEADROOM;

  // No penalty at or below QUIET_FROM, the full one at the top of the band.
  const load = clamp((lightness - QUIET_FROM) / Math.max(1e-3, L_MAX - QUIET_FROM), 0, 1);
  const quiet = 1 - VIVID_LUMA_DROP * load;

  // Bounded by the gamut too, so a hue that is already narrow here (a deep blue)
  // is left alone instead of being pushed past its own ceiling.
  const knee = Math.min(VIVID_KNEE * quiet, budget);
  const cap = Math.min(Math.max(VIVID_CAP * quiet, knee), budget);
  const value = Math.min(want, budget);

  if (value <= knee || cap - knee <= 1e-4) return clamp(value, C_MIN, C_MAX);
  return clamp(
    knee + (cap - knee) * Math.tanh((value - knee) / (cap - knee)),
    C_MIN,
    C_MAX,
  );
}

const TAU = Math.PI * 2;

const paletteCache = new Map<string, string[]>();
const CACHE_LIMIT = 32;

function cacheGet(key: string): string[] | null {
  const hit = paletteCache.get(key);
  if (!hit) return null;
  // Refresh LRU position.
  paletteCache.delete(key);
  paletteCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, value: string[]): void {
  if (paletteCache.has(key)) paletteCache.delete(key);
  paletteCache.set(key, value);
  if (paletteCache.size > CACHE_LIMIT) {
    const oldest = paletteCache.keys().next();
    if (!oldest.done) paletteCache.delete(oldest.value);
  }
}

/**
 * Push a colour into the field's usable band: lightness kept inside the range
 * the renderer budgets for, hue preserved.
 *
 * Lightness is retargeted and chroma is bounds-checked — the only quantity that
 * is deliberately *reduced* rather than preserved is saturation, and only where
 * it would glare (see `tameChroma`). The hue jitter stays at ~2°, because moving
 * hue is what previously produced patches of colour that were nowhere on the
 * artwork.
 */
export function adaptForBackground(rgb: RGB, rng: Rng): RGB {
  const lch = rgbToOklch(rgb);

  const lightness = clamp(lch[0], L_MIN, L_MAX);
  const hue = (((lch[2] + jitter(rng, 0.035)) % TAU) + TAU) % TAU;
  // Requested chroma is honoured only where it stays both inside sRGB and inside
  // the loudness budget; past that the honest answer is "less vivid", not a
  // different colour (see `tameChroma`).
  const chroma = tameChroma(lightness, clamp(lch[1], C_MIN, C_MAX), hue);

  return oklchToRgb([lightness, chroma, hue]);
}

/**
 * Total lightness span the chosen colours are spread across.
 *
 * k-means on a real sleeve usually returns colours that are close together — a
 * cover is one artwork with one lighting, so its palette is naturally narrow.
 * With a narrow palette the nine blobs are nearly the same value, and the field
 * reads as "one colour with a gradient" no matter how much the warp moves it.
 * Re-spacing the *chosen* colours over this span restores the separation the eye
 * needs while keeping every hue the artwork actually has.
 *
 * 0.30 across three colours means 0.15 of OKLCH lightness between neighbours,
 * about seven just-noticeable steps: clearly three separate tones, and since
 * there are only three, the gap can afford to be this wide without the field
 * looking striped.
 *
 * It is deliberately *smaller* than the band (0.40), because the window has to
 * keep room to slide: at `span = L_MAX - L_MIN` the `lo` clamp pins the window
 * to the bottom and the palette stops tracking the cover's own brightness.
 */
const PALETTE_SPAN = 0.3;

/**
 * Widen the chosen colours into a palette that is actually legible as a field.
 *
 * Two transformations, both hue-preserving:
 *
 * 1. **Lightness, by rank.** The colours are sorted by lightness and re-spaced
 *    evenly over `PALETTE_SPAN` inside `[L_MIN, L_MAX]`. Rank rather than value
 *    so the cover's ordering survives (its darkest colour stays darkest) and a
 *    tie cannot invert two neighbours. The window is shifted into the band
 *    instead of clamped, because clamping would collapse the extremes onto
 *    `L_MIN`/`L_MAX` and undo the whole point.
 * 2. **Chroma lift.** Colours below a readable chroma are pulled half-way toward
 *    0.18. Hue is never rotated: a desaturated sleeve shows the saturation it
 *    has, it does not acquire a new colour (see the module header).
 *
 * Order is preserved — the caller relies on `chosen[0]` being the dominant
 * colour, which drives `SLOT_SHARES`.
 */
function expandPalette(bases: OKLCH[]): OKLCH[] {
  const n = bases.length;
  if (n === 0) return [];

  const order: number[] = [];
  for (let i = 0; i < n; i++) order.push(i);
  order.sort((a, b) => {
    const la = bases[a]?.[0] ?? 0;
    const lb = bases[b]?.[0] ?? 0;
    return la === lb ? a - b : la - lb;
  });

  let sum = 0;
  for (let i = 0; i < n; i++) sum += bases[i]?.[0] ?? 0;
  const center = sum / n;

  const span = Math.min(PALETTE_SPAN, L_MAX - L_MIN);
  const step = n > 1 ? span / (n - 1) : 0;
  const lo = Math.min(Math.max(center - span / 2, L_MIN), L_MAX - span);

  const out: OKLCH[] = bases.map((base): OKLCH => [base[0], base[1], base[2]]);

  for (let rank = 0; rank < n; rank++) {
    const index = order[rank] ?? rank;
    const base = bases[index];
    if (!base) continue;

    const lightness = n > 1 ? lo + rank * step : clamp(base[0], L_MIN, L_MAX);
    // Scale the lift by how coloured the source already is: the hue of a nearly
    // neutral pixel is noise, so amplifying its chroma would invent a visible
    // tint on a grey sleeve. Colours at or above the "reads as grey" threshold
    // (0.07) get the full lift.
    const liftScale = Math.min(1, base[1] / 0.07);
    const want = clamp(
      base[1] + Math.max(0, CHROMA_TARGET - base[1]) * CHROMA_LIFT * liftScale,
      C_MIN,
      C_MAX,
    );
    // Asking for more chroma than sRGB can carry does not fail — the channels
    // clip independently and the hue slides toward whichever one saturated
    // first. `tameChroma` resolves the request against both the gamut ceiling and
    // the loudness budget, so the colour that comes back is on the artwork and
    // quiet enough to sit behind lyrics.
    out[index] = [lightness, tameChroma(lightness, want, base[2]), base[2]];
  }

  return out;
}

/** Normalise an arbitrary palette (e.g. user supplied hex list) for background use. */
export function adaptPalette(colors: string[], seed: number | string = 0): string[] {
  const rng = mulberry32(normalizeSeed(seed) ^ 0x5bf03635);
  const out: string[] = [];

  for (let i = 0; i < colors.length; i++) {
    const raw = colors[i];
    if (!raw) continue;
    const rgb = parseHex(raw);
    if (!rgb) continue;
    out.push(rgbToHex(adaptForBackground(rgb, rng)));
  }

  if (out.length === 0) return paletteFromSeed(seed);
  // Same rule as extraction: nine slots, nine distinct colours. A theme list
  // that repeats a colour would otherwise paint the same value in two places.
  const filled = out.length < PALETTE_SIZE ? growPalette(out, seed) : out.slice(0, PALETTE_SIZE);
  return distinctSlotColors(filled);
}

/**
 * Deterministic palette from a seed. Used *only* when there is no cover at all
 * (a local file with no artwork), where an arbitrary palette is the honest
 * answer. It must never be used as an extraction fallback — see
 * `paletteNeutral` for why.
 */
export function paletteFromSeed(seed: number | string = 0, count = PALETTE_SIZE): string[] {
  const rng = mulberry32(normalizeSeed(seed));

  const baseHue = rng() * TAU;
  const phaseA = rng() * TAU;
  const phaseB = rng() * TAU;
  const phaseC = rng() * TAU;

  // Coherent, analogous spread rather than a full rainbow: the hue oscillates
  // inside ±1.25 rad around the base hue.
  const hueSpread = randomRange(rng, 0.9, 1.35);

  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const hue = baseHue + hueSpread * Math.sin(i * 1.13 + phaseA);
    const safeHue = ((hue % TAU) + TAU) % TAU;
    const lightness = 0.36 + 0.30 * frac(i * 0.618 + phaseB);
    // Routed through the loudness budget like every other path: a seed palette
    // that is allowed to be brighter than an extracted one would make the
    // no-artwork case the loudest screen in the app.
    const chroma = tameChroma(lightness, 0.07 + 0.12 * frac(i * 0.382 + phaseC), safeHue);
    out.push(rgbToHex(oklchToRgb([lightness, chroma, safeHue])));
  }
  return out;
}

function frac(value: number): number {
  return value - Math.floor(value);
}

/**
 * Extend a short palette to a full one **without inventing hues**.
 *
 * Every added entry is an interpolation between two colours that actually exist
 * on the cover, so the field can only ever display colours the artwork contains.
 *
 * The previous implementation rotated the hue by up to ±1.6 rad (±92°) around
 * the base colour to fill the empty slots. On a cover with three real colours
 * that meant six fabricated ones, each of which the renderer drew as a large,
 * unmistakable patch of colour that was nowhere on the sleeve. That is exactly
 * the bug this replaces.
 */
function growPalette(colors: string[], seed: number | string): string[] {
  const parsed: RGB[] = [];
  for (let i = 0; i < colors.length; i++) {
    const hex = colors[i];
    if (!hex) continue;
    const rgb = parseHex(hex);
    if (rgb) parsed.push(rgb);
  }
  if (parsed.length === 0) return paletteFromSeed(seed);

  const out = parsed.map(rgbToHex);
  if (out.length >= PALETTE_SIZE) return out.slice(0, PALETTE_SIZE);

  const rng = mulberry32(normalizeSeed(seed) ^ 0x27d4eb2f);
  // A monochrome cover has nothing to interpolate with, so it gets a little more
  // lightness variation — otherwise all nine slots are the same value and the
  // field goes completely flat. Count *distinct* colours: `layoutSlots` hands us
  // a slot list where the dominant colour legitimately appears several times.
  const first = out[0];
  const monochrome = out.every((hex) => hex === first);
  const spread = monochrome ? 0.06 : 0.014;

  let step = 0;
  while (out.length < PALETTE_SIZE && step < PALETTE_SIZE * 4) {
    const a = parsed[step % parsed.length];
    const b = parsed[(step + 1) % parsed.length];
    if (!a || !b) break;

    // Golden-ratio walk so successive samples land on different edges of the
    // palette instead of clustering on the first pair.
    const t = (0.18 + step * 0.236) % 1;
    const lch = rgbToOklch(mixOklch(a, b, t));
    const lightness = clamp(lch[0] + jitter(rng, spread), L_MIN, L_MAX);

    out.push(
      rgbToHex(
        oklchToRgb([
          lightness,
          tameChroma(lightness, clamp(lch[1], C_MIN, C_MAX), lch[2]),
          lch[2],
        ]),
      ),
    );
    step++;
  }

  return out;
}

/**
 * Desaturated placeholder shown while a cover palette is being extracted, and
 * kept if extraction fails.
 *
 * It must be colourless: falling back to a *seeded* palette on a CORS failure
 * left the field showing a full set of confident colours that had nothing to do
 * with the current track, with no way for the user to tell that extraction had
 * failed.
 */
export function paletteNeutral(count = PALETTE_SIZE): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const lightness = 0.30 + 0.10 * frac(i * 0.618 + 0.17);
    out.push(rgbToHex(oklchToRgb([lightness, 0.012, 0.62])));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Image sampling                                                      */
/* ------------------------------------------------------------------ */

function createSampleCanvas(size: number): {
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  width: number;
  height: number;
} | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) return { ctx: ctx as OffscreenCanvasRenderingContext2D, width: size, height: size };
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) return { ctx, width: size, height: size };
  }
  return null;
}

const IMAGE_TIMEOUT_MS = 8000;

/**
 * Same-origin image proxy provided by the dev/build host (see `vite.config.ts`).
 * Keep both strings in sync.
 */
const COVER_PROXY_PATH = '/__cover_proxy';

function isSameOriginOrInline(url: string): boolean {
  if (url.startsWith('data:') || url.startsWith('blob:')) return true;
  // `//host/path` is protocol-relative, i.e. still cross-origin.
  if (url.startsWith('//')) return false;
  if (url.startsWith('/')) return true;
  return !/^[a-z][a-z0-9+.-]*:/i.test(url);
}

function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // Required for a cross-origin CDN (NetEase's `p*.music.126.net`), otherwise
    // the sample canvas is tainted and `getImageData` throws. Same-origin and
    // inline sources must *not* set it — a few engines refuse to decode a
    // `data:` URL requested in CORS mode.
    if (!isSameOriginOrInline(url)) img.crossOrigin = 'anonymous';
    img.decoding = 'async';

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('cover image timed out'));
    }, IMAGE_TIMEOUT_MS);

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(img);
    };

    img.onload = finish;
    img.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('cover image failed to load'));
    };
    img.src = url;

    // Cached images may already be complete before handlers attach.
    if (img.complete && img.naturalWidth > 0) finish();
  });
}

async function resolveDrawable(
  source: FluidImageSource,
): Promise<{ drawable: CanvasImageSource; width: number; height: number; release: () => void }> {
  if (typeof source === 'string') {
    const img = await loadImageElement(source);
    return { drawable: img, width: img.naturalWidth, height: img.naturalHeight, release: () => {} };
  }

  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(source);
      return {
        drawable: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    }
    throw new Error('createImageBitmap unavailable');
  }

  if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
    if (!source.complete || source.naturalWidth === 0) {
      await source.decode();
    }
    return {
      drawable: source,
      width: source.naturalWidth,
      height: source.naturalHeight,
      release: () => {},
    };
  }

  if (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) {
    return { drawable: source, width: source.width, height: source.height, release: () => {} };
  }

  if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
    return { drawable: source, width: source.width, height: source.height, release: () => {} };
  }

  if (typeof OffscreenCanvas !== 'undefined' && source instanceof OffscreenCanvas) {
    return { drawable: source, width: source.width, height: source.height, release: () => {} };
  }

  throw new Error('unsupported image source');
}

/** A colour group produced by the clustering pass. */
interface Cluster {
  lab: OKLab;
  /** Share of the sampled pixels, `0..1`. */
  weight: number;
}

/**
 * Read the sample bitmap into OKLab pixels.
 *
 * The previous implementation bucketed these into a 5-bit RGB histogram and took
 * the biggest buckets. On a sleeve that is mostly one gradient that fails badly:
 * the dominant colour is smeared across dozens of adjacent buckets, each of them
 * small, so the "biggest" entries end up being the flat accents and the true
 * dominant never wins. Clustering does not care how a colour is distributed
 * across the quantisation grid.
 */
function collectPixels(data: Uint8ClampedArray): OKLab[] {
  const pixels: OKLab[] = [];
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] ?? 0;
    if (alpha < 125) continue;
    pixels.push(
      srgbToOklab([(data[i] ?? 0) / 255, (data[i + 1] ?? 0) / 255, (data[i + 2] ?? 0) / 255]),
    );
  }
  return pixels;
}

function meanOf(pixels: OKLab[]): OKLab {
  let l = 0;
  let a = 0;
  let b = 0;
  for (let i = 0; i < pixels.length; i++) {
    const p = pixels[i];
    if (!p) continue;
    l += p[0];
    a += p[1];
    b += p[2];
  }
  const n = Math.max(1, pixels.length);
  return [l / n, a / n, b / n];
}

/**
 * Deterministic k-means in OKLab.
 *
 * Seeding is farthest-point rather than random on purpose: a random seed would
 * make the same cover produce a different background on every load, which is
 * exactly the kind of instability that is impossible to debug from a screenshot.
 */
function clusterPixels(pixels: OKLab[], k: number): Cluster[] {
  if (pixels.length === 0) return [];

  const centers: OKLab[] = [meanOf(pixels)];

  while (centers.length < k) {
    let far: OKLab | null = null;
    let farDist = -1;

    for (let i = 0; i < pixels.length; i++) {
      const p = pixels[i];
      if (!p) continue;
      let nearest = Infinity;
      for (let c = 0; c < centers.length; c++) {
        const center = centers[c];
        if (!center) continue;
        const d = deltaOklab(p, center);
        if (d < nearest) nearest = d;
      }
      if (nearest > farDist) {
        farDist = nearest;
        far = p;
      }
    }

    if (!far || farDist <= 1e-4) break;
    // Copy, never alias: centres are mutated in place below, and `far` points
    // into `pixels`, so pushing it directly would corrupt the sample.
    centers.push([far[0], far[1], far[2]]);
  }

  const count = centers.length;
  const assignment = new Int32Array(pixels.length);

  for (let iter = 0; iter < KMEANS_ITERATIONS; iter++) {
    for (let i = 0; i < pixels.length; i++) {
      const p = pixels[i];
      if (!p) continue;
      let best = 0;
      let bestDist = Infinity;
      for (let c = 0; c < count; c++) {
        const center = centers[c];
        if (!center) continue;
        const d = deltaOklab(p, center);
        if (d < bestDist) {
          bestDist = d;
          best = c;
        }
      }
      assignment[i] = best;
    }

    const sums: OKLab[] = [];
    const sizes: number[] = [];
    for (let c = 0; c < count; c++) {
      sums.push([0, 0, 0]);
      sizes.push(0);
    }

    for (let i = 0; i < pixels.length; i++) {
      const p = pixels[i];
      const index = assignment[i] ?? 0;
      const sum = sums[index];
      if (!p || !sum) continue;
      sum[0] += p[0];
      sum[1] += p[1];
      sum[2] += p[2];
      sizes[index] = (sizes[index] ?? 0) + 1;
    }

    for (let c = 0; c < count; c++) {
      const size = sizes[c] ?? 0;
      const sum = sums[c];
      const center = centers[c];
      if (size === 0 || !sum || !center) continue;
      center[0] = sum[0] / size;
      center[1] = sum[1] / size;
      center[2] = sum[2] / size;
    }
  }

  const sizes = new Array<number>(count).fill(0);
  for (let i = 0; i < pixels.length; i++) {
    const index = assignment[i] ?? 0;
    sizes[index] = (sizes[index] ?? 0) + 1;
  }

  const total = pixels.length;
  const clusters: Cluster[] = [];
  for (let c = 0; c < count; c++) {
    const size = sizes[c] ?? 0;
    const center = centers[c];
    if (size === 0 || !center) continue;
    clusters.push({ lab: center, weight: size / total });
  }

  // Area, not luma: the cover's main colour is whichever one covers the most
  // ground, regardless of how bright it is.
  clusters.sort((x, y) => y.weight - x.weight);
  return clusters;
}

/**
 * Merge clusters that belong to the same colour family.
 *
 * k-means is forced to place *k* centres, so a sleeve that is 80% one gradient
 * still gets its dominant hue split across three or four nearby clusters. Left
 * alone, the "dominant" entry is then only a slice of the real dominant colour
 * (usually its darkest part), and the field reads one shade off.
 *
 * Two clusters join the same family when either:
 *  - they are close in OKLab (`MERGE_DISTANCE`), i.e. literally the same colour;
 *  - they share a hue to within `HUE_MERGE` and are not absurdly far apart in
 *    lightness.
 *
 * The second rule is the important one and it used to be missing. A gradient
 * spans lightness, so its slices sit ~0.1 apart in OKLab — double
 * `MERGE_DISTANCE` — and they were never merged. The palette then reported the
 * *darkest slice* of the gradient as the dominant colour (holding maybe 20% of
 * the pixels instead of 80%), and the three slots that `MAX_COLORS` allows went
 * to three shades of one hue while the real second colour was crowded out. That
 * is what "the main colour is wrong" looks like.
 *
 * Hue is compared as an angle, so 359° and 1° are neighbours. Neutrals are
 * excluded from the hue rule: their hue is noise, so only distance can judge
 * them.
 */
const MERGE_DISTANCE = 0.05;

/** Max hue difference (radians) within one family; ≈ 20°. */
const HUE_MERGE = 0.35;

/**
 * Lightness separation at which two same-hue clusters stop being one family.
 * A deep shadow and a highlight of the same hue are still one colour, but past
 * this the pair is really two different materials on the sleeve.
 */
const LUMA_MERGE_LIMIT = 0.42;

function sameFamily(a: OKLab, b: OKLab): boolean {
  if (deltaOklab(a, b) < MERGE_DISTANCE) return true;

  const ca = Math.hypot(a[1], a[2]);
  const cb = Math.hypot(b[1], b[2]);
  if (ca < MIN_SLOT_CHROMA || cb < MIN_SLOT_CHROMA) return false;
  if (Math.abs(a[0] - b[0]) > LUMA_MERGE_LIMIT) return false;

  let dh = Math.abs(Math.atan2(a[2], a[1]) - Math.atan2(b[2], b[1]));
  if (dh > Math.PI) dh = TAU - dh;
  return dh < HUE_MERGE;
}

function mergeCloseClusters(clusters: Cluster[]): Cluster[] {
  const merged: Cluster[] = [];

  for (let i = 0; i < clusters.length; i++) {
    const cluster = clusters[i];
    if (!cluster) continue;

    let target: Cluster | null = null;
    for (let j = 0; j < merged.length; j++) {
      const candidate = merged[j];
      if (candidate && sameFamily(cluster.lab, candidate.lab)) {
        target = candidate;
        break;
      }
    }

    if (!target) {
      merged.push({ lab: [cluster.lab[0], cluster.lab[1], cluster.lab[2]], weight: cluster.weight });
      continue;
    }

    // Area-weighted mean, so a family's representative colour is where its
    // pixels actually are — not the average of its cluster centres, which would
    // over-weight the thin slices k-means put on the gradient's ends.
    const weight = target.weight + cluster.weight;
    if (weight <= 0) continue;
    const keep = target.weight / weight;
    const add = cluster.weight / weight;
    target.lab = [
      target.lab[0] * keep + cluster.lab[0] * add,
      target.lab[1] * keep + cluster.lab[1] * add,
      target.lab[2] * keep + cluster.lab[2] * add,
    ];
    target.weight = weight;
  }

  merged.sort((x, y) => y.weight - x.weight);
  return merged;
}

/**
 * Rank the colour families by area, optionally skipping near-black/near-white
 * and near-neutral ones.
 */
function pickWithFilter(clusters: Cluster[], wanted: number, strict: boolean): Cluster[] {
  let threshold = MIN_SEPARATION;
  const chosen: Cluster[] = [];

  for (let attempt = 0; attempt < 3 && chosen.length < wanted; attempt++) {
    for (let i = 0; i < clusters.length && chosen.length < wanted; i++) {
      const cluster = clusters[i];
      if (!cluster) continue;
      if (cluster.weight < MIN_WEIGHT) continue;
      if (strict && (cluster.lab[0] < LIGHT_FLOOR || cluster.lab[0] > LIGHT_CEIL)) continue;
      // Neutral clusters would be drawn as a grey blob (see MIN_SLOT_CHROMA).
      if (strict && Math.hypot(cluster.lab[1], cluster.lab[2]) < MIN_SLOT_CHROMA) continue;
      if (chosen.some((other) => deltaOklab(cluster.lab, other.lab) < threshold)) continue;
      chosen.push(cluster);
    }
    threshold *= 0.55;
  }

  return chosen;
}

/**
 * Pick the dominant colour plus the most important secondaries.
 *
 * Returns clusters in descending area order, so `chosen[0]` is the dominant
 * colour. Near-black / near-white / near-neutral families are dropped first
 * (they are usually borders and lettering) — but only if that leaves the top
 * family intact.
 *
 * That caveat matters. A large share of real sleeves *are* predominantly black
 * or white, and on those the strict filter removes the actual dominant colour
 * and promotes a small logo to first place: the field then gets painted in the
 * logo's colour, which reads as "the main colour is wrong". So the filtered and
 * unfiltered rankings are compared, and the filter is overruled whenever it has
 * discarded a family that is materially larger than whatever survived.
 */
function pickByArea(clusters: Cluster[], wanted: number): Cluster[] {
  const strict = pickWithFilter(clusters, wanted, true);
  const loose = pickWithFilter(clusters, wanted, false);

  if (strict.length === 0) return loose;
  if (loose.length === 0) return strict;

  const strictTop = strict[0]?.weight ?? 0;
  const looseTop = loose[0]?.weight ?? 0;
  // 1.35 = the filtered winner has to be at least ~3/4 of the unfiltered winner
  // to be believable as "the dominant colour"; anything less means the real
  // dominant family was filtered out on a technicality.
  if (looseTop > strictTop * 1.35) return loose;

  return strict;
}

/**
 * Lay the chosen colours out across the nine slots according to their area share.
 *
 * The dominant colour *must* occupy several slots — that is how the renderer is
 * told "this is the main colour"; every blob takes `colors[slot]`, so a colour
 * occupying 4 of 9 slots also occupies 4 of the 9 glows. But an **identical hex
 * in four slots** is wrong: the four blobs drift to unrelated places on screen,
 * so the field shows the exact same flat colour in several corners at once, which
 * reads as a tiling artefact rather than as one large mass of colour.
 *
 * `distinctSlotColors` therefore turns every repeat into a *shade* of the same
 * colour: identical hue, one small OKLCH lightness step (see `SHADE_OFFSETS`).
 * The area weighting survives (three neighbouring shades of one hue still merge
 * into one dominant region) but no two blobs are painted the same value.
 */
function layoutSlots(colors: string[], seed: number | string, target = PALETTE_SIZE): string[] {
  const size = Math.max(1, Math.round(target));
  const slots: string[] = [];

  for (let i = 0; i < colors.length && slots.length < size; i++) {
    const hex = colors[i];
    if (!hex) continue;
    const share = SLOT_SHARES[i] ?? 0.08;
    const times = Math.max(1, Math.round(share * size));
    for (let j = 0; j < times && slots.length < size; j++) slots.push(hex);
  }

  if (slots.length >= size) return distinctSlotColors(slots.slice(0, size));
  return distinctSlotColors(growPalette(slots, seed).slice(0, size));
}

/**
 * Minimum perceptual gap between two slots. `deltaOklab` is Euclidean in OKLab
 * and ~0.02 is a just-noticeable difference, so this is one JND plus a margin:
 * small enough that variants still merge into one colour region, large enough
 * that 8-bit quantisation cannot round two slots onto the same hex.
 */
const MIN_SLOT_DELTA = 0.022;

/**
 * Shade offsets tried in order, as `[ΔL, ΔC]` in OKLCH. Hue is *never* touched:
 * rotating hue is what previously produced large patches of colour that were
 * nowhere on the artwork.
 *
 * The first rung is 0.035. Now that `expandPalette` spaces only three base
 * colours 0.15 apart (`PALETTE_SPAN` 0.30), there is plenty of room: a shade
 * cannot reach its neighbouring family even at the deep end of this ladder.
 * 0.035 clears `MIN_SLOT_DELTA` (0.022) with margin while staying small enough
 * that the 4-slot dominant family still reads as one mass rather than as four
 * visible bands. The large magnitudes at the end are the last resort for a
 * monochrome cover, which only has one family to work with.
 */
const SHADE_OFFSETS: Array<[number, number]> = [
  [0.035, 0],
  [-0.035, 0],
  [0.07, 0],
  [-0.07, 0],
  [0.105, 0],
  [-0.105, 0],
  [0.035, 0.03],
  [-0.035, -0.03],
  [0.15, 0],
  [-0.15, 0],
  [0.22, 0],
  [-0.22, 0],
  [0.3, 0],
  [-0.3, 0],
];

/** Closest allowed shade of `base` that is still clear of every colour in `used`. */
function shadeOf(base: RGB, used: OKLab[]): RGB {
  const lch = rgbToOklch(base);

  for (let i = 0; i < SHADE_OFFSETS.length; i++) {
    const offset = SHADE_OFFSETS[i];
    if (!offset) continue;

    const lightness = clamp(lch[0] + offset[0], L_MIN, L_MAX);
    const chroma = tameChroma(lightness, clamp(lch[1] + offset[1], C_MIN, C_MAX), lch[2]);
    // Clamping near the ends of the band can collapse the offset back onto the
    // base colour; that candidate would be a duplicate by definition.
    if (Math.abs(lightness - lch[0]) < 0.015 && Math.abs(chroma - lch[1]) < 0.008) continue;

    const rgb = oklchToRgb([lightness, chroma, lch[2]]);
    const lab = srgbToOklab(rgb);
    if (used.some((other) => deltaOklab(other, lab) < MIN_SLOT_DELTA)) continue;
    return rgb;
  }

  // Band exhausted (a cover whose every colour sits on L_MIN or L_MAX). Widen
  // chroma instead of lightening, which keeps the hue recognisable.
  const fallbackL = clamp(lch[0] + 0.02, L_MIN, L_MAX);
  const fallback = oklchToRgb([
    fallbackL,
    tameChroma(fallbackL, clamp(lch[1] + 0.06, C_MIN, C_MAX), lch[2]),
    lch[2],
  ]);
  return fallback;
}

/**
 * Guarantee that no two of the nine slots are the same colour.
 *
 * The first occurrence of a colour is kept exactly as extracted. Every repeat
 * becomes a shade, and a colour that merely *collides* with one already used
 * (possible after `growPalette`'s interpolation, or when two clusters survive
 * extraction a hair apart) is nudged the same way.
 */
function distinctSlotColors(plan: string[]): string[] {
  const used: OKLab[] = [];
  const occurrences = new Map<string, number>();
  const out: string[] = [];

  for (let i = 0; i < plan.length; i++) {
    const hex = plan[i];
    if (!hex) continue;
    const base = parseHex(hex);
    if (!base) continue;

    const seen = occurrences.get(hex) ?? 0;
    occurrences.set(hex, seen + 1);

    const baseLab = srgbToOklab(base);
    const collides = used.some((other) => deltaOklab(other, baseLab) < MIN_SLOT_DELTA);

    let rgb = base;
    if (seen > 0 || collides) rgb = shadeOf(base, used);

    used.push(srgbToOklab(rgb));
    out.push(rgbToHex(rgb));
  }

  return out;
}

/** Draw the source into the tiny sample canvas and read its pixels back. */
async function samplePixels(source: FluidImageSource): Promise<OKLab[]> {
  const resolved = await resolveDrawable(source);

  try {
    if (resolved.width === 0 || resolved.height === 0) throw new Error('empty image');

    const surface = createSampleCanvas(SAMPLE_SIZE);
    if (!surface) throw new Error('no 2d context');

    // Cover-fit the image so a 1:1 sleeve is not distorted into the sample.
    const scale = Math.max(SAMPLE_SIZE / resolved.width, SAMPLE_SIZE / resolved.height);
    const drawW = resolved.width * scale;
    const drawH = resolved.height * scale;
    surface.ctx.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    surface.ctx.imageSmoothingEnabled = true;
    surface.ctx.drawImage(
      resolved.drawable,
      (SAMPLE_SIZE - drawW) / 2,
      (SAMPLE_SIZE - drawH) / 2,
      drawW,
      drawH,
    );

    const imageData = surface.ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const pixels = collectPixels(imageData.data);
    if (pixels.length === 0) throw new Error('no opaque pixels');
    return pixels;
  } finally {
    resolved.release();
  }
}

function proxySourceFor(source: FluidImageSource): string | null {
  if (typeof source !== 'string' || isSameOriginOrInline(source)) return null;
  return `${COVER_PROXY_PATH}?url=${encodeURIComponent(source)}`;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Sample the cover, retrying through the same-origin proxy.
 *
 * Album art on `p*.music.126.net` has no `Access-Control-Allow-Origin`, so the
 * direct attempt fails twice over: in CORS mode the `<img>` never fires `load`,
 * and even an uncorsed load would taint the canvas. The proxy re-serves the same
 * bytes from our own origin, which makes `getImageData` legal — without it, a
 * NetEase track can only ever produce the neutral (grey) palette.
 */
async function samplePixelsWithFallback(source: FluidImageSource): Promise<OKLab[]> {
  const proxy = proxySourceFor(source);
  let directError: unknown = null;

  try {
    return await samplePixels(source);
  } catch (error) {
    directError = error;
    if (!proxy) throw error;
  }

  try {
    return await samplePixels(proxy);
  } catch (proxyError) {
    throw new Error(
      `cover unreadable (direct: ${reasonOf(directError)}; proxy: ${reasonOf(proxyError)})`,
    );
  }
}

/**
 * Extract a background-ready palette from any image source.
 *
 * Never rejects: on any failure (bad URL, CORS, decode error, no 2D context) it
 * resolves with the *neutral* placeholder and reports the reason through
 * `onFallback`. Callers that would rather keep showing the previous colours can
 * watch that flag; the important part is that a failure can no longer masquerade
 * as a successful extraction of invented colours.
 */
export async function extractPalette(
  source: FluidImageSource,
  options: { count?: number; seed?: number | string; onFallback?: (reason: string) => void } = {},
): Promise<string[]> {
  const count = options.count ?? PALETTE_SIZE;
  const seed = options.seed ?? 0;

  // Data URLs are huge and unique per image; caching them would retain
  // megabytes for no reuse benefit.
  const cacheKey =
    typeof source === 'string' && !source.startsWith('data:') ? `url:${source}` : null;
  if (cacheKey) {
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
  }

  try {
    const pixels = await samplePixelsWithFallback(source);

    // Group the pixels first, then rank the groups by area. This is the step that
    // actually answers "what is the cover's main colour" — a histogram cannot,
    // because a dominant gradient is smeared across dozens of tiny buckets.
    const clusters = mergeCloseClusters(clusterPixels(pixels, CLUSTER_COUNT));
    const chosen = pickByArea(clusters, MAX_COLORS);
    if (chosen.length === 0) throw new Error('no distinct colours');

    // Stable jitter seed per cover, so a cover's palette never wobbles between
    // reloads while still differing from other covers with identical art.
    const jitterSeed = normalizeSeed(seed) ^ (cacheKey ? hashString(cacheKey) : 0x2545f491);
    const rng = mulberry32(jitterSeed);

    // Expand *before* the hue jitter, so the ±2° that keeps two neighbouring
    // colours from banding is applied to the final lightness.
    const colors = expandPalette(chosen.map((cluster) => oklabToOklch(cluster.lab))).map((lch) =>
      rgbToHex(oklchToRgb([lch[0], lch[1], lch[2] + jitter(rng, 0.035)])),
    );
    const result = layoutSlots(colors, jitterSeed, count);

    if (cacheKey) cacheSet(cacheKey, result);
    return result;
  } catch (error) {
    // Deliberately *not* a seeded palette: it would be plausible-looking but
    // wrong, so the failure would be invisible. A neutral field plus a reported
    // reason is strictly more honest.
    options.onFallback?.(reasonOf(error));
    return paletteNeutral(count);
  }
}
