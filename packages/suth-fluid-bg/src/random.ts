/**
 * Deterministic pseudo-randomness.
 *
 * A background that reshuffles itself on every reload looks broken, so every
 * "random" decision (blob phases, fallback palette, hue jitter) is derived from
 * an explicit seed. `mulberry32` is small, fast and good enough for visuals.
 */

export type Rng = () => number;

export function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return function next(): number {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a, 32-bit. Stable across engines (unlike anything based on `Math.random`). */
export function hashString(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Accepts numbers or strings, always returns a non-zero 32-bit uint. */
export function normalizeSeed(seed: number | string | undefined | null): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (Math.trunc(seed) >>> 0) || 0x9e3779b9;
  }
  if (typeof seed === 'string' && seed.length > 0) {
    return hashString(seed) || 0x9e3779b9;
  }
  return 0x9e3779b9;
}

export function randomRange(rng: Rng, min: number, max: number): number {
  return min + (max - min) * rng();
}

/** Symmetric jitter in `[-amount, amount]`. */
export function jitter(rng: Rng, amount: number): number {
  return (rng() * 2 - 1) * amount;
}
