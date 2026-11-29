/**
 * @packageDocumentation
 *
 * Apple-Music-style fluid background: soft dynamic gradients, layered glow and
 * slow colour drift, driven by the current track's cover colours.
 *
 * Three ways in, all backed by the same engine:
 *
 * ```ts
 * import { FluidBackground } from 'suth-fluid-bg';           // Vue component
 * import { FluidBackgroundEngine } from 'suth-fluid-bg';     // imperative
 * import { extractPalette } from 'suth-fluid-bg';            // palette only
 * ```
 */

export { FluidBackgroundEngine } from './engine';
export { default as FluidBackground } from './FluidBackground.vue';

export {
  PALETTE_SIZE,
  adaptPalette,
  adaptForBackground,
  extractPalette,
  paletteFromSeed,
  paletteNeutral,
} from './palette';

export {
  BLOB_COUNT,
  K_COL,
  K_COV,
  K_LOCAL_FLOOR,
  LOCAL_MIX,
  coverageEpsilon,
  createBlobSpecs,
  sampleBlobs,
} from './field';
export type { BlobSampleOptions, BlobSpec } from './field';

export {
  clamp,
  deltaOklab,
  easeInOutCubic,
  mixOklch,
  oklabToOklch,
  oklabToSrgb,
  oklchToOklab,
  oklchToRgb,
  parseHex,
  relativeLuminance,
  rgbToHex,
  rgbToOklch,
  srgbToOklab,
} from './color';
export type { OKLab, OKLCH, RGB } from './color';

export { hashString, mulberry32, normalizeSeed } from './random';

export type {
  FluidBackend,
  FluidBackgroundController,
  FluidBackgroundOptions,
  FluidBlob,
  FluidColorSource,
  FluidFrame,
  FluidImageSource,
  FluidRenderer,
} from './types';
