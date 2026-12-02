import { describe, expect, it } from 'vitest';
import {
  INST_HEADER_BYTES,
  INST_MAGIC_LE,
  INST_SPU_BASE_SAMPLE_RATE_HZ,
  INST_TONE_ENTRY_BYTES,
  INST_VOLUME_SCALE,
  InstError,
  SPU_ADPCM_FLAG_END,
  SPU_ADPCM_FLAG_LOOP_REPEAT,
  SPU_ADPCM_FLAG_LOOP_START,
  computeInstToneSampleRateHz,
  decodeInstBank,
  decodeInstBankToFloat32,
  parseInstHeaderAndTables,
} from '../../src/formats/audio';

interface SyntheticToneSpec {
  readonly adpcmRelOffset: number;
  readonly volumeRaw: number;
  readonly fineTune: number;
  readonly centerNote: number;
  readonly oneshotDurationTicks: number;
  readonly pan: number;
  readonly reverbFlag: number;
  readonly noteMin: number;
  readonly noteMax: number;
}

function makeOneShotWithSentinel(bodyBlocks: number): Uint8Array {
  // Block 0 = zero lead-in, blocks 1..bodyBlocks = body (last has 0x01), block N+1 = PS1 SDK 00 07 77... sentinel
  const totalBlocks = 1 + bodyBlocks + 1;
  const out = new Uint8Array(totalBlocks * 16);
  for (let b = 1; b <= bodyBlocks; b += 1) {
    const off = b * 16;
    out[off] = 0x02;
    let flags = 0;
    if (b === 1) flags |= SPU_ADPCM_FLAG_LOOP_START;
    if (b === bodyBlocks) flags |= SPU_ADPCM_FLAG_END;
    out[off + 1] = flags;
    out.fill(0x33, off + 2, off + 16);
  }
  const sentinelOff = (1 + bodyBlocks) * 16;
  out[sentinelOff] = 0x00;
  out[sentinelOff + 1] = 0x07;
  out.fill(0x77, sentinelOff + 2, sentinelOff + 16);
  return out;
}

function makeLoopStream(loopBlocks: number): Uint8Array {
  const totalBlocks = 1 + loopBlocks;
  const out = new Uint8Array(totalBlocks * 16);
  for (let b = 1; b < totalBlocks; b += 1) {
    const off = b * 16;
    out[off] = 0x02;
    let flags = SPU_ADPCM_FLAG_LOOP_REPEAT;
    if (b === 1) flags |= SPU_ADPCM_FLAG_LOOP_START;
    if (b === totalBlocks - 1) flags |= SPU_ADPCM_FLAG_END;
    out[off + 1] = flags;
    out.fill(0x22, off + 2, off + 16);
  }
  return out;
}

function buildSyntheticInst(
  tones: readonly SyntheticToneSpec[],
  programs: readonly (readonly number[])[],
  adpcmChunks: readonly Uint8Array[],
): Uint8Array {
  const toneTableOffset = INST_HEADER_BYTES;
  const programTableOffset = toneTableOffset + tones.length * INST_TONE_ENTRY_BYTES;
  const progDataStart = programTableOffset + programs.length * 4;
  let progDataLen = 0;
  const progOffsets: number[] = [];
  for (const p of programs) {
    progOffsets.push(progDataStart + progDataLen);
    progDataLen += 4 + p.length;
  }
  // Align ADPCM payload to 16 bytes
  const adpcmOffset = (progDataStart + progDataLen + 15) & ~15;
  const adpcmSize = adpcmChunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(adpcmOffset + adpcmSize);
  const dv = new DataView(out.buffer);

  dv.setUint32(0x00, INST_MAGIC_LE, true);
  dv.setUint32(0x08, adpcmOffset, true);
  dv.setUint32(0x10, adpcmSize, true);
  dv.setUint32(0x14, adpcmOffset, true);
  dv.setUint32(0x18, tones.length, true);
  dv.setUint32(0x1c, toneTableOffset, true);
  dv.setUint32(0x20, programs.length, true);
  dv.setUint32(0x24, programTableOffset, true);

  for (let i = 0; i < tones.length; i += 1) {
    const t = tones[i]!;
    const off = toneTableOffset + i * INST_TONE_ENTRY_BYTES;
    dv.setUint16(off + 0x00, t.adpcmRelOffset / 8, true);
    dv.setUint16(off + 0x02, t.volumeRaw, true);
    out[off + 0x04] = t.fineTune;
    out[off + 0x05] = t.centerNote;
    dv.setUint16(off + 0x06, t.oneshotDurationTicks, true);
    out[off + 0x08] = 0;
    out[off + 0x09] = t.pan;
    out[off + 0x0a] = t.reverbFlag;
    out[off + 0x0b] = 0;
    out[off + 0x0c] = t.noteMin;
    out[off + 0x0d] = t.noteMax;
    out[off + 0x0e] = 2;
    out[off + 0x0f] = 2;
    dv.setUint16(off + 0x10, 0x80ff, true);
    dv.setUint16(off + 0x12, 0x5fcf, true);
  }

  for (let p = 0; p < programs.length; p += 1) {
    const pOff = progOffsets[p]!;
    dv.setUint32(programTableOffset + p * 4, pOff, true);
    const list = programs[p]!;
    out[pOff] = list.length;
    out[pOff + 1] = 64;
    out[pOff + 2] = 0;
    out[pOff + 3] = 64;
    for (let j = 0; j < list.length; j += 1) {
      out[pOff + 4 + j] = list[j]!;
    }
  }

  let cursor = adpcmOffset;
  for (const chunk of adpcmChunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

describe('M11.5 INST pure parser and structural classifier', () => {
  it('computes PS1 SPU tone sample rates from MIDI note, centerNote, and fineTune', () => {
    expect(computeInstToneSampleRateHz(60, 60, 0)).toBe(INST_SPU_BASE_SAMPLE_RATE_HZ);
    expect(computeInstToneSampleRateHz(60, 72, 0)).toBeCloseTo(22050, 3);
    expect(computeInstToneSampleRateHz(60, 84, 0)).toBeCloseTo(11025, 3);
    expect(computeInstToneSampleRateHz(60, 72, 128)).toBeCloseTo(
      44100 * Math.pow(2, -12.5 / 12),
      3,
    );
  });

  it('parses a 2-program race-sfx INST bank and decodes one-shots cleanly without sentinel bleed', () => {
    const oneShotChunk = makeOneShotWithSentinel(3); // 1 zero + 3 body + 1 sentinel = 5 blocks = 80 B
    const loopChunk = makeLoopStream(4); // 1 zero + 4 loop = 5 blocks = 80 B
    const buf = buildSyntheticInst(
      [
        {
          adpcmRelOffset: 0,
          volumeRaw: 12288,
          fineTune: 0,
          centerNote: 72,
          oneshotDurationTicks: 10,
          pan: 64,
          reverbFlag: 0,
          noteMin: 60,
          noteMax: 60,
        },
        {
          adpcmRelOffset: oneShotChunk.byteLength,
          volumeRaw: INST_VOLUME_SCALE,
          fineTune: 0,
          centerNote: 84,
          oneshotDurationTicks: 0,
          pan: 0,
          reverbFlag: 1,
          noteMin: 60,
          noteMax: 60,
        },
      ],
      [[0], [1]],
      [oneShotChunk, loopChunk],
    );

    const parsed = parseInstHeaderAndTables(buf);
    expect(parsed.kind).toBe('race-sfx');
    expect(parsed.toneCount).toBe(2);
    expect(parsed.programCount).toBe(2);
    expect(parsed.tones[0]?.isLoopingByMetadata).toBe(false);
    expect(parsed.tones[0]?.nativeSampleRateHz).toBeCloseTo(22050, 3);
    expect(parsed.tones[0]?.panNormalized).toBe(0);
    expect(parsed.tones[1]?.isLoopingByMetadata).toBe(true);
    expect(parsed.tones[1]?.nativeSampleRateHz).toBeCloseTo(11025, 3);
    expect(parsed.tones[1]?.panNormalized).toBe(-1);

    const decoded = decodeInstBank(buf);
    // One-shot stopped at block 4 (excluding the 5th sentinel block!)
    expect(decoded.tones[0]?.decoded.blockCount).toBe(4);
    expect(decoded.tones[0]?.decoded.loop.hasLoop).toBe(false);
    // Looping tone decoded all 5 blocks with loop [28, 140)
    expect(decoded.tones[1]?.decoded.blockCount).toBe(5);
    expect(decoded.tones[1]?.decoded.loop.hasLoop).toBe(true);
    expect(decoded.tones[1]?.decoded.loop.loopStartSample).toBe(28);
    expect(decoded.tones[1]?.decoded.loop.loopEndSample).toBe(140);

    const serialized = decodeInstBankToFloat32(buf);
    expect(serialized.tones[0]?.pcm.length).toBe(4 * 28);
    expect(serialized.tones[1]?.sampleRate).toBeCloseTo(11025, 3);
  });

  it('distinguishes menu-sfx and music-instruments structurally without relying on filenames', () => {
    const oneShot = makeOneShotWithSentinel(2);
    const loop = makeLoopStream(2);

    const menuBuf = buildSyntheticInst(
      [
        {
          adpcmRelOffset: 0,
          volumeRaw: 12000,
          fineTune: 0,
          centerNote: 72,
          oneshotDurationTicks: 5,
          pan: 64,
          reverbFlag: 1,
          noteMin: 60,
          noteMax: 60,
        },
      ],
      [[0]],
      [oneShot],
    );
    expect(parseInstHeaderAndTables(menuBuf).kind).toBe('menu-sfx');

    const musicBuf = buildSyntheticInst(
      [
        {
          adpcmRelOffset: 0,
          volumeRaw: 14000,
          fineTune: 0,
          centerNote: 60,
          oneshotDurationTicks: 0,
          pan: 64,
          reverbFlag: 1,
          noteMin: 36,
          noteMax: 72,
        },
      ],
      [[0]],
      [loop],
    );
    expect(parseInstHeaderAndTables(musicBuf).kind).toBe('music-instruments');
  });

  it('rejects bad magic, truncated headers, misaligned tone offsets, and out-of-range program indices', () => {
    expect(() => parseInstHeaderAndTables(new Uint8Array(12))).toThrow(InstError);

    const badMagic = new Uint8Array(INST_HEADER_BYTES + 32);
    expect(() => parseInstHeaderAndTables(badMagic)).toThrowError(/InvalidMagic|INST magic/i);

    const validChunk = makeLoopStream(2);
    const badToneIdx = buildSyntheticInst(
      [
        {
          adpcmRelOffset: 0,
          volumeRaw: 10000,
          fineTune: 0,
          centerNote: 72,
          oneshotDurationTicks: 0,
          pan: 64,
          reverbFlag: 0,
          noteMin: 60,
          noteMax: 60,
        },
      ],
      [[5]],
      [validChunk],
    );
    expect(() => parseInstHeaderAndTables(badToneIdx)).toThrow(InstError);
  });
});
