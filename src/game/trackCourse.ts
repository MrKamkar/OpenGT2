import type { TrackModel, TrackPlane, Vec3 } from '../formats/track';

/** Default lateral gate width (meters) for derived track checkpoints (covers road + kerbs + aprons). */
export const DEFAULT_DERIVED_CHECKPOINT_WIDTH_METERS = 56;

/** Default number of ordered checkpoint gates derived when `TrackModel.checkpoints` is empty (Start/Finish + 3 sectors). */
export const DEFAULT_DERIVED_CHECKPOINT_COUNT = 4;

/** Edge length threshold (meters) classifying a single segment jump as a non-road return edge (e.g. straight-line test tracks). */
export const TRACK_JUMP_RETURN_EDGE_METERS = 200;

export type TrackCourseLineSource = 'racing-line' | 'segments' | 'checkpoints';
export type TrackCourseCheckpointSource = 'track-model' | 'derived-centerline';

export interface ResolvedTrackCourse {
  /** Ordered closed-loop centerline points in world meters (`+Y` up). */
  readonly centerline: readonly Vec3[];
  /** Cumulative 3D arc length at each point (`length = centerline.length + 1`, last entry = `totalLengthMeters`). */
  readonly cumulativeLengthsMeters: readonly number[];
  /** Total closed-loop polyline length in meters. */
  readonly totalLengthMeters: number;
  /** True when a single closing/jump edge exceeds `TRACK_JUMP_RETURN_EDGE_METERS` (e.g. straight-line test strips). */
  readonly hasJumpReturnEdge: boolean;
  /** Source used to construct `centerline`. */
  readonly lineSource: TrackCourseLineSource;
  /** Ordered checkpoint planes (`[0]` = Start/Finish, `[1..K-1]` = ordered sector gates). */
  readonly checkpoints: readonly TrackPlane[];
  /** Source used to construct `checkpoints`. */
  readonly checkpointSource: TrackCourseCheckpointSource;
}

export interface ResolveTrackCourseOptions {
  /** Number of ordered checkpoints to derive when `track.checkpoints` is empty (integer >= 2, default 4). */
  readonly derivedCheckpointCount?: number;
  /** Lateral gate width (meters) applied to derived checkpoints (default 56 m). */
  readonly derivedCheckpointWidthMeters?: number;
}

function dist3D(a: Vec3, b: Vec3): number {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
}

function normalizeHorizontal(dx: number, dz: number): Vec3 {
  const len = Math.hypot(dx, dz);
  if (len <= 1e-8) {
    return { x: 0, y: 0, z: -1 };
  }
  return { x: dx / len, y: 0, z: dz / len };
}

function deduplicateClosedPolyline(rawPoints: readonly Vec3[]): Vec3[] {
  const out: Vec3[] = [];
  for (const pt of rawPoints) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) {
      continue;
    }
    const prev = out[out.length - 1];
    if (prev !== undefined && dist3D(prev, pt) <= 1e-4) {
      continue;
    }
    out.push({ x: pt.x, y: pt.y, z: pt.z });
  }
  while (out.length >= 2 && dist3D(out[out.length - 1]!, out[0]!) <= 1e-4) {
    out.pop();
  }
  return out;
}

/**
 * Extracts the ordered segment centerline chain from `TrackModel.segments` by walking
 * the E3-verified directed `nextSegment` cycle starting at segment `0`.
 */
export function extractSegmentCenterline(track: TrackModel): Vec3[] {
  const segCount = track.segments.length;
  if (segCount < 2) {
    return [];
  }

  const visited = new Uint8Array(segCount);
  const rawPoints: Vec3[] = [];
  let cursor = 0;

  while (cursor >= 0 && cursor < segCount && visited[cursor] === 0) {
    visited[cursor] = 1;
    const seg = track.segments[cursor]!;
    rawPoints.push(seg.centerlineStart);
    const next = seg.nextSegment;
    if (next === cursor || next < 0 || next >= segCount) {
      break;
    }
    cursor = next;
  }

  return deduplicateClosedPolyline(rawPoints);
}

function buildCumulativeLengths(points: readonly Vec3[]): {
  readonly cumulative: number[];
  readonly totalLength: number;
  readonly maxEdgeLength: number;
  readonly maxEdgeIndex: number;
} {
  const n = points.length;
  const cumulative = new Array<number>(n + 1).fill(0);
  if (n < 2) {
    return { cumulative, totalLength: 0, maxEdgeLength: 0, maxEdgeIndex: -1 };
  }

  let acc = 0;
  let maxEdgeLength = 0;
  let maxEdgeIndex = 0;
  for (let i = 0; i < n; i += 1) {
    const a = points[i]!;
    const b = points[(i + 1) % n]!;
    const edgeLen = dist3D(a, b);
    if (edgeLen > maxEdgeLength) {
      maxEdgeLength = edgeLen;
      maxEdgeIndex = i;
    }
    acc += edgeLen;
    cumulative[i + 1] = acc;
  }

  return { cumulative, totalLength: acc, maxEdgeLength, maxEdgeIndex };
}

/**
 * Samples a position and horizontal unit forward tangent at arc-length distance `distanceMeters`
 * along a closed-loop polyline.
 */
export function sampleClosedPolylineAtDistance(
  points: readonly Vec3[],
  cumulativeLengths: readonly number[],
  distanceMeters: number,
): { readonly point: Vec3; readonly tangent: Vec3; readonly segmentIndex: number } {
  const n = points.length;
  const total = cumulativeLengths[n] ?? 0;
  if (n === 0 || total <= 1e-8) {
    return {
      point: points[0] ?? { x: 0, y: 0, z: 0 },
      tangent: { x: 0, y: 0, z: -1 },
      segmentIndex: 0,
    };
  }

  let s = distanceMeters % total;
  if (s < 0) {
    s += total;
  }

  // Binary search segment i where cumulative[i] <= s < cumulative[i + 1]
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if ((cumulativeLengths[mid] ?? 0) <= s) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const segStart = cumulativeLengths[lo] ?? 0;
  const segEnd = cumulativeLengths[lo + 1] ?? segStart;
  const segLen = Math.max(1e-8, segEnd - segStart);
  const t = Math.max(0, Math.min(1, (s - segStart) / segLen));

  const a = points[lo]!;
  const b = points[(lo + 1) % n]!;
  return {
    point: {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      z: a.z + (b.z - a.z) * t,
    },
    tangent: normalizeHorizontal(b.x - a.x, b.z - a.z),
    segmentIndex: lo,
  };
}

/**
 * Resolves a deterministic racing centerline and ordered checkpoint planes from a `TrackModel`.
 *
 * Precedence (zero binary guessing):
 * - Centerline: `track.racingLine` -> E3 directed `track.segments` (`nextSegment` + `centerlineStart`) -> `track.checkpoints` points.
 * - Checkpoints: `track.checkpoints` -> evenly spaced ordered planes derived along the centerline (`0%, 25%, 50%, 75%`).
 */
export function resolveTrackCourse(
  track: TrackModel,
  options: ResolveTrackCourseOptions = {},
): ResolvedTrackCourse {
  const derivedCount = options.derivedCheckpointCount ?? DEFAULT_DERIVED_CHECKPOINT_COUNT;
  if (!Number.isInteger(derivedCount) || derivedCount < 2) {
    throw new RangeError(`derivedCheckpointCount must be an integer >= 2, got ${String(derivedCount)}.`);
  }
  const derivedWidth =
    options.derivedCheckpointWidthMeters ?? DEFAULT_DERIVED_CHECKPOINT_WIDTH_METERS;
  if (!Number.isFinite(derivedWidth) || derivedWidth <= 0) {
    throw new RangeError(
      `derivedCheckpointWidthMeters must be a positive finite number, got ${String(derivedWidth)}.`,
    );
  }

  let centerline: Vec3[] = [];
  let lineSource: TrackCourseLineSource = 'segments';

  if (track.racingLine !== undefined && track.racingLine.length >= 2) {
    centerline = deduplicateClosedPolyline(track.racingLine);
    lineSource = 'racing-line';
  }
  if (centerline.length < 2 && track.segments.length >= 2) {
    centerline = extractSegmentCenterline(track);
    lineSource = 'segments';
  }
  if (centerline.length < 2 && track.checkpoints.length >= 2) {
    centerline = deduplicateClosedPolyline(track.checkpoints.map((cp) => cp.point));
    lineSource = 'checkpoints';
  }

  const { cumulative, totalLength, maxEdgeLength, maxEdgeIndex } =
    buildCumulativeLengths(centerline);
  const hasJumpReturnEdge =
    maxEdgeLength > TRACK_JUMP_RETURN_EDGE_METERS && totalLength > 0;

  let checkpoints: TrackPlane[];
  let checkpointSource: TrackCourseCheckpointSource;

  if (track.checkpoints.length >= 2) {
    checkpoints = track.checkpoints.map((cp) => ({
      point: { ...cp.point },
      normal: normalizeHorizontal(cp.normal.x, cp.normal.z),
      ...(cp.width !== undefined ? { width: cp.width } : {}),
    }));
    checkpointSource = 'track-model';
  } else if (centerline.length >= 2 && totalLength > 1e-4) {
    // On straight-line/test tracks whose closing edge jumps back > 200 m, keep derived sector gates
    // strictly inside the driven pre-jump span so every checkpoint rests on drivable road geometry.
    const drivenSpan =
      hasJumpReturnEdge && maxEdgeIndex >= 1 && maxEdgeLength > totalLength * 0.25
        ? (cumulative[maxEdgeIndex] ?? totalLength)
        : totalLength;
    const effectiveSpan = drivenSpan > 1e-4 ? drivenSpan : totalLength;

    checkpoints = [];
    for (let i = 0; i < derivedCount; i += 1) {
      const dist = (i / derivedCount) * effectiveSpan;
      const sample = sampleClosedPolylineAtDistance(centerline, cumulative, dist);
      checkpoints.push({
        point: sample.point,
        normal: sample.tangent,
        width: derivedWidth,
      });
    }
    checkpointSource = 'derived-centerline';
  } else {
    checkpoints = [];
    checkpointSource = 'derived-centerline';
  }

  return {
    centerline,
    cumulativeLengthsMeters: cumulative,
    totalLengthMeters: totalLength,
    hasJumpReturnEdge,
    lineSource,
    checkpoints,
    checkpointSource,
  };
}
