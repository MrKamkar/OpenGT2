import type { TrackModel, TrackPlane, Vec3 } from '../formats/track';
import {
  DEFAULT_DERIVED_CHECKPOINT_WIDTH_METERS,
  type ResolveTrackCourseOptions,
  resolveTrackCourse,
} from './trackCourse';

export const DEFAULT_CHECKPOINT_VERTICAL_TOLERANCE_METERS = 12;
export const DEFAULT_WRONG_WAY_SPEED_THRESHOLD_MPS = 2.0;
export const DEFAULT_WRONG_WAY_HOLD_SECONDS = 0.45;
export const DEFAULT_START_BEHIND_TOLERANCE_METERS = 80;

export interface LapTrackerConfig {
  /** Ordered checkpoint planes (`[0]` = Start/Finish, `[1..K-1]` = ordered sector checkpoints; length >= 2). */
  readonly checkpoints: readonly TrackPlane[];
  /** Optional target lap count; when set, racers mark `finished = true` upon completing `targetLaps`. */
  readonly targetLaps?: number | null;
  /** Default lateral gate width (meters) when a `TrackPlane` omits `width` (default 56 m). */
  readonly defaultGateWidthMeters?: number;
  /** Maximum vertical distance (meters) from a plane point for a crossing to count (default 12 m). */
  readonly maxVerticalGateOffsetMeters?: number;
  /** Backward speed along track tangent (m/s) required to accumulate wrong-way hysteresis (default 2.0 m/s). */
  readonly wrongWaySpeedThresholdMps?: number;
  /** Continuous duration (s) driving backward before `wrongWay` activates (default 0.45 s). */
  readonly wrongWayHoldSeconds?: number;
  /** Distance behind Start/Finish (`CP0`) considered the standing-start grid zone (default 80 m). */
  readonly startBehindFinishToleranceMeters?: number;
}

export interface RacerLapUpdateInput {
  /** Current world position of the racer in meters (`+Y` up). */
  readonly position: Vec3;
  /** Optional previous world position; defaults to the racer's previous recorded position. */
  readonly prevPosition?: Vec3;
  /** Optional horizontal unit heading of the vehicle (used to clear wrong-way at standstill). */
  readonly forwardDir?: Vec3;
  /** Optional unit horizontal forward tangent of the track at the racer's current position. */
  readonly trackForwardDir?: Vec3;
}

export type LapTrackerEvent =
  | { readonly kind: 'lap-armed'; readonly racerId: string; readonly checkpointIndex: 0 }
  | {
      readonly kind: 'checkpoint-cleared';
      readonly racerId: string;
      readonly checkpointIndex: number;
      readonly clearedCount: number;
      readonly totalRequired: number;
    }
  | {
      readonly kind: 'lap-completed';
      readonly racerId: string;
      readonly completedLaps: number;
      readonly lapTimeSec: number;
      readonly totalRaceTimeSec: number;
      readonly finished: boolean;
    }
  | {
      readonly kind: 'shortcut-detected';
      readonly racerId: string;
      readonly checkpointIndex: number;
      readonly expectedCheckpointIndex: number;
    };

export interface RacerLapSnapshot {
  readonly racerId: string;
  /** 1-based current lap index (capped at `targetLaps` once finished when `targetLaps` is set). */
  readonly currentLap: number;
  /** Number of valid completed laps (`0, 1, 2, ...`). */
  readonly completedLaps: number;
  /** Elapsed time on the current in-progress lap in seconds. */
  readonly currentLapTimeSec: number;
  /** Duration of the most recently completed valid lap, or `null` before Lap 1 finishes. */
  readonly lastLapTimeSec: number | null;
  /** Fastest valid completed lap duration, or `null` before Lap 1 finishes. */
  readonly bestLapTimeSec: number | null;
  /** Total elapsed race time for this racer (frozen at `finishTimeSec` once finished). */
  readonly totalRaceTimeSec: number;
  /** All valid completed lap durations in order. */
  readonly lapTimesSec: readonly number[];
  /** Next required checkpoint index in `[1, checkpoints.length]` (`=== checkpoints.length` means ready to cross Start/Finish). */
  readonly nextCheckpointIndex: number;
  /** Count of intermediate sector checkpoints cleared on the current lap (`0 .. checkpoints.length - 1`). */
  readonly clearedCheckpoints: number;
  /** Total number of intermediate sector checkpoints required per lap (`checkpoints.length - 1`). */
  readonly requiredCheckpoints: number;
  /** True when the racer has crossed Start/Finish or started ahead of it and is actively on a timed lap. */
  readonly lapStarted: boolean;
  /** True when the current lap has missed a checkpoint or triggered a shortcut and cannot count. */
  readonly currentLapInvalid: boolean;
  /** Cumulative number of detected shortcuts / out-of-order crossings. */
  readonly shortcutCount: number;
  /** True when the racer is persistently moving opposite the track direction. */
  readonly wrongWay: boolean;
  /** True once `targetLaps` valid laps have been completed. */
  readonly finished: boolean;
  /** Exact interpolated finish time in seconds, or `null` if still racing. */
  readonly finishTimeSec: number | null;
}

interface NormalizedPlane {
  readonly point: Vec3;
  readonly nx: number;
  readonly nz: number;
  readonly rx: number;
  readonly rz: number;
  readonly halfWidth: number;
}

interface MutableVec3 {
  x: number;
  y: number;
  z: number;
}

interface MutableRacerLapState {
  readonly racerId: string;
  readonly lastPosition: MutableVec3;
  completedLaps: number;
  currentLapTimeSec: number;
  lastLapTimeSec: number | null;
  bestLapTimeSec: number | null;
  totalRaceTimeSec: number;
  lapTimesSec: number[];
  nextCheckpointIndex: number;
  lapStarted: boolean;
  currentLapInvalid: boolean;
  shortcutCount: number;
  wrongWay: boolean;
  wrongWayTimerSec: number;
  finished: boolean;
  finishTimeSec: number | null;
}

interface MutablePlaneCrossingHit {
  checkpointIndex: number;
  t: number;
}

export interface MutableRacerLapMeta {
  completedLaps: number;
  lapStarted: boolean;
  finished: boolean;
  finishTimeSec: number | null;
}

const EMPTY_LAP_EVENTS: readonly LapTrackerEvent[] = Object.freeze([]);

function normalizePlane(plane: TrackPlane, defaultWidth: number): NormalizedPlane {
  const len = Math.hypot(plane.normal.x, plane.normal.z);
  if (!Number.isFinite(len) || len <= 1e-8) {
    throw new RangeError('Checkpoint plane normal must have non-zero horizontal length.');
  }
  const nx = plane.normal.x / len;
  const nz = plane.normal.z / len;
  // Right-handed +Y up: cross(N, +Y) = (-nz, 0, nx)
  const rx = -nz;
  const rz = nx;
  const width = plane.width ?? defaultWidth;
  if (Number.isNaN(width) || width <= 0) {
    throw new RangeError(`Checkpoint plane width must be > 0, got ${String(width)}.`);
  }
  return {
    point: { x: plane.point.x, y: plane.point.y, z: plane.point.z },
    nx,
    nz,
    rx,
    rz,
    halfWidth: width * 0.5,
  };
}

function signedHorizontalDistance(pos: Vec3, plane: NormalizedPlane): number {
  return (pos.x - plane.point.x) * plane.nx + (pos.z - plane.point.z) * plane.nz;
}

function lateralHorizontalDistance(pos: Vec3, plane: NormalizedPlane): number {
  return Math.abs((pos.x - plane.point.x) * plane.rx + (pos.z - plane.point.z) * plane.rz);
}

/**
 * Tests whether the directed segment `prev -> curr` crosses `plane` strictly in the forward
 * direction (`prev` strictly behind `< 0`, `curr` on or ahead `>= 0`) within lateral & vertical bounds.
 * Returns the exact interpolation fraction `t` in `(0, 1]`, or `null` if no valid crossing occurred.
 */
function testDirectedPlaneCrossing(
  prev: Vec3,
  curr: Vec3,
  plane: NormalizedPlane,
  maxVerticalOffset: number,
): number | null {
  const dPrev = signedHorizontalDistance(prev, plane);
  const dCurr = signedHorizontalDistance(curr, plane);
  if (!(dPrev < 0 && dCurr >= 0)) {
    return null;
  }

  const denom = dCurr - dPrev;
  if (denom <= 1e-12) {
    return null;
  }
  const t = Math.max(0, Math.min(1, -dPrev / denom));

  const ix = prev.x + (curr.x - prev.x) * t;
  const iy = prev.y + (curr.y - prev.y) * t;
  const iz = prev.z + (curr.z - prev.z) * t;

  if (Math.abs(iy - plane.point.y) > maxVerticalOffset) {
    return null;
  }
  const lateral = Math.abs((ix - plane.point.x) * plane.rx + (iz - plane.point.z) * plane.rz);
  if (lateral > plane.halfWidth) {
    return null;
  }
  return t;
}

/**
 * Multi-racer ordered checkpoint, shortcut, wrong-way, and lap timer (`M10.2`).
 * Pure, DOM-free, and driven exclusively by deterministic fixed-step `dt`.
 */
export class LapTracker {
  private readonly planes: readonly NormalizedPlane[];
  private readonly targetLaps: number | null;
  private readonly maxVerticalOffset: number;
  private readonly wrongWaySpeedThresholdMps: number;
  private readonly wrongWayHoldSeconds: number;
  private readonly startBehindToleranceMeters: number;
  private readonly racers = new Map<string, MutableRacerLapState>();
  // Pre-allocated crossing scratch pool eliminating per-tick allocations across 6 cars at 120 Hz.
  private readonly hitsScratch: MutablePlaneCrossingHit[];

  public constructor(config: LapTrackerConfig) {
    if (config.checkpoints.length < 2) {
      throw new RangeError(
        `LapTracker requires at least 2 ordered checkpoints (Start/Finish + >= 1 sector), got ${String(config.checkpoints.length)}.`,
      );
    }
    if (
      config.targetLaps !== undefined &&
      config.targetLaps !== null &&
      (!Number.isInteger(config.targetLaps) || config.targetLaps < 1)
    ) {
      throw new RangeError(
        `targetLaps must be null/undefined or an integer >= 1, got ${String(config.targetLaps)}.`,
      );
    }

    const defaultWidth = config.defaultGateWidthMeters ?? DEFAULT_DERIVED_CHECKPOINT_WIDTH_METERS;
    this.planes = config.checkpoints.map((cp) => normalizePlane(cp, defaultWidth));
    this.targetLaps = config.targetLaps ?? null;
    this.maxVerticalOffset =
      config.maxVerticalGateOffsetMeters ?? DEFAULT_CHECKPOINT_VERTICAL_TOLERANCE_METERS;
    this.wrongWaySpeedThresholdMps =
      config.wrongWaySpeedThresholdMps ?? DEFAULT_WRONG_WAY_SPEED_THRESHOLD_MPS;
    this.wrongWayHoldSeconds = config.wrongWayHoldSeconds ?? DEFAULT_WRONG_WAY_HOLD_SECONDS;
    this.startBehindToleranceMeters =
      config.startBehindFinishToleranceMeters ?? DEFAULT_START_BEHIND_TOLERANCE_METERS;
    this.hitsScratch = new Array<MutablePlaneCrossingHit>(this.planes.length);
    for (let i = 0; i < this.planes.length; i += 1) {
      this.hitsScratch[i] = { checkpointIndex: 0, t: 0 };
    }
  }

  /**
   * Builds a `LapTracker` directly from a `TrackModel`, using `track.checkpoints` if populated
   * or deterministically derived ordered checkpoints along the E3 segment centerline.
   */
  public static fromTrackModel(
    track: TrackModel,
    options: Omit<LapTrackerConfig, 'checkpoints'> & ResolveTrackCourseOptions = {},
  ): LapTracker {
    const course = resolveTrackCourse(track, options);
    return new LapTracker({
      ...options,
      checkpoints: course.checkpoints,
    });
  }

  public getCheckpointCount(): number {
    return this.planes.length;
  }

  public getTargetLaps(): number | null {
    return this.targetLaps;
  }

  /**
   * Registers (or resets) a racer at `initialPosition`.
   * Racers spawned in the grid zone immediately behind Start/Finish (`[-startBehindTolerance, 0)`)
   * or explicitly marked `startBehindFinish: true` start with `lapStarted = false` so their initial
   * launch across `CP0` arms Lap 1 cleanly (even when the grid sits on a curved approach to `CP0`).
   */
  public registerRacer(
    racerId: string,
    initialPosition: Vec3,
    options: { readonly startBehindFinish?: boolean } = {},
  ): RacerLapSnapshot {
    const startPlane = this.planes[0]!;
    const d0 = signedHorizontalDistance(initialPosition, startPlane);
    const lat0 = lateralHorizontalDistance(initialPosition, startPlane);
    const vert0 = Math.abs(initialPosition.y - startPlane.point.y);
    const inBehindStartGrid =
      options.startBehindFinish === true ||
      (d0 < 0 &&
        d0 >= -this.startBehindToleranceMeters &&
        lat0 <= startPlane.halfWidth &&
        vert0 <= this.maxVerticalOffset);

    const state: MutableRacerLapState = {
      racerId,
      lastPosition: { x: initialPosition.x, y: initialPosition.y, z: initialPosition.z },
      completedLaps: 0,
      currentLapTimeSec: 0,
      lastLapTimeSec: null,
      bestLapTimeSec: null,
      totalRaceTimeSec: 0,
      lapTimesSec: [],
      nextCheckpointIndex: 1,
      lapStarted: !inBehindStartGrid,
      currentLapInvalid: false,
      shortcutCount: 0,
      wrongWay: false,
      wrongWayTimerSec: 0,
      finished: false,
      finishTimeSec: null,
    };
    this.racers.set(racerId, state);
    return this.toSnapshot(state);
  }

  public removeRacer(racerId: string): boolean {
    return this.racers.delete(racerId);
  }

  public hasRacer(racerId: string): boolean {
    return this.racers.has(racerId);
  }

  /** Zero-allocation finish check for 120 Hz AI & standings hot loops. */
  public isRacerFinished(racerId: string): boolean {
    return this.racers.get(racerId)?.finished === true;
  }

  /** Copies core lap progress fields into a reusable scratch object without allocating a snapshot. */
  public fillRacerProgressMeta(racerId: string, out: MutableRacerLapMeta): boolean {
    const racer = this.racers.get(racerId);
    if (racer === undefined) {
      return false;
    }
    out.completedLaps = racer.completedLaps;
    out.lapStarted = racer.lapStarted;
    out.finished = racer.finished;
    out.finishTimeSec = racer.finishTimeSec;
    return true;
  }

  /**
   * Resets a single racer cleanly to `initialPosition` (identical to `registerRacer`).
   */
  public resetRacer(
    racerId: string,
    initialPosition: Vec3,
    options: { readonly startBehindFinish?: boolean } = {},
  ): RacerLapSnapshot {
    return this.registerRacer(racerId, initialPosition, options);
  }

  /**
   * Resets all registered racers back to their supplied initial positions (or their current lastPosition if omitted).
   */
  public resetAll(initialPositions?: ReadonlyMap<string, Vec3>): void {
    for (const [racerId, racer] of this.racers) {
      const pos = initialPositions?.get(racerId) ?? racer.lastPosition;
      this.registerRacer(racerId, pos);
    }
  }

  /**
   * Advances timing, directed checkpoint crossing detection, shortcut validation, and
   * wrong-way state for a single racer over fixed step `dtSeconds`.
   */
  public updateRacer(
    racerId: string,
    input: RacerLapUpdateInput,
    dtSeconds: number,
  ): readonly LapTrackerEvent[] {
    const racer = this.racers.get(racerId);
    if (racer === undefined) {
      throw new RangeError(`Racer "${racerId}" is not registered in LapTracker.`);
    }

    const currPos = input.position;
    const prevPos = input.prevPosition ?? racer.lastPosition;
    if (!Number.isFinite(dtSeconds) || dtSeconds <= 0) {
      racer.lastPosition.x = currPos.x;
      racer.lastPosition.y = currPos.y;
      racer.lastPosition.z = currPos.z;
      return EMPTY_LAP_EVENTS;
    }

    if (racer.finished) {
      racer.lastPosition.x = currPos.x;
      racer.lastPosition.y = currPos.y;
      racer.lastPosition.z = currPos.z;
      racer.wrongWay = false;
      racer.wrongWayTimerSec = 0;
      return EMPTY_LAP_EVENTS;
    }

    const lapTimeStart = racer.currentLapTimeSec;
    const totalTimeStart = racer.totalRaceTimeSec;
    let events: LapTrackerEvent[] | null = null;

    // 1. Collect all forward crossings during prevPos -> currPos into scratch pool (zero alloc on steady ticks).
    let hitCount = 0;
    for (let idx = 0; idx < this.planes.length; idx += 1) {
      const t = testDirectedPlaneCrossing(prevPos, currPos, this.planes[idx]!, this.maxVerticalOffset);
      if (t !== null) {
        const slot = this.hitsScratch[hitCount]!;
        slot.checkpointIndex = idx;
        slot.t = t;
        hitCount += 1;
      }
    }
    // Insertion sort on tiny hitCount (typically 0 or 1, rarely 2) avoids allocating comparators/arrays.
    for (let i = 1; i < hitCount; i += 1) {
      const curIdx = this.hitsScratch[i]!.checkpointIndex;
      const curT = this.hitsScratch[i]!.t;
      let j = i - 1;
      while (j >= 0 && this.hitsScratch[j]!.t > curT) {
        this.hitsScratch[j + 1]!.checkpointIndex = this.hitsScratch[j]!.checkpointIndex;
        this.hitsScratch[j + 1]!.t = this.hitsScratch[j]!.t;
        j -= 1;
      }
      this.hitsScratch[j + 1]!.checkpointIndex = curIdx;
      this.hitsScratch[j + 1]!.t = curT;
    }

    let lapCompletedInStep = false;
    let lastLapResetFrac = 0;

    for (let h = 0; h < hitCount; h += 1) {
      if (racer.finished) {
        break;
      }

      const hit = this.hitsScratch[h]!;
      const cpIdx = hit.checkpointIndex;
      const crossTotalTime = totalTimeStart + hit.t * dtSeconds;
      const crossLapTime = lapCompletedInStep
        ? (hit.t - lastLapResetFrac) * dtSeconds
        : lapTimeStart + hit.t * dtSeconds;

      if (cpIdx === 0) {
        if (!racer.lapStarted) {
          racer.lapStarted = true;
          racer.nextCheckpointIndex = 1;
          events ??= [];
          events.push({ kind: 'lap-armed', racerId, checkpointIndex: 0 });
        } else if (racer.nextCheckpointIndex >= this.planes.length && !racer.currentLapInvalid) {
          racer.completedLaps += 1;
          racer.lapTimesSec.push(crossLapTime);
          racer.lastLapTimeSec = crossLapTime;
          racer.bestLapTimeSec =
            racer.bestLapTimeSec === null
              ? crossLapTime
              : Math.min(racer.bestLapTimeSec, crossLapTime);
          racer.nextCheckpointIndex = 1;
          racer.currentLapInvalid = false;

          const didFinish = this.targetLaps !== null && racer.completedLaps >= this.targetLaps;
          if (didFinish) {
            racer.finished = true;
            racer.finishTimeSec = crossTotalTime;
            racer.totalRaceTimeSec = crossTotalTime;
            racer.currentLapTimeSec = 0;
          } else {
            lapCompletedInStep = true;
            lastLapResetFrac = hit.t;
          }

          events ??= [];
          events.push({
            kind: 'lap-completed',
            racerId,
            completedLaps: racer.completedLaps,
            lapTimeSec: crossLapTime,
            totalRaceTimeSec: crossTotalTime,
            finished: didFinish,
          });
        } else {
          // Crossed Start/Finish without clearing every required ordered checkpoint: shortcut/invalid lap.
          const expected = racer.nextCheckpointIndex;
          racer.currentLapInvalid = true;
          racer.shortcutCount += 1;
          racer.nextCheckpointIndex = 1;
          events ??= [];
          events.push({
            kind: 'shortcut-detected',
            racerId,
            checkpointIndex: 0,
            expectedCheckpointIndex: expected,
          });
        }
      } else if (cpIdx === racer.nextCheckpointIndex) {
        racer.lapStarted = true;
        if (cpIdx === 1 && racer.currentLapInvalid) {
          racer.currentLapInvalid = false;
        }
        racer.nextCheckpointIndex += 1;
        events ??= [];
        events.push({
          kind: 'checkpoint-cleared',
          racerId,
          checkpointIndex: cpIdx,
          clearedCount: racer.nextCheckpointIndex - 1,
          totalRequired: this.planes.length - 1,
        });
      } else if (cpIdx > racer.nextCheckpointIndex) {
        // Skipped at least one intermediate checkpoint!
        const expected = racer.nextCheckpointIndex;
        racer.currentLapInvalid = true;
        racer.shortcutCount += 1;
        events ??= [];
        events.push({
          kind: 'shortcut-detected',
          racerId,
          checkpointIndex: cpIdx,
          expectedCheckpointIndex: expected,
        });
      }
      // cpIdx < racer.nextCheckpointIndex: re-crossing an already cleared earlier gate is ignored.
    }

    // 2. Advance elapsed timers when still racing.
    if (!racer.finished) {
      racer.totalRaceTimeSec = totalTimeStart + dtSeconds;
      if (lapCompletedInStep) {
        racer.currentLapTimeSec = Math.max(0, (1 - lastLapResetFrac) * dtSeconds);
      } else {
        racer.currentLapTimeSec = lapTimeStart + dtSeconds;
      }

      // 3. Update wrong-way detection using supplied track tangent or nearest checkpoint normal.
      this.updateWrongWay(racer, prevPos, currPos, input.forwardDir, input.trackForwardDir, dtSeconds);
    } else {
      racer.wrongWay = false;
      racer.wrongWayTimerSec = 0;
    }

    racer.lastPosition.x = currPos.x;
    racer.lastPosition.y = currPos.y;
    racer.lastPosition.z = currPos.z;
    return events ?? EMPTY_LAP_EVENTS;
  }

  public getRacerSnapshot(racerId: string): RacerLapSnapshot {
    const racer = this.racers.get(racerId);
    if (racer === undefined) {
      throw new RangeError(`Racer "${racerId}" is not registered in LapTracker.`);
    }
    return this.toSnapshot(racer);
  }

  public getAllSnapshots(): readonly RacerLapSnapshot[] {
    const out: RacerLapSnapshot[] = [];
    for (const racer of this.racers.values()) {
      out.push(this.toSnapshot(racer));
    }
    return out;
  }

  private updateWrongWay(
    racer: MutableRacerLapState,
    prevPos: Vec3,
    currPos: Vec3,
    vehicleForwardDir: Vec3 | undefined,
    trackForwardDir: Vec3 | undefined,
    dtSeconds: number,
  ): void {
    let refX = 0;
    let refZ = -1;

    if (trackForwardDir !== undefined) {
      const len = Math.hypot(trackForwardDir.x, trackForwardDir.z);
      if (len > 1e-6) {
        refX = trackForwardDir.x / len;
        refZ = trackForwardDir.z / len;
      }
    } else {
      // Fallback: nearest checkpoint plane normal to currPos.
      let bestDistSq = Infinity;
      for (const plane of this.planes) {
        const dx = currPos.x - plane.point.x;
        const dz = currPos.z - plane.point.z;
        const distSq = dx * dx + dz * dz;
        if (distSq < bestDistSq) {
          bestDistSq = distSq;
          refX = plane.nx;
          refZ = plane.nz;
        }
      }
    }

    const vx = (currPos.x - prevPos.x) / dtSeconds;
    const vz = (currPos.z - prevPos.z) / dtSeconds;
    const alongSpeed = vx * refX + vz * refZ;

    if (alongSpeed < -this.wrongWaySpeedThresholdMps) {
      racer.wrongWayTimerSec += dtSeconds;
      if (racer.wrongWayTimerSec >= this.wrongWayHoldSeconds) {
        racer.wrongWay = true;
      }
    } else if (alongSpeed > 1.0) {
      racer.wrongWayTimerSec = 0;
      racer.wrongWay = false;
    } else {
      if (vehicleForwardDir !== undefined) {
        const hLen = Math.hypot(vehicleForwardDir.x, vehicleForwardDir.z);
        if (hLen > 1e-6) {
          const headingDot = (vehicleForwardDir.x * refX + vehicleForwardDir.z * refZ) / hLen;
          if (headingDot > 0.25) {
            racer.wrongWayTimerSec = 0;
            racer.wrongWay = false;
            return;
          }
        }
      }
      racer.wrongWayTimerSec = Math.max(0, racer.wrongWayTimerSec - dtSeconds);
    }
  }

  private toSnapshot(racer: MutableRacerLapState): RacerLapSnapshot {
    const currentLap =
      this.targetLaps !== null
        ? Math.min(this.targetLaps, racer.completedLaps + 1)
        : racer.completedLaps + 1;

    return {
      racerId: racer.racerId,
      currentLap,
      completedLaps: racer.completedLaps,
      currentLapTimeSec: racer.currentLapTimeSec,
      lastLapTimeSec: racer.lastLapTimeSec,
      bestLapTimeSec: racer.bestLapTimeSec,
      totalRaceTimeSec: racer.totalRaceTimeSec,
      lapTimesSec: [...racer.lapTimesSec],
      nextCheckpointIndex: racer.nextCheckpointIndex,
      clearedCheckpoints: Math.max(0, racer.nextCheckpointIndex - 1),
      requiredCheckpoints: this.planes.length - 1,
      lapStarted: racer.lapStarted,
      currentLapInvalid: racer.currentLapInvalid,
      shortcutCount: racer.shortcutCount,
      wrongWay: racer.wrongWay,
      finished: racer.finished,
      finishTimeSec: racer.finishTimeSec,
    };
  }
}
