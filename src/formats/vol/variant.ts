import type { VolEntry } from './types';

/**
 * Known GT2.VOL variant identifiers (ROADMAP §4.5, M12.5/M12.6).
 *
 * - `gt2-sim-pal-multi5`: Verified **E3** against the local PAL Multi-5 Simulation Mode disc
 *   (`files = 11581`, `totalEntries = 11620`, 7 regional DB prefixes in `carparam/`, plus
 *   `carobj/`, `crsobj/`, `engine/`, `sound/`).
 * - `gt2-sim-pal`, `gt2-sim-ntsc-u`, `gt2-sim-ntsc-j`: Structural **E2** GT2 Simulation Mode
 *   disc layouts recognized by verified TOC directory & database prefix patterns.
 * - `gt2-arcade`: Structural **E2** GT2 Arcade Mode disc layout (`arcade_data` without `gtmode_data`).
 * - `unknown`: Any unrecognized, custom, demo, or trimmed archive — activates conservative mode
 *   (File Explorer & Research Tools active; unverified 3D/DB auto-launch guarded).
 */
export type KnownVolVariantId =
  | 'gt2-sim-pal-multi5'
  | 'gt2-sim-pal'
  | 'gt2-sim-ntsc-u'
  | 'gt2-sim-ntsc-j'
  | 'gt2-arcade';

export type VolVariantId = KnownVolVariantId | 'unknown';

export type VolVariantConfidence = 'E3' | 'E2' | 'E1' | 'E0';

export interface KnownVolVariantSpec {
  readonly id: KnownVolVariantId;
  readonly label: string;
  readonly region: string;
  readonly discType: string;
  readonly headerFiles: number | null;
  readonly headerTotalEntries: number | null;
  readonly dbPrefixPattern: string;
  readonly confidence: 'E3' | 'E2';
}

/**
 * Verified **E3** header counts for the PAL Multi-5 Simulation Mode `GT2.VOL` archive.
 * @evidence E3 — Verified in M2.10 against real 488,241,152 B `GT2.VOL`.
 */
export const VERIFIED_PAL_MULTI5_FILE_COUNT = 11_581;

/**
 * Verified **E3** total TOC entry count for the PAL Multi-5 Simulation Mode `GT2.VOL` archive.
 * @evidence E3 — Verified in M2.10 against real 488,241,152 B `GT2.VOL`.
 */
export const VERIFIED_PAL_MULTI5_ENTRY_COUNT = 11_620;

/**
 * Registry of known `GT2.VOL` disc variants aligned with `docs/formats.md`.
 */
export const KNOWN_VOL_VARIANTS: readonly KnownVolVariantSpec[] = [
  {
    id: 'gt2-sim-pal-multi5',
    label: 'GT2 Simulation Disc (PAL Multi-5)',
    region: 'PAL (Multi-5 + USA/JP DBs)',
    discType: 'Simulation Mode (Disc 2)',
    headerFiles: VERIFIED_PAL_MULTI5_FILE_COUNT,
    headerTotalEntries: VERIFIED_PAL_MULTI5_ENTRY_COUNT,
    dbPrefixPattern: 'eng_/fra_/ger_/ita_/spa_/usa_/(none)_gtmode_data.dat.gz + unistrdb',
    confidence: 'E3',
  },
  {
    id: 'gt2-sim-pal',
    label: 'GT2 Simulation Disc (PAL)',
    region: 'PAL',
    discType: 'Simulation Mode (Disc 2)',
    headerFiles: null,
    headerTotalEntries: null,
    dbPrefixPattern: '(eng|fra|ger|ita|spa)_gtmode_data.dat* + unistrdb',
    confidence: 'E2',
  },
  {
    id: 'gt2-sim-ntsc-u',
    label: 'GT2 Simulation Disc (NTSC-U)',
    region: 'NTSC-U (North America)',
    discType: 'Simulation Mode (Disc 2)',
    headerFiles: null,
    headerTotalEntries: null,
    dbPrefixPattern: 'usa_gtmode_data.dat* + usa_unistrdb.dat*',
    confidence: 'E2',
  },
  {
    id: 'gt2-sim-ntsc-j',
    label: 'GT2 Simulation Disc (NTSC-J)',
    region: 'NTSC-J (Japan)',
    discType: 'Simulation Mode (Disc 2)',
    headerFiles: null,
    headerTotalEntries: null,
    dbPrefixPattern: 'gtmode_data.dat* (unprefixed) + (jpn_)?unistrdb.dat*',
    confidence: 'E2',
  },
  {
    id: 'gt2-arcade',
    label: 'GT2 Arcade Disc',
    region: 'PAL / NTSC',
    discType: 'Arcade Mode (Disc 1)',
    headerFiles: null,
    headerTotalEntries: null,
    dbPrefixPattern: '(<region>_)?arcade_data.dat* (no gtmode_data)',
    confidence: 'E2',
  },
];

export interface VolVariantDetectionInput {
  readonly fileCount: number;
  readonly entryCount: number;
  readonly entries: readonly VolEntry[];
}

export interface VolVariantClassification {
  readonly variant: VolVariantId;
  readonly label: string;
  readonly confidence: VolVariantConfidence;
  readonly conservativeMode: boolean;
  readonly reason: string;
  readonly detectedDbRegions: readonly string[];
}

const GTMODE_DATA_PATTERN = /^(?:([a-z0-9]+)_)?gtmode_data\.dat(?:\.gz)?$/i;
const UNISTRDB_PATTERN = /^(?:([a-z0-9]+)_)?unistrdb\.dat(?:\.gz)?$/i;
const ARCADE_DATA_PATTERN = /^(?:([a-z0-9]+)_)?arcade_data\.dat(?:\.gz)?$/i;
const PAL_REGION_PREFIXES: readonly string[] = ['eng', 'fra', 'ger', 'ita', 'spa'];

function getBaseName(filePath: string): string {
  const slashIdx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath;
}

function getTopDirectory(filePath: string): string {
  const slashIdx = filePath.indexOf('/');
  return slashIdx >= 0 ? filePath.slice(0, slashIdx).toLowerCase() : '';
}

/**
 * Classifies a parsed `GT2.VOL` archive into a known variant or `'unknown'` based solely on
 * header counts and TOC structure (never reads file payloads into RAM).
 */
export function classifyVolVariant(input: VolVariantDetectionInput): VolVariantClassification {
  const gtmodeRegions = new Set<string>();
  const unistrRegions = new Set<string>();
  const arcadeRegions = new Set<string>();

  let hasCarModels = false;
  let hasTrackMeshes = false;
  let hasEngineAudio = false;
  let hasSoundBanks = false;

  for (const entry of input.entries) {
    if (entry.kind !== 'file') {
      continue;
    }

    const lowerPath = entry.path.toLowerCase();
    const baseName = getBaseName(entry.path);
    const topDir = getTopDirectory(entry.path);

    if (topDir === 'carobj' && (lowerPath.endsWith('.cdo.gz') || lowerPath.endsWith('.cdo'))) {
      hasCarModels = true;
    } else if (topDir === 'crsobj' && (lowerPath.endsWith('.tro.gz') || lowerPath.endsWith('.tro'))) {
      hasTrackMeshes = true;
    } else if (topDir === 'engine' && lowerPath.endsWith('.es')) {
      hasEngineAudio = true;
    } else if (topDir === 'sound' && (lowerPath.endsWith('.ins') || lowerPath.endsWith('.seq'))) {
      hasSoundBanks = true;
    }

    const gtmodeMatch = GTMODE_DATA_PATTERN.exec(baseName);
    if (gtmodeMatch !== null) {
      gtmodeRegions.add(gtmodeMatch[1] !== undefined ? gtmodeMatch[1].toLowerCase() : 'jp');
      continue;
    }

    const unistrMatch = UNISTRDB_PATTERN.exec(baseName);
    if (unistrMatch !== null) {
      unistrRegions.add(unistrMatch[1] !== undefined ? unistrMatch[1].toLowerCase() : 'jp');
      continue;
    }

    const arcadeMatch = ARCADE_DATA_PATTERN.exec(baseName);
    if (arcadeMatch !== null) {
      arcadeRegions.add(arcadeMatch[1] !== undefined ? arcadeMatch[1].toLowerCase() : 'jp');
    }
  }

  const detectedDbRegions = Array.from(gtmodeRegions).sort();
  const hasAllPalMulti5Regions =
    PAL_REGION_PREFIXES.every((prefix) => gtmodeRegions.has(prefix)) &&
    gtmodeRegions.has('usa') &&
    gtmodeRegions.has('jp');
  const hasAnyPalRegion = PAL_REGION_PREFIXES.some(
    (prefix) => gtmodeRegions.has(prefix) && unistrRegions.has(prefix),
  );
  const hasFull3dAssets = hasCarModels && hasTrackMeshes;
  const hasAny3dAssets = hasCarModels || hasTrackMeshes;
  const assetDirsLabel =
    hasCarModels && hasTrackMeshes
      ? 'carobj/ and crsobj/ asset directories'
      : hasCarModels
        ? 'carobj/ asset directory'
        : 'crsobj/ asset directory';

  if (
    input.fileCount === VERIFIED_PAL_MULTI5_FILE_COUNT &&
    input.entryCount === VERIFIED_PAL_MULTI5_ENTRY_COUNT &&
    hasAllPalMulti5Regions &&
    hasFull3dAssets &&
    hasEngineAudio &&
    hasSoundBanks
  ) {
    return {
      variant: 'gt2-sim-pal-multi5',
      label: 'GT2 Simulation Disc (PAL Multi-5)',
      confidence: 'E3',
      conservativeMode: false,
      reason: 'Matched verified E3 PAL Multi-5 Simulation header counts, regional databases, and core asset directories.',
      detectedDbRegions,
    };
  }

  if (hasAny3dAssets && hasAnyPalRegion) {
    return {
      variant: 'gt2-sim-pal',
      label: 'GT2 Simulation Disc (PAL)',
      confidence: 'E2',
      conservativeMode: false,
      reason: `Matched PAL Simulation database prefixes with ${assetDirsLabel}.`,
      detectedDbRegions,
    };
  }

  if (hasAny3dAssets && gtmodeRegions.has('usa') && unistrRegions.has('usa')) {
    return {
      variant: 'gt2-sim-ntsc-u',
      label: 'GT2 Simulation Disc (NTSC-U)',
      confidence: 'E2',
      conservativeMode: false,
      reason: `Matched NTSC-U Simulation database prefixes (usa_) with ${assetDirsLabel}.`,
      detectedDbRegions,
    };
  }

  if (
    hasAny3dAssets &&
    gtmodeRegions.has('jp') &&
    (unistrRegions.has('jpn') || unistrRegions.has('jp'))
  ) {
    return {
      variant: 'gt2-sim-ntsc-j',
      label: 'GT2 Simulation Disc (NTSC-J)',
      confidence: 'E2',
      conservativeMode: false,
      reason: `Matched NTSC-J Simulation database layout with ${assetDirsLabel}.`,
      detectedDbRegions,
    };
  }

  if (hasAny3dAssets && gtmodeRegions.size === 0 && arcadeRegions.size > 0) {
    return {
      variant: 'gt2-arcade',
      label: 'GT2 Arcade Disc',
      confidence: 'E2',
      conservativeMode: false,
      reason: `Matched GT2 Arcade disc database layout (arcade_data) with ${assetDirsLabel}.`,
      detectedDbRegions: Array.from(arcadeRegions).sort(),
    };
  }

  return {
    variant: 'unknown',
    label: 'Unrecognized GT2.VOL Variant',
    confidence: 'E0',
    conservativeMode: true,
    reason:
      'TOC layout does not match a verified GT2 Simulation or Arcade disc profile; conservative mode (File Explorer & Research Tools) is active.',
    detectedDbRegions,
  };
}

/**
 * Convenience helper returning only the normalized `VolVariantId` for `VolInfo.variant`.
 */
export function detectVolVariant(input: VolVariantDetectionInput): VolVariantId {
  return classifyVolVariant(input).variant;
}

/**
 * Returns `true` when the loaded archive variant is unrecognized and should run in
 * conservative mode per ROADMAP §4.5 (File Explorer & Research Tools active; unverified
 * 3D/DB auto-launch guarded).
 */
export function isConservativeVolVariant(variant: string): boolean {
  return variant === 'unknown' || !KNOWN_VOL_VARIANTS.some((spec) => spec.id === variant);
}

/**
 * Returns a human-readable label for a `VolInfo.variant` identifier.
 */
export function describeVolVariant(variant: string): string {
  const known = KNOWN_VOL_VARIANTS.find((spec) => spec.id === variant);
  if (known !== undefined) {
    return `${known.label} (${known.id}, ${known.confidence})`;
  }
  return 'Unrecognized variant (conservative mode)';
}
