/**
 * Pure data structures and hardware constants for PS1 SPU-ADPCM (VAG) audio decoding.
 * Zero DOM, WebGL, or Web Audio dependencies (§1.3).
 */

/** Fixed byte size of a single PS1 SPU-ADPCM block (@evidence E3 — PSX-SPX & GT2.VOL). */
export const SPU_ADPCM_BLOCK_BYTES = 16;

/** Number of 4-bit payload bytes per 16 B SPU-ADPCM block (@evidence E3). */
export const SPU_ADPCM_PAYLOAD_BYTES_PER_BLOCK = 14;

/** Number of decoded 16-bit mono PCM samples produced per 16 B block (@evidence E3). */
export const SPU_ADPCM_SAMPLES_PER_BLOCK = 28;

/** Highest valid PS1 SPU-ADPCM predictor filter index (0..4) (@evidence E3). */
export const SPU_ADPCM_MAX_FILTER = 4;

/** Highest nominal shift count (0..12) before PS1 hardware clamps to 9 (@evidence E3). */
export const SPU_ADPCM_MAX_VALID_SHIFT = 12;

/**
 * Hardware fallback shift value applied by the PS1 SPU when raw shift is 13..15
 * (@evidence E2 — PSX-SPX SPU ADPCM specification).
 */
export const SPU_ADPCM_OVERFLOW_SHIFT_FALLBACK = 9;

/** Block flag bit 0: end of sample stream (@evidence E3). */
export const SPU_ADPCM_FLAG_END = 0x01;

/** Block flag bit 1: loop/repeat enabled when combined with end flag (@evidence E3). */
export const SPU_ADPCM_FLAG_LOOP_REPEAT = 0x02;

/** Block flag bit 2: marks this block as the loop repeat start point (@evidence E3). */
export const SPU_ADPCM_FLAG_LOOP_START = 0x04;

/** Minimum signed 16-bit PCM sample value (@evidence E2). */
export const PCM_INT16_MIN = -32768;

/** Maximum signed 16-bit PCM sample value (@evidence E2). */
export const PCM_INT16_MAX = 32767;

/** Divisor mapping signed 16-bit PCM [-32768, 32767] to float32 [-1.0, +1.0) (@evidence E2). */
export const PCM_INT16_TO_FLOAT_SCALE = 32768;

/**
 * Fixed-point (denominator 64) PS1 SPU-ADPCM predictor filter coefficients `(f0, f1)`
 * for filters 0..4 (@evidence E3 — PSX-SPX / ROADMAP Appendix B.6 & GT2.VOL).
 */
export const SPU_ADPCM_FILTER_COEFFS: readonly (readonly [number, number])[] = [
  [0, 0],
  [60, 0],
  [115, -52],
  [98, -55],
  [122, -60],
];

export type SpuAdpcmErrorCode = 'InvalidFilter' | 'TruncatedBlock' | 'InvalidRange';

export class SpuAdpcmError extends Error {
  readonly code: SpuAdpcmErrorCode;

  constructor(code: SpuAdpcmErrorCode, message: string) {
    super(message);
    this.name = 'SpuAdpcmError';
    this.code = code;
  }
}

/** Mutable IIR predictor history carried across consecutive SPU-ADPCM samples. */
export interface SpuAdpcmDecoderState {
  old: number;
  older: number;
}

/** Decoded metadata from bytes 0..1 of a single 16-byte SPU-ADPCM block. */
export interface SpuAdpcmBlockHeader {
  readonly shift: number;
  readonly effectiveShift: number;
  readonly filter: number;
  readonly flags: number;
  readonly isEnd: boolean;
  readonly isLoopRepeat: boolean;
  readonly isLoopStart: boolean;
}

/** Block-aligned (28-sample) loop point metadata extracted from SPU-ADPCM block flags. */
export interface SpuAdpcmLoopInfo {
  readonly hasLoop: boolean;
  readonly loopStartBlock: number | null;
  readonly loopEndBlock: number | null;
  readonly loopStartSample: number | null;
  readonly loopEndSample: number | null;
}

/** Configuration options for `decodeSpuAdpcm`. */
export interface SpuAdpcmDecodeOptions {
  /** Starting byte offset within the input buffer (default `0`). */
  readonly byteOffset?: number;
  /** Maximum number of bytes to read from `byteOffset` (default `bytes.byteLength - byteOffset`). */
  readonly byteLength?: number;
  /**
   * Stop immediately after decoding the first block with bit 0 (`0x01`) set (default `true`).
   * Prevents one-shot streams from bleeding into trailing PS1 SDK `00 07 77...` sentinel blocks
   * or adjacent sub-streams inside `ENGN`/`INST` banks.
   */
  readonly stopOnEndFlag?: boolean;
  /**
   * When `true` (default), throw `SpuAdpcmError('InvalidFilter')` if filter index > 4.
   * When `false`, fall back to filter 0 `(0, 0)`.
   */
  readonly strictFilter?: boolean;
  /**
   * When `true` and the decoded stream has a valid loop (`hasLoop === true`), perform a second-pass
   * decode over `[loopStartBlock .. loopEndBlock - 1]` seeded with the `(old, older)` IIR state
   * from the end of `loopEndBlock - 1`. Matches PS1 SPU hardware steady-state loop wrap-around
   * for click-free static `AudioBuffer` looping (default `false` for bit-exact single-pass output).
   */
  readonly settleLoopState?: boolean;
  /** Optional initial IIR predictor history (default `{ old: 0, older: 0 }`). */
  readonly initialState?: Readonly<SpuAdpcmDecoderState>;
}

/** Complete output of decoding an SPU-ADPCM stream into mono signed 16-bit PCM. */
export interface DecodedSpuAdpcm {
  readonly samples: Int16Array;
  readonly blockCount: number;
  readonly bytesConsumed: number;
  readonly endedByFlag: boolean;
  readonly loop: SpuAdpcmLoopInfo;
  readonly finalState: SpuAdpcmDecoderState;
}
