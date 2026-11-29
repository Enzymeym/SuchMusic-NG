/**
 * Line measurement + prefix-sum layout.
 *
 * Every line is absolutely positioned and driven by `translate3d`, so the
 * browser's own layout never has to be consulted per frame. Instead we measure
 * each line's height exactly once per "layout epoch" (mount, lyrics change,
 * font-size/gap change, container resize) and derive every line's Y coordinate
 * from a cumulative-sum array. Looking up a line's position is then O(1) and
 * costs zero forced layout.
 */

export interface LineLayout {
  /** Top Y of each line, already including the inter-line gap. */
  tops: Float64Array;
  /** Measured (or estimated) height of each line. */
  heights: Float64Array;
  /** Total scrollable content height. */
  total: number;
}

export const EMPTY_LAYOUT: LineLayout = {
  tops: new Float64Array(0),
  heights: new Float64Array(0),
  total: 0,
};

/**
 * Measure all line elements and build the prefix sums.
 *
 * The `display: ''` writes are deliberately done as a complete pass *before*
 * any `offsetHeight` read. The first read then triggers exactly one synchronous
 * layout for the whole batch, and every subsequent read is served from the
 * clean layout — instead of the read/write/read/write thrash that would cause
 * N forced reflows.
 */
export function measureLines(
  els: ReadonlyArray<HTMLElement | null>,
  lineGap: number,
  fallbackHeight: number,
): LineLayout {
  const n = els.length;
  if (n === 0) return EMPTY_LAYOUT;

  // Pass 1 — writes only: make sure every line can be measured.
  for (let i = 0; i < n; i++) {
    const el = els[i];
    if (el && el.style.display === 'none') el.style.display = '';
  }

  // Pass 2 — reads only: one forced layout for the entire batch.
  const heights = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const el = els[i];
    const h = el ? el.offsetHeight : 0;
    heights[i] = h > 0 ? h : fallbackHeight;
  }

  // Pass 3 — pure math, no DOM access.
  const tops = new Float64Array(n);
  let y = 0;
  for (let i = 0; i < n; i++) {
    tops[i] = y;
    y += (heights[i] ?? 0) + lineGap;
  }

  return { tops, heights, total: y - lineGap };
}

export interface OffsetBounds {
  min: number;
  max: number;
}

/**
 * Vertical scroll bounds.
 *
 * `offset` is how far the content is pushed *up*; a line's on-screen Y is
 * `tops[i] - offset`. Placing line `i`'s centre at `anchorRatio` of the
 * container therefore means `offset = centre(i) - containerH * anchorRatio`.
 *
 * The bounds are simply that formula applied to the first and last line, so the
 * content can never be dragged so far that it leaves a hole the user cannot
 * scroll back from.
 */
export function offsetBounds(layout: LineLayout, containerH: number, anchorRatio: number): OffsetBounds {
  const n = layout.heights.length;
  if (n === 0) return { min: 0, max: 0 };
  const anchor = containerH * anchorRatio;
  const min = layout.tops[0]! + layout.heights[0]! / 2 - anchor;
  const max = layout.tops[n - 1]! + layout.heights[n - 1]! / 2 - anchor;
  // A single line collapses both bounds onto one value; guard against any
  // pathological case where max ends up below min.
  return max >= min ? { min, max } : { min: max, max: min };
}

/** Offset that puts line `index`'s centre on the anchor line. */
export function offsetForIndex(layout: LineLayout, index: number, containerH: number, anchorRatio: number): number {
  const n = layout.heights.length;
  if (n === 0) return 0;
  const i = Math.min(n - 1, Math.max(0, index));
  return layout.tops[i]! + layout.heights[i]! / 2 - containerH * anchorRatio;
}
