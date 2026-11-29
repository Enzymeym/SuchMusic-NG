/**
 * Long-note emphasis (长音字词放大高亮).
 *
 * Ported from amll's `packages/core/src/lyric-player/dom/animation/emphasize`,
 * with the same shape and the same amplitude maths, but built for far fewer
 * objects:
 *
 * - amll generates **32 keyframes** per character for the glow swell (and 32
 *   more for the float). Its curve is a pair of beziers that meet at 50%
 *   (`empEasing`), which CSS expresses exactly with **three** keyframes and
 *   per-segment easing — identical shape, 10× fewer objects to allocate.
 * - amll emits two Animations per character (glow `composite: replace`, float
 *   `composite: add`) because both touch `transform`. Their peaks coincide at
 *   50%, so both are folded into one transform list here → one Animation per
 *   character.
 *
 * The result is still driven by the Web Animations API, so once a long note
 * starts the browser composites it without any per-frame JavaScript — the
 * component's rAF loop never touches these characters.
 */

/** amll: a syllable is "long" enough to emphasise from 1s onwards. */
export const EMPHASIS_MIN_MS = 1000;
/**
 * amll lets a CJK chunk of any length through. A span per character costs a
 * node plus an Animation, so this cap keeps a pathological "word" (a whole
 * phrase tagged as one timestamp) from exploding into 30+ animations.
 */
export const EMPHASIS_MAX_CHARS = 12;

/**
 * amll's curve is cubic below 2s, which makes a 1–1.5s note effectively
 * invisible (scale 1.007, no perceptible glow). These floors keep the effect
 * legible at the 1s threshold; the raw curve takes over again above ~1.9s
 * (amount) and ~2.5s (blur), so the top end is untouched.
 */
const AMOUNT_FLOOR = 0.5;
const BLUR_FLOOR = 0.3;

/** Peak upward drift shared by the float and the glow lift, in `em`. */
const FLOAT_EM = 0.05;

/**
 * The focused line carries no static `text-shadow` (see LyricsView.vue — any
 * glyph-shaped halo reads as a blurry second copy of the word). The swell is
 * therefore the *only* glow a glyph ever gets, and its resting keyframe has to
 * hand the character back a completely clean shadow so the swell starts from
 * nothing instead of cross-fading out of a permanent halo.
 */
const REST_SHADOW = '0 0 0 rgba(255, 255, 255, 0)';

/** CJK (incl. kana/hangul) — amll drops the length check for these. */
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

/**
 * `Intl.Segmenter` is not in this project's lib set, and it is only a nicety:
 * splitting by code point is fine for the CJK/Latin text these lyrics are made
 * of, and grapheme awareness only matters for emoji and combining marks.
 */
interface GraphemeSegmenter {
  segment(input: string): Iterable<{ segment: string }>;
}

const graphemeSegmenter: GraphemeSegmenter | null = (() => {
  const Segmenter = (
    Intl as unknown as {
      Segmenter?: new (locale?: string, options?: { granularity: string }) => GraphemeSegmenter;
    }
  ).Segmenter;
  return Segmenter ? new Segmenter(undefined, { granularity: 'grapheme' }) : null;
})();

/** Split into user-perceived characters, so emoji / combining marks stay whole. */
export function splitGraphemes(text: string): string[] {
  if (!graphemeSegmenter) return Array.from(text);
  const out: string[] = [];
  for (const { segment } of graphemeSegmenter.segment(text)) out.push(segment);
  return out;
}

/**
 * amll's `LyricLineBase.shouldEmphasize`: ≥1s, and for non-CJK also 2–7
 * characters (a long Latin word is emphasised, a long Latin *sentence* is not).
 */
export function shouldEmphasize(text: string, durationMs: number): boolean {
  if (durationMs < EMPHASIS_MIN_MS) return false;
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  if (CJK_RE.test(trimmed)) return trimmed.length <= EMPHASIS_MAX_CHARS;
  return trimmed.length > 1 && trimmed.length <= 7;
}

export interface EmphasisSpec {
  /** Animation duration (ms) — the note's own length, floored at 1s. */
  du: number;
  /** Swell amplitude: drives scale, the outward push and the lift (0..1.2). */
  amount: number;
  /** Glow strength: drives blur radius and alpha (0..0.8). */
  blur: number;
  /** Extra start delay per character (ms) — the ripple across the word. */
  step: number;
}

/**
 * amll `calculateEmphasizeParams`. `durationMs` is the syllable length,
 * `charCount` the number of character elements it is split into, and
 * `isLastWord` gets amll's "stronger ending" boost.
 */
export function emphasisSpec(durationMs: number, charCount: number, isLastWord: boolean): EmphasisSpec {
  let du = Math.max(EMPHASIS_MIN_MS, durationMs);

  let amount = du / 2000;
  amount = amount > 1 ? Math.sqrt(amount) : amount ** 3;

  let blur = du / 3000;
  blur = blur > 1 ? Math.sqrt(blur) : blur ** 3;

  amount *= 0.6;
  blur *= 0.5;

  // amll: a line's final syllable gets a bigger, longer swell.
  if (isLastWord) {
    amount *= 1.6;
    blur *= 1.5;
    du *= 1.2;
  }

  return {
    du,
    amount: Math.min(1.2, Math.max(AMOUNT_FLOOR, amount)),
    blur: Math.min(0.8, Math.max(BLUR_FLOOR, blur)),
    step: du / 2.5 / Math.max(1, charCount),
  };
}

/**
 * 0% → rest, 50% → peak, 100% → rest.
 *
 * The two easings are amll's `bezIn` / `bezOut` (per-segment easing replaces
 * their per-frame sampling of `empEasing`), so the swell rises fast, hangs at
 * the top of the note and releases back to rest.
 */
export function emphasisKeyframes(spec: EmphasisSpec, index: number, count: number): Keyframe[] {
  // Characters lean away from the centre so the word opens up as it swells.
  // amll uses `totalChars / 2 - charIndex`, which biases the whole word half a
  // character to the left; centring on `(count - 1) / 2` keeps it in place and
  // gives a single-character note (the common CJK case) no drift at all.
  const push = -0.03 * spec.amount * ((count - 1) / 2 - index);
  // Pull + the float's own arc, both peaking at 50%.
  const lift = -(0.025 * spec.amount + FLOAT_EM);

  const rest: Keyframe = {
    transform: 'scale(1) translate(0em, 0em)',
    textShadow: REST_SHADOW,
  };

  return [
    { offset: 0, ...rest, easing: 'cubic-bezier(0.2, 0.4, 0.58, 1)' },
    {
      offset: 0.5,
      transform: `scale(${(1 + 0.1 * spec.amount).toFixed(4)}) translate(${push.toFixed(4)}em, ${lift.toFixed(4)}em)`,
      // Same clamp amll applies to the glow radius.
      textShadow: `0 0 ${Math.min(0.3, spec.blur * 0.3).toFixed(4)}em rgba(255, 255, 255, ${spec.blur.toFixed(3)})`,
      easing: 'cubic-bezier(0.3, 0, 0.58, 1)',
    },
    { offset: 1, ...rest },
  ];
}
