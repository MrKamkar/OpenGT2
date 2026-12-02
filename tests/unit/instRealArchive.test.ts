import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_VEHICLE_SFX_TONE_MAP } from '../../src/audio';
import {
  SPU_ADPCM_SAMPLES_PER_BLOCK,
  decodeInstBank,
  parseInstHeaderAndTables,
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

describe.skipIf(!HAS_REAL_VOL)('M11.5 INST real-archive verification on local_assets/GT2.VOL', () => {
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

  it('parses and classifies all 5 INST banks (319 tones, 62 programs) and validates loop/one-shot bijection', async () => {
    const insEntries = reader
      .getAllEntries()
      .filter((e) => e.kind === 'file' && e.path.endsWith('.ins'))
      .sort((a, b) => a.size - b.size);

    expect(insEntries.length).toBe(5);

    const kinds: string[] = [];
    let totalTones = 0;
    let totalPrograms = 0;
    let raceSfxPath: string | null = null;

    for (const entry of insEntries) {
      const bytes = await reader.read(entry.path);
      const parsed = parseInstHeaderAndTables(bytes);
      kinds.push(parsed.kind);
      totalTones += parsed.toneCount;
      totalPrograms += parsed.programCount;

      if (parsed.kind === 'race-sfx') {
        raceSfxPath = entry.path;
      }

      const decoded = decodeInstBank(bytes);
      for (const item of decoded.tones) {
        expect(item.decoded.samples.length).toBeGreaterThan(0);
        // Metadata loop indicator (oneshotDurationTicks === 0) matches ADPCM loop flags 319/319
        expect(item.tone.isLoopingByMetadata).toBe(item.decoded.loop.hasLoop);
        if (item.decoded.loop.hasLoop) {
          expect((item.decoded.loop.loopStartSample ?? -1) % SPU_ADPCM_SAMPLES_PER_BLOCK).toBe(0);
          expect((item.decoded.loop.loopEndSample ?? -1) % SPU_ADPCM_SAMPLES_PER_BLOCK).toBe(0);
        }
      }
    }

    expect(totalTones).toBe(319);
    expect(totalPrograms).toBe(62);
    expect(kinds).toEqual([
      'menu-sfx',
      'race-sfx',
      'music-instruments',
      'secondary-sfx',
      'music-instruments',
    ]);
    expect(raceSfxPath).not.toBeNull();

    // Verify all mapped default VehicleSfx tone indices exist and match loop/one-shot expectations
    if (raceSfxPath !== null) {
      const raceDecoded = decodeInstBank(await reader.read(raceSfxPath));
      const loopIndices = [
        DEFAULT_VEHICLE_SFX_TONE_MAP.tyreSquealTone,
        DEFAULT_VEHICLE_SFX_TONE_MAP.gravelRollTone,
        DEFAULT_VEHICLE_SFX_TONE_MAP.grassRollTone,
        DEFAULT_VEHICLE_SFX_TONE_MAP.kerbRumbleTone,
        DEFAULT_VEHICLE_SFX_TONE_MAP.windHissTone,
      ];
      for (const idx of loopIndices) {
        expect(idx).not.toBeNull();
        const tone = raceDecoded.tones[idx!];
        expect(tone).toBeDefined();
        expect(tone?.decoded.loop.hasLoop).toBe(true);
      }

      const oneShotIndices = [
        DEFAULT_VEHICLE_SFX_TONE_MAP.impactLightTone,
        DEFAULT_VEHICLE_SFX_TONE_MAP.impactHeavyTone,
        DEFAULT_VEHICLE_SFX_TONE_MAP.turboBlowOffTone,
      ];
      for (const idx of oneShotIndices) {
        expect(idx).not.toBeNull();
        const tone = raceDecoded.tones[idx!];
        expect(tone).toBeDefined();
        expect(tone?.decoded.loop.hasLoop).toBe(false);
      }
    }
  });
});
