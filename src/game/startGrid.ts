import {
  type CollisionIndex,
  type PhysicsVec3,
  VEC3_UP,
  clamp,
  quatFromAxisAngle,
} from '../physics';
import type { AiTrackProfile } from './aiController';
import { type ResolvedTrackCourse, sampleClosedPolylineAtDistance } from './trackCourse';

/** Default longitudinal distance (m) behind Start/Finish (`CP0`) for Pole Position (P1). */
export const DEFAULT_GRID_FIRST_ROW_BEHIND_METERS = 6.5;

/** Default longitudinal spacing (m) between consecutive 2-car rows (e.g. P1->P3). */
export const DEFAULT_GRID_ROW_SPACING_METERS = 9.0;

/** Default longitudinal stagger (m) between left and right columns within a row (e.g. P1->P2). */
export const DEFAULT_GRID_COLUMN_STAGGER_METERS = 4.0;

/** Default lateral offset (m) from centerline for each column of a 2-wide standing grid. */
export const DEFAULT_GRID_LATERAL_OFFSET_METERS = 2.15;

/** Minimum total drivable road width (m) required to place two cars side-by-side in a staggered 2×N grid. */
const MIN_TWO_WIDE_ROAD_WIDTH_METERS = 6.6;

/** Safety clearance (m) between car center and probed road/wall boundary on the standing grid. */
const GRID_WALL_CLEARANCE_METERS = 1.55;

export interface RaceGridSlotPose {
  readonly slotIndex: number;
  readonly position: PhysicsVec3;
  readonly yawRad: number;
  readonly distanceBehindStartMeters: number;
  readonly lateralOffsetMeters: number;
}

export interface BuildRaceStartGridOptions {
  /** Number of grid slots to build (default `6`). */
  readonly slotCount?: number;
  /** Per-slot center-of-mass height (m) so each car's tyres rest flush on the road surface. */
  readonly comHeightsMeters?: readonly number[];
  readonly defaultComHeightMeters?: number;
  readonly firstRowBehindMeters?: number;
  readonly rowSpacingMeters?: number;
  readonly columnStaggerMeters?: number;
  readonly lateralOffsetMeters?: number;
}

function wrapMod(value: number, mod: number): number {
  const r = value % mod;
  return r < 0 ? r + mod : r;
}

const ZERO_VEC: PhysicsVec3 = Object.freeze({ x: 0, y: 0, z: 0 });
const GRID_CHECK_HALF_EXTENTS: PhysicsVec3 = Object.freeze({ x: 1.0, y: 0.65, z: 2.35 });

/**
 * Deterministically builds a staggered `2×3` (or `2×N`) standing start grid behind `CP0`
 * on the verified E3 road surface (`ResolvedTrackCourse` + `AiTrackProfile` + `CollisionIndex`).
 * Automatically narrows to safe single-file spacing on unusually narrow circuits so cars
 * never spawn overlapping each other or embedded in `subBlock98` track walls.
 */
export function buildRaceStartGrid(
  course: ResolvedTrackCourse,
  profile: AiTrackProfile,
  collisionIndex: CollisionIndex,
  options: BuildRaceStartGridOptions = {},
): readonly RaceGridSlotPose[] {
  const slotCount = Math.max(1, Math.floor(options.slotCount ?? 6));
  const defaultComH = options.defaultComHeightMeters ?? 0.48;
  const firstBehind = options.firstRowBehindMeters ?? DEFAULT_GRID_FIRST_ROW_BEHIND_METERS;
  const rowSpacing = options.rowSpacingMeters ?? DEFAULT_GRID_ROW_SPACING_METERS;
  const colStagger = options.columnStaggerMeters ?? DEFAULT_GRID_COLUMN_STAGGER_METERS;
  const targetLat = options.lateralOffsetMeters ?? DEFAULT_GRID_LATERAL_OFFSET_METERS;

  const totalLen = course.totalLengthMeters;
  const nSamples = profile.sampleCount;
  const ds = profile.sampleSpacingMeters;
  const out: RaceGridSlotPose[] = [];

  // Pre-check minimum road width across the grid zone to decide 2-wide vs single-file cleanly.
  let minZoneWidth = Number.POSITIVE_INFINITY;
  const maxCheckDist = firstBehind + Math.ceil(slotCount / 2) * rowSpacing + colStagger;
  for (let d = firstBehind; d <= maxCheckDist; d += ds) {
    const s = wrapMod(totalLen - d, totalLen);
    const si = Math.min(nSamples - 1, Math.floor(s / ds));
    const w = profile.leftRoadHalfWidth[si]! + profile.rightRoadHalfWidth[si]!;
    if (w < minZoneWidth) {
      minZoneWidth = w;
    }
  }
  const useTwoWide = minZoneWidth >= MIN_TWO_WIDE_ROAD_WIDTH_METERS;

  for (let slot = 0; slot < slotCount; slot += 1) {
    const row = Math.floor(slot / 2);
    const col = slot % 2; // 0 = left (-right), 1 = right (+right)
    const distBehind = useTwoWide
      ? firstBehind + row * rowSpacing + col * colStagger
      : firstBehind + slot * rowSpacing;

    const s = wrapMod(totalLen - distBehind, totalLen);
    const sampled = sampleClosedPolylineAtDistance(
      course.centerline,
      course.cumulativeLengthsMeters,
      s,
    );
    const tx = sampled.tangent.x;
    const tz = sampled.tangent.z;
    // Right-handed +Y up: right = cross(forward, +Y) = (-tz, 0, tx)
    const rx = -tz;
    const rz = tx;

    const si = Math.min(nSamples - 1, Math.floor(s / ds));
    const leftW = profile.leftRoadHalfWidth[si]!;
    const rightW = profile.rightRoadHalfWidth[si]!;
    const minLat = -Math.max(0, leftW - GRID_WALL_CLEARANCE_METERS);
    const maxLat = Math.max(0, rightW - GRID_WALL_CLEARANCE_METERS);

    let latOffset: number;
    if (useTwoWide) {
      const sideSign = col === 0 ? -1 : 1;
      latOffset = clamp(sideSign * targetLat, minLat, maxLat);
    } else {
      latOffset = clamp((rightW - leftW) * 0.25, minLat, maxLat);
    }

    let wx = sampled.point.x + rx * latOffset;
    let wz = sampled.point.z + rz * latOffset;
    const yawRad = Math.atan2(-tx, -tz);
    const comH = options.comHeightsMeters?.[slot] ?? defaultComH;

    // Ground raycast onto E3 CollisionMesh (fallback to centerline sample if offset misses ground)
    let hit = collisionIndex.raycastWheelDown(
      { x: wx, y: sampled.point.y + 5.0, z: wz },
      { x: 0, y: -1, z: 0 },
      16.0,
    );
    if (hit === null || hit.normal.y < 0.65) {
      latOffset = 0;
      wx = sampled.point.x;
      wz = sampled.point.z;
      hit = collisionIndex.raycastWheelDown(
        { x: wx, y: sampled.point.y + 5.0, z: wz },
        { x: 0, y: -1, z: 0 },
        16.0,
      );
    }

    const baseY = hit !== null ? hit.point.y : sampled.point.y;
    let wy = baseY + comH + 0.04;

    // Verify barrier clearance and nudge inward if a curved barrier pinches the slot
    const orientation = quatFromAxisAngle(VEC3_UP, yawRad);
    const wallCheck = collisionIndex.resolveChassisWallCollisions({
      position: { x: wx, y: wy, z: wz },
      orientation,
      linearVelocity: ZERO_VEC,
      angularVelocity: ZERO_VEC,
      halfExtents: GRID_CHECK_HALF_EXTENTS,
      massKg: 1200,
      inertiaY: 2000,
    });
    if (wallCheck.collided) {
      wx += wallCheck.positionCorrection.x;
      wz += wallCheck.positionCorrection.z;
      const reHit = collisionIndex.raycastWheelDown(
        { x: wx, y: baseY + 4.0, z: wz },
        { x: 0, y: -1, z: 0 },
        12.0,
      );
      if (reHit !== null && reHit.normal.y >= 0.65) {
        wy = reHit.point.y + comH + 0.04;
      }
    }

    out.push({
      slotIndex: slot,
      position: { x: wx, y: wy, z: wz },
      yawRad,
      distanceBehindStartMeters: distBehind,
      lateralOffsetMeters: latOffset,
    });
  }

  return out;
}
