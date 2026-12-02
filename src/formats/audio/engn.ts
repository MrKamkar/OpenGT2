/**
 * Pure parser and RPM crossfade math for GT2 `ENGN` (`engine/*.es`) engine sound banks.
 * Zero DOM, WebGL, or Web Audio dependencies (§1.3).
 *
 * Verified across all 2,747 `engine/*.es` files (14,258 entries, 951 autocorrelation pitch
 * measurements) in `local_assets/GT2.VOL` and cross-checked against community specs
 * (`GranTurismoENGNEditor`, PSX-SPX SPU pitch register).
 */

import { decodeSpuAdpcm, int16PcmToFloat32 } from './spuAdpcm';
import { SPU_ADPCM_BLOCK_BYTES, type DecodedSpuAdpcm, type SpuAdpcmLoopInfo } from './types';

/** ASCII magic `"ENGN"` as little-endian uint32 (`45 4E 47 4E`) (@evidence E3). */
export const ENGN_MAGIC_LE = 0x4e474e45;

/** Fixed `ENGN` container header size in bytes (`0x00..0x2F`) (@evidence E3). */
export const ENGN_HEADER_BYTES = 0x30;

/** Fixed byte size of each sample table entry (`tableOffset + i * 0x10`) (@evidence E3). */
export const ENGN_ENTRY_BYTES = 0x10;

/** PS1 SPU unity pitch register value (`0x1000` = `44,100 Hz`) (@evidence E3 — PSX-SPX & GT2.VOL). */
export const ENGN_SPU_UNITY_PITCH = 4096;

/** PS1 SPU base output sample rate in Hz corresponding to unity pitch `0x1000` (@evidence E3). */
export const ENGN_SPU_BASE_SAMPLE_RATE_HZ = 44100;

/** PS1 SPU 14-bit voice volume full-scale denominator (`0x4000`) (@evidence E3). */
export const ENGN_VOLUME_SCALE = 16384;

/** Upper RPM sentinel written to the final entry's `maxRpm` field (`0x7FFF`) (@evidence E3). */
export const ENGN_MAX_RPM_SENTINEL = 0x7fff;

/** Exact file size of GT2's unused-aspiration 2-entry stub `.es` bank (@evidence E3 — 1,026 files). */
export const ENGN_STUB_BYTE_LENGTH = 4080;

/** Default safe minimum RPM floor so `playbackRate` never hits zero or NaN at standstill. */
export const ENGN_DEFAULT_MIN_RPM_FLOOR = 550;

/** Default safe lower clamp on Web Audio `playbackRate`. */
export const ENGN_DEFAULT_MIN_PLAYBACK_RATE = 0.25;

/** Default safe upper clamp on Web Audio `playbackRate`. */
export const ENGN_DEFAULT_MAX_PLAYBACK_RATE = 4.0;

export type EngnErrorCode =
  | 'TruncatedHeader'
  | 'InvalidMagic'
  | 'EmptyBank'
  | 'InvalidTableBounds'
  | 'InvalidAdpcmBounds'
  | 'InvalidEntryOffset';

export class EngnError extends Error {
  readonly code: EngnErrorCode;

  constructor(code: EngnErrorCode, message: string) {
    super(message);
    this.name = 'EngnError';
    this.code = code;
  }
}

/** Single 16-byte sample entry from an `ENGN` sample table (@evidence E3). */
export interface EngnSampleEntry {
  readonly index: number;
  /** `+0x00` `uint16` LE: center/recording RPM at which the loop plays at `baseSampleRateHz` (@evidence E3). */
  readonly referenceRpm: number;
  /** `+0x02` `uint16` LE: lower RPM plateau bound (`0` on entry 0, equals `referenceRpm` on non-first) (@evidence E3). */
  readonly minRpm: number;
  /** `+0x04` `uint16` LE: upper RPM plateau bound (`0x7FFF` on last entry, equals `referenceRpm` on non-last) (@evidence E3). */
  readonly maxRpm: number;
  /** `+0x06` `uint16` LE: PS1 SPU 14-bit voice volume (`0..16384`) (@evidence E3). */
  readonly volumeRaw: number;
  /** Normalized linear voice gain (`volumeRaw / 16384`, clamped `[0, 1]`). */
  readonly volumeGain: number;
  /** `+0x08` `uint16` LE: PS1 SPU pitch word (`0x1000` = `44,100 Hz`) (@evidence E3). */
  readonly pitchRaw: number;
  /** Derived native sample rate in Hz: `(pitchRaw / 4096) * 44100` (@evidence E3). */
  readonly baseSampleRateHz: number;
  /** `+0x0A` `uint16` LE: padding word (observed `0` across 14,258/14,258 entries) (@evidence E3). */
  readonly pad_0x0a: number;
  /** `+0x0C` `uint32` LE: 16-byte-aligned offset relative to `adpcmOffset` (@evidence E3). */
  readonly adpcmRelOffset: number;
  /** `true` when `referenceRpm > 0`, `pitchRaw > 0`, and `volumeRaw > 0` (guards against malformed zeroed banks). */
  readonly valid: boolean;
}

/** Parsed header and sample table metadata of an `ENGN` bank (`engine/*.es`). */
export interface ParsedEngnBank {
  readonly byteLength: number;
  readonly headerSize: number;
  readonly adpcmSize: number;
  readonly adpcmOffset: number;
  readonly sampleCount: number;
  readonly tableOffset: number;
  /** `0x28` `uint32` LE: candidate master volume left (observed `127`) (@evidence E1). */
  readonly masterVolumeLeft: number;
  /** `0x2C` `uint32` LE: candidate master volume right (observed `127`) (@evidence E1). */
  readonly masterVolumeRight: number;
  readonly entries: readonly EngnSampleEntry[];
  /** `true` when this file matches GT2's 4,080 B 2-entry placeholder stub bank (@evidence E3). */
  readonly isStub: boolean;
  /** `true` when at least one entry has valid RPM, pitch, and volume values. */
  readonly hasValidEntries: boolean;
  readonly warnings: readonly string[];
}

/** Decoded `ENGN` sample entry paired with its decoded mono PCM and loop metadata. */
export interface DecodedEngnSample {
  readonly entry: EngnSampleEntry;
  readonly decoded: DecodedSpuAdpcm;
}

/** Fully decoded `ENGN` bank containing parsed metadata and decoded SPU-ADPCM sub-streams. */
export interface DecodedEngnBank {
  readonly bank: ParsedEngnBank;
  readonly samples: readonly DecodedEngnSample[];
}

/**
 * Worker-transferable representation of a decoded `ENGN` bank (`Float32Array` PCM buffers
 * can be moved via `Transferable` without copying on the main thread).
 */
export interface SerializedEngnSample {
  readonly entry: EngnSampleEntry;
  readonly pcm: Float32Array;
  readonly sampleRate: number;
  readonly loop: SpuAdpcmLoopInfo;
}

export interface SerializedEngnBank {
  readonly bank: ParsedEngnBank;
  readonly samples: readonly SerializedEngnSample[];
}

export interface EngnDecodeOptions {
  /** Enable steady-state second-pass loop IIR settle (default `true` for click-free loops). */
  readonly settleLoopState?: boolean;
}

export interface EngnLayerMixOptions {
  /** Minimum RPM floor used when computing playback rate (default `550`). */
  readonly minRpmFloor?: number;
  /** Lower clamp on `playbackRate` (default `0.25`). */
  readonly minPlaybackRate?: number;
  /** Upper clamp on `playbackRate` (default `4.0`). */
  readonly maxPlaybackRate?: number;
  /** Use equal-power `cos/sin` crossfade weights (default `true`) vs linear `(1-t, t)`. */
  readonly equalPower?: boolean;
}

/** Per-entry mixing parameters evaluated for a single engine RPM value. */
export interface EngnLayerWeight {
  readonly entryIndex: number;
  /** Crossfade weight in `[0, 1]`. */
  readonly weight: number;
  /** Combined linear gain `weight * entry.volumeGain`. */
  readonly gain: number;
  /** Safe clamped Web Audio `playbackRate` relative to the entry's `baseSampleRateHz`. */
  readonly playbackRate: number;
}

/**
 * Converts a GT2 PS1 SPU pitch register word (`+0x08`) to native sample rate in Hz:
 * `(pitchRaw / 4096) * 44100` (@evidence E3).
 */
export function computeEngnBaseSampleRateHz(pitchRaw: number): number {
  if (!Number.isFinite(pitchRaw) || pitchRaw <= 0) {
    return 0;
  }
  return (pitchRaw / ENGN_SPU_UNITY_PITCH) * ENGN_SPU_BASE_SAMPLE_RATE_HZ;
}

/**
 * Formats a numeric `CarEngineData[+0x0A]` engine sound ID into its 5-digit zero-padded stem
 * (e.g. `41` -> `"00041"`) (@evidence E3).
 */
export function formatEngineSoundId(soundId: number): string {
  const safe = Number.isFinite(soundId) && soundId >= 0 ? Math.trunc(soundId) : 0;
  return String(safe).padStart(5, '0');
}

function isStubBank(byteLength: number, entries: readonly EngnSampleEntry[]): boolean {
  if (byteLength !== ENGN_STUB_BYTE_LENGTH || entries.length !== 2) {
    return false;
  }
  const e0 = entries[0];
  const e1 = entries[1];
  if (e0 === undefined || e1 === undefined) {
    return false;
  }
  return (
    e0.referenceRpm === 2800 &&
    e1.referenceRpm === 5000 &&
    e0.adpcmRelOffset === 0 &&
    e1.adpcmRelOffset === 0 &&
    e1.pitchRaw === ENGN_SPU_UNITY_PITCH
  );
}

/**
 * Parses the fixed 48-byte `ENGN` header and 16-byte sample entry table without decoding ADPCM.
 */
export function parseEngnHeaderAndTable(bytes: Uint8Array): ParsedEngnBank {
  if (bytes.byteLength < ENGN_HEADER_BYTES) {
    throw new EngnError(
      'TruncatedHeader',
      `ENGN buffer length ${String(bytes.byteLength)} is shorter than 48-byte header`,
    );
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0x00, true);
  if (magic !== ENGN_MAGIC_LE) {
    throw new EngnError(
      'InvalidMagic',
      `Expected ENGN magic 0x4E474E45, received 0x${magic.toString(16).padStart(8, '0')}`,
    );
  }

  const headerSize = dv.getUint32(0x08, true);
  const adpcmSize = dv.getUint32(0x10, true);
  const adpcmOffset = dv.getUint32(0x14, true);
  const sampleCount = dv.getUint32(0x18, true);
  const tableOffset = dv.getUint32(0x1c, true);
  const masterVolumeLeft = dv.getUint32(0x28, true);
  const masterVolumeRight = dv.getUint32(0x2c, true);

  if (sampleCount === 0) {
    throw new EngnError('EmptyBank', 'ENGN bank contains zero sample entries');
  }

  const tableEnd = tableOffset + sampleCount * ENGN_ENTRY_BYTES;
  if (tableOffset < ENGN_HEADER_BYTES || tableEnd > bytes.byteLength || tableEnd > adpcmOffset) {
    throw new EngnError(
      'InvalidTableBounds',
      `ENGN sample table [${String(tableOffset)}, ${String(tableEnd)}) exceeds header/ADPCM offset ${String(adpcmOffset)}`,
    );
  }

  if (
    adpcmOffset < tableEnd ||
    adpcmSize === 0 ||
    adpcmSize % SPU_ADPCM_BLOCK_BYTES !== 0 ||
    adpcmOffset + adpcmSize > bytes.byteLength
  ) {
    throw new EngnError(
      'InvalidAdpcmBounds',
      `ENGN ADPCM payload [${String(adpcmOffset)}, ${String(adpcmOffset + adpcmSize)}) is invalid for buffer length ${String(bytes.byteLength)}`,
    );
  }

  const warnings: string[] = [];
  if (headerSize !== adpcmOffset) {
    warnings.push(
      `ENGN headerSize (${String(headerSize)}) differs from adpcmOffset (${String(adpcmOffset)})`,
    );
  }
  if (adpcmOffset + adpcmSize < bytes.byteLength) {
    warnings.push(
      `ENGN buffer contains ${String(bytes.byteLength - (adpcmOffset + adpcmSize))} trailing bytes after ADPCM payload`,
    );
  }

  const entries: EngnSampleEntry[] = [];
  let validCount = 0;

  for (let i = 0; i < sampleCount; i += 1) {
    const off = tableOffset + i * ENGN_ENTRY_BYTES;
    const referenceRpm = dv.getUint16(off + 0x00, true);
    const minRpm = dv.getUint16(off + 0x02, true);
    const maxRpm = dv.getUint16(off + 0x04, true);
    const volumeRaw = dv.getUint16(off + 0x06, true);
    const pitchRaw = dv.getUint16(off + 0x08, true);
    const pad_0x0a = dv.getUint16(off + 0x0a, true);
    const adpcmRelOffset = dv.getUint32(off + 0x0c, true);

    if (adpcmRelOffset % SPU_ADPCM_BLOCK_BYTES !== 0 || adpcmRelOffset >= adpcmSize) {
      throw new EngnError(
        'InvalidEntryOffset',
        `ENGN entry ${String(i)} adpcmRelOffset ${String(adpcmRelOffset)} is misaligned or out of bounds (${String(adpcmSize)})`,
      );
    }

    const baseSampleRateHz = computeEngnBaseSampleRateHz(pitchRaw);
    const volumeGain = Math.min(1, Math.max(0, volumeRaw / ENGN_VOLUME_SCALE));
    const valid = referenceRpm > 0 && pitchRaw > 0 && volumeRaw > 0;
    if (valid) {
      validCount += 1;
    }

    entries.push({
      index: i,
      referenceRpm,
      minRpm,
      maxRpm,
      volumeRaw,
      volumeGain,
      pitchRaw,
      baseSampleRateHz,
      pad_0x0a,
      adpcmRelOffset,
      valid,
    });
  }

  if (validCount === 0) {
    warnings.push('ENGN bank has zero entries with positive RPM, pitch, and volume');
  } else if (validCount < sampleCount) {
    warnings.push(
      `ENGN bank contains ${String(sampleCount - validCount)} zeroed/invalid sample entries`,
    );
  }

  const stub = isStubBank(bytes.byteLength, entries);
  if (stub) {
    warnings.push('ENGN bank matches GT2 4,080 B unused-aspiration stub tone');
  }

  return {
    byteLength: bytes.byteLength,
    headerSize,
    adpcmSize,
    adpcmOffset,
    sampleCount,
    tableOffset,
    masterVolumeLeft,
    masterVolumeRight,
    entries,
    isStub: stub,
    hasValidEntries: validCount > 0,
    warnings,
  };
}

/**
 * Parses an `ENGN` bank and decodes all unique SPU-ADPCM sub-streams into mono 16-bit PCM.
 * Deduplicates shared `adpcmRelOffset` values and stops strictly on each stream's end flag (`0x01`),
 * handling non-monotonic entry offset order cleanly.
 */
export function decodeEngnBank(
  bytes: Uint8Array,
  options: EngnDecodeOptions = {},
): DecodedEngnBank {
  const bank = parseEngnHeaderAndTable(bytes);
  const settleLoopState = options.settleLoopState ?? true;

  const decodedByRelOffset = new Map<number, DecodedSpuAdpcm>();
  const samples: DecodedEngnSample[] = [];

  for (const entry of bank.entries) {
    let decoded = decodedByRelOffset.get(entry.adpcmRelOffset);
    if (decoded === undefined) {
      const startOffset = bank.adpcmOffset + entry.adpcmRelOffset;
      const maxLen = bank.adpcmOffset + bank.adpcmSize - startOffset;
      decoded = decodeSpuAdpcm(bytes, {
        byteOffset: startOffset,
        byteLength: maxLen,
        stopOnEndFlag: true,
        settleLoopState,
      });
      decodedByRelOffset.set(entry.adpcmRelOffset, decoded);
    }
    samples.push({ entry, decoded });
  }

  return { bank, samples };
}

/**
 * Decodes an `ENGN` bank directly into worker-transferable `Float32Array` PCM buffers.
 */
export function decodeEngnBankToFloat32(
  bytes: Uint8Array,
  options: EngnDecodeOptions = {},
): SerializedEngnBank {
  const decodedBank = decodeEngnBank(bytes, options);
  const floatByRelOffset = new Map<number, Float32Array>();
  const samples: SerializedEngnSample[] = [];

  for (const sample of decodedBank.samples) {
    let pcm = floatByRelOffset.get(sample.entry.adpcmRelOffset);
    if (pcm === undefined) {
      pcm = int16PcmToFloat32(sample.decoded.samples);
      floatByRelOffset.set(sample.entry.adpcmRelOffset, pcm);
    }
    const sampleRate =
      sample.entry.baseSampleRateHz > 0
        ? sample.entry.baseSampleRateHz
        : ENGN_SPU_BASE_SAMPLE_RATE_HZ;
    samples.push({
      entry: sample.entry,
      pcm,
      sampleRate,
      loop: sample.decoded.loop,
    });
  }

  return {
    bank: decodedBank.bank,
    samples,
  };
}

function clampRate(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
}

/**
 * Evaluates per-entry crossfade weights, linear gains, and safe clamped `playbackRate` values
 * for a given `rpm` across an `ENGN` bank's sample table (@evidence E3).
 *
 * Returns one `EngnLayerWeight` per entry in `entries` (matching `entries[i].index`), with at most
 * two adjacent valid entries receiving non-zero weights simultaneously.
 */
export function computeEngnLayerMix(
  entries: readonly EngnSampleEntry[],
  rpm: number,
  options: EngnLayerMixOptions = {},
): readonly EngnLayerWeight[] {
  const minRpmFloor = options.minRpmFloor ?? ENGN_DEFAULT_MIN_RPM_FLOOR;
  const minPlaybackRate = options.minPlaybackRate ?? ENGN_DEFAULT_MIN_PLAYBACK_RATE;
  const maxPlaybackRate = options.maxPlaybackRate ?? ENGN_DEFAULT_MAX_PLAYBACK_RATE;
  const equalPower = options.equalPower ?? true;

  const safeRpm =
    Number.isFinite(rpm) && rpm > minRpmFloor ? rpm : Math.max(1, minRpmFloor);

  const weights = new Float64Array(entries.length);
  const validIndices: number[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry !== undefined && entry.valid) {
      validIndices.push(i);
    }
  }

  // Sort valid indices by ascending referenceRpm so crossfades remain well-defined even on unsorted inputs.
  validIndices.sort((a, b) => (entries[a]?.referenceRpm ?? 0) - (entries[b]?.referenceRpm ?? 0));

  if (validIndices.length === 1) {
    const only = validIndices[0]!;
    weights[only] = 1;
  } else if (validIndices.length > 1) {
    const firstIdx = validIndices[0]!;
    const lastIdx = validIndices[validIndices.length - 1]!;
    const firstEntry = entries[firstIdx]!;
    const lastEntry = entries[lastIdx]!;

    if (safeRpm <= firstEntry.maxRpm) {
      weights[firstIdx] = 1;
    } else if (safeRpm >= lastEntry.minRpm) {
      weights[lastIdx] = 1;
    } else {
      let matched = false;
      for (let k = 0; k < validIndices.length; k += 1) {
        const currIdx = validIndices[k]!;
        const curr = entries[currIdx]!;
        if (safeRpm >= curr.minRpm && safeRpm <= curr.maxRpm) {
          weights[currIdx] = 1;
          matched = true;
          break;
        }
        if (k + 1 < validIndices.length) {
          const nextIdx = validIndices[k + 1]!;
          const next = entries[nextIdx]!;
          if (safeRpm > curr.maxRpm && safeRpm < next.minRpm) {
            const span = next.minRpm - curr.maxRpm;
            const t = span > 0 ? Math.min(1, Math.max(0, (safeRpm - curr.maxRpm) / span)) : 0.5;
            if (equalPower) {
              weights[currIdx] = Math.cos(t * Math.PI * 0.5);
              weights[nextIdx] = Math.sin(t * Math.PI * 0.5);
            } else {
              weights[currIdx] = 1 - t;
              weights[nextIdx] = t;
            }
            matched = true;
            break;
          }
        }
      }
      if (!matched) {
        weights[lastIdx] = 1;
      }
    }
  }

  const result: EngnLayerWeight[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const weight = weights[i] ?? 0;
    const rawRate = entry.valid && entry.referenceRpm > 0 ? safeRpm / entry.referenceRpm : 1;
    const playbackRate = clampRate(rawRate, minPlaybackRate, maxPlaybackRate);
    result.push({
      entryIndex: entry.index,
      weight,
      gain: weight * entry.volumeGain,
      playbackRate,
    });
  }

  return result;
}
