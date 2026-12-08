import {
  DEFAULT_INPUT_BINDINGS,
  INPUT_CONTEXTS,
  isForbiddenModifierCode,
  type ContextBindings,
  type InputAction,
  type InputBindings,
  type InputContext,
} from '../core/input';
import type { TransmissionMode } from '../physics';
import type { DriveSessionMode, HdAspectMode, RenderMode } from '../renderer';
import { DEFAULT_HD_ASPECT_MODE } from '../renderer/graphicsOptions';
import {
  DEFAULT_HD_QUALITY_SETTINGS,
  type HdQualitySettings,
  cloneHdQualitySettings,
  createDefaultHdQualitySettings,
  sanitizeHdQualitySettings,
} from '../renderer/hdQuality';
import { DEFAULT_PS1_HEIGHT, DEFAULT_PS1_WIDTH } from '../renderer/ps1Math';

export const LEGACY_SETTINGS_SCHEMA_VERSION_V1 = 1;
export const LEGACY_SETTINGS_SCHEMA_VERSION_V2 = 2;
export const LOCAL_SETTINGS_SCHEMA_VERSION = 3;

export const LEGACY_SETTINGS_STORAGE_KEY_V1 = 'opengt2:settings:v1';
export const LEGACY_SETTINGS_STORAGE_KEY_V2 = 'opengt2:settings:v2';
export const LOCAL_SETTINGS_STORAGE_KEY = 'opengt2:settings:v3';

export type TouchControlsVisibilityMode = 'auto' | 'on' | 'off';

export const DEFAULT_TOUCH_CONTROLS_MODE: TouchControlsVisibilityMode = 'auto';

const MAX_KEY_CODE_LENGTH = 32;
const MAX_CODES_PER_ACTION = 4;
const VALID_KEY_CODE_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/;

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
  readonly touchControlsMode: TouchControlsVisibilityMode;
  readonly keyBindings: InputBindings;
  readonly hdQuality: HdQualitySettings;
}

export type UserPreferencesPatch = Partial<Omit<UserPreferences, 'schemaVersion'>>;

export interface SettingsParseResult {
  readonly preferences: UserPreferences;
  readonly migratedFromVersion: number | null;
  readonly fellBackToDefaults: boolean;
}

export function cloneInputBindingsMap(source: InputBindings): InputBindings {
  const cloneContext = (ctx: InputContext): ContextBindings => {
    const out: Partial<Record<InputAction, readonly string[]>> = {};
    const src = source[ctx];
    for (const [action, codes] of Object.entries(src)) {
      if (codes !== undefined) {
        out[action as InputAction] = Object.freeze([...codes]);
      }
    }
    return Object.freeze(out);
  };

  return Object.freeze({
    menu: cloneContext('menu'),
    viewer: cloneContext('viewer'),
    freecam: cloneContext('freecam'),
    race: cloneContext('race'),
  });
}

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
  touchControlsMode: DEFAULT_TOUCH_CONTROLS_MODE,
  keyBindings: cloneInputBindingsMap(DEFAULT_INPUT_BINDINGS),
  hdQuality: DEFAULT_HD_QUALITY_SETTINGS,
});

export function createDefaultUserPreferences(): UserPreferences {
  return {
    ...DEFAULT_USER_PREFERENCES,
    keyBindings: cloneInputBindingsMap(DEFAULT_INPUT_BINDINGS),
    hdQuality: createDefaultHdQualitySettings(),
  };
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

export function isValidKeyCodeString(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (value.length === 0 || value.length > MAX_KEY_CODE_LENGTH) {
    return false;
  }
  if (!VALID_KEY_CODE_PATTERN.test(value)) {
    return false;
  }
  return !isForbiddenModifierCode(value);
}

/**
 * Defensively validates and sanitizes persisted per-context `keyBindings` (`M12.3` / `M12.9`):
 * - Drops unknown contexts and unknown actions not defined in `DEFAULT_INPUT_BINDINGS`.
 * - Rejects non-string, malformed, or forbidden modifier codes (`Ctrl`/`Alt`/`Meta`/`OS`).
 * - Deduplicates codes within an action and prevents intra-context conflicts across actions.
 * - Falls back to non-conflicting default codes for any missing or completely invalid action entry.
 */
export function sanitizePersistedKeyBindings(raw: unknown): InputBindings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return cloneInputBindingsMap(DEFAULT_INPUT_BINDINGS);
  }
  const rawRecord = raw as Record<string, unknown>;

  const sanitizeContext = (context: InputContext): ContextBindings => {
    const defaultCtx = DEFAULT_INPUT_BINDINGS[context];
    const rawCtxCandidate = rawRecord[context];
    const rawCtx =
      typeof rawCtxCandidate === 'object' &&
      rawCtxCandidate !== null &&
      !Array.isArray(rawCtxCandidate)
        ? (rawCtxCandidate as Record<string, unknown>)
        : null;

    const usedInContext = new Set<string>();
    const result: Partial<Record<InputAction, readonly string[]>> = {};
    const defaultEntries = Object.entries(defaultCtx) as [InputAction, readonly string[]][];

    // First pass: keep explicit valid entries from rawCtx so custom bindings take precedence
    // over defaults if a custom key happens to be another action's default key.
    const explicitResolved = new Map<InputAction, string[]>();
    for (const [action] of defaultEntries) {
      if (rawCtx === null || !(action in rawCtx)) {
        continue;
      }
      const rawCodes = rawCtx[action];
      if (!Array.isArray(rawCodes)) {
        continue;
      }
      const cleaned: string[] = [];
      for (const candidate of rawCodes) {
        if (cleaned.length >= MAX_CODES_PER_ACTION) {
          break;
        }
        if (!isValidKeyCodeString(candidate)) {
          continue;
        }
        if (usedInContext.has(candidate)) {
          continue;
        }
        usedInContext.add(candidate);
        cleaned.push(candidate);
      }
      if (cleaned.length > 0) {
        explicitResolved.set(action, cleaned);
      }
    }

    // Second pass: populate explicit entries and fall back to non-conflicting defaults for
    // omitted or fully-invalid actions.
    for (const [action, defaultCodes] of defaultEntries) {
      const explicit = explicitResolved.get(action);
      if (explicit !== undefined) {
        result[action] = Object.freeze(explicit);
        continue;
      }
      const fallbackCodes: string[] = [];
      for (const code of defaultCodes) {
        if (!usedInContext.has(code) && !isForbiddenModifierCode(code)) {
          usedInContext.add(code);
          fallbackCodes.push(code);
        }
      }
      result[action] = Object.freeze(fallbackCodes);
    }

    return Object.freeze(result);
  };

  const out: Partial<Record<InputContext, ContextBindings>> = {};
  for (const context of INPUT_CONTEXTS) {
    out[context] = sanitizeContext(context);
  }
  return Object.freeze(out as InputBindings);
}

function parseTouchControlsMode(value: unknown): TouchControlsVisibilityMode {
  if (value === 'auto' || value === 'on' || value === 'off') {
    return value;
  }
  return DEFAULT_TOUCH_CONTROLS_MODE;
}

function parseCommonFields(obj: Record<string, unknown>): Omit<
  UserPreferences,
  'schemaVersion' | 'touchControlsMode' | 'keyBindings' | 'hdQuality'
> {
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
 * Pure deterministic settings parser & schema migrator (`M12.3` -> `M13.1`):
 * - `schemaVersion: 3`: validates and sanitizes all v3 fields (including `hdQuality` preset & overrides).
 * - `schemaVersion: 2`: deterministically migrates all v2 preferences (`touchControlsMode`, `keyBindings`, etc.) to v3.
 * - `schemaVersion: 1`: deterministically migrates all v1 preferences through v2 -> v3 while initializing new fields to clean defaults.
 * - Corrupt JSON, unknown/future schema versions, or non-object payloads fall back cleanly to defaults.
 */
export function migrateAndParseSettingsJson(raw: string | null | undefined): SettingsParseResult {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return {
      preferences: createDefaultUserPreferences(),
      migratedFromVersion: null,
      fellBackToDefaults: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      preferences: createDefaultUserPreferences(),
      migratedFromVersion: null,
      fellBackToDefaults: true,
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      preferences: createDefaultUserPreferences(),
      migratedFromVersion: null,
      fellBackToDefaults: true,
    };
  }

  const obj = parsed as Record<string, unknown>;
  const version = obj['schemaVersion'];

  if (version === LEGACY_SETTINGS_SCHEMA_VERSION_V1) {
    const common = parseCommonFields(obj);
    return {
      preferences: {
        schemaVersion: LOCAL_SETTINGS_SCHEMA_VERSION,
        ...common,
        touchControlsMode: DEFAULT_TOUCH_CONTROLS_MODE,
        keyBindings: cloneInputBindingsMap(DEFAULT_INPUT_BINDINGS),
        hdQuality: createDefaultHdQualitySettings(),
      },
      migratedFromVersion: LEGACY_SETTINGS_SCHEMA_VERSION_V1,
      fellBackToDefaults: false,
    };
  }

  if (version === LEGACY_SETTINGS_SCHEMA_VERSION_V2) {
    const common = parseCommonFields(obj);
    return {
      preferences: {
        schemaVersion: LOCAL_SETTINGS_SCHEMA_VERSION,
        ...common,
        touchControlsMode: parseTouchControlsMode(obj['touchControlsMode']),
        keyBindings: sanitizePersistedKeyBindings(obj['keyBindings']),
        hdQuality: createDefaultHdQualitySettings(),
      },
      migratedFromVersion: LEGACY_SETTINGS_SCHEMA_VERSION_V2,
      fellBackToDefaults: false,
    };
  }

  if (version === LOCAL_SETTINGS_SCHEMA_VERSION) {
    const common = parseCommonFields(obj);
    return {
      preferences: {
        schemaVersion: LOCAL_SETTINGS_SCHEMA_VERSION,
        ...common,
        touchControlsMode: parseTouchControlsMode(obj['touchControlsMode']),
        keyBindings: sanitizePersistedKeyBindings(obj['keyBindings']),
        hdQuality: cloneHdQualitySettings(sanitizeHdQualitySettings(obj['hdQuality'])),
      },
      migratedFromVersion: null,
      fellBackToDefaults: false,
    };
  }

  // Forward-safe fallback for unknown / future schema versions.
  return {
    preferences: createDefaultUserPreferences(),
    migratedFromVersion: null,
    fellBackToDefaults: true,
  };
}

/**
 * Defensively parses and migrates serialized `UserPreferences` JSON to schema `v3`.
 */
export function parseUserPreferencesJson(raw: string | null | undefined): UserPreferences {
  return migrateAndParseSettingsJson(raw).preferences;
}

export function serializeUserPreferencesJson(prefs: UserPreferences): string {
  return JSON.stringify(prefs);
}
