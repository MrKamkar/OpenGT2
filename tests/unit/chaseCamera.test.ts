import { describe, expect, it } from 'vitest';
import { VEC3_UP, type VehiclePose, quatFromAxisAngle } from '../../src/physics';
import {
  CHASE_CAMERA_PRESETS,
  ChaseCamera,
  DEFAULT_CHASE_CAMERA_FAR,
  DEFAULT_CHASE_CAMERA_NEAR,
  DEFAULT_FREECAM_FAR,
  DEFAULT_FREECAM_NEAR,
  mat4TransformPoint,
} from '../../src/renderer';

function makePose(x: number, y: number, z: number, yawRad = 0): VehiclePose {
  return {
    position: { x, y, z },
    orientation: quatFromAxisAngle(VEC3_UP, yawRad),
  };
}

describe('ChaseCamera (M9.8)', () => {
  it('snaps directly behind the vehicle -Z forward nose for identity and rotated yaws', () => {
    const cam = new ChaseCamera({ aspect: 16 / 9 });
    const std = CHASE_CAMERA_PRESETS.standard;

    cam.snapToPose(makePose(10, 1, -20, 0));
    const s0 = cam.getState();
    expect(s0.initialized).toBe(true);
    expect(s0.position[0]).toBeCloseTo(10, 5);
    expect(s0.position[1]).toBeCloseTo(1 + std.heightMeters, 5);
    expect(s0.position[2]).toBeCloseTo(-20 + std.distanceMeters, 5);
    expect(s0.target[0]).toBeCloseTo(10, 5);
    expect(s0.target[1]).toBeCloseTo(1 + std.lookHeightMeters, 5);
    expect(s0.target[2]).toBeCloseTo(-20 - std.lookAheadMeters, 5);

    // Rotated +90 deg around +Y: car's -Z forward now points along -X, so camera trails at +X
    cam.snapToPose(makePose(0, 0, 0, Math.PI * 0.5));
    const s90 = cam.getState();
    expect(s90.position[0]).toBeCloseTo(std.distanceMeters, 4);
    expect(s90.position[2]).toBeCloseTo(0, 4);
    expect(s90.target[0]).toBeCloseTo(-std.lookAheadMeters, 4);
  });

  it('converges smoothly via framerate-consistent exponential damping without overshoot or NaN', () => {
    const pose0 = makePose(0, 0, 0, 0);
    const pose1 = makePose(0, 0, -20, 0);

    const camSingle = new ChaseCamera();
    camSingle.snapToPose(pose0);
    camSingle.update(pose1, 0.05);

    const camSub = new ChaseCamera();
    camSub.snapToPose(pose0);
    camSub.update(pose1, 0.025);
    camSub.update(pose1, 0.025);

    // Framerate-independent exponential damping matches across step subdivision
    expect(camSingle.getPosition()[2]).toBeCloseTo(camSub.getPosition()[2], 6);

    // Monotonically approaches ideal trailing position without overshooting z < -20 + distance
    const idealZ = -20 + CHASE_CAMERA_PRESETS.standard.distanceMeters;
    expect(camSingle.getPosition()[2]).toBeLessThan(CHASE_CAMERA_PRESETS.standard.distanceMeters);
    expect(camSingle.getPosition()[2]).toBeGreaterThan(idealZ);

    for (let i = 0; i < 120; i += 1) {
      camSingle.update(pose1, 0.05);
    }
    expect(camSingle.getPosition()[2]).toBeCloseTo(idealZ, 4);

    // Zero / negative / non-finite dt never produces NaN
    camSingle.update(pose1, 0);
    camSingle.update(pose1, -0.5);
    camSingle.update(pose1, Number.NaN);
    for (const v of camSingle.getPosition()) {
      expect(Number.isFinite(v)).toBe(true);
    }
  });

  it('cycles through trailing-only presets (standard -> close -> far -> standard)', () => {
    const cam = new ChaseCamera();
    expect(cam.getPresetId()).toBe('standard');

    expect(cam.cyclePreset()).toBe('close');
    cam.snapToPose(makePose(0, 0, 0));
    const closePos = cam.getPosition();

    expect(cam.cyclePreset()).toBe('far');
    cam.snapToPose(makePose(0, 0, 0));
    const farPos = cam.getPosition();

    expect(closePos[2]).toBeLessThan(farPos[2]);
    expect(closePos[1]).toBeLessThan(farPos[1]);

    expect(cam.cyclePreset()).toBe('standard');
  });

  it('produces valid right-handed view-projection matrices keeping the vehicle ahead of the camera', () => {
    const cam = new ChaseCamera({ aspect: 16 / 9 });
    cam.snapToPose(makePose(5, 0.5, -10, 0.25));

    const viewProj = cam.getViewProjectionMatrix();
    expect(viewProj).toHaveLength(16);
    for (let i = 0; i < 16; i += 1) {
      expect(Number.isFinite(viewProj[i])).toBe(true);
    }

    const clip = mat4TransformPoint(viewProj, [5, 0.5, -10]);
    expect(clip[3]).toBeGreaterThan(0);
    const ndcX = clip[0] / clip[3];
    const ndcY = clip[1] / clip[3];
    const ndcZ = clip[2] / clip[3];
    expect(Math.abs(ndcX)).toBeLessThan(0.5);
    expect(Math.abs(ndcY)).toBeLessThan(0.5);
    expect(ndcZ).toBeGreaterThan(-1);
    expect(ndcZ).toBeLessThan(1);
  });

  it('frames a 1.76 m wide car at 20-26% of 16:9 viewport width in Chase Standard', () => {
    const cam = new ChaseCamera({ aspect: 16 / 9, preset: 'standard' });
    cam.snapToPose(makePose(0, 0, 0, 0));

    const viewProj = cam.getViewProjectionMatrix();
    const leftClip = mat4TransformPoint(viewProj, [-0.88, 0.5, 0]);
    const rightClip = mat4TransformPoint(viewProj, [0.88, 0.5, 0]);
    const leftNdcX = leftClip[0] / leftClip[3];
    const rightNdcX = rightClip[0] / rightClip[3];
    const widthFraction = (rightNdcX - leftNdcX) * 0.5;

    expect(widthFraction).toBeGreaterThanOrEqual(0.2);
    expect(widthFraction).toBeLessThanOrEqual(0.26);
  });

  it('adds subtle speed-based FOV and distance lag and enforces ground clearance clamp', () => {
    const cam = new ChaseCamera({ aspect: 16 / 9, preset: 'standard' });
    const baseFov = CHASE_CAMERA_PRESETS.standard.fovYRad;
    const baseDist = CHASE_CAMERA_PRESETS.standard.distanceMeters;

    cam.snapToPose(makePose(0, 0, 0, 0));
    expect(cam.getFovYRad()).toBeCloseTo(baseFov, 6);

    for (let i = 0; i < 40; i += 1) {
      cam.update(makePose(0, 0, -i * 2, 0), 0.05, { x: 0, y: 0, z: -55 });
    }
    expect(cam.getFovYRad()).toBeGreaterThan(baseFov);
    expect(cam.getFovYRad()).toBeLessThanOrEqual(
      baseFov + CHASE_CAMERA_PRESETS.standard.maxSpeedFovDeltaRad + 1e-6,
    );

    const highSpeedLag = cam.getPosition()[2] - -(39 * 2);
    expect(highSpeedLag).toBeGreaterThan(baseDist);

    // Sudden upward road crest: camera height never dips below pose.position.y + 0.65 m
    cam.snapToPose(makePose(0, 0, 0, 0));
    cam.update(makePose(0, 5.0, 0, 0), 1 / 60);
    expect(cam.getPosition()[1]).toBeGreaterThanOrEqual(5.65 - 1e-6);
  });

  it('uses >= 0.5 m near clip planes and keeps far/near ratio within 6000:1 to preserve 24-bit depth precision', () => {
    expect(DEFAULT_CHASE_CAMERA_NEAR).toBe(0.5);
    expect(DEFAULT_CHASE_CAMERA_FAR).toBe(2800);
    expect(DEFAULT_FREECAM_NEAR).toBe(0.5);
    expect(DEFAULT_FREECAM_FAR).toBe(2800);
    expect(DEFAULT_CHASE_CAMERA_FAR / DEFAULT_CHASE_CAMERA_NEAR).toBeLessThanOrEqual(6000);
    expect(DEFAULT_FREECAM_FAR / DEFAULT_FREECAM_NEAR).toBeLessThanOrEqual(6000);
  });

  it('eliminates variable-frame surging and 33 ms hiccup lurches via horizontal feedforward while damping vertical bumps and guarding teleports (M11.10)', () => {
    const speedMps = 120 / 3.6;
    const cam = new ChaseCamera();
    let z = 0;
    cam.snapToPose(makePose(0, 0.5, z, 0));

    // 1. Variable 60 Hz frame times (14-19 ms) at 120 km/h: < 1 mm distance jump and zero sign flips
    const jitterPattern = [0.0166, 0.0142, 0.0191, 0.0165, 0.0151, 0.0184, 0.0167, 0.0148, 0.0188, 0.0166];
    let prevDist = 0;
    let prevDiff = 0;
    let maxDistJumpMm = 0;
    let flips = 0;
    for (let f = 0; f < 220; f += 1) {
      const dt = jitterPattern[f % jitterPattern.length]!;
      z -= speedMps * dt;
      cam.update(makePose(0, 0.5, z, 0), dt, { x: 0, y: 0, z: -speedMps });
      const pos = cam.getPosition();
      const dist = Math.hypot(pos[0]!, pos[2]! - z);
      if (f >= 90) {
        const diff = dist - prevDist;
        maxDistJumpMm = Math.max(maxDistJumpMm, Math.abs(diff) * 1000);
        if (f > 90 && prevDiff * diff < 0 && Math.abs(diff) > 1e-4) {
          flips += 1;
        }
        prevDiff = diff;
      }
      prevDist = dist;
    }
    expect(maxDistJumpMm).toBeLessThan(1.0);
    expect(flips).toBe(0);

    // 2. Single 33 ms frame hiccup at 120 km/h causes < 1 mm distance jump (no ~70-100 mm camera lurch)
    z -= speedMps * 0.0333;
    cam.update(makePose(0, 0.5, z, 0), 0.0333, { x: 0, y: 0, z: -speedMps });
    const postHiccupDist = Math.hypot(cam.getPosition()[0]!, cam.getPosition()[2]! - z);
    expect(Math.abs(postHiccupDist - prevDist) * 1000).toBeLessThan(1.0);

    // 3. Vertical road-bump exclusion: sudden vertical velocity spike stays smoothly damped (no 1:1 vertical feedforward)
    const bumpCam = new ChaseCamera();
    bumpCam.snapToPose(makePose(0, 0.5, 0, 0));
    const yBeforeBump = bumpCam.getPosition()[1]!;
    bumpCam.update(makePose(0, 0.65, -speedMps / 60, 0), 1 / 60, { x: 0, y: 9.0, z: -speedMps });
    const yDeltaBump = bumpCam.getPosition()[1]! - yBeforeBump;
    expect(yDeltaBump).toBeGreaterThan(0);
    expect(yDeltaBump).toBeLessThan(0.05);

    // 4. Teleport / wall-reversal guard: 80 m instant jump does not overshoot beyond clamped displacement
    const guardCam = new ChaseCamera();
    guardCam.snapToPose(makePose(0, 0.5, 0, 0));
    guardCam.update(makePose(0, 0.5, -0.5, 0), 1 / 60, { x: 0, y: 0, z: -30 });
    const preTeleportZ = guardCam.getPosition()[2]!;
    guardCam.update(makePose(0, 0.5, -80.5, 0), 1 / 60, { x: 0, y: 0, z: -30 });
    const postTeleportZ = guardCam.getPosition()[2]!;
    expect(Number.isFinite(postTeleportZ)).toBe(true);
    // Camera moves smoothly toward new pose without teleport-amplified feedforward snapping past it
    expect(postTeleportZ).toBeGreaterThan(-80.5);
    expect(postTeleportZ).toBeLessThan(preTeleportZ);

    // 5. Wall bounce velocity reversal stays finite and smooth without jumping past the car
    const bounceCam = new ChaseCamera();
    bounceCam.snapToPose(makePose(0, 0.5, 0, 0));
    bounceCam.update(makePose(0, 0.5, -0.6, 0), 1 / 60, { x: 0, y: 0, z: -36 });
    bounceCam.update(makePose(0, 0.5, -0.4, 0), 1 / 60, { x: 0, y: 0, z: 12 });
    const bounceDist = Math.hypot(bounceCam.getPosition()[0]!, bounceCam.getPosition()[2]! - -0.4);
    expect(Number.isFinite(bounceDist)).toBe(true);
    expect(bounceDist).toBeGreaterThan(2.5);
    expect(bounceDist).toBeLessThan(7.5);
  });
});
