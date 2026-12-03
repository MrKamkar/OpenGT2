import { describe, expect, it } from 'vitest';
import type { CarCatalogEntry } from '../../src/formats/gtdb';
import {
  type BuildCarPhysicsSpecOptions,
  buildCarPhysicsSpec,
} from '../../src/physics/carSpec';
import {
  AUTO_MIN_SHIFT_HYSTERESIS_RPM,
  AUTO_REVERSE_HOLD_SECONDS,
  AUTO_SHIFT_COOLDOWN_SECONDS,
  AUTO_UPSHIFT_HANG_TIME_SECONDS,
  AUTO_UPSHIFT_MIN_REDLINE_FRACTION,
  AUTO_UPSHIFT_PARTIAL_THROTTLE_HOLD_SECONDS,
  AUTO_UPSHIFT_RPM_FRACTION,
  computeAutoWotUpshiftRpm,
  createDrivetrainState,
  getGearRatio,
  resolveDrivetrainPedals,
  sampleEngineTorqueNm,
  stepDrivetrain,
} from '../../src/physics/drivetrain';
import { FIXED_DT } from '../../src/physics/fixedStep';
import type { WheelSlotTuple } from '../../src/physics/types';

function createTestSpec(options: BuildCarPhysicsSpecOptions = {}) {
  const entry: CarCatalogEntry = {
    carId: 42,
    carIdHex: '0x0000002a',
    name: { displayName: 'Drivetrain Test', firstPart: 'Drivetrain', secondPart: 'Test', isFallback: false },
    carData: {
      carId: 42,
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
      year: 98,
      unk_0x42: 0,
      newPrice: 20000,
    },
    dimensions: {
      carId: 42,
      unk_0x04: 0,
      length: 4300,
      height: 1300,
      unk_0x0c: 0,
      weightKg: 1250,
      rmWeightMultiplier: 50,
      unk_0x11: 0,
      unk_0x12: 0,
    },
    engine: {
      carId: 42,
      engineTypeNameIndex: 0,
      engineTypeName2Index: 0,
      unk_0x08: 0,
      unk_0x0a: 0,
      bandAcceleration: [1500, 2100, 2600, 2800, 2700, 2400, 2000],
      engineCc: 2500,
      ps: 250,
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
        carId: 42,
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
  return buildCarPhysicsSpec(entry, options);
}

describe('Drivetrain model (M9.5)', () => {
  it('interpolates torque curve and idles stably with zero throttle', () => {
    const spec = createTestSpec();
    expect(sampleEngineTorqueNm(spec, 5000)).toBeCloseTo(2800 * 0.01 * 9.80665, 3);
    expect(sampleEngineTorqueNm(spec, 0)).toBe(0);

    const state = createDrivetrainState(spec, 'auto');
    const stoppedWheels: WheelSlotTuple<number> = [0, 0, 0, 0];

    for (let i = 0; i < 240; i += 1) {
      stepDrivetrain(
        state,
        spec,
        { throttle: 0, brake: 0, handbrake: 0, steer: 0 },
        stoppedWheels,
        0,
        FIXED_DT,
      );
    }

    expect(state.engineRpm).toBeGreaterThanOrEqual(spec.engine.idleRpm * 0.85);
    expect(state.engineRpm).toBeLessThanOrEqual(spec.engine.idleRpm * 1.15);
    expect(state.wheelDriveTorquesNm).toEqual([0, 0, 0, 0]);
  });

  it('upshifts cleanly with cooldown and hysteresis without rapid gear hunting', () => {
    const spec = createTestSpec();
    const state = createDrivetrainState(spec, 'auto');
    let speed = 5; // m/s
    const shiftHistory: { step: number; gear: number }[] = [];
    let prevGear = state.gear;

    for (let i = 0; i < 600; i += 1) {
      // Simulate wheel omega consistent with vehicle speed
      const omega = speed / spec.wheels[2].radiusMeters;
      const wheelOmegas: WheelSlotTuple<number> = [omega, omega, omega, omega];
      stepDrivetrain(
        state,
        spec,
        { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
        wheelOmegas,
        speed,
        FIXED_DT,
      );
      if (state.gear !== prevGear) {
        shiftHistory.push({ step: i, gear: state.gear });
        prevGear = state.gear;
      }
      // Smooth acceleration
      speed += 8.0 * FIXED_DT;
    }

    expect(state.gear).toBeGreaterThanOrEqual(3);
    // Verify monotonic upshifts with no hunting and cooldown respected
    for (let i = 1; i < shiftHistory.length; i += 1) {
      expect(shiftHistory[i]!.gear).toBeGreaterThan(shiftHistory[i - 1]!.gear);
      const dtBetween = (shiftHistory[i]!.step - shiftHistory[i - 1]!.step) * FIXED_DT;
      expect(dtBetween).toBeGreaterThanOrEqual(AUTO_SHIFT_COOLDOWN_SECONDS - 1e-6);
    }
  });

  it('engages reverse in auto mode after holding brake near standstill, routes S to reverse throttle and W to brake, and returns to 1st cleanly', () => {
    const spec = createTestSpec();
    const state = createDrivetrainState(spec, 'auto');

    // Moving forward at 10 m/s and braking must NOT engage reverse
    const fastOmega = 10 / spec.wheels[2].radiusMeters;
    for (let i = 0; i < 30; i += 1) {
      stepDrivetrain(
        state,
        spec,
        { throttle: 0, brake: 1, handbrake: 0, steer: 0 },
        [fastOmega, fastOmega, fastOmega, fastOmega],
        10,
        FIXED_DT,
      );
      expect(state.gear).toBe(1);
    }

    // Brief brake pulse (< 0.15 s) at standstill stays in 1st gear
    for (let i = 0; i < 12; i += 1) {
      stepDrivetrain(
        state,
        spec,
        { throttle: 0, brake: 1, handbrake: 0, steer: 0 },
        [0, 0, 0, 0],
        0.1,
        FIXED_DT,
      );
    }
    expect(state.gear).toBe(1);

    // Holding brake past AUTO_REVERSE_HOLD_SECONDS at standstill shifts to Reverse (-1),
    // clears service brake, and outputs negative reverse wheel torque
    const holdSteps = Math.ceil(AUTO_REVERSE_HOLD_SECONDS / FIXED_DT) + 4;
    for (let i = 0; i < holdSteps; i += 1) {
      stepDrivetrain(
        state,
        spec,
        { throttle: 0, brake: 1, handbrake: 0, steer: 0 },
        [0, 0, 0, 0],
        0.1,
        FIXED_DT,
      );
    }
    expect(state.gear).toBe(-1);
    expect(state.effectiveBrake).toBe(0);
    expect(getGearRatio(spec, -1)).toBeLessThan(0);
    expect(state.wheelDriveTorquesNm[2]).toBeLessThan(0);
    expect(resolveDrivetrainPedals('auto', -1, 0, 1)).toEqual({
      engineThrottle: 1,
      serviceBrake: 0,
    });

    // While reversing at -5 m/s, pressing W (throttle=1) applies service brake and stays in R until ~0 m/s
    const revOmega = -5 / spec.wheels[2].radiusMeters;
    for (let i = 0; i < 35; i += 1) {
      stepDrivetrain(
        state,
        spec,
        { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
        [revOmega, revOmega, revOmega, revOmega],
        -5,
        FIXED_DT,
      );
      expect(state.gear).toBe(-1);
      expect(state.effectiveBrake).toBe(1);
      expect(state.wheelDriveTorquesNm).toEqual([0, 0, 0, 0]);
    }

    // Once speed drops near 0 (-0.1 m/s) with W held, shifts back to 1st and drives forward
    stepDrivetrain(
      state,
      spec,
      { throttle: 0.6, brake: 0, handbrake: 0, steer: 0 },
      [0, 0, 0, 0],
      -0.1,
      FIXED_DT,
    );
    expect(state.gear).toBe(1);
    expect(state.effectiveBrake).toBe(0);
    expect(state.wheelDriveTorquesNm[2]).toBeGreaterThan(0);

    // Manual mode must never auto-shift into or out of Reverse via brake/throttle holds
    const manualState = createDrivetrainState(spec, 'manual');
    for (let i = 0; i < 40; i += 1) {
      stepDrivetrain(
        manualState,
        spec,
        { throttle: 0, brake: 1, handbrake: 0, steer: 0 },
        [0, 0, 0, 0],
        0,
        FIXED_DT,
      );
    }
    expect(manualState.gear).toBe(1);
    expect(manualState.effectiveBrake).toBe(1);
  });

  it('respects manual shifting bounds and caps RPM at rev limiter', () => {
    const spec = createTestSpec();
    const state = createDrivetrainState(spec, 'manual');

    // Downshift 1 -> N -> R -> clamped at R
    stepDrivetrain(
      state,
      spec,
      { throttle: 0, brake: 0, handbrake: 0, steer: 0, shiftDown: true },
      [0, 0, 0, 0],
      0,
      FIXED_DT,
    );
    expect(state.gear).toBe(0);

    stepDrivetrain(
      state,
      spec,
      { throttle: 0, brake: 0, handbrake: 0, steer: 0, shiftDown: true },
      [0, 0, 0, 0],
      0,
      FIXED_DT,
    );
    expect(state.gear).toBe(-1);

    stepDrivetrain(
      state,
      spec,
      { throttle: 0, brake: 0, handbrake: 0, steer: 0, shiftDown: true },
      [0, 0, 0, 0],
      0,
      FIXED_DT,
    );
    expect(state.gear).toBe(-1);

    // Neutral full-throttle hits rev limiter and stays bounded near redline
    stepDrivetrain(
      state,
      spec,
      { throttle: 0, brake: 0, handbrake: 0, steer: 0, shiftUp: true },
      [0, 0, 0, 0],
      0,
      FIXED_DT,
    );
    expect(state.gear).toBe(0);
    for (let i = 0; i < 360; i += 1) {
      stepDrivetrain(
        state,
        spec,
        { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
        [0, 0, 0, 0],
        0,
        FIXED_DT,
      );
    }
    expect(state.engineRpm).toBeLessThanOrEqual(spec.engine.redlineRpm + 250);
    expect(state.revLimiterActive || state.engineRpm >= spec.engine.redlineRpm - 200).toBe(true);
  });

  it('routes torque accurately for FF, FR, MR, 4WD and transfers LSD torque to slower wheel', () => {
    const layouts = ['FF', 'FR', 'MR', '4WD'] as const;
    for (const layout of layouts) {
      const spec = createTestSpec({ driveLayout: layout, differentialKind: 'open' });
      const state = createDrivetrainState(spec, 'manual');
      state.engineRpm = 3500;
      stepDrivetrain(
        state,
        spec,
        { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
        [10, 10, 10, 10],
        3,
        FIXED_DT,
      );
      const [fl, fr, rl, rr] = state.wheelDriveTorquesNm;
      if (layout === 'FF') {
        expect(fl).toBeGreaterThan(0);
        expect(fr).toBeGreaterThan(0);
        expect(rl).toBe(0);
        expect(rr).toBe(0);
      } else if (layout === 'FR' || layout === 'MR') {
        expect(fl).toBe(0);
        expect(fr).toBe(0);
        expect(rl).toBeGreaterThan(0);
        expect(rr).toBeGreaterThan(0);
      } else {
        expect(fl).toBeGreaterThan(0);
        expect(fr).toBeGreaterThan(0);
        expect(rl).toBeGreaterThan(0);
        expect(rr).toBeGreaterThan(0);
      }
    }

    // LSD test: rear-left spinning faster than rear-right -> rear-right gets higher torque
    const lsdSpec = createTestSpec({
      driveLayout: 'FR',
      differentialKind: 'lsd',
      lsdLockingFactor: 0.5,
    });
    const lsdState = createDrivetrainState(lsdSpec, 'manual');
    lsdState.engineRpm = 4000;
    stepDrivetrain(
      lsdState,
      lsdSpec,
      { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
      [0, 0, 40, 10],
      4,
      FIXED_DT,
    );
    expect(lsdState.wheelDriveTorquesNm[3]).toBeGreaterThan(lsdState.wheelDriveTorquesNm[2]);
  });

  it('blocks automatic upshifts during low-speed wheelspin and shifts only once road speed matches RPM', () => {
    const spec = createTestSpec();
    const state = createDrivetrainState(spec, 'auto');

    // Pin driven wheels at redline-equivalent spin while chassis road speed is only 5 m/s (18 km/h)
    const wheelSpinOmega =
      ((spec.engine.redlineRpm * Math.PI) / 30) /
      (spec.drivetrain.gearRatios[0]! * spec.drivetrain.finalDriveRatio);

    for (let i = 0; i < 120; i += 1) {
      stepDrivetrain(
        state,
        spec,
        { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
        [5 / spec.wheels[0].radiusMeters, 5 / spec.wheels[1].radiusMeters, wheelSpinOmega, wheelSpinOmega],
        5.0,
        FIXED_DT,
        1.8, // severe wheelspin slip ratio
      );
    }
    expect(state.gear).toBe(1);

    // Once traction hooks up (slipRatio = 0.08) and chassis speed matches ~95% of 1st-gear redline, upshift fires
    const hookedSpeedMps =
      ((spec.engine.redlineRpm * 0.95 * Math.PI) / 30) /
      (spec.drivetrain.gearRatios[0]! * spec.drivetrain.finalDriveRatio) *
      spec.wheels[2].radiusMeters;
    const hookedOmega = hookedSpeedMps / spec.wheels[2].radiusMeters;

    for (let i = 0; i < 40; i += 1) {
      stepDrivetrain(
        state,
        spec,
        { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
        [hookedOmega, hookedOmega, hookedOmega, hookedOmega],
        hookedSpeedMps,
        FIXED_DT,
        0.08,
      );
    }
    expect(state.gear).toBe(2);
  });

  it('applies a smooth progressive soft rev-limiter taper across redline and allows near-redline cornering upshifts (M9.39)', () => {
    const spec = createTestSpec();
    const roadRpmAtSpeed = (rpm: number) => rpm;
    const sampleTorqueAtRpm = (rpm: number): number => {
      const state = createDrivetrainState(spec, 'manual');
      state.gear = 0; // Neutral avoids shaft coupling drop so combustion torque reads cleanly
      state.engineRpm = rpm;
      stepDrivetrain(
        state,
        spec,
        { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
        [0, 0, 0, 0],
        0,
        FIXED_DT,
      );
      return state.engineTorqueNm;
    };

    const redline = spec.engine.redlineRpm;
    const tqBefore = sampleTorqueAtRpm(redline - 150);
    const tqMidTaper = sampleTorqueAtRpm(redline - 20);
    const tqAbove = sampleTorqueAtRpm(redline + 40);
    const tqHardCut = sampleTorqueAtRpm(redline + 90);
    expect(roadRpmAtSpeed(1)).toBe(1);
    expect(tqBefore).toBeGreaterThan(tqMidTaper);
    expect(tqMidTaper).toBeGreaterThan(tqAbove);
    expect(tqAbove).toBeGreaterThan(0);
    expect(tqHardCut).toBeLessThanOrEqual(0);

    // Cornering inside wheelspin (slipRatio = 0.55) near redline (roadRpm >= 0.96 * upshiftRpm) must upshift instead of hanging on limiter
    const autoState = createDrivetrainState(spec, 'auto');
    const upshiftSpeedMps =
      ((redline * 0.96 * Math.PI) / 30) /
      (spec.drivetrain.gearRatios[0]! * spec.drivetrain.finalDriveRatio) *
      spec.wheels[2].radiusMeters;
    const omega = upshiftSpeedMps / spec.wheels[2].radiusMeters;
    autoState.engineRpm = redline * 0.97;
    stepDrivetrain(
      autoState,
      spec,
      { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
      [omega, omega, omega * 1.55, omega],
      upshiftSpeedMps,
      FIXED_DT,
      0.55,
    );
    expect(autoState.gear).toBe(2);
  });

  it('keeps clutch coupled and RPM synced during forward braking while declutching on lockup or standstill (M9.41)', () => {
    const spec = createTestSpec();
    const speedMps = 25;
    const omega = speedMps / spec.wheels[2].radiusMeters;
    const g3Ratio = getGearRatio(spec, 3) * spec.drivetrain.finalDriveRatio;
    const g3RoadRpm = (omega * g3Ratio * 30) / Math.PI;

    // 1. Forward braking at speed: clutch stays engaged, RPM tracks shaft speed, and engine drag is tapered
    const brakeState = createDrivetrainState(spec, 'manual');
    brakeState.gear = 3;
    brakeState.engineRpm = g3RoadRpm;
    for (let i = 0; i < 15; i += 1) {
      stepDrivetrain(
        brakeState,
        spec,
        { throttle: 0, brake: 1, handbrake: 0, steer: 0 },
        [omega, omega, omega, omega],
        speedMps,
        FIXED_DT,
      );
    }
    expect(brakeState.clutchEngagement).toBe(1);
    expect(Math.abs(brakeState.engineRpm - g3RoadRpm)).toBeLessThan(150);
    expect(brakeState.wheelDriveTorquesNm[2]).toBeLessThan(0);

    // Compare against off-throttle coasting (brake=0): coasting retains full engine braking
    const coastState = createDrivetrainState(spec, 'manual');
    coastState.gear = 3;
    coastState.engineRpm = g3RoadRpm;
    stepDrivetrain(
      coastState,
      spec,
      { throttle: 0, brake: 0, handbrake: 0, steer: 0 },
      [omega, omega, omega, omega],
      speedMps,
      FIXED_DT,
    );
    expect(Math.abs(coastState.wheelDriveTorquesNm[2])).toBeGreaterThan(
      Math.abs(brakeState.wheelDriveTorquesNm[2]) * 4,
    );

    // 2. Downshifting during braking (G3 -> G2) rev-matches without a negative shift-lock torque spike
    stepDrivetrain(
      brakeState,
      spec,
      { throttle: 0, brake: 1, handbrake: 0, steer: 0, shiftDown: true },
      [omega, omega, omega, omega],
      speedMps,
      FIXED_DT,
    );
    expect(brakeState.gear).toBe(2);
    expect(brakeState.clutchEngagement).toBe(1);
    expect(Math.abs(brakeState.wheelDriveTorquesNm[2])).toBeLessThan(100);

    // 3. Locked driven wheels at speed (ABS Off) cleanly disengage clutch to prevent engine stall
    const lockState = createDrivetrainState(spec, 'manual');
    lockState.gear = 2;
    lockState.engineRpm = 3500;
    stepDrivetrain(
      lockState,
      spec,
      { throttle: 0, brake: 1, handbrake: 0, steer: 0 },
      [0, 0, 0, 0],
      20,
      FIXED_DT,
    );
    expect(lockState.clutchEngagement).toBe(0);
    expect(lockState.wheelDriveTorquesNm).toEqual([0, 0, 0, 0]);

    // 4. Standstill braking disengages clutch with zero creep torque
    const stopState = createDrivetrainState(spec, 'manual');
    stopState.gear = 1;
    stepDrivetrain(
      stopState,
      spec,
      { throttle: 0, brake: 1, handbrake: 0, steer: 0 },
      [0.1, 0.1, 0.1, 0.1],
      0.1,
      FIXED_DT,
    );
    expect(stopState.clutchEngagement).toBe(0);
    expect(stopState.wheelDriveTorquesNm).toEqual([0, 0, 0, 0]);
  });

  it('escapes sustained cornering wheelspin redline hang cleanly without hunting, guards wide ratios, and supports steady partial-throttle upshifts (M11.8)', () => {
    const spec = createTestSpec();
    const upshiftRpm = spec.engine.redlineRpm * AUTO_UPSHIFT_RPM_FRACTION;
    const g1TotalRatio = spec.drivetrain.gearRatios[0]! * spec.drivetrain.finalDriveRatio;
    const wheelR = spec.wheels[2].radiusMeters;

    // 1. Sustained inside-wheel cornering spin at 68% of upshift road speed (blocked by 90% grip gate)
    const cornerState = createDrivetrainState(spec, 'auto');
    const cornerRoadSpeedMps =
      (((upshiftRpm * 0.68) * Math.PI) / 30 / g1TotalRatio) * wheelR;
    const hookedOmega = cornerRoadSpeedMps / wheelR;
    const spinningOmega = (((spec.engine.redlineRpm * Math.PI) / 30) / g1TotalRatio) * 1.45;
    cornerState.engineRpm = spec.engine.redlineRpm - 40;

    // Should NOT shift immediately on the first tick, then escape once hang timer reaches threshold
    stepDrivetrain(
      cornerState,
      spec,
      { throttle: 1, brake: 0, handbrake: 0, steer: 0.6 },
      [hookedOmega, hookedOmega, spinningOmega, hookedOmega],
      cornerRoadSpeedMps,
      FIXED_DT,
      0.65,
    );
    expect(cornerState.gear).toBe(1);
    expect(cornerState.highRpmHangTimer).toBeGreaterThan(0);

    const hangSteps = Math.ceil(AUTO_UPSHIFT_HANG_TIME_SECONDS / FIXED_DT) + 4;
    for (let i = 0; i < hangSteps; i += 1) {
      stepDrivetrain(
        cornerState,
        spec,
        { throttle: 1, brake: 0, handbrake: 0, steer: 0.6 },
        [hookedOmega, hookedOmega, spinningOmega, hookedOmega],
        cornerRoadSpeedMps,
        FIXED_DT,
        0.65,
      );
      if (cornerState.gear === 2) {
        break;
      }
    }
    expect(cornerState.gear).toBe(2);
    expect(cornerState.highRpmHangTimer).toBe(0);

    // After shifting to 2nd and hooking up at the same road speed, must stay in 2nd (zero gear hunting)
    for (let i = 0; i < 60; i += 1) {
      stepDrivetrain(
        cornerState,
        spec,
        { throttle: 1, brake: 0, handbrake: 0, steer: 0.6 },
        [hookedOmega, hookedOmega, hookedOmega, hookedOmega],
        cornerRoadSpeedMps,
        FIXED_DT,
        0.06,
      );
      expect(cornerState.gear).toBe(2);
    }

    // 2. Wide gear ratio guard: if shifting up would drop roadRpm below next gear's downshift floor, block escape
    const wideSpec = createTestSpec({ gearRatios: [4.8, 1.35, 1.0, 0.8] });
    const wideState = createDrivetrainState(wideSpec, 'auto');
    const wideG1Total = wideSpec.drivetrain.gearRatios[0]! * wideSpec.drivetrain.finalDriveRatio;
    const wideRoadSpeed =
      (((upshiftRpm * 0.6) * Math.PI) / 30 / wideG1Total) * wheelR;
    const wideHooked = wideRoadSpeed / wheelR;
    const wideSpin = (((wideSpec.engine.redlineRpm * Math.PI) / 30) / wideG1Total) * 1.5;
    wideState.engineRpm = wideSpec.engine.redlineRpm - 30;
    for (let i = 0; i < hangSteps + 20; i += 1) {
      stepDrivetrain(
        wideState,
        wideSpec,
        { throttle: 1, brake: 0, handbrake: 0, steer: 0.5 },
        [wideHooked, wideHooked, wideSpin, wideHooked],
        wideRoadSpeed,
        FIXED_DT,
        0.7,
      );
    }
    expect(wideState.gear).toBe(1);

    // 3. Steady partial throttle shifts early after hold duration, and timer resets when RPM drops
    const partialState = createDrivetrainState(spec, 'auto');
    const partialRpm = spec.engine.redlineRpm * 0.86;
    const partialSpeed = (((partialRpm * Math.PI) / 30) / g1TotalRatio) * wheelR;
    const partialOmega = partialSpeed / wheelR;
    partialState.engineRpm = partialRpm;
    // Brief 0.08 s tap (shorter than keyboard W ramp) does NOT premature-shift
    for (let i = 0; i < 10; i += 1) {
      stepDrivetrain(
        partialState,
        spec,
        { throttle: 0.45, brake: 0, handbrake: 0, steer: 0 },
        [partialOmega, partialOmega, partialOmega, partialOmega],
        partialSpeed,
        FIXED_DT,
        0.04,
      );
    }
    expect(partialState.gear).toBe(1);
    expect(partialState.highRpmHangTimer).toBeGreaterThan(0);

    // Dropping RPM below upshift threshold resets highRpmHangTimer cleanly
    partialState.engineRpm = spec.engine.redlineRpm * 0.5;
    stepDrivetrain(
      partialState,
      spec,
      { throttle: 0.45, brake: 0, handbrake: 0, steer: 0 },
      [partialOmega * 0.55, partialOmega * 0.55, partialOmega * 0.55, partialOmega * 0.55],
      partialSpeed * 0.55,
      FIXED_DT,
      0.02,
    );
    expect(partialState.highRpmHangTimer).toBe(0);

    // Holding steady partial throttle past hold duration shifts cleanly to 2nd
    partialState.engineRpm = partialRpm;
    const partialSteps = Math.ceil(AUTO_UPSHIFT_PARTIAL_THROTTLE_HOLD_SECONDS / FIXED_DT) + 4;
    for (let i = 0; i < partialSteps; i += 1) {
      stepDrivetrain(
        partialState,
        spec,
        { throttle: 0.45, brake: 0, handbrake: 0, steer: 0 },
        [partialOmega, partialOmega, partialOmega, partialOmega],
        partialSpeed,
        FIXED_DT,
        0.04,
      );
    }
    expect(partialState.gear).toBe(2);
    expect(partialState.highRpmHangTimer).toBe(0);
  });

  it('computes safe torque-crossover WOT upshift RPMs across gears and edge-case ratios/curves (M11.9)', () => {
    const baseSpec = createTestSpec();
    const g1Shift = computeAutoWotUpshiftRpm(baseSpec, 1);
    const g2Shift = computeAutoWotUpshiftRpm(baseSpec, 2);
    const g3Shift = computeAutoWotUpshiftRpm(baseSpec, 3);
    const g4Shift = computeAutoWotUpshiftRpm(baseSpec, 4);
    const hardCap = baseSpec.engine.redlineRpm * AUTO_UPSHIFT_RPM_FRACTION;

    // Upper gears upshift progressively earlier near torque crossover instead of lingering near redline
    expect(g1Shift).toBeLessThanOrEqual(hardCap + 1e-6);
    expect(g4Shift).toBeLessThan(g1Shift);
    expect(g4Shift).toBeLessThanOrEqual(g3Shift);
    expect(g3Shift).toBeLessThanOrEqual(g2Shift);
    expect(g4Shift).toBeGreaterThanOrEqual(baseSpec.engine.redlineRpm * AUTO_UPSHIFT_MIN_REDLINE_FRACTION - 1);

    // Wide gear ratio and flat torque curve stay safely bounded above idle + post-shift downshift hysteresis
    const wideSpec = createTestSpec({ gearRatios: [4.5, 2.0, 1.15, 0.72] });
    const flatCurveSpec = {
      ...baseSpec,
      engine: {
        ...baseSpec.engine,
        torqueCurve: [
          { rpm: 1000, torqueNm: 260 },
          { rpm: 4000, torqueNm: 260 },
          { rpm: 7000, torqueNm: 260 },
          { rpm: 7500, torqueNm: 260 },
        ],
      },
    };
    for (const edgeSpec of [wideSpec, flatCurveSpec]) {
      const nGears = edgeSpec.drivetrain.gearRatios.length;
      for (let g = 1; g < nGears; g += 1) {
        const up = computeAutoWotUpshiftRpm(edgeSpec, g);
        const ratioStep =
          Math.abs(getGearRatio(edgeSpec, g + 1)) / Math.abs(getGearRatio(edgeSpec, g));
        expect(Number.isFinite(up)).toBe(true);
        expect(up).toBeLessThanOrEqual(edgeSpec.engine.redlineRpm * AUTO_UPSHIFT_RPM_FRACTION + 1e-6);
        expect(up).toBeGreaterThanOrEqual(edgeSpec.engine.idleRpm + 1000);
        expect(up * ratioStep).toBeGreaterThan(
          edgeSpec.engine.idleRpm + AUTO_MIN_SHIFT_HYSTERESIS_RPM * 0.5,
        );
      }
    }
  });

  it('stabilizes straight-line open-diff wheelspin while preserving cornering open-diff split and LSD distinction (M11.9)', () => {
    const openSpec = createTestSpec({ driveLayout: 'FR', differentialKind: 'open' });
    const lsdSpec = createTestSpec({
      driveLayout: 'FR',
      differentialKind: 'lsd',
      lsdLockingFactor: 0.5,
    });

    // Straight-line with one wheel spinning faster (deltaOmega = 18 rad/s > deadband):
    // open diff applies subtle stabilizing transfer, strictly weaker than LSD
    const openStraight = createDrivetrainState(openSpec, 'manual');
    const lsdStraight = createDrivetrainState(lsdSpec, 'manual');
    openStraight.engineRpm = 4500;
    lsdStraight.engineRpm = 4500;
    stepDrivetrain(
      openStraight,
      openSpec,
      { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
      [20, 20, 38, 20],
      6,
      FIXED_DT,
    );
    stepDrivetrain(
      lsdStraight,
      lsdSpec,
      { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
      [20, 20, 38, 20],
      6,
      FIXED_DT,
    );
    const openStraightDiff = openStraight.wheelDriveTorquesNm[3] - openStraight.wheelDriveTorquesNm[2];
    const lsdStraightDiff = lsdStraight.wheelDriveTorquesNm[3] - lsdStraight.wheelDriveTorquesNm[2];
    expect(openStraightDiff).toBeGreaterThan(20);
    expect(lsdStraightDiff).toBeGreaterThan(openStraightDiff * 1.5);

    // Cornering (steer = 0.5): open diff fades stabilization completely back to 50/50 split while LSD stays active
    const openCorner = createDrivetrainState(openSpec, 'manual');
    const lsdCorner = createDrivetrainState(lsdSpec, 'manual');
    openCorner.engineRpm = 4500;
    lsdCorner.engineRpm = 4500;
    stepDrivetrain(
      openCorner,
      openSpec,
      { throttle: 1, brake: 0, handbrake: 0, steer: 0.5 },
      [20, 20, 38, 20],
      6,
      FIXED_DT,
    );
    stepDrivetrain(
      lsdCorner,
      lsdSpec,
      { throttle: 1, brake: 0, handbrake: 0, steer: 0.5 },
      [20, 20, 38, 20],
      6,
      FIXED_DT,
    );
    expect(openCorner.wheelDriveTorquesNm[3]).toBeCloseTo(openCorner.wheelDriveTorquesNm[2], 6);
    expect(lsdCorner.wheelDriveTorquesNm[3] - lsdCorner.wheelDriveTorquesNm[2]).toBeGreaterThan(200);
  });

  it('prevents negative WOT rev-limiter clutch reversals, suppresses post-upshift flywheel slam, and exposes unscaled wheel drive torques (M11.10)', () => {
    const spec = createTestSpec({ driveLayout: 'FR' });
    const g1TotalRatio = getGearRatio(spec, 1) * spec.drivetrain.finalDriveRatio;
    const redlineWheelOmega = ((spec.engine.redlineRpm + 100) * Math.PI) / 30 / g1TotalRatio;

    // 1. In-gear WOT over-redline wheelspin must never apply a negative braking clutch impulse
    const limState = createDrivetrainState(spec, 'manual');
    limState.gear = 1;
    limState.engineRpm = spec.engine.redlineRpm - 60;
    stepDrivetrain(
      limState,
      spec,
      { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
      [15, 15, redlineWheelOmega, redlineWheelOmega],
      8,
      FIXED_DT,
      1.2,
    );
    expect(limState.revLimiterActive).toBe(true);
    expect(limState.clutchTorqueNm).toBeGreaterThanOrEqual(0);
    expect(limState.wheelDriveTorquesNm[2]).toBeGreaterThanOrEqual(0);
    expect(limState.unscaledWheelDriveTorquesNm[2]).toBeGreaterThan(200);

    // 2. Post-upshift shiftCooldown suppresses positive flywheel-drop clutch kick while keeping WOT torque
    const shiftState = createDrivetrainState(spec, 'manual');
    shiftState.gear = 2;
    shiftState.engineRpm = spec.engine.redlineRpm * 0.94;
    shiftState.shiftCooldown = AUTO_SHIFT_COOLDOWN_SECONDS;
    const g2TotalRatio = getGearRatio(spec, 2) * spec.drivetrain.finalDriveRatio;
    const postShiftWheelOmega = ((spec.engine.redlineRpm * 0.65 * Math.PI) / 30) / g2TotalRatio;
    const roadSpeed = postShiftWheelOmega * spec.wheels[2].radiusMeters;
    stepDrivetrain(
      shiftState,
      spec,
      { throttle: 1, brake: 0, handbrake: 0, steer: 0 },
      [postShiftWheelOmega, postShiftWheelOmega, postShiftWheelOmega, postShiftWheelOmega],
      roadSpeed,
      FIXED_DT,
      0.05,
    );
    expect(shiftState.clutchTorqueNm).toBeLessThanOrEqual(shiftState.engineTorqueNm + 1e-6);
    expect(shiftState.clutchTorqueNm).toBeGreaterThan(0);
  });
});
