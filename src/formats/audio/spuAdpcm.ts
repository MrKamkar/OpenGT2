import {
  PCM_INT16_MAX,
  PCM_INT16_MIN,
  PCM_INT16_TO_FLOAT_SCALE,
  SPU_ADPCM_BLOCK_BYTES,
  SPU_ADPCM_FILTER_COEFFS,
  SPU_ADPCM_FLAG_END,
  SPU_ADPCM_FLAG_LOOP_REPEAT,
  SPU_ADPCM_FLAG_LOOP_START,
  SPU_ADPCM_MAX_FILTER,
  SPU_ADPCM_MAX_VALID_SHIFT,
  SPU_ADPCM_OVERFLOW_SHIFT_FALLBACK,
  SPU_ADPCM_PAYLOAD_BYTES_PER_BLOCK,
  SPU_ADPCM_SAMPLES_PER_BLOCK,
  SpuAdpcmError,
  type DecodedSpuAdpcm,
  type SpuAdpcmBlockHeader,
  type SpuAdpcmDecodeOptions,
  type SpuAdpcmDecoderState,
  type SpuAdpcmLoopInfo,
} from './types';

/**
 * Sign-extends a 4-bit unsigned nibble (`0..15`) to signed integer `[-8, +7]` (@evidence E3).
 */
export function signExtend4(nibble: number): number {
  const masked = nibble & 0x0f;
  return (masked & 0x08) !== 0 ? masked - 16 : masked;
}

/**
 * Clamps a numeric sample to signed 16-bit PCM range `[-32768, 32767]` (@evidence E3).
 */
export function clampInt16(value: number): number {
  if (value > PCM_INT16_MAX) {
    return PCM_INT16_MAX;
  }
  if (value < PCM_INT16_MIN) {
    return PCM_INT16_MIN;
  }
  return value | 0;
}

/**
 * Parses the 2-byte header (`shift | filter`, `flags`) of a 16-byte PS1 SPU-ADPCM block.
 *
 * Per PSX-SPX / ROADMAP Appendix B.6 (@evidence E2/E3):
 * - `shift = b0 & 0x0F`; hardware maps shifts `13..15` to `9`.
 * - `filter = (b0 >>> 4) & 0x07`; valid PS1 filters are `0..4`.
 * - `flags = b1`: bit 0 = end, bit 1 = loop repeat, bit 2 = loop start.
 */
export function parseSpuAdpcmBlockHeader(
  bytes: Uint8Array,
  offset: number,
  strictFilter = true,
): SpuAdpcmBlockHeader {
  if (offset < 0 || offset + SPU_ADPCM_BLOCK_BYTES > bytes.byteLength) {
    throw new SpuAdpcmError(
      'TruncatedBlock',
      `SPU-ADPCM block at offset ${String(offset)} exceeds buffer length ${String(bytes.byteLength)}`,
    );
  }

  const b0 = bytes[offset] ?? 0;
  const flags = bytes[offset + 1] ?? 0;
  const shift = b0 & 0x0f;
  const effectiveShift =
    shift > SPU_ADPCM_MAX_VALID_SHIFT ? SPU_ADPCM_OVERFLOW_SHIFT_FALLBACK : shift;
  const rawFilter = (b0 >>> 4) & 0x07;

  if (rawFilter > SPU_ADPCM_MAX_FILTER && strictFilter) {
    throw new SpuAdpcmError(
      'InvalidFilter',
      `Invalid PS1 SPU-ADPCM filter index ${String(rawFilter)} at offset ${String(offset)} (expected 0..4)`,
    );
  }

  const filter = rawFilter <= SPU_ADPCM_MAX_FILTER ? rawFilter : 0;

  return {
    shift,
    effectiveShift,
    filter,
    flags,
    isEnd: (flags & SPU_ADPCM_FLAG_END) !== 0,
    isLoopRepeat: (flags & SPU_ADPCM_FLAG_LOOP_REPEAT) !== 0,
    isLoopStart: (flags & SPU_ADPCM_FLAG_LOOP_START) !== 0,
  };
}

/**
 * Decodes a single 16-byte PS1 SPU-ADPCM block into 28 signed 16-bit PCM samples,
 * mutating `state` (`old`, `older`) in place (@evidence E3 — PSX-SPX / Appendix B.6 & GT2.VOL).
 *
 * Each payload byte unpacks low nibble first (`byte & 0x0F`), then high nibble (`(byte >>> 4) & 0x0F`).
 */
export function decodeSpuAdpcmBlock(
  bytes: Uint8Array,
  byteOffset: number,
  output: Int16Array,
  sampleOffset: number,
  state: SpuAdpcmDecoderState,
  strictFilter = true,
): SpuAdpcmBlockHeader {
  if (sampleOffset < 0 || sampleOffset + SPU_ADPCM_SAMPLES_PER_BLOCK > output.length) {
    throw new SpuAdpcmError(
      'InvalidRange',
      `Output slice [${String(sampleOffset)}, ${String(sampleOffset + SPU_ADPCM_SAMPLES_PER_BLOCK)}) exceeds Int16Array length ${String(output.length)}`,
    );
  }

  const header = parseSpuAdpcmBlockHeader(bytes, byteOffset, strictFilter);
  const coeffs = SPU_ADPCM_FILTER_COEFFS[header.filter] ?? [0, 0];
  const f0 = coeffs[0];
  const f1 = coeffs[1];
  const shift = header.effectiveShift;

  let old = state.old;
  let older = state.older;
  let outIndex = sampleOffset;

  for (let i = 0; i < SPU_ADPCM_PAYLOAD_BYTES_PER_BLOCK; i += 1) {
    const packed = bytes[byteOffset + 2 + i] ?? 0;

    // PS1 SPU unpacks low nibble first, then high nibble (@evidence E3).
    const lowShifted = (signExtend4(packed & 0x0f) << 12) >> shift;
    const lowSample = clampInt16(lowShifted + ((old * f0 + older * f1 + 32) >> 6));
    output[outIndex] = lowSample;
    outIndex += 1;
    older = old;
    old = lowSample;

    const highShifted = (signExtend4(packed >>> 4) << 12) >> shift;
    const highSample = clampInt16(highShifted + ((old * f0 + older * f1 + 32) >> 6));
    output[outIndex] = highSample;
    outIndex += 1;
    older = old;
    old = highSample;
  }

  state.old = old;
  state.older = older;
  return header;
}

/**
 * Decodes a sequence of headerless 16-byte PS1 SPU-ADPCM blocks into mono signed 16-bit PCM.
 *
 * By default (`stopOnEndFlag = true`), decoding stops cleanly after the first block with bit 0
 * (`0x01`) set so one-shot `INST` streams never bleed into trailing `00 07 77...` sentinel blocks
 * or adjacent sub-streams inside `ENGN`/`INST` banks (@evidence E3).
 */
export function decodeSpuAdpcm(
  bytes: Uint8Array,
  options: SpuAdpcmDecodeOptions = {},
): DecodedSpuAdpcm {
  const byteOffset = options.byteOffset ?? 0;
  const byteLength = options.byteLength ?? bytes.byteLength - byteOffset;
  const stopOnEndFlag = options.stopOnEndFlag ?? true;
  const strictFilter = options.strictFilter ?? true;
  const settleLoopState = options.settleLoopState ?? false;

  if (
    !Number.isInteger(byteOffset) ||
    !Number.isInteger(byteLength) ||
    byteOffset < 0 ||
    byteLength < 0 ||
    byteOffset + byteLength > bytes.byteLength
  ) {
    throw new SpuAdpcmError(
      'InvalidRange',
      `Invalid decode range [${String(byteOffset)}, ${String(byteOffset + byteLength)}) for buffer of length ${String(bytes.byteLength)}`,
    );
  }

  const initialOld = clampInt16(options.initialState?.old ?? 0);
  const initialOlder = clampInt16(options.initialState?.older ?? 0);

  if (byteLength === 0) {
    return {
      samples: new Int16Array(0),
      blockCount: 0,
      bytesConsumed: 0,
      endedByFlag: false,
      loop: {
        hasLoop: false,
        loopStartBlock: null,
        loopEndBlock: null,
        loopStartSample: null,
        loopEndSample: null,
      },
      finalState: { old: initialOld, older: initialOlder },
    };
  }

  const maxCompleteBlocks = Math.floor(byteLength / SPU_ADPCM_BLOCK_BYTES);
  const hasTrailingBytes = byteLength % SPU_ADPCM_BLOCK_BYTES !== 0;

  if (maxCompleteBlocks === 0) {
    throw new SpuAdpcmError(
      'TruncatedBlock',
      `SPU-ADPCM input length ${String(byteLength)} is shorter than a 16-byte block`,
    );
  }

  const workBuffer = new Int16Array(maxCompleteBlocks * SPU_ADPCM_SAMPLES_PER_BLOCK);
  const state: SpuAdpcmDecoderState = { old: initialOld, older: initialOlder };

  let blocksDecoded = 0;
  let endedByFlag = false;
  let loopStartBlock: number | null = null;
  let loopEndBlock: number | null = null;
  let hasLoop = false;

  for (let blockIdx = 0; blockIdx < maxCompleteBlocks; blockIdx += 1) {
    const absOff = byteOffset + blockIdx * SPU_ADPCM_BLOCK_BYTES;
    const header = decodeSpuAdpcmBlock(
      bytes,
      absOff,
      workBuffer,
      blockIdx * SPU_ADPCM_SAMPLES_PER_BLOCK,
      state,
      strictFilter,
    );

    if (header.isLoopStart && loopStartBlock === null) {
      loopStartBlock = blockIdx;
    }

    blocksDecoded = blockIdx + 1;

    if (header.isEnd) {
      endedByFlag = true;
      if (header.isLoopRepeat) {
        if (loopStartBlock === null) {
          loopStartBlock = 0;
        }
        loopEndBlock = blocksDecoded;
        hasLoop = loopStartBlock < loopEndBlock;
      }
      if (stopOnEndFlag) {
        break;
      }
    }
  }

  if (!endedByFlag && hasTrailingBytes) {
    throw new SpuAdpcmError(
      'TruncatedBlock',
      `SPU-ADPCM stream ended with ${String(byteLength % SPU_ADPCM_BLOCK_BYTES)} trailing bytes (not a multiple of 16)`,
    );
  }

  const totalSamples = blocksDecoded * SPU_ADPCM_SAMPLES_PER_BLOCK;
  const samples =
    blocksDecoded === maxCompleteBlocks ? workBuffer : workBuffer.slice(0, totalSamples);

  if (settleLoopState && hasLoop && loopStartBlock !== null && loopEndBlock !== null) {
    // Re-decode the loop region seeded with end-of-loop IIR history so static PCM loop wrap-around
    // matches steady-state PS1 SPU hardware playback without changing 28-sample block alignment.
    for (let blockIdx = loopStartBlock; blockIdx < loopEndBlock; blockIdx += 1) {
      const absOff = byteOffset + blockIdx * SPU_ADPCM_BLOCK_BYTES;
      decodeSpuAdpcmBlock(
        bytes,
        absOff,
        samples,
        blockIdx * SPU_ADPCM_SAMPLES_PER_BLOCK,
        state,
        strictFilter,
      );
    }
  }

  const loop: SpuAdpcmLoopInfo = {
    hasLoop,
    loopStartBlock,
    loopEndBlock: hasLoop ? loopEndBlock : null,
    loopStartSample: loopStartBlock !== null ? loopStartBlock * SPU_ADPCM_SAMPLES_PER_BLOCK : null,
    loopEndSample:
      hasLoop && loopEndBlock !== null ? loopEndBlock * SPU_ADPCM_SAMPLES_PER_BLOCK : null,
  };

  return {
    samples,
    blockCount: blocksDecoded,
    bytesConsumed: blocksDecoded * SPU_ADPCM_BLOCK_BYTES,
    endedByFlag,
    loop,
    finalState: { old: state.old, older: state.older },
  };
}

/**
 * Converts mono signed 16-bit PCM samples (`[-32768, 32767]`) into normalized 32-bit float PCM
 * (`[-1.0, +1.0)`) suitable for Web Audio buffers or DSP inspection.
 */
export function int16PcmToFloat32(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) {
    out[i] = (pcm[i] ?? 0) / PCM_INT16_TO_FLOAT_SCALE;
  }
  return out;
}
