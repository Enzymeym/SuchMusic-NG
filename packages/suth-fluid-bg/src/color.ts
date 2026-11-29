/**
 * Colour maths shared by the palette extractor and both renderers.
 *
 * Everything perceptual goes through OKLab/OKLCH. Blending two palettes in sRGB
 * produces muddy midpoints (that greyish dip when switching covers); blending in
 * OKLab keeps chroma and hue stable, which is the whole point of "smoothly
 * switch colours with the track".
 */

export type RGB = [number, number, number];
export type OKLab = [number, number, number];
export type OKLCH = [number, number, number];

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** sRGB transfer function, byte-normalised input (`0..1`). */
function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

/** Accepts `#rgb`, `#rrggbb`, `#rrggbbaa`. Returns `null` on anything else. */
export function parseHex(input: string): RGB | null {
  if (typeof input !== 'string') return null;
  let hex = input.trim();
  if (hex.charAt(0) === '#') hex = hex.slice(1);
  if (hex.length === 3) {
    hex = hex.charAt(0) + hex.charAt(0) + hex.charAt(1) + hex.charAt(1) + hex.charAt(2) + hex.charAt(2);
  } else if (hex.length === 8) {
    hex = hex.slice(0, 6);
  }
  if (hex.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  return [
    parseInt(hex.slice(0, 2), 16) / 255,
    parseInt(hex.slice(2, 4), 16) / 255,
    parseInt(hex.slice(4, 6), 16) / 255,
  ];
}

const HEX_TABLE = '0123456789abcdef';

export function rgbToHex(rgb: RGB): string {
  let out = '#';
  for (let i = 0; i < 3; i++) {
    const channel = i === 0 ? rgb[0] : i === 1 ? rgb[1] : rgb[2];
    const v = Math.round(clamp(channel, 0, 1) * 255);
    out += HEX_TABLE.charAt(v >> 4) + HEX_TABLE.charAt(v & 15);
  }
  return out;
}

export function rgbToCss(rgb: RGB): string {
  return `rgb(${Math.round(clamp(rgb[0], 0, 1) * 255)}, ${Math.round(
    clamp(rgb[1], 0, 1) * 255,
  )}, ${Math.round(clamp(rgb[2], 0, 1) * 255)})`;
}

export function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function srgbToOklab(rgb: RGB): OKLab {
  const r = srgbToLinear(clamp(rgb[0], 0, 1));
  const g = srgbToLinear(clamp(rgb[1], 0, 1));
  const b = srgbToLinear(clamp(rgb[2], 0, 1));

  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;

  const l3 = Math.cbrt(l);
  const m3 = Math.cbrt(m);
  const s3 = Math.cbrt(s);

  return [
    0.2104542553 * l3 + 0.793617785 * m3 - 0.0040720468 * s3,
    1.9779984951 * l3 - 2.428592205 * m3 + 0.4505937099 * s3,
    0.0259040371 * l3 + 0.7827717662 * m3 - 0.808675766 * s3,
  ];
}

/**
 * OKLab → sRGB. The result is clamped per channel; out-of-gamut colours get
 * clipped rather than gamut-mapped, which is acceptable here because
 * `adaptForBackground` already pulls chroma down to a safe band.
 */
export function oklabToSrgb(lab: OKLab): RGB {
  const L = lab[0];
  const A = lab[1];
  const B = lab[2];

  const l3 = L + 0.3963377774 * A + 0.2158037573 * B;
  const m3 = L - 0.1055613458 * A - 0.0638541728 * B;
  const s3 = L - 0.0894841775 * A - 1.291485548 * B;

  const l = l3 * l3 * l3;
  const m = m3 * m3 * m3;
  const s = s3 * s3 * s3;

  return [
    clamp(linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), 0, 1),
    clamp(linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), 0, 1),
    clamp(linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s), 0, 1),
  ];
}

export function oklabToOklch(lab: OKLab): OKLCH {
  const C = Math.sqrt(lab[1] * lab[1] + lab[2] * lab[2]);
  let H = Math.atan2(lab[2], lab[1]);
  if (H < 0) H += Math.PI * 2;
  return [lab[0], C, H];
}

export function oklchToOklab(lch: OKLCH): OKLab {
  return [lch[0], Math.cos(lch[2]) * lch[1], Math.sin(lch[2]) * lch[1]];
}

export function rgbToOklch(rgb: RGB): OKLCH {
  return oklabToOklch(srgbToOklab(rgb));
}

export function oklchToRgb(lch: OKLCH): RGB {
  return oklabToSrgb(oklchToOklab(lch));
}

/** Perceptually even interpolation. `t` is clamped to `0..1`. */
export function mixOklch(a: RGB, b: RGB, t: number): RGB {
  const k = clamp(t, 0, 1);
  if (k <= 0) return a;
  if (k >= 1) return b;

  const ca = rgbToOklch(a);
  const cb = rgbToOklch(b);

  // Interpolate hue along the short arc so going from magenta to red does not
  // sweep through the entire spectrum.
  let dh = cb[2] - ca[2];
  if (dh > Math.PI) dh -= Math.PI * 2;
  else if (dh < -Math.PI) dh += Math.PI * 2;

  let h = ca[2] + dh * k;
  if (h < 0) h += Math.PI * 2;
  else if (h > Math.PI * 2) h -= Math.PI * 2;

  return oklchToRgb([ca[0] + (cb[0] - ca[0]) * k, ca[1] + (cb[1] - ca[1]) * k, h]);
}

/** Perceptual distance in OKLab. ~0.02 is a just-noticeable difference. */
export function deltaOklab(a: OKLab, b: OKLab): number {
  const dL = a[0] - b[0];
  const dA = a[1] - b[1];
  const dB = a[2] - b[2];
  return Math.sqrt(dL * dL + dA * dA + dB * dB);
}

export function relativeLuminance(rgb: RGB): number {
  return (
    0.2126 * srgbToLinear(clamp(rgb[0], 0, 1)) +
    0.7152 * srgbToLinear(clamp(rgb[1], 0, 1)) +
    0.0722 * srgbToLinear(clamp(rgb[2], 0, 1))
  );
}

export function easeInOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}
