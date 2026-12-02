import { describe, expect, it } from 'vitest';
import {
  SURFACE_GRIP_MULTIPLIERS,
  SURFACE_ROLLING_RESISTANCE_MULTIPLIERS,
  TYRE_TYPE_PRESETS,
} from '../../src/physics/carSpec';
import { FIXED_DT } from '../../src/physics/fixedStep';
import {
  TYRE_HANDBRAKE_LATERAL_GRIP_SCALE,
  computeEffectiveTyreMu,
  computeTyreForces,
  stepWheelSpin,
  stepWheelSpinGrounded,
} from '../../src/physics/tyres';

describe('Pacejka tyre friction model (M9.6)', () => {
  it('returns zero forces when normal load is zero or negative', () => {
    const stock = TYRE_TYPE_PRESETS[0];
    const zeroOut = computeTyreForces({
      normalForceN: 0,
      wheelAngularSpeedRadS: 50,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 10,
      patchRightSpeedMps: 2,
      compound: stock,
      surfaceType: 'asphalt',
    });
    expect(zeroOut.longitudinalForceN).toBe(0);
    expect(zeroOut.lateralForceN).toBe(0);
    expect(zeroOut.effectiveMu).toBe(0);
  });

  it('scales grip by tyre compound and surface multiplier, favoring Dirt compound off-road', () => {
    const stock = TYRE_TYPE_PRESETS[0];
    const soft = TYRE_TYPE_PRESETS[4];
    const dirt = TYRE_TYPE_PRESETS[7];

    expect(soft.peakMuAsphalt).toBeGreaterThan(stock.peakMuAsphalt);

    const softAsphalt = computeEffectiveTyreMu(soft, 'asphalt', 3500);
    const softGravel = computeEffectiveTyreMu(soft, 'gravel', 3500);
    const softGrass = computeEffectiveTyreMu(soft, 'grass', 3500);
    expect(softAsphalt).toBeGreaterThan(softGravel);
    expect(softGravel).toBeGreaterThan(softGrass);
    expect(SURFACE_GRIP_MULTIPLIERS.asphalt).toBe(1.0);
    expect(SURFACE_GRIP_MULTIPLIERS.kerb).toBe(0.92);
    expect(SURFACE_GRIP_MULTIPLIERS.grass).toBe(0.6);
    expect(SURFACE_GRIP_MULTIPLIERS.gravel).toBe(0.65);

    const dirtGravel = computeEffectiveTyreMu(dirt, 'gravel', 3500);
    expect(dirtGravel).toBeGreaterThan(softGravel);

    // Grass and gravel increase rolling drag noticeably vs asphalt during free rolling
    const rollingAsphalt = computeTyreForces({
      normalForceN: 3500,
      wheelAngularSpeedRadS: 20 / 0.31,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 20,
      patchRightSpeedMps: 0,
      compound: stock,
      surfaceType: 'asphalt',
    });
    const rollingGrass = computeTyreForces({
      normalForceN: 3500,
      wheelAngularSpeedRadS: 20 / 0.31,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 20,
      patchRightSpeedMps: 0,
      compound: stock,
      surfaceType: 'grass',
    });
    const rollingGravel = computeTyreForces({
      normalForceN: 3500,
      wheelAngularSpeedRadS: 20 / 0.31,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 20,
      patchRightSpeedMps: 0,
      compound: stock,
      surfaceType: 'gravel',
    });
    expect(SURFACE_ROLLING_RESISTANCE_MULTIPLIERS.grass).toBeGreaterThan(1.0);
    expect(Math.abs(rollingGrass.longitudinalForceN)).toBeGreaterThan(
      Math.abs(rollingAsphalt.longitudinalForceN) * 2.5,
    );
    expect(Math.abs(rollingGravel.longitudinalForceN)).toBeGreaterThan(
      Math.abs(rollingGrass.longitudinalForceN),
    );
  });

  it('enforces the combined-slip friction circle bound (hypot(Fx, Fy) <= mu * Fz)', () => {
    const medium = TYRE_TYPE_PRESETS[3];
    const fz = 4000;
    const out = computeTyreForces({
      normalForceN: fz,
      wheelAngularSpeedRadS: 100,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 15,
      patchRightSpeedMps: 8,
      compound: medium,
      surfaceType: 'asphalt',
    });

    const maxForce = out.effectiveMu * fz;
    const totalMag = Math.hypot(out.longitudinalForceN, out.lateralForceN);
    expect(totalMag).toBeLessThanOrEqual(maxForce + 1e-6);
    expect(out.longitudinalForceN).toBeGreaterThan(0);
    // Sliding right (+patchRightSpeed) yields leftward restoring lateral force (< 0)
    expect(out.lateralForceN).toBeLessThan(0);
  });

  it('stays finite at zero speed and clamps brake torque so wheels stop without reversal', () => {
    const stock = TYRE_TYPE_PRESETS[0];
    const parked = computeTyreForces({
      normalForceN: 3000,
      wheelAngularSpeedRadS: 0,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 0,
      patchRightSpeedMps: 0,
      compound: stock,
      surfaceType: 'asphalt',
    });
    expect(Number.isFinite(parked.longitudinalForceN)).toBe(true);
    expect(Number.isFinite(parked.lateralForceN)).toBe(true);
    expect(Math.abs(parked.longitudinalForceN)).toBeLessThan(1e-6);

    // Braking wheel spinning forward must stop at exactly 0 without flipping negative
    let omega = 12;
    for (let i = 0; i < 60; i += 1) {
      omega = stepWheelSpin(omega, 0, 1800, -1000, 0.31, 0.9, 0.1, FIXED_DT);
      expect(omega).toBeGreaterThanOrEqual(0);
    }
    expect(omega).toBe(0);
  });

  it('shapes front/rear lateral curves and reduces rear lateral grip during handbrake while keeping fxDrive untouched', () => {
    const stock = TYRE_TYPE_PRESETS[0];
    const baseFwd = computeTyreForces({
      normalForceN: 3600,
      wheelAngularSpeedRadS: 68,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 18,
      patchRightSpeedMps: 0,
      compound: stock,
      surfaceType: 'asphalt',
    });
    const frontFwd = computeTyreForces({
      normalForceN: 3600,
      wheelAngularSpeedRadS: 68,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 18,
      patchRightSpeedMps: 0,
      compound: stock,
      surfaceType: 'asphalt',
      axle: 'front',
    });
    const front = computeTyreForces({
      normalForceN: 3600,
      wheelAngularSpeedRadS: 60,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 18,
      patchRightSpeedMps: 1.5,
      compound: stock,
      surfaceType: 'asphalt',
      axle: 'front',
    });
    const rear = computeTyreForces({
      normalForceN: 3600,
      wheelAngularSpeedRadS: 18 / 0.31,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 18,
      patchRightSpeedMps: 1.5,
      compound: stock,
      surfaceType: 'asphalt',
      axle: 'rear',
      handbrakeActive: false,
    });
    const rearHandbrake = computeTyreForces({
      normalForceN: 3600,
      wheelAngularSpeedRadS: 18 / 0.31,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 18,
      patchRightSpeedMps: 1.5,
      compound: stock,
      surfaceType: 'asphalt',
      axle: 'rear',
      handbrakeActive: true,
    });

    expect(frontFwd.longitudinalForceN).toBeCloseTo(baseFwd.longitudinalForceN, 6);
    expect(front.lateralForceN).toBeLessThan(-1000);
    expect(rear.lateralForceN).toBeLessThan(-1000);
    expect(Math.abs(rearHandbrake.lateralForceN)).toBeCloseTo(
      Math.abs(rear.lateralForceN) * TYRE_HANDBRAKE_LATERAL_GRIP_SCALE,
      1,
    );
  });
});

describe('Planted asphalt lateral grip (M9.31)', () => {
  it('builds >= 60% of peak lateral force by 3 degrees slip and settles low-speed sliding firmly', () => {
    const stock = TYRE_TYPE_PRESETS[0];
    const fz = 4000;
    const base = {
      normalForceN: fz,
      wheelAngularSpeedRadS: 20 / 0.31,
      wheelRadiusMeters: 0.31,
      patchForwardSpeedMps: 20,
      compound: stock,
      surfaceType: 'asphalt' as const,
    };
    for (const axle of ['front', 'rear'] as const) {
      const out = computeTyreForces({ ...base, axle, patchRightSpeedMps: 20 * Math.tan(0.0524) });
      expect(out.lateralForceN).toBeLessThan(0);
      expect(Math.abs(out.lateralForceN)).toBeGreaterThan(0.6 * out.effectiveMu * fz);
    }
    const slow = computeTyreForces({
      ...base,
      axle: 'front',
      patchForwardSpeedMps: 1.0,
      wheelAngularSpeedRadS: 1.0 / 0.31,
      patchRightSpeedMps: 0.3,
    });
    expect(Math.abs(slow.lateralForceN)).toBeGreaterThan(0.25 * fz);
  });
});

describe('Grounded sub-stepped wheel spin (M9.35)', () => {
  it('eliminates Nyquist slip chatter under high load while preserving launch spin and brake lockup', () => {
    const stock = TYRE_TYPE_PRESETS[0];
    const radius = 0.31;
    const speedMps = 16.67;
    let omega = speedMps / radius;

    let maxAbsSlipRatio = 0;
    let prevSlipRatio = 0;
    let signFlips = 0;
    for (let i = 0; i < 30; i += 1) {
      omega = stepWheelSpinGrounded({
        wheelOmegaRadS: omega,
        driveTorqueNm: 0,
        brakeTorqueNm: 0,
        normalForceN: 5200,
        lateralForceN: -3500,
        wheelRadiusMeters: radius,
        wheelInertiaKgM2: 0.9,
        patchForwardSpeedMps: speedMps,
        compound: stock,
        surfaceType: 'asphalt',
        dt: FIXED_DT,
      });
      const sr = (omega * radius - speedMps) / speedMps;
      maxAbsSlipRatio = Math.max(maxAbsSlipRatio, Math.abs(sr));
      if (i > 0 && sr * prevSlipRatio < -1e-6) {
        signFlips += 1;
      }
      prevSlipRatio = sr;
    }
    expect(maxAbsSlipRatio).toBeLessThan(0.015);
    expect(signFlips).toBe(0);

    // Undamped launch wheelspin when drive torque exceeds traction envelope
    let launchOmega = 2 / radius;
    for (let i = 0; i < 24; i += 1) {
      launchOmega = stepWheelSpinGrounded({
        wheelOmegaRadS: launchOmega,
        driveTorqueNm: 2600,
        brakeTorqueNm: 0,
        normalForceN: 3000,
        lateralForceN: 0,
        wheelRadiusMeters: radius,
        wheelInertiaKgM2: 0.9,
        patchForwardSpeedMps: 2.0,
        compound: stock,
        surfaceType: 'asphalt',
        dt: FIXED_DT,
      });
    }
    expect(launchOmega * radius).toBeGreaterThan(4.0);

    // Clean brake lockup brings rolling wheel cleanly to 0 rad/s without reversing
    let brakeOmega = 15 / radius;
    for (let i = 0; i < 60; i += 1) {
      brakeOmega = stepWheelSpinGrounded({
        wheelOmegaRadS: brakeOmega,
        driveTorqueNm: 0,
        brakeTorqueNm: 3200,
        normalForceN: 3000,
        lateralForceN: 0,
        wheelRadiusMeters: radius,
        wheelInertiaKgM2: 0.9,
        patchForwardSpeedMps: 0.05,
        compound: stock,
        surfaceType: 'asphalt',
        dt: FIXED_DT,
      });
      expect(brakeOmega).toBeGreaterThanOrEqual(0);
    }
    expect(brakeOmega).toBe(0);
  });

  it('tracks low-speed high-load ABS slip cleanly inside substeps without positive-slip reversal (M9.41)', () => {
    const stock = TYRE_TYPE_PRESETS[0];
    const radius = 0.319;
    const speedMps = 2.8; // ~10.1 km/h where explicit 120 Hz ABS previously reversed slip positive
    const omegaRoad = speedMps / radius;
    let omega = omegaRoad * 0.85;

    let maxSlipRatio = -Infinity;
    let minSlipRatio = Infinity;
    let signFlips = 0;
    let prevSr = 0;

    for (let i = 0; i < 60; i += 1) {
      omega = stepWheelSpinGrounded({
        wheelOmegaRadS: omega,
        driveTorqueNm: 0,
        brakeTorqueNm: 2130,
        normalForceN: 5200,
        lateralForceN: 0,
        wheelRadiusMeters: radius,
        wheelInertiaKgM2: 0.916,
        patchForwardSpeedMps: speedMps,
        compound: stock,
        surfaceType: 'asphalt',
        dt: FIXED_DT,
        absConfig: {
          baseFootBrakeTorqueNm: 2130,
          handbrakeTorqueNm: 0,
          targetSlipRatio: 0.14,
          releaseBand: 0.1,
          minTorqueScale: 0.04,
          gripTorqueCapMultiplier: 1.08,
          minSpeedMps: 2.5,
        },
      });
      const sr = (omega * radius - speedMps) / speedMps;
      maxSlipRatio = Math.max(maxSlipRatio, sr);
      minSlipRatio = Math.min(minSlipRatio, sr);
      if (i > 0 && sr * prevSr < 0) {
        signFlips += 1;
      }
      prevSr = sr;
    }

    expect(maxSlipRatio).toBeLessThanOrEqual(0);
    expect(maxSlipRatio).toBeLessThan(-0.1);
    expect(minSlipRatio).toBeGreaterThan(-0.25);
    expect(signFlips).toBe(0);

    // Reverse braking zero-crossing guard: wheel cannot overshoot past negative road speed into reverse thrust
    const revSpeedMps = -2.8;
    const revOmegaRoad = revSpeedMps / radius;
    const revOmega = stepWheelSpinGrounded({
      wheelOmegaRadS: revOmegaRoad * 0.85,
      driveTorqueNm: 0,
      brakeTorqueNm: 2130,
      normalForceN: 5200,
      lateralForceN: 0,
      wheelRadiusMeters: radius,
      wheelInertiaKgM2: 0.916,
      patchForwardSpeedMps: revSpeedMps,
      compound: stock,
      surfaceType: 'asphalt',
      dt: FIXED_DT,
      absConfig: {
        baseFootBrakeTorqueNm: 2130,
        handbrakeTorqueNm: 0,
        targetSlipRatio: 0.14,
        releaseBand: 0.1,
        minTorqueScale: 0.04,
        gripTorqueCapMultiplier: 1.08,
        minSpeedMps: 2.5,
      },
    });
    expect(revOmega).toBeGreaterThanOrEqual(revOmegaRoad);
    expect(revOmega).toBeLessThan(0);
  });
});