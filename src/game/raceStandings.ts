import type { TrackModel, Vec3 } from '../formats/track';
import { type ResolveTrackCourseOptions, resolveTrackCourse } from './trackCourse';

/** Default fallback threshold (meters) beyond which local windowed search falls back to global loop search. */
export const DEFAULT_LOCAL_SNAP_FALLBACK_METERS = 45;

/** Default vertical separation tolerance (meters) preferring road-level matches at overpasses/bridges. */
export const DEFAULT_POLYLINE_VERTICAL_TOLERANCE_METERS = 8;

/** Default backward segment search window around the racer's previously tracked segment. */
export const DEFAULT_SEARCH_BACKWARD_SEGMENTS = 5;

/** Default forward segment search window around the racer's previously tracked segment. */
export const DEFAULT_SEARCH_FORWARD_SEGMENTS = 8;

export interface PolylineProjectionOptions {
  /** Previously matched segment index to restrict search and prevent crossover/hairpin jumps. */
  readonly hintSegmentIndex?: number;
  /** Number of segments behind `hintSegmentIndex` to inspect (default 5). */
  readonly backwardWindowSegments?: number;
  /** Number of segments ahead of `hintSegmentIndex` to inspect (default 8). */
  readonly forwardWindowSegments?: number;
  /** Maximum XZ distance (meters) allowed for a windowed match before falling back to global search (default 45 m). */
  readonly maxLocalSnapDistanceMeters?: number;
  /** Maximum Y elevation difference (meters) preferred over closer elevated bridge/underpass segments (default 8 m). */
  readonly verticalToleranceMeters?: number;
}

export interface PolylineProjection {
  readonly segmentIndex: number;
  readonly segmentT: number;
  /** Continuous arc-length distance along the closed loop in `[0, totalLengthMeters)`. */
  readonly lapProgressMeters: number;
  /** Signed horizontal offset from the centerline (`+` right, `-` left). */
  readonly lateralOffsetMeters: number;
  /** Unsigned horizontal XZ distance to the closest centerline point. */
  readonly distanceToCenterlineMeters: number;
  /** Closest interpolated 3D point on the centerline. */
  readonly closestPoint: Vec3;
  /** Horizontal unit forward tangent `{ x, y: 0, z }` along the matched segment. */
  readonly tangent: Vec3;
  /** True when the projection stayed inside the local window around `hintSegmentIndex`. */
  readonly usedLocalWindow: boolean;
}

export interface RaceStandingsConfig {
  /** Closed-loop centerline points (`length >= 2`). */
  readonly centerline: readonly Vec3[];
  readonly backwardWindowSegments?: number;
  readonly forwardWindowSegments?: number;
  readonly maxLocalSnapDistanceMeters?: number;
  readonly verticalToleranceMeters?: number;
}

export interface RacerStandingInput {
  readonly position: Vec3;
  readonly completedLaps: number;
  /** Whether the racer has already started Lap 1 (passed or spawned ahead of Start/Finish). Defaults to `true`. */
  readonly lapStarted?: boolean;
  readonly finished?: boolean;
  readonly finishTimeSec?: number | null;
}

export interface RacerStanding {
  readonly racerId: string;
  /** 1-based race position (`1..totalRacers`). */
  readonly position: number;
  readonly totalRacers: number;
  readonly completedLaps: number;
  /** Continuous distance along current lap in `[0, trackLengthMeters)`. */
  readonly lapProgressMeters: number;
  /** Continuous total distance covered (`completedLaps * trackLengthMeters + signedLapProgress`). */
  readonly totalProgressMeters: number;
  /** Distance behind the current race leader in meters (`0` for P1). */
  readonly gapToLeaderMeters: number;
  /** Finish time gap behind the winner in seconds once both have finished, else `null`. */
  readonly gapToLeaderSec: number | null;
  readonly finished: boolean;
  readonly finishTimeSec: number | null;
  readonly projection: PolylineProjection;
}

interface PolylineSegment {
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly bx: number;
  readonly by: number;
  readonly bz: number;
  readonly dx: number;
  readonly dz: number;
  readonly lenSqXZ: number;
  readonly len3D: number;
  readonly tx: number;
  readonly tz: number;
  readonly rx: number;
  readonly rz: number;
  readonly startDistanceMeters: number;
}

interface MutablePolylineProjection {
  segmentIndex: number;
  segmentT: number;
  lapProgressMeters: number;
  lateralOffsetMeters: number;
  distanceToCenterlineMeters: number;
  readonly closestPoint: { x: number; y: number; z: number };
  readonly tangent: { x: number; y: number; z: number };
  usedLocalWindow: boolean;
}

interface MutableRacerProgress {
  readonly racerId: string;
  readonly gridOrder: number;
  completedLaps: number;
  lapProgressMeters: number;
  totalProgressMeters: number;
  finished: boolean;
  finishTimeSec: number | null;
  readonly projection: MutablePolylineProjection;
}

function createMutableProjection(): MutablePolylineProjection {
  return {
    segmentIndex: 0,
    segmentT: 0,
    lapProgressMeters: 0,
    lateralOffsetMeters: 0,
    distanceToCenterlineMeters: 0,
    closestPoint: { x: 0, y: 0, z: 0 },
    tangent: { x: 0, y: 0, z: -1 },
    usedLocalWindow: false,
  };
}

function cloneProjection(src: PolylineProjection): PolylineProjection {
  return {
    segmentIndex: src.segmentIndex,
    segmentT: src.segmentT,
    lapProgressMeters: src.lapProgressMeters,
    lateralOffsetMeters: src.lateralOffsetMeters,
    distanceToCenterlineMeters: src.distanceToCenterlineMeters,
    closestPoint: { x: src.closestPoint.x, y: src.closestPoint.y, z: src.closestPoint.z },
    tangent: { x: src.tangent.x, y: src.tangent.y, z: src.tangent.z },
    usedLocalWindow: src.usedLocalWindow,
  };
}

function wrapMod(value: number, modulus: number): number {
  if (modulus <= 0) {
    return 0;
  }
  const rem = value % modulus;
  const wrapped = rem < 0 ? rem + modulus : rem;
  return wrapped >= modulus ? 0 : wrapped;
}

function wrapIndex(index: number, length: number): number {
  const rem = index % length;
  return rem < 0 ? rem + length : rem;
}

function deduplicatePoints(rawPoints: readonly Vec3[]): Vec3[] {
  const out: Vec3[] = [];
  for (const pt of rawPoints) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) {
      continue;
    }
    const prev = out[out.length - 1];
    if (prev !== undefined && Math.hypot(pt.x - prev.x, pt.y - prev.y, pt.z - prev.z) <= 1e-4) {
      continue;
    }
    out.push({ x: pt.x, y: pt.y, z: pt.z });
  }
  while (
    out.length >= 2 &&
    Math.hypot(
      out[out.length - 1]!.x - out[0]!.x,
      out[out.length - 1]!.y - out[0]!.y,
      out[out.length - 1]!.z - out[0]!.z,
    ) <= 1e-4
  ) {
    out.pop();
  }
  return out;
}

/**
 * Closed-loop arc-length polyline index with windowed forward-consistent XZ projection
 * and vertical elevation disambiguation for bridges/crossovers (`M10.3`).
 */
export class ClosedTrackPolyline {
  private readonly points: readonly Vec3[];
  private readonly segments: readonly PolylineSegment[];
  private readonly totalLengthMeters: number;

  public constructor(rawPoints: readonly Vec3[]) {
    const cleaned = deduplicatePoints(rawPoints);
    if (cleaned.length < 2) {
      throw new RangeError(
        `ClosedTrackPolyline requires at least 2 distinct points, got ${String(cleaned.length)}.`,
      );
    }

    const segments: PolylineSegment[] = [];
    let acc = 0;
    const n = cleaned.length;
    for (let i = 0; i < n; i += 1) {
      const a = cleaned[i]!;
      const b = cleaned[(i + 1) % n]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dz = b.z - a.z;
      const lenSqXZ = dx * dx + dz * dz;
      const lenXZ = Math.sqrt(lenSqXZ);
      const len3D = Math.hypot(dx, dy, dz);
      const tx = lenXZ > 1e-8 ? dx / lenXZ : 0;
      const tz = lenXZ > 1e-8 ? dz / lenXZ : -1;
      // Right-handed +Y up: right = cross(forward, +Y) = (-tz, 0, tx)
      const rx = -tz;
      const rz = tx;

      segments.push({
        ax: a.x,
        ay: a.y,
        az: a.z,
        bx: b.x,
        by: b.y,
        bz: b.z,
        dx,
        dz,
        lenSqXZ,
        len3D,
        tx,
        tz,
        rx,
        rz,
        startDistanceMeters: acc,
      });
      acc += len3D;
    }

    if (acc <= 1e-6) {
      throw new RangeError('ClosedTrackPolyline total length must be > 0.');
    }

    this.points = cleaned;
    this.segments = segments;
    this.totalLengthMeters = acc;
  }

  /**
   * Builds a `ClosedTrackPolyline` from a `TrackModel` (`racingLine` -> E3 `segments` -> `checkpoints`).
   */
  public static fromTrackModel(
    track: TrackModel,
    options?: ResolveTrackCourseOptions,
  ): ClosedTrackPolyline {
    const course = resolveTrackCourse(track, options);
    return new ClosedTrackPolyline(course.centerline);
  }

  public getPointCount(): number {
    return this.points.length;
  }

  public getSegmentCount(): number {
    return this.segments.length;
  }

  public getTotalLengthMeters(): number {
    return this.totalLengthMeters;
  }

  public getPoints(): readonly Vec3[] {
    return this.points;
  }

  /**
   * Zero-allocation projection of `pos` onto the closed-loop polyline, writing directly into `out`.
   */
  public projectPointInto(
    pos: Vec3,
    out: MutablePolylineProjection,
    hintSegmentIndex?: number,
    backwardWindowSegments = DEFAULT_SEARCH_BACKWARD_SEGMENTS,
    forwardWindowSegments = DEFAULT_SEARCH_FORWARD_SEGMENTS,
    maxLocalSnapDistanceMeters = DEFAULT_LOCAL_SNAP_FALLBACK_METERS,
    verticalToleranceMeters = DEFAULT_POLYLINE_VERTICAL_TOLERANCE_METERS,
  ): void {
    const n = this.segments.length;
    const maxLocalDistSq = maxLocalSnapDistanceMeters * maxLocalSnapDistanceMeters;

    if (hintSegmentIndex !== undefined && Number.isInteger(hintSegmentIndex)) {
      const hint = wrapIndex(hintSegmentIndex, n);
      const backWin = Math.min(n - 1, Math.max(1, backwardWindowSegments));
      const fwdWin = Math.min(n - 1, Math.max(1, forwardWindowSegments));
      const totalWindow = Math.min(n, backWin + fwdWin + 1);
      const startOffset = -backWin;

      let bestInVertSeg = -1;
      let bestInVertT = 0;
      let bestInVertDistSq = Number.POSITIVE_INFINITY;
      let bestAnySeg = -1;
      let bestAnyT = 0;
      let bestAnyDistSq = Number.POSITIVE_INFINITY;
      let bestAnyScore = Number.POSITIVE_INFINITY;

      for (let step = 0; step < totalWindow; step += 1) {
        const segIndex = wrapIndex(hint + startOffset + step, n);
        const seg = this.segments[segIndex]!;
        const px = pos.x - seg.ax;
        const pz = pos.z - seg.az;
        const t =
          seg.lenSqXZ > 1e-10
            ? Math.max(0, Math.min(1, (px * seg.dx + pz * seg.dz) / seg.lenSqXZ))
            : 0;

        const cx = seg.ax + seg.dx * t;
        const cy = seg.ay + (seg.by - seg.ay) * t;
        const cz = seg.az + seg.dz * t;

        const ex = pos.x - cx;
        const ez = pos.z - cz;
        const distSqXZ = ex * ex + ez * ez;
        const dy = Math.abs(pos.y - cy);

        if (dy <= verticalToleranceMeters && distSqXZ < bestInVertDistSq) {
          bestInVertSeg = segIndex;
          bestInVertT = t;
          bestInVertDistSq = distSqXZ;
        }

        const score = distSqXZ + dy * dy * 4;
        if (score < bestAnyScore) {
          bestAnySeg = segIndex;
          bestAnyT = t;
          bestAnyDistSq = distSqXZ;
          bestAnyScore = score;
        }
      }

      const hitSeg = bestInVertSeg >= 0 ? bestInVertSeg : bestAnySeg;
      const hitT = bestInVertSeg >= 0 ? bestInVertT : bestAnyT;
      const hitDistSq = bestInVertSeg >= 0 ? bestInVertDistSq : bestAnyDistSq;
      if (hitSeg >= 0 && hitDistSq <= maxLocalDistSq) {
        this.writeProjectionResult(hitSeg, hitT, pos, true, out);
        return;
      }
    }

    let bestInVertSeg = -1;
    let bestInVertT = 0;
    let bestInVertDistSq = Number.POSITIVE_INFINITY;
    let bestAnySeg = 0;
    let bestAnyT = 0;
    let bestAnyScore = Number.POSITIVE_INFINITY;

    for (let segIndex = 0; segIndex < n; segIndex += 1) {
      const seg = this.segments[segIndex]!;
      const px = pos.x - seg.ax;
      const pz = pos.z - seg.az;
      const t =
        seg.lenSqXZ > 1e-10
          ? Math.max(0, Math.min(1, (px * seg.dx + pz * seg.dz) / seg.lenSqXZ))
          : 0;

      const cx = seg.ax + seg.dx * t;
      const cy = seg.ay + (seg.by - seg.ay) * t;
      const cz = seg.az + seg.dz * t;

      const ex = pos.x - cx;
      const ez = pos.z - cz;
      const distSqXZ = ex * ex + ez * ez;
      const dy = Math.abs(pos.y - cy);

      if (dy <= verticalToleranceMeters && distSqXZ < bestInVertDistSq) {
        bestInVertSeg = segIndex;
        bestInVertT = t;
        bestInVertDistSq = distSqXZ;
      }

      const score = distSqXZ + dy * dy * 4;
      if (score < bestAnyScore) {
        bestAnySeg = segIndex;
        bestAnyT = t;
        bestAnyScore = score;
      }
    }

    const segIndex = bestInVertSeg >= 0 ? bestInVertSeg : bestAnySeg;
    const t = bestInVertSeg >= 0 ? bestInVertT : bestAnyT;
    this.writeProjectionResult(segIndex, t, pos, false, out);
  }

  /**
   * Projects world position `pos` onto the closed-loop polyline.
   * When `hintSegmentIndex` is provided, searches a local wrap-around window first to stay immune
   * to figure-8 crossovers, hairpins, and parallel pit lanes; falls back to global search if far away.
   */
  public projectPoint(
    pos: Vec3,
    options: PolylineProjectionOptions = {},
  ): PolylineProjection {
    const out = createMutableProjection();
    this.projectPointInto(
      pos,
      out,
      options.hintSegmentIndex,
      options.backwardWindowSegments ?? DEFAULT_SEARCH_BACKWARD_SEGMENTS,
      options.forwardWindowSegments ?? DEFAULT_SEARCH_FORWARD_SEGMENTS,
      options.maxLocalSnapDistanceMeters ?? DEFAULT_LOCAL_SNAP_FALLBACK_METERS,
      options.verticalToleranceMeters ?? DEFAULT_POLYLINE_VERTICAL_TOLERANCE_METERS,
    );
    return out;
  }

  private writeProjectionResult(
    segmentIndex: number,
    segmentT: number,
    pos: Vec3,
    usedLocalWindow: boolean,
    out: MutablePolylineProjection,
  ): void {
    const seg = this.segments[segmentIndex]!;
    const cx = seg.ax + seg.dx * segmentT;
    const cy = seg.ay + (seg.by - seg.ay) * segmentT;
    const cz = seg.az + seg.dz * segmentT;

    const ex = pos.x - cx;
    const ez = pos.z - cz;
    out.segmentIndex = segmentIndex;
    out.segmentT = segmentT;
    out.lapProgressMeters = wrapMod(
      seg.startDistanceMeters + segmentT * seg.len3D,
      this.totalLengthMeters,
    );
    out.lateralOffsetMeters = ex * seg.rx + ez * seg.rz;
    out.distanceToCenterlineMeters = Math.hypot(ex, ez);
    out.closestPoint.x = cx;
    out.closestPoint.y = cy;
    out.closestPoint.z = cz;
    out.tangent.x = seg.tx;
    out.tangent.y = 0;
    out.tangent.z = seg.tz;
    out.usedLocalWindow = usedLocalWindow;
  }
}

/**
 * Multi-racer continuous track progress and live standings tracker (`M10.3`).
 * Pure, DOM-free, and directly reusable by `DriveSession`, `M10.4` AI, and `M10.6` Ghost.
 */
export class RaceStandings {
  private readonly polyline: ClosedTrackPolyline;
  private readonly backwardWindowSegments: number;
  private readonly forwardWindowSegments: number;
  private readonly maxLocalSnapDistanceMeters: number;
  private readonly verticalToleranceMeters: number;
  private readonly racers = new Map<string, MutableRacerProgress>();
  private nextGridOrder = 0;

  public constructor(config: RaceStandingsConfig) {
    this.polyline = new ClosedTrackPolyline(config.centerline);
    this.backwardWindowSegments =
      config.backwardWindowSegments ?? DEFAULT_SEARCH_BACKWARD_SEGMENTS;
    this.forwardWindowSegments =
      config.forwardWindowSegments ?? DEFAULT_SEARCH_FORWARD_SEGMENTS;
    this.maxLocalSnapDistanceMeters =
      config.maxLocalSnapDistanceMeters ?? DEFAULT_LOCAL_SNAP_FALLBACK_METERS;
    this.verticalToleranceMeters =
      config.verticalToleranceMeters ?? DEFAULT_POLYLINE_VERTICAL_TOLERANCE_METERS;
  }

  public static fromTrackModel(
    track: TrackModel,
    options: Omit<RaceStandingsConfig, 'centerline'> & ResolveTrackCourseOptions = {},
  ): RaceStandings {
    const course = resolveTrackCourse(track, options);
    return new RaceStandings({
      ...options,
      centerline: course.centerline,
    });
  }

  public getPolyline(): ClosedTrackPolyline {
    return this.polyline;
  }

  public getTrackLengthMeters(): number {
    return this.polyline.getTotalLengthMeters();
  }

  /**
   * Registers (or resets) a racer on the track with global initial projection.
   */
  public registerRacer(
    racerId: string,
    initialPosition: Vec3,
    options: { readonly gridOrder?: number; readonly lapStarted?: boolean } = {},
  ): PolylineProjection {
    const existing = this.racers.get(racerId);
    const gridOrder = options.gridOrder ?? existing?.gridOrder ?? this.nextGridOrder++;
    const projection = createMutableProjection();
    this.polyline.projectPointInto(
      initialPosition,
      projection,
      undefined,
      this.backwardWindowSegments,
      this.forwardWindowSegments,
      this.maxLocalSnapDistanceMeters,
      this.verticalToleranceMeters,
    );
    const trackLen = this.polyline.getTotalLengthMeters();
    const lapStarted = options.lapStarted ?? true;
    const totalProgress = this.computeTotalProgress(
      0,
      projection.lapProgressMeters,
      lapStarted,
      trackLen,
    );

    this.racers.set(racerId, {
      racerId,
      gridOrder,
      completedLaps: 0,
      lapProgressMeters: projection.lapProgressMeters,
      totalProgressMeters: totalProgress,
      finished: false,
      finishTimeSec: null,
      projection,
    });
    return cloneProjection(projection);
  }

  public removeRacer(racerId: string): boolean {
    return this.racers.delete(racerId);
  }

  public resetRacer(
    racerId: string,
    initialPosition: Vec3,
    lapStarted = true,
  ): PolylineProjection {
    const existing = this.racers.get(racerId);
    return this.registerRacer(racerId, initialPosition, {
      ...(existing !== undefined ? { gridOrder: existing.gridOrder } : {}),
      lapStarted,
    });
  }

  /**
   * Zero-allocation in-place racer progress update for the 120 Hz fixed-step loop.
   */
  public updateRacerValues(
    racerId: string,
    position: Vec3,
    completedLapsInput: number,
    lapStarted = true,
    finished = false,
    finishTimeSecInput: number | null = null,
  ): PolylineProjection {
    const racer = this.racers.get(racerId);
    if (racer === undefined) {
      throw new RangeError(`Racer "${racerId}" is not registered in RaceStandings.`);
    }

    this.polyline.projectPointInto(
      position,
      racer.projection,
      racer.projection.segmentIndex,
      this.backwardWindowSegments,
      this.forwardWindowSegments,
      this.maxLocalSnapDistanceMeters,
      this.verticalToleranceMeters,
    );

    const trackLen = this.polyline.getTotalLengthMeters();
    const completedLaps = Math.max(0, Math.floor(completedLapsInput));
    const finishTimeSec =
      finished && finishTimeSecInput !== null && Number.isFinite(finishTimeSecInput)
        ? finishTimeSecInput
        : null;

    racer.completedLaps = completedLaps;
    racer.lapProgressMeters = racer.projection.lapProgressMeters;
    racer.finished = finished;
    racer.finishTimeSec = finishTimeSec;
    racer.totalProgressMeters = finished
      ? completedLaps * trackLen
      : this.computeTotalProgress(completedLaps, racer.projection.lapProgressMeters, lapStarted, trackLen);

    return racer.projection;
  }

  /**
   * Projects a racer's current position using its windowed segment hint and updates continuous
   * `lapProgressMeters` and `totalProgressMeters`.
   */
  public updateRacer(racerId: string, input: RacerStandingInput): PolylineProjection {
    return this.updateRacerValues(
      racerId,
      input.position,
      input.completedLaps,
      input.lapStarted ?? true,
      input.finished === true,
      input.finishTimeSec ?? null,
    );
  }

  public getRacerProjection(racerId: string): PolylineProjection {
    const racer = this.racers.get(racerId);
    if (racer === undefined) {
      throw new RangeError(`Racer "${racerId}" is not registered in RaceStandings.`);
    }
    return racer.projection;
  }

  /**
   * Computes sorted 1-based standings across all registered racers.
   * Finished racers rank strictly ahead of still-racing cars (ordered by ascending `finishTimeSec`);
   * active racers rank by descending `totalProgressMeters` with deterministic tie-breaking.
   */
  public getStandings(): readonly RacerStanding[] {
    const list = Array.from(this.racers.values());
    list.sort((a, b) => {
      if (a.finished !== b.finished) {
        return a.finished ? -1 : 1;
      }
      if (a.finished && b.finished) {
        const aTime = a.finishTimeSec ?? Number.POSITIVE_INFINITY;
        const bTime = b.finishTimeSec ?? Number.POSITIVE_INFINITY;
        if (Math.abs(aTime - bTime) > 1e-9) {
          return aTime - bTime;
        }
      }
      if (Math.abs(b.totalProgressMeters - a.totalProgressMeters) > 1e-9) {
        return b.totalProgressMeters - a.totalProgressMeters;
      }
      if (b.completedLaps !== a.completedLaps) {
        return b.completedLaps - a.completedLaps;
      }
      if (a.gridOrder !== b.gridOrder) {
        return a.gridOrder - b.gridOrder;
      }
      return a.racerId.localeCompare(b.racerId);
    });

    const totalRacers = list.length;
    const leader = list[0];
    const leaderProgress = leader?.totalProgressMeters ?? 0;
    const leaderFinishSec = leader?.finished === true ? leader.finishTimeSec : null;

    return list.map((racer, idx) => ({
      racerId: racer.racerId,
      position: idx + 1,
      totalRacers,
      completedLaps: racer.completedLaps,
      lapProgressMeters: racer.lapProgressMeters,
      totalProgressMeters: racer.totalProgressMeters,
      gapToLeaderMeters: idx === 0 ? 0 : Math.max(0, leaderProgress - racer.totalProgressMeters),
      gapToLeaderSec:
        racer.finished && racer.finishTimeSec !== null && leaderFinishSec !== null
          ? Math.max(0, racer.finishTimeSec - leaderFinishSec)
          : null,
      finished: racer.finished,
      finishTimeSec: racer.finishTimeSec,
      projection: racer.projection,
    }));
  }

  public getRacerStanding(racerId: string): RacerStanding {
    const standing = this.getStandings().find((s) => s.racerId === racerId);
    if (standing === undefined) {
      throw new RangeError(`Racer "${racerId}" is not registered in RaceStandings.`);
    }
    return standing;
  }

  private computeTotalProgress(
    completedLaps: number,
    lapProgressMeters: number,
    lapStarted: boolean,
    trackLengthMeters: number,
  ): number {
    // Racers sitting behind Start/Finish on the starting grid (lapStarted === false, completedLaps === 0)
    // map onto negative pre-start distance [-L/2, 0) so pole ranks ahead of P2..P6 and behind started cars.
    if (!lapStarted && completedLaps === 0 && lapProgressMeters > trackLengthMeters * 0.5) {
      return lapProgressMeters - trackLengthMeters;
    }
    return completedLaps * trackLengthMeters + lapProgressMeters;
  }
}
