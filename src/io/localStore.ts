import {
  type RaceHistoryDatabase,
  type RecordLapInput,
  type RecordLapResult,
  type RecordRaceFinishInput,
  type RecordRaceFinishResult,
  type TrackRecord,
  clearRaceHistory,
  getTrackRecord,
  listTrackRecords,
  parseRaceHistoryJson,
  recordLapCompletion,
  recordRaceFinish,
  serializeRaceHistoryJson,
} from '../game/raceHistory';
import type { TransmissionMode } from '../physics';
import type { DriveSessionMode, HdAspectMode, RenderMode } from '../renderer';
import { DEFAULT_HD_ASPECT_MODE } from '../renderer/graphicsOptions';
import { DEFAULT_PS1_HEIGHT, DEFAULT_PS1_WIDTH } from '../renderer/ps1Math';

export const LOCAL_SETTINGS_SCHEMA_VERSION = 1;
export const LOCAL_SETTINGS_STORAGE_KEY = 'opengt2:settings:v1';
export const LOCAL_HISTORY_STORAGE_KEY = 'opengt2:race-history:v1';

/**
 * Minimal structural subset of `Storage` (`localStorage`) allowing pure unit testing and
 * transparent in-memory fallback when browser storage is blocked or unavailable.
 */
export interface KeyValueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface UserPreferences {
  readonly schemaVersion: typeof LOCAL_SETTINGS_SCHEMA_VERSION;
  readonly renderMode: RenderMode;
  readonly ps1Width: number;
  readonly ps1Height: number;
  readonly ps1Dithering: boolean;
  readonly crtFilterEnabled: boolean;
  readonly hdAspectMode: HdAspectMode;
  readonly audioMasterVolume: number;
  readonly audioSfxVolume: number;
  readonly audioMusicVolume: number;
  readonly audioMuted: boolean;
  readonly transmissionMode: TransmissionMode;
  readonly absEnabled: boolean;
  readonly ghostEnabled: boolean;
  readonly lastSessionMode: DriveSessionMode;
  readonly lastCarId: number | null;
  readonly lastTrackStem: string | null;
  readonly lastPaintIndex: number;
}

export type UserPreferencesPatch = Partial<Omit<UserPreferences, 'schemaVersion'>>;

export const DEFAULT_USER_PREFERENCES: UserPreferences = Object.freeze({
  schemaVersion: LOCAL_SETTINGS_SCHEMA_VERSION,
  renderMode: 'hd',
  ps1Width: DEFAULT_PS1_WIDTH,
  ps1Height: DEFAULT_PS1_HEIGHT,
  ps1Dithering: true,
  crtFilterEnabled: false,
  hdAspectMode: DEFAULT_HD_ASPECT_MODE,
  audioMasterVolume: 0.85,
  audioSfxVolume: 1.0,
  audioMusicVolume: 0.75,
  audioMuted: false,
  transmissionMode: 'auto',
  absEnabled: true,
  ghostEnabled: true,
  lastSessionMode: 'free-drive',
  lastCarId: null,
  lastTrackStem: null,
  lastPaintIndex: 0,
});

export interface LocalStoreOptions {
  readonly storage?: KeyValueStorageLike | null;
  readonly settingsKey?: string;
  readonly historyKey?: string;
}

export function createMemoryKeyValueStorage(): KeyValueStorageLike {
  const map = new Map<string, string>();
  return {
    getItem(key: string): string | null {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
    removeItem(key: string): void {
      map.delete(key);
    },
  };
}

function resolveBrowserLocalStorage(): KeyValueStorageLike | null {
  try {
    if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
      return null;
    }
    const candidate = globalThis.localStorage as KeyValueStorageLike | undefined;
    if (
      candidate === undefined ||
      typeof candidate.getItem !== 'function' ||
      typeof candidate.setItem !== 'function' ||
      typeof candidate.removeItem !== 'function'
    ) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

function clampUnit(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  const t = Math.trunc(value);
  if (t < min) return min;
  if (t > max) return max;
  return t;
}

/**
 * Defensively parses and validates serialized `UserPreferences` JSON.
 * Malformed JSON, mismatched schema versions, or invalid fields fall back cleanly to defaults.
 */
export function parseUserPreferencesJson(raw: string | null | undefined): UserPreferences {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ...DEFAULT_USER_PREFERENCES };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_USER_PREFERENCES };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ...DEFAULT_USER_PREFERENCES };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['schemaVersion'] !== LOCAL_SETTINGS_SCHEMA_VERSION) {
    return { ...DEFAULT_USER_PREFERENCES };
  }

  const renderMode: RenderMode = obj['renderMode'] === 'ps1' ? 'ps1' : 'hd';
  const hdAspectMode: HdAspectMode =
    obj['hdAspectMode'] === 'classic-4-3' ? 'classic-4-3' : DEFAULT_USER_PREFERENCES.hdAspectMode;
  const transmissionMode: TransmissionMode =
    obj['transmissionMode'] === 'manual' ? 'manual' : 'auto';
  const lastSessionMode: DriveSessionMode =
    obj['lastSessionMode'] === 'race' ||
    obj['lastSessionMode'] === 'time-trial' ||
    obj['lastSessionMode'] === 'free-drive'
      ? obj['lastSessionMode']
      : DEFAULT_USER_PREFERENCES.lastSessionMode;
  const lastCarId =
    typeof obj['lastCarId'] === 'number' &&
    Number.isInteger(obj['lastCarId']) &&
    obj['lastCarId'] >= 0
      ? obj['lastCarId']
      : null;
  const lastTrackStem =
    typeof obj['lastTrackStem'] === 'string' && obj['lastTrackStem'].trim().length > 0
      ? obj['lastTrackStem'].trim().toLowerCase()
      : null;

  return {
    schemaVersion: LOCAL_SETTINGS_SCHEMA_VERSION,
    renderMode,
    ps1Width: clampInt(obj['ps1Width'], 64, 1920, DEFAULT_USER_PREFERENCES.ps1Width),
    ps1Height: clampInt(obj['ps1Height'], 64, 1080, DEFAULT_USER_PREFERENCES.ps1Height),
    ps1Dithering:
      typeof obj['ps1Dithering'] === 'boolean'
        ? obj['ps1Dithering']
        : DEFAULT_USER_PREFERENCES.ps1Dithering,
    crtFilterEnabled:
      typeof obj['crtFilterEnabled'] === 'boolean'
        ? obj['crtFilterEnabled']
        : DEFAULT_USER_PREFERENCES.crtFilterEnabled,
    hdAspectMode,
    audioMasterVolume: clampUnit(
      obj['audioMasterVolume'],
      DEFAULT_USER_PREFERENCES.audioMasterVolume,
    ),
    audioSfxVolume: clampUnit(obj['audioSfxVolume'], DEFAULT_USER_PREFERENCES.audioSfxVolume),
    audioMusicVolume: clampUnit(obj['audioMusicVolume'], DEFAULT_USER_PREFERENCES.audioMusicVolume),
    audioMuted:
      typeof obj['audioMuted'] === 'boolean'
        ? obj['audioMuted']
        : DEFAULT_USER_PREFERENCES.audioMuted,
    transmissionMode,
    absEnabled:
      typeof obj['absEnabled'] === 'boolean'
        ? obj['absEnabled']
        : DEFAULT_USER_PREFERENCES.absEnabled,
    ghostEnabled:
      typeof obj['ghostEnabled'] === 'boolean'
        ? obj['ghostEnabled']
        : DEFAULT_USER_PREFERENCES.ghostEnabled,
    lastSessionMode,
    lastCarId,
    lastTrackStem,
    lastPaintIndex: clampInt(obj['lastPaintIndex'], 0, 29, DEFAULT_USER_PREFERENCES.lastPaintIndex),
  };
}

/**
 * Versioned local persistence manager for user preferences and per-track lap/race history
 * keyed by `volFingerprint` (`M10.8`). Falls back gracefully to in-memory storage when
 * `localStorage` is unavailable or restricted.
 */
export class LocalStore {
  private readonly primaryStorage: KeyValueStorageLike | null;
  private readonly fallbackStorage = createMemoryKeyValueStorage();
  private useFallback = false;
  private readonly settingsKey: string;
  private readonly historyKey: string;

  public constructor(options: LocalStoreOptions = {}) {
    this.primaryStorage =
      'storage' in options ? (options.storage ?? null) : resolveBrowserLocalStorage();
    if (this.primaryStorage === null) {
      this.useFallback = true;
    }
    this.settingsKey = options.settingsKey ?? LOCAL_SETTINGS_STORAGE_KEY;
    this.historyKey = options.historyKey ?? LOCAL_HISTORY_STORAGE_KEY;
  }

  private readRaw(key: string): string | null {
    if (this.useFallback || this.primaryStorage === null) {
      return this.fallbackStorage.getItem(key);
    }
    try {
      return this.primaryStorage.getItem(key);
    } catch {
      this.useFallback = true;
      return this.fallbackStorage.getItem(key);
    }
  }

  private writeRaw(key: string, value: string): void {
    this.fallbackStorage.setItem(key, value);
    if (this.useFallback || this.primaryStorage === null) {
      return;
    }
    try {
      this.primaryStorage.setItem(key, value);
    } catch {
      this.useFallback = true;
    }
  }

  private removeRaw(key: string): void {
    this.fallbackStorage.removeItem(key);
    if (this.useFallback || this.primaryStorage === null) {
      return;
    }
    try {
      this.primaryStorage.removeItem(key);
    } catch {
      this.useFallback = true;
    }
  }

  public loadPreferences(): UserPreferences {
    return parseUserPreferencesJson(this.readRaw(this.settingsKey));
  }

  public savePreferences(patch: UserPreferencesPatch): UserPreferences {
    const current = this.loadPreferences();
    const merged: UserPreferences = parseUserPreferencesJson(
      JSON.stringify({
        ...current,
        ...patch,
        schemaVersion: LOCAL_SETTINGS_SCHEMA_VERSION,
      }),
    );
    this.writeRaw(this.settingsKey, JSON.stringify(merged));
    return merged;
  }

  public resetPreferences(): UserPreferences {
    this.removeRaw(this.settingsKey);
    return { ...DEFAULT_USER_PREFERENCES };
  }

  public loadRaceHistory(): RaceHistoryDatabase {
    return parseRaceHistoryJson(this.readRaw(this.historyKey));
  }

  public getTrackRecord(volFingerprint: string, trackId: string): TrackRecord | null {
    return getTrackRecord(this.loadRaceHistory(), volFingerprint, trackId);
  }

  public listTrackRecords(volFingerprint: string): readonly TrackRecord[] {
    return listTrackRecords(this.loadRaceHistory(), volFingerprint);
  }

  public recordLap(input: RecordLapInput): RecordLapResult {
    const db = this.loadRaceHistory();
    const res = recordLapCompletion(db, input);
    if (res.nextDb !== db) {
      this.writeRaw(this.historyKey, serializeRaceHistoryJson(res.nextDb));
    }
    return res;
  }

  public recordRace(input: RecordRaceFinishInput): RecordRaceFinishResult {
    const db = this.loadRaceHistory();
    const res = recordRaceFinish(db, input);
    if (res.nextDb !== db) {
      this.writeRaw(this.historyKey, serializeRaceHistoryJson(res.nextDb));
    }
    return res;
  }

  public clearRaceHistory(volFingerprint?: string): void {
    if (volFingerprint === undefined) {
      this.removeRaw(this.historyKey);
      return;
    }
    const db = this.loadRaceHistory();
    const next = clearRaceHistory(db, volFingerprint);
    this.writeRaw(this.historyKey, serializeRaceHistoryJson(next));
  }

  /**
   * Clears both saved user preferences and all lap/race time history (wired into "Clear Data").
   */
  public clearAll(): void {
    this.removeRaw(this.settingsKey);
    this.removeRaw(this.historyKey);
  }
}
