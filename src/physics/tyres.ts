import {
  SURFACE_GRIP_MULTIPLIERS,
  SURFACE_ROLLING_RESISTANCE_MULTIPLIERS,
  type TyreCompoundPreset,
} from './carSpec';
import { clamp } from './math';
import type { PhysicsSurfaceType } from './types';

/** Regularization floor (m/s) for slip ratio and slip angle denominators near 0 km/h. */
export const TYRE_SLIP_MIN_SPEED_MPS = 1.0;

/** Upper clamp on dimensionless longitudinal slip ratio magnitude. */
export const TYRE_MAX_SLIP_RATIO = 2.0;

/** Contact patch speed threshold (m/s) below which low-speed viscous damping stabilizes parked cars. */
export const TYRE_LOW_SPEED_DAMP_THRESHOLD_MPS = 1.2;

/** Viscous damping coefficient at near-zero contact patch speed to prevent stationary jitter. */
export const TYRE_LOW_SPEED_VISCOUS_GAIN = 3.2;

/** Reference vertical wheel load (N) for tyre load sensitivity scaling. */
export const TYRE_LOAD_SENSITIVITY_REF_N = 4000;

/** Tyre friction sensitivity slope per reference load increment. */
export const TYRE_LOAD_SENSITIVITY_SLOPE = 0.08;

/** Minimum tyre load sensitivity multiplier under heavy vertical loads. */
export const TYRE_MIN_LOAD_SENSITIVITY = 0.75;

/** Hard clamp on wheel angular velocity (rad/s) to bound numerical spin integration. */
export const TYRE_MAX_SPIN_RAD_S = 400;

/** Multiplier strengthening lateral cornering stiffness (`B`) without altering longitudinal acceleration. */
export const TYRE_LATERAL_PACEJKA_B_SCALE = 1.28;

/** Scale factor applied to rear lateral tyre grip while the handbrake is pulled for clean drift initiation. */
export const TYRE_HANDBRAKE_LATERAL_GRIP_SCALE = 0.055;

/** Front lateral peak scale delivering authentic GT2 asphalt cornering bite without altering longitudinal acceleration. */
export const TYRE_FRONT_LATERAL_PEAK_SCALE = 1.12;

/** Rear lateral peak scale providing authentic rear-axle cornering stability margin without changing drive traction. */
export const TYRE_REAR_LATERAL_PEAK_SCALE = 1.19;

/** Number of micro-substeps used to integrate grounded wheel spin without Nyquist slip chatter or launch lag. */
export const TYRE_GROUNDED_SPIN_SUBSTEPS = 8;

export interface TyreForceInput {
  readonly normalForceN: number;
  readonly wheelAngularSpeedRadS: number;
  readonly wheelRadiusMeters: number;
  readonly patchForwardSpeedMps: number;
  readonly patchRightSpeedMps: number;
  readonly compound: TyreCompoundPreset;
  readonly surfaceType: PhysicsSurfaceType;
  readonly axle?: 'front' | 'rear';
  readonly handbrakeActive?: boolean;
}

export interface TyreForceOutput {
  readonly longitudinalForceN: number;
  readonly lateralForceN: number;
  readonly slipRatio: number;
  readonly slipAngleRad: number;
  readonly effectiveMu: number;
}

export interface GroundedWheelSpinAbsConfig {
  readonly baseFootBrakeTorqueNm: number;
  readonly handbrakeTorqueNm: number;
  readonly targetSlipRatio: number;
  readonly releaseBand: number;
  readonly minTorqueScale: number;
  readonly gripTorqueCapMultiplier: number;
  readonly minSpeedMps: number;
}

export interface GroundedWheelSpinRevLimiterConfig {
  readonly softStartOmegaRadS: number;
  readonly hardCutOmegaRadS: number;
  readonly unscaledDriveTorqueNm: number;
}

export interface GroundedWheelSpinInput {
  readonly wheelOmegaRadS: number;
  readonly driveTorqueNm: number;
  readonly brakeTorqueNm: number;
  readonly normalForceN: number;
  readonly lateralForceN: number;
  readonly wheelRadiusMeters: number;
  readonly wheelInertiaKgM2: number;
  readonly patchForwardSpeedMps: number;
  readonly compound: TyreCompoundPreset;
  readonly surfaceType: PhysicsSurfaceType;
  readonly dt: number;
  readonly absConfig?: GroundedWheelSpinAbsConfig;
  readonly revLimiterConfig?: GroundedWheelSpinRevLimiterConfig;
}

function pacejkaMagicFormula(x: number, b: number, c: number, e: number): number {
  const bx = b * x;
  const inner = bx - e * (bx - Math.atan(bx));
  return Math.sin(c * Math.atan(inner));
}

/**
 * Resolves effective compound × surface friction coefficient including load sensitivity.
 */
export function computeEffectiveTyreMu(
  compound: TyreCompoundPreset,
  surfaceType: PhysicsSurfaceType,
  normalForceN: number,
): number {
  if (normalForceN <= 0) {
    return 0;
  }

  let baseMu: number;
  if (compound.type === 7 && (surfaceType === 'gravel' || surfaceType === 'grass')) {
    // Dirt compound retains superior off-road grip on loose surfaces
    baseMu = compound.peakMuOffroad * (surfaceType === 'gravel' ? 1.0 : 0.85);
  } else {
    baseMu = compound.peakMuAsphalt * SURFACE_GRIP_MULTIPLIERS[surfaceType];
  }

  const loadDelta = (normalForceN - TYRE_LOAD_SENSITIVITY_REF_N) / TYRE_LOAD_SENSITIVITY_REF_N;
  const loadSensitivity = clamp(
    1 - TYRE_LOAD_SENSITIVITY_SLOPE * loadDelta,
    TYRE_MIN_LOAD_SENSITIVITY,
    1.12,
  );
  return Math.max(0.05, baseMu * loadSensitivity);
}

/**
 * Computes longitudinal (`+wheelForward`) and lateral (`+wheelRight`) tyre contact forces
 * using a simplified Pacejka Magic Formula, combined-slip friction circle clamping, and
 * low-speed slip regularization.
 */
export function computeTyreForces(input: TyreForceInput): TyreForceOutput {
  const fz = input.normalForceN;
  if (!Number.isFinite(fz) || fz <= 0) {
    return {
      longitudinalForceN: 0,
      lateralForceN: 0,
      slipRatio: 0,
      slipAngleRad: 0,
      effectiveMu: 0,
    };
  }

  const effectiveMu = computeEffectiveTyreMu(input.compound, input.surfaceType, fz);
  const peakForce = effectiveMu * fz;

  const wheelSurfaceSpeed = input.wheelAngularSpeedRadS * input.wheelRadiusMeters;
  const vRef = Math.max(Math.abs(input.patchForwardSpeedMps), TYRE_SLIP_MIN_SPEED_MPS);

  const slipRatio = clamp(
    (wheelSurfaceSpeed - input.patchForwardSpeedMps) / vRef,
    -TYRE_MAX_SLIP_RATIO,
    TYRE_MAX_SLIP_RATIO,
  );
  const slipAngleRad = Math.atan2(input.patchRightSpeedMps, vRef);

  const fxDrive =
    peakForce *
    pacejkaMagicFormula(
      slipRatio,
      input.compound.pacejkaB,
      input.compound.pacejkaC,
      input.compound.pacejkaE,
    );

  // Positive patchRightSpeedMps means sliding right -> lateral force acts left (-wheelRight)
  // Shape front vs. rear lateral curves for authentic rear-stable GT2 asphalt balance and progressive high-slip behavior.
  let lateralB = input.compound.pacejkaB * TYRE_LATERAL_PACEJKA_B_SCALE;
  let lateralC = Math.min(1.28, input.compound.pacejkaC);
  let lateralE = Math.min(0.45, input.compound.pacejkaE);
  let lateralPeakScale = 1.0;
  if (input.axle === 'front') {
    lateralB = input.compound.pacejkaB * 1.7;
    lateralC = Math.min(1.34, input.compound.pacejkaC);
    lateralE = Math.min(-0.02, input.compound.pacejkaE);
    lateralPeakScale = TYRE_FRONT_LATERAL_PEAK_SCALE;
  } else if (input.axle === 'rear') {
    lateralB = input.compound.pacejkaB * 1.74;
    lateralC = Math.min(1.3, input.compound.pacejkaC);
    lateralE = -0.1;
    lateralPeakScale = TYRE_REAR_LATERAL_PEAK_SCALE;
  }

  let fyLat =
    -peakForce *
    lateralPeakScale *
    pacejkaMagicFormula(slipAngleRad, lateralB, lateralC, lateralE);
  if (input.axle === 'rear' && input.handbrakeActive === true) {
    fyLat *= TYRE_HANDBRAKE_LATERAL_GRIP_SCALE;
  }

  // Rolling resistance opposes forward motion smoothly near 0 speed and increases off-track
  const rrFade = clamp(Math.abs(input.patchForwardSpeedMps) / 0.3, 0, 1);
  const rollingResistanceN =
    -Math.sign(input.patchForwardSpeedMps) *
    input.compound.rollingResistance *
    SURFACE_ROLLING_RESISTANCE_MULTIPLIERS[input.surfaceType] *
    fz *
    rrFade;

  const fxRaw = fxDrive + rollingResistanceN;

  // Low-speed viscous lateral stabilization prevents stationary chatter on flat/sloped surfaces
  const patchSpeed = Math.hypot(input.patchForwardSpeedMps, input.patchRightSpeedMps);
  if (patchSpeed < TYRE_LOW_SPEED_DAMP_THRESHOLD_MPS) {
    const lowSpeedWeight = 1 - patchSpeed / TYRE_LOW_SPEED_DAMP_THRESHOLD_MPS;
    const viscousFy =
      (-TYRE_LOW_SPEED_VISCOUS_GAIN * fz * input.patchRightSpeedMps) /
      TYRE_SLIP_MIN_SPEED_MPS;
    fyLat = fyLat * (1 - lowSpeedWeight) + viscousFy * lowSpeedWeight;
  }

  // Combined-slip friction ellipse clamp (reduces to traction circle when lateralPeakScale === 1)
  let fx = fxRaw;
  let fy = fyLat;
  const latPeak = peakForce * lateralPeakScale;
  const ellipseMag = Math.hypot(fx / peakForce, fy / latPeak);
  if (ellipseMag > 1 && ellipseMag > 1e-6) {
    const scale = 1 / ellipseMag;
    fx *= scale;
    fy *= scale;
  }

  return {
    longitudinalForceN: fx,
    lateralForceN: fy,
    slipRatio,
    slipAngleRad,
    effectiveMu,
  };
}

/**
 * Integrates wheel rotational speed by `dt` under drive torque, tyre reaction torque,
 * and clamping brake torque so braking brings a wheel cleanly to `0 rad/s` without reversal.
 */
export function stepWheelSpin(
  wheelOmegaRadS: number,
  driveTorqueNm: number,
  brakeTorqueNm: number,
  tyreLongitudinalForceN: number,
  wheelRadiusMeters: number,
  wheelInertiaKgM2: number,
  patchForwardSpeedMps: number,
  dt: number,
): number {
  if (!Number.isFinite(dt) || dt <= 0) {
    return wheelOmegaRadS;
  }

  const inertia = Math.max(0.05, wheelInertiaKgM2);
  const roadReactionTorque = tyreLongitudinalForceN * wheelRadiusMeters;
  const netTorqueNoBrake = driveTorqueNm - roadReactionTorque;

  let nextOmega = clamp(
    wheelOmegaRadS + (netTorqueNoBrake / inertia) * dt,
    -TYRE_MAX_SPIN_RAD_S,
    TYRE_MAX_SPIN_RAD_S,
  );

  if (brakeTorqueNm > 0) {
    const maxBrakeDelta = (brakeTorqueNm / inertia) * dt;
    if (Math.abs(nextOmega) <= maxBrakeDelta) {
      nextOmega = 0;
    } else {
      nextOmega -= Math.sign(nextOmega) * maxBrakeDelta;
    }

    if (Math.abs(driveTorqueNm) < 1e-4 && Math.abs(patchForwardSpeedMps) < 0.15) {
      nextOmega = 0;
    }
  }

  return Number.isFinite(nextOmega) ? nextOmega : 0;
}

/**
 * Sub-stepped grounded wheel spin integration with equilibrium-crossing clamp so unbraked
 * rolling wheels never suffer Nyquist slip chatter while launch wheelspin and ABS-Off lockup
 * remain completely undamped.
 */
export function stepWheelSpinGrounded(input: GroundedWheelSpinInput): number {
  const { dt } = input;
  if (!Number.isFinite(dt) || dt <= 0) {
    return input.wheelOmegaRadS;
  }
  if (!Number.isFinite(input.normalForceN) || input.normalForceN <= 0 || input.wheelRadiusMeters <= 1e-4) {
    return stepWheelSpin(
      input.wheelOmegaRadS,
      input.driveTorqueNm,
      input.brakeTorqueNm,
      0,
      input.wheelRadiusMeters,
      input.wheelInertiaKgM2,
      input.patchForwardSpeedMps,
      dt,
    );
  }

  const inertia = Math.max(0.05, input.wheelInertiaKgM2);
  const subDt = dt / TYRE_GROUNDED_SPIN_SUBSTEPS;
  const effectiveMu = computeEffectiveTyreMu(input.compound, input.surfaceType, input.normalForceN);
  const peakForce = effectiveMu * input.normalForceN;
  const radius = input.wheelRadiusMeters;
  const vRef = Math.max(Math.abs(input.patchForwardSpeedMps), TYRE_SLIP_MIN_SPEED_MPS);
  const omegaRoad = input.patchForwardSpeedMps / radius;
  const rrFade = clamp(Math.abs(input.patchForwardSpeedMps) / 0.3, 0, 1);
  const rollingResistanceN =
    -Math.sign(input.patchForwardSpeedMps) *
    input.compound.rollingResistance *
    SURFACE_ROLLING_RESISTANCE_MULTIPLIERS[input.surfaceType] *
    input.normalForceN *
    rrFade;

  const absConfig = input.absConfig;
  const absActive =
    absConfig !== undefined &&
    absConfig.baseFootBrakeTorqueNm > 0 &&
    Math.abs(input.patchForwardSpeedMps) > absConfig.minSpeedMps;
  const canClampOvershoot =
    !absActive &&
    input.brakeTorqueNm <= 0 &&
    Math.abs(input.driveTorqueNm) < 0.2 * peakForce * radius;
  const localStiffnessK =
    (peakForce * input.compound.pacejkaB * input.compound.pacejkaC * radius * radius) / vRef;
  const wEq = omegaRoad + (input.driveTorqueNm - rollingResistanceN * radius) / Math.max(1e-6, localStiffnessK);

  let omega = input.wheelOmegaRadS;
  for (let step = 0; step < TYRE_GROUNDED_SPIN_SUBSTEPS; step += 1) {
    const slipRatio = clamp(
      (omega * radius - input.patchForwardSpeedMps) / vRef,
      -TYRE_MAX_SLIP_RATIO,
      TYRE_MAX_SLIP_RATIO,
    );
    const fxRaw =
      peakForce *
        pacejkaMagicFormula(
          slipRatio,
          input.compound.pacejkaB,
          input.compound.pacejkaC,
          input.compound.pacejkaE,
        ) +
      rollingResistanceN;
    let fx = fxRaw;
    const totalMag = Math.hypot(fx, input.lateralForceN);
    if (totalMag > peakForce && totalMag > 1e-6) {
      fx *= peakForce / totalMag;
    }

    let stepBrakeTorqueNm = input.brakeTorqueNm;
    if (absActive) {
      const brakingSlip = Math.max(0, -slipRatio * Math.sign(input.patchForwardSpeedMps));
      let footBrakeTorque = absConfig.baseFootBrakeTorqueNm;
      if (brakingSlip > absConfig.targetSlipRatio) {
        const absScale = clamp(
          1 - (brakingSlip - absConfig.targetSlipRatio) / absConfig.releaseBand,
          absConfig.minTorqueScale,
          1,
        );
        footBrakeTorque *= absScale;
      }
      const gripTorqueCap = peakForce * radius * absConfig.gripTorqueCapMultiplier;
      footBrakeTorque = Math.min(footBrakeTorque, gripTorqueCap);
      stepBrakeTorqueNm = Math.max(footBrakeTorque, absConfig.handbrakeTorqueNm);
    }

    const revLim = input.revLimiterConfig;
    let nextOmega: number;
    if (revLim !== undefined && revLim.unscaledDriveTorqueNm > 0) {
      const fullDrive = revLim.unscaledDriveTorqueNm;
      const omegaFree = omega + ((fullDrive - fx * radius) / inertia) * subDt;
      if (omega <= revLim.softStartOmegaRadS && omegaFree <= revLim.softStartOmegaRadS) {
        nextOmega = omegaFree;
      } else if (omega >= revLim.hardCutOmegaRadS) {
        nextOmega = omega + ((-fx * radius) / inertia) * subDt;
      } else {
        const band = Math.max(1e-4, revLim.hardCutOmegaRadS - revLim.softStartOmegaRadS);
        const cLim = fullDrive / band;
        const nextImplicit =
          (inertia * omega + cLim * subDt * revLim.hardCutOmegaRadS - fx * radius * subDt) /
          (inertia + cLim * subDt);
        nextOmega = Math.min(omegaFree, nextImplicit);
        if (nextOmega > revLim.hardCutOmegaRadS) {
          nextOmega = Math.min(nextOmega, omega + ((-fx * radius) / inertia) * subDt);
        }
      }
    } else {
      const netTorqueNoBrake = input.driveTorqueNm - fx * radius;
      nextOmega = omega + (netTorqueNoBrake / inertia) * subDt;
    }

    if (canClampOvershoot && localStiffnessK * subDt > inertia && (omega - wEq) * (nextOmega - wEq) < 0) {
      nextOmega = wEq;
    }

    if (stepBrakeTorqueNm > 0) {
      const maxBrakeDelta = (stepBrakeTorqueNm / inertia) * subDt;
      if (Math.abs(nextOmega) <= maxBrakeDelta) {
        nextOmega = 0;
      } else {
        nextOmega -= Math.sign(nextOmega) * maxBrakeDelta;
      }
      if (Math.abs(input.driveTorqueNm) < 1e-4 && Math.abs(input.patchForwardSpeedMps) < 0.15) {
        nextOmega = 0;
      }
      // Prevent passive braking wheels from overshooting past road speed into forward thrust on low-speed high-load substeps.
      if (
        input.patchForwardSpeedMps > 0.15 &&
        input.driveTorqueNm <= 0 &&
        omega <= omegaRoad &&
        nextOmega > omegaRoad
      ) {
        nextOmega = omegaRoad;
      } else if (
        input.patchForwardSpeedMps < -0.15 &&
        input.driveTorqueNm >= 0 &&
        omega >= omegaRoad &&
        nextOmega < omegaRoad
      ) {
        nextOmega = omegaRoad;
      }
    }

    omega = clamp(nextOmega, -TYRE_MAX_SPIN_RAD_S, TYRE_MAX_SPIN_RAD_S);
  }

  return Number.isFinite(omega) ? omega : 0;
}
