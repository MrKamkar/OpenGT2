import {
  formatElapsedTime,
  formatNullableLapTime,
  formatPositionLabel,
} from '../drive/driveModel';
import {
  PAUSE_ITEM_ORDER,
  type PauseItemId,
  RESULTS_ITEM_ORDER,
  type RaceFlowCommand,
  type RaceFlowController,
  type RaceFlowSnapshot,
  type RaceSetupItemId,
  type ResultsItemId,
  formatDriveModeLabel,
  formatTrackTopologyBadge,
} from './raceFlowModel';

export interface RaceScreensMountOptions {
  readonly container: HTMLElement;
  readonly controller: RaceFlowController;
  readonly onCommand: (command: RaceFlowCommand) => void;
  readonly onSelectionRender?: (snapshot: RaceFlowSnapshot) => void;
}

export interface RaceScreensHandle {
  render(): void;
  setActive(active: boolean): void;
  dispose(): void;
}

const MENU_PREVENT_SCROLL_CODES: ReadonlySet<string> = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Space',
]);

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== undefined) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

interface SetupRowElements {
  readonly row: HTMLElement;
  readonly valueEl: HTMLElement;
  readonly metaEl: HTMLElement;
  readonly prevBtn: HTMLButtonElement;
  readonly nextBtn: HTMLButtonElement;
}

function createStepperRow(
  itemId: RaceSetupItemId,
  label: string,
  testId: string,
  onFocus: (id: RaceSetupItemId) => void,
  onAdjust: (id: RaceSetupItemId, delta: -1 | 1) => void,
): SetupRowElements {
  const row = el('div', 'ogt2-race-menu-row');
  row.dataset['testid'] = testId;
  row.dataset['menuItem'] = itemId;

  const head = el('div', 'ogt2-race-menu-row-head');
  head.append(el('span', 'ogt2-race-menu-label', label));

  const controls = el('div', 'ogt2-race-stepper');
  const prevBtn = el('button', 'ogt2-button ogt2-button-subtle ogt2-race-step-btn', '◀');
  prevBtn.type = 'button';
  prevBtn.tabIndex = -1;
  prevBtn.setAttribute('aria-label', `Previous ${label}`);

  const valueEl = el('span', 'ogt2-race-step-value', '—');
  valueEl.dataset['testid'] = `${testId}-value`;

  const nextBtn = el('button', 'ogt2-button ogt2-button-subtle ogt2-race-step-btn', '▶');
  nextBtn.type = 'button';
  nextBtn.tabIndex = -1;
  nextBtn.setAttribute('aria-label', `Next ${label}`);

  prevBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    prevBtn.blur();
    onFocus(itemId);
    onAdjust(itemId, -1);
  });
  nextBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    nextBtn.blur();
    onFocus(itemId);
    onAdjust(itemId, 1);
  });
  row.addEventListener('click', () => {
    onFocus(itemId);
  });

  controls.append(prevBtn, valueEl, nextBtn);
  head.append(controls);

  const metaEl = el('div', 'ogt2-race-menu-meta');
  metaEl.dataset['testid'] = `${testId}-meta`;

  row.append(head, metaEl);
  return { row, valueEl, metaEl, prevBtn, nextBtn };
}

/**
 * Mounts the keyboard-navigated `Race Setup`, `Pause Overlay`, and `Race Results` overlays
 * inside Drive Mode's stage (`M10.7`), driven strictly through `RaceFlowController` & `InputManager`.
 */
export function mountRaceScreens(options: RaceScreensMountOptions): RaceScreensHandle {
  const { container, controller, onCommand, onSelectionRender } = options;

  let active = false;
  let disposed = false;
  let rafId: number | null = null;

  const dispatchCommand = (cmd: RaceFlowCommand | null): void => {
    render();
    if (cmd !== null) {
      onCommand(cmd);
    }
  };

  // ----- 1. Race Setup Overlay -----------------------------------------------------------------
  const setupOverlay = el('div', 'ogt2-race-overlay');
  setupOverlay.dataset['testid'] = 'race-setup-overlay';
  setupOverlay.setAttribute('role', 'dialog');
  setupOverlay.setAttribute('aria-label', 'Race Setup');
  setupOverlay.hidden = true;

  const setupCard = el('div', 'ogt2-race-card ogt2-race-setup-card');
  const setupHeader = el('div', 'ogt2-race-card-header');
  setupHeader.append(
    el('span', 'ogt2-badge', 'Race Setup'),
    el('h2', 'ogt2-race-card-title', 'Select Event, Vehicle & Track'),
  );

  const setupList = el('div', 'ogt2-race-menu-list');

  const onFocusSetup = (id: RaceSetupItemId): void => {
    controller.focusSetupItem(id);
    render();
  };
  const onAdjustSetup = (id: RaceSetupItemId, delta: -1 | 1): void => {
    controller.adjustSetupItem(id, delta);
    render();
  };

  const modeRow = createStepperRow(
    'mode',
    'Mode',
    'race-setup-mode',
    onFocusSetup,
    onAdjustSetup,
  );
  const carRow = createStepperRow(
    'car',
    'Vehicle',
    'race-setup-car',
    onFocusSetup,
    onAdjustSetup,
  );
  const paintRow = createStepperRow(
    'paint',
    'Paint Slot',
    'race-setup-paint',
    onFocusSetup,
    onAdjustSetup,
  );
  const trackRow = createStepperRow(
    'track',
    'Track',
    'race-setup-track',
    onFocusSetup,
    onAdjustSetup,
  );
  const ghostRow = createStepperRow(
    'ghost',
    'Ghost Replay',
    'race-setup-ghost',
    onFocusSetup,
    onAdjustSetup,
  );
  const transRow = createStepperRow(
    'transmission',
    'Transmission',
    'race-setup-transmission',
    onFocusSetup,
    onAdjustSetup,
  );

  const startBtn = el('button', 'ogt2-button ogt2-button-primary ogt2-race-start-btn', 'Start Race');
  startBtn.type = 'button';
  startBtn.tabIndex = -1;
  startBtn.dataset['testid'] = 'race-setup-start-btn';
  startBtn.dataset['menuItem'] = 'start';
  startBtn.addEventListener('click', () => {
    startBtn.blur();
    controller.focusSetupItem('start');
    dispatchCommand(controller.confirmStartSession());
  });

  const setupHint = el(
    'p',
    'ogt2-race-kbd-hint',
    'W/S or ↑/↓ Navigate · A/D or ←/→ Change · Enter/Space Confirm · Esc/Backspace Back',
  );

  setupList.append(
    modeRow.row,
    carRow.row,
    paintRow.row,
    trackRow.row,
    ghostRow.row,
    transRow.row,
  );
  setupCard.append(setupHeader, setupList, startBtn, setupHint);
  setupOverlay.append(setupCard);

  // ----- 2. Pause Overlay ----------------------------------------------------------------------
  const pauseOverlay = el('div', 'ogt2-drive-pause-overlay');
  pauseOverlay.dataset['testid'] = 'drive-pause-overlay';
  pauseOverlay.setAttribute('role', 'dialog');
  pauseOverlay.setAttribute('aria-label', 'Paused');
  pauseOverlay.hidden = true;

  const pauseCard = el('div', 'ogt2-drive-pause-card');
  const pauseTitle = el('h2', 'ogt2-drive-pause-title', 'Paused');
  const pauseSub = el(
    'p',
    'ogt2-viewer-hint',
    'W/S or ↑/↓ Select · Enter/Space Confirm · Esc/P Resume',
  );
  const pauseActions = el('div', 'ogt2-race-vertical-actions');

  const pauseButtons = new Map<PauseItemId, HTMLButtonElement>();
  const pauseConfigs: readonly { readonly id: PauseItemId; readonly label: string; readonly testId: string; readonly primary?: boolean }[] = [
    { id: 'resume', label: 'Resume (Esc / P)', testId: 'drive-resume-btn', primary: true },
    { id: 'restart', label: 'Restart (R)', testId: 'drive-pause-reset-btn' },
    { id: 'setup', label: 'Race Setup', testId: 'drive-pause-setup-btn' },
    { id: 'mute', label: 'Mute (M)', testId: 'drive-pause-mute-btn' },
  ];

  for (const cfg of pauseConfigs) {
    const btn = el(
      'button',
      cfg.primary ? 'ogt2-button ogt2-button-primary' : 'ogt2-button',
      cfg.label,
    );
    btn.type = 'button';
    btn.tabIndex = -1;
    btn.dataset['testid'] = cfg.testId;
    btn.dataset['menuItem'] = cfg.id;
    btn.addEventListener('click', () => {
      btn.blur();
      controller.focusPauseItem(cfg.id);
      dispatchCommand(controller.activatePauseItem(cfg.id));
    });
    pauseButtons.set(cfg.id, btn);
    pauseActions.append(btn);
  }

  pauseCard.append(pauseTitle, pauseSub, pauseActions);
  pauseOverlay.append(pauseCard);

  // ----- 3. Race Results Overlay ---------------------------------------------------------------
  const resultsOverlay = el('div', 'ogt2-race-overlay');
  resultsOverlay.dataset['testid'] = 'race-results-overlay';
  resultsOverlay.setAttribute('role', 'dialog');
  resultsOverlay.setAttribute('aria-label', 'Race Results');
  resultsOverlay.hidden = true;

  const resultsCard = el('div', 'ogt2-race-card ogt2-race-results-card');
  const resultsHeader = el('div', 'ogt2-race-card-header');
  const resultsPositionBadge = el('span', 'ogt2-badge', 'FINISH');
  resultsPositionBadge.dataset['testid'] = 'race-results-position';
  const resultsTitle = el('h2', 'ogt2-race-card-title', 'Race Results');
  resultsTitle.dataset['testid'] = 'race-results-title';
  const resultsBadges = el('div', 'ogt2-race-results-badges');
  resultsBadges.dataset['testid'] = 'race-results-badges';
  resultsHeader.append(resultsPositionBadge, resultsTitle, resultsBadges);

  const resultsSummary = el('div', 'ogt2-race-results-summary');
  const totalTimeVal = el('strong', 'ogt2-race-metric-val', '--:--.--');
  totalTimeVal.dataset['testid'] = 'race-results-total-time';
  const bestLapVal = el('strong', 'ogt2-race-metric-val is-best', '--:--.--');
  bestLapVal.dataset['testid'] = 'race-results-best-lap';
  const recordMetaVal = el('strong', 'ogt2-race-metric-val', '--:--.--');
  recordMetaVal.dataset['testid'] = 'race-results-track-record';

  const makeMetricBox = (label: string, valEl: HTMLElement): HTMLElement => {
    const box = el('div', 'ogt2-race-metric-box');
    box.append(el('span', 'ogt2-race-menu-label', label), valEl);
    return box;
  };
  resultsSummary.append(
    makeMetricBox('Total Time', totalTimeVal),
    makeMetricBox('Best Lap', bestLapVal),
    makeMetricBox('Track Best Lap', recordMetaVal),
  );

  const lapBreakdownWrap = el('div', 'ogt2-race-laps-row');
  lapBreakdownWrap.dataset['testid'] = 'race-results-laps';

  const standingsTable = el('table', 'ogt2-race-standings-table');
  standingsTable.dataset['testid'] = 'race-results-standings';
  const thead = document.createElement('thead');
  const headerRow = document.createElement('tr');
  for (const col of ['Pos', 'Vehicle', 'Laps', 'Best Lap', 'Total']) {
    headerRow.append(el('th', undefined, col));
  }
  thead.append(headerRow);
  const standingsBody = document.createElement('tbody');
  standingsTable.append(thead, standingsBody);

  const resultsActions = el('div', 'ogt2-race-horizontal-actions');
  const resultsButtons = new Map<ResultsItemId, HTMLButtonElement>();
  const resultsConfigs: readonly { readonly id: ResultsItemId; readonly label: string; readonly testId: string; readonly primary?: boolean }[] = [
    { id: 'race-again', label: 'Race Again', testId: 'race-results-again-btn', primary: true },
    { id: 'setup', label: 'Change Car / Track', testId: 'race-results-setup-btn' },
  ];

  for (const cfg of resultsConfigs) {
    const btn = el(
      'button',
      cfg.primary ? 'ogt2-button ogt2-button-primary' : 'ogt2-button',
      cfg.label,
    );
    btn.type = 'button';
    btn.tabIndex = -1;
    btn.dataset['testid'] = cfg.testId;
    btn.dataset['menuItem'] = cfg.id;
    btn.addEventListener('click', () => {
      btn.blur();
      controller.focusResultsItem(cfg.id);
      dispatchCommand(controller.activateResultsItem(cfg.id));
    });
    resultsButtons.set(cfg.id, btn);
    resultsActions.append(btn);
  }

  const resultsHint = el(
    'p',
    'ogt2-race-kbd-hint',
    'A/D or ←/→ Select · Enter/Space Confirm · Esc/Backspace Race Setup',
  );

  resultsCard.append(
    resultsHeader,
    resultsSummary,
    lapBreakdownWrap,
    standingsTable,
    resultsActions,
    resultsHint,
  );
  resultsOverlay.append(resultsCard);

  container.append(setupOverlay, pauseOverlay, resultsOverlay);

  // ----- Prevent browser scrolling on menu arrows/Space when an overlay is open ----------------
  const handleWindowKeyDown = (event: KeyboardEvent): void => {
    if (disposed || !active || controller.getScreen() === 'none') {
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey) {
      return;
    }
    if (MENU_PREVENT_SCROLL_CODES.has(event.code)) {
      event.preventDefault();
    }
  };
  window.addEventListener('keydown', handleWindowKeyDown);

  // ----- Render Synchronizer -------------------------------------------------------------------
  const applyFocusStyle = (node: HTMLElement, focused: boolean): void => {
    node.classList.toggle('is-kb-focused', focused);
    node.dataset['focused'] = focused ? 'true' : 'false';
  };

  const renderSetup = (snap: RaceFlowSnapshot): void => {
    const { selection, selectedCar, selectedTrack, focusedSetupItem } = snap;
    modeRow.valueEl.textContent = formatDriveModeLabel(selection.sessionMode);
    modeRow.metaEl.textContent =
      selection.sessionMode === 'race'
        ? '6-car standing grid on closed circuits (3 laps)'
        : selection.sessionMode === 'time-trial'
          ? 'Solo timed laps with automatic ghost recording & playback'
          : 'Open practice session with live lap timing';
    applyFocusStyle(modeRow.row, focusedSetupItem === 'mode');

    if (selectedCar !== null) {
      carRow.valueEl.textContent = selectedCar.displayName;
      const parts: string[] = [];
      if (selectedCar.stats.ps !== null) {
        parts.push(`${String(selectedCar.stats.ps)} PS`);
      }
      if (selectedCar.stats.weightKg !== null) {
        parts.push(`${String(selectedCar.stats.weightKg)} kg`);
      }
      parts.push(selectedCar.stats.drivetrain);
      parts.push(selectedCar.stats.aspiration);
      if (selectedCar.stats.yearLabel !== null) {
        parts.push(selectedCar.stats.yearLabel);
      }
      carRow.metaEl.textContent = parts.join(' · ');
    } else {
      carRow.valueEl.textContent = 'Loading catalog…';
      carRow.metaEl.textContent = '';
    }
    applyFocusStyle(carRow.row, focusedSetupItem === 'car');

    const showPaint = selectedCar !== null && selectedCar.paintCount > 1;
    paintRow.row.hidden = !showPaint;
    if (showPaint && selectedCar !== null) {
      paintRow.valueEl.textContent = `Slot ${String(selection.paintIndex + 1)} / ${String(selectedCar.paintCount)}`;
      paintRow.metaEl.textContent = 'Authentic CDP palette slot';
      applyFocusStyle(paintRow.row, focusedSetupItem === 'paint');
    }

    if (selectedTrack !== null) {
      trackRow.valueEl.textContent = selectedTrack.stem;
      const trackParts: string[] = [formatTrackTopologyBadge(selectedTrack.topology)];
      if (selectedTrack.lengthMeters !== null && selectedTrack.lengthMeters > 0) {
        trackParts.push(`${(selectedTrack.lengthMeters / 1000).toFixed(2)} km`);
      }
      if (selectedTrack.bestLapSec !== null) {
        trackParts.push(`Best Lap ${formatNullableLapTime(selectedTrack.bestLapSec)}`);
      }
      if (selectedTrack.bestRaceTimeSec !== null) {
        trackParts.push(`Best Race ${formatNullableLapTime(selectedTrack.bestRaceTimeSec)}`);
      }
      if (!selectedTrack.hasGhost) {
        trackParts.push('No ghost saved');
      }
      trackRow.metaEl.textContent = trackParts.join(' · ');
    } else {
      trackRow.valueEl.textContent = 'No tracks';
      trackRow.metaEl.textContent = '';
    }
    applyFocusStyle(trackRow.row, focusedSetupItem === 'track');

    const showGhost = selectedTrack !== null && selectedTrack.hasGhost;
    ghostRow.row.hidden = !showGhost;
    if (showGhost && selectedTrack !== null) {
      ghostRow.valueEl.textContent = selection.ghostEnabled ? 'On' : 'Off';
      ghostRow.metaEl.textContent =
        selectedTrack.ghostBestLapSec !== null
          ? `Saved track ghost · Best Lap ${formatNullableLapTime(selectedTrack.ghostBestLapSec)}`
          : 'Saved track ghost available';
      applyFocusStyle(ghostRow.row, focusedSetupItem === 'ghost');
    }

    transRow.valueEl.textContent =
      selection.transmissionMode === 'auto' ? 'Auto (AT)' : 'Manual (MT · Q/E)';
    transRow.metaEl.textContent =
      selection.transmissionMode === 'auto'
        ? 'Automatic shifting'
        : 'Manual shifts via Q (down) / E (up)';
    applyFocusStyle(transRow.row, focusedSetupItem === 'transmission');

    startBtn.textContent =
      selection.sessionMode === 'race'
        ? 'Start Race'
        : selection.sessionMode === 'time-trial'
          ? 'Start Time Trial'
          : 'Start Free Drive';
    startBtn.disabled = selectedCar === null || selectedTrack === null;
    applyFocusStyle(startBtn, focusedSetupItem === 'start');
  };

  const renderPause = (snap: RaceFlowSnapshot): void => {
    const muteButton = pauseButtons.get('mute');
    if (muteButton !== undefined) {
      muteButton.textContent = snap.muted ? 'Unmute (M)' : 'Mute (M)';
    }
    for (const id of PAUSE_ITEM_ORDER) {
      const btn = pauseButtons.get(id);
      if (btn !== undefined) {
        applyFocusStyle(btn, snap.focusedPauseItem === id);
      }
    }
  };

  const renderResults = (snap: RaceFlowSnapshot): void => {
    const res = snap.results;
    if (res !== null) {
      resultsPositionBadge.textContent =
        res.totalRacers > 1
          ? `P${formatPositionLabel(res.playerPosition, res.totalRacers)}`
          : 'FINISH';
      resultsTitle.textContent = `${res.trackStem} — ${res.carName}`;

      resultsBadges.replaceChildren();
      if (res.isNewBestRace) {
        resultsBadges.append(el('span', 'ogt2-race-pb-badge is-gold', 'NEW BEST RACE'));
      }
      if (res.isNewBestLap) {
        resultsBadges.append(el('span', 'ogt2-race-pb-badge is-green', 'NEW BEST LAP'));
      }
      if (res.ghostSaved) {
        resultsBadges.append(el('span', 'ogt2-race-pb-badge is-cyan', 'GHOST SAVED'));
      }

      totalTimeVal.textContent = formatNullableLapTime(res.totalTimeSec);
      bestLapVal.textContent = formatNullableLapTime(res.bestLapTimeSec);
      recordMetaVal.textContent = formatNullableLapTime(res.savedTrackBestLapSec);

      lapBreakdownWrap.replaceChildren();
      if (res.lapTimesSec.length > 0) {
        for (let i = 0; i < res.lapTimesSec.length; i += 1) {
          const lapSec = res.lapTimesSec[i]!;
          const isBest =
            res.bestLapTimeSec !== null && Math.abs(lapSec - res.bestLapTimeSec) < 1e-4;
          const chip = el(
            'span',
            isBest ? 'ogt2-race-lap-chip is-best' : 'ogt2-race-lap-chip',
            `Lap ${String(i + 1)}: ${formatElapsedTime(lapSec)}`,
          );
          lapBreakdownWrap.append(chip);
        }
      }

      standingsBody.replaceChildren();
      for (const row of res.standings) {
        const tr = document.createElement('tr');
        if (row.isPlayer) {
          tr.className = 'is-player';
        }
        tr.append(
          el('td', undefined, String(row.position)),
          el('td', undefined, row.isPlayer ? `${row.label} (You)` : row.label),
          el('td', undefined, String(row.completedLaps)),
          el('td', undefined, formatNullableLapTime(row.bestLapTimeSec)),
          el(
            'td',
            undefined,
            row.finished && row.finishTimeSec !== null
              ? formatElapsedTime(row.finishTimeSec)
              : 'Running',
          ),
        );
        standingsBody.append(tr);
      }
    }

    for (const id of RESULTS_ITEM_ORDER) {
      const btn = resultsButtons.get(id);
      if (btn !== undefined) {
        applyFocusStyle(btn, snap.focusedResultsItem === id);
      }
    }
  };

  const render = (): void => {
    if (disposed) {
      return;
    }
    const snap = controller.getSnapshot();
    setupOverlay.hidden = !active || snap.screen !== 'setup';
    pauseOverlay.hidden = !active || snap.screen !== 'pause';
    resultsOverlay.hidden = !active || snap.screen !== 'results';

    if (snap.screen === 'setup') {
      renderSetup(snap);
    } else if (snap.screen === 'pause') {
      renderPause(snap);
    } else if (snap.screen === 'results') {
      renderResults(snap);
    }
    onSelectionRender?.(snap);
    syncPollLoop();
  };

  const pollFrame = (): void => {
    rafId = null;
    if (disposed || !active || controller.getScreen() === 'none') {
      return;
    }
    const result = controller.stepInput();
    if (result.changed || result.command !== null) {
      dispatchCommand(result.command);
    }
    if (!disposed && active && controller.getScreen() !== 'none') {
      rafId = requestAnimationFrame(pollFrame);
    }
  };

  const syncPollLoop = (): void => {
    const shouldPoll =
      !disposed &&
      active &&
      controller.getScreen() !== 'none' &&
      typeof requestAnimationFrame === 'function';
    if (shouldPoll && rafId === null) {
      rafId = requestAnimationFrame(pollFrame);
    } else if (!shouldPoll && rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  return {
    render,
    setActive(nextActive: boolean): void {
      if (disposed) {
        return;
      }
      active = nextActive;
      render();
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      window.removeEventListener('keydown', handleWindowKeyDown);
      setupOverlay.remove();
      pauseOverlay.remove();
      resultsOverlay.remove();
    },
  };
}
