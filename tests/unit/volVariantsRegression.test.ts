import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { diagnoseVolOpenError } from '../../src/app/volArchiveSession';
import {
  KNOWN_VOL_VARIANTS,
  VERIFIED_PAL_MULTI5_ENTRY_COUNT,
  VERIFIED_PAL_MULTI5_FILE_COUNT,
  VolError,
  VolReader,
  classifyVolVariant,
  describeVolVariant,
  isConservativeVolVariant,
  type VolEntry,
} from '../../src/formats/vol';
import {
  type ByteSource,
  BufferByteSource,
  CachedByteSource,
  SlicedByteSource,
  validateByteRange,
} from '../../src/io';
import {
  buildSyntheticVol,
  deterministicPayload,
  type SyntheticVolNode,
} from '../fixtures/buildVol';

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
        throw new RangeError(`Unexpected EOF at offset ${String(start + offset)}`);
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

function synthFile(name: string, seed: number): SyntheticVolNode {
  return { kind: 'file', name, data: deterministicPayload(32, seed) };
}

function buildDiscFixture(carparamFiles: readonly string[]): Uint8Array {
  const tree: SyntheticVolNode[] = [
    {
      kind: 'dir',
      name: 'carparam',
      children: carparamFiles.map((name, i) => synthFile(name, i + 1)),
    },
    {
      kind: 'dir',
      name: 'carobj',
      children: [synthFile('s0001.cdo.gz', 101), synthFile('s0001.cdp.gz', 102)],
    },
    {
      kind: 'dir',
      name: 'crsobj',
      children: [synthFile('t0001.tro.gz', 201), synthFile('t0001.trp.gz', 202)],
    },
    {
      kind: 'dir',
      name: 'engine',
      children: [synthFile('00001.es', 301)],
    },
    {
      kind: 'dir',
      name: 'sound',
      children: [synthFile('bank0.ins', 401)],
    },
  ];
  return buildSyntheticVol(tree).bytes;
}

describe('M12.6 — Multi-variant VOL regression suite (synthetic CI fixtures)', () => {
  it('recognizes known PAL, NTSC-U, NTSC-J Simulation and Arcade synthetic disc layouts without conservative mode', async () => {
    const cases: readonly {
      readonly label: string;
      readonly carparamFiles: readonly string[];
      readonly expectedVariant: string;
    }[] = [
      {
        label: 'PAL Simulation Disc (eng/fra)',
        carparamFiles: [
          'eng_gtmode_data.dat.gz',
          'eng_unistrdb.dat.gz',
          'fra_gtmode_data.dat.gz',
          'fra_unistrdb.dat.gz',
        ],
        expectedVariant: 'gt2-sim-pal',
      },
      {
        label: 'NTSC-U Simulation Disc (usa)',
        carparamFiles: ['usa_gtmode_data.dat.gz', 'usa_unistrdb.dat.gz'],
        expectedVariant: 'gt2-sim-ntsc-u',
      },
      {
        label: 'NTSC-J Simulation Disc (unprefixed + jpn)',
        carparamFiles: ['gtmode_data.dat.gz', 'jpn_unistrdb.dat.gz'],
        expectedVariant: 'gt2-sim-ntsc-j',
      },
      {
        label: 'Arcade Disc (arcade_data without gtmode_data)',
        carparamFiles: ['usa_arcade_data.dat.gz'],
        expectedVariant: 'gt2-arcade',
      },
    ];

    for (const tc of cases) {
      const bytes = buildDiscFixture(tc.carparamFiles);
      const reader = new VolReader();
      const info = await reader.open(new BufferByteSource(bytes));

      expect(info.warnings, tc.label).toEqual([]);
      expect(info.variant, tc.label).toBe(tc.expectedVariant);
      expect(isConservativeVolVariant(info.variant), tc.label).toBe(false);
      expect(describeVolVariant(info.variant), tc.label).toContain(tc.expectedVariant);
      reader.close();
    }
  });

  it('recognizes exact E3 PAL Multi-5 profile via header counts + all 7 DB prefixes', () => {
    const makeEntry = (filePath: string): VolEntry => ({
      path: filePath,
      kind: 'file',
      address: 0x800,
      size: 64,
      unixTime: 945_000_000,
      isGzip: filePath.endsWith('.gz'),
    });

    const entries: readonly VolEntry[] = [
      makeEntry('carparam/eng_gtmode_data.dat.gz'),
      makeEntry('carparam/fra_gtmode_data.dat.gz'),
      makeEntry('carparam/ger_gtmode_data.dat.gz'),
      makeEntry('carparam/ita_gtmode_data.dat.gz'),
      makeEntry('carparam/spa_gtmode_data.dat.gz'),
      makeEntry('carparam/usa_gtmode_data.dat.gz'),
      makeEntry('carparam/gtmode_data.dat.gz'),
      makeEntry('carparam/eng_unistrdb.dat.gz'),
      makeEntry('carobj/s0001.cdo.gz'),
      makeEntry('crsobj/t0001.tro.gz'),
      makeEntry('engine/00001.es'),
      makeEntry('sound/bank0.ins'),
    ];

    const result = classifyVolVariant({
      fileCount: VERIFIED_PAL_MULTI5_FILE_COUNT,
      entryCount: VERIFIED_PAL_MULTI5_ENTRY_COUNT,
      entries,
    });

    expect(result.variant).toBe('gt2-sim-pal-multi5');
    expect(result.confidence).toBe('E3');
    expect(result.conservativeMode).toBe(false);
    expect(result.detectedDbRegions).toEqual(['eng', 'fra', 'ger', 'ita', 'jp', 'spa', 'usa']);
    expect(KNOWN_VOL_VARIANTS.some((v) => v.id === 'gt2-sim-pal-multi5')).toBe(true);
  });

  it('opens unknown/custom/trimmed VOL variants cleanly in conservative mode without crashing', async () => {
    const customVol = buildSyntheticVol([
      {
        kind: 'dir',
        name: 'custom_mod',
        children: [synthFile('sample_a.bin', 1), synthFile('sample_b.dat', 2)],
      },
      { kind: 'dir', name: 'extra', children: [] },
      { kind: 'file', name: 'manifest.txt', data: deterministicPayload(16, 3) },
    ]);

    const reader = new VolReader();
    const info = await reader.open(new BufferByteSource(customVol.bytes));

    expect(info.warnings).toEqual([]);
    expect(info.variant).toBe('unknown');
    expect(isConservativeVolVariant(info.variant)).toBe(true);
    expect(describeVolVariant(info.variant)).toContain('conservative mode');
    expect(reader.list('').map((e) => e.path)).toEqual(['custom_mod', 'extra', 'manifest.txt']);
    expect(await reader.read('manifest.txt')).toEqual(deterministicPayload(16, 3));
    reader.close();

    // Partial archive with carparam/ only (no carobj/ or crsobj/) also stays in conservative mode.
    const partialDbOnly = buildSyntheticVol([
      {
        kind: 'dir',
        name: 'carparam',
        children: [synthFile('eng_gtmode_data.dat.gz', 7), synthFile('eng_unistrdb.dat.gz', 8)],
      },
      { kind: 'dir', name: 'empty', children: [] },
    ]);

    const reader2 = new VolReader();
    const info2 = await reader2.open(new BufferByteSource(partialDbOnly.bytes));
    expect(info2.variant).toBe('unknown');
    expect(isConservativeVolVariant(info2.variant)).toBe(true);
    reader2.close();

    // 3D assets without a recognized GT2 database pair also stay in conservative mode.
    const assetsWithoutDb = buildSyntheticVol([
      {
        kind: 'dir',
        name: 'carobj',
        children: [synthFile('s0001.cdo.gz', 11), synthFile('s0001.cdp.gz', 12)],
      },
      {
        kind: 'dir',
        name: 'crsobj',
        children: [synthFile('t0001.tro.gz', 13), synthFile('t0001.trp.gz', 14)],
      },
    ]);
    const reader3 = new VolReader();
    const info3 = await reader3.open(new BufferByteSource(assetsWithoutDb.bytes));
    expect(info3.variant).toBe('unknown');
    expect(isConservativeVolVariant(info3.variant)).toBe(true);
    reader3.close();

    // Mismatched DB region prefix (eng_gtmode_data + usa_unistrdb) stays in conservative mode.
    const mismatchedDb = buildSyntheticVol([
      {
        kind: 'dir',
        name: 'carparam',
        children: [synthFile('eng_gtmode_data.dat.gz', 15), synthFile('usa_unistrdb.dat.gz', 16)],
      },
      {
        kind: 'dir',
        name: 'carobj',
        children: [synthFile('s0001.cdo.gz', 17), synthFile('s0001.cdp.gz', 18)],
      },
    ]);
    const reader4 = new VolReader();
    const info4 = await reader4.open(new BufferByteSource(mismatchedDb.bytes));
    expect(info4.variant).toBe('unknown');
    expect(isConservativeVolVariant(info4.variant)).toBe(true);
    reader4.close();
  });

  it('recognizes car-only and track-only GT2 Simulation layouts when paired with a verified regional DB', async () => {
    const carOnlyPal = buildSyntheticVol([
      {
        kind: 'dir',
        name: 'carparam',
        children: [synthFile('eng_gtmode_data.dat.gz', 21), synthFile('eng_unistrdb.dat.gz', 22)],
      },
      {
        kind: 'dir',
        name: 'carobj',
        children: [synthFile('s0001.cdo.gz', 23), synthFile('s0001.cdp.gz', 24)],
      },
    ]);
    const carReader = new VolReader();
    const carInfo = await carReader.open(new BufferByteSource(carOnlyPal.bytes));
    expect(carInfo.warnings).toEqual([]);
    expect(carInfo.variant).toBe('gt2-sim-pal');
    expect(isConservativeVolVariant(carInfo.variant)).toBe(false);
    carReader.close();

    const trackOnlyNtscU = buildSyntheticVol([
      {
        kind: 'dir',
        name: 'carparam',
        children: [synthFile('usa_gtmode_data.dat.gz', 25), synthFile('usa_unistrdb.dat.gz', 26)],
      },
      {
        kind: 'dir',
        name: 'crsobj',
        children: [synthFile('t0001.tro.gz', 27), synthFile('t0001.trp.gz', 28)],
      },
    ]);
    const trackReader = new VolReader();
    const trackInfo = await trackReader.open(new BufferByteSource(trackOnlyNtscU.bytes));
    expect(trackInfo.warnings).toEqual([]);
    expect(trackInfo.variant).toBe('gt2-sim-ntsc-u');
    expect(isConservativeVolVariant(trackInfo.variant)).toBe(false);
    trackReader.close();
  });

  it('rejects corrupt, truncated, and big-endian GT2K headers with typed VolError and actionable diagnosis', async () => {
    const validBaseTree: readonly SyntheticVolNode[] = [
      { kind: 'dir', name: 'd', children: [synthFile('a.bin', 1)] },
      { kind: 'dir', name: 'empty', children: [] },
    ];

    const gt2kMagic = new Uint8Array([0x47, 0x54, 0x32, 0x4b, 0x00, 0x00, 0x00, 0x00]); // "GT2K\0\0\0\0"
    const invalidCases: readonly {
      readonly label: string;
      readonly bytes: Uint8Array;
      readonly expectedCode: string;
    }[] = [
      {
        label: 'Big-endian GT2K demo/prototype magic (unsupported)',
        bytes: buildSyntheticVol(validBaseTree, { magicOverride: gt2kMagic }).bytes,
        expectedCode: VolError.BadMagic,
      },
      {
        label: 'Random non-VOL binary blob',
        bytes: deterministicPayload(256, 99),
        expectedCode: VolError.BadMagic,
      },
      {
        label: 'Truncated header (< 16 bytes)',
        bytes: new Uint8Array([0x47, 0x54, 0x46, 0x53, 0x00, 0x00]),
        expectedCode: VolError.TruncatedHeader,
      },
      {
        label: 'Invalid header counts (totalEntries <= files)',
        bytes: buildSyntheticVol(validBaseTree, { filesOverride: 10, totalEntriesOverride: 5 }).bytes,
        expectedCode: VolError.InvalidHeaderCounts,
      },
      {
        label: 'Truncated offset table',
        bytes: buildSyntheticVol(validBaseTree, { truncateToBytes: 0x14 }).bytes,
        expectedCode: VolError.TruncatedOffsetTable,
      },
      {
        label: 'Corrupt TOC bounds (tocAddress >= firstFile)',
        bytes: buildSyntheticVol(validBaseTree, { tocOffsetOverride: 0xfffff800 }).bytes,
        expectedCode: VolError.InvalidTocBounds,
      },
      {
        label: 'Truncated TOC payload',
        bytes: buildSyntheticVol(validBaseTree, { truncateToBytes: 0x820 }).bytes,
        expectedCode: VolError.TruncatedToc,
      },
    ];

    for (const tc of invalidCases) {
      const reader = new VolReader();
      let caught: unknown = null;
      try {
        await reader.open(new BufferByteSource(tc.bytes));
      } catch (err: unknown) {
        caught = err;
      } finally {
        reader.close();
      }

      expect(caught, tc.label).toBeInstanceOf(VolError);
      expect((caught as VolError).code, tc.label).toBe(tc.expectedCode);

      const diagnosis = diagnoseVolOpenError(caught);
      expect(diagnosis.category, tc.label).toBe(tc.expectedCode);
      expect(diagnosis.title.length, tc.label).toBeGreaterThan(0);
      expect(diagnosis.summary.length, tc.label).toBeGreaterThan(0);
      expect(diagnosis.guidance.length, tc.label).toBeGreaterThan(0);
    }
  });
});

describe.skipIf(!HAS_REAL_VOL)('M12.6 — Real local_assets/GT2.VOL variant regression', () => {
  let fileHandle: FileHandle;
  let cachedSource: CachedByteSource;
  let reader: VolReader;
  let archiveSize = 0;

  beforeAll(async () => {
    fileHandle = await open(REAL_VOL_PATH, 'r');
    const st = await fileHandle.stat();
    archiveSize = st.size;
    cachedSource = new CachedByteSource(new NodeFileByteSource(fileHandle, archiveSize));
    reader = new VolReader();
    await reader.open(cachedSource, { lastModified: st.mtimeMs });
  });

  afterAll(async () => {
    reader?.close();
    if (fileHandle !== undefined) {
      await fileHandle.close();
    }
  });

  it('classifies local_assets/GT2.VOL as verified E3 gt2-sim-pal-multi5 without loading full archive into RAM', () => {
    const info = reader.getInfo();
    expect(info).not.toBeNull();
    if (info === null) {
      return;
    }

    expect(info.fileCount).toBe(VERIFIED_PAL_MULTI5_FILE_COUNT);
    expect(info.entryCount).toBe(VERIFIED_PAL_MULTI5_ENTRY_COUNT);
    expect(info.warnings).toEqual([]);
    expect(info.variant).toBe('gt2-sim-pal-multi5');
    expect(isConservativeVolVariant(info.variant)).toBe(false);

    const classification = classifyVolVariant({
      fileCount: info.fileCount,
      entryCount: info.entryCount,
      entries: reader.getAllEntries(),
    });
    expect(classification.confidence).toBe('E3');
    expect(classification.conservativeMode).toBe(false);
    expect(classification.detectedDbRegions).toEqual([
      'eng',
      'fra',
      'ger',
      'ita',
      'jp',
      'spa',
      'usa',
    ]);

    // Streaming guarantee: only header + offset table + TOC + fingerprint samples were read.
    const stats = cachedSource.getStats();
    expect(stats.bytesReadFromSource).toBeLessThan(archiveSize / 10);
  });
});
