import { describe, expect, it } from 'vitest';
import {
  ENGN_HEADER_BYTES,
  ENGN_MAGIC_LE,
  ENGN_MAX_RPM_SENTINEL,
  ENGN_SPU_BASE_SAMPLE_RATE_HZ,
  ENGN_SPU_UNITY_PITCH,
  ENGN_STUB_BYTE_LENGTH,
  ENGN_VOLUME_SCALE,
  EngnError,
  SPU_ADPCM_FLAG_END,
  SPU_ADPCM_FLAG_LOOP_REPEAT,
  SPU_ADPCM_FLAG_LOOP_START,
  computeEngnBaseSampleRateHz,
  computeEngnLayerMix,
  decodeEngnBank,
  decodeEngnBankToFloat32,
  formatEngineSoundId,
  parseEngnHeaderAndTable,
} from '../../src/formats/audio';

interface SyntheticEngnEntrySpec {
  readonly referenceRpm: number;
  readonly minRpm: number;
  readonly maxRpm: number;
  readonly volumeRaw: number;
  readonly pitchRaw: number;
  readonly relOffset: number;
}

function makeLoopAdpcmStream(loopBlocks: number, nibbleValue = 3): Uint8Array {
  // Block 0 = all-zero lead-in, blocks 1..loopBlocks = looping body with 0x06 start and 0x03 end
  const totalBlocks = 1 + loopBlocks;
  const bytes = new Uint8Array(totalBlocks * 16);
  for (let b = 1; b < totalBlocks; b += 1) {
    const off = b * 16;
    bytes[off] = 0x02; // filter 0, shift 2
    let flags = SPU_ADPCM_FLAG_LOOP_REPEAT;
    if (b === 1) {
      flags |= SPU_ADPCM_FLAG_LOOP_START;
    }
    if (b === totalBlocks - 1) {
      flags |= SPU_ADPCM_FLAG_END;
    }
    bytes[off + 1] = flags;
    const packed = ((nibbleValue & 0x0f) << 4) | (nibbleValue & 0x0f);
    for (let i = 2; i < 16; i += 1) {
      bytes[off + i] = packed;
    }
  }
  return bytes;
}

function buildSyntheticEngn(
  entries: readonly SyntheticEngnEntrySpec[],
  adpcmChunks: readonly Uint8Array[],
): Uint8Array {
  const tableOffset = ENGN_HEADER_BYTES;
  const adpcmOffset = tableOffset + entries.length * 16;
  const adpcmSize = adpcmChunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(adpcmOffset + adpcmSize);
  const dv = new DataView(out.buffer);

  dv.setUint32(0x00, ENGN_MAGIC_LE, true);
  dv.setUint32(0x04, 0, true);
  dv.setUint32(0x08, adpcmOffset, true);
  dv.setUint32(0x0c, 0, true);
  dv.setUint32(0x10, adpcmSize, true);
  dv.setUint32(0x14, adpcmOffset, true);
  dv.setUint32(0x18, entries.length, true);
  dv.setUint32(0x1c, tableOffset, true);
  dv.setUint32(0x28, 127, true);
  dv.setUint32(0x2c, 127, true);

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    const off = tableOffset + i * 16;
    dv.setUint16(off + 0x00, e.referenceRpm, true);
    dv.setUint16(off + 0x02, e.minRpm, true);
    dv.setUint16(off + 0x04, e.maxRpm, true);
    dv.setUint16(off + 0x06, e.volumeRaw, true);
    dv.setUint16(off + 0x08, e.pitchRaw, true);
    dv.setUint16(off + 0x0a, 0, true);
    dv.setUint32(off + 0x0c, e.relOffset, true);
  }

  let cursor = adpcmOffset;
  for (const chunk of adpcmChunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

describe('M11.4 ENGN pure parser and RPM crossfade math', () => {
  it('converts PS1 SPU pitch words accurately and formats 5-digit engine sound IDs', () => {
    expect(computeEngnBaseSampleRateHz(ENGN_SPU_UNITY_PITCH)).toBe(ENGN_SPU_BASE_SAMPLE_RATE_HZ);
    expect(computeEngnBaseSampleRateHz(2048)).toBe(22050);
    expect(computeEngnBaseSampleRateHz(0)).toBe(0);
    expect(computeEngnBaseSampleRateHz(-10)).toBe(0);
    expect(computeEngnBaseSampleRateHz(Number.NaN)).toBe(0);

    expect(formatEngineSoundId(0)).toBe('00000');
    expect(formatEngineSoundId(41)).toBe('00041');
    expect(formatEngineSoundId(21608)).toBe('21608');
  });

  it('parses and decodes a multi-entry ENGN bank including non-monotonic and shared offsets', () => {
    const streamA = makeLoopAdpcmStream(4, 2); // 5 blocks = 80 B
    const streamB = makeLoopAdpcmStream(3, 4); // 4 blocks = 64 B
    // Entry 0 points to streamB (offset 80), Entry 1 and Entry 2 share streamA (offset 0)
    const buf = buildSyntheticEngn(
      [
        {
          referenceRpm: 1000,
          minRpm: 0,
          maxRpm: 1000,
          volumeRaw: 8192,
          pitchRaw: 2048,
          relOffset: streamA.byteLength,
        },
        {
          referenceRpm: 3000,
          minRpm: 3000,
          maxRpm: 3000,
          volumeRaw: 12288,
          pitchRaw: 2048,
          relOffset: 0,
        },
        {
          referenceRpm: 6000,
          minRpm: 6000,
          maxRpm: ENGN_MAX_RPM_SENTINEL,
          volumeRaw: ENGN_VOLUME_SCALE,
          pitchRaw: 4096,
          relOffset: 0,
        },
      ],
      [streamA, streamB],
    );

    const parsed = parseEngnHeaderAndTable(buf);
    expect(parsed.sampleCount).toBe(3);
    expect(parsed.isStub).toBe(false);
    expect(parsed.hasValidEntries).toBe(true);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.entries[0]?.baseSampleRateHz).toBe(22050);
    expect(parsed.entries[0]?.volumeGain).toBeCloseTo(0.5, 6);
    expect(parsed.entries[2]?.baseSampleRateHz).toBe(44100);
    expect(parsed.entries[2]?.volumeGain).toBe(1);

    const decoded = decodeEngnBank(buf);
    expect(decoded.samples).toHaveLength(3);
    expect(decoded.samples[0]?.decoded.blockCount).toBe(4);
    expect(decoded.samples[1]?.decoded.blockCount).toBe(5);
    expect(decoded.samples[2]?.decoded.blockCount).toBe(5);
    // Shared stream deduplication preserves identical decoded buffer reference
    expect(decoded.samples[1]?.decoded).toBe(decoded.samples[2]?.decoded);
    expect(decoded.samples[0]?.decoded.loop.hasLoop).toBe(true);
    expect(decoded.samples[0]?.decoded.loop.loopStartSample).toBe(28);

    const serialized = decodeEngnBankToFloat32(buf);
    expect(serialized.samples[1]?.pcm).toBe(serialized.samples[2]?.pcm);
    expect(serialized.samples[0]?.sampleRate).toBe(22050);
  });

  it('detects GT2 4,080 B unused-aspiration stub banks and zeroed malformed banks', () => {
    // 4,080 B = 0x30 header + 2*16 table (0x50) + 250 blocks * 16 B (4,000 B)
    const stubAdpcm = makeLoopAdpcmStream(249, 1);
    const stubBuf = buildSyntheticEngn(
      [
        {
          referenceRpm: 2800,
          minRpm: 0,
          maxRpm: 2800,
          volumeRaw: 12900,
          pitchRaw: 2294,
          relOffset: 0,
        },
        {
          referenceRpm: 5000,
          minRpm: 5000,
          maxRpm: ENGN_MAX_RPM_SENTINEL,
          volumeRaw: 12900,
          pitchRaw: ENGN_SPU_UNITY_PITCH,
          relOffset: 0,
        },
      ],
      [stubAdpcm],
    );
    expect(stubBuf.byteLength).toBe(ENGN_STUB_BYTE_LENGTH);
    const parsedStub = parseEngnHeaderAndTable(stubBuf);
    expect(parsedStub.isStub).toBe(true);
    expect(parsedStub.hasValidEntries).toBe(true);

    // Malformed zeroed bank (analogous to the single malformed _n0 file in GT2.VOL)
    const zeroBuf = buildSyntheticEngn(
      [
        { referenceRpm: 0, minRpm: 0, maxRpm: 0, volumeRaw: 0, pitchRaw: 0, relOffset: 0 },
        {
          referenceRpm: 0,
          minRpm: 0,
          maxRpm: ENGN_MAX_RPM_SENTINEL,
          volumeRaw: 0,
          pitchRaw: 0,
          relOffset: 0,
        },
      ],
      [makeLoopAdpcmStream(3, 1)],
    );
    const parsedZero = parseEngnHeaderAndTable(zeroBuf);
    expect(parsedZero.hasValidEntries).toBe(false);
    expect(parsedZero.warnings.length).toBeGreaterThan(0);

    const zeroMix = computeEngnLayerMix(parsedZero.entries, 3000);
    expect(zeroMix.every((m) => m.weight === 0 && m.gain === 0 && Number.isFinite(m.playbackRate))).toBe(
      true,
    );
  });

  it('computes smooth equal-power and linear RPM crossfades with safe playbackRate clamps', () => {
    const stream = makeLoopAdpcmStream(3, 2);
    const buf = buildSyntheticEngn(
      [
        { referenceRpm: 1000, minRpm: 0, maxRpm: 1000, volumeRaw: 16384, pitchRaw: 2048, relOffset: 0 },
        { referenceRpm: 3000, minRpm: 3000, maxRpm: 3000, volumeRaw: 16384, pitchRaw: 2048, relOffset: 0 },
        {
          referenceRpm: 6000,
          minRpm: 6000,
          maxRpm: ENGN_MAX_RPM_SENTINEL,
          volumeRaw: 16384,
          pitchRaw: 2048,
          relOffset: 0,
        },
      ],
      [stream],
    );
    const { entries } = parseEngnHeaderAndTable(buf);

    // Below entry 0 reference RPM: entry 0 active at weight 1, RPM floored cleanly
    const idleMix = computeEngnLayerMix(entries, 0, { minRpmFloor: 600 });
    expect(idleMix[0]?.weight).toBe(1);
    expect(idleMix[1]?.weight).toBe(0);
    expect(idleMix[0]?.playbackRate).toBeCloseTo(0.6, 6);

    // Midpoint between 1000 and 3000 RPM (equal-power: w0^2 + w1^2 == 1)
    const midEq = computeEngnLayerMix(entries, 2000, { equalPower: true });
    expect(midEq[0]!.weight ** 2 + midEq[1]!.weight ** 2).toBeCloseTo(1, 6);
    expect(midEq[0]?.weight).toBeCloseTo(Math.SQRT1_2, 6);
    expect(midEq[1]?.weight).toBeCloseTo(Math.SQRT1_2, 6);
    expect(midEq[2]?.weight).toBe(0);
    expect(midEq[0]?.playbackRate).toBeCloseTo(2.0, 6);
    expect(midEq[1]?.playbackRate).toBeCloseTo(2000 / 3000, 6);

    // Linear crossfade check
    const midLin = computeEngnLayerMix(entries, 1500, { equalPower: false });
    expect(midLin[0]?.weight).toBeCloseTo(0.75, 6);
    expect(midLin[1]?.weight).toBeCloseTo(0.25, 6);

    // Above top RPM: top entry holds weight 1, playbackRate clamped at maxPlaybackRate
    const highMix = computeEngnLayerMix(entries, 50000, { maxPlaybackRate: 3.5 });
    expect(highMix[2]?.weight).toBe(1);
    expect(highMix[2]?.playbackRate).toBe(3.5);

    // NaN / negative RPM never produces NaN or 0 playbackRate
    const nanMix = computeEngnLayerMix(entries, Number.NaN);
    expect(nanMix.every((m) => Number.isFinite(m.playbackRate) && m.playbackRate > 0)).toBe(true);
  });

  it('rejects malformed headers, bad magic, empty banks, and out-of-bounds offsets', () => {
    expect(() => parseEngnHeaderAndTable(new Uint8Array(16))).toThrow(EngnError);

    const badMagic = new Uint8Array(ENGN_HEADER_BYTES + 32);
    expect(() => parseEngnHeaderAndTable(badMagic)).toThrowError(/InvalidMagic|ENGN magic/i);

    const empty = new Uint8Array(ENGN_HEADER_BYTES + 32);
    const dv = new DataView(empty.buffer);
    dv.setUint32(0x00, ENGN_MAGIC_LE, true);
    dv.setUint32(0x18, 0, true);
    expect(() => parseEngnHeaderAndTable(empty)).toThrow(EngnError);

    // Misaligned entry adpcmRelOffset
    const badOff = buildSyntheticEngn(
      [{ referenceRpm: 1000, minRpm: 0, maxRpm: 32767, volumeRaw: 8192, pitchRaw: 2048, relOffset: 4 }],
      [makeLoopAdpcmStream(2, 1)],
    );
    expect(() => parseEngnHeaderAndTable(badOff)).toThrow(EngnError);
  });
});
