import type { InputManager } from '../../core/input';
import type { CarCatalogEntry } from '../../formats/gtdb';
import { type DriveLayout, type TransmissionMode, buildCarPhysicsSpec } from '../../physics';
import type { DriveRaceStandingRow, DriveSessionMode } from '../../renderer';
import { MenuInputController } from './menuNavigation';

export type RaceOverlayScreen = 'none' | 'setup' | 'pause' | 'results';

export type RaceSetupItemId =
  | 'mode'
  | 'car'
  | 'paint'
  | 'track'
  | 'ghost'
  | 'transmission'
  | 'start';

export type PauseItemId = 'resume' | 'restart' | 'setup' | 'mute';

export type ResultsItemId = 'race-again' | 'setup';

export type TrackTopologyKind = 'closed-circuit' | 'point-to-point' | 'unknown';

export const RACE_MODE_ORDER: readonly DriveSessionMode[] = Object.freeze([
  'race',
  'time-trial',
  'free-drive',
]);

export const PAUSE_ITEM_ORDER: readonly PauseItemId[] = Object.freeze([
  'resume',
  'restart',
  'setup',
  'mute',
]);

export const RESULTS_ITEM_ORDER: readonly ResultsItemId[] = Object.freeze([
  'race-again',
  'setup',
]);

export interface RaceSetupCarStats {
  readonly ps: number | null;
  readonly weightKg: number | null;
  readonly drivetrain: DriveLayout;
  readonly aspiration: 'Turbo' | 'NA';
  readonly yearLabel: string | null;
}

export interface RaceSetupCarOption {
  readonly carId: number;
  readonly bodyCode: string;
  readonly displayName: string;
  readonly stats: RaceSetupCarStats;
  readonly paintCount: number;
}

export interface RaceSetupTrackOption {
  readonly stem: string;
  readonly compressedBytes: number;
  readonly topology: TrackTopologyKind;
  readonly lengthMeters: number | null;
  readonly hasGhost: boolean;
  readonly ghostBestLapSec: number | null;
  readonly bestLapSec: number | null;
  readonly bestRaceTimeSec: number | null;
}

export interface RaceResultsData {
  readonly sessionMode: DriveSessionMode;
  readonly trackStem: string;
  readonly carName: string;
  readonly standings: readonly DriveRaceStandingRow[];
  readonly playerPosition: number;
  readonly totalRacers: number;
  readonly totalTimeSec: number | null;
  readonly bestLapTimeSec: number | null;
  readonly lapTimesSec: readonly number[];
  readonly isNewBestLap: boolean;
  readonly isNewBestRace: boolean;
  readonly ghostSaved: boolean;
  readonly savedTrackBestLapSec: number | null;
  readonly savedTrackBestRaceSec: number | null;
}

export interface RaceSetupSelection {
  readonly sessionMode: DriveSessionMode;
  readonly carIndex: number;
  readonly paintIndex: number;
  readonly trackIndex: number;
  readonly ghostEnabled: boolean;
  readonly transmissionMode: TransmissionMode;
}

export type RaceFlowCommand =
  | {
      readonly type: 'start-session';
      readonly car: RaceSetupCarOption;
      readonly track: RaceSetupTrackOption;
      readonly paintIndex: number;
      readonly sessionMode: DriveSessionMode;
      readonly ghostEnabled: boolean;
      readonly transmissionMode: TransmissionMode;
    }
  | { readonly type: 'resume-race' }
  | { readonly type: 'restart-race' }
  | { readonly type: 'open-setup' }
  | { readonly type: 'toggle-mute' };

export interface RaceFlowSnapshot {
  readonly screen: RaceOverlayScreen;
  readonly setupItems: readonly RaceSetupItemId[];
  readonly focusedSetupItem: RaceSetupItemId;
  readonly focusedPauseItem: PauseItemId;
  readonly focusedResultsItem: ResultsItemId;
  readonly selection: RaceSetupSelection;
  readonly selectedCar: RaceSetupCarOption | null;
  readonly selectedTrack: RaceSetupTrackOption | null;
  readonly canResumeFromSetup: boolean;
  readonly muted: boolean;
  readonly results: RaceResultsData | null;
}

export function formatDriveModeLabel(mode: DriveSessionMode): string {
  switch (mode) {
    case 'race':
      return 'Race (3 Laps)';
    case 'time-trial':
      return 'Time Trial (Ghost)';
    case 'free-drive':
      return 'Free Drive';
  }
}

export function formatTrackTopologyBadge(topology: TrackTopologyKind): string {
  switch (topology) {
    case 'closed-circuit':
      return 'Closed Circuit';
    case 'point-to-point':
      return 'Point-to-Point Strip';
    case 'unknown':
      return 'Circuit (.tro)';
  }
}

/**
 * Extracts verified E3/E2 vehicle stats (`PS`, `kg`, `drivetrain`, `Turbo/NA`) from `CarCatalogEntry`
 * without touching any E0 fields or modifying `carSpec.ts`.
 */
export function buildRaceSetupCarStats(entry: CarCatalogEntry): RaceSetupCarStats {
  const spec = buildCarPhysicsSpec(entry);
  const ps =
    entry.engine !== null && Number.isFinite(entry.engine.ps) && entry.engine.ps > 0
      ? entry.engine.ps
      : null;
  const weightKg =
    entry.dimensions !== null &&
    Number.isFinite(entry.dimensions.weightKg) &&
    entry.dimensions.weightKg > 0
      ? entry.dimensions.weightKg
      : null;
  const year = entry.carData.year;
  const yearLabel =
    Number.isInteger(year) && year > 0 && year <= 99
      ? `'${String(year).padStart(2, '0')}`
      : null;

  return {
    ps,
    weightKg,
    drivetrain: spec.drivetrain.driveLayout,
    aspiration: entry.carData.turboPart > 0 ? 'Turbo' : 'NA',
    yearLabel,
  };
}

function wrapIndex(index: number, length: number): number {
  if (length <= 0) {
    return 0;
  }
  const mod = index % length;
  return mod < 0 ? mod + length : mod;
}

/**
 * Pure, DOM-free controller governing the `Race Setup`, `Pause Overlay`, and `Race Results`
 * screens plus `InputManager` `menu <-> race` transitions (`M10.7`).
 */
export class RaceFlowController {
  private readonly menuInput: MenuInputController;
  private screen: RaceOverlayScreen = 'none';
  private cars: RaceSetupCarOption[] = [];
  private tracks: RaceSetupTrackOption[] = [];

  private sessionMode: DriveSessionMode = 'race';
  private carIndex = 0;
  private paintIndex = 0;
  private trackIndex = 0;
  private ghostEnabled = true;
  private transmissionMode: TransmissionMode = 'auto';
  private muted = false;
  private canResumeFromSetup = false;
  private results: RaceResultsData | null = null;

  private focusedSetupItem: RaceSetupItemId = 'start';
  private pauseFocusIndex = 0;
  private resultsFocusIndex = 0;

  public constructor(inputManager: InputManager) {
    this.menuInput = new MenuInputController(inputManager);
  }

  public setCars(cars: readonly RaceSetupCarOption[], selectedCarId?: number | null): void {
    this.cars = [...cars];
    if (selectedCarId !== undefined && selectedCarId !== null) {
      const idx = this.cars.findIndex((c) => c.carId === selectedCarId);
      this.carIndex = idx >= 0 ? idx : 0;
    } else {
      this.carIndex = this.cars.length > 0 ? Math.min(this.carIndex, this.cars.length - 1) : 0;
    }
    this.clampPaintIndex();
  }

  public updateCarPaintCount(carId: number, paintCount: number): void {
    const safeCount = Math.max(1, Math.trunc(paintCount));
    const idx = this.cars.findIndex((c) => c.carId === carId);
    if (idx >= 0) {
      const prev = this.cars[idx]!;
      this.cars[idx] = { ...prev, paintCount: safeCount };
      if (idx === this.carIndex) {
        this.clampPaintIndex();
      }
    }
  }

  public setTracks(tracks: readonly RaceSetupTrackOption[], selectedStem?: string | null): void {
    this.tracks = [...tracks];
    if (selectedStem !== undefined && selectedStem !== null) {
      const norm = selectedStem.trim().toLowerCase();
      const idx = this.tracks.findIndex((t) => t.stem === norm);
      this.trackIndex = idx >= 0 ? idx : 0;
    } else {
      this.trackIndex =
        this.tracks.length > 0 ? Math.min(this.trackIndex, this.tracks.length - 1) : 0;
    }
    this.ensureValidSetupFocus();
  }

  public updateTrackMeta(
    stem: string,
    patch: Partial<
      Pick<
        RaceSetupTrackOption,
        'topology' | 'lengthMeters' | 'hasGhost' | 'ghostBestLapSec' | 'bestLapSec' | 'bestRaceTimeSec'
      >
    >,
  ): void {
    const norm = stem.trim().toLowerCase();
    const idx = this.tracks.findIndex((t) => t.stem === norm);
    if (idx < 0) {
      return;
    }
    const prev = this.tracks[idx]!;
    this.tracks[idx] = {
      ...prev,
      ...patch,
    };
    this.ensureValidSetupFocus();
  }

  public syncExternalSelection(patch: {
    readonly sessionMode?: DriveSessionMode;
    readonly carId?: number | null;
    readonly paintIndex?: number;
    readonly trackStem?: string | null;
    readonly ghostEnabled?: boolean;
    readonly transmissionMode?: TransmissionMode;
    readonly muted?: boolean;
    readonly canResumeFromSetup?: boolean;
  }): void {
    if (patch.sessionMode !== undefined) {
      this.sessionMode = patch.sessionMode;
    }
    if (patch.carId !== undefined && patch.carId !== null) {
      const idx = this.cars.findIndex((c) => c.carId === patch.carId);
      if (idx >= 0) {
        this.carIndex = idx;
      }
    }
    if (patch.paintIndex !== undefined) {
      this.paintIndex = Math.max(0, Math.trunc(patch.paintIndex));
      this.clampPaintIndex();
    }
    if (patch.trackStem !== undefined && patch.trackStem !== null) {
      const norm = patch.trackStem.trim().toLowerCase();
      const idx = this.tracks.findIndex((t) => t.stem === norm);
      if (idx >= 0) {
        this.trackIndex = idx;
      }
    }
    if (patch.ghostEnabled !== undefined) {
      this.ghostEnabled = patch.ghostEnabled;
    }
    if (patch.transmissionMode !== undefined) {
      this.transmissionMode = patch.transmissionMode;
    }
    if (patch.muted !== undefined) {
      this.muted = patch.muted;
    }
    if (patch.canResumeFromSetup !== undefined) {
      this.canResumeFromSetup = patch.canResumeFromSetup;
    }
    this.ensureValidSetupFocus();
  }

  public openSetup(options?: { readonly canResume?: boolean; readonly focusItem?: RaceSetupItemId }): void {
    if (options?.canResume !== undefined) {
      this.canResumeFromSetup = options.canResume;
    }
    this.screen = 'setup';
    this.focusedSetupItem = options?.focusItem ?? 'mode';
    this.ensureValidSetupFocus();
    this.menuInput.switchContext('menu');
  }

  public openPause(): void {
    this.screen = 'pause';
    this.pauseFocusIndex = 0;
    this.menuInput.switchContext('menu');
  }

  public openResults(results: RaceResultsData): void {
    this.results = results;
    this.screen = 'results';
    this.resultsFocusIndex = 0;
    this.menuInput.switchContext('menu');
  }

  public updateResults(results: RaceResultsData): void {
    this.results = results;
  }

  /**
   * Closes any active overlay and transitions `InputManager` cleanly back to `'race'` context
   * with all held keys released (`M10.7`).
   */
  public closeToRace(): void {
    this.screen = 'none';
    this.menuInput.switchContext('race');
  }

  /**
   * Hides any overlay without forcing `'race'` context (used when switching to another top-level tab).
   */
  public closeSilent(): void {
    this.screen = 'none';
    this.menuInput.resetLatches(false);
  }

  public getScreen(): RaceOverlayScreen {
    return this.screen;
  }

  public getActiveSetupItems(): readonly RaceSetupItemId[] {
    const selectedTrack = this.tracks[this.trackIndex] ?? null;
    const selectedCar = this.cars[this.carIndex] ?? null;
    const items: RaceSetupItemId[] = ['mode', 'car'];
    if (selectedCar !== null && selectedCar.paintCount > 1) {
      items.push('paint');
    }
    items.push('track');
    if (selectedTrack !== null && selectedTrack.hasGhost) {
      items.push('ghost');
    }
    items.push('transmission', 'start');
    return items;
  }

  public focusSetupItem(item: RaceSetupItemId): void {
    if (this.getActiveSetupItems().includes(item)) {
      this.focusedSetupItem = item;
    }
  }

  public focusPauseItem(item: PauseItemId): void {
    const idx = PAUSE_ITEM_ORDER.indexOf(item);
    if (idx >= 0) {
      this.pauseFocusIndex = idx;
    }
  }

  public focusResultsItem(item: ResultsItemId): void {
    const idx = RESULTS_ITEM_ORDER.indexOf(item);
    if (idx >= 0) {
      this.resultsFocusIndex = idx;
    }
  }

  public adjustSetupItem(item: RaceSetupItemId, delta: -1 | 1): boolean {
    switch (item) {
      case 'mode': {
        const idx = RACE_MODE_ORDER.indexOf(this.sessionMode);
        this.sessionMode = RACE_MODE_ORDER[wrapIndex(idx + delta, RACE_MODE_ORDER.length)]!;
        return true;
      }
      case 'car': {
        if (this.cars.length <= 1) {
          return false;
        }
        this.carIndex = wrapIndex(this.carIndex + delta, this.cars.length);
        this.paintIndex = 0;
        this.ensureValidSetupFocus();
        return true;
      }
      case 'paint': {
        const car = this.cars[this.carIndex];
        if (car === undefined || car.paintCount <= 1) {
          return false;
        }
        this.paintIndex = wrapIndex(this.paintIndex + delta, car.paintCount);
        return true;
      }
      case 'track': {
        if (this.tracks.length <= 1) {
          return false;
        }
        this.trackIndex = wrapIndex(this.trackIndex + delta, this.tracks.length);
        this.ensureValidSetupFocus();
        return true;
      }
      case 'ghost': {
        this.ghostEnabled = !this.ghostEnabled;
        return true;
      }
      case 'transmission': {
        this.transmissionMode = this.transmissionMode === 'auto' ? 'manual' : 'auto';
        return true;
      }
      case 'start':
        return false;
    }
  }

  public activateSetupItem(item: RaceSetupItemId): RaceFlowCommand | null {
    if (item === 'start') {
      return this.confirmStartSession();
    }
    this.adjustSetupItem(item, 1);
    return null;
  }

  public confirmStartSession(): RaceFlowCommand | null {
    const car = this.cars[this.carIndex] ?? null;
    const track = this.tracks[this.trackIndex] ?? null;
    if (car === null || track === null) {
      return null;
    }
    this.closeToRace();
    return {
      type: 'start-session',
      car,
      track,
      paintIndex: this.paintIndex,
      sessionMode: this.sessionMode,
      ghostEnabled: this.ghostEnabled && track.hasGhost,
      transmissionMode: this.transmissionMode,
    };
  }

  public activatePauseItem(item: PauseItemId): RaceFlowCommand {
    switch (item) {
      case 'resume':
        this.closeToRace();
        return { type: 'resume-race' };
      case 'restart':
        this.closeToRace();
        return { type: 'restart-race' };
      case 'setup':
        this.openSetup({ canResume: true });
        return { type: 'open-setup' };
      case 'mute':
        this.muted = !this.muted;
        return { type: 'toggle-mute' };
    }
  }

  public activateResultsItem(item: ResultsItemId): RaceFlowCommand {
    switch (item) {
      case 'race-again':
        this.closeToRace();
        return { type: 'restart-race' };
      case 'setup':
        this.openSetup({ canResume: false });
        return { type: 'open-setup' };
    }
  }

  /**
   * Advances keyboard navigation by polling `InputManager` (`menu` context) and returns any
   * resulting command (`start-session`, `resume-race`, `restart-race`, `open-setup`, `toggle-mute`).
   */
  public stepInput(): { readonly changed: boolean; readonly command: RaceFlowCommand | null } {
    if (this.screen === 'none') {
      this.menuInput.resetLatches(false);
      return { changed: false, command: null };
    }

    const edges = this.menuInput.poll();

    if (this.screen === 'pause') {
      if (edges.back || edges.pauseKey) {
        return { changed: true, command: this.activatePauseItem('resume') };
      }
      let changed = false;
      if (edges.up || edges.left) {
        this.pauseFocusIndex = wrapIndex(this.pauseFocusIndex - 1, PAUSE_ITEM_ORDER.length);
        changed = true;
      } else if (edges.down || edges.right) {
        this.pauseFocusIndex = wrapIndex(this.pauseFocusIndex + 1, PAUSE_ITEM_ORDER.length);
        changed = true;
      }
      if (edges.confirm) {
        const item = PAUSE_ITEM_ORDER[this.pauseFocusIndex]!;
        return { changed: true, command: this.activatePauseItem(item) };
      }
      return { changed, command: null };
    }

    if (this.screen === 'results') {
      if (edges.back) {
        return { changed: true, command: this.activateResultsItem('setup') };
      }
      let changed = false;
      if (edges.up || edges.left) {
        this.resultsFocusIndex = wrapIndex(this.resultsFocusIndex - 1, RESULTS_ITEM_ORDER.length);
        changed = true;
      } else if (edges.down || edges.right) {
        this.resultsFocusIndex = wrapIndex(this.resultsFocusIndex + 1, RESULTS_ITEM_ORDER.length);
        changed = true;
      }
      if (edges.confirm) {
        const item = RESULTS_ITEM_ORDER[this.resultsFocusIndex]!;
        return { changed: true, command: this.activateResultsItem(item) };
      }
      return { changed, command: null };
    }

    // screen === 'setup'
    if (edges.back && this.canResumeFromSetup) {
      this.closeToRace();
      return { changed: true, command: { type: 'resume-race' } };
    }

    const items = this.getActiveSetupItems();
    const curIdx = Math.max(0, items.indexOf(this.focusedSetupItem));
    let changed = false;

    if (edges.up) {
      this.focusedSetupItem = items[wrapIndex(curIdx - 1, items.length)]!;
      changed = true;
    } else if (edges.down) {
      this.focusedSetupItem = items[wrapIndex(curIdx + 1, items.length)]!;
      changed = true;
    }

    if (edges.left) {
      if (this.adjustSetupItem(this.focusedSetupItem, -1)) {
        changed = true;
      }
    } else if (edges.right) {
      if (this.adjustSetupItem(this.focusedSetupItem, 1)) {
        changed = true;
      }
    }

    if (edges.confirm) {
      const cmd = this.activateSetupItem(this.focusedSetupItem);
      return { changed: true, command: cmd };
    }

    return { changed, command: null };
  }

  public getSnapshot(): RaceFlowSnapshot {
    const setupItems = this.getActiveSetupItems();
    this.ensureValidSetupFocus();
    return {
      screen: this.screen,
      setupItems,
      focusedSetupItem: this.focusedSetupItem,
      focusedPauseItem: PAUSE_ITEM_ORDER[this.pauseFocusIndex]!,
      focusedResultsItem: RESULTS_ITEM_ORDER[this.resultsFocusIndex]!,
      selection: {
        sessionMode: this.sessionMode,
        carIndex: this.carIndex,
        paintIndex: this.paintIndex,
        trackIndex: this.trackIndex,
        ghostEnabled: this.ghostEnabled,
        transmissionMode: this.transmissionMode,
      },
      selectedCar: this.cars[this.carIndex] ?? null,
      selectedTrack: this.tracks[this.trackIndex] ?? null,
      canResumeFromSetup: this.canResumeFromSetup,
      muted: this.muted,
      results: this.results,
    };
  }

  private clampPaintIndex(): void {
    const car = this.cars[this.carIndex];
    const maxPaint = car !== undefined ? Math.max(0, car.paintCount - 1) : 0;
    if (this.paintIndex > maxPaint) {
      this.paintIndex = 0;
    }
  }

  private ensureValidSetupFocus(): void {
    const items = this.getActiveSetupItems();
    if (!items.includes(this.focusedSetupItem)) {
      this.focusedSetupItem = items[0] ?? 'start';
    }
  }
}
