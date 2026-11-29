/**
 * Closed-form (analytic) spring solver.
 *
 * Why analytic instead of numeric Euler integration:
 *  - Evaluable at any `t`, so a spring can be retargeted mid-flight while
 *    precisely inheriting its current momentum (no velocity snap, no drift).
 *  - No accumulated integration error, no fixed-dt assumption (works on
 *    60Hz / 120Hz / 144Hz and survives dropped frames).
 *  - Once settled the caller can jump straight to the target and stop the
 *    rAF loop entirely — idle CPU goes to zero.
 *
 * Solves  m·x'' + c·x' + k·x = 0  where  x(t) = pos(t) - to
 * with  x(0) = from - to  and  x'(0) = v0.
 */

/** Number of seconds used to distinguish the repeated-root (critical) case. */
const CRITICAL_EPSILON = 1e-6;

export interface SpringState {
  pos: number;
  vel: number;
}

/**
 * Evaluate a spring at time `t` (seconds since the spring started).
 *
 * @param t   Elapsed time in seconds. `t <= 0` returns the origin state.
 * @param from Initial position.
 * @param to   Target position.
 * @param v0   Initial velocity (units per second).
 * @param k    Stiffness.
 * @param c    Damping coefficient.
 * @param m    Mass.
 */
export function springAt(
  t: number,
  from: number,
  to: number,
  v0: number,
  k: number,
  c: number,
  m: number,
): [pos: number, vel: number] {
  const D = to - from;

  // Nothing to travel and nothing moving: short-circuit (also avoids 0/0).
  if (D === 0 && v0 === 0) return [to, 0];
  if (t <= 0) return [from, v0];

  // Guard against degenerate parameters that would produce NaN.
  if (!(k > 0) || !(m > 0)) return [to, 0];

  const disc = c * c - 4 * m * k;

  // ---------------------------------------------------------------- critical
  // disc === 0 → repeated root r = -c / 2m
  const discScale = Math.max(c * c, 4 * m * k, 1);
  if (Math.abs(disc) <= CRITICAL_EPSILON * discScale) {
    const r = -c / (2 * m);
    const B = v0 + r * D;
    const e = Math.exp(r * t);
    const x = (-D + B * t) * e;
    const v = (B + r * (-D + B * t)) * e;
    return [to + x, v];
  }

  // -------------------------------------------------------------- overdamped
  // Two distinct real roots. This is the normal playback path
  // (k≈195, c≈30.7, m=0.9 → ζ≈1.16, no overshoot).
  if (disc > 0) {
    const sq = Math.sqrt(disc);
    const r1 = (-c + sq) / (2 * m); // larger (closer to 0)
    const r2 = (-c - sq) / (2 * m); // smaller (decays faster)
    const C2 = (v0 + r1 * D) / (r2 - r1);
    const C1 = -D - C2;
    const e1 = Math.exp(r1 * t);
    const e2 = Math.exp(r2 * t);
    const x = C1 * e1 + C2 * e2;
    const v = C1 * r1 * e1 + C2 * r2 * e2;
    return [to + x, v];
  }

  // ------------------------------------------------------------- underdamped
  // Oscillates while decaying. Used for seek / interlude
  // (k=90, c=15, m=0.9 → ζ≈0.83, a slight pleasant bounce).
  const alpha = -c / (2 * m);
  const wd = Math.sqrt(-disc) / (2 * m);
  const B = (v0 + alpha * D) / wd;
  const e = Math.exp(alpha * t);
  const cos = Math.cos(wd * t);
  const sin = Math.sin(wd * t);
  const x = e * (-D * cos + B * sin);
  // d/dt of the above, using alpha·A + B·wd === v0 with A = -D
  const v = e * (v0 * cos + (alpha * B + D * wd) * sin);
  return [to + x, v];
}

/* ------------------------------------------------------------------ presets */

/** Overall mass shared by every position spring (matches amll). */
export const SPRING_MASS = 0.9;

/** Line-to-line interval window (ms) used to derive stiffness. */
const MIN_INTERVAL = 100;
const MAX_INTERVAL = 800;
const MIN_STIFFNESS = 170;
const MAX_STIFFNESS = 220;
const DAMPING_MULTIPLIER = 2.2;
const INTERVAL_EXPONENT = 0.2;

/**
 * Playback spring parameters, derived from how far apart the two lines are in
 * time: fast lyrics need a stiffer spring so the motion still reads as a snap,
 * slow ballads get the softer, floatier end of the range.
 *
 * ζ is a constant ≈1.16 across the whole range, i.e. always overdamped, so a
 * normal line change never overshoots.
 */
export function playbackSpringParams(intervalMs: number): { k: number; c: number } {
  const clamped = Math.min(MAX_INTERVAL, Math.max(MIN_INTERVAL, intervalMs));
  const ratio = Math.pow(1 - (clamped - MIN_INTERVAL) / (MAX_INTERVAL - MIN_INTERVAL), INTERVAL_EXPONENT);
  const k = MIN_STIFFNESS + ratio * (MAX_STIFFNESS - MIN_STIFFNESS);
  return { k, c: Math.sqrt(k) * DAMPING_MULTIPLIER };
}

/**
 * Softer, slightly underdamped spring for discontinuous jumps (seek, interlude,
 * first / last line) — a small bounce makes the jump feel intentional.
 */
export function seekSpringParams(): { k: number; c: number } {
  return { k: 90, c: 15 };
}
