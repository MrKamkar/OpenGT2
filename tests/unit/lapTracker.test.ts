import { describe, expect, it } from 'vitest';
import type { TrackModel, TrackPlane, TrackSegmentInfo, Vec3 } from '../../src/formats/track';
import {
  LapTracker,
  resolveTrackCourse,
  type LapTrackerEvent,
} from '../../src/game';

/**
 * Builds a clean 4-checkpoint rectangular circuit in XZ (`100 m x 100 m`, CCW viewed from +Y?
 * Wait: `(0,0) -> (0,-100) -> (100,-100) -> (100,0) -> (0,0)`):
 * - CP0 (Start/Finish): (0, 0, -50), normal (0, 0, -1)
 * - CP1 (Top straight): (50, 0, -100), normal (1, 0, 0)
 * - CP2 (Right straight): (100, 0, -50), normal (0, 0, 1)
 * - CP3 (Bottom straight): (50, 0, 0), normal (-1, 0, 0)
 */
function createSquareCheckpoints(width = 30): TrackPlane[] {
  return [
    { point: { x: 0, y: 0, z: -50 }, normal: { x: 0, y: 0, z: -1 }, width },
    { point: { x: 50, y: 0, z: -100 }, normal: { x: 1, y: 0, z: 0 }, width },
    { point: { x: 100, y: 0, z: -50 }, normal: { x: 0, y: 0, z: 1 }, width },
    { point: { x: 50, y: 0, z: 0 }, normal: { x: -1, y: 0, z: 0 }, width },
  ];
}

/**
 * Samples a point along the 400 m square perimeter starting at `(0, 0, -50)` moving `-Z -> +X -> +Z -> -X`.
 */
function sampleSquareCircuit(distanceMeters: number): Vec3 {
  let s = distanceMeters % 400;
  if (s < 0) s += 400;
  if (s < 50) return { x: 0, y: 0, z: -50 - s };
  if (s < 150) return { x: s - 50, y: 0, z: -100 };
  if (s < 250) return { x: 100, y: 0, z: -100 + (s - 150) };
  if (s < 350) return { x: 100 - (s - 250), y: 0, z: 0 };
  return { x: 0, y: 0, z: -(s - 350) };
}

function makeMinimalTrackModel(overrides: Partial<TrackModel>): TrackModel {
  return {
    coordinateSystem: {
      right: '+X',
      up: '+Y',
      forward: '-Z',
      unitsPerMeter: 64,
      unitMeters: 1 / 64,
      windingOrder: 'ccw',
    },
    render: [],
    lod1Render: [],
    segments: [],
    bounds: { min: { x: 0, y: 0, z: -100 }, max: { x: 100, y: 5, z: 0 } },
    textureAtlas: null,
    startGrid: [],
    checkpoints: [],
    trackLengthMeters: 400,
    warnings: [],
    ...overrides,
  };
}

describe('LapTracker & resolveTrackCourse (M10.2)', () => {
  it('tracks ordered checkpoints, exact sub-step lap times, best/last lap, and finishes at targetLaps', () => {
    const tracker = new LapTracker({
      checkpoints: createSquareCheckpoints(),
      targetLaps: 3,
    });

    // Spawn 5 m ahead of Start/Finish (s = 5 m)
    tracker.registerRacer('player', sampleSquareCircuit(5));
    expect(tracker.getRacerSnapshot('player').lapStarted).toBe(true);
    expect(tracker.getRacerSnapshot('player').currentLap).toBe(1);

    const dt = 0.05;
    let dist = 5;
    const allEvents: LapTrackerEvent[] = [];

    // Drive 3 laps at different speeds: Lap 1 = 40 m/s, Lap 2 = 50 m/s, Lap 3 = 45 m/s
    for (let step = 0; step < 800; step += 1) {
      const snap = tracker.getRacerSnapshot('player');
      if (snap.finished) {
        break;
      }
      const speed = snap.completedLaps === 0 ? 40 : snap.completedLaps === 1 ? 50 : 45;
      dist += speed * dt;
      allEvents.push(...tracker.updateRacer('player', { position: sampleSquareCircuit(dist) }, dt));
    }

    const finalSnap = tracker.getRacerSnapshot('player');
    expect(finalSnap.finished).toBe(true);
    expect(finalSnap.completedLaps).toBe(3);
    expect(finalSnap.currentLap).toBe(3);
    expect(finalSnap.lapTimesSec).toHaveLength(3);
    expect(finalSnap.shortcutCount).toBe(0);
    expect(finalSnap.currentLapInvalid).toBe(false);

    // Lap 1 covered 395 m at 40 m/s = 9.875 s; Lap 2 covered 400 m at 50 m/s = 8.000 s; Lap 3 ~400 m at 45 m/s = 8.889 s
    expect(finalSnap.lapTimesSec[0]).toBeCloseTo(395 / 40, 2);
    expect(finalSnap.lapTimesSec[1]).toBeCloseTo(400 / 50, 2);
    expect(finalSnap.lapTimesSec[2]).toBeCloseTo(400 / 45, 2);
    expect(finalSnap.bestLapTimeSec).toBeCloseTo(finalSnap.lapTimesSec[1]!, 6);
    expect(finalSnap.lastLapTimeSec).toBeCloseTo(finalSnap.lapTimesSec[2]!, 6);
    expect(finalSnap.finishTimeSec).toBeCloseTo(
      finalSnap.lapTimesSec[0]! + finalSnap.lapTimesSec[1]! + finalSnap.lapTimesSec[2]!,
      4,
    );
    expect(finalSnap.totalRaceTimeSec).toBeCloseTo(finalSnap.finishTimeSec!, 6);

    const lapCompleteEvents = allEvents.filter((e) => e.kind === 'lap-completed');
    expect(lapCompleteEvents).toHaveLength(3);
    expect(lapCompleteEvents[2]).toMatchObject({ kind: 'lap-completed', finished: true, completedLaps: 3 });

    // Further updates after finish do not mutate totalRaceTimeSec or completedLaps
    const frozenTime = finalSnap.totalRaceTimeSec;
    expect(tracker.updateRacer('player', { position: sampleSquareCircuit(dist + 20) }, dt)).toEqual([]);
    expect(tracker.getRacerSnapshot('player').totalRaceTimeSec).toBe(frozenTime);
    expect(tracker.getRacerSnapshot('player').completedLaps).toBe(3);
  });

  it('arms Lap 1 cleanly without shortcut warning when starting from a grid slot behind Start/Finish', () => {
    const tracker = new LapTracker({
      checkpoints: createSquareCheckpoints(),
      targetLaps: 2,
    });

    // Spawn 10 m behind CP0 (CP0 is at z = -50 with normal -Z, so z = -40 is behind)
    const initSnap = tracker.registerRacer('grid-car', { x: 0, y: 0, z: -40 });
    expect(initSnap.lapStarted).toBe(false);
    expect(initSnap.completedLaps).toBe(0);

    // Launch forward across CP0 to z = -60
    const ev = tracker.updateRacer('grid-car', { position: { x: 0, y: 0, z: -60 } }, 0.5);
    expect(ev).toEqual([{ kind: 'lap-armed', racerId: 'grid-car', checkpointIndex: 0 }]);

    const armed = tracker.getRacerSnapshot('grid-car');
    expect(armed.lapStarted).toBe(true);
    expect(armed.completedLaps).toBe(0);
    expect(armed.shortcutCount).toBe(0);
    expect(armed.currentLapInvalid).toBe(false);
  });

  it('never tunnels past a checkpoint at high speed and rejects reverse crossings', () => {
    const tracker = new LapTracker({
      checkpoints: createSquareCheckpoints(),
      targetLaps: 1,
    });

    tracker.registerRacer('fast', { x: 0, y: 0, z: -55 });

    // Reverse across CP0 (z = -55 -> -45): must NOT trigger or count
    expect(tracker.updateRacer('fast', { position: { x: 0, y: 0, z: -45 } }, 0.1)).toEqual([]);
    expect(tracker.getRacerSnapshot('fast').completedLaps).toBe(0);

    // High-speed forward jump across CP1 (x = 10 -> 90 in a single step at z = -100)
    tracker.updateRacer('fast', { position: { x: 10, y: 0, z: -100 } }, 0.1);
    const cp1Ev = tracker.updateRacer('fast', { position: { x: 90, y: 0, z: -100 } }, 0.1);
    expect(cp1Ev).toEqual([
      { kind: 'checkpoint-cleared', racerId: 'fast', checkpointIndex: 1, clearedCount: 1, totalRequired: 3 },
    ]);

    // Reverse back across CP1 (x = 90 -> 10): ignored
    expect(tracker.updateRacer('fast', { position: { x: 10, y: 0, z: -100 } }, 0.1)).toEqual([]);
    expect(tracker.getRacerSnapshot('fast').nextCheckpointIndex).toBe(2);
  });

  it('detects skipped checkpoints and Start/Finish shortcuts, blocks lap increment, and recovers on next valid lap', () => {
    const tracker = new LapTracker({
      checkpoints: createSquareCheckpoints(),
      targetLaps: 2,
    });
    tracker.registerRacer('cutter', { x: 0, y: 0, z: -60 });

    // Pass CP1 validly
    tracker.updateRacer('cutter', { position: { x: 40, y: 0, z: -100 } }, 0.1);
    const ev1 = tracker.updateRacer('cutter', { position: { x: 60, y: 0, z: -100 } }, 0.1);
    expect(ev1[0]?.kind).toBe('checkpoint-cleared');
    expect(tracker.getRacerSnapshot('cutter').nextCheckpointIndex).toBe(2);

    // Cut across infield skipping CP2 -> cross CP3 directly (x = 60 -> 40 at z = 0)
    tracker.updateRacer('cutter', { position: { x: 60, y: 0, z: 0 } }, 0.1);
    const evShortcut = tracker.updateRacer('cutter', { position: { x: 40, y: 0, z: 0 } }, 0.1);
    expect(evShortcut).toEqual([
      { kind: 'shortcut-detected', racerId: 'cutter', checkpointIndex: 3, expectedCheckpointIndex: 2 },
    ]);
    expect(tracker.getRacerSnapshot('cutter').currentLapInvalid).toBe(true);
    expect(tracker.getRacerSnapshot('cutter').shortcutCount).toBe(1);
    expect(tracker.getRacerSnapshot('cutter').nextCheckpointIndex).toBe(2);

    // Now cross Start/Finish (z = -40 -> -60 at x = 0): must NOT count lap!
    tracker.updateRacer('cutter', { position: { x: 0, y: 0, z: -40 } }, 0.1);
    const evFinishCut = tracker.updateRacer('cutter', { position: { x: 0, y: 0, z: -60 } }, 0.1);
    expect(evFinishCut).toEqual([
      { kind: 'shortcut-detected', racerId: 'cutter', checkpointIndex: 0, expectedCheckpointIndex: 2 },
    ]);
    expect(tracker.getRacerSnapshot('cutter').completedLaps).toBe(0);
    expect(tracker.getRacerSnapshot('cutter').shortcutCount).toBe(2);
    expect(tracker.getRacerSnapshot('cutter').nextCheckpointIndex).toBe(1);

    // Now drive a full clean lap (CP1 -> CP2 -> CP3 -> CP0): recovers and completes Lap 1!
    let dist = 10;
    for (let i = 0; i < 45; i += 1) {
      dist += 10;
      tracker.updateRacer('cutter', { position: sampleSquareCircuit(dist) }, 0.2);
    }
    const recovered = tracker.getRacerSnapshot('cutter');
    expect(recovered.completedLaps).toBe(1);
    expect(recovered.currentLap).toBe(2);
    expect(recovered.currentLapInvalid).toBe(false);
    expect(recovered.lapTimesSec).toHaveLength(1);
  });

  it('enforces lateral gate width and vertical overpass clearance', () => {
    const tracker = new LapTracker({
      checkpoints: createSquareCheckpoints(20), // half-width = 10 m
      maxVerticalGateOffsetMeters: 5,
    });
    tracker.registerRacer('car', { x: 40, y: 0, z: -120 });

    // Cross CP1 plane outside lateral width (z = -120 is 20 m away from CP1 z = -100 > 10 m)
    expect(tracker.updateRacer('car', { position: { x: 60, y: 0, z: -120 } }, 0.1)).toEqual([]);
    expect(tracker.getRacerSnapshot('car').nextCheckpointIndex).toBe(1);

    // Cross CP1 plane on an overpass 10 m above (y = 10 > 5 m vertical tolerance)
    tracker.updateRacer('car', { position: { x: 40, y: 10, z: -100 } }, 0.1);
    expect(tracker.updateRacer('car', { position: { x: 60, y: 10, z: -100 } }, 0.1)).toEqual([]);
    expect(tracker.getRacerSnapshot('car').nextCheckpointIndex).toBe(1);

    // Cross CP1 cleanly inside lateral & vertical gate bounds
    tracker.updateRacer('car', { position: { x: 40, y: 1, z: -105 } }, 0.1);
    const hit = tracker.updateRacer('car', { position: { x: 60, y: 1, z: -105 } }, 0.1);
    expect(hit[0]?.kind).toBe('checkpoint-cleared');
  });

  it('detects wrong-way driving with hysteresis and clears promptly on forward recovery', () => {
    const tracker = new LapTracker({
      checkpoints: createSquareCheckpoints(),
      wrongWaySpeedThresholdMps: 2.0,
      wrongWayHoldSeconds: 0.4,
    });
    tracker.registerRacer('driver', { x: 0, y: 0, z: -60 });

    // Drive backward along +Z (opposite CP0 normal -Z) at 10 m/s for 0.3 s -> not yet triggered
    let z = -60;
    for (let i = 0; i < 3; i += 1) {
      z += 1.0;
      tracker.updateRacer(
        'driver',
        { position: { x: 0, y: 0, z }, trackForwardDir: { x: 0, y: 0, z: -1 } },
        0.1,
      );
    }
    expect(tracker.getRacerSnapshot('driver').wrongWay).toBe(false);

    // Continue backward another 0.2 s (total 0.5 s >= 0.4 s) -> wrongWay active!
    for (let i = 0; i < 2; i += 1) {
      z += 1.0;
      tracker.updateRacer(
        'driver',
        { position: { x: 0, y: 0, z }, trackForwardDir: { x: 0, y: 0, z: -1 } },
        0.1,
      );
    }
    expect(tracker.getRacerSnapshot('driver').wrongWay).toBe(true);

    // Recover driving forward along -Z at 10 m/s -> clears immediately
    z -= 1.0;
    tracker.updateRacer(
      'driver',
      { position: { x: 0, y: 0, z }, trackForwardDir: { x: 0, y: 0, z: -1 } },
      0.1,
    );
    expect(tracker.getRacerSnapshot('driver').wrongWay).toBe(false);
  });

  it('supports 6 independent racers concurrently (ready for M10.4)', () => {
    const tracker = new LapTracker({
      checkpoints: createSquareCheckpoints(),
      targetLaps: 2,
    });
    const racerIds = ['p1', 'ai1', 'ai2', 'ai3', 'ai4', 'ai5'];
    const speeds = [55, 50, 48, 45, 42, 40];
    const dists = [5, 5, 5, 5, 5, 5];

    for (const id of racerIds) {
      tracker.registerRacer(id, sampleSquareCircuit(5));
    }

    const dt = 0.1;
    for (let step = 0; step < 180; step += 1) {
      for (let i = 0; i < racerIds.length; i += 1) {
        dists[i] = dists[i]! + speeds[i]! * dt;
        tracker.updateRacer(racerIds[i]!, { position: sampleSquareCircuit(dists[i]!) }, dt);
      }
    }

    const snaps = tracker.getAllSnapshots();
    expect(snaps).toHaveLength(6);
    // Fastest racers finished 2 laps, slowest (40 m/s * 18 s = 720 m < 795 m) still on Lap 2
    expect(tracker.getRacerSnapshot('p1').finished).toBe(true);
    expect(tracker.getRacerSnapshot('ai1').finished).toBe(true);
    expect(tracker.getRacerSnapshot('ai5').finished).toBe(false);
    expect(tracker.getRacerSnapshot('ai5').completedLaps).toBe(1);
    expect(tracker.getRacerSnapshot('p1').finishTimeSec!).toBeLessThan(
      tracker.getRacerSnapshot('ai1').finishTimeSec!,
    );
  });

  it('resolves course centerline and checkpoints with precedence (racingLine -> E3 segments -> checkpoints)', () => {
    // 1. Permuted segment indices (0 -> 2 -> 1 -> 3 -> 0) with empty checkpoints/racingLine
    const segPoints: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 100, y: 0, z: -100 },
      { x: 0, y: 0, z: -100 },
      { x: 100, y: 0, z: 0 },
    ];
    const nextMap = [2, 3, 1, 0];
    const prevMap = [3, 2, 0, 1];
    const segments: TrackSegmentInfo[] = segPoints.map((pt, idx) => ({
      segmentIndex: idx,
      prevSegment: prevMap[idx]!,
      nextSegment: nextMap[idx]!,
      bounds: { min: pt, max: pt },
      subMeshRole: 'lod0',
      hasLod1: false,
      centerlineStart: pt,
      centerlineCenter: pt,
      cellOriginRaw: { x: 0, y: 0, z: 0 },
      primaryPartStart: 0,
      primaryPartCount: 1,
      lod1PartStart: 0,
      lod1PartCount: 0,
    }));

    const segTrack = makeMinimalTrackModel({ segments });
    const resolvedSeg = resolveTrackCourse(segTrack);
    expect(resolvedSeg.lineSource).toBe('segments');
    expect(resolvedSeg.checkpointSource).toBe('derived-centerline');
    expect(resolvedSeg.totalLengthMeters).toBeCloseTo(400, 4);
    expect(resolvedSeg.checkpoints).toHaveLength(4);
    expect(resolvedSeg.checkpoints[0]?.point).toEqual({ x: 0, y: 0, z: 0 });
    expect(resolvedSeg.checkpoints[0]?.normal).toEqual({ x: 0, y: 0, z: -1 });

    // LapTracker.fromTrackModel builds cleanly from derived checkpoints
    const derivedTracker = LapTracker.fromTrackModel(segTrack, { targetLaps: 1 });
    expect(derivedTracker.getCheckpointCount()).toBe(4);

    // 2. Explicit TrackModel.checkpoints + racingLine override derivation
    const explicitCheckpoints = createSquareCheckpoints(40);
    const explicitTrack = makeMinimalTrackModel({
      segments,
      checkpoints: explicitCheckpoints,
      racingLine: explicitCheckpoints.map((cp) => cp.point),
    });
    const resolvedExplicit = resolveTrackCourse(explicitTrack);
    expect(resolvedExplicit.lineSource).toBe('racing-line');
    expect(resolvedExplicit.checkpointSource).toBe('track-model');
    expect(resolvedExplicit.checkpoints).toHaveLength(4);
  });
});
