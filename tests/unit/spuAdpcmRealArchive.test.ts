import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SPU_ADPCM_SAMPLES_PER_BLOCK,
  decodeSpuAdpcm,
  int16PcmToFloat32,
} from '../../src/formats/audio';
import { VolReader } from '../../src/formats/vol';
import {
  type ByteSource,
  CachedByteSource,
  SlicedByteSource,
  validateByteRange,
} from '../../src/io';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REAL_VOL_PATH = path.resolve(PROJECT_ROOT, 'local_assets', 'GT2.VOL');
const HAS_REAL_VOL = existsSync(REAL_VOL_PATH);

const ENGN_TABLE_OFFSET = 0x30;
const ENGN_ENTRY_BYTES = 16;
const INST_TONE_TABLE_OFFSET = 0x28;
const INST_TONE_ENTRY_BYTES = 20;

class NodeFileByteSource implements ByteSource {
  readonly size: number;
  private readonly handle: FileHandle;

  constructor(handle: FileHandle, size: number) {
    this.handle = handle;
    this.size = size;
  }

  async read(start: number, end: number): Promise<Uint8Array> {
    validateByteRange(start, end, this.size);
    const length = end - start;
    if (length === 0) {
      return new Uint8Array(0);
    }

    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await this.handle.read(out, offset, length - offset, start + offset);
      if (bytesRead === 0) {
        throw new RangeError(
          `Unexpected EOF while reading [${String(start)}, ${String(end)}) at offset ${String(start + offset)}`,
        );
      }
      offset += bytesRead;
    }
    return out;
  }

  slice(start: number, end: number): ByteSource {
    validateByteRange(start, end, this.size);
    return new SlicedByteSource(this, start, end);
  }
}

function peakAbsoluteInt16(samples: Int16Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.abs(samples[i] ?? 0);
    if (v > peak) {
      peak = v;
    }
  }
  return peak;
}

describe.skipIf(!HAS_REAL_VOL)('M11.2 SPU-ADPCM decoding on local_assets/GT2.VOL', () => {
  let fileHandle: FileHandle;
  let reader: VolReader;

  beforeAll(async () => {
    fileHandle = await open(REAL_VOL_PATH, 'r');
    const stats = await fileHandle.stat();
    const rawSource = new NodeFileByteSource(fileHandle, stats.size);
    const cachedSource = new CachedByteSource(rawSource, {
      windowSize: 256 * 1024,
      maxWindows: 64,
    });
    reader = new VolReader();
    await reader.open(cachedSource);
  });

  afterAll(async () => {
    await fileHandle.close();
  });

  it('decodes sampled ENGN engine loops into finite non-silent PCM with valid 28-sample loop boundaries', async () => {
    const esEntries = reader
      .getAllEntries()
      .filter((entry) => entry.kind === 'file' && entry.path.startsWith('engine/') && entry.path.endsWith('.es'))
      .sort((a, b) => a.size - b.size);

    expect(esEntries.length).toBe(2747);

    // Sample 10 banks spread across the full file-size distribution (smallest to largest).
    const sampleIndices = [0, 1, 250, 750, 1200, 1600, 2000, 2400, 2745, 2746];
    let decodedStreams = 0;

    for (const idx of sampleIndices) {
      const entry = esEntries[idx];
      expect(entry).toBeDefined();
      if (entry === undefined) {
        continue;
      }

      const buf = await reader.read(entry.path);
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const adpcmSize = dv.getUint32(0x10, true);
      const adpcmOffset = dv.getUint32(0x14, true);
      const sampleCount = dv.getUint32(0x18, true);

      const seenRelOffsets = new Set<number>();
      for (let i = 0; i < sampleCount; i += 1) {
        const relOff = dv.getUint32(ENGN_TABLE_OFFSET + i * ENGN_ENTRY_BYTES + 0x0c, true);
        if (seenRelOffsets.has(relOff)) {
          continue;
        }
        seenRelOffsets.add(relOff);

        const decoded = decodeSpuAdpcm(buf, {
          byteOffset: adpcmOffset + relOff,
          byteLength: adpcmSize - relOff,
          stopOnEndFlag: true,
        });

        expect(decoded.endedByFlag).toBe(true);
        expect(decoded.samples.length).toBeGreaterThan(SPU_ADPCM_SAMPLES_PER_BLOCK);
        expect(decoded.samples.length % SPU_ADPCM_SAMPLES_PER_BLOCK).toBe(0);
        expect(decoded.loop.hasLoop).toBe(true);
        expect(decoded.loop.loopStartSample).not.toBeNull();
        expect(decoded.loop.loopEndSample).toBe(decoded.samples.length);
        const loopStart = decoded.loop.loopStartSample ?? -1;
        const loopEnd = decoded.loop.loopEndSample ?? -1;
        expect(loopStart % SPU_ADPCM_SAMPLES_PER_BLOCK).toBe(0);
        expect(loopEnd % SPU_ADPCM_SAMPLES_PER_BLOCK).toBe(0);
        expect(loopStart).toBeGreaterThan(0);
        expect(loopStart).toBeLessThan(loopEnd);

        const peak = peakAbsoluteInt16(decoded.samples);
        expect(peak).toBeGreaterThan(100);

        const floats = int16PcmToFloat32(decoded.samples);
        let nonFiniteCount = 0;
        let minVal = Infinity;
        let maxVal = -Infinity;
        for (let s = 0; s < floats.length; s += 1) {
          const val = floats[s] ?? Number.NaN;
          if (!Number.isFinite(val)) {
            nonFiniteCount += 1;
          } else {
            if (val < minVal) minVal = val;
            if (val > maxVal) maxVal = val;
          }
        }
        expect(nonFiniteCount).toBe(0);
        expect(minVal).toBeGreaterThanOrEqual(-1);
        expect(maxVal).toBeLessThan(1);

        // Also validate steady-state loop-history settling produces finite, identical-length PCM.
        const settled = decodeSpuAdpcm(buf, {
          byteOffset: adpcmOffset + relOff,
          byteLength: adpcmSize - relOff,
          stopOnEndFlag: true,
          settleLoopState: true,
        });
        expect(settled.samples.length).toBe(decoded.samples.length);
        expect(settled.loop).toEqual(decoded.loop);
        expect(peakAbsoluteInt16(settled.samples)).toBeGreaterThan(100);

        decodedStreams += 1;
      }
    }

    expect(decodedStreams).toBeGreaterThanOrEqual(40);
  }, 30_000);

  it('decodes all 319 INST bank tones (both one-shot and looping) cleanly without sentinel bleed', async () => {
    const insEntries = reader
      .getAllEntries()
      .filter((entry) => entry.kind === 'file' && entry.path.startsWith('sound/') && entry.path.endsWith('.ins'));
    expect(insEntries).toHaveLength(5);

    let loopingTones = 0;
    let oneShotTones = 0;

    for (const entry of insEntries) {
      const buf = await reader.read(entry.path);
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const adpcmSize = dv.getUint32(0x10, true);
      const adpcmOffset = dv.getUint32(0x14, true);
      const toneCount = dv.getUint32(0x18, true);

      for (let i = 0; i < toneCount; i += 1) {
        const relOff = dv.getUint16(INST_TONE_TABLE_OFFSET + i * INST_TONE_ENTRY_BYTES, true) * 8;
        const decoded = decodeSpuAdpcm(buf, {
          byteOffset: adpcmOffset + relOff,
          byteLength: adpcmSize - relOff,
          stopOnEndFlag: true,
        });

        expect(decoded.endedByFlag).toBe(true);
        expect(decoded.samples.length).toBeGreaterThan(0);
        expect(decoded.samples.length % SPU_ADPCM_SAMPLES_PER_BLOCK).toBe(0);
        expect(peakAbsoluteInt16(decoded.samples)).toBeGreaterThan(0);

        if (decoded.loop.hasLoop) {
          loopingTones += 1;
          const ls = decoded.loop.loopStartSample ?? -1;
          const le = decoded.loop.loopEndSample ?? -1;
          expect(ls % SPU_ADPCM_SAMPLES_PER_BLOCK).toBe(0);
          expect(le % SPU_ADPCM_SAMPLES_PER_BLOCK).toBe(0);
          expect(ls).toBeGreaterThanOrEqual(0);
          expect(ls).toBeLessThan(le);
        } else {
          oneShotTones += 1;
          expect(decoded.loop.loopEndSample).toBeNull();
        }
      }
    }

    expect(loopingTones + oneShotTones).toBe(319);
    expect(loopingTones).toBeGreaterThan(0);
    expect(oneShotTones).toBeGreaterThan(0);
  }, 30_000);
});
