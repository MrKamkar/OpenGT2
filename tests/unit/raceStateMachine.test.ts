import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GO_BANNER_DURATION_SEC,
  DEFAULT_RACE_COUNTDOWN_SECONDS,
  DEFAULT_RACE_TARGET_LAPS,
  RaceStateMachine,
  type RaceStateEvent,
} from '../../src/game';

const FIXED_DT_120HZ = 1 / 120;

describe('RaceStateMachine (M10.1)', () => {
  it('initializes in grid state with defaults and explicit lock flags', () => {
    const fsm = new RaceStateMachine();
    const state = fsm.getState();

    expect(state.phase).toBe('grid');
    expect(state.targetLaps).toBe(DEFAULT_RACE_TARGET_LAPS);
    expect(state.countdownSeconds).toBe(DEFAULT_RACE_COUNTDOWN_SECONDS);
    expect(state.phaseElapsedSec).toBe(0);
    expect(state.raceElapsedSec).toBe(0);
    expect(state.controlsLocked).toBe(true);
    expect(state.launchLocked).toBe(true);
    expect(state.countdownRemainingSec).toBe(DEFAULT_RACE_COUNTDOWN_SECONDS);
    expect(state.countdownStep).toBeNull();
    expect(state.countdownCue).toBeNull();
    expect(state.finishTimeSec).toBeNull();
  });

  it('stays in grid while stepping until startCountdown() is invoked', () => {
    const fsm = new RaceStateMachine({ targetLaps: 5, countdownSeconds: 3 });
    for (let i = 0; i < 60; i += 1) {
      expect(fsm.step(FIXED_DT_120HZ)).toEqual([]);
    }
    const state = fsm.getState();
    expect(state.phase).toBe('grid');
    expect(state.phaseElapsedSec).toBeCloseTo(0.5, 6);
    expect(state.raceElapsedSec).toBe(0);
    expect(state.controlsLocked).toBe(true);
    expect(state.launchLocked).toBe(true);
  });

  it('progresses deterministically through Grid -> Countdown (3-2-1) -> Racing (GO -> null) -> Finished at 120 Hz', () => {
    const fsm = new RaceStateMachine({
      targetLaps: 3,
      countdownSeconds: 3,
      goBannerDurationSec: DEFAULT_GO_BANNER_DURATION_SEC,
    });

    const startEvents = fsm.startCountdown();
    expect(startEvents).toEqual([{ kind: 'countdown-started', step: 3 }]);

    // Idempotent second startCountdown() call during countdown
    expect(fsm.startCountdown()).toEqual([]);

    const countdownStart = fsm.getState();
    expect(countdownStart.phase).toBe('countdown');
    expect(countdownStart.controlsLocked).toBe(false);
    expect(countdownStart.launchLocked).toBe(true);
    expect(countdownStart.countdownStep).toBe(3);
    expect(countdownStart.countdownCue).toBe(3);

    const emitted: RaceStateEvent[] = [];
    const seenCues: Array<number | 'GO' | null> = [countdownStart.countdownCue];

    // Step 360 ticks = exact 3.0 s countdown at 120 Hz
    for (let tick = 0; tick < 360; tick += 1) {
      emitted.push(...fsm.step(FIXED_DT_120HZ));
      const cue = fsm.getState().countdownCue;
      if (seenCues[seenCues.length - 1] !== cue) {
        seenCues.push(cue);
      }
    }

    expect(emitted).toEqual([
      { kind: 'countdown-tick', step: 2 },
      { kind: 'countdown-tick', step: 1 },
      { kind: 'race-started' },
    ]);
    expect(seenCues).toEqual([3, 2, 1, 'GO']);

    const justStarted = fsm.getState();
    expect(justStarted.phase).toBe('racing');
    expect(justStarted.controlsLocked).toBe(false);
    expect(justStarted.launchLocked).toBe(false);
    expect(justStarted.countdownCue).toBe('GO');
    expect(justStarted.raceElapsedSec).toBeCloseTo(0, 6);

    // Step 0.5 s into racing: GO banner still visible
    for (let tick = 0; tick < 60; tick += 1) {
      expect(fsm.step(FIXED_DT_120HZ)).toEqual([]);
    }
    expect(fsm.getState().countdownCue).toBe('GO');

    // Step another 0.6 s (total 1.1 s racing): GO banner clears
    for (let tick = 0; tick < 72; tick += 1) {
      expect(fsm.step(FIXED_DT_120HZ)).toEqual([]);
    }
    const midRace = fsm.getState();
    expect(midRace.phase).toBe('racing');
    expect(midRace.countdownCue).toBeNull();
    expect(midRace.raceElapsedSec).toBeCloseTo(1.1, 5);

    // Finish race and verify time freezes while phaseElapsedSec continues
    const finishEvents = fsm.finishRace();
    expect(finishEvents).toHaveLength(1);
    expect(finishEvents[0]?.kind).toBe('race-finished');

    const finished = fsm.getState();
    expect(finished.phase).toBe('finished');
    expect(finished.controlsLocked).toBe(true);
    expect(finished.launchLocked).toBe(false);
    expect(finished.finishTimeSec).toBeCloseTo(1.1, 5);
    expect(finished.raceElapsedSec).toBeCloseTo(1.1, 5);

    // Stepping after finish freezes raceElapsedSec and finishTimeSec
    for (let tick = 0; tick < 120; tick += 1) {
      expect(fsm.step(FIXED_DT_120HZ)).toEqual([]);
    }
    const afterFinish = fsm.getState();
    expect(afterFinish.phase).toBe('finished');
    expect(afterFinish.raceElapsedSec).toBeCloseTo(1.1, 5);
    expect(afterFinish.finishTimeSec).toBeCloseTo(1.1, 5);
    expect(afterFinish.phaseElapsedSec).toBeCloseTo(1.0, 5);

    // Calling finishRace again is a no-op
    expect(fsm.finishRace()).toEqual([]);
  });

  it('carries exact overshoot from countdown into racing without time drift', () => {
    const fsm = new RaceStateMachine({ countdownSeconds: 2.5, goBannerDurationSec: 0.5 });
    fsm.startCountdown();

    // Jump across multiple countdown ticks in a single large step (1.75 s)
    const firstEvents = fsm.step(1.75);
    expect(firstEvents).toEqual([
      { kind: 'countdown-tick', step: 2 },
      { kind: 'countdown-tick', step: 1 },
    ]);
    expect(fsm.getState().phase).toBe('countdown');
    expect(fsm.getState().countdownRemainingSec).toBeCloseTo(0.75, 6);

    // Overshoot countdown by 0.25 s
    const startEvents = fsm.step(1.0);
    expect(startEvents).toEqual([{ kind: 'race-started' }]);
    const state = fsm.getState();
    expect(state.phase).toBe('racing');
    expect(state.raceElapsedSec).toBeCloseTo(0.25, 6);
    expect(state.phaseElapsedSec).toBeCloseTo(0.25, 6);
    expect(state.countdownCue).toBe('GO');
  });

  it('transitions directly from grid to racing when countdownSeconds is 0', () => {
    const fsm = new RaceStateMachine({ countdownSeconds: 0, goBannerDurationSec: 0 });
    expect(fsm.startCountdown()).toEqual([{ kind: 'race-started' }]);
    const state = fsm.getState();
    expect(state.phase).toBe('racing');
    expect(state.controlsLocked).toBe(false);
    expect(state.launchLocked).toBe(false);
    expect(state.countdownCue).toBeNull();
  });

  it('rejects invalid transitions, non-positive dt, and invalid config values', () => {
    expect(() => new RaceStateMachine({ targetLaps: 0 })).toThrow(RangeError);
    expect(() => new RaceStateMachine({ targetLaps: 1.5 })).toThrow(RangeError);
    expect(() => new RaceStateMachine({ countdownSeconds: -1 })).toThrow(RangeError);
    expect(() => new RaceStateMachine({ goBannerDurationSec: Number.NaN })).toThrow(RangeError);

    const fsm = new RaceStateMachine({ targetLaps: 2, countdownSeconds: 2 });
    expect(fsm.finishRace()).toEqual([]);
    expect(fsm.step(0)).toEqual([]);
    expect(fsm.step(-0.1)).toEqual([]);
    expect(fsm.step(Number.NaN)).toEqual([]);
    expect(fsm.step(Number.POSITIVE_INFINITY)).toEqual([]);
    expect(fsm.getState().phase).toBe('grid');

    fsm.startCountdown();
    expect(fsm.finishRace()).toEqual([]);
    expect(fsm.getState().phase).toBe('countdown');
  });

  it('supports overrideFinishTimeSec and clean reset with optional config overrides', () => {
    const fsm = new RaceStateMachine({ targetLaps: 3, countdownSeconds: 0 });
    fsm.startCountdown();
    fsm.step(12.5);
    const ev = fsm.finishRace(12.487);
    expect(ev).toEqual([{ kind: 'race-finished', finishTimeSec: 12.487 }]);
    expect(fsm.getState().finishTimeSec).toBe(12.487);

    fsm.reset({ targetLaps: 5, countdownSeconds: 4 });
    const resetState = fsm.getState();
    expect(resetState.phase).toBe('grid');
    expect(resetState.targetLaps).toBe(5);
    expect(resetState.countdownSeconds).toBe(4);
    expect(resetState.raceElapsedSec).toBe(0);
    expect(resetState.finishTimeSec).toBeNull();
    expect(resetState.controlsLocked).toBe(true);
    expect(resetState.launchLocked).toBe(true);
  });
});
