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
import {
  DEFAULT_TOUCH_CONTROLS_MODE,
  DEFAULT_USER_PREFERENCES,
  LEGACY_SETTINGS_SCHEMA_VERSION_V1,
  LEGACY_SETTINGS_SCHEMA_VERSION_V2,
  LEGACY_SETTINGS_STORAGE_KEY_V1,
  LEGACY_SETTINGS_STORAGE_KEY_V2,
  LOCAL_SETTINGS_SCHEMA_VERSION,
  LOCAL_SETTINGS_STORAGE_KEY,
  type SettingsParseResult,
  type TouchControlsVisibilityMode,
  type UserPreferences,
  type UserPreferencesPatch,
  createDefaultUserPreferences,
  migrateAndParseSettingsJson,
  parseUserPreferencesJson,
  serializeUserPreferencesJson,
} from './settingsSchema';

export {
  DEFAULT_TOUCH_CONTROLS_MODE,
  DEFAULT_USER_PREFERENCES,
  LEGACY_SETTINGS_SCHEMA_VERSION_V1,
  LEGACY_SETTINGS_SCHEMA_VERSION_V2,
  LEGACY_SETTINGS_STORAGE_KEY_V1,
  LEGACY_SETTINGS_STORAGE_KEY_V2,
  LOCAL_SETTINGS_SCHEMA_VERSION,
  LOCAL_SETTINGS_STORAGE_KEY,
  createDefaultUserPreferences,
  migrateAndParseSettingsJson,
  parseUserPreferencesJson,
  serializeUserPreferencesJson,
  type SettingsParseResult,
  type TouchControlsVisibilityMode,
  type UserPreferences,
  type UserPreferencesPatch,
};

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

export interface LocalStoreOptions {
  readonly storage?: KeyValueStorageLike | null;
  readonly settingsKey?: string;
  readonly legacySettingsKeyV2?: string;
  readonly legacySettingsKeyV1?: string;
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

/**
 * Versioned local persistence manager for user preferences (`v3` with automatic `v1 -> v2 -> v3`
 * migration, `M12.3` / `M13.1`) and per-track lap/race history keyed by `volFingerprint` (`M10.8`).
 * Falls back gracefully to in-memory storage when `localStorage` is unavailable or restricted.
 */
export class LocalStore {
  private readonly primaryStorage: KeyValueStorageLike | null;
  private readonly fallbackStorage = createMemoryKeyValueStorage();
  private useFallback = false;
  private readonly settingsKey: string;
  private readonly legacySettingsKeyV2: string;
  private readonly legacySettingsKeyV1: string;
  private readonly historyKey: string;

  public constructor(options: LocalStoreOptions = {}) {
    this.primaryStorage =
      'storage' in options ? (options.storage ?? null) : resolveBrowserLocalStorage();
    if (this.primaryStorage === null) {
      this.useFallback = true;
    }
    this.settingsKey = options.settingsKey ?? LOCAL_SETTINGS_STORAGE_KEY;
    this.legacySettingsKeyV2 = options.legacySettingsKeyV2 ?? LEGACY_SETTINGS_STORAGE_KEY_V2;
    this.legacySettingsKeyV1 = options.legacySettingsKeyV1 ?? LEGACY_SETTINGS_STORAGE_KEY_V1;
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

  private cleanupLegacySettingsKeys(): void {
    if (this.legacySettingsKeyV2 !== this.settingsKey) {
      this.removeRaw(this.legacySettingsKeyV2);
    }
    if (this.legacySettingsKeyV1 !== this.settingsKey) {
      this.removeRaw(this.legacySettingsKeyV1);
    }
  }

  /**
   * Loads user preferences from `v3` storage, deterministically migrating any legacy `v2` or `v1`
   * payload into `v3` (and persisting the upgraded record cleanly) when `v3` is absent.
   */
  public loadPreferences(): UserPreferences {
    const rawV3 = this.readRaw(this.settingsKey);
    if (rawV3 !== null) {
      const parsed = migrateAndParseSettingsJson(rawV3);
      if (parsed.migratedFromVersion !== null) {
        this.writeRaw(this.settingsKey, serializeUserPreferencesJson(parsed.preferences));
      }
      return parsed.preferences;
    }

    const legacyKeys = [this.legacySettingsKeyV2, this.legacySettingsKeyV1];
    for (const legacyKey of legacyKeys) {
      if (legacyKey === this.settingsKey) {
        continue;
      }
      const rawLegacy = this.readRaw(legacyKey);
      if (rawLegacy !== null) {
        const parsed = migrateAndParseSettingsJson(rawLegacy);
        if (!parsed.fellBackToDefaults) {
          this.writeRaw(this.settingsKey, serializeUserPreferencesJson(parsed.preferences));
          this.cleanupLegacySettingsKeys();
        }
        return parsed.preferences;
      }
    }

    return createDefaultUserPreferences();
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
    this.writeRaw(this.settingsKey, serializeUserPreferencesJson(merged));
    this.cleanupLegacySettingsKeys();
    return merged;
  }

  /**
   * Resets only user preferences back to clean `v3` defaults without touching per-track
   * lap/race history or saved ghosts (`M12.3` / `M13.1`).
   */
  public resetPreferencesToDefaults(): UserPreferences {
    this.removeRaw(this.settingsKey);
    this.cleanupLegacySettingsKeys();
    return createDefaultUserPreferences();
  }

  public resetPreferences(): UserPreferences {
    return this.resetPreferencesToDefaults();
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
   * Clears both saved user preferences (v3 + legacy v2/v1) and all lap/race time history
   * (wired into global "Clear Data").
   */
  public clearAll(): void {
    this.removeRaw(this.settingsKey);
    this.cleanupLegacySettingsKeys();
    this.removeRaw(this.historyKey);
  }
}
