import { describe, expect, it } from 'vitest';
import {
  MAX_RECENT_RUNS_PER_TRACK,
  RACE_HISTORY_SCHEMA_VERSION,
  clearRaceHistory,
  createEmptyRaceHistoryDatabase,
  getTrackRecord,
  listTrackRecords,
  parseRaceHistoryJson,
  recordLapCompletion,
  recordRaceFinish,
  serializeRaceHistoryJson,
} from '../../src/game';
import {
  DEFAULT_USER_PREFERENCES,
  LOCAL_HISTORY_STORAGE_KEY,
  LOCAL_SETTINGS_SCHEMA_VERSION,
  LOCAL_SETTINGS_STORAGE_KEY,
  LocalStore,
  createMemoryKeyValueStorage,
  parseUserPreferencesJson,
} from '../../src/io';

describe('M10.8 — Versioned Race History (raceHistory.ts)', () => {
  it('tracks personal-best laps and race times per (volFingerprint, trackId) and caps recent runs', () => {
    let db = createEmptyRaceHistoryDatabase();
    expect(db.schemaVersion).toBe(RACE_HISTORY_SCHEMA_VERSION);

    // First valid lap sets PB
    const lap1 = recordLapCompletion(db, {
      volFingerprint: 'fp-eu',
      trackId: 'Track_One',
      carId: 101,
      carName: 'Coupe A',
      mode: 'time-trial',
      lapTimeSec: 64.5,
      recordedAtIso: '2026-12-03T05:00:00.000Z',
    });
    db = lap1.nextDb;
    expect(lap1.isNewBestLap).toBe(true);
    expect(lap1.previousBestLapSec).toBeNull();
    expect(lap1.record.bestLapSec).toBe(64.5);
    expect(lap1.record.totalLapsCompleted).toBe(1);

    // Slower lap does not overwrite PB
    const lap2 = recordLapCompletion(db, {
      volFingerprint: 'fp-eu',
      trackId: 'track_one',
      carId: 102,
      carName: 'Coupe B',
      mode: 'free-drive',
      lapTimeSec: 66.2,
    });
    db = lap2.nextDb;
    expect(lap2.isNewBestLap).toBe(false);
    expect(lap2.previousBestLapSec).toBe(64.5);
    expect(lap2.record.bestLapSec).toBe(64.5);
    expect(lap2.record.bestLapCarId).toBe(101);
    expect(lap2.record.totalLapsCompleted).toBe(2);

    // Faster lap updates PB
    const lap3 = recordLapCompletion(db, {
      volFingerprint: 'fp-eu',
      trackId: 'track_one',
      carId: 102,
      carName: 'Coupe B',
      mode: 'time-trial',
      lapTimeSec: 61.1,
    });
    db = lap3.nextDb;
    expect(lap3.isNewBestLap).toBe(true);
    expect(lap3.previousBestLapSec).toBe(64.5);
    expect(lap3.record.bestLapSec).toBe(61.1);
    expect(lap3.record.bestLapCarId).toBe(102);

    // Race finish updates best race time and best lap if beaten
    const race1 = recordRaceFinish(db, {
      volFingerprint: 'fp-eu',
      trackId: 'track_one',
      carId: 103,
      carName: 'GT Racer',
      mode: 'race',
      totalRaceTimeSec: 185.0,
      completedLaps: 3,
      bestLapSec: 60.4,
      position: 1,
    });
    db = race1.nextDb;
    expect(race1.isNewBestRace).toBe(true);
    expect(race1.isNewBestLap).toBe(true);
    expect(race1.record.bestRaceTimeSec).toBe(185.0);
    expect(race1.record.bestRaceLaps).toBe(3);
    expect(race1.record.bestLapSec).toBe(60.4);
    expect(race1.record.totalRacesCompleted).toBe(1);

    // Slower race finish does not replace PB
    const race2 = recordRaceFinish(db, {
      volFingerprint: 'fp-eu',
      trackId: 'track_one',
      carId: 103,
      carName: 'GT Racer',
      mode: 'race',
      totalRaceTimeSec: 192.0,
      completedLaps: 3,
      bestLapSec: 62.0,
      position: 2,
    });
    db = race2.nextDb;
    expect(race2.isNewBestRace).toBe(false);
    expect(race2.isNewBestLap).toBe(false);
    expect(race2.record.bestRaceTimeSec).toBe(185.0);
    expect(race2.record.totalRacesCompleted).toBe(2);

    // Separate VOL fingerprint is cleanly isolated
    const otherVol = recordLapCompletion(db, {
      volFingerprint: 'fp-us',
      trackId: 'track_one',
      carId: 200,
      carName: 'US Car',
      mode: 'free-drive',
      lapTimeSec: 55.0,
    });
    db = otherVol.nextDb;
    expect(getTrackRecord(db, 'fp-eu', 'track_one')?.bestLapSec).toBe(60.4);
    expect(getTrackRecord(db, 'fp-us', 'track_one')?.bestLapSec).toBe(55.0);

    // Cap recentRuns at MAX_RECENT_RUNS_PER_TRACK
    for (let i = 0; i < MAX_RECENT_RUNS_PER_TRACK + 5; i += 1) {
      db = recordLapCompletion(db, {
        volFingerprint: 'fp-eu',
        trackId: 'track_one',
        carId: 101,
        carName: 'Coupe A',
        mode: 'free-drive',
        lapTimeSec: 70 + i,
      }).nextDb;
    }
    expect(getTrackRecord(db, 'fp-eu', 'track_one')?.recentRuns.length).toBe(
      MAX_RECENT_RUNS_PER_TRACK,
    );

    // Serialize -> parse round-trip preserves exact data
    const json = serializeRaceHistoryJson(db);
    const restored = parseRaceHistoryJson(json);
    expect(getTrackRecord(restored, 'fp-eu', 'track_one')).toEqual(
      getTrackRecord(db, 'fp-eu', 'track_one'),
    );
    expect(listTrackRecords(restored, 'fp-us').length).toBe(1);

    // Clear only fp-eu preserves fp-us; clear all empties everything
    const clearedEu = clearRaceHistory(restored, 'fp-eu');
    expect(listTrackRecords(clearedEu, 'fp-eu')).toEqual([]);
    expect(listTrackRecords(clearedEu, 'fp-us').length).toBe(1);

    const clearedAll = clearRaceHistory(clearedEu);
    expect(listTrackRecords(clearedAll, 'fp-us')).toEqual([]);
  });

  it('recovers cleanly from corrupt JSON, wrong schema versions, and invalid numbers', () => {
    expect(parseRaceHistoryJson(null)).toEqual(createEmptyRaceHistoryDatabase());
    expect(parseRaceHistoryJson('')).toEqual(createEmptyRaceHistoryDatabase());
    expect(parseRaceHistoryJson('{not valid json!!!')).toEqual(createEmptyRaceHistoryDatabase());
    expect(parseRaceHistoryJson('[]')).toEqual(createEmptyRaceHistoryDatabase());
    expect(parseRaceHistoryJson(JSON.stringify({ schemaVersion: 999, byVolFingerprint: {} }))).toEqual(
      createEmptyRaceHistoryDatabase(),
    );

    // Corrupt subfields inside a valid schemaVersion envelope sanitize gracefully
    const partiallyCorrupt = JSON.stringify({
      schemaVersion: RACE_HISTORY_SCHEMA_VERSION,
      byVolFingerprint: {
        'fp-1': {
          trk_a: {
            trackId: 'trk_a',
            bestLapSec: -10, // invalid -> null
            bestRaceTimeSec: 120.5,
            bestRaceLaps: 3,
            bestRaceCarId: 5,
            bestRaceCarName: 'Car 5',
            totalLapsCompleted: -3, // invalid -> 0
            totalRacesCompleted: 2,
            recentRuns: [{ bad: true }, 'invalid'],
          },
        },
      },
    });
    const parsed = parseRaceHistoryJson(partiallyCorrupt);
    const rec = getTrackRecord(parsed, 'fp-1', 'trk_a');
    expect(rec).not.toBeNull();
    expect(rec?.bestLapSec).toBeNull();
    expect(rec?.bestRaceTimeSec).toBe(120.5);
    expect(rec?.totalLapsCompleted).toBe(0);
    expect(rec?.totalRacesCompleted).toBe(2);
    expect(rec?.recentRuns).toEqual([]);
  });
});

describe('M10.8 — Versioned User Preferences & LocalStore Persistence', () => {
  it('persists, clamps, and resets settings and history cleanly', () => {
    const mem = createMemoryKeyValueStorage();
    const store = new LocalStore({ storage: mem });

    expect(store.loadPreferences()).toEqual(DEFAULT_USER_PREFERENCES);

    const saved = store.savePreferences({
      renderMode: 'ps1',
      ps1Width: 512,
      ps1Height: 240,
      audioMasterVolume: 0.6,
      audioSfxVolume: 0.8,
      audioMusicVolume: 0.4,
      audioMuted: true,
      transmissionMode: 'manual',
      absEnabled: false,
      ghostEnabled: false,
      lastSessionMode: 'time-trial',
      lastCarId: 77,
      lastTrackStem: 'TRK_DEMO',
      lastPaintIndex: 3,
    });

    expect(saved.schemaVersion).toBe(LOCAL_SETTINGS_SCHEMA_VERSION);
    expect(saved.renderMode).toBe('ps1');
    expect(saved.ps1Width).toBe(512);
    expect(saved.ps1Height).toBe(240);
    expect(saved.audioMasterVolume).toBe(0.6);
    expect(saved.audioMuted).toBe(true);
    expect(saved.transmissionMode).toBe('manual');
    expect(saved.absEnabled).toBe(false);
    expect(saved.ghostEnabled).toBe(false);
    expect(saved.lastSessionMode).toBe('time-trial');
    expect(saved.lastCarId).toBe(77);
    expect(saved.lastTrackStem).toBe('trk_demo');
    expect(saved.lastPaintIndex).toBe(3);

    // Reload from a fresh LocalStore pointing to the same storage backend
    const reloaded = new LocalStore({ storage: mem }).loadPreferences();
    expect(reloaded).toEqual(saved);

    // Record lap + race through LocalStore
    const lapRes = store.recordLap({
      volFingerprint: 'fp-main',
      trackId: 'trk_demo',
      carId: 77,
      carName: 'Demo Car',
      mode: 'time-trial',
      lapTimeSec: 51.25,
    });
    expect(lapRes.isNewBestLap).toBe(true);
    expect(store.getTrackRecord('fp-main', 'trk_demo')?.bestLapSec).toBe(51.25);

    const raceRes = store.recordRace({
      volFingerprint: 'fp-main',
      trackId: 'trk_demo',
      carId: 77,
      carName: 'Demo Car',
      mode: 'race',
      totalRaceTimeSec: 158.9,
      completedLaps: 3,
      bestLapSec: 50.8,
      position: 1,
    });
    expect(raceRes.isNewBestRace).toBe(true);
    expect(raceRes.isNewBestLap).toBe(true);
    expect(store.getTrackRecord('fp-main', 'trk_demo')?.bestRaceTimeSec).toBe(158.9);

    // Clear all removes both keys cleanly
    store.clearAll();
    expect(store.loadPreferences()).toEqual(DEFAULT_USER_PREFERENCES);
    expect(store.listTrackRecords('fp-main')).toEqual([]);
    expect(mem.getItem(LOCAL_SETTINGS_STORAGE_KEY)).toBeNull();
    expect(mem.getItem(LOCAL_HISTORY_STORAGE_KEY)).toBeNull();
  });

  it('recovers from corrupt settings JSON and gracefully falls back when storage throws or is absent', () => {
    expect(parseUserPreferencesJson('{corrupt')).toEqual(DEFAULT_USER_PREFERENCES);
    expect(
      parseUserPreferencesJson(
        JSON.stringify({ schemaVersion: LOCAL_SETTINGS_SCHEMA_VERSION + 1, renderMode: 'ps1' }),
      ),
    ).toEqual(DEFAULT_USER_PREFERENCES);

    const clamped = parseUserPreferencesJson(
      JSON.stringify({
        schemaVersion: LOCAL_SETTINGS_SCHEMA_VERSION,
        renderMode: 'invalid',
        ps1Width: 999999,
        ps1Height: -5,
        audioMasterVolume: 5,
        audioSfxVolume: -2,
        lastPaintIndex: -10,
      }),
    );
    expect(clamped.renderMode).toBe('hd');
    expect(clamped.ps1Width).toBe(1920);
    expect(clamped.ps1Height).toBe(64);
    expect(clamped.audioMasterVolume).toBe(1);
    expect(clamped.audioSfxVolume).toBe(0);
    expect(clamped.lastPaintIndex).toBe(0);

    // Null storage -> in-memory fallback works without throwing
    const noStorage = new LocalStore({ storage: null });
    noStorage.savePreferences({ renderMode: 'ps1' });
    expect(noStorage.loadPreferences().renderMode).toBe('ps1');

    // Throwing storage (QuotaExceeded / SecurityError) -> transparent in-memory fallback
    const throwingStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    const restricted = new LocalStore({ storage: throwingStorage });
    restricted.savePreferences({ transmissionMode: 'manual' });
    expect(restricted.loadPreferences().transmissionMode).toBe('manual');
    restricted.recordLap({
      volFingerprint: 'fp-x',
      trackId: 'trk_x',
      carId: 1,
      carName: 'Car 1',
      mode: 'free-drive',
      lapTimeSec: 44.0,
    });
    expect(restricted.getTrackRecord('fp-x', 'trk_x')?.bestLapSec).toBe(44.0);
    restricted.clearAll();
    expect(restricted.getTrackRecord('fp-x', 'trk_x')).toBeNull();
  });
});
