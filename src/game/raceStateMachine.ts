/**
 * Deterministic, DOM-free race loop state machine (`M10.1`):
 * `grid -> countdown -> racing -> finished`.
 *
 * Driven strictly by fixed-step simulation `dt` (zero `performance.now()` / wall-clock coupling)
 * so race timing is 100% reproducible in Node tests, AI races (`M10.4`), and Ghost replays (`M10.6`).
 */

export const DEFAULT_RACE_TARGET_LAPS = 3;
export const DEFAULT_RACE_COUNTDOWN_SECONDS = 3;
export const DEFAULT_GO_BANNER_DURATION_SEC = 1.0;

/** Sub-nanosecond tolerance absorbing IEEE-754 accumulation error across fixed-step ticks (e.g. 360 * 1/120 s). */
const COUNTDOWN_BOUNDARY_EPSILON_SEC = 1e-9;

export type RacePhase = 'grid' | 'countdown' | 'racing' | 'finished';

export type RaceCountdownCue = number | 'GO' | null;

export interface RaceStateMachineConfig {
  /** Number of laps required to complete the race (integer >= 1, default 3). */
  readonly targetLaps?: number;
  /** Countdown duration in seconds before `racing` begins (>= 0, default 3). */
  readonly countdownSeconds?: number;
  /** Duration in seconds to keep the `'GO'` cue active after entering `racing` (>= 0, default 1.0). */
  readonly goBannerDurationSec?: number;
}

export interface RaceGridState {
  readonly phase: 'grid';
  readonly targetLaps: number;
  readonly countdownSeconds: number;
  readonly phaseElapsedSec: number;
  readonly raceElapsedSec: 0;
  readonly controlsLocked: true;
  readonly launchLocked: true;
  readonly countdownRemainingSec: number;
  readonly countdownStep: null;
  readonly countdownCue: null;
  readonly finishTimeSec: null;
}

export interface RaceCountdownState {
  readonly phase: 'countdown';
  readonly targetLaps: number;
  readonly countdownSeconds: number;
  readonly phaseElapsedSec: number;
  readonly raceElapsedSec: 0;
  readonly controlsLocked: false;
  readonly launchLocked: true;
  readonly countdownRemainingSec: number;
  readonly countdownStep: number;
  readonly countdownCue: number;
  readonly finishTimeSec: null;
}

export interface RaceRacingState {
  readonly phase: 'racing';
  readonly targetLaps: number;
  readonly countdownSeconds: number;
  readonly phaseElapsedSec: number;
  readonly raceElapsedSec: number;
  readonly controlsLocked: false;
  readonly launchLocked: false;
  readonly countdownRemainingSec: 0;
  readonly countdownStep: null;
  readonly countdownCue: 'GO' | null;
  readonly finishTimeSec: null;
}

export interface RaceFinishedState {
  readonly phase: 'finished';
  readonly targetLaps: number;
  readonly countdownSeconds: number;
  readonly phaseElapsedSec: number;
  readonly raceElapsedSec: number;
  readonly controlsLocked: true;
  readonly launchLocked: false;
  readonly countdownRemainingSec: 0;
  readonly countdownStep: null;
  readonly countdownCue: null;
  readonly finishTimeSec: number;
}

export type RaceState =
  | RaceGridState
  | RaceCountdownState
  | RaceRacingState
  | RaceFinishedState;

export type RaceStateEvent =
  | { readonly kind: 'countdown-started'; readonly step: number }
  | { readonly kind: 'countdown-tick'; readonly step: number }
  | { readonly kind: 'race-started' }
  | { readonly kind: 'race-finished'; readonly finishTimeSec: number };

function validateTargetLaps(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`targetLaps must be an integer >= 1, got ${String(value)}.`);
  }
  return value;
}

function validateNonNegativeFinite(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite number >= 0, got ${String(value)}.`);
  }
  return value;
}

/**
 * Pure deterministic finite state machine governing the race lifecycle:
 * `grid -> countdown -> racing -> finished`.
 */
export class RaceStateMachine {
  private targetLaps: number;
  private countdownSeconds: number;
  private goBannerDurationSec: number;

  private phase: RacePhase = 'grid';
  private phaseElapsedSec = 0;
  private raceElapsedSec = 0;
  private finishTimeSec: number | null = null;
  private lastCountdownStep: number | null = null;

  public constructor(config: RaceStateMachineConfig = {}) {
    this.targetLaps = validateTargetLaps(config.targetLaps ?? DEFAULT_RACE_TARGET_LAPS);
    this.countdownSeconds = validateNonNegativeFinite(
      'countdownSeconds',
      config.countdownSeconds ?? DEFAULT_RACE_COUNTDOWN_SECONDS,
    );
    this.goBannerDurationSec = validateNonNegativeFinite(
      'goBannerDurationSec',
      config.goBannerDurationSec ?? DEFAULT_GO_BANNER_DURATION_SEC,
    );
  }

  public getTargetLaps(): number {
    return this.targetLaps;
  }

  public getCountdownSeconds(): number {
    return this.countdownSeconds;
  }

  public getPhase(): RacePhase {
    return this.phase;
  }

  /**
   * Transitions from `grid` into `countdown` (or straight into `racing` when `countdownSeconds === 0`).
   * Returns emitted transition events; returns an empty array if called outside `grid`.
   */
  public startCountdown(): readonly RaceStateEvent[] {
    if (this.phase !== 'grid') {
      return [];
    }

    if (this.countdownSeconds === 0) {
      this.phase = 'racing';
      this.phaseElapsedSec = 0;
      this.raceElapsedSec = 0;
      this.finishTimeSec = null;
      this.lastCountdownStep = null;
      return [{ kind: 'race-started' }];
    }

    const initialStep = Math.max(1, Math.ceil(this.countdownSeconds));
    this.phase = 'countdown';
    this.phaseElapsedSec = 0;
    this.raceElapsedSec = 0;
    this.finishTimeSec = null;
    this.lastCountdownStep = initialStep;
    return [{ kind: 'countdown-started', step: initialStep }];
  }

  /**
   * Advances the state machine by a fixed simulation step `dtSeconds`.
   * Ignores non-finite or `<= 0` steps. Returns any state-transition or countdown-tick events.
   */
  public step(dtSeconds: number): readonly RaceStateEvent[] {
    if (!Number.isFinite(dtSeconds) || dtSeconds <= 0) {
      return [];
    }

    if (this.phase === 'grid') {
      this.phaseElapsedSec += dtSeconds;
      return [];
    }

    if (this.phase === 'countdown') {
      const events: RaceStateEvent[] = [];
      const nextPhaseElapsed = this.phaseElapsedSec + dtSeconds;

      if (nextPhaseElapsed + COUNTDOWN_BOUNDARY_EPSILON_SEC >= this.countdownSeconds) {
        const overshoot = Math.max(0, nextPhaseElapsed - this.countdownSeconds);
        this.phase = 'racing';
        this.phaseElapsedSec = overshoot;
        this.raceElapsedSec = overshoot;
        this.lastCountdownStep = null;
        events.push({ kind: 'race-started' });
        return events;
      }

      this.phaseElapsedSec = nextPhaseElapsed;
      const remaining = Math.max(0, this.countdownSeconds - this.phaseElapsedSec);
      const nextStep = Math.max(1, Math.ceil(Math.max(0, remaining - COUNTDOWN_BOUNDARY_EPSILON_SEC)));
      if (this.lastCountdownStep !== null && nextStep < this.lastCountdownStep) {
        for (let stepVal = this.lastCountdownStep - 1; stepVal >= nextStep; stepVal -= 1) {
          events.push({ kind: 'countdown-tick', step: stepVal });
        }
        this.lastCountdownStep = nextStep;
      }
      return events;
    }

    if (this.phase === 'racing') {
      this.phaseElapsedSec += dtSeconds;
      this.raceElapsedSec += dtSeconds;
      return [];
    }

    // phase === 'finished': keep raceElapsedSec frozen at finishTimeSec
    this.phaseElapsedSec += dtSeconds;
    return [];
  }

  /**
   * Transitions from `racing` to `finished`, freezing `raceElapsedSec` at `finishTimeSec`.
   * Returns emitted transition events; returns an empty array if called outside `racing`.
   */
  public finishRace(overrideFinishTimeSec?: number): readonly RaceStateEvent[] {
    if (this.phase !== 'racing') {
      return [];
    }

    const resolvedFinish =
      overrideFinishTimeSec !== undefined &&
      Number.isFinite(overrideFinishTimeSec) &&
      overrideFinishTimeSec >= 0
        ? overrideFinishTimeSec
        : this.raceElapsedSec;

    this.phase = 'finished';
    this.phaseElapsedSec = 0;
    this.raceElapsedSec = resolvedFinish;
    this.finishTimeSec = resolvedFinish;
    this.lastCountdownStep = null;
    return [{ kind: 'race-finished', finishTimeSec: resolvedFinish }];
  }

  /**
   * Resets cleanly back to `grid`, optionally updating configuration values.
   */
  public reset(configOverrides?: RaceStateMachineConfig): void {
    if (configOverrides?.targetLaps !== undefined) {
      this.targetLaps = validateTargetLaps(configOverrides.targetLaps);
    }
    if (configOverrides?.countdownSeconds !== undefined) {
      this.countdownSeconds = validateNonNegativeFinite(
        'countdownSeconds',
        configOverrides.countdownSeconds,
      );
    }
    if (configOverrides?.goBannerDurationSec !== undefined) {
      this.goBannerDurationSec = validateNonNegativeFinite(
        'goBannerDurationSec',
        configOverrides.goBannerDurationSec,
      );
    }

    this.phase = 'grid';
    this.phaseElapsedSec = 0;
    this.raceElapsedSec = 0;
    this.finishTimeSec = null;
    this.lastCountdownStep = null;
  }

  /**
   * Returns an immutable discriminated-union snapshot of the current race state.
   */
  public getState(): RaceState {
    if (this.phase === 'grid') {
      return {
        phase: 'grid',
        targetLaps: this.targetLaps,
        countdownSeconds: this.countdownSeconds,
        phaseElapsedSec: this.phaseElapsedSec,
        raceElapsedSec: 0,
        controlsLocked: true,
        launchLocked: true,
        countdownRemainingSec: this.countdownSeconds,
        countdownStep: null,
        countdownCue: null,
        finishTimeSec: null,
      };
    }

    if (this.phase === 'countdown') {
      const remaining = Math.max(0, this.countdownSeconds - this.phaseElapsedSec);
      const step = Math.max(1, Math.ceil(Math.max(0, remaining - COUNTDOWN_BOUNDARY_EPSILON_SEC)));
      return {
        phase: 'countdown',
        targetLaps: this.targetLaps,
        countdownSeconds: this.countdownSeconds,
        phaseElapsedSec: this.phaseElapsedSec,
        raceElapsedSec: 0,
        controlsLocked: false,
        launchLocked: true,
        countdownRemainingSec: remaining,
        countdownStep: step,
        countdownCue: step,
        finishTimeSec: null,
      };
    }

    if (this.phase === 'racing') {
      const cue: 'GO' | null =
        this.goBannerDurationSec > 0 && this.phaseElapsedSec < this.goBannerDurationSec
          ? 'GO'
          : null;
      return {
        phase: 'racing',
        targetLaps: this.targetLaps,
        countdownSeconds: this.countdownSeconds,
        phaseElapsedSec: this.phaseElapsedSec,
        raceElapsedSec: this.raceElapsedSec,
        controlsLocked: false,
        launchLocked: false,
        countdownRemainingSec: 0,
        countdownStep: null,
        countdownCue: cue,
        finishTimeSec: null,
      };
    }

    const finishSec = this.finishTimeSec ?? this.raceElapsedSec;
    return {
      phase: 'finished',
      targetLaps: this.targetLaps,
      countdownSeconds: this.countdownSeconds,
      phaseElapsedSec: this.phaseElapsedSec,
      raceElapsedSec: finishSec,
      controlsLocked: true,
      launchLocked: false,
      countdownRemainingSec: 0,
      countdownStep: null,
      countdownCue: null,
      finishTimeSec: finishSec,
    };
  }
}
