import { type AxleSuspensionSpec, type CarPhysicsSpec, GRAVITY_MPS2, type WheelPhysicsSpec } from './carSpec';
import type { CollisionIndex, WheelRaycastHit } from './collisionIndex';
import {
  VEC3_UP,
  VEC3_ZERO,
  clamp,
  quatRotateVec3,
  vec3Add,
  vec3Dot,
  vec3Normalize,
  vec3Scale,
} from './math';
import { type RigidBodyState, applyWorldForceAtPoint, getWorldPointVelocity } from './rigidBody';
import type { PhysicsSurfaceType, PhysicsVec3, WheelSlotTuple } from './types';

/** Progressive bump-stop stiffness multiplier applied as suspension nears `maxTravelMeters`. */
export const BUMP_STOP_STIFFNESS_MULTIPLIER = 4.0;

/** Final fraction of suspension travel where progressive quadratic bump stops engage. */
export const BUMP_STOP_ENGAGE_FRACTION = 0.15;

/** Upper clamp on per-wheel suspension normal force as a multiple of static corner weight. */
export const MAX_SUSPENSION_FORCE_WEIGHT_MULTIPLIER = 4.0;

/** Clamp on suspension compression/rebound velocity (m/s) to prevent numerical impulse spikes. */
export const MAX_SUSPENSION_VELOCITY_MPS = 8.0;

/** Upward offset (m) lifting wheel raycast origins inside the upper chassis so deep compression never misses ground. */
export const WHEEL_RAYCAST_ORIGIN_LIFT_METERS = 0.55;

/** First-order time constant (s) smoothing wheel contact normals across `.tro` facet boundaries. */
export const SUSPENSION_NORMAL_SMOOTH_TAU_S = 0.025;

/** First-order time constant (s) smoothing grounded suspension compression velocity. */
export const SUSPENSION_VELOCITY_SMOOTH_TAU_S = 0.02;

/** Maximum deviation (m/s) allowed between finite-difference `dc/dt` and rigid-body normal mount velocity. */
export const SUSPENSION_DERIV_CLAMP_OFFSET_MPS = 1.2;

/** Fraction of raw kerb surface normal tilt retained toward world +Y up (simulates finite tyre envelope). */
export const KERB_NORMAL_TILT_BLEND = 0.3;

/** Upper bound on positive bump compression velocity (m/s) across discrete kerb steps. */
export const KERB_MAX_BUMP_VELOCITY_MPS = 1.6;

/** Scale factor on bump-stop damping when rolling over discrete kerb triangles. */
export const KERB_BUMP_STOP_DAMP_SCALE = 0.45;

/** Maximum upward compression step rate (m/s) when rolling onto discrete kerb polygons. */
export const KERB_MAX_COMPRESSION_STEP_RATE_MPS = 1.6;

/** Scale factor on bump-stop spring stiffness across discrete kerb steps. */
export const KERB_BUMP_STOP_SPRING_SCALE = 0.35;

/** Upper clamp on kerb wheel normal force as a multiple of static corner weight. */
export const KERB_MAX_FORCE_WEIGHT_MULTIPLIER = 2.6;

/** Time constant (s) for predictive tangent-plane tyre-sidewall filtering across asphalt polygon seams. */
export const ASPHALT_ROAD_ENVELOPE_TAU_S = 0.055;

/** Road height error (m) above which tyre-sidewall filtering accelerates to track genuine bumps/crests. */
export const ASPHALT_ROAD_BUMP_THRESHOLD_METERS = 0.045;

/** Sudden vertical step height (m) above which tyre envelope yields immediately to sharp step impacts. */
export const ASPHALT_ROAD_STEP_BYPASS_METERS = 0.08;

/** Time-constant scale applied to `ASPHALT_ROAD_ENVELOPE_TAU_S` on genuine bumps exceeding threshold. */
export const ASPHALT_ROAD_BUMP_TAU_SCALE = 0.3;

/** Maximum single-step horizontal travel (m) before resetting the asphalt tyre road envelope. */
export const ASPHALT_ROAD_MAX_STEP_HORIZ_METERS = 1.5;

export interface WheelSuspensionState {
  readonly grounded: boolean;
  readonly compression: number;
  readonly compressionVelocity: number;
  readonly smoothedDeriv?: number;
  readonly normalForce: number;
  readonly springForce: number;
  readonly damperForce: number;
  readonly antiRollForce: number;
  readonly contactPoint: PhysicsVec3;
  readonly contactNormal: PhysicsVec3;
  readonly smoothedNormal?: PhysicsVec3;
  readonly smoothedRoadY?: number;
  readonly prevAsphaltX?: number;
  readonly prevAsphaltZ?: number;
  readonly surfaceType: PhysicsSurfaceType;
  readonly rayDistance: number;
  readonly wheelCenterWorld: PhysicsVec3;
  readonly mountWorld: PhysicsVec3;
}

export function createInitialSuspensionStates(
  spec: CarPhysicsSpec,
): WheelSlotTuple<WheelSuspensionState> {
  const makeState = (wheel: WheelPhysicsSpec): WheelSuspensionState => ({
    grounded: false,
    compression: 0,
    compressionVelocity: 0,
    smoothedDeriv: 0,
    normalForce: 0,
    springForce: 0,
    damperForce: 0,
    antiRollForce: 0,
    contactPoint: VEC3_ZERO,
    contactNormal: VEC3_UP,
    smoothedNormal: VEC3_UP,
    surfaceType: 'asphalt',
    rayDistance: spec.suspension[wheel.axle].maxTravelMeters + wheel.radiusMeters,
    wheelCenterWorld: VEC3_ZERO,
    mountWorld: VEC3_ZERO,
  });

  return [
    makeState(spec.wheels[0]),
    makeState(spec.wheels[1]),
    makeState(spec.wheels[2]),
    makeState(spec.wheels[3]),
  ];
}

export function getWheelMountLocal(spec: CarPhysicsSpec, wheel: WheelPhysicsSpec): PhysicsVec3 {
  const axleSpec = spec.suspension[wheel.axle];
  return {
    x: wheel.localPosition.x,
    y:
      wheel.localPosition.y -
      spec.comHeightMeters +
      (axleSpec.maxTravelMeters - axleSpec.staticCompressionMeters),
    z: wheel.localPosition.z,
  };
}

/**
 * Casts 4 downward suspension rays from chassis wheel mounts along `-chassisUp` against `CollisionIndex`.
 */
export function castSuspensionRays(
  body: RigidBodyState,
  spec: CarPhysicsSpec,
  collisionIndex: CollisionIndex,
): WheelSlotTuple<WheelRaycastHit | null> {
  const chassisUp = quatRotateVec3(body.orientation, VEC3_UP);
  const downDir = vec3Scale(chassisUp, -1);

  const castOne = (wheel: WheelPhysicsSpec): WheelRaycastHit | null => {
    const axleSpec = spec.suspension[wheel.axle];
    const mountLocal = getWheelMountLocal(spec, wheel);
    const mountWorld = vec3Add(body.position, quatRotateVec3(body.orientation, mountLocal));
    const rayOrigin = vec3Add(mountWorld, vec3Scale(chassisUp, WHEEL_RAYCAST_ORIGIN_LIFT_METERS));
    const maxDistance =
      WHEEL_RAYCAST_ORIGIN_LIFT_METERS + axleSpec.maxTravelMeters + wheel.radiusMeters;
    const hit = collisionIndex.raycastWheelDown(rayOrigin, downDir, maxDistance);
    if (hit === null || hit.normal.y < 0.5) {
      return null;
    }
    return {
      ...hit,
      distance: hit.distance - WHEEL_RAYCAST_ORIGIN_LIFT_METERS,
    };
  };

  return [
    castOne(spec.wheels[0]),
    castOne(spec.wheels[1]),
    castOne(spec.wheels[2]),
    castOne(spec.wheels[3]),
  ];
}

interface RawWheelSuspensionEval {
  readonly grounded: boolean;
  readonly compression: number;
  readonly compressionVelocity: number;
  readonly smoothedDeriv: number;
  readonly springForce: number;
  readonly damperForce: number;
  readonly bumpStopForce: number;
  readonly contactPoint: PhysicsVec3;
  readonly contactNormal: PhysicsVec3;
  readonly smoothedNormal: PhysicsVec3;
  readonly smoothedRoadY?: number;
  readonly prevAsphaltX?: number;
  readonly prevAsphaltZ?: number;
  readonly surfaceType: PhysicsSurfaceType;
  readonly rayDistance: number;
  readonly wheelCenterWorld: PhysicsVec3;
  readonly mountWorld: PhysicsVec3;
}

function evaluateWheelSuspension(
  body: RigidBodyState,
  spec: CarPhysicsSpec,
  wheel: WheelPhysicsSpec,
  axleSpec: AxleSuspensionSpec,
  hit: WheelRaycastHit | null,
  prev: WheelSuspensionState,
  chassisUp: PhysicsVec3,
  downDir: PhysicsVec3,
  dt: number,
): RawWheelSuspensionEval {
  const mountLocal = getWheelMountLocal(spec, wheel);
  const mountWorld = vec3Add(body.position, quatRotateVec3(body.orientation, mountLocal));
  const maxRayDist = axleSpec.maxTravelMeters + wheel.radiusMeters;

  if (hit === null || hit.distance > maxRayDist) {
    const fullExtCenter = vec3Add(mountWorld, vec3Scale(downDir, axleSpec.maxTravelMeters));
    return {
      grounded: false,
      compression: 0,
      compressionVelocity: 0,
      smoothedDeriv: 0,
      springForce: 0,
      damperForce: 0,
      bumpStopForce: 0,
      contactPoint: vec3Add(fullExtCenter, vec3Scale(downDir, wheel.radiusMeters)),
      contactNormal: chassisUp,
      smoothedNormal: chassisUp,
      surfaceType: 'asphalt',
      rayDistance: maxRayDist,
      wheelCenterWorld: fullExtCenter,
      mountWorld,
    };
  }

  let effectiveDistance = hit.distance;
  let effectiveContactPoint = hit.point;
  let smoothedRoadY: number | undefined;
  let prevAsphaltX: number | undefined;
  let prevAsphaltZ: number | undefined;

  if (hit.surfaceType === 'asphalt') {
    let effY = hit.point.y;
    if (
      prev.grounded &&
      prev.surfaceType === 'asphalt' &&
      dt > 0 &&
      prev.smoothedRoadY !== undefined &&
      prev.prevAsphaltX !== undefined &&
      prev.prevAsphaltZ !== undefined
    ) {
      const dx = hit.point.x - prev.prevAsphaltX;
      const dz = hit.point.z - prev.prevAsphaltZ;
      if (Math.hypot(dx, dz) < ASPHALT_ROAD_MAX_STEP_HORIZ_METERS && hit.normal.y > 0.7) {
        const predY = prev.smoothedRoadY - (hit.normal.x * dx + hit.normal.z * dz) / hit.normal.y;
        const err = hit.point.y - predY;
        const absErr = Math.abs(err);
        if (absErr <= ASPHALT_ROAD_STEP_BYPASS_METERS) {
          const tau =
            absErr > ASPHALT_ROAD_BUMP_THRESHOLD_METERS
              ? ASPHALT_ROAD_ENVELOPE_TAU_S * ASPHALT_ROAD_BUMP_TAU_SCALE
              : ASPHALT_ROAD_ENVELOPE_TAU_S;
          const alpha = 1 - Math.exp(-dt / tau);
          effY = predY + alpha * err;
        }
      }
    }
    const dyShift = effY - hit.point.y;
    if (downDir.y < -0.5) {
      effectiveDistance = hit.distance + dyShift / downDir.y;
    }
    effectiveContactPoint = { x: hit.point.x, y: effY, z: hit.point.z };
    smoothedRoadY = effY;
    prevAsphaltX = hit.point.x;
    prevAsphaltZ = hit.point.z;
  }

  const rawCompression = maxRayDist - effectiveDistance;
  const isKerb = hit.surfaceType === 'kerb';
  const effectiveRawCompression =
    isKerb && prev.grounded && dt > 0
      ? Math.min(rawCompression, prev.compression + KERB_MAX_COMPRESSION_STEP_RATE_MPS * dt)
      : rawCompression;
  const compression = clamp(effectiveRawCompression, 0, axleSpec.maxTravelMeters);

  // Filter discrete kerb bevel tilts toward +Y up to emulate finite tyre envelope.
  const targetNormal = isKerb
    ? vec3Normalize(
        vec3Add(
          vec3Scale(VEC3_UP, 1 - KERB_NORMAL_TILT_BLEND),
          vec3Scale(hit.normal, KERB_NORMAL_TILT_BLEND),
        ),
        VEC3_UP,
      )
    : hit.normal;

  let effectiveNormal = targetNormal;
  if (prev.grounded && dt > 0) {
    const alphaN = 1 - Math.exp(-dt / SUSPENSION_NORMAL_SMOOTH_TAU_S);
    const prevNormal = prev.smoothedNormal ?? prev.contactNormal;
    effectiveNormal = vec3Normalize(
      vec3Add(vec3Scale(prevNormal, 1 - alphaN), vec3Scale(targetNormal, alphaN)),
      targetNormal,
    );
  }

  // Keep rigid-body mount velocity unlagged while filtering only discrete ray-step derivative spikes.
  const mountVel = getWorldPointVelocity(body, effectiveContactPoint);
  const mountCompVel = -vec3Dot(mountVel, effectiveNormal);

  let smoothedDeriv = 0;
  let compressionVelocity: number;
  if (prev.grounded && dt > 0) {
    const rawDeriv = (compression - prev.compression) / dt;
    const clampedDeriv = clamp(
      rawDeriv,
      mountCompVel - SUSPENSION_DERIV_CLAMP_OFFSET_MPS,
      mountCompVel + SUSPENSION_DERIV_CLAMP_OFFSET_MPS,
    );
    const prevDeriv = prev.smoothedDeriv ?? 0;
    const alphaV = 1 - Math.exp(-dt / SUSPENSION_VELOCITY_SMOOTH_TAU_S);
    smoothedDeriv = prevDeriv + (clampedDeriv - prevDeriv) * alphaV;
    compressionVelocity = 0.65 * mountCompVel + 0.35 * smoothedDeriv;
  } else {
    // Smooth touchdown velocity from world contact velocity along hit normal
    compressionVelocity = Math.max(0, mountCompVel);
  }
  if (isKerb && compressionVelocity > KERB_MAX_BUMP_VELOCITY_MPS) {
    compressionVelocity = KERB_MAX_BUMP_VELOCITY_MPS;
  }
  compressionVelocity = clamp(
    compressionVelocity,
    -MAX_SUSPENSION_VELOCITY_MPS,
    MAX_SUSPENSION_VELOCITY_MPS,
  );

  const springForce = axleSpec.stiffnessNPerM * compression;
  const damperCoeff =
    compressionVelocity >= 0 ? axleSpec.bumpDampingNPerMps : axleSpec.reboundDampingNPerMps;
  const damperForce = damperCoeff * compressionVelocity;

  const bumpZone = Math.max(0.01, axleSpec.maxTravelMeters * BUMP_STOP_ENGAGE_FRACTION);
  const progressiveExcess = Math.max(
    0,
    effectiveRawCompression - (axleSpec.maxTravelMeters - bumpZone),
  );
  const normalizedExcess = progressiveExcess / bumpZone;
  const bumpStopSpringScale = isKerb ? KERB_BUMP_STOP_SPRING_SCALE : 1;
  const bumpStopSpring =
    progressiveExcess *
    normalizedExcess *
    axleSpec.stiffnessNPerM *
    BUMP_STOP_STIFFNESS_MULTIPLIER *
    0.65 *
    bumpStopSpringScale;
  const bumpStopDampScale = isKerb ? KERB_BUMP_STOP_DAMP_SCALE : 1;
  const bumpStopDamp =
    compressionVelocity > 0 && progressiveExcess > 0
      ? axleSpec.bumpDampingNPerMps *
        0.75 *
        bumpStopDampScale *
        clamp(normalizedExcess, 0, 1.5) *
        compressionVelocity
      : 0;
  const bumpStopForce = bumpStopSpring + bumpStopDamp;

  const extensionDist = axleSpec.maxTravelMeters - compression;
  const wheelCenterWorld = vec3Add(mountWorld, vec3Scale(downDir, extensionDist));

  return {
    grounded: true,
    compression,
    compressionVelocity,
    smoothedDeriv,
    springForce,
    damperForce,
    bumpStopForce,
    contactPoint: effectiveContactPoint,
    contactNormal: effectiveNormal,
    smoothedNormal: effectiveNormal,
    ...(smoothedRoadY !== undefined ? { smoothedRoadY } : {}),
    ...(prevAsphaltX !== undefined ? { prevAsphaltX } : {}),
    ...(prevAsphaltZ !== undefined ? { prevAsphaltZ } : {}),
    surfaceType: hit.surfaceType,
    rayDistance: effectiveDistance,
    wheelCenterWorld,
    mountWorld,
  };
}

export function computeAxleAntiRollScales(spec: CarPhysicsSpec): {
  readonly front: number;
  readonly rear: number;
} {
  let frontBias: number;
  let rearBias: number;
  switch (spec.drivetrain.driveLayout) {
    case 'FF':
      frontBias = 1.12;
      rearBias = 0.88;
      break;
    case '4WD':
      frontBias = 1.06;
      rearBias = 0.94;
      break;
    case 'MR':
      frontBias = 1.01;
      rearBias = 0.99;
      break;
    case 'FR':
    default:
      frontBias = 1.07;
      rearBias = 0.93;
      break;
  }

  const frontTrack = Math.abs(spec.wheels[1].localPosition.x - spec.wheels[0].localPosition.x);
  const rearTrack = Math.abs(spec.wheels[3].localPosition.x - spec.wheels[2].localPosition.x);
  const avgTrack = Math.max(0.8, 0.5 * (frontTrack + rearTrack));
  const heightToTrack = spec.heightMeters / avgTrack;
  // Scale down ARB load-transfer sensitivity on tall narrow bodies so inside wheels remain planted during roll.
  const tallScale = 1 - 0.64 * clamp((heightToTrack - 1.05) / 0.45, 0, 1);

  return {
    front: frontBias * tallScale,
    rear: rearBias * tallScale,
  };
}

/**
 * Computes per-wheel spring-damper forces, progressive bump stops, and axle anti-roll bar load
 * transfer (`Fz >= 0`, zero pulling force when airborne), and applies resulting forces to `body`.
 */
export function solveSuspension(
  body: RigidBodyState,
  spec: CarPhysicsSpec,
  hits: WheelSlotTuple<WheelRaycastHit | null>,
  prevStates: WheelSlotTuple<WheelSuspensionState>,
  dt: number,
): WheelSlotTuple<WheelSuspensionState> {
  const chassisUp = quatRotateVec3(body.orientation, VEC3_UP);
  const downDir = vec3Scale(chassisUp, -1);

  const rawEvals: [
    RawWheelSuspensionEval,
    RawWheelSuspensionEval,
    RawWheelSuspensionEval,
    RawWheelSuspensionEval,
  ] = [
    evaluateWheelSuspension(
      body,
      spec,
      spec.wheels[0],
      spec.suspension.front,
      hits[0],
      prevStates[0],
      chassisUp,
      downDir,
      dt,
    ),
    evaluateWheelSuspension(
      body,
      spec,
      spec.wheels[1],
      spec.suspension.front,
      hits[1],
      prevStates[1],
      chassisUp,
      downDir,
      dt,
    ),
    evaluateWheelSuspension(
      body,
      spec,
      spec.wheels[2],
      spec.suspension.rear,
      hits[2],
      prevStates[2],
      chassisUp,
      downDir,
      dt,
    ),
    evaluateWheelSuspension(
      body,
      spec,
      spec.wheels[3],
      spec.suspension.rear,
      hits[3],
      prevStates[3],
      chassisUp,
      downDir,
      dt,
    ),
  ];

  // Axle anti-roll bar transfer only when both wheels on the axle are grounded
  const arbScales = computeAxleAntiRollScales(spec);
  const frontArb =
    rawEvals[0].grounded && rawEvals[1].grounded
      ? (rawEvals[0].compression - rawEvals[1].compression) *
        spec.suspension.front.antiRollStiffnessNPerM *
        arbScales.front
      : 0;
  const rearArb =
    rawEvals[2].grounded && rawEvals[3].grounded
      ? (rawEvals[2].compression - rawEvals[3].compression) *
        spec.suspension.rear.antiRollStiffnessNPerM *
        arbScales.rear
      : 0;

  const arbForces: readonly [number, number, number, number] = [
    frontArb,
    -frontArb,
    rearArb,
    -rearArb,
  ];

  const staticCornerWeight = spec.massKg * GRAVITY_MPS2 * 0.25;
  const maxWheelForce = staticCornerWeight * MAX_SUSPENSION_FORCE_WEIGHT_MULTIPLIER;
  const maxKerbWheelForce = staticCornerWeight * KERB_MAX_FORCE_WEIGHT_MULTIPLIER;

  const finalizeWheel = (idx: 0 | 1 | 2 | 3): WheelSuspensionState => {
    const raw = rawEvals[idx];
    const arb = arbForces[idx];
    if (!raw.grounded) {
      return {
        grounded: false,
        compression: 0,
        compressionVelocity: 0,
        smoothedDeriv: 0,
        normalForce: 0,
        springForce: 0,
        damperForce: 0,
        antiRollForce: 0,
        contactPoint: raw.contactPoint,
        contactNormal: raw.contactNormal,
        smoothedNormal: raw.smoothedNormal,
        surfaceType: raw.surfaceType,
        rayDistance: raw.rayDistance,
        wheelCenterWorld: raw.wheelCenterWorld,
        mountWorld: raw.mountWorld,
      };
    }

    const totalForce = raw.springForce + raw.damperForce + raw.bumpStopForce + arb;
    const forceLimit = raw.surfaceType === 'kerb' ? maxKerbWheelForce : maxWheelForce;
    const normalForce = clamp(totalForce, 0, forceLimit);

    if (normalForce > 0) {
      applyWorldForceAtPoint(
        body,
        vec3Scale(raw.contactNormal, normalForce),
        raw.contactPoint,
      );
    }

    return {
      grounded: true,
      compression: raw.compression,
      compressionVelocity: raw.compressionVelocity,
      smoothedDeriv: raw.smoothedDeriv,
      normalForce,
      springForce: raw.springForce,
      damperForce: raw.damperForce,
      antiRollForce: arb,
      contactPoint: raw.contactPoint,
      contactNormal: raw.contactNormal,
      smoothedNormal: raw.smoothedNormal,
      ...(raw.smoothedRoadY !== undefined ? { smoothedRoadY: raw.smoothedRoadY } : {}),
      ...(raw.prevAsphaltX !== undefined ? { prevAsphaltX: raw.prevAsphaltX } : {}),
      ...(raw.prevAsphaltZ !== undefined ? { prevAsphaltZ: raw.prevAsphaltZ } : {}),
      surfaceType: raw.surfaceType,
      rayDistance: raw.rayDistance,
      wheelCenterWorld: raw.wheelCenterWorld,
      mountWorld: raw.mountWorld,
    };
  };

  return [
    finalizeWheel(0),
    finalizeWheel(1),
    finalizeWheel(2),
    finalizeWheel(3),
  ];
}
