import { describe, expect, it } from 'vitest';
import { DEFAULT_INPUT_BINDINGS, validateBindings } from '../../src/core/input';
import {
  DEFAULT_TOUCH_CONTROLS_MODE,
  DEFAULT_USER_PREFERENCES,
  LEGACY_SETTINGS_SCHEMA_VERSION_V1,
  LEGACY_SETTINGS_STORAGE_KEY_V1,
  LOCAL_HISTORY_STORAGE_KEY,
  LOCAL_SETTINGS_SCHEMA_VERSION,
  LOCAL_SETTINGS_STORAGE_KEY,
  LocalStore,
  createMemoryKeyValueStorage,
  migrateAndParseSettingsJson,
  parseUserPreferencesJson,
  sanitizePersistedKeyBindings,
} from '../../src/io';

describe('M12.3 — Settings Schema Versioning & Migration (settingsSchema.ts + LocalStore)', () => {
  it('deterministically migrates a v1 payload to v2 preserving every existing preference', () => {
    const v1Payload = JSON.stringify({
      schemaVersion: LEGACY_SETTINGS_SCHEMA_VERSION_V1,
      renderMode: 'ps1',
      ps1Width: 512,
      ps1Height: 240,
      ps1Dithering: false,
      crtFilterEnabled: true,
      hdAspectMode: 'classic-4-3',
      audioMasterVolume: 0.55,
      audioSfxVolume: 0.9,
      audioMusicVolume: 0.25,
      audioMuted: true,
      transmissionMode: 'manual',
      absEnabled: false,
      ghostEnabled: false,
      lastSessionMode: 'race',
      lastCarId: 404,
      lastTrackStem: 'TRK_SYNTH_A',
      lastPaintIndex: 7,
    });

    const parsed = migrateAndParseSettingsJson(v1Payload);
    expect(parsed.migratedFromVersion).toBe(1);
    expect(parsed.fellBackToDefaults).toBe(false);

    const p = parsed.preferences;
    expect(p.schemaVersion).toBe(LOCAL_SETTINGS_SCHEMA_VERSION);
    expect(p.schemaVersion).toBe(3);
    expect(p.renderMode).toBe('ps1');
    expect(p.ps1Width).toBe(512);
    expect(p.ps1Height).toBe(240);
    expect(p.ps1Dithering).toBe(false);
    expect(p.crtFilterEnabled).toBe(true);
    expect(p.hdAspectMode).toBe('classic-4-3');
    expect(p.audioMasterVolume).toBeCloseTo(0.55, 6);
    expect(p.audioSfxVolume).toBeCloseTo(0.9, 6);
    expect(p.audioMusicVolume).toBeCloseTo(0.25, 6);
    expect(p.audioMuted).toBe(true);
    expect(p.transmissionMode).toBe('manual');
    expect(p.absEnabled).toBe(false);
    expect(p.ghostEnabled).toBe(false);
    expect(p.lastSessionMode).toBe('race');
    expect(p.lastCarId).toBe(404);
    expect(p.lastTrackStem).toBe('trk_synth_a');
    expect(p.lastPaintIndex).toBe(7);

    // New v2 fields initialized to clean defaults
    expect(p.touchControlsMode).toBe(DEFAULT_TOUCH_CONTROLS_MODE);
    expect(p.keyBindings).toEqual(DEFAULT_INPUT_BINDINGS);
    expect(validateBindings(p.keyBindings)).toEqual([]);
  });

  it('auto-migrates legacy opengt2:settings:v1 storage key into v2 on LocalStore.loadPreferences()', () => {
    const storage = createMemoryKeyValueStorage();
    storage.setItem(
      LEGACY_SETTINGS_STORAGE_KEY_V1,
      JSON.stringify({
        schemaVersion: 1,
        renderMode: 'ps1',
        ps1Width: 640,
        ps1Height: 480,
        ps1Dithering: false,
        crtFilterEnabled: true,
        hdAspectMode: 'classic-4-3',
        audioMasterVolume: 0.42,
        transmissionMode: 'manual',
        absEnabled: false,
        ghostEnabled: false,
        lastCarId: 12,
        lastTrackStem: 'circuit_01',
        lastPaintIndex: 2,
      }),
    );

    const store = new LocalStore({ storage });
    const loaded = store.loadPreferences();
    expect(loaded.schemaVersion).toBe(3);
    expect(loaded.renderMode).toBe('ps1');
    expect(loaded.ps1Width).toBe(640);
    expect(loaded.ps1Height).toBe(480);
    expect(loaded.crtFilterEnabled).toBe(true);
    expect(loaded.transmissionMode).toBe('manual');
    expect(loaded.touchControlsMode).toBe('auto');

    // Upgraded payload persisted under v2 key and legacy v1 key cleaned up
    expect(storage.getItem(LOCAL_SETTINGS_STORAGE_KEY)).not.toBeNull();
    expect(storage.getItem(LEGACY_SETTINGS_STORAGE_KEY_V1)).toBeNull();

    // Reloading again from a fresh store yields identical v2 preferences
    const reloaded = new LocalStore({ storage }).loadPreferences();
    expect(reloaded).toEqual(loaded);
  });

  it('falls back cleanly to defaults for corrupt JSON, non-object payloads, and unknown/future schema versions', () => {
    const corruptCases: readonly (string | null | undefined)[] = [
      '{not-json',
      '[]',
      '"hello"',
      '42',
      'null',
      JSON.stringify({ schemaVersion: 0, renderMode: 'ps1' }),
      JSON.stringify({ schemaVersion: 4, renderMode: 'ps1', touchControlsMode: 'on' }),
      JSON.stringify({ schemaVersion: 99, renderMode: 'ps1' }),
      JSON.stringify({ schemaVersion: '3', renderMode: 'ps1' }),
      JSON.stringify({ renderMode: 'ps1' }),
    ];

    for (const raw of corruptCases) {
      const res = migrateAndParseSettingsJson(raw);
      expect(res.fellBackToDefaults).toBe(true);
      expect(res.migratedFromVersion).toBeNull();
      expect(res.preferences).toEqual(DEFAULT_USER_PREFERENCES);
    }

    // Empty / absent storage is clean defaults without flagging fallback error
    const emptyRes = migrateAndParseSettingsJson(null);
    expect(emptyRes.fellBackToDefaults).toBe(false);
    expect(emptyRes.preferences).toEqual(DEFAULT_USER_PREFERENCES);
  });

  it('defensively validates touchControlsMode and sanitizes illegal or duplicate keyBindings on load', () => {
    const dirtyBindings = {
      race: {
        // Illegal modifiers (Ctrl/Alt/Meta/OS) and invalid tokens must be stripped
        throttle: ['ControlLeft', 'OSLeft', 'bad key!', 'KeyI', 'KeyI'],
        // Intra-context duplicate ('KeyI' already claimed by throttle) must be stripped
        brake: ['KeyI', 'KeyK'],
        // Completely illegal array -> falls back to non-conflicting defaults
        handbrake: ['AltRight', 'MetaLeft', 123],
        // Unknown action must be ignored
        nonExistentAction: ['KeyZ'],
      },
      // Cross-context reuse of 'KeyI' in viewer is allowed
      viewer: {
        orbitUp: ['KeyI'],
      },
      // Corrupt context payload -> falls back to defaults
      freecam: 'corrupt',
      // Unknown context -> ignored
      unknownCtx: { throttle: ['KeyW'] },
    };

    const sanitized = sanitizePersistedKeyBindings(dirtyBindings);
    expect(sanitized.race.throttle).toEqual(['KeyI']);
    expect(sanitized.race.brake).toEqual(['KeyK']);
    expect(sanitized.race.handbrake).toEqual(DEFAULT_INPUT_BINDINGS.race.handbrake);
    expect(sanitized.viewer.orbitUp).toEqual(['KeyI']);
    expect(sanitized.freecam).toEqual(DEFAULT_INPUT_BINDINGS.freecam);
    expect(sanitized.menu).toEqual(DEFAULT_INPUT_BINDINGS.menu);
    expect(validateBindings(sanitized)).toEqual([]);

    const parsed = parseUserPreferencesJson(
      JSON.stringify({
        schemaVersion: 2,
        touchControlsMode: 'invalid-mode',
        keyBindings: dirtyBindings,
      }),
    );
    expect(parsed.touchControlsMode).toBe('auto');
    expect(parsed.keyBindings).toEqual(sanitized);

    // Valid touchControlsMode values round-trip cleanly
    for (const mode of ['auto', 'on', 'off'] as const) {
      const p = parseUserPreferencesJson(
        JSON.stringify({ schemaVersion: 2, touchControlsMode: mode }),
      );
      expect(p.touchControlsMode).toBe(mode);
    }
  });

  it('resetPreferencesToDefaults() restores default settings without wiping race history', () => {
    const storage = createMemoryKeyValueStorage();
    const store = new LocalStore({ storage });

    store.savePreferences({
      renderMode: 'ps1',
      crtFilterEnabled: true,
      transmissionMode: 'manual',
      touchControlsMode: 'on',
      keyBindings: {
        ...DEFAULT_INPUT_BINDINGS,
        race: {
          ...DEFAULT_INPUT_BINDINGS.race,
          handbrake: ['KeyB'],
        },
      },
    });

    store.recordLap({
      volFingerprint: 'fp-synth',
      trackId: 'trk_alpha',
      carId: 7,
      carName: 'Synth Car',
      mode: 'time-trial',
      lapTimeSec: 54.32,
    });
    store.recordRace({
      volFingerprint: 'fp-synth',
      trackId: 'trk_alpha',
      carId: 7,
      carName: 'Synth Car',
      mode: 'race',
      totalRaceTimeSec: 168.5,
      completedLaps: 3,
      bestLapSec: 54.1,
      position: 1,
    });

    const reset = store.resetPreferencesToDefaults();
    expect(reset).toEqual(DEFAULT_USER_PREFERENCES);
    expect(store.loadPreferences()).toEqual(DEFAULT_USER_PREFERENCES);
    expect(storage.getItem(LOCAL_SETTINGS_STORAGE_KEY)).toBeNull();

    // Race history MUST remain completely intact
    expect(storage.getItem(LOCAL_HISTORY_STORAGE_KEY)).not.toBeNull();
    const record = store.getTrackRecord('fp-synth', 'trk_alpha');
    expect(record).not.toBeNull();
    expect(record?.bestLapSec).toBe(54.1);
    expect(record?.bestRaceTimeSec).toBe(168.5);
  });
});
