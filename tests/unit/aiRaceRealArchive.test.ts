import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildCarModel, parseCdo } from '../../src/formats/car';
import {
  buildCarAssetIndex,
  buildCarCatalogFromBuffers,
  findGtdbEntries,
  pairGtdbRegionVariants,
  selectDefaultGtdbVariant,
} from '../../src/formats/gtdb';
import { gunzip } from '../../src/formats/gzip';
import { buildTrackModel, parseTro } from '../../src/formats/track';
import { VolReader } from '../../src/formats/vol';
import {
  AiController,
  LapTracker,
  type RaceOpponentCandidate,
  RaceStandings,
  buildAiTrackProfile,
  buildRaceStartGrid,
  resolveTrackCourse,
  selectRaceOpponents,
} from '../../src/game';
import {
  type ByteSource,
  CachedByteSource,
  SlicedByteSource,
  validateByteRange,
} from '../../src/io';
import {
  type CarCollisionBody,
  CollisionIndex,
  FIXED_DT,
  VEC3_FORWARD,
  VehicleSimulation,
  buildCarPhysicsSpec,
  quatRotateVec3,
  resolveMultiCarCollisions,
} from '../../src/physics';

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

interface RealRaceResult {
  readonly trackIndex: number;
  readonly finishTimesSec: readonly number[];
  readonly finalPositions: readonly { readonly x: number; readonly z: number }[];
  readonly totalCarCarContacts: number;
  readonly maxStallSeconds: number;
  readonly totalRecoveries: number;
}

describe.skipIf(!HAS_REAL_VOL)(
  'Real GT2.VOL 5 consecutive full 3-lap 6-car AI races & car-car collisions (M10.4–M10.5)',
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

    it(
      'completes 5 consecutive 3-lap races with 5 AI opponents (6 cars total) without stalls, fly-aways, or determinism drift',
      async () => {
        const allEntries = reader.getAllEntries();
        const gtdbArchive = findGtdbEntries(allEntries);
        const variants = pairGtdbRegionVariants(gtdbArchive);
        const defaultVariant = selectDefaultGtdbVariant(variants);
        expect(defaultVariant).toBeDefined();

        const gtDataRaw = await gunzip(
          await cachedSource.read(
            defaultVariant!.gtmodeData.address,
            defaultVariant!.gtmodeData.address + defaultVariant!.gtmodeData.size,
          ),
        );
        const unistrRaw =
          defaultVariant!.unistrdb !== null
            ? await gunzip(
                await cachedSource.read(
                  defaultVariant!.unistrdb.address,
                  defaultVariant!.unistrdb.address + defaultVariant!.unistrdb.size,
                ),
              )
            : undefined;

        const catalog = buildCarCatalogFromBuffers(
          gtDataRaw,
          unistrRaw ?? null,
          defaultVariant!.region,
        );
        const carAssetIndex = buildCarAssetIndex(allEntries);

        const candidates: RaceOpponentCandidate[] = [];
        for (const carEntry of catalog.listCars()) {
          const resolved = carAssetIndex.resolve(carEntry.carId);
          if (resolved.dayModel !== null && resolved.code !== null) {
            candidates.push({ carEntry, bodyCode: resolved.code });
          }
        }
        expect(candidates.length).toBeGreaterThan(200);

        const troEntries = allEntries.filter(
          (entry) =>
            entry.kind === 'file' &&
            entry.path.toLowerCase().startsWith('crsobj/') &&
            entry.path.toLowerCase().endsWith('.tro.gz'),
        );
        expect(troEntries).toHaveLength(126);

        const cdoPathByBody = new Map<string, (typeof allEntries)[number]>();
        for (const e of allEntries) {
          if (e.kind === 'file' && e.path.toLowerCase().startsWith('carobj/') && e.path.toLowerCase().endsWith('.cdo.gz')) {
            const stem = e.path.slice('carobj/'.length, -'.cdo.gz'.length).toLowerCase();
            cdoPathByBody.set(stem, e);
          }
        }

        const cdoCache = new Map<string, ReturnType<typeof buildCarModel>>();
        const loadCarModelByBody = async (bodyCode: string) => {
          const cached = cdoCache.get(bodyCode);
          if (cached !== undefined) {
            return cached;
          }
          const entry = cdoPathByBody.get(bodyCode);
          if (entry === undefined) {
            throw new Error(`Missing CDO for body ${bodyCode}`);
          }
          const raw = await gunzip(
            await cachedSource.read(entry.address, entry.address + entry.size),
          );
          const model = buildCarModel(parseCdo(raw));
          cdoCache.set(bodyCode, model);
          return model;
        };

        // Pick 5 anonymized stock cars spanning realistic street sports classes (180..320 PS)
        const sportsPool = candidates.filter((c) => {
          const ps = c.carEntry.engine?.ps ?? 0;
          const wt = c.carEntry.dimensions?.weightKg ?? 0;
          return ps >= 180 && ps <= 320 && wt >= 950 && wt <= 1600;
        });
        expect(sportsPool.length).toBeGreaterThanOrEqual(20);

        // 5 anonymized closed standard circuits (covering short, medium, and technical layouts)
        const circuitIndices = [3, 8, 7, 11, 0] as const;

        const runFullThreeLapRace = async (
          raceIdx: number,
          trackIndex: number,
        ): Promise<RealRaceResult> => {
          const troEntry = troEntries[trackIndex]!;
          const troBytes = await gunzip(
            await cachedSource.read(troEntry.address, troEntry.address + troEntry.size),
          );
          const trackModel = buildTrackModel(parseTro(troBytes), undefined, {
            includeLod1: false,
            includeCollision: true,
          });
          expect(trackModel.collision).toBeDefined();

          const course = resolveTrackCourse(trackModel);
          expect(course.hasJumpReturnEdge).toBe(false);

          const colIndex = new CollisionIndex(trackModel.collision!);
          const trackProfile = buildAiTrackProfile(course, { collisionIndex: colIndex });

          const playerCandidate = sportsPool[(raceIdx * 7) % sportsPool.length]!;
          const selectedOpponents = selectRaceOpponents({
            playerCar: playerCandidate.carEntry,
            playerBodyCode: playerCandidate.bodyCode,
            candidates,
            count: 5,
          });
          expect(selectedOpponents).toHaveLength(5);

          const roster = [
            ...selectedOpponents.map((opp, idx) => ({
              id: `ai-${String(idx)}`,
              carEntry: opp.carEntry,
              bodyCode: opp.bodyCode,
              skill: opp.skill,
              laneOffset: opp.preferredLaneOffsetMeters,
            })),
            {
              id: 'player',
              carEntry: playerCandidate.carEntry,
              bodyCode: playerCandidate.bodyCode,
              skill: 0.93,
              laneOffset: 0,
            },
          ];

          const specs = await Promise.all(
            roster.map(async (r) => {
              const carModel = await loadCarModelByBody(r.bodyCode);
              return buildCarPhysicsSpec(r.carEntry, { carModel });
            }),
          );

          const gridSlots = buildRaceStartGrid(course, trackProfile, colIndex, {
            slotCount: 6,
            comHeightsMeters: specs.map((s) => s.comHeightMeters),
          });
          expect(gridSlots).toHaveLength(6);

          const racers = roster.map((r, idx) => {
            const slot = gridSlots[idx]!;
            const spec = specs[idx]!;
            const sim = new VehicleSimulation(spec, colIndex, {
              initialPosition: slot.position,
              initialYawRad: slot.yawRad,
              transmissionMode: 'auto',
              absEnabled: true,
            });
            const ctrl = new AiController({
              racerId: r.id,
              trackProfile,
              spec,
              skill: r.skill,
              preferredLaneOffsetMeters: r.laneOffset,
            });
            ctrl.reset(slot.position);
            return {
              id: r.id,
              gridOrder: idx,
              spec,
              sim,
              ctrl,
              body: sim.createCarCollisionBody(r.id),
              stallTimerSec: 0,
              maxStallSec: 0,
            };
          });

          const lapTracker = new LapTracker({
            checkpoints: course.checkpoints,
            targetLaps: 3,
          });
          const standings = new RaceStandings({ centerline: course.centerline });

          for (let i = 0; i < racers.length; i += 1) {
            const r = racers[i]!;
            const pos = r.sim.getPose().position;
            const ls = lapTracker.registerRacer(r.id, pos, { startBehindFinish: true });
            standings.registerRacer(r.id, pos, {
              gridOrder: r.gridOrder,
              lapStarted: ls.lapStarted,
            });
          }

          // Pre-allocated scratch buffers matching DriveSession's low-allocation 120 Hz loop
          const bodies: CarCollisionBody[] = racers.map((r) => r.body);
          const nearby = racers.map((r) => ({
            id: r.id,
            position: { x: 0, y: 0, z: 0 },
            linearVelocity: { x: 0, y: 0, z: 0 },
            halfWidthMeters: r.spec.halfExtents.x,
            halfLengthMeters: r.spec.halfExtents.z,
            finished: false,
          }));

          const minAllowedY = trackModel.bounds.min.y - 10;
          const maxAllowedY = trackModel.bounds.max.y + 15;
          const maxSimSeconds = Math.max(360, Math.ceil((trackProfile.totalLengthMeters * 3) / 16));
          const maxSteps = Math.round(maxSimSeconds / FIXED_DT);
          let totalCarCarContacts = 0;
          let allFinished = false;

          for (let step = 0; step < maxSteps; step += 1) {
            for (let i = 0; i < 6; i += 1) {
              const r = racers[i]!;
              const sn = r.sim.getSnapshot();
              const nb = nearby[i]!;
              nb.position.x = sn.pose.position.x;
              nb.position.y = sn.pose.position.y;
              nb.position.z = sn.pose.position.z;
              nb.linearVelocity.x = sn.linearVelocity.x;
              nb.linearVelocity.y = sn.linearVelocity.y;
              nb.linearVelocity.z = sn.linearVelocity.z;
              nb.finished = lapTracker.getRacerSnapshot(r.id).finished;
            }

            for (let i = 0; i < 6; i += 1) {
              const r = racers[i]!;
              const sn = r.sim.getSnapshot();
              const lapSnap = lapTracker.getRacerSnapshot(r.id);
              const controls = r.ctrl.step(
                {
                  position: sn.pose.position,
                  orientation: sn.pose.orientation,
                  linearVelocity: sn.linearVelocity,
                  angularVelocity: sn.angularVelocity,
                  forwardSpeedMps: sn.forwardSpeedMps,
                  gear: sn.gear,
                  wallCollisionCount: sn.wallCollisionCount,
                },
                nearby,
                FIXED_DT,
                { finished: lapSnap.finished },
              );
              r.sim.stepFixed(controls, FIXED_DT);
            }

            for (let i = 0; i < 6; i += 1) {
              racers[i]!.sim.syncCarCollisionBody(bodies[i]!);
            }
            const colSummary = resolveMultiCarCollisions(bodies, 2);
            if (colSummary.pairCollisionCount > 0) {
              totalCarCarContacts += colSummary.pairCollisionCount;
              for (let i = 0; i < 6; i += 1) {
                const b = bodies[i]!;
                if (b.collided) {
                  racers[i]!.sim.applyExternalCarCollisionResponse(
                    b.deltaPosX,
                    b.deltaPosZ,
                    b.deltaVelX,
                    b.deltaVelZ,
                    b.deltaYawRate,
                  );
                }
              }
            }

            let finishedCount = 0;
            for (let i = 0; i < 6; i += 1) {
              const r = racers[i]!;
              const pose = r.sim.getPose();
              const sn = r.sim.getSnapshot();

              if (
                !Number.isFinite(pose.position.x) ||
                !Number.isFinite(pose.position.y) ||
                !Number.isFinite(pose.position.z) ||
                pose.position.y < minAllowedY ||
                pose.position.y > maxAllowedY
              ) {
                throw new Error(
                  `Race #${String(raceIdx + 1)} (Track #${String(trackIndex)}) car ${r.id} invalid/fly-away pose at step ${String(step)}: y=${String(pose.position.y)}`,
                );
              }

              const prevProj = standings.getRacerProjection(r.id);
              const fwdDir = quatRotateVec3(pose.orientation, VEC3_FORWARD);
              lapTracker.updateRacer(
                r.id,
                {
                  position: pose.position,
                  forwardDir: fwdDir,
                  trackForwardDir: prevProj.tangent,
                },
                FIXED_DT,
              );
              const lapSnap = lapTracker.getRacerSnapshot(r.id);
              standings.updateRacer(r.id, {
                position: pose.position,
                completedLaps: lapSnap.completedLaps,
                lapStarted: lapSnap.lapStarted,
                finished: lapSnap.finished,
                finishTimeSec: lapSnap.finishTimeSec,
              });

              if (lapSnap.finished) {
                finishedCount += 1;
                r.stallTimerSec = 0;
              } else if (step > 180) {
                // After initial launch, monitor for permanent stalls
                if (Math.abs(sn.forwardSpeedMps) < 1.0) {
                  r.stallTimerSec += FIXED_DT;
                  if (r.stallTimerSec > r.maxStallSec) {
                    r.maxStallSec = r.stallTimerSec;
                  }
                } else {
                  r.stallTimerSec = 0;
                }
              }
            }

            if (finishedCount === 6) {
              allFinished = true;
              break;
            }
          }

          const finalStandings = standings.getStandings();
          if (!allFinished) {
            const diag = racers.map((r) => {
              const ls = lapTracker.getRacerSnapshot(r.id);
              const aiSn = r.ctrl.getSnapshot();
              const simSn = r.sim.getSnapshot();
              const arcDist = aiSn.sampleIndex * trackProfile.sampleSpacingMeters;
              const fwd = quatRotateVec3(simSn.pose.orientation, VEC3_FORWARD);
              const idx = aiSn.sampleIndex;
              const hdg = fwd.x * trackProfile.tanX[idx]! + fwd.z * trackProfile.tanZ[idx]!;
              const dy = simSn.pose.position.y - trackProfile.posY[idx]!;
              return `${r.id}: laps=${String(ls.completedLaps)} fin=${String(ls.finished)} cp=${String(ls.nextCheckpointIndex)} s=${arcDist.toFixed(0)}/${trackProfile.totalLengthMeters.toFixed(0)} lat=${aiSn.lateralOffsetMeters.toFixed(1)} dy=${dy.toFixed(2)} hdg=${hdg.toFixed(2)} g=${String(simSn.gear)} spd=${simSn.forwardSpeedMps.toFixed(1)} tgt=${aiSn.targetSpeedMps.toFixed(1)} mode=${aiSn.mode} rec=${String(aiSn.recoveryCount)} maxStall=${r.maxStallSec.toFixed(1)}s wall=${String(simSn.wallCollisionCount)}`;
            });
            throw new Error(
              `Race #${String(raceIdx + 1)} (Track #${String(trackIndex)}, len=${trackProfile.totalLengthMeters.toFixed(0)}m) did not finish in ${String(maxSimSeconds)}s:\n${diag.join('\n')}`,
            );
          }
          expect(allFinished).toBe(true);
          expect(finalStandings.map((s) => s.position)).toEqual([1, 2, 3, 4, 5, 6]);
          for (let i = 0; i < 6; i += 1) {
            expect(finalStandings[i]!.finished).toBe(true);
            expect(finalStandings[i]!.completedLaps).toBe(3);
            expect(finalStandings[i]!.finishTimeSec).not.toBeNull();
            if (i > 0) {
              expect(finalStandings[i]!.finishTimeSec!).toBeGreaterThanOrEqual(
                finalStandings[i - 1]!.finishTimeSec!,
              );
            }
          }

          let maxStallSeconds = 0;
          let totalRecoveries = 0;
          for (const r of racers) {
            maxStallSeconds = Math.max(maxStallSeconds, r.maxStallSec);
            totalRecoveries += r.ctrl.getSnapshot().recoveryCount;
          }
          // No car may remain permanently stalled
          expect(maxStallSeconds).toBeLessThan(12.0);

          return {
            trackIndex,
            finishTimesSec: racers.map((r) => lapTracker.getRacerSnapshot(r.id).finishTimeSec!),
            finalPositions: racers.map((r) => {
              const p = r.sim.getPose().position;
              return { x: p.x, z: p.z };
            }),
            totalCarCarContacts,
            maxStallSeconds,
            totalRecoveries,
          };
        };

        const results: RealRaceResult[] = [];
        for (let r = 0; r < circuitIndices.length; r += 1) {
          results.push(await runFullThreeLapRace(r, circuitIndices[r]!));
        }
        expect(results).toHaveLength(5);

        // Determinism check: repeat Race #1 and assert exact bit-identical outcomes across all 6 cars
        const replayRace0 = await runFullThreeLapRace(0, circuitIndices[0]!);
        expect(replayRace0.finishTimesSec).toEqual(results[0]!.finishTimesSec);
        expect(replayRace0.finalPositions).toEqual(results[0]!.finalPositions);
        expect(replayRace0.totalCarCarContacts).toBe(results[0]!.totalCarCarContacts);
      },
      300_000,
    );
  },
);
