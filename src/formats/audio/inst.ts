/**
 * Pure parser and structural bank classifier for GT2 `INST` (`sound/*.ins`) instrument/SFX banks.
 * Zero DOM, WebGL, or Web Audio dependencies (§1.3).
 *
 * Verified across all 5 `sound/*.ins` files (319 tones, 62 programs, 51,948 SPU-ADPCM blocks)
 * in `local_assets/GT2.VOL`.
 */

import { decodeSpuAdpcm, int16PcmToFloat32 } from './spuAdpcm';
import { SPU_ADPCM_BLOCK_BYTES, type DecodedSpuAdpcm, type SpuAdpcmLoopInfo } from './types';

/** ASCII magic `"INST"` as little-endian uint32 (`49 4E 53 54`) (@evidence E3). */
export const INST_MAGIC_LE = 0x54534e49;

/** Fixed `INST` container header size in bytes (`0x00..0x27`) (@evidence E3). */
export const INST_HEADER_BYTES = 0x28;

/** Fixed byte size of each tone record (`toneTableOffset + i * 20`) (@evidence E3). */
export const INST_TONE_ENTRY_BYTES = 20;

/** Byte-address multiplier for PS1 SPU-RAM-style tone offsets (`+0x00 * 8`) (@evidence E3). */
export const INST_ADPCM_OFFSET_SCALE = 8;

/** PS1 SPU 14-bit voice volume full-scale denominator (`0x4000`) (@evidence E3). */
export const INST_VOLUME_SCALE = 16384;

/** Center MIDI/PS1 pan value (`0` = hard left, `64` = center, `127` = hard right) (@evidence E3). */
export const INST_PAN_CENTER = 64;

/** Base PS1 SPU sample rate in Hz at unity pitch (`note === centerNote`) (@evidence E2/E3). */
export const INST_SPU_BASE_SAMPLE_RATE_HZ = 44100;

/** Lower safe Web Audio sample rate clamp (Hz) for extreme key/centerNote deltas. */
export const INST_MIN_SAFE_SAMPLE_RATE_HZ = 3000;

/** Upper safe Web Audio sample rate clamp (Hz). */
export const INST_MAX_SAFE_SAMPLE_RATE_HZ = 96000;

export type InstErrorCode =
  | 'TruncatedHeader'
  | 'InvalidMagic'
  | 'EmptyBank'
  | 'InvalidToneTableBounds'
  | 'InvalidProgramTableBounds'
  | 'InvalidAdpcmBounds'
  | 'InvalidToneOffset'
  | 'InvalidProgramToneIndex';

export class InstError extends Error {
  readonly code: InstErrorCode;

  constructor(code: InstErrorCode, message: string) {
    super(message);
    this.name = 'InstError';
    this.code = code;
  }
}

/** Single 20-byte tone entry from an `INST` tone table (`toneTableOffset + i * 20`). */
export interface InstToneRecord {
  readonly index: number;
  /** `+0x00` `uint16` LE: SPU-RAM 8-byte-scaled ADPCM offset (@evidence E3). */
  readonly adpcmOffsetDiv8: number;
  /** Byte offset relative to `adpcmOffset` (`adpcmOffsetDiv8 * 8`, 16 B-aligned) (@evidence E3). */
  readonly adpcmRelOffset: number;
  /** `+0x02` `uint16` LE: PS1 SPU 14-bit voice volume (`0..16384`) (@evidence E3). */
  readonly volumeRaw: number;
  /** Normalized linear voice gain (`volumeRaw / 16384`, clamped `[0, 1]`). */
  readonly volumeGain: number;
  /** `+0x04` `uint8`: fractional semitone detune (`fineTune / 256` semitones) (@evidence E2). */
  readonly fineTune: number;
  /** `+0x05` `uint8`: MIDI root note played at `44,100 Hz` unity pitch (@evidence E2). */
  readonly centerNote: number;
  /** `+0x06` `uint16` LE: `0` on 193/193 looping tones; `> 0` on 126/126 one-shots (@evidence E3). */
  readonly oneshotDurationTicks: number;
  /** `true` when `oneshotDurationTicks === 0` (exact 319/319 match with ADPCM loop flags) (@evidence E3). */
  readonly isLoopingByMetadata: boolean;
  /** `+0x08` `uint8`: observed `0` across 319/319 tones (@evidence E3). */
  readonly pad_0x08: number;
  /** `+0x09` `uint8`: stereo pan (`0` left .. `64` center .. `127` right) (@evidence E3). */
  readonly pan: number;
  /** Normalized stereo pan in `[-1, +1]` (`0` = center). */
  readonly panNormalized: number;
  /** `+0x0A` `uint8`: reverb send flag (`0` or `1`) (@evidence E2/E3). */
  readonly reverbFlag: number;
  /** `+0x0B` `uint8`: observed `0` across 319/319 tones (@evidence E3). */
  readonly pad_0x0b: number;
  /** `+0x0C` `uint8`: MIDI low key bound (`<= noteMax`) (@evidence E3). */
  readonly noteMin: number;
  /** `+0x0D` `uint8`: MIDI high key bound (`>= noteMin`) (@evidence E3). */
  readonly noteMax: number;
  /** `+0x0E` `uint8`: upward pitch-bend range in semitones (@evidence E1/E2). */
  readonly pitchBendUp: number;
  /** `+0x0F` `uint8`: downward pitch-bend range in semitones (@evidence E1/E2). */
  readonly pitchBendDown: number;
  /** `+0x10` `uint16` LE: PS1 SPU hardware ADSR lower 16-bit register (@evidence E2). */
  readonly adsr1: number;
  /** `+0x12` `uint16` LE: PS1 SPU hardware ADSR upper 16-bit register (@evidence E2). */
  readonly adsr2: number;
  /** Native playback sample rate in Hz when triggered at `noteMin` (@evidence E2/E3). */
  readonly nativeSampleRateHz: number;
}

/** Variable-length program entry mapping a program index to its tone indices (@evidence E3). */
export interface InstProgramRecord {
  readonly index: number;
  readonly byteOffset: number;
  readonly toneRefCount: number;
  /** Raw bytes `+0x01..+0x03` of the program header (`[vol?, pitch/flags?, pan?]`) (@evidence E1). */
  readonly headerBytes: readonly [number, number, number];
  readonly toneIndices: readonly number[];
}

/** Structural role classification of a GT2 `INST` bank (zero hardcoded proprietary filenames). */
export type InstBankKind =
  | 'menu-sfx'
  | 'race-sfx'
  | 'secondary-sfx'
  | 'music-instruments'
  | 'unknown';

/** Parsed header, tone table, and program table of an `INST` bank (`sound/*.ins`). */
export interface ParsedInstBank {
  readonly byteLength: number;
  readonly headerSize: number;
  readonly adpcmSize: number;
  readonly adpcmOffset: number;
  readonly toneCount: number;
  readonly toneTableOffset: number;
  readonly programCount: number;
  readonly programTableOffset: number;
  readonly tones: readonly InstToneRecord[];
  readonly programs: readonly InstProgramRecord[];
  readonly singleKeyToneCount: number;
  readonly rangeKeyToneCount: number;
  readonly kind: InstBankKind;
  readonly warnings: readonly string[];
}

/** Decoded `INST` tone paired with its mono 16-bit PCM and SPU-ADPCM loop metadata. */
export interface DecodedInstTone {
  readonly tone: InstToneRecord;
  readonly decoded: DecodedSpuAdpcm;
}

export interface DecodedInstBank {
  readonly bank: ParsedInstBank;
  readonly tones: readonly DecodedInstTone[];
}

/** Worker-transferable representation of a decoded `INST` bank (`Float32Array` PCM buffers). */
export interface SerializedInstTone {
  readonly tone: InstToneRecord;
  readonly pcm: Float32Array;
  readonly sampleRate: number;
  readonly loop: SpuAdpcmLoopInfo;
}

export interface SerializedInstBank {
  readonly bank: ParsedInstBank;
  readonly tones: readonly SerializedInstTone[];
}

export interface InstDecodeOptions {
  /** Enable steady-state second-pass loop IIR settle for looping tones (default `true`). */
  readonly settleLoopState?: boolean;
}

/**
 * Computes the PS1 SPU native playback sample rate (Hz) when triggering `midiNote`
 * against a tone's `centerNote` + `fineTune / 256` root pitch (@evidence E2/E3).
 */
export function computeInstToneSampleRateHz(
  midiNote: number,
  centerNote: number,
  fineTune: number,
): number {
  const semitoneDelta = midiNote - (centerNote + fineTune / 256);
  const raw = INST_SPU_BASE_SAMPLE_RATE_HZ * Math.pow(2, semitoneDelta / 12);
  if (!Number.isFinite(raw) || raw <= 0) {
    return INST_SPU_BASE_SAMPLE_RATE_HZ;
  }
  return Math.min(INST_MAX_SAFE_SAMPLE_RATE_HZ, Math.max(INST_MIN_SAFE_SAMPLE_RATE_HZ, raw));
}

/**
 * Structurally classifies a parsed `INST` bank without relying on proprietary filenames:
 * - Multi-keyzone melodic banks (`rangeKeyToneCount > 0`): `'music-instruments'`.
 * - Single-key 1-program one-shot bank: `'menu-sfx'`.
 * - Single-key 2-program bank with Program 0 one-shots & Program 1 loops: `'race-sfx'`.
 * - Other single-key multi-program SFX banks (e.g., 4 programs): `'secondary-sfx'`.
 */
export function classifyInstBankKind(
  tones: readonly InstToneRecord[],
  programs: readonly InstProgramRecord[],
): InstBankKind {
  let rangeKeyCount = 0;
  for (const t of tones) {
    if (t.noteMin !== t.noteMax) {
      rangeKeyCount += 1;
    }
  }
  if (rangeKeyCount > 0) {
    return 'music-instruments';
  }
  if (programs.length === 1 && tones.length > 0 && tones.every((t) => !t.isLoopingByMetadata)) {
    return 'menu-sfx';
  }
  if (programs.length === 2) {
    const p0 = programs[0];
    const p1 = programs[1];
    if (
      p0 !== undefined &&
      p1 !== undefined &&
      p0.toneIndices.length > 0 &&
      p1.toneIndices.length > 0 &&
      p0.toneIndices.every((idx) => tones[idx]?.isLoopingByMetadata === false) &&
      p1.toneIndices.every((idx) => tones[idx]?.isLoopingByMetadata === true)
    ) {
      return 'race-sfx';
    }
  }
  if (programs.length > 1 && tones.length > 0) {
    return 'secondary-sfx';
  }
  return 'unknown';
}

/**
 * Parses the fixed 40-byte `INST` header, 20-byte tone table, and variable-length program table
 * without decoding SPU-ADPCM payloads.
 */
export function parseInstHeaderAndTables(bytes: Uint8Array): ParsedInstBank {
  if (bytes.byteLength < INST_HEADER_BYTES) {
    throw new InstError(
      'TruncatedHeader',
      `INST buffer length ${String(bytes.byteLength)} is shorter than 40-byte header`,
    );
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0x00, true);
  if (magic !== INST_MAGIC_LE) {
    throw new InstError(
      'InvalidMagic',
      `Expected INST magic 0x54534E49, received 0x${magic.toString(16).padStart(8, '0')}`,
    );
  }

  const headerSize = dv.getUint32(0x08, true);
  const adpcmSize = dv.getUint32(0x10, true);
  const adpcmOffset = dv.getUint32(0x14, true);
  const toneCount = dv.getUint32(0x18, true);
  const toneTableOffset = dv.getUint32(0x1c, true);
  const programCount = dv.getUint32(0x20, true);
  const programTableOffset = dv.getUint32(0x24, true);

  if (toneCount === 0 || programCount === 0) {
    throw new InstError(
      'EmptyBank',
      `INST bank must have positive toneCount (${String(toneCount)}) and programCount (${String(programCount)})`,
    );
  }

  const toneTableEnd = toneTableOffset + toneCount * INST_TONE_ENTRY_BYTES;
  if (
    toneTableOffset < INST_HEADER_BYTES ||
    toneTableEnd > bytes.byteLength ||
    toneTableEnd > adpcmOffset
  ) {
    throw new InstError(
      'InvalidToneTableBounds',
      `INST tone table [${String(toneTableOffset)}, ${String(toneTableEnd)}) exceeds ADPCM offset ${String(adpcmOffset)}`,
    );
  }

  const progPtrTableEnd = programTableOffset + programCount * 4;
  if (
    programTableOffset < toneTableEnd ||
    progPtrTableEnd > bytes.byteLength ||
    progPtrTableEnd > adpcmOffset
  ) {
    throw new InstError(
      'InvalidProgramTableBounds',
      `INST program pointer table [${String(programTableOffset)}, ${String(progPtrTableEnd)}) exceeds ADPCM offset ${String(adpcmOffset)}`,
    );
  }

  if (
    adpcmOffset < progPtrTableEnd ||
    adpcmSize === 0 ||
    adpcmSize % SPU_ADPCM_BLOCK_BYTES !== 0 ||
    adpcmOffset + adpcmSize > bytes.byteLength
  ) {
    throw new InstError(
      'InvalidAdpcmBounds',
      `INST ADPCM payload [${String(adpcmOffset)}, ${String(adpcmOffset + adpcmSize)}) is invalid for buffer length ${String(bytes.byteLength)}`,
    );
  }

  const warnings: string[] = [];
  if (headerSize !== adpcmOffset) {
    warnings.push(
      `INST headerSize (${String(headerSize)}) differs from adpcmOffset (${String(adpcmOffset)})`,
    );
  }

  const tones: InstToneRecord[] = [];
  let singleKeyToneCount = 0;
  let rangeKeyToneCount = 0;

  for (let i = 0; i < toneCount; i += 1) {
    const off = toneTableOffset + i * INST_TONE_ENTRY_BYTES;
    const adpcmOffsetDiv8 = dv.getUint16(off + 0x00, true);
    const adpcmRelOffset = adpcmOffsetDiv8 * INST_ADPCM_OFFSET_SCALE;

    if (adpcmRelOffset % SPU_ADPCM_BLOCK_BYTES !== 0 || adpcmRelOffset >= adpcmSize) {
      throw new InstError(
        'InvalidToneOffset',
        `INST tone ${String(i)} ADPCM offset ${String(adpcmRelOffset)} is misaligned or out of bounds (${String(adpcmSize)})`,
      );
    }

    const volumeRaw = dv.getUint16(off + 0x02, true);
    const fineTune = bytes[off + 0x04] ?? 0;
    const centerNote = bytes[off + 0x05] ?? 60;
    const oneshotDurationTicks = dv.getUint16(off + 0x06, true);
    const pad_0x08 = bytes[off + 0x08] ?? 0;
    const pan = bytes[off + 0x09] ?? INST_PAN_CENTER;
    const reverbFlag = bytes[off + 0x0a] ?? 0;
    const pad_0x0b = bytes[off + 0x0b] ?? 0;
    const noteMin = bytes[off + 0x0c] ?? 60;
    const noteMax = bytes[off + 0x0d] ?? 60;
    const pitchBendUp = bytes[off + 0x0e] ?? 0;
    const pitchBendDown = bytes[off + 0x0f] ?? 0;
    const adsr1 = dv.getUint16(off + 0x10, true);
    const adsr2 = dv.getUint16(off + 0x12, true);

    if (noteMin === noteMax) {
      singleKeyToneCount += 1;
    } else {
      rangeKeyToneCount += 1;
    }

    const volumeGain = Math.min(1, Math.max(0, volumeRaw / INST_VOLUME_SCALE));
    const panNormalized = Math.min(1, Math.max(-1, (pan - INST_PAN_CENTER) / INST_PAN_CENTER));
    const nativeSampleRateHz = computeInstToneSampleRateHz(noteMin, centerNote, fineTune);

    tones.push({
      index: i,
      adpcmOffsetDiv8,
      adpcmRelOffset,
      volumeRaw,
      volumeGain,
      fineTune,
      centerNote,
      oneshotDurationTicks,
      isLoopingByMetadata: oneshotDurationTicks === 0,
      pad_0x08,
      pan,
      panNormalized,
      reverbFlag,
      pad_0x0b,
      noteMin,
      noteMax,
      pitchBendUp,
      pitchBendDown,
      adsr1,
      adsr2,
      nativeSampleRateHz,
    });
  }

  const programs: InstProgramRecord[] = [];
  for (let p = 0; p < programCount; p += 1) {
    const pOff = dv.getUint32(programTableOffset + p * 4, true);
    if (pOff < progPtrTableEnd || pOff + 4 > adpcmOffset) {
      throw new InstError(
        'InvalidProgramTableBounds',
        `INST program ${String(p)} offset ${String(pOff)} is outside [${String(progPtrTableEnd)}, ${String(adpcmOffset)})`,
      );
    }

    const toneRefCount = bytes[pOff] ?? 0;
    const b1 = bytes[pOff + 1] ?? 0;
    const b2 = bytes[pOff + 2] ?? 0;
    const b3 = bytes[pOff + 3] ?? 0;

    if (pOff + 4 + toneRefCount > adpcmOffset) {
      throw new InstError(
        'InvalidProgramTableBounds',
        `INST program ${String(p)} tone reference list overflows ADPCM offset ${String(adpcmOffset)}`,
      );
    }

    const toneIndices: number[] = [];
    for (let j = 0; j < toneRefCount; j += 1) {
      const toneIdx = bytes[pOff + 4 + j] ?? 0;
      if (toneIdx >= toneCount) {
        throw new InstError(
          'InvalidProgramToneIndex',
          `INST program ${String(p)} references out-of-range tone index ${String(toneIdx)} (toneCount=${String(toneCount)})`,
        );
      }
      toneIndices.push(toneIdx);
    }

    programs.push({
      index: p,
      byteOffset: pOff,
      toneRefCount,
      headerBytes: [b1, b2, b3],
      toneIndices,
    });
  }

  const kind = classifyInstBankKind(tones, programs);

  return {
    byteLength: bytes.byteLength,
    headerSize,
    adpcmSize,
    adpcmOffset,
    toneCount,
    toneTableOffset,
    programCount,
    programTableOffset,
    tones,
    programs,
    singleKeyToneCount,
    rangeKeyToneCount,
    kind,
    warnings,
  };
}

/**
 * Parses an `INST` bank and decodes all unique SPU-ADPCM tone waveforms into mono 16-bit PCM.
 * Stops strictly at the first block with bit 0 (`0x01`) set so one-shot tones never bleed into
 * trailing PS1 SDK `00 07 77...` sentinel blocks or adjacent tones.
 */
export function decodeInstBank(
  bytes: Uint8Array,
  options: InstDecodeOptions = {},
): DecodedInstBank {
  const bank = parseInstHeaderAndTables(bytes);
  const settleLoopState = options.settleLoopState ?? true;

  const decodedByRelOffset = new Map<number, DecodedSpuAdpcm>();
  const tones: DecodedInstTone[] = [];

  for (const tone of bank.tones) {
    let decoded = decodedByRelOffset.get(tone.adpcmRelOffset);
    if (decoded === undefined) {
      const startOffset = bank.adpcmOffset + tone.adpcmRelOffset;
      const maxLen = bank.adpcmOffset + bank.adpcmSize - startOffset;
      decoded = decodeSpuAdpcm(bytes, {
        byteOffset: startOffset,
        byteLength: maxLen,
        stopOnEndFlag: true,
        settleLoopState,
      });
      decodedByRelOffset.set(tone.adpcmRelOffset, decoded);
    }
    tones.push({ tone, decoded });
  }

  return { bank, tones };
}

/**
 * Decodes an `INST` bank directly into worker-transferable `Float32Array` PCM buffers.
 */
export function decodeInstBankToFloat32(
  bytes: Uint8Array,
  options: InstDecodeOptions = {},
): SerializedInstBank {
  const decodedBank = decodeInstBank(bytes, options);
  const floatByRelOffset = new Map<number, Float32Array>();
  const tones: SerializedInstTone[] = [];

  for (const item of decodedBank.tones) {
    let pcm = floatByRelOffset.get(item.tone.adpcmRelOffset);
    if (pcm === undefined) {
      pcm = int16PcmToFloat32(item.decoded.samples);
      floatByRelOffset.set(item.tone.adpcmRelOffset, pcm);
    }
    tones.push({
      tone: item.tone,
      pcm,
      sampleRate: item.tone.nativeSampleRateHz,
      loop: item.decoded.loop,
    });
  }

  return {
    bank: decodedBank.bank,
    tones,
  };
}
