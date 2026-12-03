import type { DriveSessionMode } from '../renderer/driveSession';

export const RACE_HISTORY_SCHEMA_VERSION = 1;
export const MAX_RECENT_RUNS_PER_TRACK = 10;

export interface RaceHistoryRunEntry {
  readonly mode: DriveSessionMode;
  readonly recordedAtIso: string;
  readonly carId: number;
  readonly carName: string;
  readonly bestLapSec: number | null;
  readonly raceTimeSec: number | null;
  readonly completedLaps: number;
  readonly position: number | null;
}

export interface TrackRecord {
  readonly trackId: string;
  readonly bestLapSec: number | null;
  readonly bestLapCarId: number | null;
  readonly bestLapCarName: string | null;
  readonly bestLapAtIso: string | null;
  readonly bestRaceTimeSec: number | null;
  readonly bestRaceLaps: number | null;
  readonly bestRaceCarId: number | null;
  readonly bestRaceCarName: string | null;
  readonly bestRaceAtIso: string | null;
  readonly totalLapsCompleted: number;
  readonly totalRacesCompleted: number;
  readonly recentRuns: readonly RaceHistoryRunEntry[];
}

export interface RaceHistoryDatabase {
  readonly schemaVersion: typeof RACE_HISTORY_SCHEMA_VERSION;
  readonly byVolFingerprint: Readonly<Record<string, Readonly<Record<string, TrackRecord>>>>;
}

export interface RecordLapInput {
  readonly volFingerprint: string;
  readonly trackId: string;
  readonly carId: number;
  readonly carName: string;
  readonly mode: DriveSessionMode;
  readonly lapTimeSec: number;
  readonly recordedAtIso?: string;
}

export interface RecordLapResult {
  readonly nextDb: RaceHistoryDatabase;
  readonly record: TrackRecord;
  readonly isNewBestLap: boolean;
  readonly previousBestLapSec: number | null;
}

export interface RecordRaceFinishInput {
  readonly volFingerprint: string;
  readonly trackId: string;
  readonly carId: number;
  readonly carName: string;
  readonly mode: DriveSessionMode;
  readonly totalRaceTimeSec: number;
  readonly completedLaps: number;
  readonly bestLapSec: number | null;
  readonly position: number | null;
  readonly recordedAtIso?: string;
}

export interface RecordRaceFinishResult {
  readonly nextDb: RaceHistoryDatabase;
  readonly record: TrackRecord;
  readonly isNewBestRace: boolean;
  readonly isNewBestLap: boolean;
  readonly previousBestRaceSec: number | null;
  readonly previousBestLapSec: number | null;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isValidMode(value: unknown): value is DriveSessionMode {
  return value === 'free-drive' || value === 'time-trial' || value === 'race';
}

function createEmptyTrackRecord(trackId: string): TrackRecord {
  return {
    trackId,
    bestLapSec: null,
    bestLapCarId: null,
    bestLapCarName: null,
    bestLapAtIso: null,
    bestRaceTimeSec: null,
    bestRaceLaps: null,
    bestRaceCarId: null,
    bestRaceCarName: null,
    bestRaceAtIso: null,
    totalLapsCompleted: 0,
    totalRacesCompleted: 0,
    recentRuns: [],
  };
}

export function createEmptyRaceHistoryDatabase(): RaceHistoryDatabase {
  return {
    schemaVersion: RACE_HISTORY_SCHEMA_VERSION,
    byVolFingerprint: {},
  };
}

function sanitizeRunEntry(raw: unknown): RaceHistoryRunEntry | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (
    !isValidMode(obj['mode']) ||
    typeof obj['recordedAtIso'] !== 'string' ||
    !isNonNegativeInt(obj['carId']) ||
    typeof obj['carName'] !== 'string' ||
    !isNonNegativeInt(obj['completedLaps'])
  ) {
    return null;
  }
  const bestLapSec = isPositiveFinite(obj['bestLapSec']) ? obj['bestLapSec'] : null;
  const raceTimeSec = isPositiveFinite(obj['raceTimeSec']) ? obj['raceTimeSec'] : null;
  const position =
    typeof obj['position'] === 'number' && Number.isInteger(obj['position']) && obj['position'] >= 1
      ? obj['position']
      : null;

  return {
    mode: obj['mode'],
    recordedAtIso: obj['recordedAtIso'],
    carId: obj['carId'],
    carName: obj['carName'],
    bestLapSec,
    raceTimeSec,
    completedLaps: obj['completedLaps'],
    position,
  };
}

function sanitizeTrackRecord(trackId: string, raw: unknown): TrackRecord | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const bestLapSec = isPositiveFinite(obj['bestLapSec']) ? obj['bestLapSec'] : null;
  const bestRaceTimeSec = isPositiveFinite(obj['bestRaceTimeSec']) ? obj['bestRaceTimeSec'] : null;

  const recentRuns: RaceHistoryRunEntry[] = [];
  if (Array.isArray(obj['recentRuns'])) {
    for (const item of obj['recentRuns']) {
      const clean = sanitizeRunEntry(item);
      if (clean !== null) {
        recentRuns.push(clean);
      }
      if (recentRuns.length >= MAX_RECENT_RUNS_PER_TRACK) {
        break;
      }
    }
  }

  return {
    trackId,
    bestLapSec,
    bestLapCarId: bestLapSec !== null && isNonNegativeInt(obj['bestLapCarId']) ? obj['bestLapCarId'] : null,
    bestLapCarName: bestLapSec !== null && typeof obj['bestLapCarName'] === 'string' ? obj['bestLapCarName'] : null,
    bestLapAtIso: bestLapSec !== null && typeof obj['bestLapAtIso'] === 'string' ? obj['bestLapAtIso'] : null,
    bestRaceTimeSec,
    bestRaceLaps: bestRaceTimeSec !== null && isNonNegativeInt(obj['bestRaceLaps']) ? obj['bestRaceLaps'] : null,
    bestRaceCarId: bestRaceTimeSec !== null && isNonNegativeInt(obj['bestRaceCarId']) ? obj['bestRaceCarId'] : null,
    bestRaceCarName:
      bestRaceTimeSec !== null && typeof obj['bestRaceCarName'] === 'string'
        ? obj['bestRaceCarName']
        : null,
    bestRaceAtIso:
      bestRaceTimeSec !== null && typeof obj['bestRaceAtIso'] === 'string'
        ? obj['bestRaceAtIso']
        : null,
    totalLapsCompleted: isNonNegativeInt(obj['totalLapsCompleted']) ? obj['totalLapsCompleted'] : 0,
    totalRacesCompleted: isNonNegativeInt(obj['totalRacesCompleted'])
      ? obj['totalRacesCompleted']
      : 0,
    recentRuns,
  };
}

/**
 * Defensively parses a serialized `RaceHistoryDatabase` JSON string.
 * Corrupt JSON, wrong schema versions, or malformed entries recover cleanly to valid defaults.
 */
export function parseRaceHistoryJson(raw: string | null | undefined): RaceHistoryDatabase {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return createEmptyRaceHistoryDatabase();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return createEmptyRaceHistoryDatabase();
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return createEmptyRaceHistoryDatabase();
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['schemaVersion'] !== RACE_HISTORY_SCHEMA_VERSION) {
    return createEmptyRaceHistoryDatabase();
  }
  const rawByVol = obj['byVolFingerprint'];
  if (typeof rawByVol !== 'object' || rawByVol === null || Array.isArray(rawByVol)) {
    return createEmptyRaceHistoryDatabase();
  }

  const byVolFingerprint: Record<string, Record<string, TrackRecord>> = {};
  for (const [fp, rawTracks] of Object.entries(rawByVol as Record<string, unknown>)) {
    if (fp.trim().length === 0 || typeof rawTracks !== 'object' || rawTracks === null || Array.isArray(rawTracks)) {
      continue;
    }
    const trackMap: Record<string, TrackRecord> = {};
    for (const [rawTrackId, rawRec] of Object.entries(rawTracks as Record<string, unknown>)) {
      const normTrack = rawTrackId.trim().toLowerCase();
      if (normTrack.length === 0) {
        continue;
      }
      const clean = sanitizeTrackRecord(normTrack, rawRec);
      if (clean !== null) {
        trackMap[normTrack] = clean;
      }
    }
    if (Object.keys(trackMap).length > 0) {
      byVolFingerprint[fp] = trackMap;
    }
  }

  return {
    schemaVersion: RACE_HISTORY_SCHEMA_VERSION,
    byVolFingerprint,
  };
}

export function serializeRaceHistoryJson(db: RaceHistoryDatabase): string {
  return JSON.stringify(db);
}

export function getTrackRecord(
  db: RaceHistoryDatabase,
  volFingerprint: string,
  trackId: string,
): TrackRecord | null {
  const fp = volFingerprint.trim();
  const normTrack = trackId.trim().toLowerCase();
  return db.byVolFingerprint[fp]?.[normTrack] ?? null;
}

export function listTrackRecords(
  db: RaceHistoryDatabase,
  volFingerprint: string,
): readonly TrackRecord[] {
  const fp = volFingerprint.trim();
  const tracks = db.byVolFingerprint[fp];
  if (tracks === undefined) {
    return [];
  }
  return Object.values(tracks).sort((a, b) => a.trackId.localeCompare(b.trackId));
}

function updateTrackInDb(
  db: RaceHistoryDatabase,
  volFingerprint: string,
  trackId: string,
  nextRecord: TrackRecord,
): RaceHistoryDatabase {
  const prevVol = db.byVolFingerprint[volFingerprint] ?? {};
  return {
    schemaVersion: RACE_HISTORY_SCHEMA_VERSION,
    byVolFingerprint: {
      ...db.byVolFingerprint,
      [volFingerprint]: {
        ...prevVol,
        [trackId]: nextRecord,
      },
    },
  };
}

/**
 * Records a completed valid lap and updates the track's personal-best lap if strictly faster.
 */
export function recordLapCompletion(
  db: RaceHistoryDatabase,
  input: RecordLapInput,
): RecordLapResult {
  const fp = input.volFingerprint.trim();
  const normTrack = input.trackId.trim().toLowerCase();
  const existing = getTrackRecord(db, fp, normTrack) ?? createEmptyTrackRecord(normTrack);
  const previousBestLapSec = existing.bestLapSec;

  if (!isPositiveFinite(input.lapTimeSec) || fp.length === 0 || normTrack.length === 0) {
    return {
      nextDb: db,
      record: existing,
      isNewBestLap: false,
      previousBestLapSec,
    };
  }

  const nowIso = input.recordedAtIso ?? new Date().toISOString();
  const isNewBestLap = previousBestLapSec === null || input.lapTimeSec < previousBestLapSec;

  const nextRecord: TrackRecord = {
    ...existing,
    bestLapSec: isNewBestLap ? input.lapTimeSec : existing.bestLapSec,
    bestLapCarId: isNewBestLap ? input.carId >>> 0 : existing.bestLapCarId,
    bestLapCarName: isNewBestLap ? input.carName : existing.bestLapCarName,
    bestLapAtIso: isNewBestLap ? nowIso : existing.bestLapAtIso,
    totalLapsCompleted: existing.totalLapsCompleted + 1,
    recentRuns: [
      {
        mode: input.mode,
        recordedAtIso: nowIso,
        carId: input.carId >>> 0,
        carName: input.carName,
        bestLapSec: input.lapTimeSec,
        raceTimeSec: null,
        completedLaps: 1,
        position: null,
      },
      ...existing.recentRuns,
    ].slice(0, MAX_RECENT_RUNS_PER_TRACK),
  };

  return {
    nextDb: updateTrackInDb(db, fp, normTrack, nextRecord),
    record: nextRecord,
    isNewBestLap,
    previousBestLapSec,
  };
}

/**
 * Records a finished race and updates the track's personal-best race time (and best lap if beaten).
 */
export function recordRaceFinish(
  db: RaceHistoryDatabase,
  input: RecordRaceFinishInput,
): RecordRaceFinishResult {
  const fp = input.volFingerprint.trim();
  const normTrack = input.trackId.trim().toLowerCase();
  const existing = getTrackRecord(db, fp, normTrack) ?? createEmptyTrackRecord(normTrack);
  const previousBestRaceSec = existing.bestRaceTimeSec;
  const previousBestLapSec = existing.bestLapSec;

  if (!isPositiveFinite(input.totalRaceTimeSec) || fp.length === 0 || normTrack.length === 0) {
    return {
      nextDb: db,
      record: existing,
      isNewBestRace: false,
      isNewBestLap: false,
      previousBestRaceSec,
      previousBestLapSec,
    };
  }

  const nowIso = input.recordedAtIso ?? new Date().toISOString();
  const isNewBestRace =
    previousBestRaceSec === null || input.totalRaceTimeSec < previousBestRaceSec;
  const validBestLap = isPositiveFinite(input.bestLapSec) ? input.bestLapSec : null;
  const isNewBestLap =
    validBestLap !== null && (previousBestLapSec === null || validBestLap < previousBestLapSec);

  const nextRecord: TrackRecord = {
    ...existing,
    bestLapSec: isNewBestLap ? validBestLap : existing.bestLapSec,
    bestLapCarId: isNewBestLap ? input.carId >>> 0 : existing.bestLapCarId,
    bestLapCarName: isNewBestLap ? input.carName : existing.bestLapCarName,
    bestLapAtIso: isNewBestLap ? nowIso : existing.bestLapAtIso,
    bestRaceTimeSec: isNewBestRace ? input.totalRaceTimeSec : existing.bestRaceTimeSec,
    bestRaceLaps: isNewBestRace ? Math.max(1, Math.trunc(input.completedLaps)) : existing.bestRaceLaps,
    bestRaceCarId: isNewBestRace ? input.carId >>> 0 : existing.bestRaceCarId,
    bestRaceCarName: isNewBestRace ? input.carName : existing.bestRaceCarName,
    bestRaceAtIso: isNewBestRace ? nowIso : existing.bestRaceAtIso,
    totalRacesCompleted: existing.totalRacesCompleted + 1,
    recentRuns: [
      {
        mode: input.mode,
        recordedAtIso: nowIso,
        carId: input.carId >>> 0,
        carName: input.carName,
        bestLapSec: validBestLap,
        raceTimeSec: input.totalRaceTimeSec,
        completedLaps: Math.max(0, Math.trunc(input.completedLaps)),
        position:
          input.position !== null && Number.isInteger(input.position) && input.position >= 1
            ? input.position
            : null,
      },
      ...existing.recentRuns,
    ].slice(0, MAX_RECENT_RUNS_PER_TRACK),
  };

  return {
    nextDb: updateTrackInDb(db, fp, normTrack, nextRecord),
    record: nextRecord,
    isNewBestRace,
    isNewBestLap,
    previousBestRaceSec,
    previousBestLapSec,
  };
}

/**
 * Clears either all stored history or only entries belonging to a specific `volFingerprint`.
 */
export function clearRaceHistory(
  db: RaceHistoryDatabase,
  volFingerprint?: string,
): RaceHistoryDatabase {
  if (volFingerprint === undefined) {
    return createEmptyRaceHistoryDatabase();
  }
  const fp = volFingerprint.trim();
  const nextByVol: Record<string, Readonly<Record<string, TrackRecord>>> = {};
  for (const [key, val] of Object.entries(db.byVolFingerprint)) {
    if (key !== fp) {
      nextByVol[key] = val;
    }
  }
  return {
    schemaVersion: RACE_HISTORY_SCHEMA_VERSION,
    byVolFingerprint: nextByVol,
  };
}
