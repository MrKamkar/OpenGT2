import { formatEngineSoundId, type SerializedInstBank } from '../formats/audio';
import { type CarModel, type CarTextureVariant } from '../formats/car';
import { CarAssetIndex } from '../formats/gtdb';
import type { IndexedImage } from '../formats/ps1';
import { parseTim, timToIndexedImage } from '../formats/tim';
import type { TrackModel } from '../formats/track';
import type { VolEntry, VolInfo } from '../formats/vol';
import { BufferByteSource, type ByteSource } from '../io';
import type {
  VolReaderCarResourcesResult,
  VolReaderEngineAudioResult,
  VolReaderLoadCarResourcesParams,
  VolReaderLoadEngineAudioParams,
  VolReaderLoadRaceSfxParams,
  VolReaderLoadTrackResourcesParams,
  VolReaderRaceSfxResult,
  VolReaderTrackLoadProgress,
  VolReaderTrackResourcesResult,
} from '../workers/volReaderProtocol';
import { AudioAssetIndex } from './audioAssetIndex';
import { TrackAssetIndex } from './trackAssetIndex';
import { WheelAssetIndex } from './wheelAssetIndex';

/** Default maximum decoded `CarModel` entries kept in the main-thread LRU cache. */
export const DEFAULT_CAR_CACHE_MAX_ENTRIES = 16;

/** Default maximum decoded `TrackModel` entries kept in the main-thread LRU cache (`M8.9`). */
export const DEFAULT_TRACK_CACHE_MAX_ENTRIES = 4;

/** Default maximum decoded `carwheel/*.tim` entries kept in the main-thread LRU cache (`M9.14`). */
export const DEFAULT_WHEEL_CACHE_MAX_ENTRIES = 16;

/** Default maximum decoded `ENGN` engine sound bundles kept in the main-thread LRU cache (`M11.7`). */
export const DEFAULT_ENGINE_AUDIO_CACHE_MAX_ENTRIES = 8;

export interface AssetRepositoryWorkerBackend {
  list(dir?: string, options?: { readonly signal?: AbortSignal }): Promise<readonly VolEntry[]>;
  read(path: string, options?: { readonly signal?: AbortSignal }): Promise<Uint8Array>;
  readDecompressed(path: string, options?: { readonly signal?: AbortSignal }): Promise<Uint8Array>;
  loadCarResources(
    params: VolReaderLoadCarResourcesParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<VolReaderCarResourcesResult>;
  loadTrackResources?(
    params: VolReaderLoadTrackResourcesParams,
    options?: {
      readonly signal?: AbortSignal;
      readonly onProgress?: (progress: unknown) => void;
    },
  ): Promise<VolReaderTrackResourcesResult>;
  loadEngineAudio?(
    params: VolReaderLoadEngineAudioParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<VolReaderEngineAudioResult>;
  loadRaceSfxBank?(
    params: VolReaderLoadRaceSfxParams,
    options?: { readonly signal?: AbortSignal },
  ): Promise<VolReaderRaceSfxResult>;
}

export interface AssetRepositoryOptions {
  readonly volInfo: VolInfo;
  readonly entries: readonly VolEntry[];
  readonly backend: AssetRepositoryWorkerBackend;
  readonly maxCarEntries?: number;
  readonly maxTrackEntries?: number;
  readonly maxWheelEntries?: number;
  readonly maxEngineAudioEntries?: number;
}

export interface AssetRepositoryCacheStats {
  readonly size: number;
  readonly maxEntries: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly workerLoads: number;
}

export interface GetCarModelOptions {
  readonly signal?: AbortSignal;
}

export interface CarModelFallbackResult {
  readonly carModel: CarModel;
  readonly resolvedVariant: CarTextureVariant;
}

export interface GetTrackModelOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: VolReaderTrackLoadProgress) => void;
  readonly includeCollision?: boolean;
}

export interface GetWheelTextureOptions {
  readonly signal?: AbortSignal;
}

export interface GetAudioAssetOptions {
  readonly signal?: AbortSignal;
}

/**
 * Deterministic LRU cache key combining archive fingerprint, 5-digit engine sound ID,
 * and stock aspiration (`t` = turbo, `n` = naturally aspirated) (`M11.7`).
 */
export function buildEngineAudioCacheKey(
  fingerprint: string,
  soundId: number,
  isStockTurbo: boolean,
): string {
  return `${fingerprint}:engine:${formatEngineSoundId(soundId)}:${isStockTurbo ? 't' : 'n'}`;
}

/**
 * Deterministic LRU cache key combining archive fingerprint, 5-character body code,
 * and day/night texture variant (`M7.7`).
 */
export function buildCarModelCacheKey(
  fingerprint: string,
  bodyCode: string,
  variant: CarTextureVariant,
): string {
  return `${fingerprint}:${bodyCode.trim().toLowerCase()}:${variant}`;
}

/**
 * Deterministic LRU cache key combining archive fingerprint and `.tro` stem (`M8.9`).
 */
export function buildTrackModelCacheKey(fingerprint: string, stem: string): string {
  return `${fingerprint}:track:${stem.trim().toLowerCase()}`;
}

/**
 * Deterministic LRU cache key combining archive fingerprint and `carwheel/*.tim` path (`M9.14`).
 */
export function buildWheelTextureCacheKey(fingerprint: string, wheelPath: string): string {
  return `${fingerprint}:wheel:${wheelPath.trim().toLowerCase()}`;
}

function createAbortError(reason: unknown): Error {
  const message =
    typeof reason === 'string' && reason.length > 0 ? reason : 'Asset request was aborted.';
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function isTrackLoadProgress(value: unknown): value is VolReaderTrackLoadProgress {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<VolReaderTrackLoadProgress>;
  return (
    typeof candidate.stage === 'string' &&
    typeof candidate.progress === 'number' &&
    typeof candidate.label === 'string'
  );
}

interface InflightTrackRequest {
  readonly promise: Promise<TrackModel>;
  readonly listeners: Set<(progress: VolReaderTrackLoadProgress) => void>;
}

/**
 * Main-thread repository combining VOL metadata, `CarAssetIndex`, `TrackAssetIndex`,
 * worker-backed decompression/parsing, and in-memory LRU caches for cars and tracks
 * (`ROADMAP §4.2`, `M7.7`, `M8.9`).
 */
export class AssetRepository {
  public readonly volInfo: VolInfo;
  public readonly carAssetIndex: CarAssetIndex;
  public readonly trackAssetIndex: TrackAssetIndex;
  public readonly wheelAssetIndex: WheelAssetIndex;
  public readonly audioAssetIndex: AudioAssetIndex;

  private readonly backend: AssetRepositoryWorkerBackend;
  private readonly maxCarEntries: number;
  private readonly maxTrackEntries: number;
  private readonly maxWheelEntries: number;
  private readonly maxEngineAudioEntries: number;
  private readonly carCache = new Map<string, CarModel>();
  private readonly inflightCars = new Map<string, Promise<CarModel>>();
  private readonly trackCache = new Map<string, TrackModel>();
  private readonly inflightTracks = new Map<string, InflightTrackRequest>();
  private readonly wheelCache = new Map<string, IndexedImage>();
  private readonly inflightWheels = new Map<string, Promise<IndexedImage>>();
  private readonly engineAudioCache = new Map<string, VolReaderEngineAudioResult>();
  private readonly inflightEngineAudio = new Map<string, Promise<VolReaderEngineAudioResult | null>>();
  private cachedRaceSfxBank: SerializedInstBank | null | undefined = undefined;
  private inflightRaceSfx: Promise<SerializedInstBank | null> | null = null;

  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private workerLoads = 0;

  private trackHits = 0;
  private trackMisses = 0;
  private trackEvictions = 0;
  private trackWorkerLoads = 0;
  private disposed = false;

  public constructor(options: AssetRepositoryOptions) {
    const maxCarEntries = options.maxCarEntries ?? DEFAULT_CAR_CACHE_MAX_ENTRIES;
    if (!Number.isInteger(maxCarEntries) || maxCarEntries < 1) {
      throw new RangeError(
        `maxCarEntries must be a positive integer, got ${String(maxCarEntries)}.`,
      );
    }
    const maxTrackEntries = options.maxTrackEntries ?? DEFAULT_TRACK_CACHE_MAX_ENTRIES;
    if (!Number.isInteger(maxTrackEntries) || maxTrackEntries < 1) {
      throw new RangeError(
        `maxTrackEntries must be a positive integer, got ${String(maxTrackEntries)}.`,
      );
    }
    const maxWheelEntries = options.maxWheelEntries ?? DEFAULT_WHEEL_CACHE_MAX_ENTRIES;
    if (!Number.isInteger(maxWheelEntries) || maxWheelEntries < 1) {
      throw new RangeError(
        `maxWheelEntries must be a positive integer, got ${String(maxWheelEntries)}.`,
      );
    }
    const maxEngineAudioEntries =
      options.maxEngineAudioEntries ?? DEFAULT_ENGINE_AUDIO_CACHE_MAX_ENTRIES;
    if (!Number.isInteger(maxEngineAudioEntries) || maxEngineAudioEntries < 1) {
      throw new RangeError(
        `maxEngineAudioEntries must be a positive integer, got ${String(maxEngineAudioEntries)}.`,
      );
    }

    this.volInfo = options.volInfo;
    this.carAssetIndex = new CarAssetIndex(options.entries);
    this.trackAssetIndex = new TrackAssetIndex(options.entries);
    this.wheelAssetIndex = new WheelAssetIndex(options.entries);
    this.audioAssetIndex = new AudioAssetIndex(options.entries);
    this.backend = options.backend;
    this.maxCarEntries = maxCarEntries;
    this.maxTrackEntries = maxTrackEntries;
    this.maxWheelEntries = maxWheelEntries;
    this.maxEngineAudioEntries = maxEngineAudioEntries;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public async list(dir?: string): Promise<VolEntry[]> {
    this.assertNotDisposed();
    const entries = await this.backend.list(dir);
    return [...entries];
  }

  public async open(path: string, signal?: AbortSignal): Promise<ByteSource> {
    this.assertNotDisposed();
    const bytes = await this.backend.read(path, signal !== undefined ? { signal } : undefined);
    return new BufferByteSource(bytes);
  }

  public async openDecompressed(path: string, signal?: AbortSignal): Promise<ByteSource> {
    this.assertNotDisposed();
    const bytes = await this.backend.readDecompressed(
      path,
      signal !== undefined ? { signal } : undefined,
    );
    return new BufferByteSource(bytes);
  }

  /**
   * Synchronously looks up an already-decoded `CarModel` in the LRU cache (refreshing recency),
   * or returns `null` when absent. Used by `M7.9` context recovery without re-reading `GT2.VOL`.
   */
  public getCachedCarModel(bodyCode: string, variant: CarTextureVariant): CarModel | null {
    if (this.disposed) {
      return null;
    }
    const key = buildCarModelCacheKey(this.volInfo.fingerprint, bodyCode, variant);
    const cached = this.carCache.get(key);
    if (cached === undefined) {
      return null;
    }
    this.carCache.delete(key);
    this.carCache.set(key, cached);
    return cached;
  }

  /**
   * Loads a decoded `CarModel` (with bound `CdpTexture`) for `bodyCode` and `variant`
   * (`'day'` or `'night'`) from the LRU cache or via the `VolReader` worker.
   */
  public async getCarModel(
    bodyCode: string,
    variant: CarTextureVariant,
    options: GetCarModelOptions = {},
  ): Promise<CarModel> {
    this.assertNotDisposed();
    if (options.signal?.aborted === true) {
      throw createAbortError(options.signal.reason);
    }

    const normalizedCode = bodyCode.trim().toLowerCase();
    const key = buildCarModelCacheKey(this.volInfo.fingerprint, normalizedCode, variant);

    const cached = this.getCachedCarModel(normalizedCode, variant);
    if (cached !== null) {
      this.hits += 1;
      return cached;
    }

    this.misses += 1;

    const existingInflight = this.inflightCars.get(key);
    if (existingInflight !== undefined) {
      return awaitWithAbort(existingInflight, options.signal);
    }

    const resolved = this.carAssetIndex.resolveByCode(normalizedCode);
    const modelEntry = variant === 'day' ? resolved.dayModel : resolved.nightModel;
    const textureEntry = variant === 'day' ? resolved.dayTexture : resolved.nightTexture;

    if (modelEntry === null) {
      throw new Error(
        `Missing ${variant === 'day' ? '.cdo' : '.cno'} model for body "${normalizedCode}".`,
      );
    }

    this.workerLoads += 1;
    const params: VolReaderLoadCarResourcesParams = {
      modelPath: modelEntry.path,
      ...(textureEntry !== null ? { texturePath: textureEntry.path } : {}),
      variant,
    };

    const loadPromise = this.backend
      .loadCarResources(params)
      .then((result) => {
        if (!this.disposed) {
          this.insertCarLru(key, result.carModel);
        }
        return result.carModel;
      })
      .finally(() => {
        if (this.inflightCars.get(key) === loadPromise) {
          this.inflightCars.delete(key);
        }
      });

    this.inflightCars.set(key, loadPromise);
    return awaitWithAbort(loadPromise, options.signal);
  }

  /**
   * Loads `preferredVariant` (`'day'` or `'night'`) for `bodyCode`, falling back cleanly to
   * the alternate variant (`.cno`/`.cnp` -> `.cdo`/`.cdp`) when the preferred model is absent (`M13.4`).
   */
  public async getCarModelWithFallback(
    bodyCode: string,
    preferredVariant: CarTextureVariant,
    options: GetCarModelOptions = {},
  ): Promise<CarModelFallbackResult> {
    this.assertNotDisposed();
    if (options.signal?.aborted === true) {
      throw createAbortError(options.signal.reason);
    }

    const normalizedCode = bodyCode.trim().toLowerCase();
    const resolved = this.carAssetIndex.resolveByCode(normalizedCode);
    const hasPreferred =
      preferredVariant === 'night' ? resolved.nightModel !== null : resolved.dayModel !== null;
    const fallbackVariant: CarTextureVariant = preferredVariant === 'night' ? 'day' : 'night';
    const hasFallback =
      fallbackVariant === 'night' ? resolved.nightModel !== null : resolved.dayModel !== null;

    if (hasPreferred) {
      try {
        const carModel = await this.getCarModel(normalizedCode, preferredVariant, options);
        return { carModel, resolvedVariant: preferredVariant };
      } catch (error: unknown) {
        if (error instanceof Error && error.name === 'AbortError') {
          throw error;
        }
        if (!hasFallback) {
          throw error;
        }
      }
    }

    if (hasFallback) {
      const carModel = await this.getCarModel(normalizedCode, fallbackVariant, options);
      return { carModel, resolvedVariant: fallbackVariant };
    }

    const carModel = await this.getCarModel(normalizedCode, preferredVariant, options);
    return { carModel, resolvedVariant: preferredVariant };
  }

  /**
   * Synchronously looks up an already-decoded `TrackModel` in the LRU cache (refreshing recency),
   * or returns `null` when absent. Used by `M8.9` context recovery without re-reading `GT2.VOL`.
   */
  public getCachedTrackModel(stem: string): TrackModel | null {
    if (this.disposed) {
      return null;
    }
    const key = buildTrackModelCacheKey(this.volInfo.fingerprint, stem);
    const cached = this.trackCache.get(key);
    if (cached === undefined) {
      return null;
    }
    this.trackCache.delete(key);
    this.trackCache.set(key, cached);
    return cached;
  }

  /**
   * Streams and decodes a `TrackModel` for `stem` from the LRU cache or via the `VolReader` worker,
   * forwarding progress updates (`reading-tro` → `complete`) and isolating caller `AbortSignal`s.
   */
  public async getTrackModel(
    stem: string,
    options: GetTrackModelOptions = {},
  ): Promise<TrackModel> {
    this.assertNotDisposed();
    if (options.signal?.aborted === true) {
      throw createAbortError(options.signal.reason);
    }

    const normalizedStem = stem.trim().toLowerCase();
    const requireCollision = options.includeCollision ?? false;
    const key = buildTrackModelCacheKey(this.volInfo.fingerprint, normalizedStem);
    const inflightKey = `${key}:${requireCollision ? 'col' : 'nocol'}`;

    const cached = this.getCachedTrackModel(normalizedStem);
    if (cached !== null && (!requireCollision || cached.collision !== undefined)) {
      this.trackHits += 1;
      options.onProgress?.({
        stage: 'complete',
        progress: 1.0,
        label: 'Loaded track from cache.',
      });
      return cached;
    }

    this.trackMisses += 1;

    let inflight = this.inflightTracks.get(inflightKey);
    if (inflight === undefined) {
      const entry = this.trackAssetIndex.getTrack(normalizedStem);
      if (entry === null) {
        throw new Error(`Track "${normalizedStem}" was not found in crsobj/.`);
      }
      if (typeof this.backend.loadTrackResources !== 'function') {
        throw new Error('Worker backend does not implement loadTrackResources.');
      }

      this.trackWorkerLoads += 1;
      const listeners = new Set<(progress: VolReaderTrackLoadProgress) => void>();
      const params: VolReaderLoadTrackResourcesParams = {
        troPath: entry.troEntry.path,
        ...(entry.trpEntry !== null ? { trpPath: entry.trpEntry.path } : {}),
        includeCollision: requireCollision,
        includeLod1: false,
      };

      const loadPromise = this.backend
        .loadTrackResources(params, {
          onProgress: (rawProgress) => {
            if (isTrackLoadProgress(rawProgress)) {
              for (const listener of listeners) {
                listener(rawProgress);
              }
            }
          },
        })
        .then((result) => {
          if (!this.disposed) {
            const existing = this.trackCache.get(key);
            if (existing === undefined || existing.collision === undefined || result.trackModel.collision !== undefined) {
              this.insertTrackLru(key, result.trackModel);
            }
          }
          return result.trackModel;
        })
        .finally(() => {
          const active = this.inflightTracks.get(inflightKey);
          if (active?.promise === loadPromise) {
            this.inflightTracks.delete(inflightKey);
          }
        });

      inflight = { promise: loadPromise, listeners };
      this.inflightTracks.set(inflightKey, inflight);
    }

    const onProgress = options.onProgress;
    if (onProgress !== undefined) {
      inflight.listeners.add(onProgress);
    }

    try {
      return await awaitWithAbort(inflight.promise, options.signal);
    } finally {
      if (onProgress !== undefined) {
        inflight.listeners.delete(onProgress);
      }
    }
  }

  /**
   * Streams and decodes a fallback `carwheel/*.tim` rim texture from `GT2.VOL` via the worker
   * for cars whose `.cdp`/`.cnp` palette 15 is empty (`M9.14`).
   */
  public async getWheelTexture(
    wheelPath: string,
    options: GetWheelTextureOptions = {},
  ): Promise<IndexedImage> {
    this.assertNotDisposed();
    if (options.signal?.aborted === true) {
      throw createAbortError(options.signal.reason);
    }

    const normalizedPath = wheelPath.trim().toLowerCase();
    const key = buildWheelTextureCacheKey(this.volInfo.fingerprint, wheelPath);
    const cached = this.wheelCache.get(key);
    if (cached !== undefined) {
      this.wheelCache.delete(key);
      this.wheelCache.set(key, cached);
      return cached;
    }

    const existingInflight = this.inflightWheels.get(key);
    if (existingInflight !== undefined) {
      return awaitWithAbort(existingInflight, options.signal);
    }

    const isGzip = normalizedPath.endsWith('.gz');
    const loadPromise = (
      isGzip ? this.backend.readDecompressed(wheelPath) : this.backend.read(wheelPath)
    )
      .then((bytes) => {
        const indexed = timToIndexedImage(parseTim(bytes));
        if (!this.disposed) {
          this.insertWheelLru(key, indexed);
        }
        return indexed;
      })
      .finally(() => {
        if (this.inflightWheels.get(key) === loadPromise) {
          this.inflightWheels.delete(key);
        }
      });

    this.inflightWheels.set(key, loadPromise);
    return awaitWithAbort(loadPromise, options.signal);
  }

  /**
   * Loads and decodes a car's `ENGN` base + stock exhaust banks off the main thread in the
   * `VolReader` worker (transferring decoded PCM via `Transferable`) with bounded LRU caching (`M11.7`).
   * Returns `null` gracefully if the archive lacks the sound ID or the backend does not expose audio RPC.
   */
  public async getEngineAudio(
    soundId: number,
    isStockTurbo: boolean,
    options: GetAudioAssetOptions = {},
  ): Promise<VolReaderEngineAudioResult | null> {
    this.assertNotDisposed();
    if (options.signal?.aborted === true) {
      throw createAbortError(options.signal.reason);
    }
    if (typeof this.backend.loadEngineAudio !== 'function') {
      return null;
    }

    const key = buildEngineAudioCacheKey(this.volInfo.fingerprint, soundId, isStockTurbo);
    const cached = this.engineAudioCache.get(key);
    if (cached !== undefined) {
      this.engineAudioCache.delete(key);
      this.engineAudioCache.set(key, cached);
      return cached;
    }

    const existingInflight = this.inflightEngineAudio.get(key);
    if (existingInflight !== undefined) {
      return awaitWithAbort(existingInflight, options.signal);
    }

    const resolved = this.audioAssetIndex.resolveEngineLoadPaths(soundId, isStockTurbo);
    if (resolved.basePath === null) {
      return null;
    }

    const params: VolReaderLoadEngineAudioParams = {
      basePath: resolved.basePath,
      ...(resolved.primaryExhaustPath !== null
        ? { primaryExhaustPath: resolved.primaryExhaustPath }
        : {}),
      ...(resolved.fallbackExhaustPath !== null
        ? { fallbackExhaustPath: resolved.fallbackExhaustPath }
        : {}),
    };

    const loadPromise = this.backend
      .loadEngineAudio(params)
      .then((result) => {
        if (!this.disposed) {
          this.insertEngineAudioLru(key, result);
        }
        return result;
      })
      .finally(() => {
        if (this.inflightEngineAudio.get(key) === loadPromise) {
          this.inflightEngineAudio.delete(key);
        }
      });

    this.inflightEngineAudio.set(key, loadPromise);
    return awaitWithAbort(loadPromise, options.signal);
  }

  /**
   * Structurally discovers and decodes the archive's 2-program race SFX `INST` bank in the
   * `VolReader` worker (`Transferable` PCM) and caches it for the lifetime of the archive (`M11.7`).
   */
  public async getRaceSfxBank(
    options: GetAudioAssetOptions = {},
  ): Promise<SerializedInstBank | null> {
    this.assertNotDisposed();
    if (options.signal?.aborted === true) {
      throw createAbortError(options.signal.reason);
    }
    if (typeof this.backend.loadRaceSfxBank !== 'function') {
      return null;
    }
    if (this.cachedRaceSfxBank !== undefined) {
      return this.cachedRaceSfxBank;
    }
    if (this.inflightRaceSfx !== null) {
      return awaitWithAbort(this.inflightRaceSfx, options.signal);
    }

    const candidates = this.audioAssetIndex.listInstBankEntries().map((e) => e.path);
    if (candidates.length === 0) {
      this.cachedRaceSfxBank = null;
      return null;
    }

    const loadPromise = this.backend
      .loadRaceSfxBank({ candidateInstPaths: candidates })
      .then((res) => {
        if (!this.disposed) {
          this.cachedRaceSfxBank = res.instBank;
        }
        return res.instBank;
      })
      .finally(() => {
        if (this.inflightRaceSfx === loadPromise) {
          this.inflightRaceSfx = null;
        }
      });

    this.inflightRaceSfx = loadPromise;
    return awaitWithAbort(loadPromise, options.signal);
  }

  public getCacheStats(): AssetRepositoryCacheStats {
    return {
      size: this.carCache.size,
      maxEntries: this.maxCarEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      workerLoads: this.workerLoads,
    };
  }

  public getTrackCacheStats(): AssetRepositoryCacheStats {
    return {
      size: this.trackCache.size,
      maxEntries: this.maxTrackEntries,
      hits: this.trackHits,
      misses: this.trackMisses,
      evictions: this.trackEvictions,
      workerLoads: this.trackWorkerLoads,
    };
  }

  public clearCache(): void {
    this.carCache.clear();
    this.trackCache.clear();
    this.wheelCache.clear();
    this.engineAudioCache.clear();
    this.cachedRaceSfxBank = undefined;
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.carCache.clear();
    this.inflightCars.clear();
    this.trackCache.clear();
    this.inflightTracks.clear();
    this.wheelCache.clear();
    this.inflightWheels.clear();
    this.engineAudioCache.clear();
    this.inflightEngineAudio.clear();
    this.cachedRaceSfxBank = undefined;
    this.inflightRaceSfx = null;
  }

  private insertCarLru(key: string, model: CarModel): void {
    if (this.carCache.has(key)) {
      this.carCache.delete(key);
    }
    while (this.carCache.size >= this.maxCarEntries) {
      const oldestKey = this.carCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.carCache.delete(oldestKey);
      this.evictions += 1;
    }
    this.carCache.set(key, model);
  }

  private insertTrackLru(key: string, model: TrackModel): void {
    if (this.trackCache.has(key)) {
      this.trackCache.delete(key);
    }
    while (this.trackCache.size >= this.maxTrackEntries) {
      const oldestKey = this.trackCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.trackCache.delete(oldestKey);
      this.trackEvictions += 1;
    }
    this.trackCache.set(key, model);
  }

  private insertWheelLru(key: string, image: IndexedImage): void {
    if (this.wheelCache.has(key)) {
      this.wheelCache.delete(key);
    }
    while (this.wheelCache.size >= this.maxWheelEntries) {
      const oldestKey = this.wheelCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.wheelCache.delete(oldestKey);
    }
    this.wheelCache.set(key, image);
  }

  private insertEngineAudioLru(key: string, bundle: VolReaderEngineAudioResult): void {
    if (this.engineAudioCache.has(key)) {
      this.engineAudioCache.delete(key);
    }
    while (this.engineAudioCache.size >= this.maxEngineAudioEntries) {
      const oldestKey = this.engineAudioCache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.engineAudioCache.delete(oldestKey);
    }
    this.engineAudioCache.set(key, bundle);
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('AssetRepository has been disposed.');
    }
  }
}
