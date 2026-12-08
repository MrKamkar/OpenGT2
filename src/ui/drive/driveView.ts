import type { AssetRepository, TrackAssetEntry } from '../../assets';
import type { AudioMixer, AudioMixerSnapshot } from '../../audio';
import type { InputManager } from '../../core/input';
import {
  type CarCatalogEntry,
  type GtdbRegionVariant,
  selectDefaultGtdbVariant,
} from '../../formats/gtdb';
import type { RaceOpponentCandidate, RacePhase } from '../../game';
import {
  DEFAULT_TOUCH_CONTROLS_MODE,
  type GhostStore,
  type LocalStore,
  type TouchControlsVisibilityMode,
  type UserPreferences,
} from '../../io';
import { type DynoCurveResult } from '../../physics';
import {
  CHASE_CAMERA_PRESETS,
  type DriveDebugStats,
  type DriveSession,
  type DriveSessionSnapshot,
  type DriveTelemetrySnapshot,
  HD_QUALITY_PRESET_OPTIONS,
  formatResolvedProfileLabel,
  isValidHdQualityPreset,
} from '../../renderer';
import type { LoadCarCatalogFn } from '../carCatalog';
import {
  PS1_VIEWER_RESOLUTION_OPTIONS,
  buildCarBodyOptions,
  filterViewerCars,
  findInitialViewableCar,
  formatPaintSlotLabel,
  samplePaintSlotPreviewCss,
} from '../carViewer/carViewerModel';
import {
  RaceFlowController,
  type RaceFlowCommand,
  type RaceResultsData,
  type RaceSetupCarOption,
  type RaceSetupTrackOption,
  buildRaceSetupCarStats,
  mountRaceScreens,
} from '../race';
import {
  computeRpmFillFraction,
  formatElapsedTime,
  formatGearLabel,
  formatLapCounter,
  formatNullableLapTime,
  formatPositionLabel,
  formatRaceCueLabel,
  formatRpm,
  formatSpeedKph,
  isRedlineRpm,
} from './driveModel';
import {
  buildDynoCurveFromSpec,
  formatDynoSummary,
  renderDynoChart,
} from './dynoChart';
import { mountTouchOverlay } from '../touch';

export interface DriveViewMountOptions {
  readonly container: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly fileName: string;
  readonly variants: readonly GtdbRegionVariant[];
  readonly loadCarCatalog: LoadCarCatalogFn;
  readonly assetRepository: AssetRepository;
  readonly inputManager: InputManager;
  readonly ghostStore?: GhostStore;
  readonly localStore?: LocalStore;
  readonly session: DriveSession;
  readonly audioMixer?: AudioMixer;
  readonly debugMode: boolean;
  readonly onSwitchToCarViewer: () => void;
  readonly onSwitchToTrackViewer: () => void;
  readonly onSwitchToInspector: () => void;
  readonly onOpenKeyBindings?: () => void;
  readonly onResetFile: () => void;
  readonly onResetSettings?: () => void;
}

export interface DriveViewHandle {
  setVisible(visible: boolean): void;
  ensureInitialSessionLoaded(): void;
  refreshTrackRecords(): void;
  syncPreferences(prefs: UserPreferences): void;
  updateState(snapshot: DriveSessionSnapshot): void;
  updateTelemetry(telemetry: DriveTelemetrySnapshot): void;
  updateDebugStats(stats: DriveDebugStats): void;
  dispose(): void;
}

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

/**
 * Full-viewport Drive Mode overlay (`M9.9`):
 * 4-tab navigation (`Cars 3D | Tracks | Drive | Inspector`), car + track selector,
 * Auto/Manual transmission toggle, HD <-> PS1 pipeline switch, standard-font driving HUD,
 * pause overlay, toggleable Dyno chart slot (M9.10), and `?debug=1` telemetry.
 */
export function mountDriveView(options: DriveViewMountOptions): DriveViewHandle {
  const {
    container,
    canvas,
    fileName,
    variants,
    loadCarCatalog,
    assetRepository,
    inputManager,
    ghostStore,
    localStore,
    session,
    audioMixer,
    debugMode,
    onSwitchToCarViewer,
    onSwitchToTrackViewer,
    onSwitchToInspector,
    onOpenKeyBindings,
    onResetFile,
    onResetSettings,
  } = options;

  const hud = el('section', 'ogt2-viewer-hud');
  hud.dataset['testid'] = 'drive-view';
  hud.setAttribute('aria-label', 'Drive Mode');
  hud.hidden = true;
  container.append(hud);

  const allTracks: readonly TrackAssetEntry[] = assetRepository.trackAssetIndex.listTracks();
  const volFingerprint = assetRepository.volInfo.fingerprint;
  const savedPrefs = localStore?.loadPreferences() ?? null;
  let activeVariant = selectDefaultGtdbVariant(variants) ?? variants[0];
  let viewableCars: CarCatalogEntry[] = [];
  let opponentCandidates: RaceOpponentCandidate[] = [];
  let selectedCar: CarCatalogEntry | null = null;
  let selectedBodyCode: string | null = null;
  const matchedSavedTrack =
    savedPrefs?.lastTrackStem !== null && savedPrefs?.lastTrackStem !== undefined
      ? allTracks.find((t) => t.stem === savedPrefs.lastTrackStem)
      : undefined;
  let selectedTrackStem: string | null = matchedSavedTrack?.stem ?? allTracks[0]?.stem ?? null;
  let selectedColorSlot = savedPrefs?.lastPaintIndex ?? 0;

  if (savedPrefs !== null) {
    session.setTransmissionMode(savedPrefs.transmissionMode);
    session.setAbsEnabled(savedPrefs.absEnabled);
    session.setPs1Resolution(savedPrefs.ps1Width, savedPrefs.ps1Height);
    session.setPs1Dithering(savedPrefs.ps1Dithering);
    session.setCrtFilterEnabled(savedPrefs.crtFilterEnabled);
    session.setHdAspectMode(savedPrefs.hdAspectMode);
    session.setHdQualitySettings(savedPrefs.hdQuality);
    session.setGhostEnabled(savedPrefs.ghostEnabled);
  }
  let lastPaintModelRef: unknown = null;
  let visible = false;
  let disposed = false;
  let initialLoadTriggered = false;
  let catalogAbort: AbortController | null = null;
  let drawerCollapsed = typeof window !== 'undefined' && window.innerWidth <= 960;
  let touchControlsMode: TouchControlsVisibilityMode =
    savedPrefs?.touchControlsMode ?? DEFAULT_TOUCH_CONTROLS_MODE;
  let currentPaused = false;
  let prevRacePhase: RacePhase = 'grid';
  let prevGhostSaved = false;
  let dynoOpen = false;
  let activeDynoCurve: DynoCurveResult | null = null;
  let lastDynoSpecRef: unknown = null;
  let lastEngineRpm = 0;

  const raceFlow = new RaceFlowController(inputManager);
  const initialTrackOptions: RaceSetupTrackOption[] = allTracks.map((t) => {
    const rec = localStore?.getTrackRecord(volFingerprint, t.stem) ?? null;
    return {
      stem: t.stem,
      compressedBytes: t.totalCompressedBytes,
      topology: 'unknown',
      lengthMeters: null,
      hasGhost: false,
      ghostBestLapSec: null,
      bestLapSec: rec?.bestLapSec ?? null,
      bestRaceTimeSec: rec?.bestRaceTimeSec ?? null,
    };
  });
  raceFlow.setTracks(initialTrackOptions, selectedTrackStem);

  const refocusCanvas = (controlToBlur?: HTMLElement): void => {
    controlToBlur?.blur();
    if (visible && !currentPaused && raceFlow.getScreen() === 'none') {
      canvas.focus({ preventScroll: true });
    }
  };

  // ----- Top Navigation Bar --------------------------------------------------------------------
  const topbar = el('header', 'ogt2-viewer-topbar');
  topbar.dataset['testid'] = 'drive-topbar';

  const brandGroup = el('div', 'ogt2-viewer-brand');
  brandGroup.append(
    el('span', 'ogt2-badge', 'OpenGT2'),
    el('span', 'ogt2-viewer-filename', fileName),
  );

  const navTabs = el('div', 'ogt2-viewer-nav');
  navTabs.setAttribute('role', 'tablist');
  navTabs.setAttribute('aria-label', 'Application mode');

  const carsTabBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Cars 3D');
  carsTabBtn.type = 'button';
  carsTabBtn.dataset['testid'] = 'nav-mode-viewer';
  carsTabBtn.setAttribute('role', 'tab');
  carsTabBtn.setAttribute('aria-selected', 'false');
  carsTabBtn.addEventListener('click', onSwitchToCarViewer);

  const tracksTabBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Tracks');
  tracksTabBtn.type = 'button';
  tracksTabBtn.dataset['testid'] = 'nav-mode-tracks';
  tracksTabBtn.setAttribute('role', 'tab');
  tracksTabBtn.setAttribute('aria-selected', 'false');
  tracksTabBtn.addEventListener('click', onSwitchToTrackViewer);

  const driveTabBtn = el('button', 'ogt2-button ogt2-button-subtle is-active', 'Drive');
  driveTabBtn.type = 'button';
  driveTabBtn.dataset['testid'] = 'nav-mode-drive';
  driveTabBtn.setAttribute('role', 'tab');
  driveTabBtn.setAttribute('aria-selected', 'true');

  const inspectorTabBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Inspector');
  inspectorTabBtn.type = 'button';
  inspectorTabBtn.dataset['testid'] = 'nav-mode-inspector';
  inspectorTabBtn.setAttribute('role', 'tab');
  inspectorTabBtn.setAttribute('aria-selected', 'false');
  inspectorTabBtn.addEventListener('click', onSwitchToInspector);

  navTabs.append(carsTabBtn, tracksTabBtn, driveTabBtn, inspectorTabBtn);

  const topbarActions = el('div', 'ogt2-viewer-topbar-actions');
  const keysBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Keys');
  keysBtn.type = 'button';
  keysBtn.dataset['testid'] = 'drive-open-keybindings';
  keysBtn.hidden = onOpenKeyBindings === undefined;
  const onOpenKeysClick = (): void => {
    keysBtn.blur();
    onOpenKeyBindings?.();
  };
  keysBtn.addEventListener('click', onOpenKeysClick);

  const resetFileBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Change File');
  resetFileBtn.type = 'button';
  resetFileBtn.dataset['testid'] = 'drive-reset-file';
  resetFileBtn.addEventListener('click', onResetFile);

  topbarActions.append(keysBtn, resetFileBtn);
  topbar.append(brandGroup, navTabs, topbarActions);

  // ----- Main Workspace Grid (Left Controls | Center Stage & HUD | Right Telemetry) ------------
  const workspace = el('div', 'ogt2-drive-workspace');

  // Left Setup Drawer
  const drawer = el('aside', 'ogt2-viewer-panel ogt2-drive-drawer');
  drawer.dataset['testid'] = 'drive-setup-panel';

  const drawerHeader = el('div', 'ogt2-viewer-panel-header');
  drawerHeader.append(el('h2', 'ogt2-viewer-panel-title', 'Drive Setup'));
  const collapseBtn = el(
    'button',
    'ogt2-button ogt2-button-subtle ogt2-viewer-collapse',
    drawerCollapsed ? 'Show' : 'Hide',
  );
  collapseBtn.type = 'button';
  collapseBtn.dataset['testid'] = 'drive-drawer-toggle';
  drawerHeader.append(collapseBtn);

  const drawerBody = el('div', 'ogt2-viewer-sidebar-body');
  drawerBody.hidden = drawerCollapsed;

  // Region variant selector (when multiple regions exist)
  const regionRow = el('div', 'ogt2-viewer-field');
  const regionLabel = el('label', 'ogt2-viewer-label', 'Database Region');
  regionLabel.htmlFor = 'ogt2-drive-region';
  const regionSelect = el('select', 'ogt2-viewer-select');
  regionSelect.id = 'ogt2-drive-region';
  regionSelect.name = 'driveRegion';
  regionSelect.dataset['testid'] = 'drive-region-select';
  for (const variant of variants) {
    const opt = document.createElement('option');
    opt.value = variant.id;
    opt.textContent = variant.label;
    if (activeVariant !== undefined && variant.id === activeVariant.id) {
      opt.selected = true;
    }
    regionSelect.append(opt);
  }
  regionRow.append(regionLabel, regionSelect);
  if (variants.length <= 1) {
    regionRow.hidden = true;
  }

  // Car selector
  const carRow = el('div', 'ogt2-viewer-field');
  const carLabel = el('label', 'ogt2-viewer-label', 'Vehicle');
  carLabel.htmlFor = 'ogt2-drive-car';
  const carSelect = el('select', 'ogt2-viewer-select');
  carSelect.id = 'ogt2-drive-car';
  carSelect.name = 'driveCar';
  carSelect.dataset['testid'] = 'drive-car-select';
  carRow.append(carLabel, carSelect);

  // Paint swatches
  const paintField = el('div', 'ogt2-viewer-field');
  paintField.append(el('span', 'ogt2-viewer-label', 'Paint Color'));
  const paintSwatches = el('div', 'ogt2-viewer-swatches');
  paintSwatches.dataset['testid'] = 'drive-paint-swatches';
  const paintLabelText = el('span', 'ogt2-viewer-count', '—');
  paintField.append(paintSwatches, paintLabelText);

  // Track selector
  const trackRow = el('div', 'ogt2-viewer-field');
  const trackLabel = el('label', 'ogt2-viewer-label', 'Track (.tro)');
  trackLabel.htmlFor = 'ogt2-drive-track';
  const trackSelect = el('select', 'ogt2-viewer-select');
  trackSelect.id = 'ogt2-drive-track';
  trackSelect.name = 'driveTrack';
  trackSelect.dataset['testid'] = 'drive-track-select';
  for (const track of allTracks) {
    const opt = document.createElement('option');
    opt.value = track.stem;
    opt.textContent = track.stem;
    if (track.stem === selectedTrackStem) {
      opt.selected = true;
    }
    trackSelect.append(opt);
  }
  trackRow.append(trackLabel, trackSelect);

  // Session Mode toggle (Free Drive / Time Trial / Race)
  const openSetupBtn = el('button', 'ogt2-button ogt2-button-primary', 'Race Setup (Car / Track)');
  openSetupBtn.type = 'button';
  openSetupBtn.dataset['testid'] = 'drive-open-setup-btn';

  const sessionModeField = el('div', 'ogt2-viewer-field');
  sessionModeField.append(el('span', 'ogt2-viewer-label', 'Session Mode'));
  const sessionModeSeg = el('div', 'ogt2-viewer-seg ogt2-drive-mode-seg');
  const freeDriveBtn = el('button', 'ogt2-button ogt2-button-subtle is-active', 'Free Drive');
  freeDriveBtn.type = 'button';
  freeDriveBtn.dataset['testid'] = 'drive-session-free';
  const timeTrialBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Time Trial');
  timeTrialBtn.type = 'button';
  timeTrialBtn.dataset['testid'] = 'drive-session-tt';
  const raceModeBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Race (3 Laps)');
  raceModeBtn.type = 'button';
  raceModeBtn.dataset['testid'] = 'drive-session-race';
  sessionModeSeg.append(freeDriveBtn, timeTrialBtn, raceModeBtn);
  sessionModeField.append(sessionModeSeg);

  // Ghost Replay toggle
  const ghostField = el('div', 'ogt2-viewer-field');
  ghostField.append(el('span', 'ogt2-viewer-label', 'Ghost Car'));
  const ghostSeg = el('div', 'ogt2-viewer-seg');
  const ghostOnBtn = el('button', 'ogt2-button ogt2-button-subtle is-active', 'Ghost On');
  ghostOnBtn.type = 'button';
  ghostOnBtn.dataset['testid'] = 'drive-ghost-on';
  const ghostOffBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Ghost Off');
  ghostOffBtn.type = 'button';
  ghostOffBtn.dataset['testid'] = 'drive-ghost-off';
  ghostSeg.append(ghostOnBtn, ghostOffBtn);
  const ghostMetaText = el('span', 'ogt2-viewer-count', 'No ghost saved for this track');
  ghostMetaText.dataset['testid'] = 'drive-ghost-meta';
  const clearRecordsBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Reset Track Records & Ghosts');
  clearRecordsBtn.type = 'button';
  clearRecordsBtn.dataset['testid'] = 'drive-clear-records-btn';
  ghostField.append(ghostSeg, ghostMetaText, clearRecordsBtn);

  // Transmission toggle (Auto / Manual)
  const transField = el('div', 'ogt2-viewer-field');
  transField.append(el('span', 'ogt2-viewer-label', 'Transmission'));
  const transSeg = el('div', 'ogt2-viewer-seg');
  const autoTransBtn = el('button', 'ogt2-button ogt2-button-subtle is-active', 'Auto');
  autoTransBtn.type = 'button';
  autoTransBtn.dataset['testid'] = 'drive-trans-auto';
  const manualTransBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Manual (Q/E)');
  manualTransBtn.type = 'button';
  manualTransBtn.dataset['testid'] = 'drive-trans-manual';
  transSeg.append(autoTransBtn, manualTransBtn);
  transField.append(transSeg);

  // ABS toggle (On / Off)
  const absField = el('div', 'ogt2-viewer-field');
  absField.append(el('span', 'ogt2-viewer-label', 'ABS'));
  const absSeg = el('div', 'ogt2-viewer-seg');
  const absOnBtn = el('button', 'ogt2-button ogt2-button-subtle is-active', 'On');
  absOnBtn.type = 'button';
  absOnBtn.dataset['testid'] = 'drive-abs-on';
  const absOffBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Off');
  absOffBtn.type = 'button';
  absOffBtn.dataset['testid'] = 'drive-abs-off';
  absSeg.append(absOnBtn, absOffBtn);
  absField.append(absSeg);

  // Render Mode toggle (HD / PS1)
  const modeField = el('div', 'ogt2-viewer-field');
  modeField.append(el('span', 'ogt2-viewer-label', 'Render Mode'));
  const modeSeg = el('div', 'ogt2-viewer-seg');
  const hdModeBtn = el('button', 'ogt2-button ogt2-button-subtle is-active', 'HD Remaster');
  hdModeBtn.type = 'button';
  hdModeBtn.dataset['testid'] = 'drive-mode-hd';
  const ps1ModeBtn = el('button', 'ogt2-button ogt2-button-subtle', 'PS1');
  ps1ModeBtn.type = 'button';
  ps1ModeBtn.dataset['testid'] = 'drive-mode-ps1';
  modeSeg.append(hdModeBtn, ps1ModeBtn);
  modeField.append(modeSeg);

  // PS1 sub-options
  const ps1Box = el('div', 'ogt2-viewer-ps1-options');
  ps1Box.dataset['testid'] = 'drive-ps1-options';
  ps1Box.hidden = true;

  const resLabel = el('label', 'ogt2-viewer-label', 'Internal Resolution');
  resLabel.htmlFor = 'ogt2-drive-ps1-res';
  const resSelect = el('select', 'ogt2-viewer-select');
  resSelect.id = 'ogt2-drive-ps1-res';
  resSelect.name = 'drivePs1Resolution';
  resSelect.dataset['testid'] = 'drive-ps1-resolution';
  for (const preset of PS1_VIEWER_RESOLUTION_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = `${String(preset.width)}x${String(preset.height)}`;
    opt.textContent = preset.label;
    resSelect.append(opt);
  }

  const ditherRow = el('label', 'ogt2-viewer-check');
  ditherRow.htmlFor = 'ogt2-drive-ps1-dither';
  const ditherCheck = document.createElement('input');
  ditherCheck.type = 'checkbox';
  ditherCheck.id = 'ogt2-drive-ps1-dither';
  ditherCheck.name = 'drivePs1Dither';
  ditherCheck.dataset['testid'] = 'drive-ps1-dither';
  ditherCheck.checked = true;
  ditherRow.append(ditherCheck, el('span', undefined, '4×4 Dithering + 15-bit'));

  ps1Box.append(resLabel, resSelect, ditherRow);

  // HD Quality Preset (Auto / Low / Medium / High / Ultra)
  const hdQualityField = el('div', 'ogt2-viewer-field');
  hdQualityField.dataset['testid'] = 'drive-hd-quality-field';
  const hdQualityLabel = el('label', 'ogt2-viewer-label', 'HD Quality');
  hdQualityLabel.htmlFor = 'ogt2-drive-hd-quality';
  const hdQualitySelect = el('select', 'ogt2-viewer-select');
  hdQualitySelect.id = 'ogt2-drive-hd-quality';
  hdQualitySelect.name = 'driveHdQuality';
  hdQualitySelect.dataset['testid'] = 'drive-hd-quality-select';
  for (const preset of HD_QUALITY_PRESET_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = preset.label;
    hdQualitySelect.append(opt);
  }
  const hdQualityMeta = el('span', 'ogt2-viewer-count', 'Profile: Auto');
  hdQualityMeta.dataset['testid'] = 'drive-hd-quality-profile';
  hdQualityField.append(hdQualityLabel, hdQualitySelect, hdQualityMeta);

  // HD Aspect Mode (Widescreen / Classic 4:3)
  const hdAspectField = el('div', 'ogt2-viewer-field');
  hdAspectField.dataset['testid'] = 'drive-hd-aspect-field';
  hdAspectField.append(el('span', 'ogt2-viewer-label', 'HD Aspect'));
  const hdAspectSeg = el('div', 'ogt2-viewer-seg');
  const hdWideBtn = el('button', 'ogt2-button ogt2-button-subtle is-active', 'Widescreen');
  hdWideBtn.type = 'button';
  hdWideBtn.dataset['testid'] = 'drive-hd-aspect-widescreen';
  hdWideBtn.setAttribute('aria-pressed', 'true');
  const hd43Btn = el('button', 'ogt2-button ogt2-button-subtle', 'Classic 4:3');
  hd43Btn.type = 'button';
  hd43Btn.dataset['testid'] = 'drive-hd-aspect-4-3';
  hd43Btn.setAttribute('aria-pressed', 'false');
  hdAspectSeg.append(hdWideBtn, hd43Btn);
  hdAspectField.append(hdAspectSeg);

  // CRT Post-Process Filter (off by default, available in PS1 and HD)
  const crtRow = el('label', 'ogt2-viewer-check');
  crtRow.htmlFor = 'ogt2-drive-crt-filter';
  const crtCheck = document.createElement('input');
  crtCheck.type = 'checkbox';
  crtCheck.id = 'ogt2-drive-crt-filter';
  crtCheck.name = 'driveCrtFilter';
  crtCheck.dataset['testid'] = 'drive-crt-filter';
  crtCheck.checked = false;
  crtRow.append(crtCheck, el('span', undefined, 'CRT Post-Process'));

  // Touch Controls visibility policy (`M12.4`: Auto / On / Off)
  const touchField = el('div', 'ogt2-viewer-field');
  touchField.dataset['testid'] = 'drive-touch-mode-field';
  touchField.append(el('span', 'ogt2-viewer-label', 'Touch Controls'));
  const touchSeg = el('div', 'ogt2-viewer-seg ogt2-drive-mode-seg');
  const touchAutoBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Auto');
  touchAutoBtn.type = 'button';
  touchAutoBtn.dataset['testid'] = 'drive-touch-auto';
  const touchOnBtn = el('button', 'ogt2-button ogt2-button-subtle', 'On');
  touchOnBtn.type = 'button';
  touchOnBtn.dataset['testid'] = 'drive-touch-on';
  const touchOffBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Off');
  touchOffBtn.type = 'button';
  touchOffBtn.dataset['testid'] = 'drive-touch-off';
  touchSeg.append(touchAutoBtn, touchOnBtn, touchOffBtn);
  touchField.append(touchSeg);

  // Quick actions row (Camera C, Reset R, Pause P)
  const actionRow = el('div', 'ogt2-drive-action-row');
  const cameraBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Camera (C)');
  cameraBtn.type = 'button';
  cameraBtn.dataset['testid'] = 'drive-camera-btn';

  const resetCarBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Reset (R)');
  resetCarBtn.type = 'button';
  resetCarBtn.dataset['testid'] = 'drive-reset-car-btn';

  const pauseBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Pause (P)');
  pauseBtn.type = 'button';
  pauseBtn.dataset['testid'] = 'drive-pause-btn';
  actionRow.append(cameraBtn, resetCarBtn, pauseBtn);

  // Dyno panel slot (M9.10)
  const dynoSlot = el('div', 'ogt2-drive-dyno-slot');
  dynoSlot.dataset['testid'] = 'drive-dyno-slot';
  const dynoToggleBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Dyno Chart');
  dynoToggleBtn.type = 'button';
  dynoToggleBtn.dataset['testid'] = 'drive-dyno-toggle';
  const dynoBody = el('div', 'ogt2-drive-dyno-body');
  dynoBody.dataset['testid'] = 'drive-dyno-body';
  dynoBody.hidden = true;
  const dynoCanvas = document.createElement('canvas');
  dynoCanvas.className = 'ogt2-drive-dyno-canvas';
  dynoCanvas.width = 248;
  dynoCanvas.height = 148;
  dynoCanvas.dataset['testid'] = 'drive-dyno-canvas';
  dynoCanvas.setAttribute('aria-label', 'Engine torque and power dyno chart');
  const dynoMeta = el('p', 'ogt2-drive-dyno-meta', 'Load a car to inspect dyno data.');
  dynoMeta.dataset['testid'] = 'drive-dyno-meta';
  dynoBody.append(dynoCanvas, dynoMeta);
  dynoSlot.append(dynoToggleBtn, dynoBody);

  const syncDynoPanel = (): void => {
    if (activeDynoCurve === null) {
      dynoMeta.textContent = 'Load a car to inspect dyno data.';
      return;
    }
    const summary = formatDynoSummary(activeDynoCurve);
    dynoMeta.textContent =
      `Peak Power: ${summary.peakPsLabel} (${summary.peakKwLabel}) · Peak Torque: ${summary.peakTorqueLabel} · ${summary.massAndRatioLabel}`;
    if (dynoOpen) {
      renderDynoChart(dynoCanvas, activeDynoCurve, lastEngineRpm);
    }
  };

  const controlsHint = el(
    'p',
    'ogt2-viewer-hint',
    'Drive: W/↑ throttle · S/↓ brake/reverse · A/← D/→ steer · Space handbrake · Q/E gear · C camera · R reset · P/Esc pause · M mute.',
  );

  // Audio Mixer controls (M11.7)
  const audioField = el('div', 'ogt2-viewer-field ogt2-drive-audio');
  audioField.dataset['testid'] = 'drive-audio-mixer';
  const audioHeader = el('div', 'ogt2-drive-audio-header');
  audioHeader.append(el('span', 'ogt2-viewer-label', 'Audio Mixer'));
  const muteBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Mute (M)');
  muteBtn.type = 'button';
  muteBtn.dataset['testid'] = 'drive-audio-mute-btn';
  audioHeader.append(muteBtn);

  const createVolumeSlider = (
    id: string,
    name: string,
    labelText: string,
    testId: string,
    initialValue: number,
    onChange: (value: number) => void,
  ): { readonly row: HTMLElement; readonly input: HTMLInputElement; readonly valueEl: HTMLElement } => {
    const row = el('div', 'ogt2-drive-audio-row');
    const lbl = el('label', 'ogt2-drive-audio-label', labelText);
    lbl.htmlFor = id;
    const val = el('span', 'ogt2-drive-audio-val', `${String(Math.round(initialValue * 100))}%`);
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.id = id;
    slider.name = name;
    slider.className = 'ogt2-drive-audio-slider';
    slider.min = '0';
    slider.max = '100';
    slider.step = '1';
    slider.value = String(Math.round(initialValue * 100));
    slider.dataset['testid'] = testId;
    slider.addEventListener('input', () => {
      audioMixer?.unlockFromUserGesture();
      const next = Number(slider.value) / 100;
      val.textContent = `${String(Math.round(next * 100))}%`;
      onChange(next);
    });
    slider.addEventListener('change', () => {
      refocusCanvas(slider);
    });
    row.append(lbl, slider, val);
    return { row, input: slider, valueEl: val };
  };

  const initialMix = audioMixer?.getSnapshot();
  const masterSlider = createVolumeSlider(
    'ogt2-drive-vol-master',
    'audioMaster',
    'Master',
    'drive-audio-master',
    initialMix?.masterVolume ?? 0.85,
    (v) => audioMixer?.setMasterVolume(v),
  );
  const sfxSlider = createVolumeSlider(
    'ogt2-drive-vol-sfx',
    'audioSfx',
    'SFX',
    'drive-audio-sfx',
    initialMix?.sfxVolume ?? 1.0,
    (v) => audioMixer?.setSfxVolume(v),
  );
  const musicSlider = createVolumeSlider(
    'ogt2-drive-vol-music',
    'audioMusic',
    'Music (SEQG deferred)',
    'drive-audio-music',
    initialMix?.musicVolume ?? 0.75,
    (v) => audioMixer?.setMusicVolume(v),
  );

  audioField.append(audioHeader, masterSlider.row, sfxSlider.row, musicSlider.row);
  if (audioMixer === undefined) {
    audioField.hidden = true;
  }

  const keyBindingsBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Key Bindings…');
  keyBindingsBtn.type = 'button';
  keyBindingsBtn.dataset['testid'] = 'drive-drawer-keybindings-btn';
  keyBindingsBtn.hidden = onOpenKeyBindings === undefined;
  keyBindingsBtn.addEventListener('click', onOpenKeysClick);

  const resetSettingsBtn = el('button', 'ogt2-button ogt2-button-subtle', 'Reset Settings to Defaults');
  resetSettingsBtn.type = 'button';
  resetSettingsBtn.dataset['testid'] = 'drive-reset-settings-btn';

  drawerBody.append(
    openSetupBtn,
    regionRow,
    carRow,
    paintField,
    trackRow,
    sessionModeField,
    ghostField,
    transField,
    absField,
    modeField,
    ps1Box,
    hdQualityField,
    hdAspectField,
    crtRow,
    touchField,
    actionRow,
    audioField,
    dynoSlot,
    keyBindingsBtn,
    resetSettingsBtn,
    controlsHint,
  );
  drawer.append(drawerHeader, drawerBody);

  // Center Stage: Loading/Error banner + Pause Overlay + Bottom HUD Cluster
  const centerStage = el('div', 'ogt2-drive-stage');

  const statusBanner = el('div', 'ogt2-viewer-banner');
  statusBanner.dataset['testid'] = 'drive-status-banner';
  statusBanner.hidden = true;

  const progressBanner = el('div', 'ogt2-viewer-banner ogt2-track-progress-banner');
  progressBanner.dataset['testid'] = 'drive-progress-banner';
  progressBanner.hidden = true;
  const progressText = el('div', 'ogt2-track-progress-text', 'Loading…');
  const progressBar = document.createElement('progress');
  progressBar.className = 'ogt2-track-progress-bar';
  progressBar.max = 100;
  progressBar.value = 0;
  progressBanner.append(progressText, progressBar);

  // Race Cue & Warnings overlay (Countdown 3-2-1-GO, FINISH, WRONG WAY, SHORTCUT)
  const raceCueOverlay = el('div', 'ogt2-drive-race-cue-wrap');
  raceCueOverlay.dataset['testid'] = 'drive-race-cue-wrap';
  const raceCueBanner = el('div', 'ogt2-drive-race-cue');
  raceCueBanner.dataset['testid'] = 'drive-hud-countdown';
  raceCueBanner.hidden = true;
  const wrongWayBanner = el('div', 'ogt2-drive-race-warn is-wrong-way', 'WRONG WAY');
  wrongWayBanner.dataset['testid'] = 'drive-hud-wrong-way';
  wrongWayBanner.hidden = true;
  const invalidLapBanner = el('div', 'ogt2-drive-race-warn is-invalid-lap', 'SHORTCUT — LAP INVALID');
  invalidLapBanner.dataset['testid'] = 'drive-hud-invalid-lap';
  invalidLapBanner.hidden = true;
  raceCueOverlay.append(raceCueBanner, wrongWayBanner, invalidLapBanner);

  // Driving HUD (Standard browser UI fonts per M9.9)
  const hudCluster = el('div', 'ogt2-drive-hud');
  hudCluster.dataset['testid'] = 'drive-hud';

  const timerPill = el('div', 'ogt2-drive-hud-card ogt2-drive-hud-timer');
  const posGroup = el('div', 'ogt2-drive-hud-metric');
  posGroup.append(el('span', 'ogt2-drive-hud-label', 'POS'));
  const posValueEl = el('span', 'ogt2-drive-hud-time-val', '1/1');
  posValueEl.dataset['testid'] = 'drive-hud-position';
  posGroup.append(posValueEl);
  posGroup.hidden = true;

  const lapGroup = el('div', 'ogt2-drive-hud-metric');
  lapGroup.append(el('span', 'ogt2-drive-hud-label', 'LAP'));
  const lapValueEl = el('span', 'ogt2-drive-hud-time-val', '1');
  lapValueEl.dataset['testid'] = 'drive-hud-lap';
  lapGroup.append(lapValueEl);

  const curTimeGroup = el('div', 'ogt2-drive-hud-metric');
  curTimeGroup.append(el('span', 'ogt2-drive-hud-label', 'TIME'));
  const timerValueEl = el('span', 'ogt2-drive-hud-time-val', '00:00.00');
  timerValueEl.dataset['testid'] = 'drive-hud-timer';
  curTimeGroup.append(timerValueEl);

  const lastTimeGroup = el('div', 'ogt2-drive-hud-metric');
  lastTimeGroup.append(el('span', 'ogt2-drive-hud-label', 'LAST'));
  const lastLapValueEl = el('span', 'ogt2-drive-hud-time-val is-sub', '--:--.--');
  lastLapValueEl.dataset['testid'] = 'drive-hud-last-lap';
  lastTimeGroup.append(lastLapValueEl);

  const bestTimeGroup = el('div', 'ogt2-drive-hud-metric');
  bestTimeGroup.append(el('span', 'ogt2-drive-hud-label', 'BEST'));
  const bestLapValueEl = el('span', 'ogt2-drive-hud-time-val is-best', '--:--.--');
  bestLapValueEl.dataset['testid'] = 'drive-hud-best-lap';
  bestTimeGroup.append(bestLapValueEl);

  timerPill.append(posGroup, lapGroup, curTimeGroup, lastTimeGroup, bestTimeGroup);

  const badgePill = el('div', 'ogt2-drive-hud-card ogt2-drive-hud-meta');
  const camBadgeEl = el('span', 'ogt2-drive-hud-badge', 'Chase Standard');
  camBadgeEl.dataset['testid'] = 'drive-hud-camera';
  const transBadgeEl = el('span', 'ogt2-drive-hud-badge', 'AUTO');
  transBadgeEl.dataset['testid'] = 'drive-hud-transmission';
  const absBadgeEl = el('span', 'ogt2-drive-hud-badge', 'ABS');
  absBadgeEl.dataset['testid'] = 'drive-hud-abs';
  const ghostBadgeEl = el('span', 'ogt2-drive-hud-badge is-ghost', 'GHOST');
  ghostBadgeEl.dataset['testid'] = 'drive-hud-ghost';
  ghostBadgeEl.hidden = true;
  const muteBadgeEl = el('span', 'ogt2-drive-hud-badge is-muted', 'MUTED');
  muteBadgeEl.dataset['testid'] = 'drive-hud-muted';
  muteBadgeEl.hidden = true;
  badgePill.append(camBadgeEl, transBadgeEl, absBadgeEl, ghostBadgeEl, muteBadgeEl);

  const gaugeCard = el('div', 'ogt2-drive-hud-card ogt2-drive-hud-gauges');
  const speedWrap = el('div', 'ogt2-drive-speed-wrap');
  const speedValueEl = el('span', 'ogt2-drive-speed-val', '0');
  speedValueEl.dataset['testid'] = 'drive-hud-speed';
  const speedUnitEl = el('span', 'ogt2-drive-speed-unit', 'km/h');
  speedWrap.append(speedValueEl, speedUnitEl);

  const gearWrap = el('div', 'ogt2-drive-gear-wrap');
  gearWrap.append(el('span', 'ogt2-drive-hud-label', 'GEAR'));
  const gearValueEl = el('span', 'ogt2-drive-gear-val', '1');
  gearValueEl.dataset['testid'] = 'drive-hud-gear';
  gearWrap.append(gearValueEl);

  const rpmWrap = el('div', 'ogt2-drive-rpm-wrap');
  const rpmHeader = el('div', 'ogt2-drive-rpm-header');
  rpmHeader.append(el('span', 'ogt2-drive-hud-label', 'RPM'));
  const rpmValueEl = el('span', 'ogt2-drive-rpm-val', '900');
  rpmValueEl.dataset['testid'] = 'drive-hud-rpm';
  rpmHeader.append(rpmValueEl);
  const rpmBarTrack = el('div', 'ogt2-drive-rpm-track');
  const rpmBarFill = el('div', 'ogt2-drive-rpm-fill');
  rpmBarFill.dataset['testid'] = 'drive-hud-rpm-fill';
  rpmBarTrack.append(rpmBarFill);
  rpmWrap.append(rpmHeader, rpmBarTrack);

  gaugeCard.append(speedWrap, gearWrap, rpmWrap);
  hudCluster.append(timerPill, badgePill, gaugeCard);

  centerStage.append(statusBanner, progressBanner, raceCueOverlay, hudCluster);

  // Right ?debug=1 telemetry panel
  const debugPanel = el('aside', 'ogt2-viewer-panel ogt2-viewer-debug ogt2-drive-debug');
  debugPanel.dataset['testid'] = 'drive-debug-panel';
  debugPanel.hidden = !debugMode;

  const debugHeader = el('div', 'ogt2-viewer-debug-header');
  debugHeader.append(
    el('span', 'ogt2-viewer-label', 'Drive Telemetry'),
    el('span', 'ogt2-viewer-debug-flag', '?debug=1'),
  );

  const wireCheckLabel = el('label', 'ogt2-viewer-check ogt2-viewer-debug-wireframe');
  const wireCheck = document.createElement('input');
  wireCheck.id = 'ogt2-drive-wireframe';
  wireCheck.name = 'driveWireframe';
  wireCheck.type = 'checkbox';
  wireCheck.dataset['testid'] = 'drive-wireframe-toggle';
  wireCheckLabel.append(wireCheck, document.createTextNode('Wireframe overlay'));

  const freeCamCheckLabel = el('label', 'ogt2-viewer-check ogt2-viewer-debug-wireframe');
  const freeCamCheck = document.createElement('input');
  freeCamCheck.id = 'ogt2-drive-freecam';
  freeCamCheck.name = 'driveFreeCam';
  freeCamCheck.type = 'checkbox';
  freeCamCheck.dataset['testid'] = 'drive-freecam-toggle';
  freeCamCheckLabel.append(freeCamCheck, document.createTextNode('Free Cam (F)'));

  const debugList = el('dl', 'ogt2-viewer-debug-list');
  const addDebugRow = (labelText: string, testId: string, initial = '0'): HTMLElement => {
    const dt = el('dt', undefined, labelText);
    const dd = el('dd', undefined, initial);
    dd.dataset['testid'] = testId;
    debugList.append(dt, dd);
    return dd;
  };
  const dbgFps = addDebugRow('FPS', 'drive-debug-fps');
  const dbgFrameMs = addDebugRow('Frame (avg/max)', 'drive-debug-frame-ms', '0.0 / 0.0 ms');
  const dbgSimMs = addDebugRow('Sim / Render', 'drive-debug-sim-ms', '0.0 / 0.0 ms');
  const dbgGrounded = addDebugRow('Wheels', 'drive-debug-grounded', '0/4');
  const dbgSlip = addDebugRow('Max Slip', 'drive-debug-slip', '0.00 / 0.0°');
  const dbgDrawCalls = addDebugRow('Draws / Budget', 'drive-debug-draws', '0 / 48');
  const dbgTris = addDebugRow('Triangles', 'drive-debug-tris');
  const dbgSegments = addDebugRow('Segments', 'drive-debug-segments', '0 / 0');
  const dbgGl = addDebugRow('gl.getError', 'drive-debug-gl-error', 'NO_ERROR');
  dbgGl.classList.add('ogt2-viewer-debug-gl');
  const dbgGpu = addDebugRow('GPU Handles', 'drive-debug-gpu', '0');
  const dbgAudioNodes = addDebugRow('Audio Nodes', 'drive-debug-audio', '0');

  debugPanel.append(debugHeader, wireCheckLabel, freeCamCheckLabel, debugList);

  workspace.append(drawer, centerStage, debugPanel);
  hud.append(topbar, workspace);

  // ----- Data & Selection Helpers --------------------------------------------------------------
  const refreshTrackRecords = (): void => {
    if (disposed) {
      return;
    }
    if (localStore !== undefined) {
      for (const track of allTracks) {
        const rec = localStore.getTrackRecord(volFingerprint, track.stem);
        raceFlow.updateTrackMeta(track.stem, {
          bestLapSec: rec?.bestLapSec ?? null,
          bestRaceTimeSec: rec?.bestRaceTimeSec ?? null,
        });
      }
    }
    raceScreens.render();
  };

  const refreshGhostSummaries = async (): Promise<void> => {
    if (disposed || ghostStore === undefined) {
      return;
    }
    try {
      const summaries = await ghostStore.listGhostSummaries(volFingerprint);
      if (disposed) {
        return;
      }
      const byTrack = new Map(summaries.map((s) => [s.trackId, s]));
      for (const track of allTracks) {
        const match = byTrack.get(track.stem);
        raceFlow.updateTrackMeta(track.stem, {
          hasGhost: match !== undefined,
          ghostBestLapSec: match?.bestLapTimeSec ?? null,
        });
      }
      raceScreens.render();
    } catch {
      // Ignore ghost listing failures cleanly.
    }
  };

  const triggerSessionLoad = async (): Promise<boolean> => {
    if (disposed || selectedCar === null || selectedBodyCode === null || selectedTrackStem === null) {
      return false;
    }
    return session.loadSession({
      carEntry: selectedCar,
      bodyCode: selectedBodyCode,
      trackStem: selectedTrackStem,
      colorSlotIndex: selectedColorSlot,
      opponentCandidates,
    });
  };

  const handleRaceFlowCommand = (cmd: RaceFlowCommand): void => {
    switch (cmd.type) {
      case 'resume-race':
        session.setPaused(false);
        syncTouchOverlayActive();
        canvas.focus({ preventScroll: true });
        break;
      case 'restart-race':
        session.resetCar();
        session.setPaused(false);
        syncTouchOverlayActive();
        canvas.focus({ preventScroll: true });
        break;
      case 'open-setup':
        session.setPaused(true);
        syncTouchOverlayActive();
        void refreshGhostSummaries();
        break;
      case 'toggle-mute':
        if (audioMixer !== undefined) {
          audioMixer.unlockFromUserGesture();
          audioMixer.toggleMuted();
        } else {
          session.setMuted(!session.getSnapshot().muted);
        }
        break;
      case 'start-session': {
        const matchedCar = viewableCars.find((c) => c.carId === cmd.car.carId) ?? null;
        if (matchedCar === null) {
          return;
        }
        const snap = session.getSnapshot();
        const needsReload =
          !snap.ready ||
          snap.carId !== matchedCar.carId ||
          snap.bodyCode !== cmd.car.bodyCode ||
          snap.trackStem !== cmd.track.stem;

        selectedCar = matchedCar;
        selectedBodyCode = cmd.car.bodyCode;
        selectedTrackStem = cmd.track.stem;
        selectedColorSlot = cmd.paintIndex;
        carSelect.value = String(matchedCar.carId);
        trackSelect.value = cmd.track.stem;

        session.setTransmissionMode(cmd.transmissionMode);
        session.setGhostEnabled(cmd.ghostEnabled);
        localStore?.savePreferences({
          lastSessionMode: cmd.sessionMode,
          lastCarId: matchedCar.carId,
          lastTrackStem: cmd.track.stem,
          lastPaintIndex: cmd.paintIndex,
          transmissionMode: cmd.transmissionMode,
          ghostEnabled: cmd.ghostEnabled,
        });

        const applyModeAndUnpause = (): void => {
          if (disposed) {
            return;
          }
          if (cmd.sessionMode === 'race') {
            session.startRace({ targetLaps: 3, countdownSeconds: 3 });
          } else if (cmd.sessionMode === 'time-trial') {
            session.startTimeTrial({ ghostEnabled: cmd.ghostEnabled });
          } else {
            session.setSessionMode('free-drive');
          }
          session.setPaused(false);
          canvas.focus({ preventScroll: true });
        };

        if (needsReload) {
          // Pre-set mode before loading so loadSession spawns opponents cleanly for 'race' mode.
          if (cmd.sessionMode === 'race') {
            session.startRace({ targetLaps: 3, countdownSeconds: 3, autoStartCountdown: true });
          } else if (cmd.sessionMode === 'time-trial') {
            session.startTimeTrial({ ghostEnabled: cmd.ghostEnabled });
          } else {
            session.setSessionMode('free-drive');
          }
          void triggerSessionLoad().then((ok) => {
            if (ok && !disposed) {
              session.setPaused(false);
              canvas.focus({ preventScroll: true });
            }
          });
        } else {
          session.setPaintSlot(cmd.paintIndex);
          applyModeAndUnpause();
        }
        break;
      }
    }
  };

  const raceScreens = mountRaceScreens({
    container: centerStage,
    controller: raceFlow,
    onCommand: handleRaceFlowCommand,
  });

  const touchOverlay = mountTouchOverlay({
    container: centerStage,
    inputManager,
    initialMode: touchControlsMode,
    initialTransmissionMode: session.getSnapshot().transmissionMode,
    onUserGesture(): void {
      audioMixer?.unlockFromUserGesture();
    },
  });

  const syncTouchModeUi = (): void => {
    touchAutoBtn.classList.toggle('is-active', touchControlsMode === 'auto');
    touchAutoBtn.setAttribute('aria-pressed', String(touchControlsMode === 'auto'));
    touchOnBtn.classList.toggle('is-active', touchControlsMode === 'on');
    touchOnBtn.setAttribute('aria-pressed', String(touchControlsMode === 'on'));
    touchOffBtn.classList.toggle('is-active', touchControlsMode === 'off');
    touchOffBtn.setAttribute('aria-pressed', String(touchControlsMode === 'off'));
    touchOverlay.setMode(touchControlsMode);
  };

  const syncTouchOverlayActive = (): void => {
    const canDriveTouch = visible && !currentPaused && raceFlow.getScreen() === 'none';
    touchOverlay.setActive(canDriveTouch);
    hudCluster.classList.toggle('has-touch-overlay', touchOverlay.isVisible());
  };

  const applyTouchControlsMode = (nextMode: TouchControlsVisibilityMode, persist: boolean): void => {
    touchControlsMode = nextMode;
    syncTouchModeUi();
    syncTouchOverlayActive();
    if (persist) {
      localStore?.savePreferences({ touchControlsMode: nextMode });
    }
  };

  syncTouchModeUi();

  const renderPaintSwatches = (snapshot: DriveSessionSnapshot): void => {
    const model = snapshot.activeCarModel;
    if (model === null || model.texture === null) {
      lastPaintModelRef = model;
      paintField.hidden = true;
      paintSwatches.replaceChildren();
      return;
    }
    paintField.hidden = false;
    const texture = model.texture.source;

    if (lastPaintModelRef !== model) {
      lastPaintModelRef = model;
      paintSwatches.replaceChildren();
      for (let i = 0; i < texture.colorCount; i += 1) {
        const slot = texture.colorSlots[i];
        if (slot === undefined) {
          continue;
        }
        const btn = el('button', 'ogt2-viewer-swatch');
        btn.type = 'button';
        btn.dataset['slotIndex'] = String(i);
        btn.style.background = samplePaintSlotPreviewCss(slot);
        btn.title = formatPaintSlotLabel(i, slot.colorId, slot.colorIdChar);
        btn.setAttribute('aria-label', `Paint ${btn.title}`);
        btn.addEventListener('click', () => {
          selectedColorSlot = i;
          session.setPaintSlot(i);
          localStore?.savePreferences({ lastPaintIndex: i });
          refocusCanvas(btn);
        });
        paintSwatches.append(btn);
      }
    }

    const activeSlot = texture.colorSlots[snapshot.colorSlotIndex];
    paintLabelText.textContent =
      activeSlot !== undefined
        ? formatPaintSlotLabel(snapshot.colorSlotIndex, activeSlot.colorId, activeSlot.colorIdChar)
        : '—';

    for (const child of paintSwatches.children) {
      if (!(child instanceof HTMLButtonElement)) {
        continue;
      }
      const idx = Number(child.dataset['slotIndex']);
      child.classList.toggle('is-active', idx === snapshot.colorSlotIndex);
    }
  };

  const populateCarSelect = (): void => {
    carSelect.replaceChildren();
    for (const entry of viewableCars) {
      const opt = document.createElement('option');
      opt.value = String(entry.carId);
      opt.textContent = entry.name.displayName;
      if (selectedCar !== null && entry.carId === selectedCar.carId) {
        opt.selected = true;
      }
      carSelect.append(opt);
    }
  };

  const selectCarEntry = (entry: CarCatalogEntry, autoLoad: boolean): void => {
    selectedCar = entry;
    const bodies = buildCarBodyOptions(entry, assetRepository.carAssetIndex);
    const chosen = bodies.find((b) => b.hasDay) ?? bodies[0];
    selectedBodyCode = chosen?.bodyCode ?? null;
    selectedColorSlot = 0;
    raceFlow.syncExternalSelection({ carId: entry.carId, paintIndex: 0 });
    if (autoLoad) {
      void triggerSessionLoad();
    }
  };

  const loadVariantCatalog = async (variant: GtdbRegionVariant | undefined): Promise<void> => {
    if (variant === undefined || disposed) {
      return;
    }
    catalogAbort?.abort();
    const controller = new AbortController();
    catalogAbort = controller;

    statusBanner.hidden = false;
    statusBanner.classList.remove('is-error');
    statusBanner.textContent = `Loading ${variant.label} car catalog…`;

    try {
      const result = await loadCarCatalog(
        {
          gtmodeDataPath: variant.gtmodeData.path,
          ...(variant.unistrdb !== null ? { unistrdbPath: variant.unistrdb.path } : {}),
          region: variant.region,
        },
        controller.signal,
      );
      if (disposed || controller.signal.aborted) {
        return;
      }
      viewableCars = filterViewerCars(result.entries, assetRepository.carAssetIndex, '');
      opponentCandidates = [];
      const setupCarOptions: RaceSetupCarOption[] = [];
      for (const entry of viewableCars) {
        const bodies = buildCarBodyOptions(entry, assetRepository.carAssetIndex);
        const dayBody = bodies.find((b) => b.hasDay) ?? bodies[0];
        if (dayBody !== undefined) {
          if (dayBody.hasDay) {
            opponentCandidates.push({ carEntry: entry, bodyCode: dayBody.bodyCode });
          }
          setupCarOptions.push({
            carId: entry.carId,
            bodyCode: dayBody.bodyCode,
            displayName: entry.name.displayName,
            stats: buildRaceSetupCarStats(entry),
            paintCount: 1,
          });
        }
      }
      session.setOpponentCandidates(opponentCandidates);
      const savedCarMatch =
        savedPrefs?.lastCarId !== null && savedPrefs?.lastCarId !== undefined
          ? viewableCars.find((c) => c.carId === savedPrefs.lastCarId) ?? null
          : null;
      const initial =
        savedCarMatch ?? findInitialViewableCar(viewableCars, assetRepository.carAssetIndex);
      raceFlow.setCars(setupCarOptions, initial?.carId ?? null);
      if (initial !== null) {
        selectCarEntry(initial, false);
        if (savedCarMatch !== null && savedPrefs !== null) {
          selectedColorSlot = savedPrefs.lastPaintIndex;
          raceFlow.syncExternalSelection({ paintIndex: selectedColorSlot });
        }
      } else {
        selectedCar = null;
        selectedBodyCode = null;
      }
      populateCarSelect();
      raceScreens.render();
      void refreshGhostSummaries();
      statusBanner.hidden = true;
      if (visible && initialLoadTriggered) {
        void triggerSessionLoad();
      }
    } catch (error: unknown) {
      if (disposed || controller.signal.aborted) {
        return;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        return;
      }
      statusBanner.hidden = false;
      statusBanner.classList.add('is-error');
      statusBanner.textContent =
        error instanceof Error ? error.message : 'Failed to load car catalog.';
    }
  };

  // ----- Event Handlers (blur controls & return focus to canvas per Check #3) ------------------
  collapseBtn.addEventListener('click', () => {
    drawerCollapsed = !drawerCollapsed;
    drawerBody.hidden = drawerCollapsed;
    collapseBtn.textContent = drawerCollapsed ? 'Show' : 'Hide';
    refocusCanvas(collapseBtn);
  });

  regionSelect.addEventListener('change', () => {
    const next = variants.find((v) => v.id === regionSelect.value);
    if (next !== undefined) {
      activeVariant = next;
      void loadVariantCatalog(next);
    }
    refocusCanvas(regionSelect);
  });

  carSelect.addEventListener('change', () => {
    const carId = Number(carSelect.value);
    const match = viewableCars.find((c) => c.carId === carId);
    if (match !== undefined) {
      selectCarEntry(match, true);
      localStore?.savePreferences({ lastCarId: match.carId, lastPaintIndex: 0 });
    }
    refocusCanvas(carSelect);
  });

  openSetupBtn.addEventListener('click', () => {
    openSetupBtn.blur();
    session.setPaused(true);
    raceFlow.syncExternalSelection({
      sessionMode: session.getSnapshot().sessionMode,
      carId: selectedCar?.carId ?? null,
      paintIndex: selectedColorSlot,
      trackStem: selectedTrackStem,
      ghostEnabled: session.getSnapshot().ghostEnabled,
      transmissionMode: session.getSnapshot().transmissionMode,
      muted: session.getSnapshot().muted,
    });
    raceFlow.openSetup({ canResume: session.getSnapshot().ready });
    syncTouchOverlayActive();
    refreshTrackRecords();
    void refreshGhostSummaries();
  });

  trackSelect.addEventListener('change', () => {
    selectedTrackStem = trackSelect.value;
    raceFlow.syncExternalSelection({ trackStem: selectedTrackStem });
    localStore?.savePreferences({ lastTrackStem: selectedTrackStem });
    void triggerSessionLoad();
    refocusCanvas(trackSelect);
  });

  freeDriveBtn.addEventListener('click', () => {
    session.setSessionMode('free-drive');
    localStore?.savePreferences({ lastSessionMode: 'free-drive' });
    refocusCanvas(freeDriveBtn);
  });

  timeTrialBtn.addEventListener('click', () => {
    session.startTimeTrial();
    localStore?.savePreferences({ lastSessionMode: 'time-trial' });
    refocusCanvas(timeTrialBtn);
  });

  raceModeBtn.addEventListener('click', () => {
    session.startRace({ targetLaps: 3, countdownSeconds: 3 });
    localStore?.savePreferences({ lastSessionMode: 'race' });
    refocusCanvas(raceModeBtn);
  });

  ghostOnBtn.addEventListener('click', () => {
    session.setGhostEnabled(true);
    localStore?.savePreferences({ ghostEnabled: true });
    refocusCanvas(ghostOnBtn);
  });

  ghostOffBtn.addEventListener('click', () => {
    session.setGhostEnabled(false);
    localStore?.savePreferences({ ghostEnabled: false });
    refocusCanvas(ghostOffBtn);
  });

  clearRecordsBtn.addEventListener('click', () => {
    localStore?.clearRaceHistory(volFingerprint);
    void ghostStore?.clear().then(() => {
      void session.loadGhostRecording(null);
      void refreshGhostSummaries();
    });
    refreshTrackRecords();
    refocusCanvas(clearRecordsBtn);
  });

  autoTransBtn.addEventListener('click', () => {
    session.setTransmissionMode('auto');
    localStore?.savePreferences({ transmissionMode: 'auto' });
    refocusCanvas(autoTransBtn);
  });

  manualTransBtn.addEventListener('click', () => {
    session.setTransmissionMode('manual');
    localStore?.savePreferences({ transmissionMode: 'manual' });
    refocusCanvas(manualTransBtn);
  });

  absOnBtn.addEventListener('click', () => {
    session.setAbsEnabled(true);
    localStore?.savePreferences({ absEnabled: true });
    refocusCanvas(absOnBtn);
  });

  absOffBtn.addEventListener('click', () => {
    session.setAbsEnabled(false);
    localStore?.savePreferences({ absEnabled: false });
    refocusCanvas(absOffBtn);
  });

  hdModeBtn.addEventListener('click', () => {
    session.setRenderMode('hd');
    localStore?.savePreferences({ renderMode: 'hd' });
    refocusCanvas(hdModeBtn);
  });

  ps1ModeBtn.addEventListener('click', () => {
    session.setRenderMode('ps1');
    localStore?.savePreferences({ renderMode: 'ps1' });
    refocusCanvas(ps1ModeBtn);
  });

  resSelect.addEventListener('change', () => {
    const [wRaw, hRaw] = resSelect.value.split('x');
    const w = Number(wRaw);
    const h = Number(hRaw);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      session.setPs1Resolution(w, h);
      localStore?.savePreferences({ ps1Width: w, ps1Height: h });
    }
    refocusCanvas(resSelect);
  });

  ditherCheck.addEventListener('change', () => {
    session.setPs1Dithering(ditherCheck.checked);
    localStore?.savePreferences({ ps1Dithering: ditherCheck.checked });
    refocusCanvas(ditherCheck);
  });

  hdWideBtn.addEventListener('click', () => {
    session.setHdAspectMode('widescreen');
    localStore?.savePreferences({ hdAspectMode: 'widescreen' });
    refocusCanvas(hdWideBtn);
  });

  hd43Btn.addEventListener('click', () => {
    session.setHdAspectMode('classic-4-3');
    localStore?.savePreferences({ hdAspectMode: 'classic-4-3' });
    refocusCanvas(hd43Btn);
  });

  hdQualitySelect.addEventListener('change', () => {
    const value = hdQualitySelect.value;
    if (isValidHdQualityPreset(value)) {
      session.setHdQualityPreset(value);
      const nextSettings = session.getSnapshot().hdQualitySettings;
      localStore?.savePreferences({ hdQuality: nextSettings });
    }
    refocusCanvas(hdQualitySelect);
  });

  crtCheck.addEventListener('change', () => {
    session.setCrtFilterEnabled(crtCheck.checked);
    localStore?.savePreferences({ crtFilterEnabled: crtCheck.checked });
    refocusCanvas(crtCheck);
  });

  touchAutoBtn.addEventListener('click', () => {
    applyTouchControlsMode('auto', true);
    refocusCanvas(touchAutoBtn);
  });

  touchOnBtn.addEventListener('click', () => {
    applyTouchControlsMode('on', true);
    refocusCanvas(touchOnBtn);
  });

  touchOffBtn.addEventListener('click', () => {
    applyTouchControlsMode('off', true);
    refocusCanvas(touchOffBtn);
  });

  cameraBtn.addEventListener('click', () => {
    session.cycleCamera();
    refocusCanvas(cameraBtn);
  });

  resetCarBtn.addEventListener('click', () => {
    session.resetCar();
    refocusCanvas(resetCarBtn);
  });

  pauseBtn.addEventListener('click', () => {
    session.togglePaused();
    refocusCanvas(pauseBtn);
  });

  wireCheck.addEventListener('change', () => {
    session.setWireframe(wireCheck.checked);
    refocusCanvas(wireCheck);
  });

  freeCamCheck.addEventListener('change', () => {
    session.setDebugFreeCam(freeCamCheck.checked);
    refocusCanvas(freeCamCheck);
  });

  resetSettingsBtn.addEventListener('click', () => {
    if (onResetSettings !== undefined) {
      onResetSettings();
    } else if (localStore !== undefined) {
      const defaults = localStore.resetPreferencesToDefaults();
      session.setRenderMode(defaults.renderMode);
      session.setPs1Resolution(defaults.ps1Width, defaults.ps1Height);
      session.setPs1Dithering(defaults.ps1Dithering);
      session.setCrtFilterEnabled(defaults.crtFilterEnabled);
      session.setHdAspectMode(defaults.hdAspectMode);
      session.setHdQualitySettings(defaults.hdQuality);
      session.setTransmissionMode(defaults.transmissionMode);
      session.setAbsEnabled(defaults.absEnabled);
      session.setGhostEnabled(defaults.ghostEnabled);
      inputManager.setBindings(defaults.keyBindings);
      inputManager.releaseAll();
      applyTouchControlsMode(defaults.touchControlsMode, false);
    }
    refocusCanvas(resetSettingsBtn);
  });

  dynoToggleBtn.addEventListener('click', () => {
    dynoOpen = !dynoOpen;
    dynoBody.hidden = !dynoOpen;
    dynoToggleBtn.classList.toggle('is-active', dynoOpen);
    syncDynoPanel();
    refocusCanvas(dynoToggleBtn);
  });

  const syncAudioMixerUi = (snap: AudioMixerSnapshot): void => {
    if (disposed) {
      return;
    }
    muteBtn.textContent = snap.muted ? 'Unmute (M)' : 'Mute (M)';
    muteBtn.classList.toggle('is-active', snap.muted);
    muteBadgeEl.hidden = !snap.muted;
    masterSlider.input.value = String(Math.round(snap.masterVolume * 100));
    masterSlider.valueEl.textContent = `${String(Math.round(snap.masterVolume * 100))}%`;
    sfxSlider.input.value = String(Math.round(snap.sfxVolume * 100));
    sfxSlider.valueEl.textContent = `${String(Math.round(snap.sfxVolume * 100))}%`;
    musicSlider.input.value = String(Math.round(snap.musicVolume * 100));
    musicSlider.valueEl.textContent = `${String(Math.round(snap.musicVolume * 100))}%`;
  };

  muteBtn.addEventListener('click', () => {
    if (audioMixer !== undefined) {
      audioMixer.unlockFromUserGesture();
      audioMixer.toggleMuted();
    } else {
      session.setMuted(!session.getSnapshot().muted);
    }
    refocusCanvas(muteBtn);
  });

  const unsubscribeAudioMixer =
    audioMixer !== undefined ? audioMixer.subscribe(syncAudioMixerUi) : null;
  if (audioMixer !== undefined) {
    syncAudioMixerUi(audioMixer.getSnapshot());
  }

  void loadVariantCatalog(activeVariant);

  const updateState = (snapshot: DriveSessionSnapshot): void => {
    if (disposed) {
      return;
    }
    const wasPaused = currentPaused;
    currentPaused = snapshot.paused;

    if (snapshot.carId !== null && snapshot.activeCarModel !== null) {
      raceFlow.updateCarPaintCount(
        snapshot.carId,
        snapshot.activeCarModel.texture?.source.colorCount ?? 1,
      );
    }
    if (snapshot.trackStem !== null) {
      const courseSummary = session.getTrackCourseSummary();
      raceFlow.updateTrackMeta(snapshot.trackStem, {
        ...(courseSummary !== null
          ? {
              topology: courseSummary.isClosedCircuit ? 'closed-circuit' : 'point-to-point',
              lengthMeters: courseSummary.totalLengthMeters,
            }
          : {}),
        ...(!snapshot.loading
          ? {
              hasGhost: snapshot.ghostAvailable,
              ghostBestLapSec: snapshot.ghostBestLapTimeSec,
            }
          : {}),
      });
    }

    raceFlow.syncExternalSelection({
      sessionMode: snapshot.sessionMode,
      carId: snapshot.carId,
      paintIndex: snapshot.colorSlotIndex,
      trackStem: snapshot.trackStem,
      ghostEnabled: snapshot.ghostEnabled,
      transmissionMode: snapshot.transmissionMode,
      muted: snapshot.muted,
      canResumeFromSetup: snapshot.ready,
    });

    if (snapshot.ghostSavedThisSession && !prevGhostSaved) {
      void refreshGhostSummaries();
    }
    prevGhostSaved = snapshot.ghostSavedThisSession;

    // Transition InputManager cleanly between `race` <-> `menu` on Pause and Race Finish (`M10.7`)
    if (visible && snapshot.ready) {
      if (snapshot.paused && !wasPaused && raceFlow.getScreen() === 'none') {
        raceFlow.openPause();
      } else if (!snapshot.paused && wasPaused && raceFlow.getScreen() === 'pause') {
        raceFlow.closeToRace();
        canvas.focus({ preventScroll: true });
      }
      if (
        snapshot.sessionMode === 'race' &&
        snapshot.racePhase === 'finished' &&
        prevRacePhase !== 'finished'
      ) {
        const telemetryRace = session.getTelemetry().race;
        const standings = session.getRaceStandingsSnapshot();
        const trackId = snapshot.trackStem ?? 'track';
        const carName = selectedCar?.name.displayName ?? snapshot.bodyCode ?? 'Vehicle';
        const totalRaceSec = telemetryRace.finishTimeSec ?? telemetryRace.raceElapsedSec;

        let isNewBestLap = false;
        let isNewBestRace = false;
        let savedBestLap = telemetryRace.bestLapTimeSec;
        let savedBestRace = telemetryRace.finishTimeSec;

        if (localStore !== undefined && snapshot.trackStem !== null && snapshot.carId !== null) {
          const histRes = localStore.recordRace({
            volFingerprint,
            trackId,
            carId: snapshot.carId,
            carName,
            mode: snapshot.sessionMode,
            totalRaceTimeSec: totalRaceSec,
            completedLaps: telemetryRace.completedLaps,
            bestLapSec: telemetryRace.bestLapTimeSec,
            position: telemetryRace.position,
          });
          isNewBestRace = histRes.isNewBestRace;
          isNewBestLap = histRes.isNewBestLap;
          savedBestLap = histRes.record.bestLapSec;
          savedBestRace = histRes.record.bestRaceTimeSec;
          refreshTrackRecords();
        }

        const resultsData: RaceResultsData = {
          sessionMode: snapshot.sessionMode,
          trackStem: trackId,
          carName,
          standings,
          playerPosition: telemetryRace.position,
          totalRacers: telemetryRace.totalRacers,
          totalTimeSec: totalRaceSec,
          bestLapTimeSec: telemetryRace.bestLapTimeSec,
          lapTimesSec: telemetryRace.lapTimesSec,
          isNewBestLap,
          isNewBestRace,
          ghostSaved: snapshot.ghostSavedThisSession,
          savedTrackBestLapSec: savedBestLap,
          savedTrackBestRaceSec: savedBestRace,
        };
        raceFlow.openResults(resultsData);
      }
    }
    prevRacePhase = snapshot.racePhase;

    freeDriveBtn.classList.toggle('is-active', snapshot.sessionMode === 'free-drive');
    timeTrialBtn.classList.toggle('is-active', snapshot.sessionMode === 'time-trial');
    raceModeBtn.classList.toggle('is-active', snapshot.sessionMode === 'race');
    ghostOnBtn.classList.toggle('is-active', snapshot.ghostEnabled);
    ghostOffBtn.classList.toggle('is-active', !snapshot.ghostEnabled);
    ghostMetaText.textContent = snapshot.ghostAvailable
      ? snapshot.ghostBestLapTimeSec !== null
        ? `Track ghost · Best ${formatNullableLapTime(snapshot.ghostBestLapTimeSec)}`
        : 'Track ghost ready'
      : 'No ghost saved for this track';
    autoTransBtn.classList.toggle('is-active', snapshot.transmissionMode === 'auto');
    manualTransBtn.classList.toggle('is-active', snapshot.transmissionMode === 'manual');
    absOnBtn.classList.toggle('is-active', snapshot.absEnabled);
    absOffBtn.classList.toggle('is-active', !snapshot.absEnabled);
    hdModeBtn.classList.toggle('is-active', snapshot.renderMode === 'hd');
    ps1ModeBtn.classList.toggle('is-active', snapshot.renderMode === 'ps1');
    ps1Box.hidden = snapshot.renderMode !== 'ps1';
    hdQualityField.hidden = snapshot.renderMode === 'ps1';
    hdAspectField.hidden = snapshot.renderMode === 'ps1';
    if (hdQualitySelect.value !== snapshot.hdQualitySettings.preset) {
      hdQualitySelect.value = snapshot.hdQualitySettings.preset;
    }
    const profileLabel = formatResolvedProfileLabel(snapshot.resolvedHdQuality.profileId);
    const scalePct = Math.round(snapshot.dynamicRenderScale * 100);
    hdQualityMeta.textContent =
      snapshot.hdQualitySettings.preset === 'auto'
        ? `Resolved: ${profileLabel} · ${String(scalePct)}% scale`
        : `Profile: ${profileLabel} · ${String(scalePct)}% scale`;
    const isWide = snapshot.hdAspectMode === 'widescreen';
    hdWideBtn.classList.toggle('is-active', isWide);
    hdWideBtn.setAttribute('aria-pressed', String(isWide));
    hd43Btn.classList.toggle('is-active', !isWide);
    hd43Btn.setAttribute('aria-pressed', String(!isWide));
    resSelect.value = `${String(snapshot.ps1Width)}x${String(snapshot.ps1Height)}`;
    ditherCheck.checked = snapshot.ps1Dithering;
    crtCheck.checked = snapshot.crtFilterEnabled;
    wireCheck.checked = snapshot.wireframe;
    freeCamCheck.checked = snapshot.debugFreeCamActive;
    pauseBtn.textContent = snapshot.paused ? 'Resume (P)' : 'Pause (P)';
    touchOverlay.setTransmissionMode(snapshot.transmissionMode);
    syncTouchOverlayActive();
    raceScreens.render();

    camBadgeEl.textContent = snapshot.debugFreeCamActive
      ? 'Debug Free Cam'
      : CHASE_CAMERA_PRESETS[snapshot.cameraPreset].label;
    transBadgeEl.textContent = snapshot.transmissionMode === 'auto' ? 'AUTO' : 'MANUAL';
    absBadgeEl.textContent = snapshot.absEnabled ? 'ABS' : 'ABS OFF';
    muteBadgeEl.hidden = !snapshot.muted;

    renderPaintSwatches(snapshot);
    if (snapshot.activePhysicsSpec !== lastDynoSpecRef) {
      lastDynoSpecRef = snapshot.activePhysicsSpec;
      activeDynoCurve =
        snapshot.activePhysicsSpec !== null
          ? buildDynoCurveFromSpec(snapshot.activePhysicsSpec)
          : null;
      syncDynoPanel();
    }

    if (snapshot.loading) {
      progressBanner.hidden = false;
      progressText.textContent = snapshot.loadStageLabel ?? 'Loading Drive assets…';
      progressBar.value = Math.round(snapshot.loadProgress * 100);
    } else {
      progressBanner.hidden = true;
    }

    if (snapshot.errorMessage !== null) {
      statusBanner.hidden = false;
      statusBanner.classList.add('is-error');
      statusBanner.textContent = snapshot.errorMessage;
    } else if (snapshot.contextLost) {
      statusBanner.hidden = false;
      statusBanner.classList.add('is-error');
      statusBanner.textContent = 'WebGL2 context lost — waiting for restore…';
    } else if (viewableCars.length > 0 && !snapshot.loading) {
      statusBanner.hidden = true;
    }
  };

  const updateTelemetry = (telemetry: DriveTelemetrySnapshot): void => {
    if (disposed) {
      return;
    }
    lastEngineRpm = telemetry.engineRpm;
    speedValueEl.textContent = formatSpeedKph(telemetry.speedKph);
    gearValueEl.textContent = formatGearLabel(telemetry.gear);

    const race = telemetry.race;
    const isRaceMode = race.sessionMode === 'race';
    posGroup.hidden = !isRaceMode;
    posValueEl.textContent = formatPositionLabel(race.position, race.totalRacers);
    lapValueEl.textContent = formatLapCounter(race.currentLap, race.targetLaps, isRaceMode);
    timerValueEl.textContent = formatElapsedTime(
      isRaceMode && race.phase === 'finished' && race.finishTimeSec !== null
        ? race.finishTimeSec
        : race.currentLapTimeSec,
    );
    lastLapValueEl.textContent = formatNullableLapTime(race.lastLapTimeSec);
    bestLapValueEl.textContent = formatNullableLapTime(race.bestLapTimeSec);

    const cueLabel = isRaceMode ? formatRaceCueLabel(race.phase, race.countdownCue) : null;
    if (cueLabel !== null) {
      raceCueBanner.hidden = false;
      raceCueBanner.textContent =
        race.phase === 'finished' && race.finishTimeSec !== null
          ? `${cueLabel} · ${formatElapsedTime(race.finishTimeSec)}`
          : cueLabel;
      raceCueBanner.classList.toggle('is-go', race.countdownCue === 'GO');
      raceCueBanner.classList.toggle('is-finish', race.phase === 'finished');
    } else {
      raceCueBanner.hidden = true;
    }

    wrongWayBanner.hidden = !race.wrongWay;
    invalidLapBanner.hidden = !race.currentLapInvalid;

    rpmValueEl.textContent = formatRpm(telemetry.engineRpm);

    const fill = computeRpmFillFraction(telemetry.engineRpm, telemetry.redlineRpm);
    rpmBarFill.style.width = `${(fill * 100).toFixed(1)}%`;
    const redline = isRedlineRpm(telemetry.engineRpm, telemetry.redlineRpm);
    rpmBarFill.classList.toggle('is-redline', redline);

    camBadgeEl.textContent = telemetry.debugFreeCamActive
      ? 'Debug Free Cam'
      : CHASE_CAMERA_PRESETS[telemetry.cameraPreset].label;
    transBadgeEl.textContent = telemetry.transmissionMode === 'auto' ? 'AUTO' : 'MANUAL';
    absBadgeEl.textContent = telemetry.absEnabled ? 'ABS' : 'ABS OFF';
    ghostBadgeEl.hidden = !race.ghostActive && !race.ghostSavedThisSession;
    ghostBadgeEl.textContent = race.ghostSavedThisSession
      ? 'GHOST SAVED'
      : 'GHOST';

    if (dynoOpen && activeDynoCurve !== null) {
      renderDynoChart(dynoCanvas, activeDynoCurve, lastEngineRpm);
    }

    if (debugMode) {
      dbgGrounded.textContent = `${String(telemetry.groundedWheels)}/4`;
      dbgSlip.textContent = `${telemetry.maxSlipRatio.toFixed(2)} / ${telemetry.maxSlipAngleDeg.toFixed(1)}°`;
    }
  };

  const updateDebugStats = (stats: DriveDebugStats): void => {
    if (disposed || !debugMode) {
      return;
    }
    const p = stats.profiler;
    dbgFps.textContent = String(stats.fps);
    dbgFrameMs.textContent = `${p.avgFrameMs.toFixed(2)} / ${p.maxFrameMs.toFixed(2)} ms`;
    dbgSimMs.textContent = `${p.avgSimMs.toFixed(2)} / ${p.avgRenderMs.toFixed(2)} ms`;
    const instSuffix =
      stats.renderStats.instancedDrawCalls !== undefined && stats.renderStats.instancedDrawCalls > 0
        ? ` (${String(stats.renderStats.instancedDrawCalls)} inst)`
        : '';
    dbgDrawCalls.textContent = `${String(stats.renderStats.drawCalls)} / ${String(p.drawCallBudget)}${instSuffix}`;
    dbgDrawCalls.classList.toggle('is-error', !p.withinDrawCallBudget);
    dbgTris.textContent = String(stats.renderStats.renderedTriangles);
    dbgSegments.textContent = `${String(stats.renderStats.visibleSegments)} / ${String(stats.renderStats.totalSegments)}`;
    dbgGl.textContent = stats.glError.name;
    dbgGl.classList.toggle('is-error', stats.glError.hasError);
    const g = stats.gpuResources;
    dbgGpu.textContent = `P${String(g.programs)} V${String(g.vaos)} B${String(g.buffers)} T${String(g.textures)} F${String(g.framebuffers)}`;
    dbgAudioNodes.textContent = String(stats.audioActiveNodes);
  };

  updateState(session.getSnapshot());
  updateTelemetry(session.getTelemetry());
  updateDebugStats(session.getDebugStats());

  return {
    setVisible(nextVisible: boolean): void {
      if (disposed) {
        return;
      }
      visible = nextVisible;
      hud.hidden = !nextVisible;
      if (!nextVisible) {
        raceFlow.closeSilent();
        raceScreens.setActive(false);
        touchOverlay.setActive(false);
        hudCluster.classList.remove('has-touch-overlay');
        return;
      }
      raceScreens.setActive(true);
      syncTouchOverlayActive();
      if (!currentPaused && raceFlow.getScreen() === 'none') {
        canvas.focus({ preventScroll: true });
      }
    },
    ensureInitialSessionLoaded(): void {
      if (disposed || initialLoadTriggered) {
        return;
      }
      initialLoadTriggered = true;
      if (selectedCar !== null && selectedBodyCode !== null && selectedTrackStem !== null) {
        void triggerSessionLoad();
      }
    },
    refreshTrackRecords,
    syncPreferences(prefs: UserPreferences): void {
      if (disposed) {
        return;
      }
      applyTouchControlsMode(prefs.touchControlsMode, false);
    },
    updateState,
    updateTelemetry,
    updateDebugStats,
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      touchOverlay.dispose();
      raceScreens.dispose();
      unsubscribeAudioMixer?.();
      catalogAbort?.abort();
      carsTabBtn.removeEventListener('click', onSwitchToCarViewer);
      tracksTabBtn.removeEventListener('click', onSwitchToTrackViewer);
      inspectorTabBtn.removeEventListener('click', onSwitchToInspector);
      keysBtn.removeEventListener('click', onOpenKeysClick);
      keyBindingsBtn.removeEventListener('click', onOpenKeysClick);
      resetFileBtn.removeEventListener('click', onResetFile);
      hud.remove();
    },
  };
}
