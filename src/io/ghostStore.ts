import {
  GHOST_FORMAT_VERSION,
  type GhostRecording,
  buildGhostStorageKey,
  decodeGhostRecording,
  encodeGhostRecording,
  getGhostComparisonTimeSec,
} from '../game/ghost';

export const DEFAULT_GHOST_DB_NAME = 'opengt2-ghosts';
export const DEFAULT_GHOST_STORE_NAME = 'ghosts';
const GHOST_DB_VERSION = 1;

export interface GhostSummary {
  readonly key: string;
  readonly version: number;
  readonly volFingerprint: string;
  readonly trackId: string;
  readonly carId: number;
  readonly bodyCode: string;
  readonly paintIndex: number;
  readonly bestLapTimeSec: number | null;
  readonly totalTimeSec: number;
  readonly tickCount: number;
  readonly createdAtIso: string;
  readonly byteLength: number;
}

export interface StoredGhostRecord extends GhostSummary {
  readonly payload: ArrayBuffer;
}

export interface GhostSaveIfFasterResult {
  readonly saved: boolean;
  readonly reason: 'first' | 'faster' | 'not-faster';
  readonly previousBestSec: number | null;
  readonly newBestSec: number;
  readonly summary: GhostSummary;
}

/**
 * Persistence contract backing `GhostStore`.
 * Abstracted so unit tests and restricted private-browsing contexts can use an in-memory backend.
 */
export interface GhostStoreBackend {
  get(key: string): Promise<StoredGhostRecord | null>;
  put(record: StoredGhostRecord): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  listAll(): Promise<readonly GhostSummary[]>;
}

export interface IndexedDbGhostBackendOptions {
  readonly dbName?: string;
  readonly storeName?: string;
  readonly indexedDB?: IDBFactory | undefined;
}

export interface GhostStoreOptions {
  readonly backend?: GhostStoreBackend;
}

function toSummary(record: StoredGhostRecord): GhostSummary {
  return {
    key: record.key,
    version: record.version,
    volFingerprint: record.volFingerprint,
    trackId: record.trackId,
    carId: record.carId,
    bodyCode: record.bodyCode,
    paintIndex: record.paintIndex,
    bestLapTimeSec: record.bestLapTimeSec,
    totalTimeSec: record.totalTimeSec,
    tickCount: record.tickCount,
    createdAtIso: record.createdAtIso,
    byteLength: record.byteLength,
  };
}

function isValidStoredGhostRecord(value: unknown): value is StoredGhostRecord {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const rec = value as Record<string, unknown>;
  return (
    typeof rec['key'] === 'string' &&
    typeof rec['version'] === 'number' &&
    typeof rec['volFingerprint'] === 'string' &&
    typeof rec['trackId'] === 'string' &&
    typeof rec['carId'] === 'number' &&
    typeof rec['bodyCode'] === 'string' &&
    typeof rec['paintIndex'] === 'number' &&
    (rec['bestLapTimeSec'] === null || typeof rec['bestLapTimeSec'] === 'number') &&
    typeof rec['totalTimeSec'] === 'number' &&
    typeof rec['tickCount'] === 'number' &&
    typeof rec['createdAtIso'] === 'string' &&
    typeof rec['byteLength'] === 'number' &&
    rec['payload'] instanceof ArrayBuffer
  );
}

function resolveIndexedDb(explicit?: IDBFactory | undefined): IDBFactory | null {
  if (explicit !== undefined) {
    return explicit;
  }
  if (typeof globalThis === 'undefined' || !('indexedDB' in globalThis)) {
    return null;
  }
  const candidate = globalThis.indexedDB as IDBFactory | undefined;
  return candidate !== undefined && typeof candidate.open === 'function' ? candidate : null;
}

function openGhostDatabase(
  idb: IDBFactory,
  dbName: string,
  storeName: string,
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = idb.open(dbName, GHOST_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.createObjectStore(storeName, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => {
      resolve(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error(`Failed to open IndexedDB ghost store "${dbName}".`));
    };
    request.onblocked = () => {
      reject(new Error(`IndexedDB ghost store "${dbName}" open request was blocked.`));
    };
  });
}

async function runGhostTransaction<T>(
  idb: IDBFactory,
  dbName: string,
  storeName: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openGhostDatabase(idb, dbName, storeName);
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      let settled = false;
      let resultValue: T | undefined;
      let hasResult = false;

      const request = action(store);
      request.onsuccess = () => {
        resultValue = request.result;
        hasResult = true;
      };
      request.onerror = () => {
        if (!settled) {
          settled = true;
          reject(request.error ?? new Error('IndexedDB ghost request failed.'));
        }
      };

      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve((hasResult ? resultValue : undefined) as T);
        }
      };
      tx.onerror = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error('IndexedDB ghost transaction failed.'));
        }
      };
      tx.onabort = () => {
        if (!settled) {
          settled = true;
          reject(tx.error ?? new Error('IndexedDB ghost transaction was aborted.'));
        }
      };
    });
  } finally {
    db.close();
  }
}

/**
 * In-memory `GhostStoreBackend` used in unit tests and as automatic fallback when browser
 * IndexedDB is unavailable or blocked (e.g. restricted private browsing).
 */
export function createMemoryGhostBackend(): GhostStoreBackend {
  const entries = new Map<string, StoredGhostRecord>();

  return {
    async get(key: string): Promise<StoredGhostRecord | null> {
      const rec = entries.get(key);
      if (rec === undefined) {
        return null;
      }
      return {
        ...rec,
        payload: rec.payload.slice(0),
      };
    },

    async put(record: StoredGhostRecord): Promise<void> {
      entries.set(record.key, {
        ...record,
        payload: record.payload.slice(0),
      });
    },

    async delete(key: string): Promise<void> {
      entries.delete(key);
    },

    async clear(): Promise<void> {
      entries.clear();
    },

    async listAll(): Promise<readonly GhostSummary[]> {
      const out: GhostSummary[] = [];
      for (const rec of entries.values()) {
        out.push(toSummary(rec));
      }
      return out;
    },
  };
}

/**
 * Creates an IndexedDB-backed `GhostStoreBackend` that transparently falls back to in-memory
 * storage if `indexedDB` is absent or throws (private browsing / restricted storage).
 */
export function createIndexedDbGhostBackend(
  options: IndexedDbGhostBackendOptions = {},
): GhostStoreBackend {
  const dbName = options.dbName ?? DEFAULT_GHOST_DB_NAME;
  const storeName = options.storeName ?? DEFAULT_GHOST_STORE_NAME;
  const hasExplicitIdb = 'indexedDB' in options;
  const memoryFallback = createMemoryGhostBackend();
  let useMemoryFallback = false;

  const getIdb = (): IDBFactory | null => {
    if (useMemoryFallback) {
      return null;
    }
    const idb = hasExplicitIdb ? (options.indexedDB ?? null) : resolveIndexedDb();
    if (idb === null) {
      useMemoryFallback = true;
    }
    return idb;
  };

  return {
    async get(key: string): Promise<StoredGhostRecord | null> {
      const idb = getIdb();
      if (idb === null) {
        return memoryFallback.get(key);
      }
      try {
        const raw: unknown = await runGhostTransaction<unknown>(
          idb,
          dbName,
          storeName,
          'readonly',
          (store) => store.get(key) as IDBRequest<unknown>,
        );
        return isValidStoredGhostRecord(raw) ? raw : null;
      } catch {
        useMemoryFallback = true;
        return memoryFallback.get(key);
      }
    },

    async put(record: StoredGhostRecord): Promise<void> {
      const idb = getIdb();
      if (idb === null) {
        await memoryFallback.put(record);
        return;
      }
      try {
        await runGhostTransaction<IDBValidKey>(idb, dbName, storeName, 'readwrite', (store) =>
          store.put(record),
        );
      } catch {
        useMemoryFallback = true;
        await memoryFallback.put(record);
      }
    },

    async delete(key: string): Promise<void> {
      const idb = getIdb();
      if (idb === null) {
        await memoryFallback.delete(key);
        return;
      }
      try {
        await runGhostTransaction<undefined>(idb, dbName, storeName, 'readwrite', (store) =>
          store.delete(key),
        );
      } catch {
        useMemoryFallback = true;
        await memoryFallback.delete(key);
      }
    },

    async clear(): Promise<void> {
      await memoryFallback.clear();
      const idb = getIdb();
      if (idb === null) {
        return;
      }
      try {
        await runGhostTransaction<undefined>(idb, dbName, storeName, 'readwrite', (store) =>
          store.clear(),
        );
      } catch {
        useMemoryFallback = true;
      }
    },

    async listAll(): Promise<readonly GhostSummary[]> {
      const idb = getIdb();
      if (idb === null) {
        return memoryFallback.listAll();
      }
      try {
        const rawAll: unknown = await runGhostTransaction<unknown>(
          idb,
          dbName,
          storeName,
          'readonly',
          (store) => store.getAll() as IDBRequest<unknown>,
        );
        if (!Array.isArray(rawAll)) {
          return [];
        }
        const out: GhostSummary[] = [];
        for (const item of rawAll) {
          if (isValidStoredGhostRecord(item)) {
            out.push(toSummary(item));
          }
        }
        return out;
      } catch {
        useMemoryFallback = true;
        return memoryFallback.listAll();
      }
    },
  };
}

/**
 * Local IndexedDB ghost persistence manager keyed by `(volFingerprint, trackId)` (`M10.6`, ROADMAP §4.4).
 * Automatically falls back to in-memory storage when IndexedDB is unavailable and exposes `clear()`
 * for the global "Clear Data" action.
 */
export class GhostStore {
  private readonly backend: GhostStoreBackend;
  private operationQueue: Promise<void> = Promise.resolve();

  public constructor(options: GhostStoreOptions = {}) {
    this.backend = options.backend ?? createIndexedDbGhostBackend();
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.operationQueue.then(task, task);
    this.operationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private buildRecord(recording: GhostRecording, key: string): StoredGhostRecord {
    const encoded = encodeGhostRecording(recording);
    const payload = new ArrayBuffer(encoded.byteLength);
    new Uint8Array(payload).set(encoded);
    return {
      key,
      version: GHOST_FORMAT_VERSION,
      volFingerprint: recording.volFingerprint,
      trackId: recording.trackId,
      carId: recording.carId,
      bodyCode: recording.bodyCode,
      paintIndex: recording.paintIndex,
      bestLapTimeSec: recording.bestLapTimeSec,
      totalTimeSec: recording.totalTimeSec,
      tickCount: recording.tickCount,
      createdAtIso: recording.createdAtIso,
      byteLength: payload.byteLength,
      payload,
    };
  }

  public async saveGhost(recording: GhostRecording): Promise<GhostSummary> {
    return this.enqueue(async () => {
      const key = buildGhostStorageKey(recording.volFingerprint, recording.trackId);
      const record = this.buildRecord(recording, key);
      await this.backend.put(record);
      return toSummary(record);
    });
  }

  /**
   * Persists `recording` only if no valid ghost exists for `(volFingerprint, trackId)` or if
   * `recording` improves upon the saved best time.
   */
  public async saveIfFaster(recording: GhostRecording): Promise<GhostSaveIfFasterResult> {
    return this.enqueue(async () => {
      const key = buildGhostStorageKey(recording.volFingerprint, recording.trackId);
      const existing = await this.backend.get(key);
      const candidateBest = getGhostComparisonTimeSec(recording);

      if (existing !== null && existing.version === GHOST_FORMAT_VERSION) {
        const existingBest = getGhostComparisonTimeSec(existing);
        if (candidateBest >= existingBest) {
          return {
            saved: false,
            reason: 'not-faster',
            previousBestSec: Number.isFinite(existingBest) ? existingBest : null,
            newBestSec: Number.isFinite(existingBest) ? existingBest : candidateBest,
            summary: toSummary(existing),
          };
        }
        const nextRecord = this.buildRecord(recording, key);
        await this.backend.put(nextRecord);
        return {
          saved: true,
          reason: 'faster',
          previousBestSec: Number.isFinite(existingBest) ? existingBest : null,
          newBestSec: candidateBest,
          summary: toSummary(nextRecord),
        };
      }

      const nextRecord = this.buildRecord(recording, key);
      await this.backend.put(nextRecord);
      return {
        saved: true,
        reason: 'first',
        previousBestSec: null,
        newBestSec: candidateBest,
        summary: toSummary(nextRecord),
      };
    });
  }

  public async loadBestGhost(
    volFingerprint: string,
    trackId: string,
  ): Promise<GhostRecording | null> {
    return this.enqueue(async () => {
      const key = buildGhostStorageKey(volFingerprint, trackId);
      const record = await this.backend.get(key);
      if (record === null) {
        return null;
      }
      if (record.version !== GHOST_FORMAT_VERSION) {
        await this.backend.delete(key);
        return null;
      }
      try {
        return decodeGhostRecording(new Uint8Array(record.payload));
      } catch {
        // Corrupt stored ghost payload: delete cleanly and return null instead of crashing.
        await this.backend.delete(key);
        return null;
      }
    });
  }

  public async getGhostSummary(
    volFingerprint: string,
    trackId: string,
  ): Promise<GhostSummary | null> {
    return this.enqueue(async () => {
      const key = buildGhostStorageKey(volFingerprint, trackId);
      const record = await this.backend.get(key);
      if (record === null || record.version !== GHOST_FORMAT_VERSION) {
        return null;
      }
      return toSummary(record);
    });
  }

  public async hasGhost(volFingerprint: string, trackId: string): Promise<boolean> {
    return (await this.getGhostSummary(volFingerprint, trackId)) !== null;
  }

  public async listGhostSummaries(volFingerprint?: string): Promise<readonly GhostSummary[]> {
    return this.enqueue(async () => {
      const normFp = volFingerprint?.trim();
      const all = await this.backend.listAll();
      const filtered = all.filter(
        (item) =>
          item.version === GHOST_FORMAT_VERSION &&
          (normFp === undefined || item.volFingerprint.trim() === normFp),
      );
      filtered.sort((a, b) => a.trackId.localeCompare(b.trackId));
      return filtered;
    });
  }

  public async deleteGhost(volFingerprint: string, trackId: string): Promise<void> {
    return this.enqueue(async () => {
      const key = buildGhostStorageKey(volFingerprint, trackId);
      await this.backend.delete(key);
    });
  }

  public async clear(): Promise<void> {
    return this.enqueue(async () => {
      await this.backend.clear();
    });
  }
}
