import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gunzip } from '../../src/formats/gzip';
import { classifyFile } from '../../src/formats/registry';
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

const ENGN_MAGIC_LE = 0x4e474e45; // "ENGN"
const INST_MAGIC_LE = 0x54534e49; // "INST"
const SEQG_MAGIC_LE = 0x47514553; // "SEQG"
const VAGP_MAGIC_LE = 0x70474156; // "VAGp"
const PBAV_MAGIC_LE = 0x56414270; // "pBAV"
const SEQP_MAGIC_LE = 0x70514553; // "SEQp"

const ENGN_TABLE_OFFSET = 0x30;
const ENGN_ENTRY_BYTES = 16;
const INST_TONE_TABLE_OFFSET = 0x28;
const INST_TONE_ENTRY_BYTES = 20;
const SEQG_TRACK_COUNT = 16;
const SEQG_FIRST_TRACK_OFFSET = 0x54;

const SPU_ADPCM_BLOCK_BYTES = 16;
const SPU_ADPCM_MAX_FILTER = 4;
const SPU_ADPCM_MAX_SHIFT = 12;
const SPU_ADPCM_FLAG_END = 0x01;
const SPU_ADPCM_FLAG_LOOP_REPEAT = 0x02;
const SPU_ADPCM_FLAG_LOOP_START = 0x04;

const CAR_ENGINE_DATA_TABLE_INDEX = 6;
const CAR_ENGINE_DATA_STRIDE = 0x4c;
const CAR_ENGINE_DATA_SOUND_ID_OFFSET = 0x0a;

/**
 * Streaming random-access `ByteSource` backed by a Node `FileHandle`.
 * Never loads the entire archive into RAM (Rule 6 / §1.3).
 */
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

function isAllZeroBlock(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < SPU_ADPCM_BLOCK_BYTES; i += 1) {
    if (bytes[offset + i] !== 0) {
      return false;
    }
  }
  return true;
}

describe.skipIf(!HAS_REAL_VOL)('M11.1 read-only audio inventory on local_assets/GT2.VOL', () => {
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

  it('catalogs all 3 audio families (ENGN, INST, SEQG) and confirms zero standard VAGp/pBAV/SEQp files', async () => {
    const entries = reader.getAllEntries().filter((entry) => entry.kind === 'file');

    let engnCount = 0;
    let instCount = 0;
    let seqgCount = 0;
    let standardPs1AudioCount = 0;

    for (const entry of entries) {
      if (entry.size < 4) {
        continue;
      }
      const head = await reader.readRange(entry.path, 0, Math.min(16, entry.size));
      const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
      const magic = dv.getUint32(0, true);

      if (magic === ENGN_MAGIC_LE) {
        engnCount += 1;
        expect(classifyFile({ path: entry.path, headBytes: head }).id).toBe('engn');
      } else if (magic === INST_MAGIC_LE) {
        instCount += 1;
        expect(classifyFile({ path: entry.path, headBytes: head }).id).toBe('inst');
      } else if (magic === SEQG_MAGIC_LE) {
        seqgCount += 1;
        expect(classifyFile({ path: entry.path, headBytes: head }).id).toBe('seqg');
      } else if (magic === VAGP_MAGIC_LE || magic === PBAV_MAGIC_LE || magic === SEQP_MAGIC_LE) {
        standardPs1AudioCount += 1;
      }
    }

    expect(engnCount).toBe(2747);
    expect(instCount).toBe(5);
    expect(seqgCount).toBe(10);
    expect(standardPs1AudioCount).toBe(0);
  }, 30_000);

  it('verifies ENGN framing, 16 B alignment, loop flags, and SPU-ADPCM block invariants across all 2,747 banks', async () => {
    const esEntries = reader
      .getAllEntries()
      .filter(
        (entry) => entry.kind === 'file' && entry.path.startsWith('engine/') && entry.path.endsWith('.es'),
      );
    expect(esEntries).toHaveLength(2747);

    let totalEntries = 0;
    let totalUniqueStreams = 0;
    let totalBlocks = 0;
    let totalPayloadBlocks = 0;
    let badFilterCount = 0;
    let badShiftCount = 0;
    let nonMonotonicFiles = 0;
    let sharedOffsetEntries = 0;

    for (const entry of esEntries) {
      const buf = await reader.read(entry.path);
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

      expect(dv.getUint32(0x00, true)).toBe(ENGN_MAGIC_LE);
      const headerSize = dv.getUint32(0x08, true);
      const adpcmSize = dv.getUint32(0x10, true);
      const adpcmOffset = dv.getUint32(0x14, true);
      const sampleCount = dv.getUint32(0x18, true);
      const tableOffset = dv.getUint32(0x1c, true);

      expect(headerSize).toBe(adpcmOffset);
      expect(tableOffset).toBe(ENGN_TABLE_OFFSET);
      expect(tableOffset + sampleCount * ENGN_ENTRY_BYTES).toBe(adpcmOffset);
      expect(adpcmOffset + adpcmSize).toBe(buf.byteLength);
      expect(adpcmSize % SPU_ADPCM_BLOCK_BYTES).toBe(0);
      totalPayloadBlocks += adpcmSize / SPU_ADPCM_BLOCK_BYTES;

      const relOffsets: number[] = [];
      for (let i = 0; i < sampleCount; i += 1) {
        const recOff = tableOffset + i * ENGN_ENTRY_BYTES;
        expect(dv.getUint16(recOff + 0x0a, true)).toBe(0);
        const relOff = dv.getUint32(recOff + 0x0c, true);
        expect(relOff % SPU_ADPCM_BLOCK_BYTES).toBe(0);
        expect(relOff).toBeLessThan(adpcmSize);
        relOffsets.push(relOff);
        totalEntries += 1;
      }

      let isNonMonotonic = false;
      for (let i = 1; i < relOffsets.length; i += 1) {
        const prev = relOffsets[i - 1] ?? 0;
        const curr = relOffsets[i] ?? 0;
        if (curr < prev) {
          isNonMonotonic = true;
        }
        if (curr === prev) {
          sharedOffsetEntries += 1;
        }
      }
      if (isNonMonotonic) {
        nonMonotonicFiles += 1;
      }

      const uniqueSorted = [...new Set(relOffsets)].sort((a, b) => a - b);
      for (let i = 0; i < uniqueSorted.length; i += 1) {
        const startRel = uniqueSorted[i] ?? 0;
        const nextRel = i + 1 < uniqueSorted.length ? (uniqueSorted[i + 1] ?? adpcmSize) : adpcmSize;
        const startAbs = adpcmOffset + startRel;
        expect(isAllZeroBlock(buf, startAbs)).toBe(true);

        let cur = startAbs;
        let sawLoopStart = false;
        let endFlags = -1;
        while (cur + SPU_ADPCM_BLOCK_BYTES <= adpcmOffset + adpcmSize) {
          const b0 = buf[cur] ?? 0;
          const flags = buf[cur + 1] ?? 0;
          const shift = b0 & 0x0f;
          const filter = b0 >>> 4;
          if (filter > SPU_ADPCM_MAX_FILTER) {
            badFilterCount += 1;
          }
          if (shift > SPU_ADPCM_MAX_SHIFT) {
            badShiftCount += 1;
          }
          totalBlocks += 1;
          if ((flags & SPU_ADPCM_FLAG_LOOP_START) !== 0) {
            sawLoopStart = true;
          }
          cur += SPU_ADPCM_BLOCK_BYTES;
          if ((flags & SPU_ADPCM_FLAG_END) !== 0) {
            endFlags = flags;
            break;
          }
        }

        expect(sawLoopStart).toBe(true);
        expect(endFlags).toBe(SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT);
        expect(cur).toBe(adpcmOffset + nextRel);
        totalUniqueStreams += 1;
      }
    }

    expect(totalEntries).toBe(14258);
    expect(totalUniqueStreams).toBe(13232);
    expect(nonMonotonicFiles).toBe(6);
    expect(sharedOffsetEntries).toBe(1026);
    expect(totalBlocks).toBe(6703078);
    expect(totalPayloadBlocks).toBe(6703078);
    expect(badFilterCount).toBe(0);
    expect(badShiftCount).toBe(0);
  }, 60_000);

  it('verifies INST and SEQG container framing, tone/program tables, and ADPCM integrity', async () => {
    const allFiles = reader.getAllEntries().filter((entry) => entry.kind === 'file');
    const insEntries = allFiles.filter(
      (entry) => entry.path.startsWith('sound/') && entry.path.endsWith('.ins'),
    );
    const seqEntries = allFiles.filter(
      (entry) => entry.path.startsWith('sound/') && entry.path.endsWith('.seq'),
    );

    expect(insEntries).toHaveLength(5);
    expect(seqEntries).toHaveLength(10);

    let totalTones = 0;
    let totalPrograms = 0;
    let totalInstBlocks = 0;
    let badFilterCount = 0;
    let badShiftCount = 0;

    for (const entry of insEntries) {
      const buf = await reader.read(entry.path);
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

      expect(dv.getUint32(0x00, true)).toBe(INST_MAGIC_LE);
      const headerSize = dv.getUint32(0x08, true);
      const adpcmSize = dv.getUint32(0x10, true);
      const adpcmOffset = dv.getUint32(0x14, true);
      const toneCount = dv.getUint32(0x18, true);
      const toneTableOffset = dv.getUint32(0x1c, true);
      const programCount = dv.getUint32(0x20, true);
      const programTableOffset = dv.getUint32(0x24, true);

      expect(headerSize).toBe(adpcmOffset);
      expect(adpcmOffset + adpcmSize).toBe(buf.byteLength);
      expect(adpcmSize % SPU_ADPCM_BLOCK_BYTES).toBe(0);
      expect(toneTableOffset).toBe(INST_TONE_TABLE_OFFSET);
      expect(toneTableOffset + toneCount * INST_TONE_ENTRY_BYTES).toBe(programTableOffset);

      for (let i = 0; i < toneCount; i += 1) {
        const relOff = dv.getUint16(toneTableOffset + i * INST_TONE_ENTRY_BYTES, true) * 8;
        expect(relOff % SPU_ADPCM_BLOCK_BYTES).toBe(0);
        expect(relOff).toBeLessThan(adpcmSize);
        expect(isAllZeroBlock(buf, adpcmOffset + relOff)).toBe(true);

        let cur = adpcmOffset + relOff;
        let foundEnd = false;
        while (cur + SPU_ADPCM_BLOCK_BYTES <= adpcmOffset + adpcmSize) {
          const flags = buf[cur + 1] ?? 0;
          cur += SPU_ADPCM_BLOCK_BYTES;
          if ((flags & SPU_ADPCM_FLAG_END) !== 0) {
            foundEnd = true;
            break;
          }
        }
        expect(foundEnd).toBe(true);
        totalTones += 1;
      }

      let referencedToneCount = 0;
      for (let i = 0; i < programCount; i += 1) {
        const ptr = dv.getUint32(programTableOffset + i * 4, true);
        expect(ptr).toBeGreaterThanOrEqual(programTableOffset + programCount * 4);
        expect(ptr).toBeLessThan(adpcmOffset);
        const refCount = buf[ptr] ?? 0;
        for (let j = 0; j < refCount; j += 1) {
          const toneIndex = buf[ptr + 4 + j] ?? toneCount;
          expect(toneIndex).toBeLessThan(toneCount);
        }
        referencedToneCount += refCount;
        totalPrograms += 1;
      }
      expect(referencedToneCount).toBe(toneCount);

      for (let off = adpcmOffset; off + SPU_ADPCM_BLOCK_BYTES <= adpcmOffset + adpcmSize; off += SPU_ADPCM_BLOCK_BYTES) {
        const b0 = buf[off] ?? 0;
        if (b0 >>> 4 > SPU_ADPCM_MAX_FILTER) {
          badFilterCount += 1;
        }
        if ((b0 & 0x0f) > SPU_ADPCM_MAX_SHIFT) {
          badShiftCount += 1;
        }
        totalInstBlocks += 1;
      }
    }

    expect(totalTones).toBe(319);
    expect(totalPrograms).toBe(62);
    expect(totalInstBlocks).toBe(51948);
    expect(badFilterCount).toBe(0);
    expect(badShiftCount).toBe(0);

    for (const entry of seqEntries) {
      const buf = await reader.read(entry.path);
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      expect(dv.getUint32(0x00, true)).toBe(SEQG_MAGIC_LE);
      expect(dv.getUint32(0x14, true)).toBe(SEQG_FIRST_TRACK_OFFSET);

      let prevOff = SEQG_FIRST_TRACK_OFFSET;
      for (let t = 0; t < SEQG_TRACK_COUNT; t += 1) {
        const off = dv.getUint32(0x14 + t * 4, true);
        expect(off).toBeGreaterThanOrEqual(prevOff);
        expect(off).toBeLessThan(buf.byteLength);
        prevOff = off;
      }
    }
  }, 30_000);

  it('records E1 empirical match of CarEngineData[+0x0A] to engine/<5-digit>.es across all 13 DB files', async () => {
    const entries = reader.getAllEntries();
    const numericIds = new Set<number>();
    for (const entry of entries) {
      const match = /^engine\/(\d{5})\.es$/.exec(entry.path);
      if (match?.[1] !== undefined) {
        numericIds.add(Number(match[1]));
      }
    }
    expect(numericIds.size).toBe(305);

    const dbEntries = entries.filter(
      (entry) =>
        entry.kind === 'file' &&
        entry.path.startsWith('carparam/') &&
        /(gtmode_data|arcade_data|license_data)\.dat\.gz$/.test(entry.path),
    );
    expect(dbEntries).toHaveLength(13);

    let totalRows = 0;
    let matchedRows = 0;
    const referencedIds = new Set<number>();

    for (const dbEntry of dbEntries) {
      const compressed = await reader.read(dbEntry.path);
      const unpacked = await gunzip(compressed);
      const dv = new DataView(unpacked.buffer, unpacked.byteOffset, unpacked.byteLength);
      const tableOff = dv.getUint32(8 + CAR_ENGINE_DATA_TABLE_INDEX * 8, true);
      const tableSize = dv.getUint32(8 + CAR_ENGINE_DATA_TABLE_INDEX * 8 + 4, true);
      expect(tableSize % CAR_ENGINE_DATA_STRIDE).toBe(0);

      const rowCount = tableSize / CAR_ENGINE_DATA_STRIDE;
      for (let r = 0; r < rowCount; r += 1) {
        const soundId = dv.getUint16(tableOff + r * CAR_ENGINE_DATA_STRIDE + CAR_ENGINE_DATA_SOUND_ID_OFFSET, true);
        totalRows += 1;
        referencedIds.add(soundId);
        if (numericIds.has(soundId)) {
          matchedRows += 1;
        }
      }
    }

    expect(totalRows).toBe(4678);
    expect(matchedRows).toBe(4678);
    expect(referencedIds.size).toBe(283);
  }, 30_000);
});
