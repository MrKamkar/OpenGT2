import { describe, expect, it } from 'vitest';
import type { CarCatalogEntry } from '../../src/formats/gtdb';
import type { Vec3 } from '../../src/formats/track';
import {
  AiController,
  DEFAULT_AI_SKILL_SPREAD,
  LapTracker,
  type ResolvedTrackCourse,
  buildAiTrackProfile,
  computeAiSpeedProfile,
  selectRaceOpponents,
} from '../../src/game';
import {
  FIXED_DT,
  VehicleSimulation,
  buildCarPhysicsSpec,
  createFlatAsphaltCollisionIndex,
} from '../../src/physics';

function createSyntheticCarEntry(
  carId: number,
  ps: number,
  weightKg: number,
  label = `Car ${String(carId)}`,
): CarCatalogEntry {
  return {
    carId,
    carIdHex: `0x${carId.toString(16).padStart(8, '0')}`,
    name: { displayName: label, firstPart: label, secondPart: '', isFallback: false },
    carData: {
      carId,
      brakePart: 0,
      specialCar: 0,
      weightPartId: 0,
      unk_0x0c: 0,
      unk_0x0e: 0,
      enginePartId: 0,
      unk_0x12: 0,
      unk_0x14: 0,
      unk_0x18: 0,
      turboPart: 0,
      drivetrainPart: 0,
      flywheel: 0,
      clutch: 0,
      unk_0x24: 0,
      differential: 0,
      transmission: 0,
      suspension: 0,
      unk_0x2c: 0,
      frontTyres: 0,
      rearTyres: 0,
      unk_0x34: 0,
      rimsCode3: 0,
      manufacturerId: 0,
      nameFirstPartIndex: 0,
      nameSecondPartIndex: 0,
      unk_0x40: 0,
      year: 99,
      unk_0x42: 0,
      newPrice: 20000,
    },
    dimensions: {
      carId,
      unk_0x04: 0,
      length: 4300,
      height: 1320,
      unk_0x0c: 0,
      weightKg,
      rmWeightMultiplier: 50,
      unk_0x11: 0,
      unk_0x12: 0,
    },
    engine: {
      carId,
      engineTypeNameIndex: 0,
      engineTypeName2Index: 0,
      unk_0x08: 0,
      unk_0x0a: 0,
      bandAcceleration: [1400, 2000, 2500, 2750, 2650, 2300, 1900],
      engineCc: 2000,
      ps,
      maxPowerRpmRaw: 680,
      torqueKgmRaw: Math.round(ps * 1.1),
      torqueRpmStringIndex: 0,
      baseUnits: [1, 1, 1, 1, 1],
      bandRpms: [10, 20, 35, 50, 60, 70, 75],
      bandPointCount: 7,
    },
    engineSummary: null,
    gearboxes: [
      {
        carId,
        price: 0,
        type: 0,
        unk_0x09: 0,
        unk_0x0a: new Uint8Array(16),
        finalGear: 3900,
        unk_0x1c: 0,
        unk_0x20: 0,
      },
    ],
    suspensions: [],
    frontTyres: [],
    rearTyres: [],
    racingModifications: [],
  };
}

function buildClosedCourseFromPoints(points: readonly Vec3[]): ResolvedTrackCourse {
  const n = points.length;
  const cumulative = new Array<number>(n + 1).fill(0);
  let acc = 0;
  for (let i = 0; i < n; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % n]!;
    acc += Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    cumulative[i + 1] = acc;
  }

  // 4 evenly spaced checkpoints around the loop
  const checkpoints = [0, 0.25, 0.5, 0.75].map((frac) => {
    const idx = Math.floor(frac * n) % n;
    const a = points[idx]!;
    const b = points[(idx + 1) % n]!;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.max(1e-6, Math.hypot(dx, dz));
    return {
      point: { ...a },
      normal: { x: dx / len, y: 0, z: dz / len },
      width: 40,
    };
  });

  return {
    centerline: points,
    cumulativeLengthsMeters: cumulative,
    totalLengthMeters: acc,
    hasJumpReturnEdge: false,
    lineSource: 'segments',
    checkpoints,
    checkpointSource: 'derived-centerline',
  };
}

/**
 * Builds a smooth closed stadium oval: two `straightLen` straights joined by two `radius` semicircles.
 * Starts at `(radius, 0, straightLen * 0.5)` heading along `-Z` (left-turning CCW loop).
 */
function buildStadiumCourse(straightLen: number, radius: number, centerZ = -200): ResolvedTrackCourse {
  const pts: Vec3[] = [];
  const halfStraight = straightLen * 0.5;
  const straightSteps = 16;
  const arcSteps = 24;

  // Straight 1: x = +radius, z from centerZ + halfStraight to centerZ - halfStraight
  for (let i = 0; i < straightSteps; i += 1) {
    const t = i / straightSteps;
    pts.push({ x: radius, y: 0, z: centerZ + halfStraight - t * straightLen });
  }
  // North semicircle: center (0, 0, centerZ - halfStraight), angle 0 -> PI
  for (let i = 0; i < arcSteps; i += 1) {
    const theta = (i / arcSteps) * Math.PI;
    pts.push({
      x: Math.cos(theta) * radius,
      y: 0,
      z: centerZ - halfStraight - Math.sin(theta) * radius,
    });
  }
  // Straight 2: x = -radius, z from centerZ - halfStraight to centerZ + halfStraight
  for (let i = 0; i < straightSteps; i += 1) {
    const t = i / straightSteps;
    pts.push({ x: -radius, y: 0, z: centerZ - halfStraight + t * straightLen });
  }
  // South semicircle: center (0, 0, centerZ + halfStraight), angle PI -> 2*PI
  for (let i = 0; i < arcSteps; i += 1) {
    const theta = Math.PI + (i / arcSteps) * Math.PI;
    pts.push({
      x: Math.cos(theta) * radius,
      y: 0,
      z: centerZ + halfStraight - Math.sin(theta) * radius,
    });
  }

  return buildClosedCourseFromPoints(pts);
}

describe('AiTrackProfile & AiSpeedProfile (M10.4)', () => {
  it('computes accurate signed curvature on a circular loop and stadium hairpins', () => {
    const radius = 50;
    const circlePts: Vec3[] = [];
    for (let i = 0; i < 96; i += 1) {
      const a = (i / 96) * Math.PI * 2;
      // CCW circle in +X right, -Z forward: x = R cos(a), z = -R sin(a) -> turns left (+curvature)
      circlePts.push({ x: Math.cos(a) * radius, y: 0, z: -Math.sin(a) * radius });
    }
    const course = buildClosedCourseFromPoints(circlePts);
    const profile = buildAiTrackProfile(course, { sampleSpacingMeters: 4.0 });

    expect(profile.sampleCount).toBeGreaterThanOrEqual(70);
    for (let i = 0; i < profile.sampleCount; i += 1) {
      expect(profile.curvature[i]).toBeGreaterThan(0.017);
      expect(profile.curvature[i]).toBeLessThan(0.023);
    }

    const stadium = buildStadiumCourse(240, 32);
    const stadiumProfile = buildAiTrackProfile(stadium, { sampleSpacingMeters: 4.0 });
    const spec = buildCarPhysicsSpec(createSyntheticCarEntry(1, 240, 1220));
    const fastSpeed = computeAiSpeedProfile(stadiumProfile, spec, 0.97);
    const slowSpeed = computeAiSpeedProfile(stadiumProfile, spec, 0.82);

    let maxTargetFast = 0;
    let minTargetFast = Infinity;
    let minTargetSlow = Infinity;
    for (let i = 0; i < fastSpeed.sampleCount; i += 1) {
      maxTargetFast = Math.max(maxTargetFast, fastSpeed.targetSpeedMps[i]!);
      minTargetFast = Math.min(minTargetFast, fastSpeed.targetSpeedMps[i]!);
      minTargetSlow = Math.min(minTargetSlow, slowSpeed.targetSpeedMps[i]!);
    }

    // Hairpin target speed must be significantly lower than straight-line speed, and higher skill > lower skill
    expect(maxTargetFast).toBeGreaterThan(35);
    expect(minTargetFast).toBeLessThan(22);
    expect(minTargetFast).toBeGreaterThan(minTargetSlow);

    // Verify backward braking ramp monotonically slows down approaching the first turn
    const turnEntryIndex = Math.round(240 / stadiumProfile.sampleSpacingMeters);
    const preTurnA = fastSpeed.targetSpeedMps[Math.max(0, turnEntryIndex - 10)]!;
    const preTurnB = fastSpeed.targetSpeedMps[Math.max(0, turnEntryIndex - 4)]!;
    const apex = fastSpeed.targetSpeedMps[turnEntryIndex + 4]!;
    expect(preTurnA).toBeGreaterThan(preTurnB);
    expect(preTurnB).toBeGreaterThanOrEqual(apex);
  });
});

describe('AiController deterministic physics driving (M10.4)', () => {
  it('drives a real VehicleSimulation through a full timed lap with clean corner braking and repeatability', () => {
    const course = buildStadiumCourse(200, 42);
    const profile = buildAiTrackProfile(course, {
      sampleSpacingMeters: 4.0,
      defaultHalfWidthMeters: 7.0,
    });
    const spec = buildCarPhysicsSpec(createSyntheticCarEntry(10, 220, 1220));
    const colIndex = createFlatAsphaltCollisionIndex(600, 600);

    const runOneLap = (): {
      readonly completedLaps: number;
      readonly lapTimeSec: number | null;
      readonly maxLatErr: number;
      readonly sawBraking: boolean;
      readonly finalPos: Vec3;
    } => {
      const startPt = course.centerline[0]!;
      const sim = new VehicleSimulation(spec, colIndex, {
        initialPosition: { x: startPt.x, y: spec.comHeightMeters + 0.04, z: startPt.z },
        initialYawRad: 0,
        transmissionMode: 'auto',
        absEnabled: true,
      });
      const ai = new AiController({
        racerId: 'ai-0',
        trackProfile: profile,
        spec,
        skill: 0.92,
      });
      ai.reset(startPt);

      const tracker = new LapTracker({ checkpoints: course.checkpoints, targetLaps: 1 });
      tracker.registerRacer('ai-0', startPt);

      let maxLatErr = 0;
      let sawBraking = false;

      // Max 45 seconds at 120 Hz
      for (let step = 0; step < 45 * 120; step += 1) {
        const snap = sim.getSnapshot();
        const ctrl = ai.step(
          {
            position: snap.pose.position,
            orientation: snap.pose.orientation,
            linearVelocity: snap.linearVelocity,
            angularVelocity: snap.angularVelocity,
            forwardSpeedMps: snap.forwardSpeedMps,
            gear: snap.gear,
            wallCollisionCount: snap.wallCollisionCount,
          },
          [],
          FIXED_DT,
        );
        if (ctrl.brake > 0.15) {
          sawBraking = true;
        }
        sim.stepFixed(ctrl, FIXED_DT);
        const post = sim.getSnapshot();
        const aiSnap = ai.getSnapshot();
        maxLatErr = Math.max(maxLatErr, Math.abs(aiSnap.lateralOffsetMeters));
        tracker.updateRacer('ai-0', { position: post.pose.position }, FIXED_DT);
        if (tracker.getRacerSnapshot('ai-0').completedLaps >= 1) {
          break;
        }
      }

      const lapSnap = tracker.getRacerSnapshot('ai-0');
      return {
        completedLaps: lapSnap.completedLaps,
        lapTimeSec: lapSnap.lastLapTimeSec,
        maxLatErr,
        sawBraking,
        finalPos: sim.getPose().position,
      };
    };

    const runA = runOneLap();
    const runB = runOneLap();

    expect(runA.completedLaps).toBe(1);
    expect(runA.lapTimeSec).not.toBeNull();
    expect(runA.lapTimeSec!).toBeGreaterThan(12);
    expect(runA.lapTimeSec!).toBeLessThan(40);
    expect(runA.sawBraking).toBe(true);
    expect(runA.maxLatErr).toBeLessThan(6.5);

    // Strict bit-identical determinism
    expect(runB.lapTimeSec).toBe(runA.lapTimeSec);
    expect(runB.finalPos.x).toBe(runA.finalPos.x);
    expect(runB.finalPos.z).toBe(runA.finalPos.z);
  });

  it('offsets lane smoothly around slower traffic ahead without leaving verified road width', () => {
    const course = buildStadiumCourse(240, 45);
    const profile = buildAiTrackProfile(course, {
      sampleSpacingMeters: 4.0,
      defaultHalfWidthMeters: 5.0,
    });
    const spec = buildCarPhysicsSpec(createSyntheticCarEntry(2, 240, 1200));
    const ai = new AiController({
      racerId: 'ai-pass',
      trackProfile: profile,
      spec,
      skill: 0.94,
      preferredLaneOffsetMeters: 0,
    });
    const startPt = course.centerline[0]!;
    ai.reset(startPt);

    // Place a slow blocker 12 m straight ahead on the centerline (heading -Z)
    const blocker = {
      id: 'slow-car',
      position: { x: startPt.x, y: 0.5, z: startPt.z - 12 },
      linearVelocity: { x: 0, y: 0, z: -10 },
      halfWidthMeters: 0.9,
      halfLengthMeters: 2.2,
    };

    for (let i = 0; i < 120; i += 1) {
      ai.step(
        {
          position: { x: startPt.x, y: 0.5, z: startPt.z },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
          linearVelocity: { x: 0, y: 0, z: -28 },
          angularVelocity: { x: 0, y: 0, z: 0 },
          forwardSpeedMps: 28,
          gear: 3,
          wallCollisionCount: 0,
        },
        [blocker],
        FIXED_DT,
      );
    }

    const snap = ai.getSnapshot();
    expect(Math.abs(snap.targetLaneOffsetMeters)).toBeGreaterThan(1.5);
    // Clamped strictly inside defaultHalfWidthMeters (5.0) - halfWidth - wallMargin
    expect(Math.abs(snap.targetLaneOffsetMeters)).toBeLessThanOrEqual(
      5.0 - spec.halfExtents.x - 0.8,
    );
  });

  it('triggers deterministic reverse+steer anti-stuck recovery and handles launchLocked / post-finish', () => {
    const course = buildStadiumCourse(200, 40);
    const profile = buildAiTrackProfile(course, { sampleSpacingMeters: 4.0 });
    const spec = buildCarPhysicsSpec(createSyntheticCarEntry(3, 210, 1180));
    const ai = new AiController({ racerId: 'ai-stuck', trackProfile: profile, spec });
    const startPt = course.centerline[0]!;
    ai.reset(startPt);

    // 1. launchLocked pins car on grid without incrementing stuck timer
    const lockedCtrl = ai.step(
      {
        position: startPt,
        orientation: { x: 0, y: 0, z: 0, w: 1 },
        linearVelocity: { x: 0, y: 0, z: 0 },
        angularVelocity: { x: 0, y: 0, z: 0 },
        forwardSpeedMps: 0,
        gear: 1,
        wallCollisionCount: 0,
      },
      [],
      FIXED_DT,
      { launchLocked: true },
    );
    expect(lockedCtrl.throttle).toBe(0);
    expect(lockedCtrl.brake).toBe(1);
    expect(lockedCtrl.handbrake).toBe(1);
    expect(ai.getSnapshot().stuckTimerSec).toBe(0);

    // 2. Wedged on right side (latOffset > 0) with zero speed for 2 seconds triggers recovery
    let enteredRecovery = false;
    let recoveryBrake = 0;
    let recoverySteer = 0;
    for (let i = 0; i < 240; i += 1) {
      const ctrl = ai.step(
        {
          position: { x: startPt.x + 3.0, y: 0.5, z: startPt.z },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
          linearVelocity: { x: 0, y: 0, z: -0.2 },
          angularVelocity: { x: 0, y: 0, z: 0 },
          forwardSpeedMps: 0.2,
          gear: 1,
          wallCollisionCount: i > 10 ? 1 : 0,
        },
        [],
        FIXED_DT,
      );
      if (ai.getSnapshot().mode === 'recovering') {
        enteredRecovery = true;
        recoveryBrake = ctrl.brake;
        recoverySteer = ctrl.steer;
        break;
      }
    }

    expect(enteredRecovery).toBe(true);
    expect(recoveryBrake).toBeGreaterThan(0.5);
    // On right wall (latOffset > 0), reversing with negative steer swings nose left toward track center
    expect(recoverySteer).toBeLessThan(-0.4);
    expect(ai.getSnapshot().recoveryCount).toBe(1);

    // 3. Post-finish mode brakes cleanly for a stopped player car directly ahead
    ai.reset(startPt);
    const stoppedPlayer = {
      id: 'player',
      position: { x: startPt.x, y: 0.5, z: startPt.z - 8 },
      linearVelocity: { x: 0, y: 0, z: 0 },
      halfWidthMeters: 0.9,
      halfLengthMeters: 2.2,
      finished: true,
    };
    const postCtrl = ai.step(
      {
        position: { x: startPt.x, y: 0.5, z: startPt.z },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
        linearVelocity: { x: 0, y: 0, z: -30 },
        angularVelocity: { x: 0, y: 0, z: 0 },
        forwardSpeedMps: 30,
        gear: 3,
        wallCollisionCount: 0,
      },
      [stoppedPlayer],
      FIXED_DT,
      { finished: true },
    );
    expect(ai.getSnapshot().mode).toBe('post-finish');
    expect(postCtrl.brake).toBeGreaterThan(0.5);
    expect(postCtrl.throttle).toBe(0);
  });
});

describe('selectRaceOpponents (M10.4)', () => {
  it('selects 5 closest PS/kg distinct authentic opponents deterministically', () => {
    const player = createSyntheticCarEntry(100, 250, 1250, 'Player Sports');
    const candidates = [
      { carEntry: player, bodyCode: 'ply00' },
      { carEntry: createSyntheticCarEntry(1, 64, 800, 'Kei'), bodyCode: 'kei01' },
      { carEntry: createSyntheticCarEntry(2, 240, 1220, 'Rival A'), bodyCode: 'riv01' },
      { carEntry: createSyntheticCarEntry(3, 260, 1260, 'Rival B'), bodyCode: 'riv02' },
      { carEntry: createSyntheticCarEntry(4, 230, 1180, 'Rival C'), bodyCode: 'riv03' },
      { carEntry: createSyntheticCarEntry(5, 280, 1340, 'Rival D'), bodyCode: 'riv04' },
      { carEntry: createSyntheticCarEntry(6, 210, 1150, 'Rival E'), bodyCode: 'riv05' },
      { carEntry: createSyntheticCarEntry(7, 720, 950, 'Hypercar'), bodyCode: 'hyp01' },
    ];

    const selected = selectRaceOpponents({
      playerCar: player,
      playerBodyCode: 'ply00',
      candidates,
      count: 5,
    });

    expect(selected).toHaveLength(5);
    const bodyCodes = selected.map((o) => o.bodyCode);
    expect(new Set(bodyCodes).size).toBe(5);
    expect(bodyCodes).not.toContain('kei01');
    expect(bodyCodes).not.toContain('hyp01');
    expect(bodyCodes).not.toContain('ply00');
    expect(selected.map((o) => o.skill)).toEqual([...DEFAULT_AI_SKILL_SPREAD]);
  });
});
