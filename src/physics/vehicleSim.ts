import { computeMaxSteeringForSpeed } from '../core/input';
import {
  type CarCollisionBody,
  createCarCollisionBody as buildCarCollisionBody,
  syncCarCollisionBodyInPlace,
} from './carCollision';
import { GRAVITY_MPS2, type CarPhysicsSpec } from './carSpec';
import { type CollisionIndex } from './collisionIndex';
import {
  type DrivetrainState,
  REV_LIMITER_HARD_CUT_OFFSET_RPM,
  REV_LIMITER_SOFT_START_OFFSET_RPM,
  RPM_TO_RAD_S,
  computeReflectedWheelInertiaKgM2,
  createDrivetrainState,
  getGearRatio,
  stepDrivetrain,
} from './drivetrain';
import {
  FIXED_DT,
  FixedTimestepLoop,
  MAX_FRAME_DT,
  type MutableVehiclePose,
  interpolateVehiclePose,
  interpolateVehiclePoseInto,
} from './fixedStep';
import {
  type MutablePhysicsVec3,
  VEC3_FORWARD,
  VEC3_RIGHT,
  VEC3_UP,
  clamp,
  isFiniteQuat,
  isFiniteVec3,
  quatFromAxisAngle,
  quatMultiply,
  quatRotateVec3,
  quatRotateVec3Into,
  vec3Add,
  vec3Cross,
  vec3Dot,
  vec3Length,
  vec3Normalize,
  vec3Scale,
  vec3Sub,
} from './math';
import {
  type RigidBodyParams,
  type RigidBodyState,
  applyAerodynamicForces,
  applyGravityForce,
  applyWorldForceAtPoint,
  applyWorldTorque,
  createRigidBodyParamsFromSpec,
  createRigidBodyState,
  getWorldPointVelocity,
  integrateRigidBody,
} from './rigidBody';
import {
  type WheelSuspensionState,
  castSuspensionRays,
  createInitialSuspensionStates,
  solveSuspension,
} from './suspension';
import {
  type PhysicsQuat,
  type PhysicsSurfaceType,
  type PhysicsVec3,
  type TransmissionMode,
  type VehicleControls,
  type VehiclePose,
  type WheelSlotTuple,
} from './types';
import {
  computeTyreForces,
  stepWheelSpin,
  stepWheelSpinGrounded,
} from './tyres';

/** Stationary brake-hold horizontal speed threshold (m/s) preventing creep on flat/banked ground. */
export const BRAKE_HOLD_SPEED_THRESHOLD_MPS = 0.18;

/** Exponential damping rate (1/s) applied when brakes are held stationary. */
export const BRAKE_HOLD_DAMPING_RATE = 25.0;

/** Minimum longitudinal contact-patch speed (m/s) above which ABS modulates footbrake pressure. */
const ABS_MIN_SPEED_MPS = 2.5;
/** Target straight-line braking slip ratio (`-slipRatio`) where per-wheel ABS begins releasing footbrake torque. */
const ABS_STRAIGHT_TARGET_SLIP_RATIO = 0.14;
/** Target front braking slip ratio under full steering so lateral cornering grip stays high during trail-braking. */
const ABS_CORNER_FRONT_TARGET_SLIP_RATIO = 0.065;
/** Excess braking slip band over which ABS linearly ramps torque down to `ABS_MIN_TORQUE_SCALE`. */
const ABS_RELEASE_BAND = 0.10;
/** Minimum footbrake torque fraction retained when ABS detects deep lockup. */
const ABS_MIN_TORQUE_SCALE = 0.04;
/** Peak grip torque cap multiplier preventing explicit Euler braking overshoot past Pacejka peak. */
const ABS_GRIP_TORQUE_CAP_MULTIPLIER = 1.08;
/** Minimum inner-to-outer normal-force ratio floor for Cornering Brake Control (CBC) over kerbs/unloading. */
const CBC_OUTER_FRONT_MIN_FLOOR_RATIO = 0.55;

/** Nominal chassis underbody/sill clearance above the tyre-bottom road plane at static ride height (m). */
export const CHASSIS_UNDERBODY_REST_CLEARANCE_METERS = 0.072;

/** Minimum clearance (m) enforced between chassis underbody sample points and road ground triangles. */
export const CHASSIS_UNDERBODY_MIN_CLEARANCE_METERS = 0.005;

/** Shallow penetration depth (m) below which grounded asphalt dip grazes smoothly ramp velocity projection. */
const UNDERBODY_ASPHALT_GRAZE_DEPTH_METERS = 0.025;

/** Vertical void-fall threshold (m) before emergency on-track pose recovery triggers. */
export const VOID_FALL_RESET_DEPTH_METERS = 5.0;

/** Tilt angle (rad, ~26 deg) beyond which progressive anti-rollover stabilization begins. */
export const ANTI_ROLLOVER_START_TILT_RAD = 0.52;
/** Tilt angle (rad, ~40 deg) beyond which the smooth self-righting recovery rate takes over. */
export const SELF_RIGHT_START_TILT_RAD = 0.78;
/** Roll/pitch angular speed (rad/s) above which wall impacts are gently damped. */
export const WALL_TILT_DAMP_THRESHOLD_RAD_S = 2.8;
/** Exponential tilt-rate damping (1/s) applied above the wall threshold. */
export const WALL_TILT_DAMP_RATE = 8.0;
/** Physical front steering rack slew limit (rad/s) preventing discontinuous single-step wheel snaps. */
export const MAX_STEER_RACK_RATE_RAD_S = 5.2;

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) {
    return x >= edge1 ? 1 : 0;
  }
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Progressive anti-rollover stabilization and smooth self-righting (velocity-level).
 * Leaves normal suspension body roll (< ~26 deg) untouched, resists tilt growth between
 * ~26 and ~40 deg, and rotates the chassis back onto its wheels beyond ~40 deg.
 * Returns the corrected world angular velocity (yaw component is preserved).
 */
export function stabilizeChassisTilt(
  orientation: PhysicsQuat,
  angularVelocity: PhysicsVec3,
  groundedCount: number,
  dt: number,
): PhysicsVec3 {
  const up = quatRotateVec3(orientation, VEC3_UP);
  const tilt = Math.acos(clamp(up.y, -1, 1));
  if (tilt <= ANTI_ROLLOVER_START_TILT_RAD) {
    return angularVelocity;
  }
  // Axis that rotates the chassis up-vector toward world up (horizontal, |axis| = sin(tilt)).
  let axis = vec3Cross(up, VEC3_UP);
  if (vec3Length(axis) < 1e-4) {
    axis = quatRotateVec3(orientation, VEC3_FORWARD);
    axis = { x: axis.x, y: 0, z: axis.z };
  }
  axis = vec3Normalize(axis, VEC3_FORWARD);
  const wAxis = vec3Dot(angularVelocity, axis);

  const soft = clamp(
    (tilt - ANTI_ROLLOVER_START_TILT_RAD) / (SELF_RIGHT_START_TILT_RAD - ANTI_ROLLOVER_START_TILT_RAD),
    0,
    1,
  );
  let nextWAxis = wAxis;
  // Anti-rollover: damp spin that grows the tilt and add a restoring acceleration.
  if (wAxis < 0) {
    nextWAxis += -wAxis * (1 - Math.exp(-8 * soft * dt));
  }
  nextWAxis += 14 * soft * soft * dt;

  // Self-right: blend toward a righting rate (0.5-1.0 s from fully on its side).
  const righting = clamp((tilt - SELF_RIGHT_START_TILT_RAD) / 0.2, 0, 1);
  if (righting > 0) {
    const strength = groundedCount <= 1 ? 1 : 0.6;
    const target = Math.min(3.2, 1.2 + 2.0 * tilt);
    nextWAxis += (target - nextWAxis) * (1 - Math.exp(-9 * righting * strength * dt));
  }
  return vec3Add(angularVelocity, vec3Scale(axis, nextWAxis - wAxis));
}

export interface TyreForceApplicationHeights {
  readonly lateralLiftMeters: number;
  readonly antiDiveLiftMeters: number;
  readonly antiSquatLiftMeters: number;
}

/**
 * Computes effective roll-center + glasshouse-CoG lateral lift and pitch anti-dive/anti-squat
 * force application offsets along `contactNormal` without altering `CarPhysicsSpec`.
 */
export function computeTyreForceApplicationHeights(
  spec: CarPhysicsSpec,
): TyreForceApplicationHeights {
  const frontTrack = Math.abs(spec.wheels[1].localPosition.x - spec.wheels[0].localPosition.x);
  const rearTrack = Math.abs(spec.wheels[3].localPosition.x - spec.wheels[2].localPosition.x);
  const avgTrack = Math.max(0.8, 0.5 * (frontTrack + rearTrack));
  const avgWheelRadius =
    0.25 *
    (spec.wheels[0].radiusMeters +
      spec.wheels[1].radiusMeters +
      spec.wheels[2].radiusMeters +
      spec.wheels[3].radiusMeters);

  // Tall cabins are mostly hollow glasshouse above the beltline; drivetrain/chassis mass stays low.
  const effectiveComH = Math.min(
    spec.comHeightMeters,
    0.44 + 0.14 * Math.max(0, spec.heightMeters - 1.25),
  );
  const heightToTrack = spec.heightMeters / avgTrack;
  const tallness = clamp((heightToTrack - 0.9) / 0.55, 0, 1);
  const narrowTallFactor = clamp((heightToTrack - 1.05) / 0.45, 0, 1);
  const rollCenterH = clamp(0.2 * avgWheelRadius + 0.02 * tallness, 0.05, 0.12);
  const maxRollArmRatio = 0.46 - 0.06 * narrowTallFactor;
  const effectiveRollArm = Math.min(
    Math.max(0.18, effectiveComH - rollCenterH),
    maxRollArmRatio * avgTrack,
  );
  const lateralLiftMeters = clamp(
    spec.comHeightMeters - effectiveRollArm,
    0,
    spec.comHeightMeters * 0.72,
  );

  return {
    lateralLiftMeters,
    antiDiveLiftMeters: spec.comHeightMeters * 0.32,
    antiSquatLiftMeters: spec.comHeightMeters * 0.15,
  };
}

export interface InterpolatedWheelRenderState {
  readonly suspensionDeltaMeters: number;
  readonly steerAngleRad: number;
  readonly spinAngleRad: number;
  /** Read-only physical wheel angular speed (`rad/s`) from `M9.5` for HD wheel spin blur (`M13.3`). */
  readonly angularSpeedRadS?: number;
}

export interface MutableInterpolatedWheelRenderState {
  suspensionDeltaMeters: number;
  steerAngleRad: number;
  spinAngleRad: number;
  angularSpeedRadS?: number;
}

export interface MutableVehicleAiState {
  readonly position: MutablePhysicsVec3;
  readonly orientation: { x: number; y: number; z: number; w: number };
  readonly linearVelocity: MutablePhysicsVec3;
  readonly angularVelocity: MutablePhysicsVec3;
  forwardSpeedMps: number;
  gear: number;
  wallCollisionCount: number;
}

export interface WheelSimulationSnapshot {
  readonly grounded: boolean;
  readonly compression: number;
  readonly suspensionDeltaMeters: number;
  readonly normalForce: number;
  readonly surfaceType: PhysicsSurfaceType;
  readonly angularSpeedRadS: number;
  readonly spinAngleRad: number;
  readonly slipRatio: number;
  readonly slipAngleRad: number;
  readonly longitudinalForceN: number;
  readonly lateralForceN: number;
  readonly steerAngleRad: number;
  readonly wheelCenterWorld: PhysicsVec3;
}

export interface VehicleSimulationSnapshot {
  readonly stepCount: number;
  readonly simTime: number;
  readonly pose: VehiclePose;
  readonly linearVelocity: PhysicsVec3;
  readonly angularVelocity: PhysicsVec3;
  readonly speedMps: number;
  readonly speedKph: number;
  readonly forwardSpeedMps: number;
  readonly gear: number;
  readonly engineRpm: number;
  readonly engineTorqueNm: number;
  readonly revLimiterActive: boolean;
  readonly absEnabled: boolean;
  readonly wallCollisionCount: number;
  readonly wheels: WheelSlotTuple<WheelSimulationSnapshot>;
}

export interface VehicleSimulationOptions {
  readonly initialPosition?: PhysicsVec3;
  readonly initialYawRad?: number;
  /** Optional initial roll (rad) about the chassis forward axis; used to test self-righting. */
  readonly initialRollRad?: number;
  readonly transmissionMode?: TransmissionMode;
  readonly absEnabled?: boolean;
  readonly fixedDt?: number;
  readonly maxFrameDt?: number;
}

/**
 * Complete deterministic 3D vehicle simulation uniting M9.1–M9.6:
 * fixed 120 Hz stepping, spatial collision queries, rigid-body dynamics,
 * 4-wheel suspension, drivetrain, and Pacejka tyre forces.
 */
export class VehicleSimulation {
  private readonly spec: CarPhysicsSpec;
  private readonly collisionIndex: CollisionIndex;
  private readonly rbParams: RigidBodyParams;
  private readonly tyreForceHeights: TyreForceApplicationHeights;
  private readonly loop: FixedTimestepLoop;

  private body: RigidBodyState;
  private prevPose: MutableVehiclePose;
  private lastValidOnTrackPose: MutableVehiclePose;
  private suspension: WheelSlotTuple<WheelSuspensionState>;
  private drivetrain: DrivetrainState;

  private wheelAngularSpeeds: [number, number, number, number] = [0, 0, 0, 0];
  private wheelSpinAngles: [number, number, number, number] = [0, 0, 0, 0];
  private prevWheelSpinAngles: [number, number, number, number] = [0, 0, 0, 0];
  private lastWheelSpinDeltas: [number, number, number, number] = [0, 0, 0, 0];
  private prevWheelSuspDeltas: [number, number, number, number] = [0, 0, 0, 0];
  private wheelSlipRatios: [number, number, number, number] = [0, 0, 0, 0];
  private wheelSlipAngles: [number, number, number, number] = [0, 0, 0, 0];
  private wheelLongForces: [number, number, number, number] = [0, 0, 0, 0];
  private wheelLatForces: [number, number, number, number] = [0, 0, 0, 0];
  private currentSteerAngleRad = 0;
  private prevSteerAngleRad = 0;
  private absEnabled: boolean;
  private wallCollisionCount = 0;

  // Reusable per-instance scratch objects to eliminate GC churn inside 120 Hz stepFixed().
  private readonly liveForwardScratch: MutablePhysicsVec3 = { x: 0, y: 0, z: -1 };
  private readonly liveRightScratch: MutablePhysicsVec3 = { x: 1, y: 0, z: 0 };
  private readonly liveUpScratch: MutablePhysicsVec3 = { x: 0, y: 1, z: 0 };
  private readonly steeredFwdLocalScratch: MutablePhysicsVec3 = { x: 0, y: 0, z: -1 };
  private readonly steeredRightLocalScratch: MutablePhysicsVec3 = { x: 1, y: 0, z: 0 };
  private readonly yawTorqueScratch: MutablePhysicsVec3 = { x: 0, y: 0, z: 0 };
  private readonly rayOriginScratch: MutablePhysicsVec3 = { x: 0, y: 0, z: 0 };
  private readonly rayDirDown: PhysicsVec3 = { x: 0, y: -1, z: 0 };
  private readonly underbodyPointsScratch: readonly [
    MutablePhysicsVec3,
    MutablePhysicsVec3,
    MutablePhysicsVec3,
    MutablePhysicsVec3,
    MutablePhysicsVec3,
  ] = [
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
  ];
  private readonly wheelSpinStepPool: readonly [
    {
      grounded: boolean;
      driveTorque: number;
      appliedBrakeTorque: number;
      effectiveWheelInertia: number;
      contactForward: PhysicsVec3;
      lateralForceN: number;
      hasAbs: boolean;
      absConfig: {
        baseFootBrakeTorqueNm: number;
        handbrakeTorqueNm: number;
        targetSlipRatio: number;
        releaseBand: number;
        minTorqueScale: number;
        gripTorqueCapMultiplier: number;
        minSpeedMps: number;
      };
      hasRevLimiter: boolean;
      revLimiterConfig: {
        softStartOmegaRadS: number;
        hardCutOmegaRadS: number;
        unscaledDriveTorqueNm: number;
      };
    },
    {
      grounded: boolean;
      driveTorque: number;
      appliedBrakeTorque: number;
      effectiveWheelInertia: number;
      contactForward: PhysicsVec3;
      lateralForceN: number;
      hasAbs: boolean;
      absConfig: {
        baseFootBrakeTorqueNm: number;
        handbrakeTorqueNm: number;
        targetSlipRatio: number;
        releaseBand: number;
        minTorqueScale: number;
        gripTorqueCapMultiplier: number;
        minSpeedMps: number;
      };
      hasRevLimiter: boolean;
      revLimiterConfig: {
        softStartOmegaRadS: number;
        hardCutOmegaRadS: number;
        unscaledDriveTorqueNm: number;
      };
    },
    {
      grounded: boolean;
      driveTorque: number;
      appliedBrakeTorque: number;
      effectiveWheelInertia: number;
      contactForward: PhysicsVec3;
      lateralForceN: number;
      hasAbs: boolean;
      absConfig: {
        baseFootBrakeTorqueNm: number;
        handbrakeTorqueNm: number;
        targetSlipRatio: number;
        releaseBand: number;
        minTorqueScale: number;
        gripTorqueCapMultiplier: number;
        minSpeedMps: number;
      };
      hasRevLimiter: boolean;
      revLimiterConfig: {
        softStartOmegaRadS: number;
        hardCutOmegaRadS: number;
        unscaledDriveTorqueNm: number;
      };
    },
    {
      grounded: boolean;
      driveTorque: number;
      appliedBrakeTorque: number;
      effectiveWheelInertia: number;
      contactForward: PhysicsVec3;
      lateralForceN: number;
      hasAbs: boolean;
      absConfig: {
        baseFootBrakeTorqueNm: number;
        handbrakeTorqueNm: number;
        targetSlipRatio: number;
        releaseBand: number;
        minTorqueScale: number;
        gripTorqueCapMultiplier: number;
        minSpeedMps: number;
      };
      hasRevLimiter: boolean;
      revLimiterConfig: {
        softStartOmegaRadS: number;
        hardCutOmegaRadS: number;
        unscaledDriveTorqueNm: number;
      };
    },
  ] = [
    {
      grounded: false,
      driveTorque: 0,
      appliedBrakeTorque: 0,
      effectiveWheelInertia: 1,
      contactForward: VEC3_FORWARD,
      lateralForceN: 0,
      hasAbs: false,
      absConfig: {
        baseFootBrakeTorqueNm: 0,
        handbrakeTorqueNm: 0,
        targetSlipRatio: 0,
        releaseBand: 0,
        minTorqueScale: 0,
        gripTorqueCapMultiplier: 0,
        minSpeedMps: 0,
      },
      hasRevLimiter: false,
      revLimiterConfig: {
        softStartOmegaRadS: 0,
        hardCutOmegaRadS: 0,
        unscaledDriveTorqueNm: 0,
      },
    },
    {
      grounded: false,
      driveTorque: 0,
      appliedBrakeTorque: 0,
      effectiveWheelInertia: 1,
      contactForward: VEC3_FORWARD,
      lateralForceN: 0,
      hasAbs: false,
      absConfig: {
        baseFootBrakeTorqueNm: 0,
        handbrakeTorqueNm: 0,
        targetSlipRatio: 0,
        releaseBand: 0,
        minTorqueScale: 0,
        gripTorqueCapMultiplier: 0,
        minSpeedMps: 0,
      },
      hasRevLimiter: false,
      revLimiterConfig: {
        softStartOmegaRadS: 0,
        hardCutOmegaRadS: 0,
        unscaledDriveTorqueNm: 0,
      },
    },
    {
      grounded: false,
      driveTorque: 0,
      appliedBrakeTorque: 0,
      effectiveWheelInertia: 1,
      contactForward: VEC3_FORWARD,
      lateralForceN: 0,
      hasAbs: false,
      absConfig: {
        baseFootBrakeTorqueNm: 0,
        handbrakeTorqueNm: 0,
        targetSlipRatio: 0,
        releaseBand: 0,
        minTorqueScale: 0,
        gripTorqueCapMultiplier: 0,
        minSpeedMps: 0,
      },
      hasRevLimiter: false,
      revLimiterConfig: {
        softStartOmegaRadS: 0,
        hardCutOmegaRadS: 0,
        unscaledDriveTorqueNm: 0,
      },
    },
    {
      grounded: false,
      driveTorque: 0,
      appliedBrakeTorque: 0,
      effectiveWheelInertia: 1,
      contactForward: VEC3_FORWARD,
      lateralForceN: 0,
      hasAbs: false,
      absConfig: {
        baseFootBrakeTorqueNm: 0,
        handbrakeTorqueNm: 0,
        targetSlipRatio: 0,
        releaseBand: 0,
        minTorqueScale: 0,
        gripTorqueCapMultiplier: 0,
        minSpeedMps: 0,
      },
      hasRevLimiter: false,
      revLimiterConfig: {
        softStartOmegaRadS: 0,
        hardCutOmegaRadS: 0,
        unscaledDriveTorqueNm: 0,
      },
    },
  ];
  private readonly livePoseView: VehiclePose = {
    position: { x: 0, y: 0, z: 0 },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
  };

  constructor(
    spec: CarPhysicsSpec,
    collisionIndex: CollisionIndex,
    options: VehicleSimulationOptions = {},
  ) {
    this.spec = spec;
    this.collisionIndex = collisionIndex;
    this.rbParams = createRigidBodyParamsFromSpec(spec);
    this.tyreForceHeights = computeTyreForceApplicationHeights(spec);
    this.loop = new FixedTimestepLoop({
      fixedDt: options.fixedDt ?? FIXED_DT,
      maxFrameDt: options.maxFrameDt ?? MAX_FRAME_DT,
    });

    const startPos = options.initialPosition ?? { x: 0, y: spec.comHeightMeters, z: 0 };
    const startQuat = quatMultiply(
      quatFromAxisAngle(VEC3_UP, options.initialYawRad ?? 0),
      quatFromAxisAngle(VEC3_FORWARD, options.initialRollRad ?? 0),
    );
    this.body = createRigidBodyState(startPos, startQuat);
    this.prevPose = {
      position: { ...this.body.position },
      orientation: { ...this.body.orientation },
    };
    this.lastValidOnTrackPose = {
      position: { ...this.body.position },
      orientation: { ...this.body.orientation },
    };
    this.suspension = createInitialSuspensionStates(spec);
    this.prevWheelSuspDeltas = [
      this.computeWheelSuspensionDelta(0),
      this.computeWheelSuspensionDelta(1),
      this.computeWheelSuspensionDelta(2),
      this.computeWheelSuspensionDelta(3),
    ];
    this.drivetrain = createDrivetrainState(spec, options.transmissionMode ?? 'auto');
    this.absEnabled = options.absEnabled ?? true;
  }

  private computeWheelSuspensionDelta(idx: 0 | 1 | 2 | 3): number {
    const susp = this.suspension[idx];
    const wheelSpec = this.spec.wheels[idx];
    const staticComp = this.spec.suspension[wheelSpec.axle].staticCompressionMeters;
    return susp.grounded
      ? susp.compression - staticComp
      : -(this.spec.suspension[wheelSpec.axle].maxTravelMeters - staticComp);
  }

  getSpec(): CarPhysicsSpec {
    return this.spec;
  }

  /**
   * Allocates a reusable `CarCollisionBody` sized from this vehicle's verified `CarPhysicsSpec`.
   */
  createCarCollisionBody(id: string): CarCollisionBody {
    return buildCarCollisionBody({
      id,
      position: this.body.position,
      orientation: this.body.orientation,
      linearVelocity: this.body.linearVelocity,
      angularVelocity: this.body.angularVelocity,
      halfExtents: this.spec.halfExtents,
      massKg: this.rbParams.massKg,
      inertiaY: this.spec.inertiaLocal.y,
    });
  }

  /**
   * Synchronizes a pre-allocated `CarCollisionBody` from this vehicle's live rigid-body state (zero GC).
   */
  syncCarCollisionBody(target: CarCollisionBody): void {
    syncCarCollisionBodyInPlace(
      target,
      this.body.position,
      this.body.orientation,
      this.body.linearVelocity,
      this.body.angularVelocity,
    );
  }

  /**
   * Applies a strictly horizontal (`ny = 0`) car-to-car collision separation and impulse response (`M10.5`),
   * immediately followed by swept track-barrier wall clamping so cars squeezed side-by-side against a wall
   * can never be pushed outside `subBlock98` barriers.
   */
  applyExternalCarCollisionResponse(
    deltaPosX: number,
    deltaPosZ: number,
    deltaVelX: number,
    deltaVelZ: number,
    deltaYawRate: number,
  ): boolean {
    if (
      !Number.isFinite(deltaPosX) ||
      !Number.isFinite(deltaPosZ) ||
      !Number.isFinite(deltaVelX) ||
      !Number.isFinite(deltaVelZ) ||
      !Number.isFinite(deltaYawRate)
    ) {
      return false;
    }

    const beforePos = { ...this.body.position };
    this.body.position = {
      x: this.body.position.x + deltaPosX,
      y: this.body.position.y,
      z: this.body.position.z + deltaPosZ,
    };
    this.body.linearVelocity = {
      x: this.body.linearVelocity.x + deltaVelX,
      y: this.body.linearVelocity.y,
      z: this.body.linearVelocity.z + deltaVelZ,
    };
    this.body.angularVelocity = {
      x: this.body.angularVelocity.x,
      y: this.body.angularVelocity.y + deltaYawRate,
      z: this.body.angularVelocity.z,
    };

    // Immediate swept wall-barrier check prevents car-car separation from pushing through barriers.
    const wallRes = this.collisionIndex.resolveChassisWallCollisions({
      position: this.body.position,
      prevPosition: beforePos,
      orientation: this.body.orientation,
      linearVelocity: this.body.linearVelocity,
      angularVelocity: this.body.angularVelocity,
      halfExtents: this.spec.halfExtents,
      massKg: this.rbParams.massKg,
      inertiaY: this.spec.inertiaLocal.y,
    });
    if (wallRes.collided) {
      this.wallCollisionCount += 1;
      this.body.position = vec3Add(this.body.position, wallRes.positionCorrection);
      this.body.linearVelocity = vec3Add(this.body.linearVelocity, wallRes.linearVelocityDelta);
      this.body.angularVelocity = vec3Add(this.body.angularVelocity, wallRes.angularVelocityDelta);
      return true;
    }
    return false;
  }

  getPose(): VehiclePose {
    return {
      position: { ...this.body.position },
      orientation: { ...this.body.orientation },
    };
  }

  /** Returns live position reference without allocating (do not mutate). */
  getLivePosePosition(): PhysicsVec3 {
    return this.body.position;
  }

  /** Returns live orientation reference without allocating (do not mutate). */
  getLivePoseOrientation(): PhysicsQuat {
    return this.body.orientation;
  }

  /** Returns live scalar speed (m/s) without allocating a full snapshot. */
  getLiveSpeedMps(): number {
    return vec3Length(this.body.linearVelocity);
  }

  /** Returns live transmission gear (`-1` = Reverse, `0` = Neutral, `1..N` = Forward) without allocating. */
  getLiveGear(): number {
    return this.drivetrain.gear;
  }

  /** Copies live position & linear velocity into scratch vectors (zero allocations). */
  fillNearbyCarState(outPosition: MutablePhysicsVec3, outLinearVelocity: MutablePhysicsVec3): void {
    const p = this.body.position;
    const v = this.body.linearVelocity;
    outPosition.x = p.x;
    outPosition.y = p.y;
    outPosition.z = p.z;
    outLinearVelocity.x = v.x;
    outLinearVelocity.y = v.y;
    outLinearVelocity.z = v.z;
  }

  /** Copies live AI driver inputs into a reusable scratch struct (zero allocations). */
  fillAiVehicleState(out: MutableVehicleAiState): void {
    const p = this.body.position;
    const o = this.body.orientation;
    const v = this.body.linearVelocity;
    const w = this.body.angularVelocity;
    out.position.x = p.x;
    out.position.y = p.y;
    out.position.z = p.z;
    out.orientation.x = o.x;
    out.orientation.y = o.y;
    out.orientation.z = o.z;
    out.orientation.w = o.w;
    out.linearVelocity.x = v.x;
    out.linearVelocity.y = v.y;
    out.linearVelocity.z = v.z;
    out.angularVelocity.x = w.x;
    out.angularVelocity.y = w.y;
    out.angularVelocity.z = w.z;
    quatRotateVec3Into(o, VEC3_FORWARD, this.liveForwardScratch);
    out.forwardSpeedMps =
      v.x * this.liveForwardScratch.x +
      v.y * this.liveForwardScratch.y +
      v.z * this.liveForwardScratch.z;
    out.gear = this.drivetrain.gear;
    out.wallCollisionCount = this.wallCollisionCount;
  }

  /** Interpolates chassis pose into a reusable `MutableVehiclePose` (zero allocations). */
  fillInterpolatedPose(alpha: number, out: MutableVehiclePose): MutableVehiclePose {
    const p = this.body.position;
    const o = this.body.orientation;
    (this.livePoseView as { position: PhysicsVec3 }).position = p;
    (this.livePoseView as { orientation: PhysicsQuat }).orientation = o;
    return interpolateVehiclePoseInto(this.prevPose, this.livePoseView, alpha, out);
  }

  /** Interpolates 4-wheel render transforms into a reusable scratch tuple (zero allocations). */
  fillInterpolatedWheelStates(
    alpha: number,
    out: readonly [
      MutableInterpolatedWheelRenderState,
      MutableInterpolatedWheelRenderState,
      MutableInterpolatedWheelRenderState,
      MutableInterpolatedWheelRenderState,
    ],
  ): void {
    const t = clamp(alpha, 0, 1);
    const interpSteer =
      this.prevSteerAngleRad + (this.currentSteerAngleRad - this.prevSteerAngleRad) * t;
    for (let i = 0; i < 4; i += 1) {
      const idx = i as 0 | 1 | 2 | 3;
      const dst = out[idx];
      const currSusp = this.computeWheelSuspensionDelta(idx);
      const prevSusp = this.prevWheelSuspDeltas[idx];
      dst.suspensionDeltaMeters = prevSusp + (currSusp - prevSusp) * t;
      dst.steerAngleRad = this.spec.wheels[idx].steerable ? interpSteer : 0;
      dst.spinAngleRad = this.prevWheelSpinAngles[idx] + this.lastWheelSpinDeltas[idx] * t;
      dst.angularSpeedRadS = this.wheelAngularSpeeds[idx];
    }
  }

  getInterpolatedPose(alpha: number): VehiclePose {
    return interpolateVehiclePose(this.prevPose, this.getPose(), alpha);
  }

  getInterpolatedWheelStates(alpha: number): WheelSlotTuple<InterpolatedWheelRenderState> {
    const t = clamp(alpha, 0, 1);
    const makeWheel = (idx: 0 | 1 | 2 | 3): InterpolatedWheelRenderState => {
      const currSusp = this.computeWheelSuspensionDelta(idx);
      const prevSusp = this.prevWheelSuspDeltas[idx];
      const steerable = this.spec.wheels[idx].steerable;
      return {
        suspensionDeltaMeters: prevSusp + (currSusp - prevSusp) * t,
        steerAngleRad: steerable
          ? this.prevSteerAngleRad + (this.currentSteerAngleRad - this.prevSteerAngleRad) * t
          : 0,
        spinAngleRad: this.prevWheelSpinAngles[idx] + this.lastWheelSpinDeltas[idx] * t,
        angularSpeedRadS: this.wheelAngularSpeeds[idx],
      };
    };
    return [makeWheel(0), makeWheel(1), makeWheel(2), makeWheel(3)];
  }

  setTransmissionMode(mode: TransmissionMode): void {
    this.drivetrain.transmissionMode = mode;
  }

  setAbsEnabled(enabled: boolean): void {
    this.absEnabled = enabled;
  }

  isAbsEnabled(): boolean {
    return this.absEnabled;
  }

  /**
   * Resets chassis pose, velocities, wheel spins, suspension history, and drivetrain state.
   */
  reset(position: PhysicsVec3, yawRad = 0): void {
    const orientation: PhysicsQuat = quatFromAxisAngle(VEC3_UP, yawRad);
    this.body = createRigidBodyState(position, orientation);
    this.prevPose = {
      position: { ...this.body.position },
      orientation: { ...this.body.orientation },
    };
    this.lastValidOnTrackPose = {
      position: { ...this.body.position },
      orientation: { ...this.body.orientation },
    };
    this.suspension = createInitialSuspensionStates(this.spec);
    this.drivetrain = createDrivetrainState(this.spec, this.drivetrain.transmissionMode);
    this.wheelAngularSpeeds = [0, 0, 0, 0];
    this.wheelSpinAngles = [0, 0, 0, 0];
    this.prevWheelSpinAngles = [0, 0, 0, 0];
    this.lastWheelSpinDeltas = [0, 0, 0, 0];
    this.prevWheelSuspDeltas = [
      this.computeWheelSuspensionDelta(0),
      this.computeWheelSuspensionDelta(1),
      this.computeWheelSuspensionDelta(2),
      this.computeWheelSuspensionDelta(3),
    ];
    this.wheelSlipRatios = [0, 0, 0, 0];
    this.wheelSlipAngles = [0, 0, 0, 0];
    this.wheelLongForces = [0, 0, 0, 0];
    this.wheelLatForces = [0, 0, 0, 0];
    this.currentSteerAngleRad = 0;
    this.prevSteerAngleRad = 0;
    this.wallCollisionCount = 0;
    this.loop.reset();
  }

  /**
   * Advances simulation using the fixed-timestep accumulator (`120 Hz`) and returns
   * the latest render interpolation pose, wheel states, and step metadata.
   */
  update(frameDtSeconds: number, controls: VehicleControls): {
    readonly stepsExecuted: number;
    readonly alpha: number;
    readonly simTime: number;
    readonly interpolatedPose: VehiclePose;
    readonly interpolatedWheels: WheelSlotTuple<InterpolatedWheelRenderState>;
  } {
    const stepResult = this.loop.advance(frameDtSeconds, (dt) => {
      this.stepFixed(controls, dt);
    });

    return {
      stepsExecuted: stepResult.stepsExecuted,
      alpha: stepResult.alpha,
      simTime: stepResult.simTime,
      interpolatedPose: this.getInterpolatedPose(stepResult.alpha),
      interpolatedWheels: this.getInterpolatedWheelStates(stepResult.alpha),
    };
  }

  /**
   * Executes a single deterministic physics substep of duration `dt` seconds.
   */
  stepFixed(controls: VehicleControls, dt: number = this.loop.fixedDt): void {
    if (!Number.isFinite(dt) || dt <= 0) {
      return;
    }

    // Snapshot previous pose & wheel state in-place (zero per-tick allocations).
    this.prevPose.position.x = this.body.position.x;
    this.prevPose.position.y = this.body.position.y;
    this.prevPose.position.z = this.body.position.z;
    this.prevPose.orientation.x = this.body.orientation.x;
    this.prevPose.orientation.y = this.body.orientation.y;
    this.prevPose.orientation.z = this.body.orientation.z;
    this.prevPose.orientation.w = this.body.orientation.w;

    this.prevWheelSuspDeltas[0] = this.computeWheelSuspensionDelta(0);
    this.prevWheelSuspDeltas[1] = this.computeWheelSuspensionDelta(1);
    this.prevWheelSuspDeltas[2] = this.computeWheelSuspensionDelta(2);
    this.prevWheelSuspDeltas[3] = this.computeWheelSuspensionDelta(3);
    this.prevSteerAngleRad = this.currentSteerAngleRad;
    this.prevWheelSpinAngles[0] = this.wheelSpinAngles[0];
    this.prevWheelSpinAngles[1] = this.wheelSpinAngles[1];
    this.prevWheelSpinAngles[2] = this.wheelSpinAngles[2];
    this.prevWheelSpinAngles[3] = this.wheelSpinAngles[3];

    const throttle = clamp(controls.throttle, 0, 1);
    const brake = clamp(controls.brake, 0, 1);
    const handbrake = clamp(controls.handbrake, 0, 1);
    const steer = clamp(controls.steer, -1, 1);

    // 1. Raycast & solve suspension
    const hits = castSuspensionRays(this.body, this.spec, this.collisionIndex);
    this.suspension = solveSuspension(this.body, this.spec, hits, this.suspension, dt);

    // 2. Compute chassis velocities & shape steering (slip-aware peak grip + GT Sport countersteer assist)
    const chassisForward = quatRotateVec3Into(
      this.body.orientation,
      VEC3_FORWARD,
      this.liveForwardScratch,
    );
    const chassisRight = quatRotateVec3Into(
      this.body.orientation,
      VEC3_RIGHT,
      this.liveRightScratch,
    );
    const forwardSpeedMps = vec3Dot(this.body.linearVelocity, chassisForward);
    const rightSpeedMps = vec3Dot(this.body.linearVelocity, chassisRight);
    const refForwardMps = Math.max(4.0, Math.abs(forwardSpeedMps));
    const preStepBodySlipRad = Math.atan2(rightSpeedMps, refForwardMps);

    const rawSteerAngleRad = steer * this.spec.maxSteerAngleRad;
    let shapedSteerAngleRad = rawSteerAngleRad;

    const speedBlend = smoothstep(3.5, 10.5, forwardSpeedMps);
    const hbBlend = 1 - smoothstep(0.0, 0.25, handbrake);
    if (speedBlend * hbBlend > 0) {
      const wheelbaseMeters = Math.max(
        1.8,
        Math.abs((this.spec.wheels[2]?.localPosition.z ?? 1.3) - (this.spec.wheels[0]?.localPosition.z ?? -1.3)),
      );
      // Scale lateral target slightly under heavy footbraking so low-speed trail-braking stays
      // near peak front slip instead of scrubbing past 20 deg on the friction circle.
      const brakeLatScale = 1 - 0.35 * brake;
      const latAccelTarget =
        this.spec.tyres.front.peakMuAsphalt * GRAVITY_MPS2 * 1.56 * brakeLatScale;
      const speedClamped = Math.max(forwardSpeedMps, 6.0);
      const alphaMarginRad = clamp(1.06 / speedClamped, 0.036, 0.078);
      const maxWheelSteerRad = Math.min(
        this.spec.maxSteerAngleRad,
        (wheelbaseMeters * latAccelTarget) / (speedClamped * speedClamped) + alphaMarginRad,
      );
      // Map steering monotonically across [0, 1] without flat-clamping 75%-100% raw inputs,
      // while letting keyboard full lock (inputSpeedScale) reach 88% of maxWheelSteerRad.
      const inputSpeedScale = clamp(
        computeMaxSteeringForSpeed(Math.max(0, forwardSpeedMps)),
        0.2,
        0.95,
      );
      const absSteer = Math.abs(steer);
      const kbFullFraction = 0.88;
      const effectiveSteerFrac =
        absSteer <= inputSpeedScale
          ? (absSteer / inputSpeedScale) * kbFullFraction
          : kbFullFraction +
            ((absSteer - inputSpeedScale) / Math.max(1e-4, 1 - inputSpeedScale)) *
              (1 - kbFullFraction);
      const cappedSteerRad = Math.sign(steer) * effectiveSteerFrac * maxWheelSteerRad;
      const counterFade = 1 - smoothstep(0.03, 0.15, -steer * preStepBodySlipRad);
      const capWeight = speedBlend * hbBlend * counterFade;
      shapedSteerAngleRad = rawSteerAngleRad * (1 - capWeight) + cappedSteerRad * capWeight;

      const csaSpeedBlend = smoothstep(8.0, 14.0, forwardSpeedMps);
      if (csaSpeedBlend > 0) {
        const releaseFactor = 1 - smoothstep(0.02, 0.25, Math.abs(steer));
        const counterFactor = smoothstep(0.02, 0.12, -steer * preStepBodySlipRad);
        const assistMix = Math.max(releaseFactor, counterFactor);
        const csaThreshold = 0.26 - 0.12 * assistMix;
        const csaRamp = smoothstep(csaThreshold, csaThreshold + 0.3, Math.abs(preStepBodySlipRad));
        // Keep hands-off CSA subtle so front tyres retain restoring lateral bite instead of
        // zeroing front slip angle and crabbing sideways after straightening wheels.
        const csaTargetWeight =
          0.18 + 0.06 * releaseFactor + 0.44 * counterFactor * (1 - releaseFactor);
        const csaWeight = csaRamp * csaTargetWeight * csaSpeedBlend * hbBlend;
        const csaAngle = clamp(-preStepBodySlipRad, -0.22, 0.22);
        shapedSteerAngleRad =
          shapedSteerAngleRad * (1 - csaWeight) + csaAngle * csaWeight;
      }
    }

    shapedSteerAngleRad = clamp(
      shapedSteerAngleRad,
      -this.spec.maxSteerAngleRad,
      this.spec.maxSteerAngleRad,
    );
    const isReturningOrCountering =
      Math.abs(shapedSteerAngleRad) < Math.abs(this.currentSteerAngleRad) ||
      shapedSteerAngleRad * this.currentSteerAngleRad < 0 ||
      handbrake > 0.1;
    const turnInRackRate = 5.2 - 2.2 * smoothstep(14.0, 42.0, forwardSpeedMps);
    const maxRackStep =
      (isReturningOrCountering ? MAX_STEER_RACK_RATE_RAD_S : turnInRackRate) * dt;
    const steerAngleRad = clamp(
      shapedSteerAngleRad,
      this.currentSteerAngleRad - maxRackStep,
      this.currentSteerAngleRad + maxRackStep,
    );
    this.currentSteerAngleRad = steerAngleRad;

    const frontSplit = this.spec.drivetrain.frontTorqueSplit;
    const rearSplit = 1 - frontSplit;
    const frontSlipAvg = (this.wheelSlipRatios[0] + this.wheelSlipRatios[1]) * 0.5;
    const rearSlipAvg = (this.wheelSlipRatios[2] + this.wheelSlipRatios[3]) * 0.5;
    const drivenSlipRatio = frontSlipAvg * frontSplit + rearSlipAvg * rearSplit;
    const frontSlipMax = Math.max(this.wheelSlipRatios[0], this.wheelSlipRatios[1]);
    const rearSlipMax = Math.max(this.wheelSlipRatios[2], this.wheelSlipRatios[3]);
    const maxDrivenSlipRatio =
      frontSplit > 0.01 && rearSplit > 0.01
        ? Math.max(frontSlipMax, rearSlipMax)
        : frontSplit > 0.5
          ? frontSlipMax
          : rearSlipMax;
    // Engage progressive traction modulation on straightened-wheel slide recovery (from ~3 deg slip)
    // and only at deep oversteer (> ~11 deg) while steering, keeping Space drift initiation crisp.
    const centerRecoveryBlend = 1 - smoothstep(0.04, 0.25, Math.abs(steer));
    const exitSlipDemand =
      centerRecoveryBlend * smoothstep(0.05, 0.16, Math.abs(preStepBodySlipRad));
    const cornerSlipDemand = smoothstep(0.2, 0.34, Math.abs(preStepBodySlipRad));
    const corneringTractionDemand = clamp(
      Math.max(exitSlipDemand, cornerSlipDemand) * (1 - smoothstep(0.0, 0.2, handbrake)),
      0,
      1,
    );

    stepDrivetrain(
      this.drivetrain,
      this.spec,
      {
        throttle,
        brake,
        handbrake,
        steer,
        ...(controls.shiftUp !== undefined ? { shiftUp: controls.shiftUp } : {}),
        ...(controls.shiftDown !== undefined ? { shiftDown: controls.shiftDown } : {}),
      },
      this.wheelAngularSpeeds,
      forwardSpeedMps,
      dt,
      drivenSlipRatio,
      corneringTractionDemand,
      maxDrivenSlipRatio,
    );

    const effectiveBrake = this.drivetrain.effectiveBrake;
    const effectiveThrottle =
      this.drivetrain.transmissionMode === 'auto' && this.drivetrain.gear === -1
        ? brake
        : throttle;

    const reflectedInertia = computeReflectedWheelInertiaKgM2(
      this.spec,
      this.drivetrain.gear,
      this.drivetrain.clutchEngagement,
    );

    // 3. Per-wheel tyre forces and spin integration
    const cosSteer = Math.cos(steerAngleRad);
    const sinSteer = Math.sin(steerAngleRad);
    // Positive steer (+Y CCW) turns local forward (0,0,-1) toward (-sin, 0, -cos)
    this.steeredFwdLocalScratch.x = -sinSteer;
    this.steeredFwdLocalScratch.y = 0;
    this.steeredFwdLocalScratch.z = -cosSteer;
    this.steeredRightLocalScratch.x = cosSteer;
    this.steeredRightLocalScratch.y = 0;
    this.steeredRightLocalScratch.z = -sinSteer;
    const steeredForwardLocal: PhysicsVec3 = this.steeredFwdLocalScratch;
    const steeredRightLocal: PhysicsVec3 = this.steeredRightLocalScratch;

    // Cornering Brake Control (CBC) & steering-aware ABS scalars (only active when absEnabled === true)
    const steerDemand = clamp((Math.abs(steer) - 0.05) / 0.55, 0, 1);
    const outerFrontIdx = steer > 0 ? 1 : 0;
    const innerFrontIdx = 1 - outerFrontIdx;
    const outerFrontFz = this.suspension[outerFrontIdx]?.normalForce ?? 0;
    const innerFrontFz = this.suspension[innerFrontIdx]?.normalForce ?? 0;
    const rawCbcRatio =
      outerFrontFz > 1
        ? clamp(innerFrontFz / outerFrontFz, CBC_OUTER_FRONT_MIN_FLOOR_RATIO, 1.0)
        : 1.0;
    const outerFrontCbcScale = 1 - steerDemand * 0.85 * (1 - rawCbcRatio);
    const frontCornerPressureScale = 1 - steerDemand * 0.28;

    const activeTotalRatio =
      this.drivetrain.gear >= 1 && this.drivetrain.clutchEngagement >= 0.95
        ? Math.abs(getGearRatio(this.spec, this.drivetrain.gear)) *
          this.spec.drivetrain.finalDriveRatio
        : 0;
    const revLimSoftWheelOmega =
      activeTotalRatio > 1e-4
        ? ((this.spec.engine.redlineRpm - REV_LIMITER_SOFT_START_OFFSET_RPM) * RPM_TO_RAD_S) /
          activeTotalRatio
        : 0;
    const revLimHardWheelOmega =
      activeTotalRatio > 1e-4
        ? ((this.spec.engine.redlineRpm + REV_LIMITER_HARD_CUT_OFFSET_RPM) * RPM_TO_RAD_S) /
          activeTotalRatio
        : 0;
    const drivenShaftWheelOmega =
      0.5 * ((this.wheelAngularSpeeds[0] ?? 0) + (this.wheelAngularSpeeds[1] ?? 0)) * frontSplit +
      0.5 * ((this.wheelAngularSpeeds[2] ?? 0) + (this.wheelAngularSpeeds[3] ?? 0)) * rearSplit;

    let groundedCount = 0;
    for (let i = 0; i < 4; i += 1) {
      const wheelSpec = this.spec.wheels[i]!;
      const susp = this.suspension[i]!;
      const stepSlot = this.wheelSpinStepPool[i]!;
      const driveTorque = this.drivetrain.wheelDriveTorquesNm[i] ?? 0;

      const rawFootBrakeTorque =
        wheelSpec.axle === 'front'
          ? effectiveBrake * this.spec.brakes.maxFrontWheelTorqueNm
          : effectiveBrake * this.spec.brakes.maxRearWheelTorqueNm;
      const handbrakeTorque =
        wheelSpec.axle === 'rear' ? handbrake * this.spec.brakes.handbrakeRearWheelTorqueNm : 0;
      const isRearHandbrakeActive = wheelSpec.axle === 'rear' && handbrake >= 0.1;

      const localFwd = wheelSpec.steerable ? steeredForwardLocal : VEC3_FORWARD;
      const localRight = wheelSpec.steerable ? steeredRightLocal : VEC3_RIGHT;
      const worldWheelFwd = quatRotateVec3(this.body.orientation, localFwd);
      const worldWheelRight = quatRotateVec3(this.body.orientation, localRight);

      const isDrivenWheel = wheelSpec.axle === 'front' ? frontSplit > 0 : rearSplit > 0;
      const isWheelSpinning = Math.abs(this.wheelSlipRatios[i] ?? 0) > 0.55;
      const effectiveWheelInertia =
        wheelSpec.inertiaKgM2 + (isDrivenWheel && isWheelSpinning ? reflectedInertia : 0);

      if (!susp.grounded || susp.normalForce <= 0) {
        this.wheelSlipRatios[i] = 0;
        this.wheelSlipAngles[i] = 0;
        this.wheelLongForces[i] = 0;
        this.wheelLatForces[i] = 0;

        stepSlot.grounded = false;
        stepSlot.driveTorque = driveTorque;
        stepSlot.appliedBrakeTorque = Math.max(rawFootBrakeTorque, handbrakeTorque);
        stepSlot.effectiveWheelInertia = effectiveWheelInertia;
        stepSlot.contactForward = worldWheelFwd;
        stepSlot.lateralForceN = 0;
        stepSlot.hasAbs = false;
        stepSlot.hasRevLimiter = false;
        continue;
      }

      groundedCount += 1;

      const normal = susp.contactNormal;
      const contactForward = vec3Normalize(
        vec3Sub(worldWheelFwd, vec3Scale(normal, vec3Dot(worldWheelFwd, normal))),
        worldWheelFwd,
      );
      const contactRight = vec3Normalize(
        vec3Cross(contactForward, normal),
        worldWheelRight,
      );

      const patchVel = getWorldPointVelocity(this.body, susp.contactPoint);
      const patchForwardSpeed = vec3Dot(patchVel, contactForward);
      const patchRightSpeed = vec3Dot(patchVel, contactRight);

      const compound = this.spec.tyres[wheelSpec.axle];
      const tyreOut = computeTyreForces({
        normalForceN: susp.normalForce,
        wheelAngularSpeedRadS: this.wheelAngularSpeeds[i] ?? 0,
        wheelRadiusMeters: wheelSpec.radiusMeters,
        patchForwardSpeedMps: patchForwardSpeed,
        patchRightSpeedMps: patchRightSpeed,
        compound,
        surfaceType: susp.surfaceType,
        axle: wheelSpec.axle,
        handbrakeActive: wheelSpec.axle === 'rear' && handbrake > 0.25,
      });

      this.wheelSlipRatios[i] = tyreOut.slipRatio;
      this.wheelSlipAngles[i] = tyreOut.slipAngleRad;
      this.wheelLongForces[i] = tyreOut.longitudinalForceN;
      this.wheelLatForces[i] = tyreOut.lateralForceN;

      const lateralPoint = vec3Add(
        susp.contactPoint,
        vec3Scale(normal, this.tyreForceHeights.lateralLiftMeters),
      );
      const longLift =
        tyreOut.longitudinalForceN < 0
          ? this.tyreForceHeights.antiDiveLiftMeters
          : this.tyreForceHeights.antiSquatLiftMeters;
      const longPoint = vec3Add(susp.contactPoint, vec3Scale(normal, longLift));
      applyWorldForceAtPoint(
        this.body,
        vec3Scale(contactRight, tyreOut.lateralForceN),
        lateralPoint,
      );
      applyWorldForceAtPoint(
        this.body,
        vec3Scale(contactForward, tyreOut.longitudinalForceN),
        longPoint,
      );

      // When ABS is On, pass steering-aware slip targets and floored CBC into the 960 Hz wheel-spin
      // substep loop so low-speed ABS modulation never suffers 120 Hz Nyquist slip reversal.
      // When ABS is Off, apply raw unmodulated footbrake torque. Rear handbrake stays strictly unmodulated.
      stepSlot.hasAbs = false;
      if (
        this.absEnabled &&
        rawFootBrakeTorque > 0 &&
        !isRearHandbrakeActive &&
        Math.abs(patchForwardSpeed) > ABS_MIN_SPEED_MPS
      ) {
        const isFront = wheelSpec.axle === 'front';
        const isOuterFront = isFront && steerDemand > 0 && i === outerFrontIdx;
        const cornerScale =
          isFront && steerDemand > 0
            ? frontCornerPressureScale * (isOuterFront ? outerFrontCbcScale : 1)
            : 1;
        const targetSlip = isFront
          ? ABS_STRAIGHT_TARGET_SLIP_RATIO +
            (ABS_CORNER_FRONT_TARGET_SLIP_RATIO - ABS_STRAIGHT_TARGET_SLIP_RATIO) * steerDemand
          : ABS_STRAIGHT_TARGET_SLIP_RATIO;

        stepSlot.hasAbs = true;
        stepSlot.absConfig.baseFootBrakeTorqueNm = rawFootBrakeTorque * cornerScale;
        stepSlot.absConfig.handbrakeTorqueNm = handbrakeTorque;
        stepSlot.absConfig.targetSlipRatio = targetSlip;
        stepSlot.absConfig.releaseBand = ABS_RELEASE_BAND;
        stepSlot.absConfig.minTorqueScale = ABS_MIN_TORQUE_SCALE;
        stepSlot.absConfig.gripTorqueCapMultiplier = ABS_GRIP_TORQUE_CAP_MULTIPLIER * cornerScale;
        stepSlot.absConfig.minSpeedMps = ABS_MIN_SPEED_MPS;
      }
      const appliedBrakeTorque = Math.max(rawFootBrakeTorque, handbrakeTorque);
      stepSlot.hasRevLimiter = false;
      const unscaledDriveTorqueNm = this.drivetrain.unscaledWheelDriveTorquesNm[i] ?? 0;
      if (isDrivenWheel && activeTotalRatio > 1e-4 && unscaledDriveTorqueNm > 0) {
        const curWheelOmega = this.wheelAngularSpeeds[i] ?? 0;
        const softStartOmegaRadS = Math.max(
          0,
          curWheelOmega + (revLimSoftWheelOmega - drivenShaftWheelOmega),
        );
        const hardCutOmegaRadS = Math.max(
          softStartOmegaRadS + 1e-3,
          curWheelOmega + (revLimHardWheelOmega - drivenShaftWheelOmega),
        );
        const maxPossibleOmegaDelta =
          (unscaledDriveTorqueNm / Math.max(0.05, effectiveWheelInertia)) * dt;
        if (curWheelOmega + maxPossibleOmegaDelta >= softStartOmegaRadS) {
          stepSlot.hasRevLimiter = true;
          stepSlot.revLimiterConfig.softStartOmegaRadS = softStartOmegaRadS;
          stepSlot.revLimiterConfig.hardCutOmegaRadS = hardCutOmegaRadS;
          stepSlot.revLimiterConfig.unscaledDriveTorqueNm = unscaledDriveTorqueNm;
        }
      }
      stepSlot.grounded = true;
      stepSlot.driveTorque = driveTorque;
      stepSlot.appliedBrakeTorque = appliedBrakeTorque;
      stepSlot.effectiveWheelInertia = effectiveWheelInertia;
      stepSlot.contactForward = contactForward;
      stepSlot.lateralForceN = tyreOut.lateralForceN;
    }

    // 4. Gravity, aerodynamics, continuous oversteer/center yaw stability damping, and rigid-body integration
    applyGravityForce(this.body, this.rbParams);
    applyAerodynamicForces(this.body, this.rbParams);
    const hbDampFade = 1 - smoothstep(0.0, 0.2, handbrake);
    if (groundedCount >= 2 && hbDampFade > 0 && forwardSpeedMps > 3.0) {
      const yawRate = this.body.angularVelocity.y;
      const frontSlipAbs =
        (Math.abs(this.wheelSlipAngles[0]) + Math.abs(this.wheelSlipAngles[1])) * 0.5;
      const rearSlipAbs =
        (Math.abs(this.wheelSlipAngles[2]) + Math.abs(this.wheelSlipAngles[3])) * 0.5;
      const absBodySlip = Math.abs(preStepBodySlipRad);
      const oversteerExcess = Math.max(0, rearSlipAbs - frontSlipAbs - 0.06);

      const centerBlend = 1 - smoothstep(0.02, 0.22, Math.abs(steer));
      const centerGain = 3.6 * centerBlend;
      const counterBlend = smoothstep(0.02, 0.15, -steer * yawRate);
      const counterGain = 2.5 * counterBlend;
      const excessSlipGain =
        smoothstep(0.22, 0.44, absBodySlip) * 1.8 +
        smoothstep(0.05, 0.22, oversteerExcess) * smoothstep(0.16, 0.3, absBodySlip) * 1.6;
      const gain = Math.min(3.8, Math.max(centerGain, counterGain) + excessSlipGain) * hbDampFade;

      // On straightened wheels (centerBlend), damp toward an overdamped slip-aligning target yaw
      // rate (-k * beta: +beta means nose left of velocity -> -yawRate aligns nose onto velocity)
      // so exits settle monotonically to beta -> 0 without sideways crabbing or tank-slappers.
      const alignBlend = centerBlend * smoothstep(0.015, 0.06, absBodySlip) * hbDampFade;
      const yawTarget =
        alignBlend > 0
          ? -clamp(preStepBodySlipRad * 0.85, -0.65, 0.65) * alignBlend
          : 0;
      const yawError = yawRate - yawTarget;

      if (gain > 0 && Math.abs(yawError) > 1e-4) {
        const speedFactor = clamp(forwardSpeedMps / 25, 0.45, 1.4);
        const maxAccel = 8.0 * this.spec.inertiaLocal.y;
        const yawStabilityTorque = clamp(
          -yawError * gain * speedFactor * this.spec.inertiaLocal.y,
          -maxAccel,
          maxAccel,
        );
        this.yawTorqueScratch.x = 0;
        this.yawTorqueScratch.y = yawStabilityTorque;
        this.yawTorqueScratch.z = 0;
        applyWorldTorque(this.body, this.yawTorqueScratch);
      }
    }
    integrateRigidBody(this.body, this.rbParams, dt);

    // 4b. Post-integration wheel spin update using updated rigid-body velocity so rolling wheels never lag behind dv
    for (let i = 0; i < 4; i += 1) {
      const spinData = this.wheelSpinStepPool[i]!;
      const wheelSpec = this.spec.wheels[i]!;
      const susp = this.suspension[i]!;
      let nextOmega: number;
      if (!spinData.grounded) {
        nextOmega = stepWheelSpin(
          this.wheelAngularSpeeds[i] ?? 0,
          spinData.driveTorque,
          spinData.appliedBrakeTorque,
          0,
          wheelSpec.radiusMeters,
          spinData.effectiveWheelInertia,
          0,
          dt,
        );
      } else {
        const postPatchVel = getWorldPointVelocity(this.body, susp.contactPoint);
        const postPatchFwd = vec3Dot(postPatchVel, spinData.contactForward);
        nextOmega = stepWheelSpinGrounded({
          wheelOmegaRadS: this.wheelAngularSpeeds[i] ?? 0,
          driveTorqueNm: spinData.driveTorque,
          brakeTorqueNm: spinData.appliedBrakeTorque,
          normalForceN: susp.normalForce,
          lateralForceN: spinData.lateralForceN,
          wheelRadiusMeters: wheelSpec.radiusMeters,
          wheelInertiaKgM2: spinData.effectiveWheelInertia,
          patchForwardSpeedMps: postPatchFwd,
          compound: this.spec.tyres[wheelSpec.axle],
          surfaceType: susp.surfaceType,
          dt,
          ...(spinData.hasAbs ? { absConfig: spinData.absConfig } : {}),
          ...(spinData.hasRevLimiter ? { revLimiterConfig: spinData.revLimiterConfig } : {}),
        });
      }
      this.wheelAngularSpeeds[i] = nextOmega;
      const spinDelta = nextOmega * dt;
      this.lastWheelSpinDeltas[i] = spinDelta;
      this.wheelSpinAngles[i] = ((this.wheelSpinAngles[i] ?? 0) + spinDelta) % (Math.PI * 2);
    }

    // 5. Stationary brake-hold damping to eliminate low-speed numerical creep
    if (
      groundedCount >= 2 &&
      effectiveThrottle < 0.05 &&
      (effectiveBrake > 0.1 || handbrake > 0.1) &&
      Math.hypot(this.body.linearVelocity.x, this.body.linearVelocity.z) <
        BRAKE_HOLD_SPEED_THRESHOLD_MPS
    ) {
      const holdDamp = Math.exp(-BRAKE_HOLD_DAMPING_RATE * dt);
      this.body.linearVelocity = {
        x: this.body.linearVelocity.x * holdDamp,
        y: this.body.linearVelocity.y,
        z: this.body.linearVelocity.z * holdDamp,
      };
      this.body.angularVelocity = {
        x: this.body.angularVelocity.x * holdDamp,
        y: this.body.angularVelocity.y * holdDamp,
        z: this.body.angularVelocity.z * holdDamp,
      };
    }

    // 6. Horizontal chassis wall barrier collision resolution (with swept prevPosition CCD)
    const wallRes = this.collisionIndex.resolveChassisWallCollisions({
      position: this.body.position,
      prevPosition: this.prevPose.position,
      orientation: this.body.orientation,
      linearVelocity: this.body.linearVelocity,
      angularVelocity: this.body.angularVelocity,
      halfExtents: this.spec.halfExtents,
      massKg: this.rbParams.massKg,
      inertiaY: this.spec.inertiaLocal.y,
    });

    if (wallRes.collided) {
      this.wallCollisionCount += 1;
      this.body.position = vec3Add(this.body.position, wallRes.positionCorrection);
      this.body.linearVelocity = vec3Add(
        this.body.linearVelocity,
        wallRes.linearVelocityDelta,
      );
      this.body.angularVelocity = vec3Add(
        this.body.angularVelocity,
        wallRes.angularVelocityDelta,
      );
      // Wall impacts keep natural suspension recoil; only extreme roll/pitch spin is gently damped.
      const w = this.body.angularVelocity;
      const tiltRate = Math.hypot(w.x, w.z);
      if (tiltRate > WALL_TILT_DAMP_THRESHOLD_RAD_S) {
        const damp = Math.exp(-WALL_TILT_DAMP_RATE * dt);
        const target = WALL_TILT_DAMP_THRESHOLD_RAD_S / tiltRate;
        const k = Math.max(target, damp);
        this.body.angularVelocity = { x: w.x * k, y: w.y, z: w.z * k };
      }
    }

    // 6a. Anti-rollover stabilization and smooth self-righting
    this.body.angularVelocity = stabilizeChassisTilt(
      this.body.orientation,
      this.body.angularVelocity,
      groundedCount,
      dt,
    );

    // 6b. Solid chassis underbody & sill ground clearance against actual 3D ground triangles
    const underbodyRight = quatRotateVec3Into(
      this.body.orientation,
      VEC3_RIGHT,
      this.liveRightScratch,
    );
    const underbodyFwd = quatRotateVec3Into(
      this.body.orientation,
      VEC3_FORWARD,
      this.liveForwardScratch,
    );
    const underbodyUp = quatRotateVec3Into(this.body.orientation, VEC3_UP, this.liveUpScratch);
    const sampleHalfW = this.spec.halfExtents.x * 0.82;
    const sampleHalfL = this.spec.halfExtents.z * 0.78;
    const sampleLocalY =
      -this.spec.comHeightMeters + CHASSIS_UNDERBODY_REST_CLEARANCE_METERS;
    const bx = this.body.position.x;
    const by = this.body.position.y;
    const bz = this.body.position.z;
    const uyx = underbodyUp.x * sampleLocalY;
    const uyy = underbodyUp.y * sampleLocalY;
    const uyz = underbodyUp.z * sampleLocalY;
    const rwx = underbodyRight.x * sampleHalfW;
    const rwy = underbodyRight.y * sampleHalfW;
    const rwz = underbodyRight.z * sampleHalfW;
    const flx = underbodyFwd.x * sampleHalfL;
    const fly = underbodyFwd.y * sampleHalfL;
    const flz = underbodyFwd.z * sampleHalfL;

    const up0 = this.underbodyPointsScratch[0];
    up0.x = bx + uyx;
    up0.y = by + uyy;
    up0.z = bz + uyz;

    const up1 = this.underbodyPointsScratch[1];
    up1.x = bx + (uyx + (-rwx + flx));
    up1.y = by + (uyy + (-rwy + fly));
    up1.z = bz + (uyz + (-rwz + flz));

    const up2 = this.underbodyPointsScratch[2];
    up2.x = bx + (uyx + (rwx + flx));
    up2.y = by + (uyy + (rwy + fly));
    up2.z = bz + (uyz + (rwz + flz));

    const up3 = this.underbodyPointsScratch[3];
    up3.x = bx + (uyx + (-rwx - flx));
    up3.y = by + (uyy + (-rwy - fly));
    up3.z = bz + (uyz + (-rwz - flz));

    const up4 = this.underbodyPointsScratch[4];
    up4.x = bx + (uyx + (rwx - flx));
    up4.y = by + (uyy + (rwy - fly));
    up4.z = bz + (uyz + (rwz - flz));

    let maxUnderbodyPen = 0;
    let deepestUnderbodyNormal: PhysicsVec3 = VEC3_UP;
    let deepestUnderbodySurface: PhysicsSurfaceType = 'asphalt';
    for (let u = 0; u < 5; u += 1) {
      const pt = this.underbodyPointsScratch[u]!;
      this.rayOriginScratch.x = pt.x;
      this.rayOriginScratch.y = pt.y + 0.85;
      this.rayOriginScratch.z = pt.z;
      const gHit = this.collisionIndex.raycastWheelDown(this.rayOriginScratch, this.rayDirDown, 1.6);
      if (gHit === null || gHit.normal.y < 0.5) {
        continue;
      }
      const pen = gHit.point.y + CHASSIS_UNDERBODY_MIN_CLEARANCE_METERS - pt.y;
      if (pen > maxUnderbodyPen) {
        maxUnderbodyPen = pen;
        deepestUnderbodyNormal = gHit.normal;
        deepestUnderbodySurface = gHit.surfaceType;
      }
    }

    if (maxUnderbodyPen > 0) {
      this.body.position = {
        ...this.body.position,
        y: this.body.position.y + Math.min(maxUnderbodyPen, 0.35),
      };
      // Prevent discrete kerb bevel slopes from converting forward speed into vertical launches.
      const projNormal =
        deepestUnderbodySurface === 'kerb' ||
        (deepestUnderbodyNormal.y < 0.94 && maxUnderbodyPen < 0.08)
          ? VEC3_UP
          : deepestUnderbodyNormal;
      // Project out only velocity directed INTO the selected normal and cap upward vy injection.
      const vIntoGround = vec3Dot(this.body.linearVelocity, projNormal);
      if (vIntoGround < 0) {
        const velProjScale =
          groundedCount >= 3 &&
          deepestUnderbodySurface === 'asphalt' &&
          maxUnderbodyPen < UNDERBODY_ASPHALT_GRAZE_DEPTH_METERS
            ? smoothstep(0, UNDERBODY_ASPHALT_GRAZE_DEPTH_METERS, maxUnderbodyPen)
            : 1.0;
        const preVy = this.body.linearVelocity.y;
        const delta = vec3Scale(projNormal, -vIntoGround * velProjScale);
        const maxAddedVy = Math.max(0, -preVy + 0.4);
        const appliedVy = Math.min(delta.y, maxAddedVy);
        this.body.linearVelocity = {
          x: this.body.linearVelocity.x + delta.x,
          y: preVy + appliedVy,
          z: this.body.linearVelocity.z + delta.z,
        };
      }
      this.body.angularVelocity = {
        x: this.body.angularVelocity.x * 0.9,
        y: this.body.angularVelocity.y,
        z: this.body.angularVelocity.z * 0.9,
      };
    }

    // Hard void-fall safety reset: only triggers on genuine fall-through (> 5 m below track), never on normal impacts.
    if (groundedCount === 0) {
      const deepBelowLastValid =
        this.body.position.y < this.lastValidOnTrackPose.position.y - VOID_FALL_RESET_DEPTH_METERS;
      const deepBelowMesh =
        this.body.position.y < this.collisionIndex.mesh.bounds.min.y - VOID_FALL_RESET_DEPTH_METERS;
      if (deepBelowLastValid || deepBelowMesh) {
        const safetyHit = this.collisionIndex.raycastWheelDown(
          { x: this.body.position.x, y: this.body.position.y + 4, z: this.body.position.z },
          { x: 0, y: -1, z: 0 },
          20,
        );
        if (safetyHit === null) {
          const escDx = this.body.position.x - this.lastValidOnTrackPose.position.x;
          const escDz = this.body.position.z - this.lastValidOnTrackPose.position.z;
          const escLen = Math.hypot(escDx, escDz);
          this.body.position = { ...this.lastValidOnTrackPose.position };
          if (escLen > 1e-4) {
            const ux = escDx / escLen;
            const uz = escDz / escLen;
            const vOut = this.body.linearVelocity.x * ux + this.body.linearVelocity.z * uz;
            if (vOut > 0) {
              this.body.linearVelocity = {
                x: (this.body.linearVelocity.x - ux * vOut) * 0.5,
                y: this.body.linearVelocity.y * 0.5,
                z: (this.body.linearVelocity.z - uz * vOut) * 0.5,
              };
            } else {
              this.body.linearVelocity = vec3Scale(this.body.linearVelocity, 0.5);
            }
          } else {
            this.body.linearVelocity = vec3Scale(this.body.linearVelocity, 0.5);
          }
          this.body.angularVelocity = vec3Scale(this.body.angularVelocity, 0.5);
          this.wallCollisionCount += 1;
        }
      }
    } else if (groundedCount >= 3 && !wallRes.collided && maxUnderbodyPen <= 0) {
      this.lastValidOnTrackPose.position.x = this.body.position.x;
      this.lastValidOnTrackPose.position.y = this.body.position.y;
      this.lastValidOnTrackPose.position.z = this.body.position.z;
      this.lastValidOnTrackPose.orientation.x = this.body.orientation.x;
      this.lastValidOnTrackPose.orientation.y = this.body.orientation.y;
      this.lastValidOnTrackPose.orientation.z = this.body.orientation.z;
      this.lastValidOnTrackPose.orientation.w = this.body.orientation.w;
    }

    // 7. Finite-state safety guard
    if (
      !isFiniteVec3(this.body.position) ||
      !isFiniteQuat(this.body.orientation) ||
      !isFiniteVec3(this.body.linearVelocity) ||
      !isFiniteVec3(this.body.angularVelocity)
    ) {
      this.body = createRigidBodyState(
        { ...this.prevPose.position },
        { ...this.prevPose.orientation },
      );
    }
  }

  getSnapshot(): VehicleSimulationSnapshot {
    const chassisForward = quatRotateVec3(this.body.orientation, VEC3_FORWARD);
    const speedMps = vec3Length(this.body.linearVelocity);
    const forwardSpeedMps = vec3Dot(this.body.linearVelocity, chassisForward);

    const makeWheelSnap = (idx: 0 | 1 | 2 | 3): WheelSimulationSnapshot => {
      const susp = this.suspension[idx];
      const wheelSpec = this.spec.wheels[idx];
      const staticComp = this.spec.suspension[wheelSpec.axle].staticCompressionMeters;
      return {
        grounded: susp.grounded,
        compression: susp.compression,
        suspensionDeltaMeters: susp.grounded
          ? susp.compression - staticComp
          : -(this.spec.suspension[wheelSpec.axle].maxTravelMeters - staticComp),
        normalForce: susp.normalForce,
        surfaceType: susp.surfaceType,
        angularSpeedRadS: this.wheelAngularSpeeds[idx],
        spinAngleRad: this.wheelSpinAngles[idx],
        slipRatio: this.wheelSlipRatios[idx],
        slipAngleRad: this.wheelSlipAngles[idx],
        longitudinalForceN: this.wheelLongForces[idx],
        lateralForceN: this.wheelLatForces[idx],
        steerAngleRad: wheelSpec.steerable ? this.currentSteerAngleRad : 0,
        wheelCenterWorld: susp.wheelCenterWorld,
      };
    };

    return {
      stepCount: this.loop.currentStepCount,
      simTime: this.loop.simTime,
      pose: this.getPose(),
      linearVelocity: { ...this.body.linearVelocity },
      angularVelocity: { ...this.body.angularVelocity },
      speedMps,
      speedKph: speedMps * 3.6,
      forwardSpeedMps,
      gear: this.drivetrain.gear,
      engineRpm: this.drivetrain.engineRpm,
      engineTorqueNm: this.drivetrain.engineTorqueNm,
      revLimiterActive: this.drivetrain.revLimiterActive,
      absEnabled: this.absEnabled,
      wallCollisionCount: this.wallCollisionCount,
      wheels: [
        makeWheelSnap(0),
        makeWheelSnap(1),
        makeWheelSnap(2),
        makeWheelSnap(3),
      ],
    };
  }
}
