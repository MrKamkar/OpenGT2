import { describe, expect, it } from 'vitest';
import { buildCollisionMesh, parseTro } from '../../src/formats/track';
import type { CarCatalogEntry } from '../../src/formats/gtdb';
import { GRAVITY_MPS2, buildCarPhysicsSpec } from '../../src/physics/carSpec';
import { CollisionIndex, type WheelRaycastHit } from '../../src/physics/collisionIndex';
import { FIXED_DT } from '../../src/physics/fixedStep';
import { quatFromAxisAngle } from '../../src/physics/math';
import {
  applyGravityForce,
  createRigidBodyParamsFromSpec,
  createRigidBodyState,
  integrateRigidBody,
} from '../../src/physics/rigidBody';
import {
  KERB_MAX_BUMP_VELOCITY_MPS,
  KERB_MAX_FORCE_WEIGHT_MULTIPLIER,
  castSuspensionRays,
  createInitialSuspensionStates,
  solveSuspension,
} from '../../src/physics/suspension';
import type { WheelSlotTuple } from '../../src/physics/types';
import { type SyntheticSegmentSpec, buildSyntheticTro } from '../fixtures/buildTro';

function createTestCarSpec() {
  const entry: CarCatalogEntry = {
    carId: 1,
    carIdHex: '0x00000001',
    name: { displayName: 'Test Car', firstPart: 'Test', secondPart: 'Car', isFallback: false },
    carData: {
      carId: 1,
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
      newPrice: 10000,
    },
    dimensions: {
      carId: 1,
      unk_0x04: 0,
      length: 4200,
      height: 1320,
      unk_0x0c: 0,
      weightKg: 1200,
      rmWeightMultiplier: 50,
      unk_0x11: 0,
      unk_0x12: 0,
    },
    engine: null,
    engineSummary: null,
    gearboxes: [],
    suspensions: [],
    frontTyres: [],
    rearTyres: [],
    racingModifications: [],
  };
  return buildCarPhysicsSpec(entry);
}

function createFlatGroundIndex(): CollisionIndex {
  const tro = parseTro(
    buildSyntheticTro({
      uvEntries: [],
      segments: [
        {
          centerRaw: [0, 0, 0],
          subMesh0: {
            localVertices: [
              [-2000, -2000, 0],
              [-2000, 2000, 0],
              [2000, 2000, 0],
              [2000, -2000, 0],
            ],
            polygons: [{ listIndex: 2, vertices: [0, 1, 2, 3], colors: [{ r: 100, g: 100, b: 100 }] }],
          },
          subMesh1: { localVertices: [], polygons: [] },
        },
      ],
    }),
  );
  return new CollisionIndex(buildCollisionMesh(tro));
}

describe('4-wheel spring-damper suspension (M9.4)', () => {
  it('settles smoothly onto flat ground after drop without sinking, bouncing, or NaN', () => {
    const spec = createTestCarSpec();
    const rbParams = createRigidBodyParamsFromSpec(spec);
    const body = createRigidBodyState({ x: 0, y: spec.comHeightMeters + 0.2, z: 0 });
    const groundIndex = createFlatGroundIndex();
    let susp = createInitialSuspensionStates(spec);

    // Simulate 2.5 seconds at 120 Hz
    for (let i = 0; i < 300; i += 1) {
      applyGravityForce(body, rbParams);
      const hits = castSuspensionRays(body, spec, groundIndex);
      susp = solveSuspension(body, spec, hits, susp, FIXED_DT);
      integrateRigidBody(body, rbParams, FIXED_DT);
    }

    expect(Math.abs(body.position.y - spec.comHeightMeters)).toBeLessThan(0.015);
    expect(Math.abs(body.linearVelocity.y)).toBeLessThan(0.02);

    const totalNormalForce =
      susp[0].normalForce + susp[1].normalForce + susp[2].normalForce + susp[3].normalForce;
    expect(totalNormalForce).toBeCloseTo(spec.massKg * GRAVITY_MPS2, -1);
    for (const w of susp) {
      expect(w.grounded).toBe(true);
      expect(w.normalForce).toBeGreaterThan(0);
    }
  });

  it('produces zero pulling force when airborne', () => {
    const spec = createTestCarSpec();
    const body = createRigidBodyState({ x: 0, y: 50, z: 0 });
    const prev = createInitialSuspensionStates(spec);
    const noHits: WheelSlotTuple<WheelRaycastHit | null> = [null, null, null, null];

    const next = solveSuspension(body, spec, noHits, prev, FIXED_DT);
    for (const w of next) {
      expect(w.grounded).toBe(false);
      expect(w.normalForce).toBe(0);
    }
    expect(body.forceAccum.y).toBe(0);
  });

  it('transfers upward load via anti-roll bar when left and right compression differ', () => {
    const spec = createTestCarSpec();
    // Roll chassis slightly to compress left side more than right side
    const body = createRigidBodyState(
      { x: 0, y: spec.comHeightMeters, z: 0 },
      quatFromAxisAngle({ x: 0, y: 0, z: 1 }, 0.04),
    );
    const groundIndex = createFlatGroundIndex();
    const prev = createInitialSuspensionStates(spec);
    const hits = castSuspensionRays(body, spec, groundIndex);

    const next = solveSuspension(body, spec, hits, prev, FIXED_DT);
    expect(next[0].grounded).toBe(true);
    expect(next[1].grounded).toBe(true);
    expect(next[0].compression).toBeGreaterThan(next[1].compression);
    expect(next[0].antiRollForce).toBeGreaterThan(0);
    expect(next[1].antiRollForce).toBeLessThan(0);
    expect(next[1].normalForce).toBeGreaterThanOrEqual(0);
  });

  it('clamps extreme bottoming-out bump-stop forces cleanly with zero NaN', () => {
    const spec = createTestCarSpec();
    const body = createRigidBodyState({ x: 0, y: 0.05, z: 0 });
    const groundIndex = createFlatGroundIndex();
    const prev = createInitialSuspensionStates(spec);
    const hits = castSuspensionRays(body, spec, groundIndex);

    const next = solveSuspension(body, spec, hits, prev, FIXED_DT);
    for (const w of next) {
      expect(Number.isFinite(w.normalForce)).toBe(true);
      expect(w.normalForce).toBeGreaterThanOrEqual(0);
      expect(w.normalForce).toBeLessThanOrEqual(spec.massKg * GRAVITY_MPS2 * 1.2);
    }
  });

  it('keeps wheel raycasts grounded under extreme compression and nose-dive pitch without catching low ceilings', () => {
    const spec = createTestCarSpec();
    // Extreme compression + 0.25 rad nose-dive puts front wheel mounts below y = 0.15 m
    const body = createRigidBodyState(
      { x: 0, y: 0.12, z: 0 },
      quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -0.25),
    );
    const groundIndex = createFlatGroundIndex();
    const hits = castSuspensionRays(body, spec, groundIndex);
    for (const h of hits) {
      expect(h).not.toBeNull();
      expect(h!.normal.y).toBeGreaterThanOrEqual(0.5);
    }
    const next = solveSuspension(body, spec, hits, createInitialSuspensionStates(spec), FIXED_DT);
    expect(next.every((w) => w.grounded && w.normalForce > 0)).toBe(true);

    // Low ceiling deck at y = 0.65 m directly above ground y = 0 m must NOT be hit by lifted rays
    const lowCeilingTro = parseTro(
      buildSyntheticTro({
        uvEntries: [],
        segments: [
          {
            centerRaw: [0, 0, 0],
            subMesh0: {
              localVertices: [
                [-2000, -2000, 0],
                [-2000, 2000, 0],
                [2000, 2000, 0],
                [2000, -2000, 0],
                // Ceiling quad above with downward normal (-Y) at raw Z = 42 (~0.656 m)
                [-2000, -2000, 42],
                [2000, -2000, 42],
                [2000, 2000, 42],
                [-2000, 2000, 42],
              ],
              polygons: [
                { listIndex: 2, vertices: [0, 1, 2, 3], colors: [{ r: 100, g: 100, b: 100 }] },
                { listIndex: 2, vertices: [4, 5, 6, 7], colors: [{ r: 80, g: 80, b: 80 }] },
              ],
            },
            subMesh1: { localVertices: [], polygons: [] },
          },
        ],
      }),
    );
    const ceilingIndex = new CollisionIndex(buildCollisionMesh(lowCeilingTro));
    const normalBody = createRigidBodyState({ x: 0, y: spec.comHeightMeters, z: 0 });
    const ceilingHits = castSuspensionRays(normalBody, spec, ceilingIndex);
    for (const h of ceilingHits) {
      expect(h).not.toBeNull();
      expect(h!.point.y).toBeCloseTo(0, 4);
      expect(h!.normal.y).toBeGreaterThan(0.9);
    }
  });

  it('settles a 20 cm drop with critically damped overshoot and filters 2 cm road seams smoothly (M9.21)', () => {
    const spec = createTestCarSpec();
    const rbParams = createRigidBodyParamsFromSpec(spec);
    const body = createRigidBodyState({ x: 0, y: spec.comHeightMeters + 0.2, z: 0 });
    const groundIndex = createFlatGroundIndex();
    let susp = createInitialSuspensionStates(spec);

    let minY = Infinity;
    let overshootTroughs = 0;
    let prevVy = 0;
    for (let i = 0; i < 300; i += 1) {
      applyGravityForce(body, rbParams);
      const hits = castSuspensionRays(body, spec, groundIndex);
      susp = solveSuspension(body, spec, hits, susp, FIXED_DT);
      integrateRigidBody(body, rbParams, FIXED_DT);
      if (body.position.y < minY) {
        minY = body.position.y;
      }
      if (prevVy < 0 && body.linearVelocity.y >= 0 && body.position.y < spec.comHeightMeters - 0.004) {
        overshootTroughs += 1;
      }
      prevVy = body.linearVelocity.y;
    }

    expect(overshootTroughs).toBeLessThanOrEqual(1);
    expect(Math.abs(body.position.y - spec.comHeightMeters)).toBeLessThan(0.015);

    // Sudden 2 cm upward road step: raw compression derivative = 0.02 / FIXED_DT = 2.4 m/s must be seam-filtered
    const flatBody = createRigidBodyState({ x: 0, y: spec.comHeightMeters, z: 0 });
    const flatHits = castSuspensionRays(flatBody, spec, groundIndex);
    const steadySusp = solveSuspension(
      flatBody,
      spec,
      flatHits,
      createInitialSuspensionStates(spec),
      FIXED_DT,
    );
    const seamHits: WheelRaycastHit[] = flatHits.map((hit) => ({
      ...hit!,
      distance: Math.max(0.02, hit!.distance - 0.02),
      point: { x: hit!.point.x, y: hit!.point.y + 0.02, z: hit!.point.z },
    }));
    const seamSusp = solveSuspension(
      flatBody,
      spec,
      [seamHits[0]!, seamHits[1]!, seamHits[2]!, seamHits[3]!],
      steadySusp,
      FIXED_DT,
    );
    for (const w of seamSusp) {
      expect(Math.abs(w.compressionVelocity)).toBeLessThan(2.0);
      expect(w.normalForce).toBeLessThan(spec.massKg * GRAVITY_MPS2 * 0.7);
    }
  });

  it('smooths alternating road facet normals and caps kerb step velocity and normal force spikes (M9.39)', () => {
    const spec = createTestCarSpec();
    const groundIndex = createFlatGroundIndex();
    const steadyBody = createRigidBodyState({ x: 0, y: spec.comHeightMeters, z: 0 });
    const steadyHits = castSuspensionRays(steadyBody, spec, groundIndex);
    let susp = solveSuspension(
      steadyBody,
      spec,
      steadyHits,
      createInitialSuspensionStates(spec),
      FIXED_DT,
    );

    // Rapid 2-degree road normal facet alternation must stay heavily damped without large damper sign reversals.
    const sin2 = Math.sin((2 * Math.PI) / 180);
    const cos2 = Math.cos((2 * Math.PI) / 180);
    let maxDamperDelta = 0;
    for (let step = 0; step < 8; step += 1) {
      const sign = step % 2 === 0 ? 1 : -1;
      const facetHits = steadyHits.map((hit) => ({
        ...hit!,
        normal: { x: sign * sin2, y: cos2, z: 0 },
      }));
      const prevDf = susp[0].damperForce;
      susp = solveSuspension(
        steadyBody,
        spec,
        [facetHits[0]!, facetHits[1]!, facetHits[2]!, facetHits[3]!],
        susp,
        FIXED_DT,
      );
      maxDamperDelta = Math.max(maxDamperDelta, Math.abs(susp[0].damperForce - prevDf));
    }
    expect(maxDamperDelta).toBeLessThan(250);

    // Sudden +8 cm kerb step with tilted bevel normal must be rate-limited, upward-blended, and capped at 2.6x static corner weight.
    const kerbHits = steadyHits.map((hit) => ({
      ...hit!,
      surfaceType: 'kerb' as const,
      distance: Math.max(0.01, hit!.distance - 0.08),
      point: { x: hit!.point.x, y: hit!.point.y + 0.08, z: hit!.point.z },
      normal: { x: 0.35, y: Math.sqrt(1 - 0.35 * 0.35), z: 0 },
    }));
    const kerbSusp = solveSuspension(
      steadyBody,
      spec,
      [kerbHits[0]!, kerbHits[1]!, kerbHits[2]!, kerbHits[3]!],
      susp,
      FIXED_DT,
    );
    const cornerWeight = spec.massKg * GRAVITY_MPS2 * 0.25;
    for (const w of kerbSusp) {
      expect(w.compressionVelocity).toBeLessThanOrEqual(KERB_MAX_BUMP_VELOCITY_MPS + 1e-6);
      expect(w.contactNormal.y).toBeGreaterThan(0.985);
      expect(w.normalForce).toBeLessThanOrEqual(cornerWeight * KERB_MAX_FORCE_WEIGHT_MULTIPLIER + 1e-3);
    }
  });

  it('smooths asphalt polygon seams with interpolated vertex normals and resets tyre envelope cleanly (M9.40)', () => {
    const spec = createTestCarSpec();
    // Build a multi-segment curved asphalt ramp with ~2 deg dihedral facet bends every 4 m (256 raw units)
    const segSpecs: SyntheticSegmentSpec[] = [];
    let yRaw = 0;
    let zRaw = 0;
    for (let i = 0; i < 8; i += 1) {
      const nextY = yRaw + 256;
      const slopeStep = i * 9; // progressively curving vertical profile (~1.4..2 deg bend per segment)
      const nextZ = zRaw + slopeStep;
      segSpecs.push({
        centerRaw: [0, Math.round((yRaw + nextY) * 0.5), Math.round((zRaw + nextZ) * 0.5)],
        subMesh0: {
          localVertices: [
            [-640, yRaw, zRaw],
            [-640, nextY, nextZ],
            [640, nextY, nextZ],
            [640, yRaw, zRaw],
          ],
          polygons: [{ listIndex: 2, vertices: [0, 1, 2, 3], colors: [{ r: 90, g: 90, b: 90 }] }],
        },
        subMesh1: { localVertices: [], polygons: [] },
      });
      yRaw = nextY;
      zRaw = nextZ;
    }

    const mesh = buildCollisionMesh(parseTro(buildSyntheticTro({ uvEntries: [], segments: segSpecs })));
    expect(mesh.smoothVertexNormals).toBeDefined();
    expect(mesh.smoothVertexNormals!.length).toBe(mesh.triangleCount * 9);

    const index = new CollisionIndex(mesh);
    // Walk at 30 m/s (0.25 m/step) across interior asphalt seams (z = -6 m to -26 m)
    let prevNormal = null as { readonly x: number; readonly y: number; readonly z: number } | null;
    let maxSmoothNormalJumpDeg = 0;
    for (let step = 0; step < 80; step += 1) {
      const z = -6 - step * 0.25;
      const h = index.raycastWheelDown({ x: 0, y: 10, z }, { x: 0, y: -1, z: 0 }, 20);
      expect(h).not.toBeNull();
      if (prevNormal !== null) {
        const dot = Math.max(
          -1,
          Math.min(1, prevNormal.x * h!.normal.x + prevNormal.y * h!.normal.y + prevNormal.z * h!.normal.z),
        );
        maxSmoothNormalJumpDeg = Math.max(maxSmoothNormalJumpDeg, (Math.acos(dot) * 180) / Math.PI);
      }
      prevNormal = h!.normal;
    }
    expect(maxSmoothNormalJumpDeg).toBeLessThan(0.25);

    // Verify envelope state reset on airborne, non-asphalt transition, and > 1.5 m teleport
    const flatIndex = createFlatGroundIndex();
    const body = createRigidBodyState({ x: 0, y: spec.comHeightMeters, z: 0 });
    body.linearVelocity = { x: 0, y: 0, z: -25 };
    const steadyHits = castSuspensionRays(body, spec, flatIndex);
    let susp = solveSuspension(body, spec, steadyHits, createInitialSuspensionStates(spec), FIXED_DT);
    expect(susp[0].smoothedRoadY).toBeCloseTo(0, 4);

    // 1. Transition onto kerb clears asphalt envelope state immediately
    const kerbHits = steadyHits.map((h) => ({ ...h!, surfaceType: 'kerb' as const }));
    susp = solveSuspension(
      body,
      spec,
      [kerbHits[0]!, kerbHits[1]!, kerbHits[2]!, kerbHits[3]!],
      susp,
      FIXED_DT,
    );
    expect(susp[0].smoothedRoadY).toBeUndefined();
    expect(susp[0].prevAsphaltX).toBeUndefined();

    // 2. Return to asphalt + teleport > 1.5 m adopts new road height immediately without lag
    const teleportHits = steadyHits.map((h) => ({
      ...h!,
      point: { x: h!.point.x + 5.0, y: 0.03, z: h!.point.z },
      distance: h!.distance - 0.03,
    }));
    susp = solveSuspension(
      body,
      spec,
      [teleportHits[0]!, teleportHits[1]!, teleportHits[2]!, teleportHits[3]!],
      susp,
      FIXED_DT,
    );
    expect(susp[0].smoothedRoadY).toBeCloseTo(0.03, 4);

    // 3. Airborne clears envelope state cleanly
    susp = solveSuspension(body, spec, [null, null, null, null], susp, FIXED_DT);
    expect(susp[0].grounded).toBe(false);
    expect(susp[0].smoothedRoadY).toBeUndefined();
  });
});
