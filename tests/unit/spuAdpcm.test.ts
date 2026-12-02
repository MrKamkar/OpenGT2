import { describe, expect, it } from 'vitest';
import {
  PCM_INT16_MAX,
  PCM_INT16_MIN,
  SPU_ADPCM_BLOCK_BYTES,
  SPU_ADPCM_FLAG_END,
  SPU_ADPCM_FLAG_LOOP_REPEAT,
  SPU_ADPCM_FLAG_LOOP_START,
  SPU_ADPCM_OVERFLOW_SHIFT_FALLBACK,
  SPU_ADPCM_SAMPLES_PER_BLOCK,
  SpuAdpcmError,
  clampInt16,
  decodeSpuAdpcm,
  decodeSpuAdpcmBlock,
  int16PcmToFloat32,
  parseSpuAdpcmBlockHeader,
  signExtend4,
} from '../../src/formats/audio';

function buildAdpcmBlock(
  filter: number,
  shift: number,
  flags: number,
  nibbles: readonly number[] = [],
): Uint8Array {
  const block = new Uint8Array(SPU_ADPCM_BLOCK_BYTES);
  block[0] = ((filter & 0x07) << 4) | (shift & 0x0f);
  block[1] = flags & 0xff;
  for (let i = 0; i < 14; i += 1) {
    const low = (nibbles[i * 2] ?? 0) & 0x0f;
    const high = (nibbles[i * 2 + 1] ?? 0) & 0x0f;
    block[2 + i] = low | (high << 4);
  }
  return block;
}

function concatBlocks(...blocks: readonly Uint8Array[]): Uint8Array {
  const total = blocks.reduce((acc, b) => acc + b.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const b of blocks) {
    out.set(b, offset);
    offset += b.byteLength;
  }
  return out;
}

describe('PS1 SPU-ADPCM (VAG) pure decoder (M11.2)', () => {
  it('sign-extends 4-bit nibbles and clamps signed int16 boundaries', () => {
    expect(signExtend4(0x0)).toBe(0);
    expect(signExtend4(0x7)).toBe(7);
    expect(signExtend4(0x8)).toBe(-8);
    expect(signExtend4(0xf)).toBe(-1);

    expect(clampInt16(40_000)).toBe(PCM_INT16_MAX);
    expect(clampInt16(-40_000)).toBe(PCM_INT16_MIN);
    expect(clampInt16(1234)).toBe(1234);
  });

  it('decodes low nibble first and produces exact values for filter 0 across shift values', () => {
    const shift12 = buildAdpcmBlock(0, 12, SPU_ADPCM_FLAG_END, [0, 1, 7, 8, 15, 2]);
    const res12 = decodeSpuAdpcm(shift12);
    expect(res12.blockCount).toBe(1);
    expect(res12.samples.length).toBe(SPU_ADPCM_SAMPLES_PER_BLOCK);
    expect(Array.from(res12.samples.subarray(0, 6))).toEqual([0, 1, 7, -8, -1, 2]);
    expect(res12.endedByFlag).toBe(true);
    expect(res12.loop.hasLoop).toBe(false);

    const shift0 = buildAdpcmBlock(0, 0, SPU_ADPCM_FLAG_END, [7, 8, 15, 1]);
    const res0 = decodeSpuAdpcm(shift0);
    expect(Array.from(res0.samples.subarray(0, 4))).toEqual([28672, -32768, -4096, 4096]);
  });

  it('applies PSX-SPX hardware fallback shift = 9 for raw shifts 13..15', () => {
    for (const rawShift of [13, 14, 15]) {
      const block = buildAdpcmBlock(0, rawShift, SPU_ADPCM_FLAG_END, [1, 15]);
      const header = parseSpuAdpcmBlockHeader(block, 0);
      expect(header.shift).toBe(rawShift);
      expect(header.effectiveShift).toBe(SPU_ADPCM_OVERFLOW_SHIFT_FALLBACK);

      const decoded = decodeSpuAdpcm(block);
      // (1 << 12) >> 9 = 8, (-1 << 12) >> 9 = -8
      expect(decoded.samples[0]).toBe(8);
      expect(decoded.samples[1]).toBe(-8);
    }
  });

  it('matches hand-calculated IIR predictions for all 5 PS1 filters (0..4)', () => {
    const cases: readonly { filter: number; nibbles: readonly number[]; expected: readonly number[] }[] = [
      { filter: 0, nibbles: [4, 0, 14], expected: [1024, 0, -512] },
      { filter: 1, nibbles: [4, 0, 14], expected: [1024, 960, 388] },
      { filter: 2, nibbles: [4, 0, 0], expected: [1024, 1840, 2474] },
      { filter: 3, nibbles: [4, 0, 0], expected: [1024, 1568, 1521] },
      { filter: 4, nibbles: [4, 0, 0], expected: [1024, 1952, 2761] },
    ];

    for (const testCase of cases) {
      const block = buildAdpcmBlock(testCase.filter, 4, SPU_ADPCM_FLAG_END, testCase.nibbles);
      const out = new Int16Array(SPU_ADPCM_SAMPLES_PER_BLOCK);
      const state = { old: 0, older: 0 };
      const hdr = decodeSpuAdpcmBlock(block, 0, out, 0, state);
      expect(hdr.filter).toBe(testCase.filter);
      expect(Array.from(out.subarray(0, testCase.expected.length))).toEqual(testCase.expected);
    }
  });

  it('clamps overflow samples to int16 and feeds clamped values back into predictor history', () => {
    const posClamp = buildAdpcmBlock(1, 0, SPU_ADPCM_FLAG_END, [7, 7, 0]);
    const posRes = decodeSpuAdpcm(posClamp);
    // s0 = 28672, s1 = clamp(28672 + 26880) = 32767, s2 = (32767 * 60 + 32) >> 6 = 30719
    expect(Array.from(posRes.samples.subarray(0, 3))).toEqual([28672, 32767, 30719]);

    const negClamp = buildAdpcmBlock(1, 0, SPU_ADPCM_FLAG_END, [8, 8, 0]);
    const negRes = decodeSpuAdpcm(negClamp);
    // s0 = -32768, s1 = clamp(-32768 - 30720) = -32768, s2 = (-32768 * 60 + 32) >> 6 = -30720
    expect(Array.from(negRes.samples.subarray(0, 3))).toEqual([-32768, -32768, -30720]);
  });

  it('stops cleanly at bit 0 (0x01) end flag so one-shot streams never bleed into trailing 00 07 77... sentinels', () => {
    const leadIn = buildAdpcmBlock(0, 0, 0x00);
    const body = buildAdpcmBlock(0, 12, SPU_ADPCM_FLAG_LOOP_START, [3, 4]);
    const oneShotEnd = buildAdpcmBlock(0, 12, SPU_ADPCM_FLAG_END, [5, 6]);
    // Standard PS1 SDK trailing silent sentinel block (flags = 0x07, payload = 0x77 * 14)
    const sdkSentinel = new Uint8Array(SPU_ADPCM_BLOCK_BYTES).fill(0x77);
    sdkSentinel[0] = 0x00;
    sdkSentinel[1] = SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT | SPU_ADPCM_FLAG_LOOP_START;

    const stream = concatBlocks(leadIn, body, oneShotEnd, sdkSentinel);
    const decoded = decodeSpuAdpcm(stream);

    expect(decoded.blockCount).toBe(3);
    expect(decoded.bytesConsumed).toBe(48);
    expect(decoded.samples.length).toBe(3 * SPU_ADPCM_SAMPLES_PER_BLOCK);
    expect(decoded.endedByFlag).toBe(true);
    expect(decoded.loop.hasLoop).toBe(false);
    expect(decoded.loop.loopStartBlock).toBe(1);
    expect(decoded.loop.loopStartSample).toBe(28);
    expect(decoded.loop.loopEndBlock).toBeNull();
    expect(decoded.loop.loopEndSample).toBeNull();
  });

  it('tracks 28-sample-aligned loop boundaries for looping (0x06 -> 0x03), single-block (0x07), and implicit loop-start streams', () => {
    const b0 = buildAdpcmBlock(0, 0, 0x00);
    const b1 = buildAdpcmBlock(1, 4, SPU_ADPCM_FLAG_LOOP_START | SPU_ADPCM_FLAG_LOOP_REPEAT, [2, 1]);
    const b2 = buildAdpcmBlock(1, 4, SPU_ADPCM_FLAG_LOOP_REPEAT, [0, 0]);
    const b3 = buildAdpcmBlock(1, 4, SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT, [1, 0]);
    const trailingUnused = buildAdpcmBlock(0, 0, 0x00, [7, 7]);

    const looping = decodeSpuAdpcm(concatBlocks(b0, b1, b2, b3, trailingUnused));
    expect(looping.blockCount).toBe(4);
    expect(looping.bytesConsumed).toBe(64);
    expect(looping.endedByFlag).toBe(true);
    expect(looping.loop).toEqual({
      hasLoop: true,
      loopStartBlock: 1,
      loopEndBlock: 4,
      loopStartSample: 28,
      loopEndSample: 112,
    });

    // Missing bit 2 (LOOP_START) with 0x03 end defaults repeat point to block 0 (sample 0).
    const implicitLoop = decodeSpuAdpcm(
      concatBlocks(
        buildAdpcmBlock(0, 12, SPU_ADPCM_FLAG_LOOP_REPEAT, [1]),
        buildAdpcmBlock(0, 12, SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT, [2]),
      ),
    );
    expect(implicitLoop.loop).toEqual({
      hasLoop: true,
      loopStartBlock: 0,
      loopEndBlock: 2,
      loopStartSample: 0,
      loopEndSample: 56,
    });

    // Single-block loop with flags = 0x07 (END | LOOP_REPEAT | LOOP_START).
    const singleLoop = decodeSpuAdpcm(
      buildAdpcmBlock(0, 12, SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT | SPU_ADPCM_FLAG_LOOP_START, [3]),
    );
    expect(singleLoop.loop).toEqual({
      hasLoop: true,
      loopStartBlock: 0,
      loopEndBlock: 1,
      loopStartSample: 0,
      loopEndSample: 28,
    });
  });

  it('supports steady-state loop-history settling when settleLoopState is enabled while preserving single-pass bit-exactness by default', () => {
    // Filter 1 block at loopStart depends on `old` carried from end of loopEnd.
    const leadZero = buildAdpcmBlock(0, 0, 0x00);
    const loopStart = buildAdpcmBlock(
      1,
      4,
      SPU_ADPCM_FLAG_LOOP_START | SPU_ADPCM_FLAG_LOOP_REPEAT,
      [0, 0, 0, 0],
    );
    const loopEnd = buildAdpcmBlock(
      1,
      4,
      SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT,
      Array.from({ length: 28 }, (_, idx) => (idx === 27 ? 4 : 0)),
    );
    const stream = concatBlocks(leadZero, loopStart, loopEnd);

    const singlePass = decodeSpuAdpcm(stream);
    // In single pass, block 1 starts from old=0 -> sample[28] === 0; final sample of block 2 is 1024.
    expect(singlePass.samples[28]).toBe(0);
    expect(singlePass.samples[83]).toBe(1024);

    const settled = decodeSpuAdpcm(stream, { settleLoopState: true });
    // In settled pass, block 1 is re-decoded from old=1024 -> (1024 * 60 + 32) >> 6 = 960.
    expect(settled.samples.length).toBe(singlePass.samples.length);
    expect(settled.loop).toEqual(singlePass.loop);
    expect(settled.samples[28]).toBe(960);
  });

  it('normalizes int16 PCM cleanly to float32 [-1.0, +1.0)', () => {
    const pcm = new Int16Array([-32768, -16384, 0, 16384, 32767]);
    const floats = int16PcmToFloat32(pcm);
    expect(floats[0]).toBe(-1);
    expect(floats[1]).toBe(-0.5);
    expect(floats[2]).toBe(0);
    expect(floats[3]).toBe(0.5);
    expect(floats[4]).toBeCloseTo(32767 / 32768, 6);
  });

  it('handles empty inputs, strict/non-strict filters, and rejects truncated or out-of-range inputs', () => {
    const empty = decodeSpuAdpcm(new Uint8Array(0));
    expect(empty.samples.length).toBe(0);
    expect(empty.blockCount).toBe(0);
    expect(empty.loop.hasLoop).toBe(false);

    const invalidFilter = buildAdpcmBlock(5, 0, SPU_ADPCM_FLAG_END, [1]);
    expect(() => decodeSpuAdpcm(invalidFilter)).toThrowError(SpuAdpcmError);
    try {
      decodeSpuAdpcm(invalidFilter);
    } catch (err) {
      expect(err).toBeInstanceOf(SpuAdpcmError);
      expect((err as SpuAdpcmError).code).toBe('InvalidFilter');
    }
    const relaxed = decodeSpuAdpcm(invalidFilter, { strictFilter: false });
    expect(relaxed.samples[0]).toBe(4096);

    expect(() => decodeSpuAdpcm(new Uint8Array(10))).toThrowError(SpuAdpcmError);
    expect(() => decodeSpuAdpcm(new Uint8Array(20))).toThrowError(SpuAdpcmError);
    expect(() => decodeSpuAdpcm(new Uint8Array(16), { byteOffset: -1 })).toThrowError(SpuAdpcmError);
    expect(() => decodeSpuAdpcm(new Uint8Array(16), { byteOffset: 16, byteLength: 16 })).toThrowError(
      SpuAdpcmError,
    );
  });
});
