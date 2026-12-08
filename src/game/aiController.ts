import { computeMaxSteeringForSpeed } from '../core/input';
import type { CarCatalogEntry } from '../formats/gtdb';
import type { Vec3 } from '../formats/track';
import {
  AIR_DENSITY_KG_M3,
  type CarPhysicsSpec,
  type CollisionIndex,
  GRAVITY_MPS2,
  type MutablePhysicsVec3,
  type PhysicsQuat,
  type PhysicsVec3,
  VEC3_FORWARD,
  VEC3_RIGHT,
  type VehicleControls,
  clamp,
  quatRotateVec3Into,
} from '../physics';
import { type ResolvedTrackCourse, sampleClosedPolylineAtDistance } from './trackCourse';

/** Default uniform arc-length resampling interval (meters) for `AiTrackProfile`. */
export const DEFAULT_AI_SAMPLE_SPACING_METERS = 4.0;

/** Default drivable half-width (meters) used when no `CollisionIndex` is provided (e.g., pure unit tests). */
export const DEFAULT_AI_ROAD_HALF_WIDTH_METERS = 5.5;

/** Minimum drivable half-width clamp (meters) so narrow sections stay navigable. */
export const MIN_AI_ROAD_HALF_WIDTH_METERS = 1.6;

/** Maximum drivable half-width clamp (meters) during lateral road-width probing. */
export const MAX_AI_ROAD_HALF_WIDTH_METERS = 14.0;

/**
 * Explicit default AI skill spread across P1..P5 opponents (`M10.4`).
 * Binary `OpponentInfo[+0x48..+0x5F]` AI strength bytes remain E1/E0 and are not read in production.
 */
export const DEFAULT_AI_SKILL_SPREAD: readonly number[] = Object.freeze([
  0.97, 0.94, 0.91, 0.88, 0.85,
]);

/** Preferred lateral lane offsets (meters) assigned deterministically to reduce Turn-1 bunching. */
export const DEFAULT_AI_PREFERRED_LANE_OFFSETS: readonly number[] = Object.freeze([
  -1.1, 1.1, -0.5, 0.5, 0.0,
]);

/** Minimum AI corner target speed (m/s) preventing zero-speed lockups on tight hairpins. */
const AI_MIN_CORNER_SPEED_MPS = 7.5;

/** Maximum speed cap (m/s) for AI speed profile computation. */
const AI_MAX_PROFILE_SPEED_MPS = 110.0;

/** Extra lateral wall buffer (meters) beyond vehicle half-width when clamping AI lanes. */
const AI_WALL_MARGIN_METERS = 0.85;

/** Forward progress speed (m/s) below which the anti-stuck timer accumulates. */
const AI_STUCK_PROGRESS_SPEED_MPS = 1.0;

/** Sustained low-progress duration (seconds) before initiating deterministic reverse+steer recovery. */
const AI_STUCK_TRIGGER_SECONDS = 1.65;

/** Duration (seconds) of the deterministic reverse+steer recovery maneuver. */
const AI_RECOVERY_DURATION_SECONDS = 1.15;

/** Cooldown (seconds) after recovery before another recovery may trigger. */
const AI_RECOVERY_COOLDOWN_SECONDS = 2.0;

/** Gentle cruising speed (m/s) used by AI cars after crossing the finish line so they clear the line safely. */
const AI_POST_FINISH_CRUISE_SPEED_MPS = 18.0;

export interface AiTrackProfileOptions {
  /** Uniform resampling spacing in meters along the closed loop (default 4.0 m). */
  readonly sampleSpacingMeters?: number;
  /** Optional E3 `CollisionIndex` used to probe authentic drivable road/asphalt widths. */
  readonly collisionIndex?: CollisionIndex;
  /** Fallback half-width (m) when `collisionIndex` is omitted (default 5.5 m). */
  readonly defaultHalfWidthMeters?: number;
}

/**
 * Uniformly resampled closed-loop track geometry, smoothed horizontal curvature, and
 * wall-safe drivable road half-widths precomputed from the E3 track centerline & collision mesh.
 */
export interface AiTrackProfile {
  readonly sampleCount: number;
  readonly sampleSpacingMeters: number;
  readonly totalLengthMeters: number;
  readonly posX: Float64Array;
  readonly posY: Float64Array;
  readonly posZ: Float64Array;
  readonly tanX: Float64Array;
  readonly tanZ: Float64Array;
  readonly rightX: Float64Array;
  readonly rightZ: Float64Array;
  /** Signed horizontal curvature `1 / R` (rad/m). Positive curves left, negative curves right. */
  readonly curvature: Float64Array;
  /** Drivable road width to the left of centerline (`-right` direction) in meters. */
  readonly leftRoadHalfWidth: Float64Array;
  /** Drivable road width to the right of centerline (`+right` direction) in meters. */
  readonly rightRoadHalfWidth: Float64Array;
}

/**
 * Precomputed cornering & braking speed profile along an `AiTrackProfile` for one vehicle + skill level.
 */
export interface AiSpeedProfile {
  readonly sampleCount: number;
  readonly skill: number;
  readonly lateralGripMps2: number;
  readonly brakingDecelMps2: number;
  readonly maxSpeedMps: number;
  readonly targetSpeedMps: Float64Array;
}

export interface AiVehicleState {
  readonly position: PhysicsVec3;
  readonly orientation: PhysicsQuat;
  readonly linearVelocity: PhysicsVec3;
  readonly angularVelocity: PhysicsVec3;
  readonly forwardSpeedMps: number;
  readonly gear: number;
  readonly wallCollisionCount: number;
}

export interface AiNearbyCar {
  readonly id: string;
  readonly position: PhysicsVec3;
  readonly linearVelocity: PhysicsVec3;
  readonly halfWidthMeters: number;
  readonly halfLengthMeters: number;
  readonly finished?: boolean;
}

export interface AiControllerConfig {
  readonly racerId: string;
  readonly trackProfile: AiTrackProfile;
  readonly spec: CarPhysicsSpec;
  /** Explicit difficulty scalar in `[0.55, 1.05]` (default `0.92`). */
  readonly skill?: number;
  /** Preferred baseline lateral offset in meters (`+` right, `-` left; default `0`). */
  readonly preferredLaneOffsetMeters?: number;
  /** Optional precomputed speed profile (reused across identical spec+skill instances). */
  readonly speedProfile?: AiSpeedProfile;
}

export type AiBehaviorMode = 'driving' | 'recovering' | 'post-finish';

export interface AiControllerSnapshot {
  readonly racerId: string;
  readonly skill: number;
  readonly mode: AiBehaviorMode;
  readonly sampleIndex: number;
  readonly lateralOffsetMeters: number;
  readonly targetLaneOffsetMeters: number;
  readonly targetSpeedMps: number;
  readonly stuckTimerSec: number;
  readonly recoveryCount: number;
}

export interface RaceOpponentCandidate {
  readonly carEntry: CarCatalogEntry;
  readonly bodyCode: string;
}

export interface SelectedRaceOpponent {
  readonly carEntry: CarCatalogEntry;
  readonly bodyCode: string;
  readonly colorSlotIndex: number;
  readonly skill: number;
  readonly preferredLaneOffsetMeters: number;
  readonly powerToWeightPsPerKg: number;
}

function wrapIndex(index: number, length: number): number {
  const rem = index % length;
  return rem < 0 ? rem + length : rem;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) {
    return x >= edge1 ? 1 : 0;
  }
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Signed 2D Menger curvature `kappa = 1 / R` through three XZ points `(a, b, c)`.
 * Positive when curving left (CCW in right-handed `+X` right, `-Z` forward), negative when curving right.
 */
function signedCurvatureXZ(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): number {
  const v1x = bx - ax;
  const v1z = bz - az;
  const v2x = cx - bx;
  const v2z = cz - bz;
  const v3x = cx - ax;
  const v3z = cz - az;

  const l1 = Math.hypot(v1x, v1z);
  const l2 = Math.hypot(v2x, v2z);
  const l3 = Math.hypot(v3x, v3z);
  const denom = l1 * l2 * l3;
  if (denom <= 1e-6) {
    return 0;
  }
  // In +X right, -Z forward: cross(v1, v2)_y = v1z*v2x - v1x*v2z (positive = CCW = left turn).
  const crossY = v1z * v2x - v1x * v2z;
  return (2 * crossY) / denom;
}

const IDENTITY_QUAT: PhysicsQuat = Object.freeze({ x: 0, y: 0, z: 0, w: 1 });
const ZERO_VEC3: PhysicsVec3 = Object.freeze({ x: 0, y: 0, z: 0 });
const PROBE_HALF_EXTENTS: PhysicsVec3 = Object.freeze({ x: 0.35, y: 0.5, z: 0.35 });

/**
 * Probes drivable lateral width from `(cx, cy, cz)` along unit horizontal direction `(dx, dz)`
 * against the E3 `CollisionIndex` ground surfaces (`asphalt` / `kerb`) and `subBlock98` wall barriers.
 */
function probeLateralRoadWidth(
  collisionIndex: CollisionIndex,
  cx: number,
  cy: number,
  cz: number,
  dx: number,
  dz: number,
): number {
  const step = 1.0;
  let lastValid = MIN_AI_ROAD_HALF_WIDTH_METERS;
  let prevX = cx;
  let prevY = cy;
  let prevZ = cz;

  // Verify center ground elevation first so lateral probes track banked/sloped sections cleanly.
  const centerHit = collisionIndex.raycastWheelDown(
    { x: cx, y: cy + 4.0, z: cz },
    { x: 0, y: -1, z: 0 },
    12.0,
  );
  if (centerHit !== null) {
    prevY = centerHit.point.y;
  }

  for (let dist = step; dist <= MAX_AI_ROAD_HALF_WIDTH_METERS; dist += step) {
    const px = cx + dx * dist;
    const pz = cz + dz * dist;

    // 1. Check barrier wall crossing between previous valid point and current probe point.
    const wallHit = collisionIndex.resolveChassisWallCollisions({
      position: { x: px, y: prevY + 0.55, z: pz },
      prevPosition: { x: prevX, y: prevY + 0.55, z: prevZ },
      orientation: IDENTITY_QUAT,
      linearVelocity: ZERO_VEC3,
      angularVelocity: ZERO_VEC3,
      halfExtents: PROBE_HALF_EXTENTS,
      massKg: 1000,
      inertiaY: 1000,
    });
    if (wallHit.collided) {
      return Math.max(MIN_AI_ROAD_HALF_WIDTH_METERS, dist - 0.6);
    }

    // 2. Check ground surface continuity & type (stay on asphalt or kerb; stop at grass/gravel/void).
    const hit = collisionIndex.raycastWheelDown(
      { x: px, y: prevY + 3.0, z: pz },
      { x: 0, y: -1, z: 0 },
      7.0,
    );
    if (hit === null || hit.normal.y < 0.65) {
      break;
    }
    if (Math.abs(hit.point.y - prevY) > 1.2) {
      break;
    }
    if (hit.surfaceType !== 'asphalt' && hit.surfaceType !== 'kerb') {
      // Allow a tiny margin onto the kerb edge, then stop at turf/gravel.
      return Math.max(MIN_AI_ROAD_HALF_WIDTH_METERS, dist - 0.5);
    }

    lastValid = dist;
    prevX = px;
    prevY = hit.point.y;
    prevZ = pz;
  }

  return clamp(lastValid, MIN_AI_ROAD_HALF_WIDTH_METERS, MAX_AI_ROAD_HALF_WIDTH_METERS);
}

/**
 * Precomputes a uniformly resampled closed-loop `AiTrackProfile` from an E3 `ResolvedTrackCourse`
 * and optional `CollisionIndex` (for authentic drivable asphalt/wall half-widths).
 */
export function buildAiTrackProfile(
  course: ResolvedTrackCourse,
  options: AiTrackProfileOptions = {},
): AiTrackProfile {
  if (course.centerline.length < 2 || course.totalLengthMeters <= 1e-3) {
    throw new RangeError('AiTrackProfile requires a closed track course with totalLengthMeters > 0.');
  }

  const requestedSpacing = options.sampleSpacingMeters ?? DEFAULT_AI_SAMPLE_SPACING_METERS;
  if (!Number.isFinite(requestedSpacing) || requestedSpacing <= 0.25) {
    throw new RangeError(`sampleSpacingMeters must be > 0.25, got ${String(requestedSpacing)}.`);
  }

  const defaultHalfWidth = clamp(
    options.defaultHalfWidthMeters ?? DEFAULT_AI_ROAD_HALF_WIDTH_METERS,
    MIN_AI_ROAD_HALF_WIDTH_METERS,
    MAX_AI_ROAD_HALF_WIDTH_METERS,
  );

  const sampleCount = Math.max(
    16,
    Math.min(4096, Math.round(course.totalLengthMeters / requestedSpacing)),
  );
  const actualSpacing = course.totalLengthMeters / sampleCount;

  const posX = new Float64Array(sampleCount);
  const posY = new Float64Array(sampleCount);
  const posZ = new Float64Array(sampleCount);
  const tanX = new Float64Array(sampleCount);
  const tanZ = new Float64Array(sampleCount);
  const rightX = new Float64Array(sampleCount);
  const rightZ = new Float64Array(sampleCount);
  const curvature = new Float64Array(sampleCount);
  const rawLeftWidth = new Float64Array(sampleCount);
  const rawRightWidth = new Float64Array(sampleCount);
  const leftRoadHalfWidth = new Float64Array(sampleCount);
  const rightRoadHalfWidth = new Float64Array(sampleCount);

  for (let i = 0; i < sampleCount; i += 1) {
    const dist = i * actualSpacing;
    const sampled = sampleClosedPolylineAtDistance(
      course.centerline,
      course.cumulativeLengthsMeters,
      dist,
    );
    posX[i] = sampled.point.x;
    posY[i] = sampled.point.y;
    posZ[i] = sampled.point.z;
  }

  // Compute central-difference tangents & right vectors across uniform samples.
  for (let i = 0; i < sampleCount; i += 1) {
    const prev = wrapIndex(i - 1, sampleCount);
    const next = wrapIndex(i + 1, sampleCount);
    const dx = posX[next]! - posX[prev]!;
    const dz = posZ[next]! - posZ[prev]!;
    const len = Math.hypot(dx, dz);
    const tx = len > 1e-8 ? dx / len : 0;
    const tz = len > 1e-8 ? dz / len : -1;
    tanX[i] = tx;
    tanZ[i] = tz;
    // Right-handed +Y up: right = cross(forward, +Y) = (-tz, 0, tx).
    rightX[i] = -tz;
    rightZ[i] = tx;
  }

  // Multi-scale Menger curvature (short ~8 m span for hairpins/chicanes + medium ~16 m span for sweepers).
  const spanShort = Math.max(1, Math.min(Math.floor(sampleCount / 4), Math.round(8.0 / actualSpacing)));
  const spanLong = Math.max(spanShort, Math.min(Math.floor(sampleCount / 3), Math.round(16.0 / actualSpacing)));
  const rawCurv = new Float64Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const pS = wrapIndex(i - spanShort, sampleCount);
    const nS = wrapIndex(i + spanShort, sampleCount);
    const kShort = signedCurvatureXZ(
      posX[pS]!,
      posZ[pS]!,
      posX[i]!,
      posZ[i]!,
      posX[nS]!,
      posZ[nS]!,
    );

    const pL = wrapIndex(i - spanLong, sampleCount);
    const nL = wrapIndex(i + spanLong, sampleCount);
    const kLong = signedCurvatureXZ(
      posX[pL]!,
      posZ[pL]!,
      posX[i]!,
      posZ[i]!,
      posX[nL]!,
      posZ[nL]!,
    );

    rawCurv[i] = Math.abs(kShort) >= Math.abs(kLong) ? kShort : kLong;
  }

  // 3-tap box smooth curvature to suppress tiny segment-vertex facet kinks.
  for (let i = 0; i < sampleCount; i += 1) {
    const prev = wrapIndex(i - 1, sampleCount);
    const next = wrapIndex(i + 1, sampleCount);
    curvature[i] = 0.25 * rawCurv[prev]! + 0.5 * rawCurv[i]! + 0.25 * rawCurv[next]!;
  }

  // Probe authentic road half-widths if CollisionIndex is provided.
  const col = options.collisionIndex;
  for (let i = 0; i < sampleCount; i += 1) {
    if (col !== undefined) {
      const cx = posX[i]!;
      const cy = posY[i]!;
      const cz = posZ[i]!;
      const rx = rightX[i]!;
      const rz = rightZ[i]!;
      rawRightWidth[i] = probeLateralRoadWidth(col, cx, cy, cz, rx, rz);
      rawLeftWidth[i] = probeLateralRoadWidth(col, cx, cy, cz, -rx, -rz);
    } else {
      rawLeftWidth[i] = defaultHalfWidth;
      rawRightWidth[i] = defaultHalfWidth;
    }
  }

  // Conservative neighborhood minimum smoothing so AI anticipates narrowing walls slightly early.
  for (let i = 0; i < sampleCount; i += 1) {
    const prev = wrapIndex(i - 1, sampleCount);
    const next = wrapIndex(i + 1, sampleCount);
    leftRoadHalfWidth[i] = Math.min(rawLeftWidth[prev]!, rawLeftWidth[i]!, rawLeftWidth[next]!);
    rightRoadHalfWidth[i] = Math.min(rawRightWidth[prev]!, rawRightWidth[i]!, rawRightWidth[next]!);
  }

  return {
    sampleCount,
    sampleSpacingMeters: actualSpacing,
    totalLengthMeters: course.totalLengthMeters,
    posX,
    posY,
    posZ,
    tanX,
    tanZ,
    rightX,
    rightZ,
    curvature,
    leftRoadHalfWidth,
    rightRoadHalfWidth,
  };
}

/**
 * Computes a closed-loop cornering + 2-pass backward braking target speed profile
 * strictly from verified `CarPhysicsSpec` grip/braking capabilities and an explicit `skill` scalar.
 */
export function computeAiSpeedProfile(
  profile: AiTrackProfile,
  spec: CarPhysicsSpec,
  skill = 0.92,
): AiSpeedProfile {
  const clampedSkill = clamp(skill, 0.55, 1.05);
  const avgMu = clamp(
    0.5 * (spec.tyres.front.peakMuAsphalt + spec.tyres.rear.peakMuAsphalt),
    0.65,
    1.6,
  );
  // Stay comfortably inside calibrated M11.10 cornering (~1.05-1.12 g) & M9.41 ABS braking (~0.96 g).
  const lateralGripMps2 = avgMu * GRAVITY_MPS2 * (0.64 + 0.24 * clampedSkill);
  const brakingDecelMps2 = avgMu * GRAVITY_MPS2 * (0.58 + 0.22 * clampedSkill);
  // Derive aero-limited straight-line speed ceiling strictly from verified CarPhysicsSpec fields.
  const effectivePowerWatts = Math.max(
    15_000,
    spec.engine.peakPowerWatts * spec.drivetrain.drivetrainEfficiency,
  );
  const aeroDenom = Math.max(0.25, AIR_DENSITY_KG_M3 * Math.max(0.2, spec.dragAreaCdA));
  const estimatedTopSpeedMps = Math.cbrt((2 * effectivePowerWatts) / aeroDenom);
  const maxSpeedMps = clamp(
    estimatedTopSpeedMps * (0.94 + 0.08 * clampedSkill),
    22,
    AI_MAX_PROFILE_SPEED_MPS,
  );

  const n = profile.sampleCount;
  const ds = profile.sampleSpacingMeters;
  const targetSpeedMps = new Float64Array(n);

  // Pass 1: Curvature-limited cornering speed at each sample (with slight narrowing caution).
  for (let i = 0; i < n; i += 1) {
    const absK = Math.abs(profile.curvature[i]!);
    const roadWidth = profile.leftRoadHalfWidth[i]! + profile.rightRoadHalfWidth[i]!;
    const narrowScale = roadWidth < 8.0 ? clamp(0.84 + 0.02 * roadWidth, 0.86, 1.0) : 1.0;
    const vCorner =
      absK > 1e-5 ? Math.sqrt((lateralGripMps2 * narrowScale) / absK) : maxSpeedMps;
    targetSpeedMps[i] = clamp(vCorner, AI_MIN_CORNER_SPEED_MPS, maxSpeedMps);
  }

  // Pass 2: Two full backward braking passes around the closed loop so Start/Finish wraps seamlessly.
  for (let pass = 0; pass < 2; pass += 1) {
    for (let i = n - 1; i >= 0; i -= 1) {
      const next = i + 1 < n ? i + 1 : 0;
      const vNext = targetSpeedMps[next]!;
      const vMaxEntry = Math.sqrt(vNext * vNext + 2 * brakingDecelMps2 * ds);
      if (vMaxEntry < targetSpeedMps[i]!) {
        targetSpeedMps[i] = vMaxEntry;
      }
    }
  }

  return {
    sampleCount: n,
    skill: clampedSkill,
    lateralGripMps2,
    brakingDecelMps2,
    maxSpeedMps,
    targetSpeedMps,
  };
}

/**
 * Computes approximate stock power-to-weight (`PS / kg`) from verified E3 `CarCatalogEntry` fields.
 */
export function computeCarPowerToWeight(entry: CarCatalogEntry): number {
  const ps = entry.engine?.ps ?? 150;
  const weightKg = entry.dimensions?.weightKg ?? 1200;
  return ps / Math.max(300, weightKg);
}

/**
 * Deterministically selects `count` authentic GT2 opponent cars from the loaded E3 `CarCatalog`
 * matched closely by power-to-weight ratio (`PS / kg`) around `playerCar`, assigning distinct
 * paint slots and explicit default AI skills (zero placeholder assets per §1.1).
 */
export function selectRaceOpponents(params: {
  readonly playerCar: CarCatalogEntry;
  readonly playerBodyCode: string;
  readonly playerColorSlotIndex?: number;
  readonly candidates: readonly RaceOpponentCandidate[];
  readonly count?: number;
  readonly skillSpread?: readonly number[];
  readonly laneOffsets?: readonly number[];
}): readonly SelectedRaceOpponent[] {
  const targetCount = Math.max(0, Math.floor(params.count ?? 5));
  if (targetCount === 0 || params.candidates.length === 0) {
    return [];
  }

  const playerPwr = computeCarPowerToWeight(params.playerCar);
  const playerLogPwr = Math.log(Math.max(0.02, playerPwr));
  const playerBody = params.playerBodyCode.trim().toLowerCase();
  const playerSlot = params.playerColorSlotIndex ?? 0;
  const skills = params.skillSpread ?? DEFAULT_AI_SKILL_SPREAD;
  const lanes = params.laneOffsets ?? DEFAULT_AI_PREFERRED_LANE_OFFSETS;

  // Deduplicate by bodyCode first, prioritizing distinct models from the player's body.
  const byBody = new Map<string, { candidate: RaceOpponentCandidate; pwr: number; score: number }>();
  for (const cand of params.candidates) {
    const code = cand.bodyCode.trim().toLowerCase();
    if (code.length === 0 || byBody.has(code)) {
      continue;
    }
    const pwr = computeCarPowerToWeight(cand.carEntry);
    const diff = Math.abs(Math.log(Math.max(0.02, pwr)) - playerLogPwr);
    // Slightly penalize identical body code so opponents showcase diverse GT2 vehicles when available.
    const sameBodyPenalty = code === playerBody ? 0.35 : 0;
    byBody.set(code, { candidate: cand, pwr, score: diff + sameBodyPenalty });
  }

  const ranked = Array.from(byBody.values()).sort((a, b) => {
    if (Math.abs(a.score - b.score) > 1e-9) {
      return a.score - b.score;
    }
    return a.candidate.carEntry.carId - b.candidate.carEntry.carId;
  });

  if (ranked.length === 0) {
    return [];
  }

  const out: SelectedRaceOpponent[] = [];
  for (let i = 0; i < targetCount; i += 1) {
    const picked = ranked[i % ranked.length]!;
    const bodyCode = picked.candidate.bodyCode.trim().toLowerCase();
    // Pick a deterministic paint slot offset so duplicate bodies (if pool < count) still differ visually.
    const baseSlot = bodyCode === playerBody ? (playerSlot + 1 + i) % 8 : i % 8;
    const skill = skills[i % skills.length] ?? 0.9;
    const laneOffset = lanes[i % lanes.length] ?? 0;

    out.push({
      carEntry: picked.candidate.carEntry,
      bodyCode,
      colorSlotIndex: baseSlot,
      skill,
      preferredLaneOffsetMeters: laneOffset,
      powerToWeightPsPerKg: picked.pwr,
    });
  }

  return out;
}

/**
 * Pure, DOM-free deterministic AI driver (`M10.4`).
 * Drives a real `VehicleSimulation` strictly via standard `VehicleControls` at `120 Hz`
 * with zero on-rails teleporting, smooth lateral collision avoidance, curvature-based corner
 * braking, and deterministic anti-stuck reverse+steer recovery.
 */
export class AiController {
  private readonly racerId: string;
  private readonly profile: AiTrackProfile;
  private readonly speedProfile: AiSpeedProfile;
  private readonly spec: CarPhysicsSpec;
  private readonly wheelbaseMeters: number;
  private readonly halfWidthMeters: number;
  private readonly halfLengthMeters: number;
  private readonly preferredLaneOffsetMeters: number;

  private mode: AiBehaviorMode = 'driving';
  private sampleIndex = 0;
  private hasInitialSample = false;
  private currentLaneOffsetMeters: number;
  private targetLaneOffsetMeters: number;
  private currentSteer = 0;
  private lastTargetSpeedMps = 0;
  private stuckTimerSec = 0;
  private recoveryTimerSec = 0;
  private recoveryCooldownSec = 0;
  private recoverySteerSign = 1;
  private recoveryCount = 0;
  private consecutiveRecoveries = 0;
  private lastRecoverySampleIndex = -1;
  private prevWallCollisionCount = 0;

  // Reusable output & orientation scratch structs to avoid per-tick garbage collection across 5 AI cars at 120 Hz.
  private readonly chassisForwardScratch: MutablePhysicsVec3 = { x: 0, y: 0, z: -1 };
  private readonly chassisRightScratch: MutablePhysicsVec3 = { x: 1, y: 0, z: 0 };
  private readonly outControls: {
    throttle: number;
    brake: number;
    handbrake: number;
    steer: number;
  } = {
    throttle: 0,
    brake: 0,
    handbrake: 0,
    steer: 0,
  };

  public constructor(config: AiControllerConfig) {
    this.racerId = config.racerId;
    this.profile = config.trackProfile;
    this.spec = config.spec;
    this.speedProfile =
      config.speedProfile ?? computeAiSpeedProfile(config.trackProfile, config.spec, config.skill ?? 0.92);
    this.wheelbaseMeters = Math.max(
      1.8,
      Math.abs(
        (config.spec.wheels[2]?.localPosition.z ?? 1.3) -
          (config.spec.wheels[0]?.localPosition.z ?? -1.3),
      ),
    );
    this.halfWidthMeters = config.spec.halfExtents.x;
    this.halfLengthMeters = config.spec.halfExtents.z;
    this.preferredLaneOffsetMeters = config.preferredLaneOffsetMeters ?? 0;
    this.currentLaneOffsetMeters = this.preferredLaneOffsetMeters;
    this.targetLaneOffsetMeters = this.preferredLaneOffsetMeters;
  }

  public getRacerId(): string {
    return this.racerId;
  }

  public getSpeedProfile(): AiSpeedProfile {
    return this.speedProfile;
  }

  /**
   * Resets internal state cleanly for race restarts (`KeyR`) and grid placement.
   */
  public reset(initialPosition?: Vec3): void {
    this.mode = 'driving';
    this.hasInitialSample = false;
    this.sampleIndex = 0;
    this.currentLaneOffsetMeters = this.preferredLaneOffsetMeters;
    this.targetLaneOffsetMeters = this.preferredLaneOffsetMeters;
    this.currentSteer = 0;
    this.lastTargetSpeedMps = 0;
    this.stuckTimerSec = 0;
    this.recoveryTimerSec = 0;
    this.recoveryCooldownSec = 0;
    this.recoverySteerSign = 1;
    this.recoveryCount = 0;
    this.consecutiveRecoveries = 0;
    this.lastRecoverySampleIndex = -1;
    this.prevWallCollisionCount = 0;
    if (initialPosition !== undefined) {
      this.sampleIndex = this.findNearestSampleGlobal(initialPosition.x, initialPosition.z);
      this.hasInitialSample = true;
      const lat = this.computeLateralOffsetAtSample(
        this.sampleIndex,
        initialPosition.x,
        initialPosition.z,
      );
      this.currentLaneOffsetMeters = this.clampLaneToRoad(this.sampleIndex, lat);
      this.targetLaneOffsetMeters = this.currentLaneOffsetMeters;
    }
  }

  /**
   * Computes deterministic `VehicleControls` for one fixed simulation step (`dtSeconds`).
   * Mutates and returns an internal reusable controls object (copy if storing across ticks).
   */
  public step(
    self: AiVehicleState,
    nearbyCars: readonly AiNearbyCar[],
    dtSeconds: number,
    options?: { readonly launchLocked?: boolean; readonly finished?: boolean },
  ): VehicleControls {
    const dt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0;

    if (options?.launchLocked === true) {
      this.prevWallCollisionCount = self.wallCollisionCount;
      this.stuckTimerSec = 0;
      this.recoveryTimerSec = 0;
      this.outControls.throttle = 0;
      this.outControls.brake = 1;
      this.outControls.handbrake = 1;
      this.outControls.steer = 0;
      return this.outControls;
    }

    const pos = self.position;
    if (!this.hasInitialSample) {
      this.sampleIndex = this.findNearestSampleGlobal(pos.x, pos.z);
      this.hasInitialSample = true;
    } else {
      this.sampleIndex = this.findNearestSampleWindowed(this.sampleIndex, pos.x, pos.z);
    }

    const idx = this.sampleIndex;
    const p = this.profile;
    const tx = p.tanX[idx]!;
    const tz = p.tanZ[idx]!;
    const rx = p.rightX[idx]!;
    const rz = p.rightZ[idx]!;
    const latOffset = this.computeLateralOffsetAtSample(idx, pos.x, pos.z);

    const chassisForward = quatRotateVec3Into(
      self.orientation,
      VEC3_FORWARD,
      this.chassisForwardScratch,
    );
    const chassisRight = quatRotateVec3Into(
      self.orientation,
      VEC3_RIGHT,
      this.chassisRightScratch,
    );
    const forwardSpeed = self.forwardSpeedMps;
    const progressSpeed = self.linearVelocity.x * tx + self.linearVelocity.z * tz;
    const headingDotTrack = chassisForward.x * tx + chassisForward.z * tz;
    const wallHitThisTick = self.wallCollisionCount > this.prevWallCollisionCount;
    this.prevWallCollisionCount = self.wallCollisionCount;

    if (options?.finished === true) {
      this.mode = 'post-finish';
    } else if (this.mode === 'post-finish') {
      this.mode = 'driving';
    }

    // 1. Deterministic anti-stuck detection & escalating recovery state machine
    if (this.recoveryCooldownSec > 0) {
      this.recoveryCooldownSec = Math.max(0, this.recoveryCooldownSec - dt);
    }

    const n = p.sampleCount;
    const ds = p.sampleSpacingMeters;
    if (this.lastRecoverySampleIndex >= 0) {
      const forwardSamples = wrapIndex(idx - this.lastRecoverySampleIndex, n);
      if (forwardSamples >= 3 && forwardSamples < n / 2) {
        this.consecutiveRecoveries = 0;
        this.lastRecoverySampleIndex = -1;
      }
    }

    if (this.mode === 'recovering') {
      this.recoveryTimerSec -= dt;
      // Exit early if we reversed cleanly away and are mostly aligned again.
      if (this.recoveryTimerSec <= 0) {
        this.mode = options?.finished === true ? 'post-finish' : 'driving';
        this.stuckTimerSec = 0;
        this.recoveryCooldownSec = AI_RECOVERY_COOLDOWN_SECONDS;
        this.currentLaneOffsetMeters = 0;
        this.targetLaneOffsetMeters = 0;
      } else {
        // Reverse (`brake = 0.85` engages Reverse in auto mode) while steering nose toward track center.
        const targetSteer = this.recoverySteerSign * 0.85;
        this.currentSteer = this.slewSteer(this.currentSteer, targetSteer, dt, 6.0);
        this.outControls.throttle = 0;
        this.outControls.brake = 0.85;
        this.outControls.handbrake = 0;
        this.outControls.steer = this.currentSteer;
        return this.outControls;
      }
    } else if (this.mode === 'driving') {
      const activelyTurningAround =
        headingDotTrack < -0.2 &&
        Math.abs(forwardSpeed) > 1.8 &&
        Math.abs(self.angularVelocity.y) > 0.35;
      const isStalled =
        !activelyTurningAround &&
        (progressSpeed < AI_STUCK_PROGRESS_SPEED_MPS || (wallHitThisTick && forwardSpeed < 2.2));
      if (isStalled && this.recoveryCooldownSec <= 0) {
        const rate = wallHitThisTick ? 1.6 : 1.0;
        this.stuckTimerSec += dt * rate;
        if (this.stuckTimerSec >= AI_STUCK_TRIGGER_SECONDS) {
          this.mode = 'recovering';
          this.recoveryCount += 1;
          this.consecutiveRecoveries += 1;
          this.lastRecoverySampleIndex = idx;
          this.recoveryTimerSec = Math.min(
            2.4,
            AI_RECOVERY_DURATION_SECONDS + 0.35 * (this.consecutiveRecoveries - 1),
          );
          // While reversing, steer < 0 (front wheels right) swings nose LEFT; steer > 0 swings nose RIGHT.
          // If on right side of track (latOffset > 0), swing nose left -> steer = -1.
          let baseSign: number;
          if (Math.abs(latOffset) > 0.35) {
            baseSign = latOffset > 0 ? -1 : 1;
          } else {
            // Centered but pointing into a wall: swing nose toward track tangent.
            const crossToTrack = chassisForward.z * tx - chassisForward.x * tz;
            baseSign = crossToTrack >= 0 ? -1 : 1;
          }
          // Escalate steering pattern on repeated stalls at the same spot to break wall-pocket loops.
          if (this.consecutiveRecoveries >= 3 && this.consecutiveRecoveries % 3 === 0) {
            this.recoverySteerSign = -baseSign * 0.65;
          } else if (this.consecutiveRecoveries >= 2 && this.consecutiveRecoveries % 2 === 0) {
            this.recoverySteerSign = 0;
          } else {
            this.recoverySteerSign = baseSign;
          }
          this.outControls.throttle = 0;
          this.outControls.brake = 0.85;
          this.outControls.handbrake = 0;
          this.outControls.steer = this.recoverySteerSign * 0.85;
          return this.outControls;
        }
      } else {
        this.stuckTimerSec = Math.max(0, this.stuckTimerSec - dt * 1.5);
      }
    }

    // 2. Lateral collision avoidance & traffic speed capping (zero array allocations)
    const lookAheadSamples = Math.max(1, Math.round(14.0 / ds));
    const aheadIdx = wrapIndex(idx + lookAheadSamples, n);

    const minSafeLane = -Math.max(
      0,
      Math.min(p.leftRoadHalfWidth[idx]!, p.leftRoadHalfWidth[aheadIdx]!) -
        (this.halfWidthMeters + AI_WALL_MARGIN_METERS),
    );
    const maxSafeLane = Math.max(
      0,
      Math.min(p.rightRoadHalfWidth[idx]!, p.rightRoadHalfWidth[aheadIdx]!) -
        (this.halfWidthMeters + AI_WALL_MARGIN_METERS),
    );

    const isFarOffTrack =
      latOffset < -p.leftRoadHalfWidth[idx]! - 0.5 ||
      latOffset > p.rightRoadHalfWidth[idx]! + 0.5;

    let desiredLane = isFarOffTrack
      ? 0
      : clamp(
          this.mode === 'post-finish' ? maxSafeLane * 0.65 : this.preferredLaneOffsetMeters,
          minSafeLane,
          maxSafeLane,
        );
    let trafficSpeedCap = Number.POSITIVE_INFINITY;
    let closestAheadDist = Number.POSITIVE_INFINITY;

    for (let i = 0; i < nearbyCars.length; i += 1) {
      const other = nearbyCars[i]!;
      if (other.id === this.racerId) {
        continue;
      }
      const ox = other.position.x - pos.x;
      const oy = other.position.y - pos.y;
      const oz = other.position.z - pos.z;
      if (Math.abs(oy) > 4.0) {
        continue;
      }

      const dLong = ox * tx + oz * tz;
      if (dLong < -6.0 || dLong > 36.0) {
        continue;
      }
      const dLat = ox * rx + oz * rz;
      const sumHalfW = this.halfWidthMeters + other.halfWidthMeters;
      const sumHalfL = this.halfLengthMeters + other.halfLengthMeters;
      const otherLatFromCenter = latOffset + dLat;
      const otherFwdSpeed = other.linearVelocity.x * tx + other.linearVelocity.z * tz;

      // Side-by-side clearance push
      if (dLong > -(sumHalfL + 1.2) && dLong < sumHalfL + 2.5) {
        const clearance = sumHalfW + 0.95;
        if (Math.abs(dLat) < clearance) {
          // Push away from the side-by-side car strictly inside drivable road bounds.
          const pushTarget = dLat >= 0 ? otherLatFromCenter - clearance : otherLatFromCenter + clearance;
          desiredLane = clamp(pushTarget, minSafeLane, maxSafeLane);
        }
      }

      // Ahead traffic overtaking / following logic (prevents bumper-to-bumper pushing)
      if (dLong >= sumHalfL * 0.4 && dLong <= 34.0) {
        const passGap = sumHalfW + 1.15;
        const closing = Math.max(0, forwardSpeed - otherFwdSpeed);
        const otherIsSlowOrStopped = otherFwdSpeed < 4.0 || other.finished === true;

        if (Math.abs(otherLatFromCenter - desiredLane) < passGap) {
          const leftCandidate = otherLatFromCenter - passGap;
          const rightCandidate = otherLatFromCenter + passGap;
          const leftFits = leftCandidate >= minSafeLane;
          const rightFits = rightCandidate <= maxSafeLane;

          if (leftFits && rightFits) {
            const leftRoom = leftCandidate - minSafeLane;
            const rightRoom = maxSafeLane - rightCandidate;
            desiredLane = leftRoom >= rightRoom ? leftCandidate : rightCandidate;
          } else if (leftFits) {
            desiredLane = leftCandidate;
          } else if (rightFits) {
            desiredLane = rightCandidate;
          } else if (dLong < closestAheadDist) {
            // Boxed in: pick whichever edge gives maximum separation AND cap speed safely.
            desiredLane =
              Math.abs(minSafeLane - otherLatFromCenter) >= Math.abs(maxSafeLane - otherLatFromCenter)
                ? minSafeLane
                : maxSafeLane;
          }
        }

        // Always enforce longitudinal spacing when directly behind another car (even when closing ~= 0)
        // so trailing AI cars never stay locked bumper-to-bumper pushing the lead car off-line.
        if (Math.abs(dLat) < sumHalfW + 0.65) {
          const safeFollowDist = sumHalfL + 2.8 + 0.22 * Math.max(0, otherFwdSpeed);
          if (otherIsSlowOrStopped && dLong < 22.0) {
            const stopCap = Math.max(0, (dLong - sumHalfL - 2.2) * 1.1);
            trafficSpeedCap = Math.min(trafficSpeedCap, stopCap);
            closestAheadDist = Math.min(closestAheadDist, dLong);
          } else if (dLong < safeFollowDist) {
            const gapDeficit = safeFollowDist - dLong;
            const spacingCap = Math.max(0, otherFwdSpeed - 0.6 - gapDeficit * 1.15);
            trafficSpeedCap = Math.min(trafficSpeedCap, spacingCap);
            closestAheadDist = Math.min(closestAheadDist, dLong);
          } else if (closing > 0.5 && dLong < 20.0) {
            const followCap = Math.max(
              3.5,
              otherFwdSpeed - 0.5 + Math.max(0, dLong - sumHalfL - 3.2) * 0.45,
            );
            trafficSpeedCap = Math.min(trafficSpeedCap, followCap);
            closestAheadDist = Math.min(closestAheadDist, dLong);
          }
        }
      }
    }

    this.targetLaneOffsetMeters = clamp(desiredLane, minSafeLane, maxSafeLane);
    const maxLaneStep = 3.8 * dt;
    this.currentLaneOffsetMeters = clamp(
      this.targetLaneOffsetMeters,
      this.currentLaneOffsetMeters - maxLaneStep,
      this.currentLaneOffsetMeters + maxLaneStep,
    );
    this.currentLaneOffsetMeters = this.clampLaneToRoad(idx, this.currentLaneOffsetMeters);

    // 3. Pure-Pursuit Steering along E3 centerline + smooth lane offset
    const speedAbs = Math.max(0, forwardSpeed);
    const lookaheadMeters = isFarOffTrack
      ? clamp(4.5 + 0.25 * speedAbs, 4.5, 14.0)
      : clamp(6.0 + 0.42 * speedAbs, 6.0, 26.0);
    const lookSamplesFloat = lookaheadMeters / ds;
    const lookStep = Math.floor(lookSamplesFloat);
    const lookFrac = lookSamplesFloat - lookStep;
    const i0 = wrapIndex(idx + lookStep, n);
    const i1 = wrapIndex(i0 + 1, n);

    const baseX = p.posX[i0]! + (p.posX[i1]! - p.posX[i0]!) * lookFrac;
    const baseZ = p.posZ[i0]! + (p.posZ[i1]! - p.posZ[i0]!) * lookFrac;
    const tgtRx = p.rightX[i0]! + (p.rightX[i1]! - p.rightX[i0]!) * lookFrac;
    const tgtRz = p.rightZ[i0]! + (p.rightZ[i1]! - p.rightZ[i0]!) * lookFrac;
    const tgtRLen = Math.hypot(tgtRx, tgtRz);
    const unitRx = tgtRLen > 1e-6 ? tgtRx / tgtRLen : rx;
    const unitRz = tgtRLen > 1e-6 ? tgtRz / tgtRLen : rz;

    const clampedTargetLane = this.clampLaneToRoad(i0, this.currentLaneOffsetMeters);
    const targetX = baseX + unitRx * clampedTargetLane;
    const targetZ = baseZ + unitRz * clampedTargetLane;

    const toX = targetX - pos.x;
    const toZ = targetZ - pos.z;
    const localFwd = toX * chassisForward.x + toZ * chassisForward.z;
    const localRight = toX * chassisRight.x + toZ * chassisRight.z;
    const targetDist = Math.max(2.5, Math.hypot(localFwd, localRight));

    // Positive alpha = target is to the LEFT (+steer in VehicleSimulation turns LEFT).
    const alpha = Math.atan2(-localRight, Math.max(0.5, localFwd));
    let desiredWheelAngle = Math.atan2(2 * this.wheelbaseMeters * Math.sin(alpha), targetDist);

    // If pointed significantly backwards at low speed, steer firmly back toward track heading.
    if (headingDotTrack < -0.25 && speedAbs < 8.0) {
      const turnLeft = chassisForward.z * tx - chassisForward.x * tz >= 0;
      desiredWheelAngle = (turnLeft ? 1 : -1) * this.spec.maxSteerAngleRad;
    } else {
      // Gentle yaw-rate damping reduces high-speed oscillation on fast straights.
      desiredWheelAngle -= clamp(self.angularVelocity.y * 0.045, -0.08, 0.08);
    }

    const rawSteerCmd = this.invertWheelAngleToSteerInput(desiredWheelAngle, speedAbs);
    const maxSteerRate = speedAbs > 18 ? 4.8 : 6.2;
    this.currentSteer = this.slewSteer(this.currentSteer, rawSteerCmd, dt, maxSteerRate);

    // 4. Longitudinal speed target (speed profile + off-line caution + traffic cap)
    const vNow = this.speedProfile.targetSpeedMps[idx]!;
    const vNear = this.speedProfile.targetSpeedMps[wrapIndex(idx + Math.max(1, Math.round(6.0 / ds)), n)]!;
    const vMid = this.speedProfile.targetSpeedMps[wrapIndex(idx + Math.max(1, Math.round(14.0 / ds)), n)]!;
    let vGoal = Math.min(vNow, vNear, vMid);

    if (this.mode === 'post-finish') {
      vGoal = Math.min(vGoal, AI_POST_FINISH_CRUISE_SPEED_MPS);
    }

    // Slow slightly if far off centerline or misaligned so car rejoins cleanly without hitting outer walls.
    const latErr = Math.abs(latOffset - this.currentLaneOffsetMeters);
    if (latErr > 2.5) {
      vGoal *= clamp(1 - (latErr - 2.5) * 0.05, 0.65, 1.0);
    }
    if (isFarOffTrack) {
      vGoal = Math.min(vGoal, 12.0);
    }
    if (headingDotTrack < 0.7) {
      vGoal = Math.min(vGoal, 14.0);
    }
    vGoal = Math.min(vGoal, trafficSpeedCap);
    this.lastTargetSpeedMps = vGoal;

    // Body slip angle check for smooth RWD/high-power corner-exit throttle modulation.
    const rightSpeed = self.linearVelocity.x * chassisRight.x + self.linearVelocity.z * chassisRight.z;
    const bodySlipAbs = Math.abs(Math.atan2(rightSpeed, Math.max(4.0, Math.abs(forwardSpeed))));

    let throttle: number;
    let brake: number;

    // If currently in Reverse gear from a prior recovery, apply positive throttle to shift cleanly into G1.
    if (self.gear < 0) {
      throttle = 0.85;
      brake = 0;
    } else if (forwardSpeed > vGoal + 0.65) {
      const overspeed = forwardSpeed - vGoal;
      brake = clamp(overspeed / 5.5, 0.08, 1.0);
      throttle = 0;
    } else if (forwardSpeed > vGoal - 0.5) {
      // Gentle maintenance throttle near target cornering speed.
      throttle = clamp(0.32 + (vGoal - forwardSpeed) * 0.25, 0.08, 0.65);
      brake = 0;
    } else {
      const deficit = vGoal - forwardSpeed;
      throttle = clamp(0.45 + deficit / 4.0, 0.45, 1.0);
      brake = 0;
    }

    // Taper throttle smoothly under significant oversteer slip to prevent corner-exit spinouts.
    if (throttle > 0 && bodySlipAbs > 0.14) {
      const slipScale = 1 - smoothstep(0.14, 0.38, bodySlipAbs) * 0.75;
      throttle *= slipScale;
    }

    this.outControls.throttle = clamp(throttle, 0, 1);
    this.outControls.brake = clamp(brake, 0, 1);
    this.outControls.handbrake = 0;
    this.outControls.steer = clamp(this.currentSteer, -1, 1);
    return this.outControls;
  }

  public getSnapshot(): AiControllerSnapshot {
    return {
      racerId: this.racerId,
      skill: this.speedProfile.skill,
      mode: this.mode,
      sampleIndex: this.sampleIndex,
      lateralOffsetMeters: this.currentLaneOffsetMeters,
      targetLaneOffsetMeters: this.targetLaneOffsetMeters,
      targetSpeedMps: this.lastTargetSpeedMps,
      stuckTimerSec: this.stuckTimerSec,
      recoveryCount: this.recoveryCount,
    };
  }

  private clampLaneToRoad(sampleIndex: number, laneOffset: number): number {
    const margin = this.halfWidthMeters + AI_WALL_MARGIN_METERS;
    const minLane = -Math.max(0, this.profile.leftRoadHalfWidth[sampleIndex]! - margin);
    const maxLane = Math.max(0, this.profile.rightRoadHalfWidth[sampleIndex]! - margin);
    return clamp(laneOffset, minLane, maxLane);
  }

  private computeLateralOffsetAtSample(sampleIndex: number, x: number, z: number): number {
    const dx = x - this.profile.posX[sampleIndex]!;
    const dz = z - this.profile.posZ[sampleIndex]!;
    return dx * this.profile.rightX[sampleIndex]! + dz * this.profile.rightZ[sampleIndex]!;
  }

  private findNearestSampleGlobal(x: number, z: number): number {
    const n = this.profile.sampleCount;
    const px = this.profile.posX;
    const pz = this.profile.posZ;
    let bestIdx = 0;
    let bestDistSq = Number.POSITIVE_INFINITY;
    for (let i = 0; i < n; i += 1) {
      const dx = x - px[i]!;
      const dz = z - pz[i]!;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  private findNearestSampleWindowed(hintIdx: number, x: number, z: number): number {
    const n = this.profile.sampleCount;
    const px = this.profile.posX;
    const pz = this.profile.posZ;
    let bestIdx = hintIdx;
    let bestDistSq = Number.POSITIVE_INFINITY;

    const back = 10;
    const fwd = 18;
    for (let off = -back; off <= fwd; off += 1) {
      const i = wrapIndex(hintIdx + off, n);
      const dx = x - px[i]!;
      const dz = z - pz[i]!;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestIdx = i;
      }
    }

    // Fallback to global search only if car teleported or strayed > 45 m away from window.
    if (bestDistSq > 45 * 45) {
      return this.findNearestSampleGlobal(x, z);
    }
    return bestIdx;
  }

  /**
   * Inverts `VehicleSimulation`'s monotonic speed-shaped steering curve (`M11.10`) so the AI
   * achieves accurate front-wheel angles at both low-speed hairpins and high-speed sweepers.
   */
  private invertWheelAngleToSteerInput(desiredWheelAngleRad: number, forwardSpeedMps: number): number {
    const sign = desiredWheelAngleRad >= 0 ? 1 : -1;
    const absDesired = Math.abs(desiredWheelAngleRad);
    if (absDesired <= 1e-6) {
      return 0;
    }

    const speedBlend = smoothstep(3.5, 10.5, forwardSpeedMps);
    const maxPhysSteer = Math.max(0.05, this.spec.maxSteerAngleRad);
    const rawLimit = maxPhysSteer;

    const latAccelTarget = this.spec.tyres.front.peakMuAsphalt * GRAVITY_MPS2 * 1.56;
    const speedClamped = Math.max(forwardSpeedMps, 6.0);
    const alphaMarginRad = clamp(1.06 / speedClamped, 0.036, 0.078);
    const cappedLimit = Math.min(
      maxPhysSteer,
      (this.wheelbaseMeters * latAccelTarget) / (speedClamped * speedClamped) + alphaMarginRad,
    );

    const effectiveMaxAngle = rawLimit * (1 - speedBlend) + cappedLimit * speedBlend;
    const frac = clamp(absDesired / Math.max(0.03, effectiveMaxAngle), 0, 1);

    // Invert the piecewise-linear `inputSpeedScale -> 0.88` map when speed shaping is active.
    if (speedBlend > 0.5) {
      const inputSpeedScale = clamp(computeMaxSteeringForSpeed(forwardSpeedMps), 0.2, 0.95);
      const kbFullFraction = 0.88;
      const mapped =
        frac <= kbFullFraction
          ? (frac / kbFullFraction) * inputSpeedScale
          : inputSpeedScale + ((frac - kbFullFraction) / (1 - kbFullFraction)) * (1 - inputSpeedScale);
      return sign * clamp(mapped, 0, 1);
    }

    return sign * frac;
  }

  private slewSteer(current: number, target: number, dt: number, maxRatePerSec: number): number {
    if (dt <= 0) {
      return clamp(target, -1, 1);
    }
    const maxStep = maxRatePerSec * dt;
    return clamp(target, current - maxStep, current + maxStep);
  }
}
