/**
 * GLSL ES 1.00 sources for the WebGL backend.
 *
 * The field is a *normalised* weighted blend, not an additive stack: every
 * pixel is `Σ(wᵢ·colourᵢ) / Σwᵢ`, so brightness stays inside the palette's own
 * range and can never blow out to white no matter how many blobs overlap.
 *
 * Two *layers* of the same weighted blend, which is the whole trick:
 *   - a wide kernel (`K_COV`) gives a smooth base that has no gaps anywhere on
 *     screen and therefore no visible border between blobs;
 *   - a narrow kernel (`K_COL`) gives the local hue, mixed in at `LOCAL_MIX`.
 * A single narrow kernel (the previous model) looked correct on paper but each
 * blob's influence died within ~0.5 × radius, so the field was discontinuous
 * wherever two blobs met. A single wide kernel is smooth but converges on the
 * palette mean, i.e. grey. The mix keeps ~2.8:1 nearest-blob advantage while
 * halving every step across a boundary.
 */

import { BLOB_COUNT, K_COL, K_COV, K_LOCAL_FLOOR, LOCAL_MIX, WARP_AMP_A, WARP_AMP_B } from './field';

export const VERTEX_SHADER = `
attribute vec2 aPos;

void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

export const FRAGMENT_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

#define N ${BLOB_COUNT}
#define KCOV ${K_COV.toFixed(2)}
#define KCOL ${K_COL.toFixed(2)}
#define LOCALMIX ${LOCAL_MIX.toFixed(2)}
#define KLOC ${K_LOCAL_FLOOR.toFixed(4)}
#define WARPA ${WARP_AMP_A.toFixed(3)}
#define WARPB ${WARP_AMP_B.toFixed(3)}

uniform vec2  uRes;
uniform float uAspect;
uniform float uSeed;
uniform vec4  uBlob[N];       // xy = centre (field space), z = radius, w = weight
uniform vec3  uColor[N];
uniform vec3  uAmbient;       // thin-coverage fallback; tinted, never black
uniform float uEps;           // coverage half-point, supplied by the host
uniform float uVignette;
// Warp phase in radians, already wrapped to 0..2pi by the engine. Passing a
// phase rather than elapsed time matters: mediump float has a 10-bit mantissa,
// so a millisecond clock running for an hour would quantise to whole seconds and
// the motion would visibly stutter. sin/cos are continuous across the wrap, so
// wrapping is invisible.
uniform float uPhase;
uniform float uWarp;          // amplitude multiplier, 0..2

// Domain warp. Two octaves of travelling waves displace the *sampling point*,
// so every blob boundary deforms at once. Without this the field is a normalised
// weighted average, which is almost translation-invariant: moving the centres
// barely changes any pixel and the result reads as a static gradient whose
// brightness pulses.
//
// The second octave runs at exactly 2x the phase speed but at a different
// spatial frequency, and takes the first octave's value as a phase offset, so
// the pattern never settles into a repeating grid. Keeping every term a whole
// multiple of one phase is what lets the engine wrap it without a seam.
vec2 warpField(vec2 p, float phase, float amount) {
  float a1 = sin(p.y * 3.1 + phase);
  float a2 = sin(p.x * 2.7 - phase + 1.7);
  float b1 = sin((p.y + 0.32 * a1) * 6.4 - 2.0 * phase);
  float b2 = cos((p.x + 0.32 * a2) * 5.7 + 2.0 * phase + 0.9);
  return p + vec2(a1 * WARPA + b1 * WARPB, a2 * WARPA + b2 * WARPB) * amount;
}

// Only the top of the range is compressed, so 92% of the dynamic range stays
// perfectly linear and the hue is left untouched.
vec3 shoulder(vec3 c) {
  vec3 over = max(c - 0.86, 0.0);
  return min(c, vec3(0.86)) + 0.14 * (1.0 - exp(-over / 0.14));
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec2 p = vec2((uv.x - 0.5) * uAspect, uv.y - 0.5);
  float t = uPhase;
  // Field sampling happens in the *warped* coordinate; screen-space effects
  // (glow, vignette) stay on the plain one so they never swim.
  vec2 pw = warpField(p, t, uWarp);

  // Wide layer: smooth base, always defined everywhere on screen.
  vec3  accW = vec3(0.0);
  float wW = 0.0;
  // Narrow layer: local hue.
  vec3  accN = vec3(0.0);
  float wloc = 0.0;

  for (int i = 0; i < N; i++) {
    vec4 blob = uBlob[i];
    vec2 d = (pw - blob.xy) / max(blob.z, 0.0001);
    float q = dot(d, d);

    float ww = blob.w * exp(-q * KCOV);
    accW += uColor[i] * ww;
    wW += ww;

    float wn = blob.w * exp(-q * KCOL);
    accN += uColor[i] * wn;
    wloc += wn;
  }

  // Thin coverage eases toward uAmbient instead of toward black. With the wide
  // kernel this only fires near the extreme corners, so ambient never covers a
  // large region (which is what produced the grey patch).
  float cov = wW / (wW + uEps);
  vec3 base = mix(uAmbient, accW / max(wW, 1e-6), cov);
  vec3 local = accN / max(wloc, 1e-4);
  // The local layer is only trusted while the narrow kernel still has mass
  // there. In a corner no blob is near, wloc collapses to ~1e-9 and the local
  // colour goes to black; mixing that at LOCALMIX greyed out every corner.
  float wl = wloc / (wloc + KLOC);
  vec3 fieldCol = mix(base, local, LOCALMIX * cov * wl);

  // Ambient lift — a soft bright pool that drifts with the field. It used to be
  // pinned at (0, 0.38), which put a stationary radial falloff in the middle of
  // every frame: the single strongest cue that the picture was a gradient rather
  // than a moving fluid, so it now orbits slowly instead.
  vec2 glowAt = vec2(0.10 * sin(t + 0.5), 0.36 + 0.06 * sin(2.0 * t + 1.1));
  float glow = exp(-length(p - glowAt) * 4.2);
  vec3 col = fieldCol * (1.0 + 0.16 * glow);

  // Edge dimming. vn normalises by the actual corner distance, otherwise the
  // curve only ever fires on 16:9 and a portrait viewport gets no vignette.
  float v = length(p * vec2(0.62, 1.0));
  float vc = length(vec2(0.62 * uAspect * 0.5, 0.5));
  float vn = v / max(vc, 1e-4);
  float floorV = 0.90 - 0.08 * uVignette;
  col *= mix(1.0, floorV, smoothstep(0.72, 1.0, vn));

  col = shoulder(col);

  // Dither, applied at output resolution only. Without it the 8-bit output
  // bands visibly on 1440p+, and the flat corners are exactly where an 8-bit
  // step becomes a visible block.
  float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233)) + uSeed) * 43758.5453);
  col += (n - 0.5) * (3.0 / 255.0);

  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;
