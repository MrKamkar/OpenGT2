import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gunzip } from '../../src/formats/gzip';
import { buildTrackModel, parseTro } from '../../src/formats/track';
import { VolReader } from '../../src/formats/vol';
import {
  LapTracker,
  RaceStandings,
  resolveTrackCourse,
  sampleClosedPolylineAtDistance,
} from '../../src/game';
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

describe.skipIf(!HAS_REAL_VOL)(
  'Real GT2.VOL course centerline, checkpoints, and standings continuity (M10.2–M10.3)',
  () => {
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

    it('resolves exact closed-loop centerlines across all 126 circuits and completes clean simulated laps on standard circuits', async () => {
      const troEntries = reader
        .getAllEntries()
        .filter(
          (entry) =>
            entry.kind === 'file' &&
            entry.path.toLowerCase().startsWith('crsobj/') &&
            entry.path.toLowerCase().endsWith('.tro.gz'),
        );

      expect(troEntries).toHaveLength(126);

      let standardCircuitsChecked = 0;
      let jumpReturnCircuits = 0;
      let maxLengthDeltaMeters = 0;

      // Sample indices include forward, permuted-index (#11, #13, #14), and reverse (#17, #20) circuits.
      const lapSimSampleSet = new Set([0, 1, 2, 3, 4, 11, 13, 14, 20, 29, 30, 50, 75, 100]);

      for (let i = 0; i < troEntries.length; i += 1) {
        const entry = troEntries[i]!;
        const raw = await gunzip(
          await cachedSource.read(entry.address, entry.address + entry.size),
        );
        const tro = parseTro(raw);
        const model = buildTrackModel(tro, undefined, {
          includeLod1: false,
          includeCollision: false,
        });

        const course = resolveTrackCourse(model);
        expect(course.lineSource).toBe('segments');
        expect(course.centerline.length).toBeGreaterThanOrEqual(4);
        expect(course.checkpoints).toHaveLength(4);

        const lenDelta = Math.abs(course.totalLengthMeters - model.trackLengthMeters);
        if (lenDelta > maxLengthDeltaMeters) {
          maxLengthDeltaMeters = lenDelta;
        }
        expect(lenDelta).toBeLessThan(0.01);

        for (const cp of course.checkpoints) {
          expect(Math.hypot(cp.normal.x, cp.normal.z)).toBeCloseTo(1, 5);
          expect(cp.normal.y).toBe(0);
        }

        if (course.hasJumpReturnEdge) {
          jumpReturnCircuits += 1;
          continue;
        }

        standardCircuitsChecked += 1;
        if (!lapSimSampleSet.has(i)) {
          continue;
        }

        const lapTracker = new LapTracker({
          checkpoints: course.checkpoints,
          targetLaps: 1,
        });
        const standings = new RaceStandings({ centerline: course.centerline });

        const startDist = 10;
        const startPos = sampleClosedPolylineAtDistance(
          course.centerline,
          course.cumulativeLengthsMeters,
          startDist,
        ).point;
        const initLap = lapTracker.registerRacer('sim', startPos);
        standings.registerRacer('sim', startPos, { lapStarted: initLap.lapStarted });

        const stepMeters = 8;
        const dt = 0.2; // 40 m/s
        const totalSteps = Math.ceil((course.totalLengthMeters + 25) / stepMeters);
        let prevLapProg = standings.getRacerProjection('sim').lapProgressMeters;
        let wrapSeen = false;

        for (let step = 1; step <= totalSteps; step += 1) {
          const dist = startDist + step * stepMeters;
          const sample = sampleClosedPolylineAtDistance(
            course.centerline,
            course.cumulativeLengthsMeters,
            dist,
          );
          const prevProj = standings.getRacerProjection('sim');
          lapTracker.updateRacer(
            'sim',
            { position: sample.point, trackForwardDir: prevProj.tangent },
            dt,
          );
          const snap = lapTracker.getRacerSnapshot('sim');
          const proj = standings.updateRacer('sim', {
            position: sample.point,
            completedLaps: snap.completedLaps,
            lapStarted: snap.lapStarted,
            finished: snap.finished,
            finishTimeSec: snap.finishTimeSec,
          });

          expect(snap.shortcutCount).toBe(0);
          expect(snap.wrongWay).toBe(false);
          if (!snap.finished) {
            if (proj.lapProgressMeters < prevLapProg - course.totalLengthMeters * 0.5) {
              wrapSeen = true;
            } else {
              expect(proj.lapProgressMeters).toBeGreaterThanOrEqual(prevLapProg - 2);
            }
            prevLapProg = proj.lapProgressMeters;
          }
          if (snap.finished) {
            break;
          }
        }

        const finalLap = lapTracker.getRacerSnapshot('sim');
        expect(finalLap.finished).toBe(true);
        expect(finalLap.completedLaps).toBe(1);
        expect(finalLap.shortcutCount).toBe(0);
        expect(finalLap.lapTimesSec).toHaveLength(1);
        expect(wrapSeen || finalLap.finished).toBe(true);
      }

      expect(standardCircuitsChecked).toBeGreaterThanOrEqual(100);
      expect(standardCircuitsChecked + jumpReturnCircuits).toBe(126);
      expect(maxLengthDeltaMeters).toBeLessThan(0.01);
    }, 60_000);
  },
);
