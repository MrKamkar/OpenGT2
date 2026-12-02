import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ENGN_SPU_BASE_SAMPLE_RATE_HZ,
  SPU_ADPCM_SAMPLES_PER_BLOCK,
  computeEngnLayerMix,
  decodeEngnBank,
  formatEngineSoundId,
  parseEngnHeaderAndTable,
} from '../../src/formats/audio';
import {
  GTMODE_DATA_TABLE_SPECS,
  decodeCarDataTable,
  decodeCarEngineDataTable,
  getGtdbTable,
  parseGtdbLayout,
} from '../../src/formats/gtdb';
import { gunzip } from '../../src/formats/gzip';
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

describe.skipIf(!HAS_REAL_VOL)('M11.4 ENGN real-archive verification on local_assets/GT2.VOL', () => {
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

  it('parses all 2,747 ENGN banks, detects 1,026 stubs and 1 zeroed bank, and validates RPM/pitch invariants', async () => {
    const esEntries = reader
      .getAllEntries()
      .filter((e) => e.kind === 'file' && e.path.startsWith('engine/') && e.path.endsWith('.es'));

    expect(esEntries.length).toBe(2747);

    let stubCount = 0;
    let zeroedCount = 0;
    let populatedCount = 0;

    for (const entry of esEntries) {
      const bytes = await reader.read(entry.path);
      const parsed = parseEngnHeaderAndTable(bytes);
      if (parsed.isStub) {
        stubCount += 1;
      }
      if (!parsed.hasValidEntries) {
        zeroedCount += 1;
      } else {
        populatedCount += 1;
        // Every populated bank has strictly ascending referenceRpm and positive PS1 SPU sample rates
        for (let i = 0; i < parsed.entries.length; i += 1) {
          const rec = parsed.entries[i]!;
          expect(rec.valid).toBe(true);
          expect(rec.baseSampleRateHz).toBeGreaterThan(4000);
          expect(rec.baseSampleRateHz).toBeLessThan(ENGN_SPU_BASE_SAMPLE_RATE_HZ * 1.15);
          if (i > 0) {
            expect(rec.referenceRpm).toBeGreaterThan(parsed.entries[i - 1]!.referenceRpm);
          }
        }
      }
    }

    expect(stubCount).toBe(1026);
    expect(zeroedCount).toBe(1);
    expect(populatedCount).toBe(2746);
  });

  it('verifies 621/621 PAL cars link CarEngineData[+0x0A] to non-stub base and aspiration-matched exhaust banks', async () => {
    const gtdbEntry = reader
      .getAllEntries()
      .find((e) => e.kind === 'file' && e.path.endsWith('eng_gtmode_data.dat.gz'));
    expect(gtdbEntry).toBeDefined();
    if (gtdbEntry === undefined) {
      return;
    }

    const compressed = await reader.read(gtdbEntry.path);
    const unpacked = await gunzip(compressed);
    const layout = parseGtdbLayout(unpacked, GTMODE_DATA_TABLE_SPECS);
    const engineSlice = getGtdbTable(layout, 'CarEngineData');
    const carDataSlice = getGtdbTable(layout, 'CarData');
    expect(engineSlice).toBeDefined();
    expect(carDataSlice).toBeDefined();
    if (engineSlice === undefined || carDataSlice === undefined) {
      return;
    }
    const engines = decodeCarEngineDataTable(unpacked, engineSlice);
    const cars = decodeCarDataTable(unpacked, carDataSlice);

    expect(cars.length).toBe(621);

    const parsedCache = new Map<string, ReturnType<typeof parseEngnHeaderAndTable>>();
    const loadParsed = async (p: string) => {
      let cached = parsedCache.get(p);
      if (cached === undefined) {
        cached = parseEngnHeaderAndTable(await reader.read(p));
        parsedCache.set(p, cached);
      }
      return cached;
    };

    let turboMatches = 0;
    let naMatches = 0;
    const sampledDistinctSoundIds: number[] = [];

    for (const car of cars) {
      const engine = engines[car.enginePartId];
      expect(engine).toBeDefined();
      if (engine === undefined) {
        continue;
      }
      const sid = formatEngineSoundId(engine.unk_0x0a);
      const baseParsed = await loadParsed(`engine/${sid}.es`);
      expect(baseParsed.isStub).toBe(false);
      expect(baseParsed.hasValidEntries).toBe(true);

      const isStockTurbo = car.turboPart > 0;
      const exhaustSuffix = isStockTurbo ? '_t0' : '_n0';
      const exhaustParsed = await loadParsed(`engine/${sid}${exhaustSuffix}.es`);
      expect(exhaustParsed.isStub).toBe(false);
      if (isStockTurbo) {
        turboMatches += 1;
      } else {
        naMatches += 1;
      }

      if (sampledDistinctSoundIds.length < 5 && !sampledDistinctSoundIds.includes(engine.unk_0x0a)) {
        sampledDistinctSoundIds.push(engine.unk_0x0a);
      }
    }

    expect(turboMatches + naMatches).toBe(cars.length);

    // Decode and sweep RPM across 5 distinct real engine sound banks
    expect(sampledDistinctSoundIds.length).toBe(5);
    for (const sidNum of sampledDistinctSoundIds) {
      const sid = formatEngineSoundId(sidNum);
      const decoded = decodeEngnBank(await reader.read(`engine/${sid}.es`));
      expect(decoded.samples.length).toBeGreaterThanOrEqual(4);
      for (const s of decoded.samples) {
        expect(s.decoded.loop.hasLoop).toBe(true);
        expect((s.decoded.loop.loopStartSample ?? -1) % SPU_ADPCM_SAMPLES_PER_BLOCK).toBe(0);
        expect((s.decoded.loop.loopEndSample ?? -1) % SPU_ADPCM_SAMPLES_PER_BLOCK).toBe(0);
      }
      for (const rpm of [800, 2200, 4500, 6800, 8500]) {
        const mix = computeEngnLayerMix(decoded.bank.entries, rpm);
        const active = mix.filter((m) => m.weight > 0);
        expect(active.length).toBeGreaterThanOrEqual(1);
        expect(active.length).toBeLessThanOrEqual(2);
        const powerSum = active.reduce((acc, m) => acc + m.weight * m.weight, 0);
        expect(powerSum).toBeCloseTo(1, 5);
        expect(mix.every((m) => Number.isFinite(m.playbackRate) && m.playbackRate > 0)).toBe(true);
      }
    }
  });
});
