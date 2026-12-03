import { describe, expect, it } from 'vitest';
import type { CarCatalogEntry } from '../../src/formats/gtdb';
import { buildCollisionMesh, parseTro } from '../../src/formats/track';
import {
  CAR_COLLISION_MAX_YAW_DELTA_RAD_S,
  CollisionIndex,
  FIXED_DT,
  VEC3_UP,
  VehicleSimulation,
  buildCarPhysicsSpec,
  createCarCollisionBody,
  detectCarObbCollision,
  quatFromAxisAngle,
  resolveCarPairCollision,
  resolveMultiCarCollisions,
} from '../../src/physics';
import { buildSyntheticTro, type SyntheticSegmentSpec } from '../fixtures/buildTro';

function makeTestCar(carId: number, weightKg = 1200): CarCatalogEntry {
  return {
    carId,
    carIdHex: `0x${carId.toString(16).padStart(8, '0')}`,
    name: { displayName: `Col Car ${String(carId)}`, firstPart: 'Col', secondPart: 'Car', isFallback: false },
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
      length: 4400,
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
      bandAcceleration: [1500, 2100, 2600, 2850, 2750, 2400, 2000],
      engineCc: 2400,
      ps: 240,
      maxPowerRpmRaw: 680,
      torqueKgmRaw: 280,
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

function createNarrowWalledStraightIndex(halfWidthRaw = 640): CollisionIndex {
  // halfWidthRaw = 640 -> 10 m half-width (20 m road) with subBlock98 walls at X = ±10 m
  const segments: SyntheticSegmentSpec[] = [];
  for (let cellIdx = -1; cellIdx < 6; cellIdx += 1) {
    const cellCenterRawY = cellIdx * 4096 + 2048;
    segments.push({
      centerRaw: [0, cellCenterRawY, 0],
      subMesh0: {
        localVertices: [
          [-halfWidthRaw, 0, 0],
          [-halfWidthRaw, 4096, 0],
          [halfWidthRaw, 4096, 0],
          [halfWidthRaw, 0, 0],
        ],
        polygons: [{ listIndex: 2, vertices: [0, 1, 2, 3], colors: [{ r: 90, g: 90, b: 90 }] }],
      },
      subMesh1: { localVertices: [], polygons: [] },
      walls2D: [
        { v0: 0, v1: 1, nxFixed12: 4096, nyFixed12: 0 },
        { v0: 3, v1: 2, nxFixed12: -4096, nyFixed12: 0 },
      ],
    });
  }
  const tro = parseTro(buildSyntheticTro({ segments, uvEntries: [] }));
  return new CollisionIndex(buildCollisionMesh(tro));
}

describe('Car-to-car OBB collision detection & impulse response (M10.5)', () => {
  it('detects axis-aligned and rotated OBB overlaps while ignoring vertically separated overpass cars', () => {
    const halfExtents = { x: 0.9, y: 0.65, z: 2.2 };
    const carA = createCarCollisionBody({
      id: 'a',
      position: { x: 0, y: 0.5, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0, y: 0, z: -20 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      halfExtents,
      massKg: 1200,
      inertiaY: 2200,
    });

    // Vertically separated by 5 m (bridge overpass) -> no collision
    const carOverpass = createCarCollisionBody({
      id: 'overpass',
      position: { x: 0, y: 5.5, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0, y: 0, z: -20 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      halfExtents,
      massKg: 1200,
      inertiaY: 2200,
    });
    expect(detectCarObbCollision(carA, carOverpass).collided).toBe(false);

    // Side-by-side overlap of 0.3 m (distance = 1.5 m < 0.9 + 0.9 = 1.8 m)
    const carSide = createCarCollisionBody({
      id: 'side',
      position: { x: 1.5, y: 0.5, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: -2, y: 0, z: -20 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      halfExtents,
      massKg: 1200,
      inertiaY: 2200,
    });
    const hitSide = detectCarObbCollision(carA, carSide);
    expect(hitSide.collided).toBe(true);
    expect(hitSide.penetration).toBeCloseTo(0.3, 4);
    expect(hitSide.normalX).toBeCloseTo(1, 4);
    expect(hitSide.normalZ).toBeCloseTo(0, 4);

    // Rotated 45 deg corner overlap
    const carRotated = createCarCollisionBody({
      id: 'rot',
      position: { x: 1.6, y: 0.5, z: -2.2 },
      orientation: quatFromAxisAngle(VEC3_UP, Math.PI / 4),
      linearVelocity: { x: -4, y: 0, z: -15 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      halfExtents,
      massKg: 1200,
      inertiaY: 2200,
    });
    expect(detectCarObbCollision(carA, carRotated).collided).toBe(true);
  });

  it('conserves linear momentum, splits separation by inverse mass, and keeps yaw bounded without snagging', () => {
    const halfExtents = { x: 0.9, y: 0.65, z: 2.2 };
    const lightCar = createCarCollisionBody({
      id: 'light',
      position: { x: 0, y: 0.5, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0, y: 0, z: -30 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      halfExtents,
      massKg: 900,
      inertiaY: 1600,
    });
    const heavyCar = createCarCollisionBody({
      id: 'heavy',
      position: { x: 0.1, y: 0.5, z: -4.1 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0, y: 0, z: -15 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      halfExtents,
      massKg: 1800,
      inertiaY: 3200,
    });

    const pBeforeZ = lightCar.massKg * lightCar.velZ + heavyCar.massKg * heavyCar.velZ;
    const pBeforeX = lightCar.massKg * lightCar.velX + heavyCar.massKg * heavyCar.velX;
    const res = resolveCarPairCollision(lightCar, heavyCar);

    expect(res.collided).toBe(true);
    expect(res.closingSpeedMps).toBeCloseTo(15, 2);

    // Light car gets 2x the separation displacement of heavy car (inverse mass ratio 2:1)
    expect(Math.abs(res.sepAZ)).toBeCloseTo(Math.abs(res.sepBZ) * 2, 4);

    // Exact linear momentum conservation along X and Z
    const pAfterZ =
      lightCar.massKg * (lightCar.velZ + res.dVelAZ) +
      heavyCar.massKg * (heavyCar.velZ + res.dVelBZ);
    const pAfterX =
      lightCar.massKg * (lightCar.velX + res.dVelAX) +
      heavyCar.massKg * (heavyCar.velX + res.dVelBX);
    expect(pAfterZ).toBeCloseTo(pBeforeZ, 3);
    expect(pAfterX).toBeCloseTo(pBeforeX, 3);

    // Bounded yaw impulse
    expect(Math.abs(res.dYawA)).toBeLessThanOrEqual(CAR_COLLISION_MAX_YAW_DELTA_RAD_S);
    expect(Math.abs(res.dYawB)).toBeLessThanOrEqual(CAR_COLLISION_MAX_YAW_DELTA_RAD_S);
  });

  it('prevents wall-sandwich escapes when two real VehicleSimulations collide side-by-side against a barrier', () => {
    const colIndex = createNarrowWalledStraightIndex(640); // walls at X = -10 m and +10 m
    const specA = buildCarPhysicsSpec(makeTestCar(1, 1200));
    const specB = buildCarPhysicsSpec(makeTestCar(2, 1600));

    // Place Car A near the right wall (X = +8.7 m) and heavy Car B right beside it pushing it into the wall!
    const simA = new VehicleSimulation(specA, colIndex, {
      initialPosition: { x: 8.6, y: specA.comHeightMeters + 0.04, z: -20 },
      initialYawRad: 0,
    });
    const simB = new VehicleSimulation(specB, colIndex, {
      initialPosition: { x: 6.5, y: specB.comHeightMeters + 0.04, z: -20 },
      initialYawRad: 0,
    });

    const bodyA = simA.createCarCollisionBody('a');
    const bodyB = simB.createCarCollisionBody('b');
    const bodies = [bodyA, bodyB] as const;

    let maxImpactClosing = 0;
    let totalCarHits = 0;

    // Car B steers hard right (-0.5) into Car A against the X=+10 m wall for 2 seconds at 120 Hz
    for (let step = 0; step < 240; step += 1) {
      simA.stepFixed({ throttle: 0.7, brake: 0, handbrake: 0, steer: 0 }, FIXED_DT);
      simB.stepFixed({ throttle: 0.75, brake: 0, handbrake: 0, steer: -0.45 }, FIXED_DT);

      simA.syncCarCollisionBody(bodyA);
      simB.syncCarCollisionBody(bodyB);
      const summary = resolveMultiCarCollisions(bodies, 2);
      if (summary.pairCollisionCount > 0) {
        totalCarHits += summary.pairCollisionCount;
        maxImpactClosing = Math.max(maxImpactClosing, summary.maxClosingSpeedMps);
      }

      if (bodyA.collided) {
        simA.applyExternalCarCollisionResponse(
          bodyA.deltaPosX,
          bodyA.deltaPosZ,
          bodyA.deltaVelX,
          bodyA.deltaVelZ,
          bodyA.deltaYawRate,
        );
      }
      if (bodyB.collided) {
        simB.applyExternalCarCollisionResponse(
          bodyB.deltaPosX,
          bodyB.deltaPosZ,
          bodyB.deltaVelX,
          bodyB.deltaVelZ,
          bodyB.deltaYawRate,
        );
      }

      const posA = simA.getPose().position;
      const posB = simB.getPose().position;
      expect(Number.isFinite(posA.x)).toBe(true);
      expect(Number.isFinite(posA.y)).toBe(true);
      expect(Number.isFinite(posB.x)).toBe(true);
      expect(Number.isFinite(posB.y)).toBe(true);
      // Neither car may be pushed outside the X=+10 m track wall or launched into the air!
      expect(posA.x).toBeLessThanOrEqual(10.0);
      expect(posB.x).toBeLessThanOrEqual(10.0);
      expect(posA.y).toBeLessThan(2.5);
      expect(posB.y).toBeLessThan(2.5);
    }

    expect(totalCarHits).toBeGreaterThan(0);
    expect(maxImpactClosing).toBeGreaterThan(0.2);
  });
});
