import { ps1Color15ToRgba } from '../formats/ps1';
import type { TrackModel } from '../formats/track';

/**
 * Empirically verified night-track classification thresholds across `126/126` `.tro`/`.trp`
 * tracks in `local_assets/GT2.VOL` (`M13.3` / `M13.4`, **E3**):
 * - Night tracks (`9/126`): `effLum ∈ [0.1459, 0.1896]`, `avgVcol ∈ [0.1959, 0.2101]`,
 *   `darkFrac ∈ [0.562, 0.682]`, `warmth <= 0.0112`.
 * - Day / sunset / overcast tracks (`117/126`): `effLum >= 0.2102`, `avgVcol >= 0.2207`.
 */
export const TRACK_NIGHT_MAX_EFFECTIVE_LUM = 0.2;
export const TRACK_NIGHT_MAX_VERTEX_COLOR_LUM = 0.218;
export const TRACK_NIGHT_MIN_DARK_POLYGON_FRACTION = 0.5;
export const TRACK_NIGHT_MAX_WARMTH = 0.04;
export const TRACK_DARK_POLYGON_LUM_THRESHOLD = 0.23;
export const TRACK_SUNSET_MIN_WARMTH = 0.055;

export interface TrackEnvironmentProfile {
  readonly isNight: boolean;
  readonly isSunset: boolean;
  readonly avgVertexColorLum: number;
  readonly avgPaletteLum: number;
  readonly effectiveSceneLum: number;
  readonly darkPolygonFraction: number;
  readonly warmth: number;
  /** Analytical sky zenith reflection color (`[0..1]` RGB) derived from track data. */
  readonly skyZenithRgb: readonly [number, number, number];
  /** Analytical horizon reflection color (`[0..1]` RGB) derived from track data. */
  readonly skyHorizonRgb: readonly [number, number, number];
  /** Analytical ground/asphalt reflection color (`[0..1]` RGB) derived from track data. */
  readonly groundRgb: readonly [number, number, number];
  /** Normalized directional light vector matching track lighting mood. */
  readonly lightDir: readonly [number, number, number];
  /** Clear/backdrop RGB (`[0..1]`) for cubemap sky clears. */
  readonly backdropRgb: readonly [number, number, number];
}

/** Clean neutral studio reflection profile for Car Viewer Day mode (zero external skyboxes per §1.1). */
export const STUDIO_DAY_ENVIRONMENT_PROFILE: TrackEnvironmentProfile = Object.freeze({
  isNight: false,
  isSunset: false,
  avgVertexColorLum: 0.3,
  avgPaletteLum: 0.48,
  effectiveSceneLum: 0.288,
  darkPolygonFraction: 0.1,
  warmth: 0,
  skyZenithRgb: Object.freeze([0.36, 0.44, 0.56] as const),
  skyHorizonRgb: Object.freeze([0.82, 0.86, 0.92] as const),
  groundRgb: Object.freeze([0.14, 0.16, 0.2] as const),
  lightDir: Object.freeze([0.45, 0.8, -0.55] as const),
  backdropRgb: Object.freeze([12 / 255, 16 / 255, 24 / 255] as const),
});

/** Clean moody studio reflection profile for Car Viewer Night mode (zero external skyboxes per §1.1). */
export const STUDIO_NIGHT_ENVIRONMENT_PROFILE: TrackEnvironmentProfile = Object.freeze({
  isNight: true,
  isSunset: false,
  avgVertexColorLum: 0.19,
  avgPaletteLum: 0.38,
  effectiveSceneLum: 0.144,
  darkPolygonFraction: 0.65,
  warmth: 0,
  skyZenithRgb: Object.freeze([0.05, 0.08, 0.16] as const),
  skyHorizonRgb: Object.freeze([0.24, 0.25, 0.30] as const),
  groundRgb: Object.freeze([0.04, 0.05, 0.07] as const),
  lightDir: Object.freeze([0.35, 0.72, -0.6] as const),
  backdropRgb: Object.freeze([6 / 255, 9 / 255, 16 / 255] as const),
});

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  if (value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

function rgbLum(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * Analyzes a parsed `TrackModel`'s authentic **E3** `.tro` primary vertex colors and `.trp`
 * CLUT palettes (zero hardcoded track names, zero unverified E0 offsets) to determine:
 * - whether the track is a night circuit (`isNight`),
 * - whether it carries warm sunset/dusk lighting (`isSunset`),
 * - an authentic sky/horizon/ground reflection gradient palette derived strictly from track data.
 *
 * @evidence E3
 */
export function analyzeTrackEnvironment(trackModel: TrackModel): TrackEnvironmentProfile {
  let vcolSumR = 0;
  let vcolSumG = 0;
  let vcolSumB = 0;
  let vcolCount = 0;
  let darkPolyCount = 0;

  let untexSumR = 0;
  let untexSumG = 0;
  let untexSumB = 0;
  let untexCount = 0;

  for (let pi = 0; pi < trackModel.render.length; pi += 1) {
    const part = trackModel.render[pi]!;
    if (part.subMeshRole === 'lod1') {
      continue;
    }
    const colors = part.colors;
    const triCount = part.triangleCount;
    const indices = part.indices;

    if (part.textured) {
      // Sample first vertex color of each primary triangle (matching `.tro` flat/Gouraud face luminance).
      for (let ti = 0; ti < triCount; ti += 1) {
        const vIdx = indices[ti * 3] ?? 0;
        const base = vIdx * 3;
        const r = (colors[base] ?? 0) / 255;
        const g = (colors[base + 1] ?? 0) / 255;
        const b = (colors[base + 2] ?? 0) / 255;
        const lum = rgbLum(r, g, b);
        vcolSumR += r;
        vcolSumG += g;
        vcolSumB += b;
        vcolCount += 1;
        if (lum < TRACK_DARK_POLYGON_LUM_THRESHOLD) {
          darkPolyCount += 1;
        }
      }
    } else {
      for (let ti = 0; ti < triCount; ti += 1) {
        const vIdx = indices[ti * 3] ?? 0;
        const base = vIdx * 3;
        untexSumR += (colors[base] ?? 0) / 255;
        untexSumG += (colors[base + 1] ?? 0) / 255;
        untexSumB += (colors[base + 2] ?? 0) / 255;
        untexCount += 1;
      }
    }
  }

  let palSumLum = 0;
  let palBrightSumR = 0;
  let palBrightSumG = 0;
  let palBrightSumB = 0;
  let palBrightCount = 0;
  let palDarkSumR = 0;
  let palDarkSumG = 0;
  let palDarkSumB = 0;
  let palDarkCount = 0;
  let palCount = 0;

  const palettes = trackModel.textureAtlas?.palettes ?? [];
  for (let i = 0; i < palettes.length; i += 1) {
    const pal = palettes[i]!;
    for (let c = 0; c < pal.colors.length; c += 1) {
      const word = pal.colors[c] ?? 0;
      if (word === 0) {
        continue;
      }
      const rgba = ps1Color15ToRgba(word, { transparencyMode: 'opaque' });
      const r = rgba.r / 255;
      const g = rgba.g / 255;
      const b = rgba.b / 255;
      const lum = rgbLum(r, g, b);
      palSumLum += lum;
      palCount += 1;

      if (lum >= 0.62) {
        palBrightSumR += r;
        palBrightSumG += g;
        palBrightSumB += b;
        palBrightCount += 1;
      } else if (lum <= 0.34) {
        palDarkSumR += r;
        palDarkSumG += g;
        palDarkSumB += b;
        palDarkCount += 1;
      }
    }
  }

  const avgR = vcolCount > 0 ? vcolSumR / vcolCount : 0.3;
  const avgG = vcolCount > 0 ? vcolSumG / vcolCount : 0.3;
  const avgB = vcolCount > 0 ? vcolSumB / vcolCount : 0.3;
  const avgVertexColorLum = rgbLum(avgR, avgG, avgB);
  const avgPaletteLum = palCount > 0 ? palSumLum / palCount : 0.45;
  const effectiveSceneLum = avgPaletteLum * Math.min(2, avgVertexColorLum * 2);
  const darkPolygonFraction = vcolCount > 0 ? darkPolyCount / vcolCount : 0;
  const warmth = avgR - avgB;

  const isNight =
    vcolCount > 0 &&
    effectiveSceneLum < TRACK_NIGHT_MAX_EFFECTIVE_LUM &&
    avgVertexColorLum < TRACK_NIGHT_MAX_VERTEX_COLOR_LUM &&
    darkPolygonFraction >= TRACK_NIGHT_MIN_DARK_POLYGON_FRACTION &&
    warmth < TRACK_NIGHT_MAX_WARMTH;

  const isSunset = !isNight && vcolCount > 0 && warmth >= TRACK_SUNSET_MIN_WARMTH;

  // Normalize vertex-color mood tint around 1.0 to modulate palette-derived reflection colors.
  const maxChan = Math.max(0.05, avgR, avgG, avgB);
  const tintR = clamp01(0.45 + 0.55 * (avgR / maxChan));
  const tintG = clamp01(0.45 + 0.55 * (avgG / maxChan));
  const tintB = clamp01(0.45 + 0.55 * (avgB / maxChan));

  const brightR = palBrightCount > 0 ? palBrightSumR / palBrightCount : 0.82;
  const brightG = palBrightCount > 0 ? palBrightSumG / palBrightCount : 0.84;
  const brightB = palBrightCount > 0 ? palBrightSumB / palBrightCount : 0.88;

  const darkR = palDarkCount > 0 ? palDarkSumR / palDarkCount : 0.18;
  const darkG = palDarkCount > 0 ? palDarkSumG / palDarkCount : 0.19;
  const darkB = palDarkCount > 0 ? palDarkSumB / palDarkCount : 0.2;

  const untexR = untexCount > 0 ? untexSumR / untexCount : brightR;
  const untexG = untexCount > 0 ? untexSumG / untexCount : brightG;
  const untexB = untexCount > 0 ? untexSumB / untexCount : brightB;

  if (isNight) {
    // Deep nocturnal sky tinted by the track's palette & dark untextured backdrop + warm streetlight horizon.
    const zenithR = clamp01(0.04 + 0.06 * darkR * tintR);
    const zenithG = clamp01(0.06 + 0.08 * darkG * tintG);
    const zenithB = clamp01(0.12 + 0.12 * darkB * tintB);
    const horizonR = clamp01(0.18 + 0.18 * brightR * tintR);
    const horizonG = clamp01(0.17 + 0.15 * brightG * tintG);
    const horizonB = clamp01(0.16 + 0.14 * brightB * tintB);
    const groundR = clamp01(0.04 + 0.14 * darkR);
    const groundG = clamp01(0.04 + 0.14 * darkG);
    const groundB = clamp01(0.05 + 0.15 * darkB);

    return Object.freeze({
      isNight: true,
      isSunset: false,
      avgVertexColorLum,
      avgPaletteLum,
      effectiveSceneLum,
      darkPolygonFraction,
      warmth,
      skyZenithRgb: Object.freeze([zenithR, zenithG, zenithB] as const),
      skyHorizonRgb: Object.freeze([horizonR, horizonG, horizonB] as const),
      groundRgb: Object.freeze([groundR, groundG, groundB] as const),
      lightDir: Object.freeze([0.32, 0.72, -0.62] as const),
      backdropRgb: Object.freeze([
        clamp01(zenithR * 0.7),
        clamp01(zenithG * 0.7),
        clamp01(zenithB * 0.8),
      ] as const),
    });
  }

  if (isSunset) {
    const zenithR = clamp01(0.24 + 0.18 * tintR * brightR);
    const zenithG = clamp01(0.26 + 0.2 * tintG * brightG);
    const zenithB = clamp01(0.42 + 0.24 * brightB);
    const horizonR = clamp01(0.62 + 0.34 * brightR * tintR);
    const horizonG = clamp01(0.42 + 0.28 * brightG * tintG);
    const horizonB = clamp01(0.24 + 0.18 * brightB * tintB);
    const groundR = clamp01(0.12 + 0.32 * darkR * tintR);
    const groundG = clamp01(0.1 + 0.28 * darkG * tintG);
    const groundB = clamp01(0.09 + 0.24 * darkB * tintB);

    return Object.freeze({
      isNight: false,
      isSunset: true,
      avgVertexColorLum,
      avgPaletteLum,
      effectiveSceneLum,
      darkPolygonFraction,
      warmth,
      skyZenithRgb: Object.freeze([zenithR, zenithG, zenithB] as const),
      skyHorizonRgb: Object.freeze([horizonR, horizonG, horizonB] as const),
      groundRgb: Object.freeze([groundR, groundG, groundB] as const),
      lightDir: Object.freeze([0.62, 0.44, -0.65] as const),
      backdropRgb: Object.freeze([
        clamp01(horizonR * 0.32),
        clamp01(horizonG * 0.3),
        clamp01(zenithB * 0.42),
      ] as const),
    });
  }

  // Daylight / overcast circuit: blend bright CLUT highlights + untextured scenery tint into sky/horizon.
  const skyMix = clamp01(0.55 + effectiveSceneLum * 1.15);
  const zenithR = clamp01((0.22 + 0.22 * untexR) * tintR * skyMix);
  const zenithG = clamp01((0.36 + 0.26 * untexG) * tintG * skyMix);
  const zenithB = clamp01((0.58 + 0.28 * Math.max(brightB, untexB)) * tintB * skyMix);

  const horizonR = clamp01((0.58 + 0.36 * brightR) * tintR);
  const horizonG = clamp01((0.62 + 0.34 * brightG) * tintG);
  const horizonB = clamp01((0.66 + 0.32 * brightB) * tintB);

  const groundR = clamp01(0.1 + 0.48 * darkR * tintR);
  const groundG = clamp01(0.1 + 0.48 * darkG * tintG);
  const groundB = clamp01(0.11 + 0.48 * darkB * tintB);

  return Object.freeze({
    isNight: false,
    isSunset: false,
    avgVertexColorLum,
    avgPaletteLum,
    effectiveSceneLum,
    darkPolygonFraction,
    warmth,
    skyZenithRgb: Object.freeze([zenithR, zenithG, zenithB] as const),
    skyHorizonRgb: Object.freeze([horizonR, horizonG, horizonB] as const),
    groundRgb: Object.freeze([groundR, groundG, groundB] as const),
    lightDir: Object.freeze([0.45, 0.8, -0.55] as const),
    backdropRgb: Object.freeze([
      clamp01(zenithR * 0.35),
      clamp01(zenithG * 0.38),
      clamp01(zenithB * 0.48),
    ] as const),
  });
}
