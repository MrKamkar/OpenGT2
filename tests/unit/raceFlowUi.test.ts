import { describe, expect, it } from 'vitest';
import { InputManager } from '../../src/core/input';
import type { CarCatalogEntry } from '../../src/formats/gtdb';
import {
  MenuInputController,
  RaceFlowController,
  type RaceResultsData,
  type RaceSetupCarOption,
  type RaceSetupTrackOption,
  buildRaceSetupCarStats,
  formatDriveModeLabel,
  formatTrackTopologyBadge,
} from '../../src/ui/race';

function keyDown(input: InputManager, code: string, repeat = false): void {
  input.handleKeyEvent({ type: 'keydown', code, repeat });
}

function keyUp(input: InputManager, code: string): void {
  input.handleKeyEvent({ type: 'keyup', code, repeat: false });
}

function pressKey(
  input: InputManager,
  flow: RaceFlowController,
  code: string,
): ReturnType<RaceFlowController['stepInput']> {
  keyDown(input, code);
  const res = flow.stepInput();
  keyUp(input, code);
  flow.stepInput();
  return res;
}

function createSampleCars(): RaceSetupCarOption[] {
  return [
    {
      carId: 101,
      bodyCode: 'car01',
      displayName: 'Test GT Coupe',
      stats: { ps: 280, weightKg: 1240, drivetrain: 'FR', aspiration: 'Turbo', yearLabel: "'99" },
      paintCount: 4,
    },
    {
      carId: 202,
      bodyCode: 'car02',
      displayName: 'Test Rally Sedan',
      stats: { ps: 300, weightKg: 1320, drivetrain: '4WD', aspiration: 'Turbo', yearLabel: "'98" },
      paintCount: 1,
    },
  ];
}

function createSampleTracks(): RaceSetupTrackOption[] {
  return [
    {
      stem: 'circuit_alpha',
      compressedBytes: 120_000,
      topology: 'closed-circuit',
      lengthMeters: 2850,
      hasGhost: true,
      ghostBestLapSec: 58.42,
      bestLapSec: 58.42,
      bestRaceTimeSec: 179.15,
    },
    {
      stem: 'strip_beta',
      compressedBytes: 60_000,
      topology: 'point-to-point',
      lengthMeters: 1000,
      hasGhost: false,
      ghostBestLapSec: null,
      bestLapSec: null,
      bestRaceTimeSec: null,
    },
  ];
}

function createSampleResults(): RaceResultsData {
  return {
    sessionMode: 'race',
    trackStem: 'circuit_alpha',
    carName: 'Test GT Coupe',
    standings: [
      {
        racerId: 'player',
        position: 1,
        label: 'Test GT Coupe',
        isPlayer: true,
        completedLaps: 3,
        bestLapTimeSec: 57.12,
        finishTimeSec: 174.88,
        totalRaceTimeSec: 174.88,
        finished: true,
        lapTimesSec: [59.1, 58.66, 57.12],
      },
      {
        racerId: 'ai-0',
        position: 2,
        label: 'Test Rally Sedan',
        isPlayer: false,
        completedLaps: 3,
        bestLapTimeSec: 58.5,
        finishTimeSec: 177.2,
        totalRaceTimeSec: 177.2,
        finished: true,
        lapTimesSec: [60.0, 58.7, 58.5],
      },
    ],
    playerPosition: 1,
    totalRacers: 6,
    totalTimeSec: 174.88,
    bestLapTimeSec: 57.12,
    lapTimesSec: [59.1, 58.66, 57.12],
    isNewBestLap: true,
    isNewBestRace: true,
    ghostSaved: true,
    savedTrackBestLapSec: 57.12,
    savedTrackBestRaceSec: 174.88,
  };
}

describe('M10.7 — Race Setup, Pause & Results Keyboard Navigation (InputManager menu <-> race)', () => {
  it('navigates Race Setup exclusively via InputManager using simultaneous WASD + Arrow keys, Enter/Space, and Esc/Backspace', () => {
    const input = new InputManager({ initialContext: 'race' });
    const flow = new RaceFlowController(input);
    flow.setCars(createSampleCars());
    flow.setTracks(createSampleTracks());

    // Open setup: transitions InputManager cleanly to 'menu'
    flow.openSetup({ canResume: true });
    expect(input.getContext()).toBe('menu');
    expect(flow.getSnapshot().screen).toBe('setup');
    expect(flow.getSnapshot().focusedSetupItem).toBe('mode');
    expect(flow.getSnapshot().setupItems).toEqual([
      'mode',
      'car',
      'paint',
      'track',
      'ghost',
      'transmission',
      'start',
    ]);

    // Cycle Mode using KeyD (WASD right): race -> time-trial
    pressKey(input, flow, 'KeyD');
    expect(flow.getSnapshot().selection.sessionMode).toBe('time-trial');
    // Cycle Mode using ArrowRight: time-trial -> free-drive
    pressKey(input, flow, 'ArrowRight');
    expect(flow.getSnapshot().selection.sessionMode).toBe('free-drive');
    // Cycle back using KeyA (WASD left): free-drive -> time-trial
    pressKey(input, flow, 'KeyA');
    expect(flow.getSnapshot().selection.sessionMode).toBe('time-trial');

    // Move down with ArrowDown -> 'car', then KeyS -> 'paint'
    pressKey(input, flow, 'ArrowDown');
    expect(flow.getSnapshot().focusedSetupItem).toBe('car');
    pressKey(input, flow, 'KeyS');
    expect(flow.getSnapshot().focusedSetupItem).toBe('paint');

    // Cycle paint slot with KeyD -> slot 1
    pressKey(input, flow, 'KeyD');
    expect(flow.getSnapshot().selection.paintIndex).toBe(1);

    // Move down with KeyS -> 'track', then switch track to strip_beta (hasGhost = false)
    pressKey(input, flow, 'KeyS');
    expect(flow.getSnapshot().focusedSetupItem).toBe('track');
    pressKey(input, flow, 'ArrowRight');
    expect(flow.getSnapshot().selectedTrack?.stem).toBe('strip_beta');
    // Ghost row hides cleanly when selected track has no saved ghost
    expect(flow.getSnapshot().setupItems).not.toContain('ghost');

    // Switch back to circuit_alpha (hasGhost = true) via ArrowLeft
    pressKey(input, flow, 'ArrowLeft');
    expect(flow.getSnapshot().selectedTrack?.stem).toBe('circuit_alpha');
    expect(flow.getSnapshot().setupItems).toContain('ghost');

    // Move to 'ghost' with ArrowDown and toggle off with Space
    pressKey(input, flow, 'ArrowDown');
    expect(flow.getSnapshot().focusedSetupItem).toBe('ghost');
    expect(flow.getSnapshot().selection.ghostEnabled).toBe(true);
    pressKey(input, flow, 'Space');
    expect(flow.getSnapshot().selection.ghostEnabled).toBe(false);

    // Move to 'transmission' with KeyS and toggle to manual with Enter
    pressKey(input, flow, 'KeyS');
    expect(flow.getSnapshot().focusedSetupItem).toBe('transmission');
    pressKey(input, flow, 'Enter');
    expect(flow.getSnapshot().selection.transmissionMode).toBe('manual');

    // Move to 'start' with ArrowDown and confirm with Enter -> launches session & switches to 'race'
    pressKey(input, flow, 'ArrowDown');
    expect(flow.getSnapshot().focusedSetupItem).toBe('start');
    const launch = pressKey(input, flow, 'Enter');
    expect(launch.command?.type).toBe('start-session');
    if (launch.command?.type === 'start-session') {
      expect(launch.command.sessionMode).toBe('time-trial');
      expect(launch.command.car.carId).toBe(101);
      expect(launch.command.paintIndex).toBe(1);
      expect(launch.command.track.stem).toBe('circuit_alpha');
      expect(launch.command.ghostEnabled).toBe(false);
      expect(launch.command.transmissionMode).toBe('manual');
    }
    expect(flow.getScreen()).toBe('none');
    expect(input.getContext()).toBe('race');
    expect(input.getPressedCodes()).toEqual([]);

    // Re-open Setup and press Backspace -> resumes race cleanly
    flow.openSetup({ canResume: true });
    const backRes = pressKey(input, flow, 'Backspace');
    expect(backRes.command?.type).toBe('resume-race');
    expect(input.getContext()).toBe('race');
  });

  it('preserves ghostEnabled preference when launching from Race Setup on a track without a saved ghost yet (M10.9)', () => {
    const input = new InputManager({ initialContext: 'race' });
    const flow = new RaceFlowController(input);
    flow.setCars(createSampleCars());
    flow.setTracks(createSampleTracks(), 'strip_beta'); // hasGhost: false
    flow.syncExternalSelection({ sessionMode: 'time-trial', ghostEnabled: true });

    flow.openSetup({ canResume: false });
    expect(flow.getSnapshot().selectedTrack?.hasGhost).toBe(false);
    expect(flow.getSnapshot().setupItems).not.toContain('ghost');

    const cmd = flow.confirmStartSession();
    expect(cmd?.type).toBe('start-session');
    if (cmd?.type === 'start-session') {
      expect(cmd.sessionMode).toBe('time-trial');
      expect(cmd.track.stem).toBe('strip_beta');
      expect(cmd.ghostEnabled).toBe(true);
    }
  });

  it('releases all held keys cleanly across menu <-> race transitions so throttle/steer never stick', () => {
    const input = new InputManager({ initialContext: 'race' });
    const flow = new RaceFlowController(input);
    flow.setCars(createSampleCars());
    flow.setTracks(createSampleTracks());

    // Player holds throttle (KeyW) + right steer (ArrowRight) while racing
    keyDown(input, 'KeyW');
    keyDown(input, 'ArrowRight');
    input.update(0.25, 20);
    expect(input.getAxes().throttle).toBeGreaterThan(0.5);
    expect(input.getAxes().steering).toBeGreaterThan(0.2);

    // Opening Pause overlay switches race -> menu and clears all held keys & smoothed axes
    flow.openPause();
    expect(input.getContext()).toBe('menu');
    expect(input.getPressedCodes()).toEqual([]);
    expect(input.getAxes().throttle).toBe(0);
    expect(input.getAxes().steering).toBe(0);

    // Holding KeyW already while confirming Resume must NOT carry KeyW throttle into race context!
    keyDown(input, 'KeyW');
    flow.stepInput(); // KeyW rising edge consumed in menu
    flow.focusPauseItem('resume');

    // Now KeyW is still held down while Enter confirms Resume
    keyDown(input, 'Enter');
    const resumeRes = flow.stepInput();
    expect(resumeRes.command?.type).toBe('resume-race');
    expect(input.getContext()).toBe('race');
    expect(input.getPressedCodes()).toEqual([]);
    input.update(0.2, 0);
    expect(input.getAxes().throttle).toBe(0);
    expect(input.getAxes().steering).toBe(0);
  });

  it('handles Pause overlay actions (Resume, Restart, Race Setup, Mute) and Results screen flow', () => {
    const input = new InputManager({ initialContext: 'race' });
    const flow = new RaceFlowController(input);
    flow.setCars(createSampleCars());
    flow.setTracks(createSampleTracks());

    // Pause -> navigate with KeyS / ArrowDown to Mute, toggle with Space
    flow.openPause();
    expect(flow.getSnapshot().focusedPauseItem).toBe('resume');
    pressKey(input, flow, 'KeyS');
    expect(flow.getSnapshot().focusedPauseItem).toBe('restart');
    pressKey(input, flow, 'ArrowDown');
    expect(flow.getSnapshot().focusedPauseItem).toBe('setup');
    pressKey(input, flow, 'KeyS');
    expect(flow.getSnapshot().focusedPauseItem).toBe('mute');
    const muteRes = pressKey(input, flow, 'Space');
    expect(muteRes.command?.type).toBe('toggle-mute');
    expect(flow.getSnapshot().muted).toBe(true);
    // Still in pause overlay after muting
    expect(flow.getScreen()).toBe('pause');

    // Wrap around with ArrowDown -> back to 'resume', then Esc resumes directly
    pressKey(input, flow, 'ArrowDown');
    expect(flow.getSnapshot().focusedPauseItem).toBe('resume');
    const escRes = pressKey(input, flow, 'Escape');
    expect(escRes.command?.type).toBe('resume-race');
    expect(flow.getScreen()).toBe('none');
    expect(input.getContext()).toBe('race');

    // Open Pause again and press KeyP symmetrically to resume
    flow.openPause();
    const pRes = pressKey(input, flow, 'KeyP');
    expect(pRes.command?.type).toBe('resume-race');
    expect(input.getContext()).toBe('race');

    // Pause -> Restart
    flow.openPause();
    pressKey(input, flow, 'ArrowDown');
    const restartRes = pressKey(input, flow, 'Enter');
    expect(restartRes.command?.type).toBe('restart-race');
    expect(input.getContext()).toBe('race');

    // Pause -> Race Setup
    flow.openPause();
    pressKey(input, flow, 'KeyS');
    pressKey(input, flow, 'KeyS');
    const setupRes = pressKey(input, flow, 'Enter');
    expect(setupRes.command?.type).toBe('open-setup');
    expect(flow.getScreen()).toBe('setup');
    expect(input.getContext()).toBe('menu');

    // Race Results auto-open on Finished
    flow.closeToRace();
    flow.openResults(createSampleResults());
    expect(flow.getScreen()).toBe('results');
    expect(input.getContext()).toBe('menu');
    expect(flow.getSnapshot().focusedResultsItem).toBe('race-again');

    // Confirm Race Again with Space
    const againRes = pressKey(input, flow, 'Space');
    expect(againRes.command?.type).toBe('restart-race');
    expect(flow.getScreen()).toBe('none');
    expect(input.getContext()).toBe('race');

    // Results -> navigate right (KeyD) to Change Car / Track and confirm with Enter
    flow.openResults(createSampleResults());
    pressKey(input, flow, 'KeyD');
    expect(flow.getSnapshot().focusedResultsItem).toBe('setup');
    const changeRes = pressKey(input, flow, 'Enter');
    expect(changeRes.command?.type).toBe('open-setup');
    expect(flow.getScreen()).toBe('setup');
    expect(input.getContext()).toBe('menu');
  });

  it('ignores key repeat and cancels opposing menu directions cleanly', () => {
    const input = new InputManager({ initialContext: 'menu' });
    const menu = new MenuInputController(input);

    // Key repeat must not trigger double edges
    keyDown(input, 'ArrowDown', false);
    expect(menu.poll().down).toBe(true);
    keyDown(input, 'ArrowDown', true);
    expect(menu.poll().down).toBe(false);
    keyUp(input, 'ArrowDown');
    menu.poll();

    // Opposing directions (KeyW + ArrowDown held simultaneously) cancel to zero
    keyDown(input, 'KeyW');
    keyDown(input, 'ArrowDown');
    const cancelled = menu.poll();
    expect(cancelled.up).toBe(false);
    expect(cancelled.down).toBe(false);
  });

  it('extracts verified E3 car stats and formats mode/topology labels accurately', () => {
    const entry: CarCatalogEntry = {
      carId: 500,
      carIdHex: '0x000001f4',
      name: { displayName: 'Stat Car', firstPart: 'Stat', secondPart: 'Car', isFallback: false },
      carData: {
        carId: 500,
        brakePart: 0,
        specialCar: 0,
        weightPartId: 0,
        unk_0x0c: 0,
        unk_0x0e: 0,
        enginePartId: 0,
        unk_0x12: 0,
        unk_0x14: 0,
        unk_0x18: 0,
        turboPart: 12,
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
        newPrice: 28000,
      },
      dimensions: {
        carId: 500,
        unk_0x04: 0,
        length: 4400,
        height: 1320,
        unk_0x0c: 0,
        weightKg: 1290,
        rmWeightMultiplier: 55,
        unk_0x11: 0,
        unk_0x12: 0,
      },
      engine: {
        carId: 500,
        engineTypeNameIndex: 0,
        engineTypeName2Index: 0,
        unk_0x08: 0,
        unk_0x0a: 0,
        bandAcceleration: [1600, 2400, 3100, 2900],
        engineCc: 1998,
        ps: 276,
        maxPowerRpmRaw: 650,
        torqueKgmRaw: 360,
        torqueRpmStringIndex: 0,
        baseUnits: [1, 1, 1, 1, 1],
        bandRpms: [10, 30, 50, 70],
        bandPointCount: 4,
      },
      engineSummary: null,
      gearboxes: [],
      suspensions: [],
      frontTyres: [],
      rearTyres: [],
      racingModifications: [],
    };

    const stats = buildRaceSetupCarStats(entry);
    expect(stats.ps).toBe(276);
    expect(stats.weightKg).toBe(1290);
    expect(stats.aspiration).toBe('Turbo');
    expect(stats.yearLabel).toBe("'98");
    expect(['FF', 'FR', 'MR', '4WD']).toContain(stats.drivetrain);

    expect(formatDriveModeLabel('race')).toBe('Race (3 Laps)');
    expect(formatDriveModeLabel('time-trial')).toBe('Time Trial (Ghost)');
    expect(formatDriveModeLabel('free-drive')).toBe('Free Drive');
    expect(formatTrackTopologyBadge('closed-circuit')).toBe('Closed Circuit');
    expect(formatTrackTopologyBadge('point-to-point')).toBe('Point-to-Point Strip');
  });

  it('latches brief menu key taps (Escape, KeyP, ArrowDown, Enter) completed between slow rAF frames', () => {
    const input = new InputManager({ initialContext: 'race' });
    const flow = new RaceFlowController(input);
    flow.setCars(createSampleCars());
    flow.setTracks(createSampleTracks());

    flow.openPause();
    expect(input.getContext()).toBe('menu');

    // Quick Escape tap (keydown + keyup before next poll) resumes cleanly instead of being dropped.
    keyDown(input, 'Escape');
    keyUp(input, 'Escape');
    const escResume = flow.stepInput();
    expect(escResume.command).toEqual({ type: 'resume-race' });
    expect(input.getContext()).toBe('race');

    // Re-open pause and verify quick KeyP tap also resumes cleanly between slow frames.
    flow.openPause();
    keyDown(input, 'KeyP');
    keyUp(input, 'KeyP');
    const keyPResume = flow.stepInput();
    expect(keyPResume.command).toEqual({ type: 'resume-race' });

    // Re-open pause and verify quick ArrowDown + Enter taps navigate and activate Restart cleanly.
    flow.openPause();
    keyDown(input, 'ArrowDown');
    keyUp(input, 'ArrowDown');
    flow.stepInput();
    expect(flow.getSnapshot().focusedPauseItem).toBe('restart');
    keyDown(input, 'Enter');
    keyUp(input, 'Enter');
    const restartCmd = flow.stepInput();
    expect(restartCmd.command).toEqual({ type: 'restart-race' });

    // Verify opposing keys held together in menu still cancel to zero without stray latched edges.
    flow.openPause();
    keyDown(input, 'ArrowUp');
    keyDown(input, 'ArrowDown');
    const menuInput = new MenuInputController(input);
    const cancelledEdges = menuInput.poll();
    expect(cancelledEdges.up).toBe(false);
    expect(cancelledEdges.down).toBe(false);
  });
});
