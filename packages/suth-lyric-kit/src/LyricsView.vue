<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import type { LyricLine, ParsedLyrics } from './parser';
import {
  SPRING_MASS,
  playbackSpringParams,
  seekSpringParams,
  springAt,
} from './spring';
import {
  EMPTY_LAYOUT,
  measureLines,
  offsetBounds,
  offsetForIndex,
  type LineLayout,
  type OffsetBounds,
} from './layout';
import {
  emphasisKeyframes,
  emphasisSpec,
  shouldEmphasize,
  splitGraphemes,
} from './emphasis';

const props = withDefaults(
  defineProps<{
    lyrics: ParsedLyrics | null;
    currentTime: number;
    isPlaying?: boolean;
    fontSize?: number;
    lineGap?: number;
    letterSpacing?: number;
    /** 100–900. The active line does not get its own weight — the karaoke fill
        alone carries emphasis, so the whole line stays on a single rhythm. */
    fontWeight?: number;
    enableBlur?: boolean;
    enableSpring?: boolean;
    activeColor?: string;
  }>(),
  {
    isPlaying: false,
    fontSize: 26,
    lineGap: 24,
    letterSpacing: 0,
    fontWeight: 700,
    enableBlur: true,
    enableSpring: true,
    activeColor: '#ffffff',
  },
);

const emit = defineEmits<{
  (e: 'seek', time: number): void;
}>();

/* ---------------------------------------------------------------- constants */

/** Where the focused line's centre sits inside the container. */
const ANCHOR_RATIO = 0.35;
/** Blur saturates at this level; anything further away is uniformly soft. */
const BLUR_MAX = 4;
/** Lines painted (not `display:none`) beyond the viewport, in px + container fraction. */
const OVERSCAN_BASE = 300;
const OVERSCAN_RATIO = 0.4;
/** Cascade stagger between neighbouring lines. */
const CASCADE_BASE_MS = 50;
const CASCADE_DECAY = 1 / 1.05;
/**
 * Upper bound on the per-line stagger. amll leaves this uncapped, which is safe
 * for one line size but not here: the configured font can shrink to 12px, put
 * ~15 rows on screen, and the geometric decay would then delay the bottom of
 * the block by nearly a second. Only the far rows are affected — they simply
 * start together.
 */
const CASCADE_MAX_MS = 300;
/**
 * Ease-out tween used whenever the analytic spring is not in charge: the user
 * turned the spring off, or the view is catching up after a manual scroll.
 * Springs must not be the only way this component can move smoothly — a hard
 * snap with the toggle off looks broken, and a springy bounce back from a
 * browsed position fights the user.
 */
const TWEEN_MIN_MS = 200;
const TWEEN_MAX_MS = 520;
const TWEEN_MS_PER_PX = 0.55;
/** Blur / class updates are only applied this far from the focused line. */
const FOCUS_WINDOW = 6;
const SETTLE_POS = 0.1;
const SETTLE_VEL = 0.5;
/** Media-time jump larger than this is treated as a seek. */
const SEEK_THRESHOLD = 0.15;
/** Don't extrapolate the media clock further than this (s) — `timeupdate` is only ~4Hz. */
const CLOCK_MAX_EXTRAPOLATION = 0.5;
const INTERACT_RESUME_MS = 500;
/** Minimum word duration so a zero-length word can still resolve to "sung". */
const MIN_WORD_DUR = 0.001;

/* ------------------------------------------------------------ render models */

interface RenderWord {
  /** Index in the line's flat word list — the karaoke timeline keys off it. */
  i: number;
  text: string;
  start: number;
  end: number;
  /**
   * Grapheme split, present only for words long enough to get the emphasis
   * swell. Pre-split at build time so the karaoke path never segments text.
   */
  chars: string[] | null;
  /** Background vocal — laid out on its own row below the lead. */
  bg: boolean;
}

interface RenderLine {
  start: number;
  text: string;
  translation?: string;
  /** The line's words in timeline order; the renderer splits them by `bg`. */
  words: RenderWord[] | null;
  /** Everything sung by the lead voice. Empty for a plain-text line. */
  leadWords: RenderWord[];
  /** The `x-bg` passage, on its own row. Empty when the line has none. */
  bgWords: RenderWord[];
  /** First and last timestamp of the harmony, or null when there is none. */
  bgStart: number | null;
  bgEnd: number | null;
  /** Sung by the duet partner: aligned to the opposite edge. */
  duet: boolean;
}

const renderLines = shallowRef<RenderLine[]>([]);

const stageRef = ref<HTMLElement | null>(null);

/* ------------------------------------------------------- non-reactive state */
/*
 * Everything below deliberately lives outside Vue's reactivity. The whole point
 * of this component is that a 60Hz/120Hz animation must never touch a reactive
 * object — otherwise the template re-renders on every frame, which is exactly
 * the bottleneck this rewrite removes.
 *
 * Vue only ever re-renders when `renderLines` changes (a new song) or when a
 * style prop changes (settings dialog). Everything else is `el.style.*`.
 */

let lineEls: (HTMLElement | null)[] = [];
let layout: LineLayout = EMPTY_LAYOUT;
let bounds: OffsetBounds = { min: 0, max: 0 };
let containerH = 0;

/** Per-line spring origin / target / cached state. Parallel to `lineEls`. */
let curY = new Float64Array(0);
let curV = new Float64Array(0);
let fromY = new Float64Array(0);
let v0 = new Float64Array(0);
let targetY = new Float64Array(0);
/** Absolute timestamp (ms) at which each line's spring starts (cascade delay). */
let t0 = new Float64Array(0);
/**
 * Pending retarget, mirroring amll's `Spring.queuePosition`: when a stagger
 * delay is in effect the line keeps riding its *existing* trajectory and only
 * adopts the new target once `pendT0` is reached (-1 = nothing queued).
 * Freezing in place during the delay instead would visibly stutter, because a
 * line that is still in flight when the next line starts would stop dead.
 */
let pendTarget = new Float64Array(0);
let pendT0 = new Float64Array(0);
/** Last Y actually written to the DOM, so identical writes can be skipped. */
let writtenY = new Float64Array(0);

let springK = 195;
let springC = 30.7;

/**
 * How the lines travel to their targets.
 *
 * - `spring`  analytic spring + cascade stagger — normal playback.
 * - `tween`   plain cubic ease-out, no stagger — spring disabled, or the
 *             catch-up after the user stops scrolling.
 * - `instant` the target *is* the position — wheel/drag input, seeks, reduced
 *             motion. The wheel must feel like direct manipulation: running it
 *             through the spring made every notch glide for ~300ms and overlap
 *             the next notch, so the content lagged behind the input.
 */
type ScrollMotion = 'spring' | 'tween' | 'instant';
let motion: ScrollMotion = 'spring';
/** Duration (ms) of the `tween` motion, scaled by the distance travelled. */
let tweenDur = TWEEN_MIN_MS;

/** Scroll offset currently desired (`offset` pushes content up). */
let offsetTarget = 0;
/** Scroll offset currently on screen. */
let offsetCurrent = 0;

let activeIndex = -1;
let prevActive = -1;
/** User is driving the scroll: wheel input, or the resumed grace period. */
let interacting = false;

let winLo = 0;
let winHi = -1;

/** Consecutive relayout attempts that had to wait for the DOM to catch up. */
let layoutRetries = 0;

let rafId = 0;
let reducedMotion = false;

/** Media clock: `clockBase` at wall-time `clockWall`, extrapolated while playing. */
let clockBase = 0;
let clockWall = 0;

let idleTimer: ReturnType<typeof setTimeout> | null = null;
let resizeRaf = 0;
let resizeObserver: ResizeObserver | null = null;

/** Karaoke bookkeeping. */
let karaokeLine = -1;
/**
 * Word spans of the focused line, indexed by `data-wi` instead of document
 * order: the line renders as two rows (lead above, harmony below), so the DOM
 * order no longer matches the timeline.
 */
let karaokeWords: (HTMLElement | undefined)[] = [];
/**
 * Per-word "already sung" marks. A frontier index is not enough once background
 * vocals interleave: the harmony owns a separate timeline, so the word list of
 * a line is not guaranteed to be time-sorted.
 */
let sungFlags = new Uint8Array(0);
let sungCount = 0;
/** Last `--pw` written per word, so a frame that does not move the fill is free. */
let wordPw = new Float64Array(0);
/** Words of this line whose emphasis animation has already been created. */
let empStarted = new Uint8Array(0);
/**
 * Emphasis animations of the focused line's long notes that have not finished
 * yet. They are WAAPI animations, i.e. the browser runs them once started — we
 * only keep them around to mirror play/pause and to tear them down.
 */
let empAnims: Animation[] = [];

/**
 * Line whose background-vocal row is currently revealed (-1 = none). Tracked so
 * the row can be hidden again when its window closes or the focus moves on.
 */
let bgShownLine = -1;

/* ------------------------------------------------------------------ styling */

const rootStyle = computed(() => {
  const fs = props.fontSize ?? 26;
  return {
    '--fs': `${fs}px`,
    '--ls': `${props.letterSpacing ?? 0}px`,
    // One blur notch. Levels are 1..BLUR_MAX, so the deepest line sits at
    // fs * 0.05 * 4 ≈ 5.2px at the default 26px — legible as "out of focus"
    // rather than smeared, and roughly half the previous 9px ceiling.
    '--blur-step': `${(fs * 0.05).toFixed(2)}px`,
    // Clamped so a stray value can never produce an invalid font-weight that
    // silently falls back to the browser default.
    '--fw': String(Math.min(900, Math.max(100, Math.round(props.fontWeight ?? 700)))),
    '--active-color': props.activeColor || '#ffffff',
  } as Record<string, string>;
});

/* ------------------------------------------------------------- render build */

function buildRenderLines(input: LyricLine[] | undefined): RenderLine[] {
  if (!input || input.length === 0) return [];
  const out: RenderLine[] = [];
  for (const line of input) {
    const duet = line.duet === true;
    const words: RenderWord[] | null =
      line.words && line.words.length > 0
        ? line.words.map((w, wi, arr) => {
            const start = w.startTime;
            const dur = Math.max(w.duration || 0, MIN_WORD_DUR);
            const bg = w.background === true;
            // amll's rule: ≥1s, and 2–7 characters for non-CJK words. Background
            // vocals are skipped on purpose — a harmony swelling to 1.12× right
            // behind the lead reads as a rendering glitch, not emphasis.
            const emphasizable = !bg && shouldEmphasize(w.text, (w.duration || 0) * 1000);
            const chars: string[] | null = emphasizable ? splitGraphemes(w.text) : null;
            // Latin words need a visible gap because the parser yields bare tokens.
            const isLast = wi === arr.length - 1;
            const text =
              !chars && !isLast && /[A-Za-z0-9]/.test(w.text) && !/\s$/.test(w.text)
                ? `${w.text} `
                : w.text;
            return { i: wi, text, start, end: start + dur, chars, bg };
          })
        : null;

    // Split the line into the two voices. They no longer share a row, so the
    // template cannot read one flat list, and the harmony needs its own window
    // to know when to fade in.
    let leadWords: RenderWord[] = [];
    let bgWords: RenderWord[] = [];
    let bgStart: number | null = null;
    let bgEnd: number | null = null;
    if (words) {
      for (const w of words) {
        if (w.bg) {
          bgWords.push(w);
          if (bgStart == null || w.start < bgStart) bgStart = w.start;
          if (bgEnd == null || w.end > bgEnd) bgEnd = w.end;
        } else {
          leadWords.push(w);
        }
      }
      if (bgWords.length) {
        // The parser leaves the space that separated the two voices; on its own
        // row it would read as a stray indent.
        bgWords[0]!.text = bgWords[0]!.text.replace(/^\s+/, '');
        bgWords[bgWords.length - 1]!.text = bgWords[bgWords.length - 1]!.text.replace(/\s+$/, '');
      }
      if (leadWords.length === 0 && bgWords.length > 0) {
        // A `<p>` that is entirely harmony (the lead rests through it). There is
        // nothing to stack it under, so it becomes the line itself — otherwise
        // the row renders empty with a caption beneath.
        leadWords = bgWords;
        bgWords = [];
        bgStart = null;
        bgEnd = null;
      }
    }

    out.push({
      start: line.time,
      text: line.text,
      translation: line.translation,
      words,
      leadWords,
      bgWords,
      bgStart,
      bgEnd,
      duet,
    });
  }
  // Binary search below relies on ascending start times.
  for (let i = 1; i < out.length; i++) {
    if (out[i]!.start < out[i - 1]!.start) {
      out.sort((a, b) => a.start - b.start);
      break;
    }
  }
  return out;
}

/* ------------------------------------------------------------------ helpers */

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** First index whose top is >= y (0..n). */
function lowerBound(tops: Float64Array, y: number): number {
  let lo = 0;
  let hi = tops.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tops[mid]! < y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Last index whose start time is <= t, or -1. */
function findActiveIndex(t: number): number {
  const lines = renderLines.value;
  const n = lines.length;
  if (n === 0) return -1;
  if (t < lines[0]!.start) return -1;
  let lo = 0;
  let hi = n - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]!.start <= t) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function mediaTime(now: number): number {
  if (!props.isPlaying) return clockBase;
  const ahead = (now - clockWall) / 1000;
  return clockBase + (ahead > 0 ? Math.min(ahead, CLOCK_MAX_EXTRAPOLATION) : 0);
}

/**
 * Where the clock *should* be if the media kept playing at wall-clock speed.
 * Unlike `mediaTime` this is not capped, so it stays a fair reference for
 * detecting seeks even after a throttled tab has stalled the rAF loop.
 */
function expectedTime(now: number): number {
  if (!props.isPlaying) return clockBase;
  return clockBase + (now - clockWall) / 1000;
}

function syncClock(now: number): void {
  // Pause: freeze wherever the lyrics currently are (the extrapolated position
  // is a better estimate than the ~250ms-stale `timeupdate` value).
  // Resume: restart from the last known media position — extrapolating across
  // an arbitrary pause length would make the lyrics lurch forward.
  clockBase = props.isPlaying
    ? props.currentTime
    : clockBase + clamp((now - clockWall) / 1000, 0, CLOCK_MAX_EXTRAPOLATION);
  clockWall = now;
}

/**
 * Gap between the current line and the line *before* it, in ms — amll derives
 * stiffness from `since(current, prev)`, i.e. the cadence that just elapsed,
 * not the one that is about to start. `undefined` on the first line, which the
 * policy maps to the slow spring rather than to a mid-range guess.
 */
function lineIntervalMs(index: number): number | undefined {
  const lines = renderLines.value;
  if (index <= 0 || index >= lines.length) return undefined;
  return Math.max(0, (lines[index]!.start - lines[index - 1]!.start) * 1000);
}

/* ------------------------------------------------------- background vocals */

/**
 * Lead time roughly equals the fade-in, so the row is already in place when the
 * first harmony syllable sounds instead of still rising into it; the tail lets
 * the last syllable finish before the row starts to leave.
 */
const BG_LEAD = 0.3;
const BG_TAIL = 0.25;

function setBgRow(line: number, on: boolean): boolean {
  const el = lineEls[line]?.querySelector<HTMLElement>('.lyric-bg');
  if (!el) return false;
  el.classList.toggle('is-on', on);
  return true;
}

/**
 * Show the background-vocal row exactly while its passage is being sung.
 *
 * A TTML `x-bg` span owns a window *inside* the line — often starting a second
 * or two after the lead, sometimes overrunning into the next line — so tying
 * visibility to "this line is focused" would reveal the harmony too early and
 * keep it on screen after it stopped sounding.
 *
 * Only the focused line and its predecessor are examined: a passage cannot start
 * before its own line, and the tail allowance is far shorter than one line. That
 * keeps the check O(1) per frame, and the DOM is touched only on a real change —
 * the fade itself is a CSS transition, so the animation costs nothing here.
 */
function updateBgRow(t: number): void {
  const a = activeIndex;
  let want = -1;
  for (let i = a; i >= Math.max(0, a - 1); i--) {
    const line = i >= 0 ? renderLines.value[i] : undefined;
    if (!line || line.bgStart == null || line.bgEnd == null) continue;
    if (t >= line.bgStart - BG_LEAD && t < line.bgEnd + BG_TAIL) {
      want = i;
      break;
    }
  }
  if (want === bgShownLine) return;
  if (bgShownLine >= 0) setBgRow(bgShownLine, false);
  // A stage mid-relayout has no element to write to yet. Leave the track alone
  // so the next frame tries again instead of assuming the row is visible.
  if (want >= 0 && !setBgRow(want, true)) return;
  bgShownLine = want;
}

/* --------------------------------------------------------------- rAF loop */

function startRaf(): void {
  if (rafId) return;
  rafId = requestAnimationFrame(tick);
}

function stopRaf(): void {
  if (!rafId) return;
  cancelAnimationFrame(rafId);
  rafId = 0;
}

function tick(now: number): void {
  rafId = requestAnimationFrame(tick);

  if (document.hidden) return;

  const t = mediaTime(now);
  updateActive(t, now);
  syncWindow();
  updateBgRow(t);

  let moving = false;

  // One code path for auto-follow and user scrolling, three evaluators picked by
  // `motion`. Wheel input lands in `instant`, so browsing the lyrics is pure
  // direct manipulation and never fires an animation of its own.
  for (let i = winLo; i <= winHi; i++) {
    if (motion === 'instant') {
      // Target *is* position: re-derive it every frame so the window can slide
      // without ever leaving a line behind on stale coordinates.
      const ty = layout.tops[i]! - offsetTarget;
      fromY[i] = ty;
      v0[i] = 0;
      curY[i] = ty;
      curV[i] = 0;
      targetY[i] = ty;
      t0[i] = now;
      pendT0[i] = -1;
      writeTransform(i, ty);
      continue;
    }

    // Adopt a staggered retarget the instant its delay expires. Until then the
    // line keeps evaluating its previous spring, so motion never stops dead.
    if (motion === 'spring' && pendT0[i]! >= 0 && now >= pendT0[i]!) {
      const py = pendTarget[i]!;
      if (py !== targetY[i] || Math.abs(curV[i]!) > 1e-3) {
        fromY[i] = curY[i]!;
        v0[i] = curV[i]!;
        targetY[i] = py;
        t0[i] = pendT0[i]!;
      }
      pendT0[i] = -1;
    }

    if (motion === 'tween') {
      const p = Math.min(1, Math.max(0, (now - t0[i]!) / tweenDur));
      // ease-out cubic: quick pick-up, soft landing, no overshoot.
      const e = 1 - (1 - p) * (1 - p) * (1 - p);
      const y = fromY[i]! + (targetY[i]! - fromY[i]!) * e;
      curY[i] = y;
      curV[i] = 0;
      writeTransform(i, y);
      if (p < 1) moving = true;
      continue;
    }

    const elapsed = Math.max(0, (now - t0[i]!) / 1000);
    const [y, v] = springAt(elapsed, fromY[i]!, targetY[i]!, v0[i]!, springK, springC, SPRING_MASS);
    if (Math.abs(y - targetY[i]!) < SETTLE_POS && Math.abs(v) < SETTLE_VEL) {
      curY[i] = targetY[i]!;
      curV[i] = 0;
      writeTransform(i, targetY[i]!);
    } else {
      curY[i] = y;
      curV[i] = v;
      writeTransform(i, y);
      moving = true;
    }
  }

  if (motion === 'instant') {
    offsetCurrent = offsetTarget;
  } else if (activeIndex >= 0 && activeIndex < layout.tops.length) {
    offsetCurrent = layout.tops[activeIndex]! - curY[activeIndex]!;
  }

  const singing = updateKaraoke(t);

  // Idle when nothing moves and nothing is being sung. Playing keeps the loop
  // alive because karaoke is time-driven; paused goes completely quiet.
  if (!moving && !singing && !interacting && !props.isPlaying) {
    stopRaf();
  }
}

/* --------------------------------------------------------------- geometry */

function writeTransform(i: number, y: number): void {
  // Suppress sub-hundredth-pixel repeats: while playback is steady the springs
  // are at rest, and re-writing an identical transform ~15×60 times a second
  // would still dirty the elements for no visible gain.
  const rounded = Math.round(y * 100) / 100;
  if (rounded === writtenY[i]) return;
  writtenY[i] = rounded;
  const el = lineEls[i];
  if (el) el.style.transform = `translate3d(0,${rounded}px,0)`;
}

function syncWindow(): void {
  const n = layout.heights.length;
  if (n === 0) {
    winLo = 0;
    winHi = -1;
    return;
  }
  const overscan = OVERSCAN_BASE + containerH * OVERSCAN_RATIO;
  // Cover where the content sits *now* as well as where it is heading. Deriving
  // the window from the target alone hides every line that is still on screen
  // but already outside the destination neighbourhood: on the way into the last
  // line the window collapses onto that single line while the spring still has
  // several lines of travel left, so the block blanks out until it arrives.
  // The union is only taken for short hops — longer jumps snap rather than
  // fly, so this can never end up painting the whole song.
  const drifting = Math.abs(offsetCurrent - offsetTarget) <= containerH * 1.5;
  const near = drifting ? Math.min(offsetTarget, offsetCurrent) : offsetTarget;
  const far = drifting ? Math.max(offsetTarget, offsetCurrent) : offsetTarget;
  let lo = lowerBound(layout.tops, near - overscan) - 1;
  let hi = lowerBound(layout.tops, far + containerH + overscan);
  lo = Math.max(0, lo);
  hi = Math.min(n - 1, hi);
  if (activeIndex >= 0) {
    if (activeIndex < lo) lo = activeIndex;
    if (activeIndex > hi) hi = activeIndex;
  }

  if (lo === winLo && hi === winHi) return;

  const prevLo = winLo;
  const prevHi = winHi;

  for (let i = prevLo; i <= prevHi; i++) {
    if (i < lo || i > hi) {
      const el = lineEls[i];
      if (el) el.style.display = 'none';
    }
  }
  for (let i = lo; i <= hi; i++) {
    if (i >= prevLo && i <= prevHi) continue;
    const el = lineEls[i];
    if (!el) continue;
    el.style.display = '';
    // An entering line starts at the current on-screen position and springs to
    // wherever the scroll is heading — it must still aim at the real target,
    // otherwise it would freeze at its entry offset until the next retarget.
    const y = layout.tops[i]! - offsetCurrent;
    curY[i] = y;
    curV[i] = 0;
    fromY[i] = y;
    v0[i] = 0;
    targetY[i] = layout.tops[i]! - offsetTarget;
    t0[i] = performance.now();
    // A retarget queued before this line entered the window belongs to a
    // trajectory it never had; drop it rather than firing it later.
    pendT0[i] = -1;
    writeTransform(i, y);
  }

  winLo = lo;
  winHi = hi;
}

function relayout(snap: boolean): void {
  const stage = stageRef.value;
  if (!stage) return;

  // Element list is rebuilt from the DOM rather than trusted from the ref array.
  // The v-for is keyed by index, so document order *is* line order. A plain ref
  // array can drift out of sync: when a shorter song replaces a longer one the
  // unmounting elements fire their stale refs with `null`, which leaves a null
  // tail that `relayout` then measures as phantom lines — and a phantom tail
  // stretches `bounds`, letting the view scroll past the real end of the song
  // so the closing lines never come back into view. Querying is self-healing
  // and runs once per layout epoch, never per frame.
  const domLines = stage.querySelectorAll<HTMLElement>(':scope > .lyric-line');
  const expected = renderLines.value.length;
  const n = domLines.length;

  if (expected === 0) {
    layout = EMPTY_LAYOUT;
    bounds = { min: 0, max: 0 };
    winLo = 0;
    winHi = -1;
    return;
  }

  // Never commit a layout that does not cover every rendered line. A short
  // measurement quietly shrinks `bounds`, so the follow target stops a dozen
  // lines early and the closing lines of the song can never be scrolled into
  // view — and nothing ever recomputes it, so the lyrics are simply gone.
  // Waiting a frame for the DOM to catch up is cheap; a wrong scroll range is
  // permanent. Retries are capped in case the two counts never converge.
  if (n !== expected) {
    if (layoutRetries < 3) {
      layoutRetries++;
      scheduleRelayout(snap);
      return;
    }
    // Still mismatched after a few frames: fall back to what the DOM actually
    // has rather than leaving the element list pointing at detached nodes.
    if (n === 0) {
      layout = EMPTY_LAYOUT;
      bounds = { min: 0, max: 0 };
      winLo = 0;
      winHi = -1;
      return;
    }
  }
  layoutRetries = 0;

  lineEls = Array.from(domLines);

  containerH = stage.clientHeight;
  const fallback = (props.fontSize ?? 26) * 1.4 + 24;
  layout = measureLines(lineEls, props.lineGap ?? 24, fallback);
  bounds = offsetBounds(layout, containerH, ANCHOR_RATIO);

  const total = layout.heights.length;
  curY = new Float64Array(total);
  curV = new Float64Array(total);
  fromY = new Float64Array(total);
  v0 = new Float64Array(total);
  targetY = new Float64Array(total);
  t0 = new Float64Array(total);
  pendTarget = new Float64Array(total);
  pendT0 = new Float64Array(total).fill(-1);
  writtenY = new Float64Array(total).fill(Number.NaN);

  // Reset the paint window so every line is re-evaluated for visibility.
  winLo = 0;
  winHi = total - 1;
  for (let i = 0; i < total; i++) {
    const el = lineEls[i];
    if (el) el.style.display = '';
  }

  activeIndex = findActiveIndex(mediaTime(performance.now()));
  prevActive = activeIndex;
  applyLineClasses(true);
  retargetSprings(performance.now(), snap);
  resetKaraokeState();
}

/**
 * Auto-align to the focused line.
 *
 * The offset itself is authoritative and jumps immediately; the smoothness comes
 * entirely from the per-line evaluators chasing their new Y. That is exactly how
 * amll splits the work between `LayoutCalculator` (instant offset) and the
 * per-group `Spring` (animated Y) — there is no separate offset spring.
 *
 * @param force override the motion used for this install (e.g. `tween` for the
 *              catch-up after a manual scroll, which must not bounce)
 */
function retargetSprings(now: number, snap: boolean, force?: ScrollMotion): void {
  if (layout.heights.length === 0) return;
  const target = offsetForIndex(layout, activeIndex, containerH, ANCHOR_RATIO);
  installTargets(now, target, { snap, stagger: true, motion: force });
}

/**
 * Commit a new scroll target and rebuild every line's destination.
 *
 * @param now        frame timestamp (ms)
 * @param target     desired scroll offset, already in content space
 * @param snap       jump straight to the destination (seek / first paint)
 * @param stagger    apply the cascade delay; only meaningful for `spring`
 * @param motion     override the evaluator; defaults to `spring` when enabled,
 *                   `tween` when the user disabled springs
 */
function installTargets(
  now: number,
  target: number,
  opts: { snap?: boolean; stagger?: boolean; motion?: ScrollMotion } = {},
): void {
  const next = clamp(target, bounds.min, bounds.max);
  const travel = Math.abs(next - offsetCurrent);
  offsetTarget = next;

  // Reduced motion and explicit seeks always teleport: there is nothing to
  // interpolate across a discontinuity, and `flashSnap` covers the cut.
  const mode: ScrollMotion =
    opts.snap || reducedMotion ? 'instant' : (opts.motion ?? (props.enableSpring ? 'spring' : 'tween'));
  motion = mode;

  if (mode === 'spring') {
    // amll picks the policy from the cadence that just elapsed, and falls back
    // to the slow spring on the first line (no previous line to measure).
    const interval = lineIntervalMs(activeIndex);
    const p = interval == null ? seekSpringParams() : playbackSpringParams(interval);
    springK = p.k;
    springC = p.c;
  } else if (mode === 'tween') {
    // Longer travels get proportionally more time, so a 400px catch-up does not
    // whip past in the same 200ms a single-line step takes.
    tweenDur = clamp(TWEEN_MIN_MS + travel * TWEEN_MS_PER_PX, TWEEN_MIN_MS, TWEEN_MAX_MS);
  }

  if (mode === 'instant') offsetCurrent = offsetTarget;
  syncWindow();

  // amll accumulates the stagger from the first line that is not scrolled above
  // the viewport, and decays the step once past the focused line. Anchoring it
  // at the paint window instead made the whole wave shift phase whenever the
  // window moved by a single row.
  const stagger = mode === 'spring' && opts.stagger !== false;
  let delay = 0;
  let step = CASCADE_BASE_MS;

  for (let i = winLo; i <= winHi; i++) {
    const ty = layout.tops[i]! - offsetTarget;
    const onScreen = ty + layout.heights[i]! >= 0;
    const d = stagger && onScreen ? Math.min(delay, CASCADE_MAX_MS) : 0;
    if (onScreen) {
      delay += step;
      if (i >= activeIndex) step *= CASCADE_DECAY;
    }

    if (mode === 'instant') {
      curY[i] = ty;
      curV[i] = 0;
      fromY[i] = ty;
      v0[i] = 0;
      targetY[i] = ty;
      t0[i] = now;
      pendT0[i] = -1;
      writeTransform(i, ty);
    } else if (mode === 'tween') {
      fromY[i] = curY[i]!;
      v0[i] = 0;
      curV[i] = 0;
      targetY[i] = ty;
      t0[i] = now;
      pendT0[i] = -1;
    } else if (d <= 0) {
      fromY[i] = curY[i]!;
      v0[i] = curV[i]!;
      targetY[i] = ty;
      t0[i] = now;
      pendT0[i] = -1;
    } else {
      // Keep riding the old trajectory until the delay expires. The deadline is
      // never pushed later by a subsequent retarget: with fast lyrics a line 3
      // rows away could otherwise have its stagger renewed on every line change
      // and never actually receive a target.
      const deadline = now + d;
      pendTarget[i] = ty;
      pendT0[i] = pendT0[i]! < 0 ? deadline : Math.min(pendT0[i]!, deadline);
    }
  }

  startRaf();
}

/* ---------------------------------------------------------------- focusing */

/**
 * Hide-free "teleport": fade the block out for one frame, move it, fade back in.
 * Only used for jumps big enough that animating the travel would be noise.
 * The forced reflow is deliberate and happens at most once per seek.
 */
function flashSnap(): void {
  const stage = stageRef.value;
  if (!stage) return;
  stage.classList.add('is-snapping');
  void stage.offsetHeight;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => stage.classList.remove('is-snapping'));
  });
}

function updateActive(t: number, now: number): void {
  const next = findActiveIndex(t);
  if (next === activeIndex) return;

  const prev = activeIndex;
  activeIndex = next;
  prevActive = prev;

  // Cheap self-heal: if what is rendered and what was measured ever disagree,
  // the scroll range is wrong and the tail of the song becomes unreachable.
  // Runs on active-line changes only, so it never costs anything per frame.
  if (lineEls.length !== renderLines.value.length) scheduleRelayout(true);

  const farJump = prev !== -1 && Math.abs(next - prev) > 4;
  const snap = prev === -1 || farJump;

  // A line change is the one teardown that should not snap: the swell of the
  // previous line's last syllable is usually still in its release phase.
  resetKaraokeState(true);
  applyLineClasses(false);

  if (interacting) {
    // Respect the position the user scrolled to; re-align on interaction end.
    startRaf();
    return;
  }
  if (farJump && !reducedMotion) flashSnap();
  retargetSprings(now, snap);
}

/* ------------------------------------------------------------- visual state */

function blurLevelFor(i: number): number {
  if (!props.enableBlur || interacting || reducedMotion) return 0;
  const a = activeIndex;
  if (i === a || a < 0) return 0;
  // Past lines sit one notch blurrier than upcoming ones at the same distance.
  const d = i < a ? a - i + 1 : i - a;
  return Math.min(BLUR_MAX, d);
}

function applyLineClasses(all: boolean): void {
  const n = layout.heights.length;
  const a = activeIndex;
  const lo = all ? 0 : Math.max(0, Math.min(prevActive, a) - FOCUS_WINDOW);
  const hi = all ? n - 1 : Math.min(n - 1, Math.max(prevActive, a) + FOCUS_WINDOW);
  for (let i = lo; i <= hi; i++) {
    const el = lineEls[i];
    if (!el) continue;
    el.classList.toggle('is-active', i === a);
    el.classList.toggle('is-past', i < a);
    el.dataset.b = String(blurLevelFor(i));
  }
}

function refreshBlurAll(): void {
  const n = layout.heights.length;
  for (let i = Math.max(0, winLo); i <= Math.min(n - 1, winHi); i++) {
    const el = lineEls[i];
    if (el) el.dataset.b = String(blurLevelFor(i));
  }
}

/* ------------------------------------------------------------- interaction */

/**
 * @param realign when leaving the interaction, pull the view back to the focused
 *                line. Skipped for seeks, which install their own target.
 */
function setInteracting(value: boolean, realign = true): void {
  if (interacting === value) return;
  interacting = value;
  const stage = stageRef.value;
  if (stage) stage.classList.toggle('is-interacting', value);
  refreshBlurAll();
  if (!value && realign && props.isPlaying) {
    // Re-align only while the song is advancing, and with a plain tween: the
    // wheel already moved the content, so bouncing it back on a spring reads as
    // an animation the scroll was never supposed to trigger. Browsing a paused
    // track must stay exactly where the user left it.
    retargetSprings(performance.now(), false, 'tween');
  }
  startRaf();
}

function onWheel(e: WheelEvent): void {
  if (layout.heights.length === 0) return;
  // deltaMode 1 = lines, 2 = pages; normalise to pixels (amll uses ×50 for lines).
  const dy = e.deltaMode === 1 ? e.deltaY * 50 : e.deltaMode === 2 ? e.deltaY * containerH : e.deltaY;
  if (dy === 0) return;

  setInteracting(true);
  // Direct manipulation: the wheel *is* the animation. The delta is applied to
  // the offset once and the content lands on it in the same frame — no spring,
  // no cascade, no inertia. Animating each notch made the view lag a notch or
  // two behind the input and then coast, which is what made wheel browsing feel
  // like it was fighting the mouse.
  installTargets(performance.now(), offsetTarget + dy, { motion: 'instant' });

  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => setInteracting(false), INTERACT_RESUME_MS);
  startRaf();
}

function onLineClick(index: number): void {
  const line = renderLines.value[index];
  if (line) emit('seek', line.start);
}

/* ----------------------------------------------------------------- karaoke */

/**
 * Tear down the running emphasis animations.
 *
 * `settle` walks them back instead of snapping: the release half of the swell
 * normally outlives the syllable for its trailing characters, so a line change
 * can cut a glyph at 50% of its peak. Reversing at 3× covers that distance in
 * ~100ms, which reads as the glow dying with the line rather than a pop.
 */
function releaseEmphasis(settle: boolean): void {
  if (empAnims.length === 0) return;
  const list = empAnims;
  empAnims = [];
  const reverse = settle && props.isPlaying;
  for (const a of list) {
    if (reverse && a.playState !== 'finished') {
      a.onfinish = () => a.cancel();
      a.playbackRate = -3;
      a.play();
    } else {
      a.onfinish = null;
      a.cancel();
    }
  }
}

/**
 * Start the per-character swell for a long note.
 *
 * amll creates the animations for the whole line up-front and parks them at
 * `currentTime = mediaTime`. We create them when the syllable actually starts
 * singing, which is the same instant, but pays for them only once per note.
 */
function startEmphasis(line: number, wordIndex: number, t: number): void {
  if (reducedMotion) return;
  const words = renderLines.value[line]?.words;
  const word = words?.[wordIndex];
  const wordEl = karaokeWords[wordIndex];
  if (!words || !word || !word.chars || !wordEl) return;

  const els = wordEl.querySelectorAll<HTMLElement>('.lyric-char');
  const count = els.length;
  if (count === 0 || count !== word.chars.length) return;

  const spec = emphasisSpec((word.end - word.start) * 1000, count, wordIndex === words.length - 1);
  // How far into the syllable we already are (a seek can land mid-note).
  const elapsed = Math.max(0, (t - word.start) * 1000);
  const playing = props.isPlaying;

  for (let i = 0; i < count; i++) {
    // This character's own window; once it is over there is nothing to show.
    if (elapsed >= i * spec.step + spec.du) continue;

    const anim = els[i]!.animate(emphasisKeyframes(spec, i, count), {
      duration: spec.du,
      delay: i * spec.step,
      fill: 'both',
    });
    anim.currentTime = elapsed;
    if (playing) anim.play();
    else anim.pause();
    anim.onfinish = () => {
      // `fill: both` holds the final keyframe; cancelling releases the fill and
      // hands the glyph back to the line's own colour.
      anim.cancel();
      const at = empAnims.indexOf(anim);
      if (at >= 0) empAnims.splice(at, 1);
    };
    empAnims.push(anim);
  }
}

function resetKaraokeState(settleEmphasis = false): void {
  releaseEmphasis(settleEmphasis);
  // Clear the line we were singing on before moving on.
  for (let i = 0; i < karaokeWords.length; i++) {
    const el = karaokeWords[i];
    if (!el) continue;
    el.classList.remove('is-sung', 'is-singing');
    el.style.removeProperty('--pw');
  }
  karaokeLine = -1;
  karaokeWords = [];
  sungFlags = new Uint8Array(0);
  sungCount = 0;
  wordPw = new Float64Array(0);
  empStarted = new Uint8Array(0);
}

function karaokeLineReady(index: number): void {
  resetKaraokeState();
  const lineEl = lineEls[index];
  if (!lineEl) return;
  karaokeLine = index;
  const n = renderLines.value[index]?.words?.length ?? 0;
  // Placed by `data-wi`, not by collection order: the harmony lives in a second
  // container, so the DOM yields the lead's words first and the harmony's after.
  karaokeWords = new Array<HTMLElement | undefined>(n);
  for (const el of lineEl.querySelectorAll<HTMLElement>('.lyric-word')) {
    const raw = el.dataset.wi;
    // `Number('')` is 0, so an unlabelled span would silently steal slot 0.
    if (!raw) continue;
    const wi = Number(raw);
    if (Number.isInteger(wi) && wi >= 0 && wi < n) karaokeWords[wi] = el;
  }
  sungFlags = new Uint8Array(n);
  // -1 = "no `--pw` written yet", so the first frame always paints p = 0.
  wordPw = new Float64Array(n).fill(-1);
  empStarted = new Uint8Array(n);
  // A line that was focused earlier may still carry a stale fill from that pass.
  for (const el of karaokeWords) {
    if (!el) continue;
    el.classList.remove('is-sung', 'is-singing');
    el.style.removeProperty('--pw');
  }
}

function setWordProgress(index: number, p: number): void {
  const el = karaokeWords[index];
  if (el) el.style.setProperty('--pw', p.toFixed(4));
}

function setWordClass(index: number, add: string, remove: string): void {
  const el = karaokeWords[index];
  if (el) {
    el.classList.remove(remove);
    el.classList.add(add);
  }
}

/**
 * Advance the fill for every word of the focused line.
 *
 * Returns true while at least one word is actively filling, i.e. while the rAF
 * loop still has work to do.
 *
 * This walks the whole line instead of tracking a single "current word". A line
 * with background vocals has two timelines running at once (the lead and the
 * harmony), so there is no such thing as *the* word at time `t`: both have to
 * fill, and the lead must not stall because a harmony syllable that started
 * earlier is still open.
 */
function updateKaraoke(t: number): boolean {
  const a = activeIndex;
  const line = a >= 0 ? renderLines.value[a] : undefined;
  const words = line?.words;
  if (!words || words.length === 0) {
    if (karaokeLine !== -1) resetKaraokeState();
    return false;
  }

  if (karaokeLine !== a) karaokeLineReady(a);
  if (karaokeWords.length !== words.length) karaokeLineReady(a);

  // Every word is sung: nothing left to animate until the line changes.
  if (sungCount === words.length) return false;

  let running = false;

  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (sungFlags[i]) continue;

    // Done: drop the mask and paint the word in full.
    if (t >= w.end) {
      sungFlags[i] = 1;
      sungCount++;
      setWordClass(i, 'is-sung', 'is-singing');
      continue;
    }
    if (t < w.start) continue;

    // Singing. Long notes get the amll swell, started here (not up-front per
    // line) so a word that is skipped or fast-forwarded never allocates.
    if (!empStarted[i]) {
      empStarted[i] = 1;
      setWordClass(i, 'is-singing', 'is-sung');
      startEmphasis(a, i, t);
    }

    const span = w.end - w.start;
    const p = span > 0 ? clamp((t - w.start) / span, 0, 1) : 1;
    // Rewrite `--pw` only when the fill actually moved a visible amount: a
    // 26px word is ~26px wide, so 0.4% of it is a tenth of a pixel.
    if (wordPw[i] < 0 || p - wordPw[i] >= 0.004) {
      setWordProgress(i, p);
      wordPw[i] = p;
    }
    running = true;
  }

  return props.isPlaying && running;
}

/* --------------------------------------------------------------- lifecycle */

function setLineEl(el: unknown, index: number): void {
  lineEls[index] = (el as HTMLElement | null) ?? null;
}

function scheduleRelayout(snap: boolean): void {
  if (resizeRaf) cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    relayout(snap);
  });
}

function onVisibilityChange(): void {
  if (document.hidden) {
    stopRaf();
  } else {
    const now = performance.now();
    // Resume from the last known media position; the capped extrapolation is
    // deliberately not used here because the tab may have been frozen for a while.
    clockBase = props.currentTime;
    clockWall = now;
    startRaf();
  }
}

onMounted(() => {
  if (typeof window !== 'undefined' && window.matchMedia) {
    reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
  clockWall = performance.now();
  clockBase = props.currentTime;

  const stage = stageRef.value;
  if (stage && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => scheduleRelayout(true));
    resizeObserver.observe(stage);
  }
  document.addEventListener('visibilitychange', onVisibilityChange);

  void nextTick(() => relayout(true));
});

onUnmounted(() => {
  stopRaf();
  if (resizeRaf) cancelAnimationFrame(resizeRaf);
  if (idleTimer) clearTimeout(idleTimer);
  resizeObserver?.disconnect();
  resizeObserver = null;
  document.removeEventListener('visibilitychange', onVisibilityChange);
  releaseEmphasis(false);
});

watch(
  () => props.lyrics,
  () => {
    renderLines.value = buildRenderLines(props.lyrics?.lines);
    lineEls = [];
    // The rows are brand-new elements with no `is-on`, so forgetting the track
    // is all that is needed here.
    bgShownLine = -1;
    resetKaraokeState();
    void nextTick(() => relayout(true));
  },
  { immediate: true },
);

watch(
  () => props.currentTime,
  (value) => {
    const now = performance.now();
    const expected = expectedTime(now);
    const jump = Math.abs(value - expected);
    clockBase = value;
    clockWall = now;

    if (jump > SEEK_THRESHOLD) {
      // A real seek / click-to-seek: resync everything at once.
      const prev = activeIndex;
      if (interacting) {
        // An explicit seek outranks manual browsing — the user just asked to go
        // somewhere. End the interaction *without* letting it realign, then land
        // on the new line immediately. Otherwise a paused track would keep the
        // browsed offset (nothing realigns while paused) and the clicked line
        // would stay off-position until playback resumed.
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        setInteracting(false, false);
      }
      resetKaraokeState();
      activeIndex = findActiveIndex(value);
      prevActive = activeIndex;
      applyLineClasses(true);
      if (prev !== activeIndex && prev !== -1 && !reducedMotion) flashSnap();
      retargetSprings(now, true);
      startRaf();
      updateKaraoke(value);
      // The jump may have landed inside a harmony window, or left one; the row
      // is part of the frame's content, so it has to match the new position
      // immediately rather than one rAF later.
      updateBgRow(value);
    }
  },
);

watch(
  () => props.isPlaying,
  () => {
    const now = performance.now();
    syncClock(now);
    // Emphasis runs on the browser's clock once started, so it has to be held
    // with the transport. `finished` is skipped: `play()` would restart it.
    for (const a of empAnims) {
      if (a.playState === 'finished') continue;
      if (props.isPlaying) a.play();
      else a.pause();
    }
    // Playback resuming after the user browsed a paused track: pick the view back
    // up with a plain tween. A spring here would bounce a position the user
    // deliberately chose, and the toggle being off must not mean a hard jump.
    if (props.isPlaying && !interacting) retargetSprings(now, false, 'tween');
    startRaf();
  },
);

watch(
  // Weight changes glyph advance widths, exactly like size and tracking, so it
  // belongs in the same remeasure batch — otherwise the prefix sums drift and
  // the follow targets land on the wrong pixels.
  () => [props.fontSize, props.lineGap, props.letterSpacing, props.fontWeight],
  () => {
    void nextTick(() => {
      relayout(true);
      refreshBlurAll();
      startRaf();
    });
  },
);

watch(
  () => props.enableBlur,
  () => refreshBlurAll(),
);

watch(
  () => props.enableSpring,
  () => {
    // Re-install rather than snap: the motion just changed, the position did
    // not, so whatever the current offset is has to keep travelling smoothly
    // (spring when switched on, tween when switched off).
    retargetSprings(performance.now(), false);
  },
);
</script>

<template>
  <div class="lyrics-view" :style="rootStyle">
    <div class="lyrics-stage" ref="stageRef" @wheel.prevent="onWheel">
      <div v-if="renderLines.length === 0" class="no-lyrics">
        <div class="placeholder-icon">♫</div>
        <div class="placeholder-text">暂无歌词</div>
      </div>

      <div
        v-for="(line, index) in renderLines"
        :key="index"
        class="lyric-line"
        :class="{ 'is-duet': line.duet }"
        :ref="(el) => setLineEl(el, index)"
        @click="onLineClick(index)"
      >
        <div class="lyric-line__inner">
          <div class="lyric-main">
            <template v-if="line.leadWords.length">
              <span
                v-for="word in line.leadWords"
                :key="word.i"
                class="lyric-word"
                :data-wi="word.i"
              >
                <template v-if="word.chars">
                  <span v-for="(ch, ci) in word.chars" :key="ci" class="lyric-char">{{ ch }}</span>
                </template>
                <template v-else>{{ word.text }}</template>
              </span>
            </template>
            <template v-else>{{ line.text || ' ' }}</template>
          </div>

          <!-- Background vocal. A second voice gets a second row: it is a
               different singer saying something at the same time, and inlining
               it made the two timelines read as one sentence. -->
          <div v-if="line.bgWords.length" class="lyric-bg">
            <span v-for="word in line.bgWords" :key="word.i" class="lyric-word" :data-wi="word.i">
              <template v-if="word.chars">
                <span v-for="(ch, ci) in word.chars" :key="ci" class="lyric-char">{{ ch }}</span>
              </template>
              <template v-else>{{ word.text }}</template>
            </span>
          </div>

          <div v-if="line.translation" class="lyric-translation">{{ line.translation }}</div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.lyrics-view {
  position: relative;
  width: 100%;
  height: 87%;
  top: 14%;
  overflow: hidden;
  /* Hover-highlight breathing room. The box is drawn on `.lyric-main`, so this
     is the gap between that box's edge and the text inside it. */
  --hover-pad-y: 8px;
  --hover-pad-x: 12px;
  mask-image: linear-gradient(to bottom, transparent 0%, black 15%, black 85%, transparent 100%);
  -webkit-mask-image: linear-gradient(to bottom, transparent 0%, black 15%, black 85%, transparent 100%);
}

.lyrics-stage {
  position: absolute;
  inset: 0;
  overflow: hidden;
  transition: opacity 0.28s ease;
}

/* Brief fade used when the playhead jumps far enough that a spring flight
   would be meaningless (seek, click-to-seek, first paint). */
.lyrics-stage.is-snapping {
  opacity: 0;
  transition: none;
}

/* ---------------------------------------------------------------- each line */

.lyric-line {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  box-sizing: border-box;
  padding: 12px 18px;
  font-size: var(--fs, 26px);
  letter-spacing: var(--ls, 0px);
  font-weight: var(--fw, 700);
  line-height: 1.4;
  color: rgba(255, 255, 255, 0.4);
  white-space: pre-wrap;
  overflow-wrap: break-word;
  transform-origin: left center;
  contain: layout style;
  will-change: transform;
  cursor: pointer;
  /* Blur is a CSS transition on a discrete level — never interpolated in JS. */
  transition: filter 0.4s ease;
}

/* Duet partner. TTML's `ttm:agent` says who sings a line, and Apple Music moves
   the reply to the opposite edge, so two voices alternate sides instead of
   stacking in one left-aligned column. `transform-origin` has to follow: the
   non-focused scale(0.97) grows from the text's own edge, and leaving it on the
   left would slide a right-aligned line sideways as it settles. */
.lyric-line.is-duet {
  text-align: right;
}
.lyric-line.is-duet .lyric-line__inner {
  transform-origin: right center;
}

/* Only the levels actually in use get a filter, so most lines never allocate a
   render surface at all (a `blur(0px)` filter still costs one). */
.lyric-line[data-b='1'] {
  filter: blur(var(--blur-step));
}
.lyric-line[data-b='2'] {
  filter: blur(calc(var(--blur-step) * 2));
}
.lyric-line[data-b='3'] {
  filter: blur(calc(var(--blur-step) * 3));
}
.lyric-line[data-b='4'] {
  filter: blur(calc(var(--blur-step) * 4));
}

.lyric-line__inner {
  position: relative;
  /* Keeps the line's own blur/opacity transitions from blending with the
     sibling rows behind it while they are mid-fade. */
  isolation: isolate;
  transform-origin: left center;
  transition:
    opacity 0.35s ease,
    transform 0.5s cubic-bezier(0.23, 1, 0.32, 1),
    color 0.5s ease;
}

.lyric-line:not(.is-active) .lyric-line__inner {
  transform: scale(0.97);
}

/* Already-sung lines sit a touch further back than upcoming ones. */
.lyric-line.is-past:not(.is-active) .lyric-line__inner {
  opacity: 0.82;
}

.lyric-line.is-active .lyric-line__inner {
  transform: scale(1);
  color: var(--active-color, #fff);
}

.lyric-line:hover .lyric-line__inner {
  color: rgba(255, 255, 255, 0.85);
}

/* There is exactly one `.lyric-main` per line now, so the hover wash no longer
   needs to be filtered out of a clone. */
.lyric-line:hover .lyric-main {
  background: rgba(255, 255, 255, 0.05);
  border-radius: 12px;
}

.lyrics-stage.is-interacting .lyric-line:not(.is-active) .lyric-line__inner {
  transform: scale(1);
  color: rgba(255, 255, 255, 0.7);
}

.lyric-main {
  position: relative;
  /* Padding grows the box outward; the matching negative margin cancels it, so
     the text keeps its exact position, wrap points and measured line height.
     Net effect: a roomier hover box with zero reflow. */
  padding: var(--hover-pad-y, 8px) var(--hover-pad-x, 12px);
  margin: calc(-1 * var(--hover-pad-y, 8px)) calc(-1 * var(--hover-pad-x, 12px));
  border-radius: 12px;
  transition: color 0.4s ease, background-color 0.3s ease;
}

/* The focused line is brighter — and *only* brighter.
   There is deliberately no `text-shadow` here. A glyph-shaped shadow is not
   read as light: at 20px blur / 0.28 alpha the eye resolves its outline and
   sees a second, blurry copy of the word sitting behind the real one, which is
   exactly the ghost that survived every earlier attempt to soften it. Any
   static halo on text is a duplicate of that text, no matter the radius — so
   the only glow left in the component is the long-note swell in emphasis.ts,
   a short-lived highlight rather than a permanent second layer. */
.lyric-line.is-active .lyric-main {
  color: var(--active-color, #fff);
}

/* ------------------------------------------------------------- karaoke fill */

.lyric-word {
  display: inline-block;
  vertical-align: middle;
  /* No transition on the mask: `--pw` is rewritten every frame while singing. */
  transition: color 0.3s ease, opacity 0.3s ease;
}

/* Background vocal (TTML `x-bg`). Its own row, smaller and quieter than the
   lead — the relationship Apple Music gives it, and the reason it must never be
   mistaken for a translation.

   Visibility is driven by `updateBgRow`, which adds `.is-on` only while the
   harmony is actually being sung. Two constraints shaped this:
   - The row keeps its box while hidden. Line heights are measured once per song
     and every scroll offset derives from them, so a row that appeared and
     vanished would relayout the whole stage on every chorus.
   - The reveal is a plain CSS transition rather than a keyframe animation: it
     can be interrupted halfway (seek, pause, a second call-and-response
     syllable) and still settles correctly, for free.
   The motion is a short rise from the lead's baseline, so the second voice
   reads as emerging from behind it instead of popping in. */
.lyric-bg {
  font-size: 0.72em;
  line-height: 1.35;
  /* `.lyric-main` carries a negative bottom margin equal to its padding, so the
     space between the two rows has to be added back before the real gap. */
  margin-top: calc(var(--hover-pad-y, 8px) + 2px);
  /* Colour is inherited from the line, so the harmony follows the configured
     active colour and a duet's side without a second palette — it is only
     quieter, because two rows at full brightness compete for the eye and the
     harmony is the answer, not the sentence. */
  opacity: 0;
  transform: translateY(0.26em);
  transition:
    opacity 0.42s ease,
    transform 0.52s cubic-bezier(0.23, 1, 0.32, 1);
}

.lyric-bg.is-on {
  opacity: 0.72;
  transform: translateY(0);
}

/* The mask is only mounted on the focused line — the rest of the song renders
   as plain text, so the layer count stays at ~one line's worth of words.
   Height is 500% so the per-word mask does not clip the long-note swell's
   glow at the line box; only the horizontal axis carries the karaoke gradient.

   Geometry (W = word width, mask width 2.4W):
   - Gradient is opaque on its LEFT and dim on its right, so the lit area is the
     part already sung and it must grow from the left edge of the word.
   - A 240%-wide mask shifted by `pos` sits at offset -1.4W·pos, so *increasing*
     `pos` slides the mask left. The boundary would then travel right-to-left —
     the light appearing at the end of the word and eating backwards. Hence the
     inverted position: `100% - pw·100%`. That makes the boundary travel
     left-to-right at pw·W, with 0.2W of slack at both ends, which is exactly
     the room the soft edge below consumes — so a word is never partly lit
     before it starts singing, nor once it is fully sung.

     The unlit level is 0.45 rather than something dimmer: with no halo left on
     the line, this karaoke contrast is now the only thing marking the focused
     row, and anything under the 0.4 the idle rows use would make the active
     line darker than its neighbours until the singer catches up. */
.lyric-line.is-active .lyric-word {
  -webkit-mask-image: linear-gradient(to right, #000 44%, rgba(0, 0, 0, 0.45) 56%);
  mask-image: linear-gradient(to right, #000 44%, rgba(0, 0, 0, 0.45) 56%);
  -webkit-mask-size: 240% 500%;
  mask-size: 240% 500%;
  -webkit-mask-repeat: no-repeat;
  mask-repeat: no-repeat;
  -webkit-mask-position: calc(100% - var(--pw, 0) * 100%) 50%;
  mask-position: calc(100% - var(--pw, 0) * 100%) 50%;
}

/* Fully sung words need no mask at all — drop it so the surface is released. */
.lyric-line.is-active .lyric-word.is-sung {
  -webkit-mask-image: none;
  mask-image: none;
  color: var(--active-color, #fff);
}

/* Long-note emphasis is a Web Animations timeline (see emphasis.ts), so there is
   deliberately no transition here: one on `transform` would fight the running
   animation, and the old `--ci` staircase made every long note pulse as a single
   block instead of rippling across the word. */
.lyric-char {
  display: inline-block;
  white-space: pre;
  transform-origin: center;
}

.lyric-translation {
  font-size: max(12px, calc(var(--fs, 26px) * 0.62));
  /* Always one plain step under the main text — at the default 700 that lands
     on 400, and it never goes below 300 whatever weight is configured. */
  font-weight: max(300, calc(var(--fw, 700) - 300));
  line-height: 1.4;
  margin-top: 4px;
  color: rgba(255, 255, 255, 0.4);
  transition: color 0.4s ease;
}

.lyric-line.is-active .lyric-translation {
  color: rgba(255, 255, 255, 0.9);
}

/* ------------------------------------------------------------------- empty */

.no-lyrics {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  color: rgba(255, 255, 255, 0.3);
}

.placeholder-icon {
  font-size: 64px;
  margin-bottom: 20px;
}

@media (prefers-reduced-motion: reduce) {
  .lyric-line,
  .lyric-line__inner {
    transition-duration: 0s !important;
    transition-delay: 0s !important;
  }
  /* The harmony still has to arrive and leave on cue — only the travel and the
     fade are dropped, so the row simply switches on and off. */
  .lyric-bg {
    transform: none !important;
    transition-duration: 0s !important;
  }
}
</style>
