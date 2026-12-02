import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gunzip } from '../../src/formats/gzip';
import {
  buildCollisionMesh,
  buildTrackModel,
  parseTro,
  parseTrp,
  raycastCollisionMesh,
  type TrackMeshPart,
} from '../../src/formats/track';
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

function getStem(entryPath: string): string {
  const slashIdx = Math.max(entryPath.lastIndexOf('/'), entryPath.lastIndexOf('\\'));
  const fileName = slashIdx >= 0 ? entryPath.slice(slashIdx + 1) : entryPath;
  const firstDot = fileName.indexOf('.');
  return (firstDot >= 0 ? fileName.slice(0, firstDot) : fileName).toLowerCase();
}

function countHorizontalNormalSigns(parts: readonly TrackMeshPart[]): { up: number; down: number } {
  let up = 0;
  let down = 0;
  for (const part of parts) {
    const pos = part.positions;
    const idx = part.indices;
    for (let ti = 0; ti < part.triangleCount; ti += 1) {
      const i0 = idx[ti * 3]! * 3;
      const i1 = idx[ti * 3 + 1]! * 3;
      const i2 = idx[ti * 3 + 2]! * 3;
      const ax = pos[i1]! - pos[i0]!;
      const ay = pos[i1 + 1]! - pos[i0 + 1]!;
      const az = pos[i1 + 2]! - pos[i0 + 2]!;
      const bx = pos[i2]! - pos[i0]!;
      const by = pos[i2 + 1]! - pos[i0 + 1]!;
      const bz = pos[i2 + 2]! - pos[i0 + 2]!;
      const nx = ay * bz - az * by;
      const ny = az * bx - ax * bz;
      const nz = ax * by - ay * bx;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-6) {
        const nyNorm = ny / len;
        if (nyNorm > 0.7) up += 1;
        else if (nyNorm < -0.7) down += 1;
      }
    }
  }
  return { up, down };
}

describe.skipIf(!HAS_REAL_VOL)('Real GT2.VOL track parser & TrackModel integration (M8.4)', () => {
  let fileHandle: FileHandle;
  let cachedSource: CachedByteSource;
  let reader: VolReader;

  beforeAll(async () => {
    fileHandle = await open(REAL_VOL_PATH, 'r');
    const fileStats = await fileHandle.stat();
    const rawSource = new NodeFileByteSource(fileHandle, fileStats.size);
    cachedSource = new CachedByteSource(rawSource);
    reader = new VolReader();
    await reader.open(cachedSource, { lastModified: fileStats.mtimeMs });
  });

  afterAll(async () => {
    reader?.close();
    if (fileHandle !== undefined) {
      await fileHandle.close();
    }
  });

  it('parses all 126 .trp.gz + .tro.gz pairs and builds TrackModels with 0 errors and verified batching/winding', async () => {
    const files = reader.getAllEntries().filter((entry) => entry.kind === 'file');
    const troEntries = files.filter(
      (e) => e.path.toLowerCase().startsWith('crsobj/') && e.path.toLowerCase().endsWith('.tro.gz'),
    );
    const trpByStem = new Map(
      files
        .filter((e) => e.path.toLowerCase().startsWith('crsobj/') && e.path.toLowerCase().endsWith('.trp.gz'))
        .map((e) => [getStem(e.path), e]),
    );

    expect(troEntries).toHaveLength(126);

    let totalTims = 0;
    let totalSegments = 0;
    let totalWalls2D = 0;
    let totalLod1FallbackSegs = 0;
    let tracksWithLod1Fallback = 0;
    let totalPrimaryParts = 0;
    let totalPrimaryTriangles = 0;
    let totalNonEmptySegs = 0;
    let totalCollisionTris = 0;
    let totalCollisionGroundTris = 0;
    let totalCollisionBarriers = 0;
    let downwardRaycastHits = 0;
    let horizUp = 0;
    let horizDown = 0;

    for (let trackIdx = 0; trackIdx < troEntries.length; trackIdx += 1) {
      const troEntry = troEntries[trackIdx]!;
      const trpEntry = trpByStem.get(getStem(troEntry.path));
      expect(trpEntry).toBeDefined();

      const troRaw = await gunzip(await cachedSource.read(troEntry.address, troEntry.address + troEntry.size));
      const trpRaw = await gunzip(await cachedSource.read(trpEntry!.address, trpEntry!.address + trpEntry!.size));

      const trp = parseTrp(trpRaw);
      const tro = parseTro(troRaw);
      const model = buildTrackModel(tro, trp);
      const collision = buildCollisionMesh(tro);

      totalTims += trp.timCount;
      totalSegments += tro.segmentCount;
      for (const seg of tro.segments) {
        totalWalls2D += seg.walls2D.length;
      }

      let hadFallback = false;
      for (const segInfo of model.segments) {
        if (segInfo.subMeshRole === 'lod1-fallback') {
          totalLod1FallbackSegs += 1;
          hadFallback = true;
        }
        if (segInfo.subMeshRole !== 'empty') {
          totalNonEmptySegs += 1;
        }
      }
      if (hadFallback) tracksWithLod1Fallback += 1;

      totalPrimaryParts += model.render.length;
      for (const part of model.render) {
        totalPrimaryTriangles += part.triangleCount;
        expect(part.vertexCount).toBeGreaterThan(0);
        expect(part.triangleCount).toBeGreaterThan(0);
      }

      expect(Number.isFinite(model.bounds.min.x)).toBe(true);
      expect(Number.isFinite(model.bounds.max.x)).toBe(true);
      expect(model.textureAtlas).not.toBeNull();

      totalCollisionTris += collision.triangleCount;
      totalCollisionBarriers += collision.wallBarriers.length;
      for (let ti = 0; ti < collision.triangleCount; ti += 1) {
        const nx = collision.normals[ti * 3]!;
        const ny = collision.normals[ti * 3 + 1]!;
        const nz = collision.normals[ti * 3 + 2]!;
        expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 4);
        if (collision.surfaceTypes[ti] === 0) {
          totalCollisionGroundTris += 1;
        }
      }

      // Probe downward raycast from above the first non-empty segment centerline on the first 10 tracks.
      if (trackIdx < 10) {
        const firstNonEmpty = model.segments.find((s) => s.subMeshRole !== 'empty');
        if (firstNonEmpty !== undefined) {
          const hit = raycastCollisionMesh(
            collision,
            {
              x: firstNonEmpty.centerlineCenter.x,
              y: firstNonEmpty.bounds.max.y + 50,
              z: firstNonEmpty.centerlineCenter.z,
            },
            { x: 0, y: -1, z: 0 },
            200,
          );
          if (hit !== null) {
            downwardRaycastHits += 1;
          }
        }
      }

      const signs = countHorizontalNormalSigns(model.render);
      horizUp += signs.up;
      horizDown += signs.down;
    }

    expect(totalTims).toBe(14_138);
    expect(totalSegments).toBe(14_387);
    expect(totalWalls2D).toBe(80_433);
    expect(totalCollisionBarriers).toBe(80_433);
    expect(totalCollisionTris).toBeGreaterThan(1_000_000);
    expect(totalCollisionGroundTris).toBeGreaterThan(totalCollisionTris * 0.4);
    expect(downwardRaycastHits).toBeGreaterThanOrEqual(8);
    expect(totalLod1FallbackSegs).toBe(700);
    expect(tracksWithLod1Fallback).toBe(12);
    expect(totalPrimaryTriangles).toBeGreaterThan(1_000_000);
    // Normalized CCW winding makes > 95% of near-horizontal road/ground triangles face +Y up.
    expect(horizUp / (horizUp + horizDown)).toBeGreaterThan(0.95);
    // Per-vertex paletteIndices batching keeps parts compact (well under 8 parts per non-empty segment).
    expect(totalPrimaryParts / totalNonEmptySegs).toBeLessThan(8);
  }, 120_000);

  it.skipIf(!HAS_REAL_VOL)(
    'lifts dipping/coplanar ground overlay triangles on Catalog Track #0 cleanly above base asphalt without leaving overlay parts empty',
    async () => {
      const files = reader.getAllEntries().filter((entry) => entry.kind === 'file');
      const troEntries = files.filter(
        (e) => e.path.toLowerCase().startsWith('crsobj/') && e.path.toLowerCase().endsWith('.tro.gz'),
      );
      const trpByStem = new Map(
        files
          .filter((e) => e.path.toLowerCase().startsWith('crsobj/') && e.path.toLowerCase().endsWith('.trp.gz'))
          .map((e) => [getStem(e.path), e]),
      );
      const troEntry = troEntries[0]!;
      const trpEntry = trpByStem.get(getStem(troEntry.path))!;
      const tro = parseTro(await gunzip(await cachedSource.read(troEntry.address, troEntry.address + troEntry.size)));
      const trp = parseTrp(await gunzip(await cachedSource.read(trpEntry.address, trpEntry.address + trpEntry.size)));
      const model = buildTrackModel(tro, trp);

      const overlayParts = model.render.filter((p) => p.renderLayer === 'overlay');
      expect(overlayParts.length).toBeGreaterThan(0);

      // Build segment-indexed base ground triangles (ny > 0.7) to verify no overlay vertex dips below its base chord.
      interface BaseTri {
        readonly ax: number;
        readonly ay: number;
        readonly az: number;
        readonly bx: number;
        readonly by: number;
        readonly bz: number;
        readonly cx: number;
        readonly cy: number;
        readonly cz: number;
      }
      const baseBySeg = new Map<number, BaseTri[]>();
      for (const part of model.render) {
        if ((part.renderLayer ?? 'base') !== 'base') {
          continue;
        }
        let list = baseBySeg.get(part.segmentIndex);
        if (list === undefined) {
          list = [];
          baseBySeg.set(part.segmentIndex, list);
        }
        for (let ti = 0; ti < part.triangleCount; ti += 1) {
          const i0 = part.indices[ti * 3]! * 3;
          const i1 = part.indices[ti * 3 + 1]! * 3;
          const i2 = part.indices[ti * 3 + 2]! * 3;
          const ax = part.positions[i0]!;
          const ay = part.positions[i0 + 1]!;
          const az = part.positions[i0 + 2]!;
          const bx = part.positions[i1]!;
          const by = part.positions[i1 + 1]!;
          const bz = part.positions[i1 + 2]!;
          const cx = part.positions[i2]!;
          const cy = part.positions[i2 + 1]!;
          const cz = part.positions[i2 + 2]!;
          const ux = bx - ax;
          const uy = by - ay;
          const uz = bz - az;
          const vx = cx - ax;
          const vy = cy - ay;
          const vz = cz - az;
          const nx = uy * vz - uz * vy;
          const ny = uz * vx - ux * vz;
          const nz = ux * vy - uy * vx;
          const len = Math.hypot(nx, ny, nz);
          if (len > 1e-6 && ny / len > 0.7) {
            list.push({ ax, ay, az, bx, by, bz, cx, cy, cz });
          }
        }
      }

      let dippingCount = 0;
      let checkedVertices = 0;
      for (const part of overlayParts) {
        const tris = baseBySeg.get(part.segmentIndex);
        if (tris === undefined || tris.length === 0) {
          continue;
        }
        for (let vi = 0; vi < part.positions.length / 3; vi += 1) {
          const px = part.positions[vi * 3]!;
          const py = part.positions[vi * 3 + 1]!;
          const pz = part.positions[vi * 3 + 2]!;
          for (const t of tris) {
            const v0x = t.cx - t.ax;
            const v0z = t.cz - t.az;
            const v1x = t.bx - t.ax;
            const v1z = t.bz - t.az;
            const v2x = px - t.ax;
            const v2z = pz - t.az;
            const d00 = v0x * v0x + v0z * v0z;
            const d01 = v0x * v1x + v0z * v1z;
            const d02 = v0x * v2x + v0z * v2z;
            const d11 = v1x * v1x + v1z * v1z;
            const d12 = v1x * v2x + v1z * v2z;
            const denom = d00 * d11 - d01 * d01;
            if (Math.abs(denom) < 1e-8) {
              continue;
            }
            const u = (d11 * d02 - d01 * d12) / denom;
            const v = (d00 * d12 - d01 * d02) / denom;
            if (u >= -1e-4 && v >= -1e-4 && u + v <= 1 + 1e-4) {
              const chordY = t.ay + u * (t.cy - t.ay) + v * (t.by - t.ay);
              checkedVertices += 1;
              if (py >= chordY - 0.25 && py < chordY + 0.01 - 1e-4) {
                dippingCount += 1;
              }
            }
          }
        }
      }

      expect(checkedVertices).toBeGreaterThan(100);
      expect(dippingCount).toBe(0);
    },
  );
});
