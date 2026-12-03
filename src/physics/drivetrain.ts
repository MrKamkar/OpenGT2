import type { CarPhysicsSpec } from './carSpec';
import { clamp, lerp } from './math';
import type { TransmissionMode, VehicleControls, WheelSlotTuple } from './types';

/** Cooldown duration (s) after an automatic gear shift to prevent rapid gear hunting. */
export const AUTO_SHIFT_COOLDOWN_SECONDS = 0.25;

/** Fraction of redline RPM at which automatic mode upshifts under full throttle. */
export const AUTO_UPSHIFT_RPM_FRACTION = 0.94;

/** Lower fraction of redline RPM at which automatic mode upshifts under steady partial throttle. */
export const AUTO_UPSHIFT_PARTIAL_THROTTLE_RPM_FRACTION = 0.78;

/** Continuous duration (s) required for partial-throttle early upshift so keyboard W ramp (0->1 in ~0.14 s) never short-shifts. */
export const AUTO_UPSHIFT_PARTIAL_THROTTLE_HOLD_SECONDS = 0.18;

/** Throttle threshold at or above which automatic mode uses the full-throttle upshift RPM fraction. */
export const AUTO_UPSHIFT_FULL_THROTTLE_THRESHOLD = 0.85;

/** Baseline upper fraction of redline RPM at which automatic mode downshifts. */
export const AUTO_DOWNSHIFT_RPM_FRACTION = 0.45;

/** Target fraction of redline RPM landed in the lower gear after an automatic downshift (prevents premature 2->1 downshifts and gear hunting). */
export const AUTO_DOWNSHIFT_TARGET_LOWER_RPM_FRACTION = 0.46;

/** Minimum RPM separation between post-upshift RPM and downshift threshold to avoid gear hunting. */
export const AUTO_MIN_SHIFT_HYSTERESIS_RPM = 600;

/** Minimum throttle input required to trigger an automatic upshift. */
export const AUTO_UPSHIFT_MIN_THROTTLE = 0.2;

/** Minimum fraction of upshift RPM that chassis road speed must reach before automatic upshift fires (SI assumption). */
export const AUTO_UPSHIFT_ROAD_RPM_FRACTION = 0.9;

/** Maximum driven-wheel longitudinal slip ratio magnitude allowed for automatic upshift (SI assumption). */
export const AUTO_UPSHIFT_MAX_SLIP_RATIO = 0.35;

/** Near-redline automatic upshift road RPM fraction when cornering wheelspin exceeds `AUTO_UPSHIFT_MAX_SLIP_RATIO`. */
export const AUTO_UPSHIFT_NEAR_REDLINE_ROAD_RPM_FRACTION = 0.95;

/** Maximum slip ratio allowed for near-redline automatic upshift so inside corner wheelspin cannot stall shifts into the limiter. */
export const AUTO_UPSHIFT_NEAR_REDLINE_MAX_SLIP_RATIO = 0.75;

/** Continuous duration (s) above `upshiftRpm` before sustained-hang escape allows upshift under wheelspin. */
export const AUTO_UPSHIFT_HANG_TIME_SECONDS = 0.35;

/** Faster continuous duration (s) when already approaching the soft rev-limiter before escaping wheelspin hang. */
export const AUTO_UPSHIFT_LIMITER_HANG_TIME_SECONDS = 0.22;

/** Minimum chassis road RPM fraction of `upshiftRpm` required for sustained-hang or limiter-approach upshift (still blocks low-speed burnouts). */
export const AUTO_UPSHIFT_HANG_ROAD_RPM_FRACTION = 0.50;

/** Minimum chassis road RPM fraction of `upshiftRpm` for faster limiter-approach escape. */
export const AUTO_UPSHIFT_LIMITER_ROAD_RPM_FRACTION = 0.75;

/** RPM margin below `redlineRpm` considered approaching the soft rev-limiter for cornering/wheelspin hang escape. */
export const AUTO_UPSHIFT_LIMITER_APPROACH_OFFSET_RPM = 160;

/** Minimum RPM margin above next gear's downshift threshold required before hang-escape upshift fires (prevents gear hunting on wide gear ratios). */
export const AUTO_UPSHIFT_POST_SHIFT_MARGIN_RPM = 180;

/** Driven-wheel slip ratio above which launch traction modulation gently feathers excessive digital throttle (SI assumption). */
export const LAUNCH_TRACTION_SLIP_THRESHOLD = 0.42;

/** Minimum throttle multiplier applied by launch traction modulation under severe wheelspin (SI assumption). */
export const LAUNCH_TRACTION_MIN_THROTTLE_SCALE = 0.52;

/** Upper bound (kg·m^2) on flywheel inertia reflected into each driven wheel to damp single-frame spin spikes without bogging low-power launches. */
export const MAX_REFLECTED_WHEEL_INERTIA_KG_M2 = 0.35;

/** Maximum absolute forward speed (m/s) below which automatic mode engages Reverse while holding brake. */
export const REVERSE_ENGAGE_MAX_SPEED_MPS = 0.35;

/** Minimum forward speed (m/s) above which automatic mode exits Reverse into 1st gear under throttle. */
export const REVERSE_EXIT_MIN_SPEED_MPS = -0.35;

/** Duration (s) brake must remain held near standstill before automatic mode shifts into Reverse. */
export const AUTO_REVERSE_HOLD_SECONDS = 0.18;

/** RPM hysteresis band below `redlineRpm` before the rev limiter re-enables full flag state. */
export const REV_LIMITER_HYSTERESIS_RPM = 150;

/** Soft rev-limiter taper start offset (RPM below `redlineRpm`) eliminating discrete combustion cut oscillations. */
export const REV_LIMITER_SOFT_START_OFFSET_RPM = 120;

/** Soft rev-limiter full-cut offset (RPM above `redlineRpm`) where combustion reaches zero. */
export const REV_LIMITER_HARD_CUT_OFFSET_RPM = 80;

/** RPM span above `idleRpm` over which the launch clutch smoothly engages. */
export const CLUTCH_ENGAGE_RPM_BAND = 800;

/** Clutch coupling viscous stiffness (N·m / (rad/s)) between flywheel and transmission input shaft. */
export const CLUTCH_COUPLING_GAIN_NM_S_PER_RAD = 2.5;

/** Maximum throttle applied by the engine idle speed governor when pedal throttle is 0. */
export const IDLE_GOVERNOR_MAX_THROTTLE = 0.22;

/** Viscous damping coefficient (N·m·s/rad) used by the LSD differential torque transfer model. */
export const LSD_SPEED_DAMPING_NM_S_PER_RAD = 35;

/** Subtle viscous axle speed damping (N·m·s/rad) for open differentials during straight-line drive to prevent single-wheel runaway. */
export const OPEN_DIFF_VISCOUS_DAMPING_NM_S_PER_RAD = 6.0;

/** Wheel speed difference deadband (rad/s) for straight-line open-differential viscous stabilization. */
export const OPEN_DIFF_VISCOUS_DEADBAND_RAD_S = 2.0;

/** Maximum drive-torque fraction transferred by open-differential viscous stabilization (distinct from LSD). */
export const OPEN_DIFF_MAX_TRANSFER_FRACTION = 0.3;

/** Absolute torque transfer cap (N·m) for open-differential viscous stabilization. */
export const OPEN_DIFF_MAX_TRANSFER_NM = 150;

/** Minimum fraction of redline RPM allowed for dynamic torque-crossover WOT automatic upshifts. */
export const AUTO_UPSHIFT_MIN_REDLINE_FRACTION = 0.78;

/** Cornering/slide traction modulation onset slip ratio when steering or carrying body slip. */
export const CORNER_TRACTION_SLIP_THRESHOLD = 0.24;

/** Minimum throttle multiplier applied under severe cornering/slide driven wheelspin. */
export const CORNER_TRACTION_MIN_THROTTLE_SCALE = 0.22;

/** Conversion factors between RPM and rad/s. */
export const RPM_TO_RAD_S = Math.PI / 30;
export const RAD_S_TO_RPM = 30 / Math.PI;

export interface DrivetrainState {
  gear: number; // -1 = Reverse, 0 = Neutral, 1..N = forward gears
  engineRpm: number;
  engineTorqueNm: number;
  clutchEngagement: number;
  clutchTorqueNm: number;
  revLimiterActive: boolean;
  shiftCooldown: number;
  highRpmHangTimer: number;
  reverseHoldTimer: number;
  effectiveBrake: number;
  transmissionMode: TransmissionMode;
  wheelDriveTorquesNm: WheelSlotTuple<number>;
  /** Pre-rev-limiter wheel drive torques (N·m) used by sub-stepped wheel-spin rev-limiting. */
  unscaledWheelDriveTorquesNm: WheelSlotTuple<number>;
}

/**
 * Resolves effective engine throttle and service brake from raw pedal inputs.
 * In `auto` mode while in Reverse (`gear === -1`), `S`/brake drives in reverse and `W`/throttle brakes to rest.
 */
export function resolveDrivetrainPedals(
  transmissionMode: TransmissionMode,
  gear: number,
  throttle: number,
  brake: number,
): { readonly engineThrottle: number; readonly serviceBrake: number } {
  if (transmissionMode === 'auto' && gear === -1) {
    return { engineThrottle: brake, serviceBrake: throttle };
  }
  return { engineThrottle: throttle, serviceBrake: brake };
}

export function createDrivetrainState(
  spec: CarPhysicsSpec,
  transmissionMode: TransmissionMode = 'auto',
): DrivetrainState {
  return {
    gear: 1,
    engineRpm: spec.engine.idleRpm,
    engineTorqueNm: 0,
    clutchEngagement: 0,
    clutchTorqueNm: 0,
    revLimiterActive: false,
    shiftCooldown: 0,
    highRpmHangTimer: 0,
    reverseHoldTimer: 0,
    effectiveBrake: 0,
    transmissionMode,
    wheelDriveTorquesNm: [0, 0, 0, 0],
    unscaledWheelDriveTorquesNm: [0, 0, 0, 0],
  };
}

/**
 * Evaluates wide-open-throttle engine torque (N·m) at `rpm` via piecewise-linear interpolation
 * over the sanitized `CarEngineData` torque curve.
 */
export function sampleEngineTorqueNm(spec: CarPhysicsSpec, rpm: number): number {
  const curve = spec.engine.torqueCurve;
  if (curve.length === 0 || !Number.isFinite(rpm) || rpm <= 0) {
    return 0;
  }

  const first = curve[0]!;
  if (rpm <= first.rpm) {
    const t = clamp(rpm / Math.max(1, first.rpm), 0, 1);
    return first.torqueNm * (0.5 + 0.5 * t);
  }

  const last = curve[curve.length - 1]!;
  if (rpm >= last.rpm) {
    const overFrac = clamp((rpm - last.rpm) / 1000, 0, 0.8);
    return last.torqueNm * (1 - overFrac);
  }

  for (let i = 1; i < curve.length; i += 1) {
    const a = curve[i - 1]!;
    const b = curve[i]!;
    if (rpm <= b.rpm) {
      const span = Math.max(1e-6, b.rpm - a.rpm);
      const t = (rpm - a.rpm) / span;
      return lerp(a.torqueNm, b.torqueNm, t);
    }
  }

  return last.torqueNm;
}

export function getGearRatio(spec: CarPhysicsSpec, gear: number): number {
  if (gear === -1) {
    return spec.drivetrain.reverseRatio;
  }
  if (gear <= 0) {
    return 0;
  }
  return spec.drivetrain.gearRatios[gear - 1] ?? 0;
}

/**
 * Computes the torque-split-weighted effective driven wheel radius (m) from E3 `CarModel` wheel specs.
 */
export function getDrivenWheelRadiusMeters(spec: CarPhysicsSpec): number {
  const frontSplit = clamp(spec.drivetrain.frontTorqueSplit, 0, 1);
  const rearSplit = 1 - frontSplit;
  const frontRadius = 0.5 * (spec.wheels[0].radiusMeters + spec.wheels[1].radiusMeters);
  const rearRadius = 0.5 * (spec.wheels[2].radiusMeters + spec.wheels[3].radiusMeters);
  return Math.max(0.15, frontRadius * frontSplit + rearRadius * rearSplit);
}

/**
 * Computes reflected engine flywheel rotational inertia (`kg·m^2`) seen at each driven wheel
 * through the active gear, final drive, and clutch engagement (bounded for explicit Euler stability).
 */
export function computeReflectedWheelInertiaKgM2(
  spec: CarPhysicsSpec,
  gear: number,
  clutchEngagement: number,
): number {
  if (gear === 0 || clutchEngagement <= 0) {
    return 0;
  }
  const totalRatio = getGearRatio(spec, gear) * spec.drivetrain.finalDriveRatio;
  const frontSplit = spec.drivetrain.frontTorqueSplit;
  const drivenAxles = frontSplit > 0.01 && frontSplit < 0.99 ? 2 : 1;
  const rawReflected =
    (0.02 * spec.engine.flywheelInertiaKgM2 * totalRatio * totalRatio * clamp(clutchEngagement, 0, 1)) /
    drivenAxles;
  return clamp(rawReflected, 0, MAX_REFLECTED_WHEEL_INERTIA_KG_M2);
}

function computeDrivenShaftOmega(
  spec: CarPhysicsSpec,
  wheelAngularSpeeds: WheelSlotTuple<number>,
  totalRatio: number,
): number {
  const frontSplit = spec.drivetrain.frontTorqueSplit;
  const rearSplit = 1 - frontSplit;
  const frontAvg = (wheelAngularSpeeds[0] + wheelAngularSpeeds[1]) * 0.5;
  const rearAvg = (wheelAngularSpeeds[2] + wheelAngularSpeeds[3]) * 0.5;
  const wheelOmega = frontAvg * frontSplit + rearAvg * rearSplit;
  return wheelOmega * totalRatio;
}

function distributeAxleTorque(
  axleTorqueNm: number,
  leftOmega: number,
  rightOmega: number,
  spec: CarPhysicsSpec,
  steerAbs: number,
): readonly [number, number] {
  if (Math.abs(axleTorqueNm) <= 1e-9 && spec.drivetrain.differentialKind === 'open') {
    return [0, 0];
  }

  const half = axleTorqueNm * 0.5;
  if (
    spec.drivetrain.differentialKind === 'open' ||
    spec.drivetrain.lsdLockingFactor <= 0
  ) {
    if (Math.abs(axleTorqueNm) <= 1e-6) {
      return [half, half];
    }
    // Fade open-diff viscous stabilization out smoothly while steering so cornering preserves
    // authentic open-differential load distribution while straight-line launches never 1-wheel peel.
    const straightBlend = clamp(1 - (steerAbs - 0.04) / 0.16, 0, 1);
    const openDeltaOmega = leftOmega - rightOmega;
    const excessDelta = Math.max(0, Math.abs(openDeltaOmega) - OPEN_DIFF_VISCOUS_DEADBAND_RAD_S);
    if (straightBlend <= 0 || excessDelta <= 0) {
      return [half, half];
    }
    const openMaxTransfer =
      Math.min(
        OPEN_DIFF_MAX_TRANSFER_NM,
        Math.abs(axleTorqueNm) * OPEN_DIFF_MAX_TRANSFER_FRACTION,
      ) * straightBlend;
    const openTransfer = clamp(
      Math.sign(openDeltaOmega) *
        excessDelta *
        OPEN_DIFF_VISCOUS_DAMPING_NM_S_PER_RAD *
        straightBlend,
      -openMaxTransfer,
      openMaxTransfer,
    );
    return [half - openTransfer, half + openTransfer];
  }

  const lock = spec.drivetrain.lsdLockingFactor;
  const maxTransfer =
    (spec.drivetrain.lsdPreloadNm + Math.abs(axleTorqueNm) * 0.5) * lock;
  const deltaOmega = leftOmega - rightOmega;
  const transfer = clamp(
    deltaOmega * LSD_SPEED_DAMPING_NM_S_PER_RAD * lock,
    -maxTransfer,
    maxTransfer,
  );

  // Slower wheel receives additional torque while faster wheel loses the same amount
  return [half - transfer, half + transfer];
}

function findPeakPowerRpm(spec: CarPhysicsSpec): number {
  const idle = spec.engine.idleRpm;
  const redline = spec.engine.redlineRpm;
  let bestRpm = Math.max(idle + 500, redline * 0.85);
  let bestPower = -1;

  for (const pt of spec.engine.torqueCurve) {
    if (pt.rpm < idle || pt.rpm > redline) {
      continue;
    }
    const pwr = pt.torqueNm * pt.rpm;
    if (pwr > bestPower) {
      bestPower = pwr;
      bestRpm = pt.rpm;
    }
  }

  for (let rpm = Math.max(idle, 500); rpm <= redline; rpm += 50) {
    const pwr = sampleEngineTorqueNm(spec, rpm) * rpm;
    if (pwr > bestPower) {
      bestPower = pwr;
      bestRpm = rpm;
    }
  }
  return clamp(bestRpm, idle + 500, redline);
}

function computeAutoDownshiftRpm(
  spec: CarPhysicsSpec,
  gear: number,
  referenceUpshiftRpm: number,
): number {
  const currRatio = spec.drivetrain.gearRatios[gear - 1] ?? 1;
  const lowerRatio = spec.drivetrain.gearRatios[gear - 2] ?? currRatio;
  const ratioStep = currRatio / Math.max(0.1, lowerRatio);
  const postUpshiftRpm = referenceUpshiftRpm * ratioStep;
  const targetLowerCapRpm =
    spec.engine.redlineRpm * AUTO_DOWNSHIFT_TARGET_LOWER_RPM_FRACTION * ratioStep;
  return clamp(
    Math.min(
      spec.engine.redlineRpm * AUTO_DOWNSHIFT_RPM_FRACTION,
      targetLowerCapRpm,
      postUpshiftRpm - AUTO_MIN_SHIFT_HYSTERESIS_RPM,
    ),
    spec.engine.idleRpm + 200,
    referenceUpshiftRpm - AUTO_MIN_SHIFT_HYSTERESIS_RPM,
  );
}

/**
 * Computes the per-gear wide-open-throttle automatic upshift RPM from the sanitized engine
 * torque curve and adjacent gear ratios (`gear -> gear + 1`), shifting near the wheel-torque
 * crossover while strictly bounded against premature low-RPM shifts and post-shift hunting.
 */
export function computeAutoWotUpshiftRpm(spec: CarPhysicsSpec, gear: number): number {
  const redline = spec.engine.redlineRpm;
  const idle = spec.engine.idleRpm;
  const maxGear = spec.drivetrain.gearRatios.length;
  const hardCeilingRpm = Math.max(idle + 1000, redline * AUTO_UPSHIFT_RPM_FRACTION);

  if (gear < 1 || gear >= maxGear) {
    return hardCeilingRpm;
  }

  const currRatio = Math.abs(getGearRatio(spec, gear));
  const nextRatio = Math.abs(getGearRatio(spec, gear + 1));
  if (currRatio <= 1e-6 || nextRatio <= 1e-6 || nextRatio >= currRatio) {
    return hardCeilingRpm;
  }

  const ratioStep = nextRatio / currRatio;
  const peakPowerRpm = findPeakPowerRpm(spec);
  const gearFrac = maxGear > 2 ? clamp((gear - 1) / (maxGear - 2), 0, 1) : 0;
  // Weight progression nonlinearly toward upper gears (G3+) where aero drag slows high-RPM pull,
  // while keeping G1-G2 launch pulls crisp and close to exact wheel-torque crossover.
  const upperGearWeight = Math.pow(gearFrac, 1.5);

  const crossoverMargin = lerp(1.06, 0.955, upperGearWeight);
  const searchStart = clamp(peakPowerRpm * 0.96, idle + 1000, hardCeilingRpm);
  let crossoverRpm = hardCeilingRpm;
  for (let rpm = searchStart; rpm <= redline; rpm += 25) {
    const currWheelTq = sampleEngineTorqueNm(spec, rpm) * currRatio;
    const nextWheelTq = sampleEngineTorqueNm(spec, rpm * ratioStep) * nextRatio;
    if (nextWheelTq >= currWheelTq * crossoverMargin) {
      crossoverRpm = rpm;
      break;
    }
  }

  const maxRedlineFraction = lerp(AUTO_UPSHIFT_RPM_FRACTION, 0.89, upperGearWeight);
  const peakPowerCeilingRpm = peakPowerRpm * lerp(1.22, 1.07, upperGearWeight);
  const desiredRpm = Math.min(crossoverRpm, redline * maxRedlineFraction, peakPowerCeilingRpm);

  // Guard strictly above next gear's downshift floor (+ hysteresis) and powerband minimum
  const nextGearDownshiftRpm = computeAutoDownshiftRpm(spec, gear + 1, hardCeilingRpm);
  const antiHuntFloorRpm = (nextGearDownshiftRpm + AUTO_MIN_SHIFT_HYSTERESIS_RPM) / ratioStep;
  const minPowerbandFloorRpm = Math.max(
    idle + 1000,
    peakPowerRpm * 0.98,
    redline * AUTO_UPSHIFT_MIN_REDLINE_FRACTION,
  );
  const safeFloorRpm = Math.min(hardCeilingRpm, Math.max(minPowerbandFloorRpm, antiHuntFloorRpm));

  return clamp(desiredRpm, safeFloorRpm, hardCeilingRpm);
}

/**
 * Advances engine RPM, rev limiter, clutch coupling, gearbox (automatic hysteresis+cooldown or manual),
 * and FF/FR/MR/4WD open/LSD wheel torque distribution by `dt` seconds.
 */
export function stepDrivetrain(
  state: DrivetrainState,
  spec: CarPhysicsSpec,
  controls: VehicleControls,
  wheelAngularSpeeds: WheelSlotTuple<number>,
  forwardSpeedMps: number,
  dt: number,
  drivenWheelSlipRatio = 0,
  corneringTractionDemand = 0,
  maxDrivenWheelSlipRatio = drivenWheelSlipRatio,
): void {
  if (!Number.isFinite(dt) || dt <= 0) {
    return;
  }

  const throttle = clamp(controls.throttle, 0, 1);
  const brake = clamp(controls.brake, 0, 1);
  const maxGear = spec.drivetrain.gearRatios.length;

  state.shiftCooldown = Math.max(0, state.shiftCooldown - dt);

  // 1. Gear selection
  if (state.transmissionMode === 'manual') {
    state.reverseHoldTimer = 0;
    state.highRpmHangTimer = 0;
    if (controls.shiftUp === true && state.gear < maxGear) {
      state.gear += 1;
      state.shiftCooldown = AUTO_SHIFT_COOLDOWN_SECONDS;
    } else if (controls.shiftDown === true && state.gear > -1) {
      state.gear -= 1;
      state.shiftCooldown = AUTO_SHIFT_COOLDOWN_SECONDS;
    }
  } else {
    // Automatic transmission with hysteresis, shift cooldown, and standstill hold-S reverse
    if (state.gear === 0) {
      state.gear = 1;
      state.reverseHoldTimer = 0;
      state.highRpmHangTimer = 0;
    } else if (state.gear === -1) {
      state.reverseHoldTimer = 0;
      state.highRpmHangTimer = 0;
      if (
        throttle > 0.1 &&
        forwardSpeedMps >= REVERSE_EXIT_MIN_SPEED_MPS &&
        state.shiftCooldown <= 0
      ) {
        state.gear = 1;
        state.shiftCooldown = AUTO_SHIFT_COOLDOWN_SECONDS;
        state.highRpmHangTimer = 0;
      }
    } else {
      // Forward gear >= 1
      if (
        Math.abs(forwardSpeedMps) < REVERSE_ENGAGE_MAX_SPEED_MPS &&
        brake > 0.5 &&
        throttle < 0.05
      ) {
        if (state.gear > 1) {
          state.gear = 1;
        }
        state.highRpmHangTimer = 0;
        state.reverseHoldTimer += dt;
        if (
          state.reverseHoldTimer >= AUTO_REVERSE_HOLD_SECONDS &&
          state.shiftCooldown <= 0
        ) {
          state.gear = -1;
          state.shiftCooldown = AUTO_SHIFT_COOLDOWN_SECONDS;
          state.reverseHoldTimer = 0;
        }
      } else {
        state.reverseHoldTimer = 0;
        const wotUpshiftRpm = computeAutoWotUpshiftRpm(spec, state.gear);
        const partialUpshiftRpm = Math.min(
          wotUpshiftRpm,
          Math.max(
            spec.engine.idleRpm + 1000,
            spec.engine.redlineRpm * AUTO_UPSHIFT_PARTIAL_THROTTLE_RPM_FRACTION,
          ),
        );
        const throttleDemand = clamp(
          (throttle - AUTO_UPSHIFT_MIN_THROTTLE) /
            Math.max(1e-6, AUTO_UPSHIFT_FULL_THROTTLE_THRESHOLD - AUTO_UPSHIFT_MIN_THROTTLE),
          0,
          1,
        );
        const upshiftRpm = lerp(partialUpshiftRpm, wotUpshiftRpm, throttleDemand);

        if (
          state.gear < maxGear &&
          state.engineRpm >= upshiftRpm &&
          throttle >= AUTO_UPSHIFT_MIN_THROTTLE &&
          forwardSpeedMps > 1.0
        ) {
          state.highRpmHangTimer += dt;
        } else {
          state.highRpmHangTimer = 0;
        }

        if (state.shiftCooldown <= 0) {
          const currRatio = Math.abs(getGearRatio(spec, state.gear));
          const currTotalRatio = currRatio * spec.drivetrain.finalDriveRatio;
          const drivenRadius = getDrivenWheelRadiusMeters(spec);
          const roadRpm =
            (Math.max(0, forwardSpeedMps) / drivenRadius) * currTotalRatio * RAD_S_TO_RPM;

          const slipAbs = Math.abs(drivenWheelSlipRatio);
          const canUpshiftOnGrip =
            roadRpm >= upshiftRpm * AUTO_UPSHIFT_ROAD_RPM_FRACTION &&
            slipAbs <= AUTO_UPSHIFT_MAX_SLIP_RATIO;
          const canUpshiftNearRedline =
            roadRpm >= upshiftRpm * AUTO_UPSHIFT_NEAR_REDLINE_ROAD_RPM_FRACTION &&
            slipAbs <= AUTO_UPSHIFT_NEAR_REDLINE_MAX_SLIP_RATIO;

          let canUpshiftFromHang = false;
          if (state.gear < maxGear && currRatio > 1e-6) {
            const nextRatio = Math.abs(getGearRatio(spec, state.gear + 1));
            const predictedNextRoadRpm = roadRpm * (nextRatio / currRatio);
            const nextGearDownshiftRpm = computeAutoDownshiftRpm(
              spec,
              state.gear + 1,
              wotUpshiftRpm,
            );
            const safeAboveNextDownshift =
              predictedNextRoadRpm > nextGearDownshiftRpm + AUTO_UPSHIFT_POST_SHIFT_MARGIN_RPM;
            const approachingLimiter =
              state.engineRpm >= spec.engine.redlineRpm - AUTO_UPSHIFT_LIMITER_APPROACH_OFFSET_RPM;
            const isCorneringHang =
              corneringTractionDemand > 0.1 || Math.abs(controls.steer) > 0.1;
            const sustainedLimiterHang =
              approachingLimiter &&
              state.highRpmHangTimer >= AUTO_UPSHIFT_LIMITER_HANG_TIME_SECONDS &&
              roadRpm >=
                upshiftRpm *
                  (isCorneringHang
                    ? AUTO_UPSHIFT_LIMITER_ROAD_RPM_FRACTION
                    : AUTO_UPSHIFT_ROAD_RPM_FRACTION);
            const sustainedCornerHang =
              isCorneringHang &&
              approachingLimiter &&
              state.highRpmHangTimer >= AUTO_UPSHIFT_HANG_TIME_SECONDS &&
              roadRpm >= upshiftRpm * AUTO_UPSHIFT_HANG_ROAD_RPM_FRACTION;
            canUpshiftFromHang =
              (sustainedLimiterHang || sustainedCornerHang) && safeAboveNextDownshift;
          }

          const partialThrottleReady =
            state.engineRpm >= wotUpshiftRpm ||
            state.highRpmHangTimer >= AUTO_UPSHIFT_PARTIAL_THROTTLE_HOLD_SECONDS;

          if (
            state.gear < maxGear &&
            state.engineRpm >= upshiftRpm &&
            partialThrottleReady &&
            throttle >= AUTO_UPSHIFT_MIN_THROTTLE &&
            forwardSpeedMps > 1.0 &&
            (canUpshiftOnGrip || canUpshiftNearRedline || canUpshiftFromHang)
          ) {
            state.gear += 1;
            state.shiftCooldown = AUTO_SHIFT_COOLDOWN_SECONDS;
            state.highRpmHangTimer = 0;
          } else if (state.gear > 1) {
            const prevGearWotUpshiftRpm = computeAutoWotUpshiftRpm(spec, state.gear - 1);
            const downshiftRpm = computeAutoDownshiftRpm(spec, state.gear, prevGearWotUpshiftRpm);
            const effectiveDownshiftRpm =
              forwardSpeedMps > 2.0 ? Math.min(state.engineRpm, roadRpm) : state.engineRpm;
            if (effectiveDownshiftRpm <= downshiftRpm) {
              state.gear -= 1;
              state.shiftCooldown = AUTO_SHIFT_COOLDOWN_SECONDS;
              state.highRpmHangTimer = 0;
            }
          }
        }
      }
    }
  }

  const { engineThrottle, serviceBrake } = resolveDrivetrainPedals(
    state.transmissionMode,
    state.gear,
    throttle,
    brake,
  );
  state.effectiveBrake = serviceBrake;

  // Precompute shaft speed and lockup threshold so the in-gear rev limiter eliminates 1-tick phase lag.
  const gearRatio = getGearRatio(spec, state.gear);
  const totalRatio = gearRatio * spec.drivetrain.finalDriveRatio;
  const shaftOmega = computeDrivenShaftOmega(spec, wheelAngularSpeeds, totalRatio);
  const shaftRpm = shaftOmega * RAD_S_TO_RPM;
  const engineOmega = state.engineRpm * RPM_TO_RAD_S;
  const lockThresholdRpm =
    spec.engine.idleRpm * 0.95 + (engineThrottle > 0.2 ? 550 * engineThrottle : 0);

  let clutchEngagement = 0;
  const holdingStillWithBrake =
    engineThrottle < 0.05 &&
    (Math.abs(forwardSpeedMps) < REVERSE_ENGAGE_MAX_SPEED_MPS ||
      (serviceBrake > 0.05 && (state.gear < 0 || shaftRpm < lockThresholdRpm)));

  if (state.gear !== 0 && !holdingStillWithBrake) {
    if (shaftRpm >= lockThresholdRpm) {
      clutchEngagement = 1.0;
    } else {
      const rpmLift = clamp(
        (state.engineRpm - spec.engine.idleRpm * 0.9) / CLUTCH_ENGAGE_RPM_BAND,
        0,
        1,
      );
      clutchEngagement = clamp(engineThrottle * 0.7 + rpmLift * 0.5, 0, 1);
    }
  }
  state.clutchEngagement = clutchEngagement;

  // 2. Rev limiter with hysteresis
  const limiterRefRpm =
    state.gear >= 1 && clutchEngagement >= 0.95
      ? Math.max(state.engineRpm, shaftRpm)
      : state.engineRpm;
  if (limiterRefRpm >= spec.engine.redlineRpm) {
    state.revLimiterActive = true;
  } else if (limiterRefRpm <= spec.engine.redlineRpm - REV_LIMITER_HYSTERESIS_RPM) {
    state.revLimiterActive = false;
  }

  // 3. Engine combustion + idle governor + launch traction progression + engine braking
  const wotTorqueNm = sampleEngineTorqueNm(spec, state.engineRpm);
  let effectiveThrottle = engineThrottle;
  if (engineThrottle < IDLE_GOVERNOR_MAX_THROTTLE && state.engineRpm < spec.engine.idleRpm) {
    const idleErrorFrac = clamp(
      (spec.engine.idleRpm - state.engineRpm) / 300,
      0,
      1,
    );
    effectiveThrottle = Math.max(engineThrottle, idleErrorFrac * IDLE_GOVERNOR_MAX_THROTTLE);
  }
  const cornerDemand = clamp(corneringTractionDemand, 0, 1);
  const tractionSlipSignal = lerp(
    drivenWheelSlipRatio,
    Math.max(drivenWheelSlipRatio, maxDrivenWheelSlipRatio),
    cornerDemand,
  );
  const activeSlipThreshold = lerp(
    LAUNCH_TRACTION_SLIP_THRESHOLD,
    CORNER_TRACTION_SLIP_THRESHOLD,
    cornerDemand,
  );
  const activeMinThrottleScale = lerp(
    LAUNCH_TRACTION_MIN_THROTTLE_SCALE,
    CORNER_TRACTION_MIN_THROTTLE_SCALE,
    cornerDemand,
  );
  if (
    engineThrottle > 0.3 &&
    state.gear >= 1 &&
    tractionSlipSignal > activeSlipThreshold
  ) {
    const excessSpan = lerp(0.85, 0.52, cornerDemand);
    const excess = clamp((tractionSlipSignal - activeSlipThreshold) / excessSpan, 0, 1);
    effectiveThrottle *= lerp(1, activeMinThrottleScale, excess);
  }

  const softStartRpm = spec.engine.redlineRpm - REV_LIMITER_SOFT_START_OFFSET_RPM;
  const hardCutRpm = spec.engine.redlineRpm + REV_LIMITER_HARD_CUT_OFFSET_RPM;
  const limiterBandRpm = Math.max(1, hardCutRpm - softStartRpm);
  const revLimiterThrottleScale =
    limiterRefRpm <= softStartRpm
      ? 1
      : clamp((hardCutRpm - limiterRefRpm) / limiterBandRpm, 0, 1);
  const combustionTorqueNm = wotTorqueNm * effectiveThrottle * revLimiterThrottleScale;
  const offThrottleFactor = clamp(1 - engineThrottle / 0.08, 0, 1);
  const rpmAboveIdleFrac = clamp(
    (state.engineRpm - spec.engine.idleRpm * 0.75) / 1500,
    0,
    1,
  );
  // Under heavy footbraking, taper wheel-side engine drag so rear-biased/AWD axles do not stack
  // full engine braking on top of near-peak rear hydraulic brake torque (preventing ABS-Off rear lockup),
  // while coasting (serviceBrake === 0) retains 100% engine braking.
  const brakeEngineDragScale = 1 - clamp(serviceBrake, 0, 1) * 0.88;
  const engineBrakingNm =
    spec.engine.engineBrakingTorqueNm * offThrottleFactor * rpmAboveIdleFrac * brakeEngineDragScale;
  const netEngineInternalTorqueNm = combustionTorqueNm - engineBrakingNm;
  state.engineTorqueNm = netEngineInternalTorqueNm;

  // 4. Clutch coupling
  let clutchTorqueNm = 0;
  if (clutchEngagement > 0) {
    const slipOmega = engineOmega - shaftOmega;
    const ratioSq = Math.max(1, totalRatio * totalRatio);
    const safeDt = Math.max(dt, 1e-4);
    const minWheelInertia = Math.min(spec.wheels[0].inertiaKgM2, spec.wheels[2].inertiaKgM2);
    const maxStableGain =
      (0.35 * Math.max(0.2, minWheelInertia)) /
      (0.5 * ratioSq * Math.max(0.5, spec.drivetrain.drivetrainEfficiency) * safeDt);
    const effectiveClutchGain = Math.min(CLUTCH_COUPLING_GAIN_NM_S_PER_RAD, maxStableGain);

    if (clutchEngagement >= 0.95) {
      const rawClutchTorque = slipOmega * effectiveClutchGain;
      // Transmit full net engine torque once locked; under off-throttle braking bound negative
      // downshift slip impulses so automatic downshifts rev-match smoothly without rear shift-lock,
      // and suppress positive post-upshift flywheel slam impulses during shiftCooldown.
      const boundedSlipTorque =
        engineThrottle < 0.05 && serviceBrake > 0.05
          ? Math.max(0, rawClutchTorque)
          : state.shiftCooldown > 0 && rawClutchTorque > 0
            ? 0
            : rawClutchTorque;
      const blendedTorque = netEngineInternalTorqueNm + boundedSlipTorque;
      const minAllowedClutchTorque =
        engineThrottle > 0.25 &&
        state.gear >= 1 &&
        (revLimiterThrottleScale < 1 || state.revLimiterActive)
          ? 0
          : -spec.drivetrain.clutchMaxTorqueNm;
      clutchTorqueNm = clamp(
        blendedTorque,
        minAllowedClutchTorque,
        spec.drivetrain.clutchMaxTorqueNm,
      );
    } else {
      const rawClutchTorque = Math.max(0, slipOmega) * effectiveClutchGain * clutchEngagement;
      const blendedTorque = netEngineInternalTorqueNm * clutchEngagement + rawClutchTorque;
      clutchTorqueNm = clamp(
        blendedTorque,
        -spec.drivetrain.clutchMaxTorqueNm,
        spec.drivetrain.clutchMaxTorqueNm,
      );
    }
  }
  state.clutchTorqueNm = clutchTorqueNm;

  // 5. Flywheel integration
  const flywheelTorqueNm = netEngineInternalTorqueNm - clutchTorqueNm;
  let nextEngineOmega =
    engineOmega + (flywheelTorqueNm / spec.engine.flywheelInertiaKgM2) * dt;

  // Keep locked clutch tightly coupled to wheel speed across the full lockup band
  if (clutchEngagement >= 0.95 && shaftRpm >= lockThresholdRpm) {
    const shaftLockBlend = revLimiterThrottleScale < 1 ? 0.72 : 0.94;
    nextEngineOmega = lerp(nextEngineOmega, shaftOmega, shaftLockBlend);
  }

  const minEngineOmega = spec.engine.idleRpm * 0.7 * RPM_TO_RAD_S;
  const maxEngineOmega = (spec.engine.redlineRpm + 250) * RPM_TO_RAD_S;
  state.engineRpm = clamp(
    nextEngineOmega * RAD_S_TO_RPM,
    minEngineOmega * RAD_S_TO_RPM,
    maxEngineOmega * RAD_S_TO_RPM,
  );

  // 6. Axle split & open/LSD differential
  if (state.gear === 0 || clutchEngagement <= 0) {
    state.wheelDriveTorquesNm = [0, 0, 0, 0];
    state.unscaledWheelDriveTorquesNm = [0, 0, 0, 0];
    return;
  }

  const totalAxleTorqueNm =
    clutchTorqueNm * totalRatio * spec.drivetrain.drivetrainEfficiency;
  const frontSplit = spec.drivetrain.frontTorqueSplit;
  const rearSplit = 1 - frontSplit;

  let fl = 0;
  let fr = 0;
  let rl = 0;
  let rr = 0;

  const steerAbs = Math.abs(clamp(controls.steer, -1, 1));
  if (frontSplit > 0) {
    const [leftT, rightT] = distributeAxleTorque(
      totalAxleTorqueNm * frontSplit,
      wheelAngularSpeeds[0],
      wheelAngularSpeeds[1],
      spec,
      steerAbs,
    );
    fl = leftT;
    fr = rightT;
  }

  if (rearSplit > 0) {
    const [leftT, rightT] = distributeAxleTorque(
      totalAxleTorqueNm * rearSplit,
      wheelAngularSpeeds[2],
      wheelAngularSpeeds[3],
      spec,
      steerAbs,
    );
    rl = leftT;
    rr = rightT;
  }

  state.wheelDriveTorquesNm = [fl, fr, rl, rr];

  if (state.gear >= 1 && clutchEngagement >= 0.95 && engineThrottle > 0.25) {
    const unscaledClutchTorqueNm = clamp(
      wotTorqueNm * effectiveThrottle,
      0,
      spec.drivetrain.clutchMaxTorqueNm,
    );
    const unscaledAxleTorqueNm =
      unscaledClutchTorqueNm * totalRatio * spec.drivetrain.drivetrainEfficiency;
    let ufl = 0;
    let ufr = 0;
    let url = 0;
    let urr = 0;
    if (frontSplit > 0) {
      const [leftT, rightT] = distributeAxleTorque(
        unscaledAxleTorqueNm * frontSplit,
        wheelAngularSpeeds[0],
        wheelAngularSpeeds[1],
        spec,
        steerAbs,
      );
      ufl = leftT;
      ufr = rightT;
    }
    if (rearSplit > 0) {
      const [leftT, rightT] = distributeAxleTorque(
        unscaledAxleTorqueNm * rearSplit,
        wheelAngularSpeeds[2],
        wheelAngularSpeeds[3],
        spec,
        steerAbs,
      );
      url = leftT;
      urr = rightT;
    }
    state.unscaledWheelDriveTorquesNm = [ufl, ufr, url, urr];
  } else {
    state.unscaledWheelDriveTorquesNm = [0, 0, 0, 0];
  }
}
