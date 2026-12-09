import './ui/styles.css';
import { AppStateMachine } from './app/appState';
import {
  WEBGL2_UNSUPPORTED_MESSAGE,
  detectCapabilities,
  getBlockingCapabilityError,
} from './app/capabilities';
import { AssetRepository } from './assets';
import { AudioMixer } from './audio';
import {
  InputManager,
  attachDomInputBridge,
  installInputDebugHook,
  isDebugMode,
} from './core/input';
import { findGtdbEntries, pairGtdbRegionVariants } from './formats/gtdb';
import { isConservativeVolVariant } from './formats/vol';
import {
  CarViewerSession,
  DriveSession,
  GlContext,
  TrackViewerSession,
  WebGL2UnavailableError,
} from './renderer';
import {
  BlobByteSource,
  DEFAULT_IDB_CACHE_VERSION,
  DEFAULT_USER_PREFERENCES,
  FileHandleStore,
  GhostStore,
  IdbCache,
  LocalStore,
  fingerprint,
  pickVolFileWithHandle,
} from './io';
import { parseHexHash } from './tools/hexview';
import { type CarViewerHandle, installViewerDebugHook, mountCarViewer } from './ui/carViewer';
import {
  type TrackViewerHandle,
  installTrackViewerDebugHook,
  mountTrackViewer,
} from './ui/trackViewer';
import { type DriveViewHandle, installDriveDebugHook, mountDriveView } from './ui/drive';
import { extractFileMeta, mountFileLoaderScreen } from './ui/fileLoaderScreen';
import { mountLegalHelpModal } from './ui/legalHelpModal';
import { mountKeyBindingsModal } from './ui/settings';
import { type ArchivePanelHandle, mountArchivePanel } from './ui/explorer/explorerView';
import { diagnoseVolOpenError, loadAllVolEntries } from './app/volArchiveSession';
import { createHealthWorker } from './workers/createHealthWorker';
import { createImageDecoderWorker } from './workers/createImageDecoderWorker';
import { createScannerWorker } from './workers/createScannerWorker';
import { createVolReaderWorker } from './workers/createVolReaderWorker';
import type { ImageDecoderRpcSchema } from './workers/imageDecoderProtocol';
import { ScannerRpcClient } from './workers/scannerProtocol';
import { VolReaderRpcClient } from './workers/volReaderProtocol';
import { TaskPriority, WorkerPool } from './workers/WorkerPool';
import type { HealthPingMessage, HealthPongMessage } from './workers/health.worker';

const MAX_INPUT_DT_SECONDS = 0.1;

function startInputUpdateLoop(
  inputManager: InputManager,
  isExternalUpdateActive: () => boolean,
  onMuteToggle?: () => void,
): void {
  if (typeof requestAnimationFrame !== 'function') {
    return;
  }

  let lastTimestampMs: number | null = null;
  let prevMuteDown = false;
  const tick = (timestampMs: number): void => {
    const muteDown = inputManager.isActionActive('mute');
    const muteLatched = inputManager.consumeActionPress('mute');
    if ((muteDown && !prevMuteDown) || (muteLatched && (!prevMuteDown || !muteDown))) {
      onMuteToggle?.();
    }
    prevMuteDown = muteDown;

    if (lastTimestampMs !== null && !isExternalUpdateActive()) {
      const dtSeconds = Math.min(MAX_INPUT_DT_SECONDS, Math.max(0, (timestampMs - lastTimestampMs) / 1000));
      inputManager.update(dtSeconds);
    }
    lastTimestampMs = timestampMs;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

export function initApp(): void {
  const root = document.getElementById('app');
  if (root === null) {
    return;
  }
  root.dataset['engine'] = 'opengt2';

  const capabilities = detectCapabilities();
  root.dataset['capWebgl2'] = String(capabilities.webgl2);
  root.dataset['capGzip'] = String(capabilities.gzipDecompressionStream);
  root.dataset['capModuleWorker'] = String(capabilities.moduleWorker);
  root.dataset['capFilePicker'] = String(capabilities.showOpenFilePicker);

  const canvas = document.createElement('canvas');
  canvas.className = 'ogt2-canvas';
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', 'OpenGT2 WebGL2 viewport');
  root.append(canvas);

  const localStore = new LocalStore();
  const bootPrefs = localStore.loadPreferences();
  const inputManager = new InputManager({
    initialContext: 'menu',
    bindings: bootPrefs.keyBindings,
  });
  let suppressAudioPrefSync = false;
  const audioMixer = new AudioMixer({
    initialMasterVolume: bootPrefs.audioMasterVolume,
    initialSfxVolume: bootPrefs.audioSfxVolume,
    initialMusicVolume: bootPrefs.audioMusicVolume,
    initialMuted: bootPrefs.audioMuted,
  });
  audioMixer.subscribe((mixSnap) => {
    if (suppressAudioPrefSync) {
      return;
    }
    localStore.savePreferences({
      audioMasterVolume: mixSnap.masterVolume,
      audioSfxVolume: mixSnap.sfxVolume,
      audioMusicVolume: mixSnap.musicVolume,
      audioMuted: mixSnap.muted,
    });
  });
  audioMixer.attachUserGestureUnlock(window);
  audioMixer.attachVisibilityHandler(document);
  const debugMode = isDebugMode(window.location.search);
  installInputDebugHook(window, window.location.search, inputManager);

  const stateMachine = new AppStateMachine();
  const blockingError = getBlockingCapabilityError(capabilities);
  let glContext: GlContext | null = null;

  if (blockingError !== null) {
    root.dataset['webgl2'] = 'unavailable';
    stateMachine.dispatch({
      type: 'FAIL',
      message: blockingError,
    });
  } else {
    try {
      glContext = new GlContext(canvas, {
        onContextLost(): void {
          root.dataset['webgl2'] = 'lost';
        },
        onContextRestored(): void {
          root.dataset['webgl2'] = 'ready';
        },
      });
      root.dataset['webgl2'] = 'ready';
    } catch (error: unknown) {
      root.dataset['webgl2'] = 'unavailable';
      if (error instanceof WebGL2UnavailableError) {
        stateMachine.dispatch({
          type: 'FAIL',
          message: WEBGL2_UNSUPPORTED_MESSAGE,
        });
      } else {
        throw error;
      }
    }
  }

  let selectionGeneration = 0;
  let volSession: VolReaderRpcClient | null = null;
  let scannerSession: ScannerRpcClient | null = null;
  let imageDecoderPool: WorkerPool<ImageDecoderRpcSchema> | null = null;
  let archivePanel: ArchivePanelHandle | null = null;
  let assetRepository: AssetRepository | null = null;
  let carViewerSession: CarViewerSession | null = null;
  let carViewerHandle: CarViewerHandle | null = null;
  let uninstallViewerDebugHook: (() => void) | null = null;
  let trackViewerSession: TrackViewerSession | null = null;
  let trackViewerHandle: TrackViewerHandle | null = null;
  let uninstallTrackViewerDebugHook: (() => void) | null = null;
  let driveSession: DriveSession | null = null;
  let driveHandle: DriveViewHandle | null = null;
  let uninstallDriveDebugHook: (() => void) | null = null;
  let hasActiveViewer = false;
  let hasActiveTrackViewer = false;
  let hasActiveDrive = false;

  const setActiveMode = (mode: 'loader' | 'viewer' | 'tracks' | 'drive' | 'inspector'): void => {
    carViewerSession?.pause();
    trackViewerSession?.pause();
    driveSession?.pause();
    carViewerHandle?.setVisible(false);
    trackViewerHandle?.setVisible(false);
    driveHandle?.setVisible(false);
    inputManager.releaseAll();

    const navState = {
      hasViewer: hasActiveViewer,
      hasTracks: hasActiveTrackViewer,
      hasDrive: hasActiveDrive,
    };

    const syncGraphicsPrefs = (
      target: CarViewerSession | TrackViewerSession | DriveSession,
    ): void => {
      const prefs = localStore.loadPreferences();
      target.setRenderMode(prefs.renderMode);
      target.setPs1Resolution(prefs.ps1Width, prefs.ps1Height);
      target.setPs1Dithering(prefs.ps1Dithering);
      target.setCrtFilterEnabled(prefs.crtFilterEnabled);
      target.setHdAspectMode(prefs.hdAspectMode);
      target.setHdQualitySettings(prefs.hdQuality);
    };

    if (mode === 'viewer' && hasActiveViewer && carViewerSession !== null && carViewerHandle !== null) {
      screen.setAppViewMode('viewer', navState);
      syncGraphicsPrefs(carViewerSession);
      carViewerHandle.setVisible(true);
      inputManager.setContext('viewer');
      carViewerSession.start();
      carViewerSession.renderCurrentFrame();
      canvas.focus({ preventScroll: true });
      return;
    }

    if (mode === 'tracks' && hasActiveTrackViewer && trackViewerSession !== null && trackViewerHandle !== null) {
      screen.setAppViewMode('tracks', navState);
      syncGraphicsPrefs(trackViewerSession);
      trackViewerHandle.setVisible(true);
      inputManager.setContext('freecam');
      trackViewerSession.start();
      trackViewerHandle.ensureInitialTrackLoaded();
      trackViewerSession.renderCurrentFrame();
      canvas.focus({ preventScroll: true });
      return;
    }

    if (mode === 'drive' && hasActiveDrive && driveSession !== null && driveHandle !== null) {
      screen.setAppViewMode('drive', navState);
      syncGraphicsPrefs(driveSession);
      driveHandle.setVisible(true);
      inputManager.setContext('race');
      driveSession.start();
      driveHandle.ensureInitialSessionLoaded();
      driveSession.renderCurrentFrame();
      canvas.focus({ preventScroll: true });
      return;
    }

    inputManager.setContext('menu');
    screen.setAppViewMode(
      mode === 'viewer' || mode === 'tracks' || mode === 'drive' ? 'inspector' : mode,
      navState,
    );
  };

  const closeViewerSession = (): void => {
    hasActiveViewer = false;
    hasActiveTrackViewer = false;
    hasActiveDrive = false;
    uninstallViewerDebugHook?.();
    uninstallViewerDebugHook = null;
    uninstallTrackViewerDebugHook?.();
    uninstallTrackViewerDebugHook = null;
    uninstallDriveDebugHook?.();
    uninstallDriveDebugHook = null;
    carViewerHandle?.dispose();
    carViewerHandle = null;
    carViewerSession?.dispose();
    carViewerSession = null;
    trackViewerHandle?.dispose();
    trackViewerHandle = null;
    trackViewerSession?.dispose();
    trackViewerSession = null;
    driveHandle?.dispose();
    driveHandle = null;
    driveSession?.dispose();
    driveSession = null;
    assetRepository?.dispose();
    assetRepository = null;
    glContext?.clear();
    inputManager.releaseAll();
    inputManager.setContext('menu');
  };

  const closeVolSession = (): void => {
    closeViewerSession();
    if (volSession !== null) {
      volSession.dispose(true);
      volSession = null;
    }
    if (scannerSession !== null) {
      scannerSession.dispose(true);
      scannerSession = null;
    }
    if (imageDecoderPool !== null) {
      imageDecoderPool.dispose();
      imageDecoderPool = null;
    }
  };

  const ensureScannerSession = (): ScannerRpcClient => {
    if (scannerSession === null) {
      scannerSession = new ScannerRpcClient(createScannerWorker());
    }
    return scannerSession;
  };

  const ensureImageDecoderPool = (): WorkerPool<ImageDecoderRpcSchema> => {
    if (imageDecoderPool === null) {
      imageDecoderPool = new WorkerPool<ImageDecoderRpcSchema>({
        createWorker: createImageDecoderWorker,
      });
    }
    return imageDecoderPool;
  };

  /**
   * Opens the selected archive in a fresh `VolReader` worker (M2.8). The `File` object is
   * posted to the worker as a Blob reference; its contents are only range-read there.
   */
  const openVolArchive = (file: File, generation: number): void => {
    closeVolSession();
    screen.setAppViewMode('loader');
    const panel = archivePanel;
    if (panel === null) {
      return;
    }
    panel.showLoading(file.name);

    if (typeof Worker === 'undefined') {
      panel.showError('This browser does not support Web Workers — archive inspector is unavailable.');
      return;
    }

    let client: VolReaderRpcClient;
    try {
      client = new VolReaderRpcClient(createVolReaderWorker());
    } catch (error: unknown) {
      panel.showError(diagnoseVolOpenError(error));
      return;
    }
    volSession = client;

    const isCurrent = (): boolean => generation === selectionGeneration && volSession === client;

    void client
      .open(file, { lastModified: file.lastModified })
      .then(async (info) => {
        const entries = await loadAllVolEntries((dir) => client.list(dir));
        return { info, entries };
      })
      .then(({ info, entries }) => {
        if (!isCurrent()) {
          return;
        }
        panel.showArchive(info, entries, {
          stat: (path, signal) => client.stat(path, { signal }),
          readRaw: (path, signal) => client.read(path, signal !== undefined ? { signal } : undefined),
          readRange: (path, start, end, signal) =>
            client.readRange(path, start, end, signal !== undefined ? { signal } : undefined),
          readDecompressed: (path, signal) =>
            client.readDecompressed(path, signal !== undefined ? { signal } : undefined),
          readDecompressedRange: (path, start, end, signal) =>
            client.readDecompressedRange(path, start, end, signal !== undefined ? { signal } : undefined),
          scanEntry: (entry, scanOptions) => {
            if (typeof Worker === 'undefined') {
              return Promise.reject(new Error('This browser does not support Web Workers.'));
            }
            return ensureScannerSession().scanBlobRange(
              {
                blob: file,
                start: entry.address,
                end: entry.address + entry.size,
                decompress: scanOptions.decompress,
                pattern: scanOptions.pattern,
                ...(scanOptions.maxHits !== undefined ? { maxHits: scanOptions.maxHits } : {}),
              },
              {
                ...(scanOptions.signal !== undefined ? { signal: scanOptions.signal } : {}),
                ...(scanOptions.onProgress !== undefined
                  ? { onProgress: scanOptions.onProgress }
                  : {}),
              },
            );
          },
          imageDecoder: {
            decodeImage: (entry, idxCandidates, decodeOptions) => {
              if (typeof Worker === 'undefined') {
                return Promise.reject(new Error('This browser does not support Web Workers.'));
              }
              return ensureImageDecoderPool().exec(
                'decodeImage',
                {
                  blob: file,
                  entry: { path: entry.path, address: entry.address, size: entry.size },
                  idxCandidates,
                  ...(decodeOptions?.entryIndex !== undefined
                    ? { entryIndex: decodeOptions.entryIndex }
                    : {}),
                  ...(decodeOptions?.paletteIndex !== undefined
                    ? { paletteIndex: decodeOptions.paletteIndex }
                    : {}),
                  ...(decodeOptions?.transparencyMode !== undefined
                    ? { transparencyMode: decodeOptions.transparencyMode }
                    : {}),
                  ...(decodeOptions?.viewMode !== undefined
                    ? { viewMode: decodeOptions.viewMode }
                    : {}),
                  ...(decodeOptions?.maxThumbDimension !== undefined
                    ? { maxThumbDimension: decodeOptions.maxThumbDimension }
                    : {}),
                },
                {
                  priority: decodeOptions?.priority ?? TaskPriority.Normal,
                  ...(decodeOptions?.signal !== undefined
                    ? { signal: decodeOptions.signal }
                    : {}),
                },
              );
            },
          },
          loadCarCatalog: (params, signal) =>
            client.loadCarCatalog(params, signal !== undefined ? { signal } : undefined),
        });

        const carVariants = pairGtdbRegionVariants(findGtdbEntries(entries));
        const repo = new AssetRepository({
          volInfo: info,
          entries,
          backend: client,
        });
        assetRepository = repo;

        const conservativeMode = isConservativeVolVariant(info.variant);
        const canViewCars =
          !conservativeMode &&
          glContext !== null &&
          carVariants.length > 0 &&
          repo.carAssetIndex.indexedBodyCount > 0;
        const canViewTracks =
          !conservativeMode && glContext !== null && repo.trackAssetIndex.trackCount > 0;
        const canDrive = !conservativeMode && canViewCars && canViewTracks;

        const currentPrefs = localStore.loadPreferences();

        if (canViewCars && glContext !== null) {
          let viewerHandleRef: CarViewerHandle | null = null;
          const viewerSession = new CarViewerSession({
            glContext,
            canvas,
            inputManager,
            assetRepository: repo,
            initialMode: currentPrefs.renderMode,
            initialPs1Width: currentPrefs.ps1Width,
            initialPs1Height: currentPrefs.ps1Height,
            initialPs1Dithering: currentPrefs.ps1Dithering,
            initialCrtFilterEnabled: currentPrefs.crtFilterEnabled,
            initialHdAspectMode: currentPrefs.hdAspectMode,
            initialHdQualitySettings: currentPrefs.hdQuality,
            onStateChange(snapshot): void {
              viewerHandleRef?.updateState(snapshot);
            },
            onStatsUpdate(stats): void {
              viewerHandleRef?.updateDebugStats(stats);
            },
          });
          viewerHandleRef = mountCarViewer({
            container: root,
            canvas,
            fileName: file.name,
            variants: carVariants,
            loadCarCatalog: (params, signal) =>
              client.loadCarCatalog(params, signal !== undefined ? { signal } : undefined),
            assetRepository: repo,
            localStore,
            session: viewerSession,
            debugMode,
            hasTrackViewer: canViewTracks,
            hasDrive: canDrive,
            onSwitchToTracks(): void {
              setActiveMode('tracks');
            },
            onSwitchToDrive(): void {
              setActiveMode('drive');
            },
            onSwitchToInspector(): void {
              setActiveMode('inspector');
            },
            onOpenKeyBindings(): void {
              keyBindingsModal.open('viewer');
            },
            onResetFile: resetLoadedArchive,
          });
          carViewerSession = viewerSession;
          carViewerHandle = viewerHandleRef;
          uninstallViewerDebugHook = installViewerDebugHook(
            window,
            window.location.search,
            viewerSession,
          );
          hasActiveViewer = true;
        } else {
          hasActiveViewer = false;
        }

        if (canViewTracks && glContext !== null) {
          let trackHandleRef: TrackViewerHandle | null = null;
          const tSession = new TrackViewerSession({
            glContext,
            canvas,
            inputManager,
            assetRepository: repo,
            initialMode: currentPrefs.renderMode,
            initialPs1Width: currentPrefs.ps1Width,
            initialPs1Height: currentPrefs.ps1Height,
            initialPs1Dithering: currentPrefs.ps1Dithering,
            initialCrtFilterEnabled: currentPrefs.crtFilterEnabled,
            initialHdAspectMode: currentPrefs.hdAspectMode,
            initialHdQualitySettings: currentPrefs.hdQuality,
            onStateChange(snapshot): void {
              trackHandleRef?.updateState(snapshot);
            },
            onStatsUpdate(stats): void {
              trackHandleRef?.updateDebugStats(stats);
            },
          });
          trackHandleRef = mountTrackViewer({
            container: root,
            canvas,
            fileName: file.name,
            assetRepository: repo,
            localStore,
            session: tSession,
            debugMode,
            hasCarViewer: hasActiveViewer,
            hasDrive: canDrive,
            onSwitchToCarViewer(): void {
              setActiveMode('viewer');
            },
            onSwitchToDrive(): void {
              setActiveMode('drive');
            },
            onSwitchToInspector(): void {
              setActiveMode('inspector');
            },
            onOpenKeyBindings(): void {
              keyBindingsModal.open('freecam');
            },
            onResetFile: resetLoadedArchive,
          });
          trackViewerSession = tSession;
          trackViewerHandle = trackHandleRef;
          uninstallTrackViewerDebugHook = installTrackViewerDebugHook(
            window,
            window.location.search,
            tSession,
          );
          hasActiveTrackViewer = true;
        } else {
          hasActiveTrackViewer = false;
        }

        if (canDrive && glContext !== null) {
          let driveHandleRef: DriveViewHandle | null = null;
          const dSession = new DriveSession({
            glContext,
            canvas,
            debugMode,
            inputManager,
            assetRepository: repo,
            ghostStore,
            initialGhostEnabled: currentPrefs.ghostEnabled,
            audioMixer,
            externalMuteControl: true,
            initialMode: currentPrefs.renderMode,
            initialPs1Width: currentPrefs.ps1Width,
            initialPs1Height: currentPrefs.ps1Height,
            initialPs1Dithering: currentPrefs.ps1Dithering,
            initialCrtFilterEnabled: currentPrefs.crtFilterEnabled,
            initialHdAspectMode: currentPrefs.hdAspectMode,
            initialHdQualitySettings: currentPrefs.hdQuality,
            onStateChange(snapshot): void {
              driveHandleRef?.updateState(snapshot);
            },
            onTelemetryUpdate(telemetry): void {
              driveHandleRef?.updateTelemetry(telemetry);
            },
            onStatsUpdate(stats): void {
              driveHandleRef?.updateDebugStats(stats);
            },
            onLapCompleted(ev): void {
              localStore.recordLap({
                volFingerprint: repo.volInfo.fingerprint,
                trackId: ev.trackStem,
                carId: ev.carId,
                carName: ev.carName,
                mode: ev.sessionMode,
                lapTimeSec: ev.lapTimeSec,
              });
              driveHandleRef?.refreshTrackRecords();
            },
          });
          driveHandleRef = mountDriveView({
            container: root,
            canvas,
            fileName: file.name,
            variants: carVariants,
            loadCarCatalog: (params, signal) =>
              client.loadCarCatalog(params, signal !== undefined ? { signal } : undefined),
            assetRepository: repo,
            inputManager,
            ghostStore,
            localStore,
            session: dSession,
            audioMixer,
            debugMode,
            onSwitchToCarViewer(): void {
              setActiveMode('viewer');
            },
            onSwitchToTrackViewer(): void {
              setActiveMode('tracks');
            },
            onSwitchToInspector(): void {
              setActiveMode('inspector');
            },
            onOpenKeyBindings(): void {
              keyBindingsModal.open('race');
            },
            onResetFile: resetLoadedArchive,
            onResetSettings: resetPreferencesOnly,
          });
          driveSession = dSession;
          driveHandle = driveHandleRef;
          uninstallDriveDebugHook = installDriveDebugHook(
            window,
            window.location.search,
            dSession,
          );
          hasActiveDrive = true;
        } else {
          hasActiveDrive = false;
        }

        const startInInspector = parseHexHash(window.location.hash) !== null;
        if (startInInspector) {
          setActiveMode('inspector');
        } else if (hasActiveViewer) {
          setActiveMode('viewer');
        } else if (hasActiveTrackViewer) {
          setActiveMode('tracks');
        } else {
          setActiveMode('inspector');
        }
      })
      .catch((error: unknown) => {
        if (!isCurrent()) {
          return;
        }
        closeVolSession();
        panel.showError(diagnoseVolOpenError(error));
      });
  };

  const openFile = (file: File): void => {
    selectionGeneration += 1;
    const activeGeneration = selectionGeneration;

    const meta = extractFileMeta(file);
    stateMachine.dispatch({
      type: 'FILE_SELECTED',
      file: meta,
    });

    openVolArchive(file, activeGeneration);

    const source = new BlobByteSource(file);
    void fingerprint(source, { lastModified: file.lastModified })
      .then((fileFingerprint) => {
        if (activeGeneration !== selectionGeneration) {
          return;
        }
        if (stateMachine.getState().kind !== 'Loading') {
          return;
        }
        stateMachine.dispatch({
          type: 'LOAD_SUCCEEDED',
          fingerprint: fileFingerprint,
        });
      })
      .catch((error: unknown) => {
        if (activeGeneration !== selectionGeneration) {
          return;
        }
        if (stateMachine.getState().kind !== 'Loading') {
          return;
        }
        const message =
          error instanceof Error
            ? `Failed to compute file fingerprint: ${error.message}`
            : 'Failed to compute file fingerprint.';
        stateMachine.dispatch({
          type: 'LOAD_FAILED',
          message,
        });
      });
  };

  const fileHandleStore = new FileHandleStore({
    isSupported: () => capabilities.showOpenFilePicker,
  });
  const idbCache = new IdbCache({
    version: DEFAULT_IDB_CACHE_VERSION,
  });
  const ghostStore = new GhostStore();

  const applyPreferencesLive = (prefs: typeof DEFAULT_USER_PREFERENCES): void => {
    suppressAudioPrefSync = true;
    try {
      audioMixer.setMasterVolume(prefs.audioMasterVolume);
      audioMixer.setSfxVolume(prefs.audioSfxVolume);
      audioMixer.setMusicVolume(prefs.audioMusicVolume);
      audioMixer.setMuted(prefs.audioMuted);
    } finally {
      suppressAudioPrefSync = false;
    }
    inputManager.setBindings(prefs.keyBindings);
    inputManager.releaseAll();
    for (const sessionRef of [carViewerSession, trackViewerSession, driveSession]) {
      if (sessionRef !== null) {
        sessionRef.setRenderMode(prefs.renderMode);
        sessionRef.setPs1Resolution(prefs.ps1Width, prefs.ps1Height);
        sessionRef.setPs1Dithering(prefs.ps1Dithering);
        sessionRef.setCrtFilterEnabled(prefs.crtFilterEnabled);
        sessionRef.setHdAspectMode(prefs.hdAspectMode);
        sessionRef.setHdQualitySettings(prefs.hdQuality);
      }
    }
    if (driveSession !== null) {
      driveSession.setTransmissionMode(prefs.transmissionMode);
      driveSession.setAbsEnabled(prefs.absEnabled);
      driveSession.setGhostEnabled(prefs.ghostEnabled);
    }
    driveHandle?.syncPreferences(prefs);
    keyBindingsModal.syncBindings(prefs.keyBindings);
  };

  const resetPreferencesOnly = (): void => {
    const defaults = localStore.resetPreferencesToDefaults();
    applyPreferencesLive(defaults);
  };

  const resetLoadedArchive = (): void => {
    selectionGeneration += 1;
    closeVolSession();
    archivePanel?.clear();
    screen.setAppViewMode('loader');
    stateMachine.dispatch({ type: 'RESET' });
  };

  const screen = mountFileLoaderScreen({
    container: root,
    stateMachine,
    capabilities,
    onFileSelected: openFile,
    onReset: resetLoadedArchive,
    onSwitchToViewer(): void {
      setActiveMode('viewer');
    },
    onSwitchToTracks(): void {
      setActiveMode('tracks');
    },
    onSwitchToDrive(): void {
      setActiveMode('drive');
    },
    onOpenKeyBindings(): void {
      keyBindingsModal.open('race');
    },
    onOpenLegalHelp(): void {
      legalHelpModal.open();
    },
    onResetSettings: resetPreferencesOnly,
    async onClearData(): Promise<void> {
      await Promise.all([idbCache.clear(), fileHandleStore.clearHandle(), ghostStore.clear()]);
      await driveSession?.loadGhostRecording(null);
      localStore.clearAll();
      applyPreferencesLive(DEFAULT_USER_PREFERENCES);
      driveHandle?.refreshTrackRecords();
      screen.setRememberedFile(null);
    },
    async onPickFileWithHandle(): Promise<boolean> {
      try {
        const picked = await pickVolFileWithHandle(window);
        if (picked.status === 'unsupported') {
          return false;
        }
        if (picked.status === 'cancelled') {
          return true;
        }
        try {
          const saved = await fileHandleStore.saveHandle(picked.handle);
          if (saved) {
            screen.setRememberedFile({ name: picked.handle.name });
          }
        } catch {
          // Storage may be unavailable (e.g. restricted private mode); continue opening the file cleanly.
        }
        openFile(picked.file);
        return true;
      } catch {
        return false;
      }
    },
    async onReopenRememberedFile(): Promise<void> {
      try {
        const result = await fileHandleStore.reopenStoredFile({ requestPermission: true });
        switch (result.status) {
          case 'opened':
            screen.setRememberedFile({ name: result.handle.name });
            openFile(result.file);
            break;
          case 'denied':
            screen.setRememberedFile({
              name: result.handle.name,
              note: 'Permission to reopen file was denied — select the file manually.',
            });
            break;
          case 'prompt':
            screen.setRememberedFile({
              name: result.handle.name,
              note: 'Browser permission is required to read the file.',
            });
            break;
          case 'error':
            screen.setRememberedFile({
              name: result.handle.name,
              note: 'Failed to reopen remembered file — please select it again.',
            });
            break;
          case 'empty':
          case 'unsupported':
            screen.setRememberedFile(null);
            break;
        }
      } catch {
        screen.setRememberedFile(null);
      }
    },
  });

  archivePanel = mountArchivePanel({
    container: screen.archiveContainer,
    onVisibilityChange(_visible: boolean, state): void {
      screen.setWide(state === 'ready');
    },
    onChooseAnotherFile: resetLoadedArchive,
    onOpenLegalHelp(): void {
      legalHelpModal.open();
    },
  });

  if (capabilities.showOpenFilePicker) {
    void fileHandleStore
      .loadHandle()
      .then((handle) => {
        if (handle !== null) {
          screen.setRememberedFile({ name: handle.name });
        }
      })
      .catch(() => {
        // Ignore IndexedDB unavailability silently so browsers without storage emit zero console errors.
      });
  }

  window.addEventListener('hashchange', () => {
    if (
      (hasActiveViewer || hasActiveTrackViewer || hasActiveDrive) &&
      parseHexHash(window.location.hash) !== null
    ) {
      setActiveMode('inspector');
    }
  });

  const domInputBridge = attachDomInputBridge({
    inputManager,
    canvas,
  });

  let keyBindingsOpen = false;
  let legalHelpOpen = false;

  const syncModalInputSuspension = (): void => {
    const anyModalOpen = keyBindingsOpen || legalHelpOpen;
    domInputBridge.setSuspended(anyModalOpen);
    if (!anyModalOpen && (hasActiveViewer || hasActiveTrackViewer || hasActiveDrive)) {
      const viewMode = root.dataset['viewMode'];
      if (viewMode === 'viewer' || viewMode === 'tracks' || viewMode === 'drive') {
        canvas.focus({ preventScroll: true });
      }
    }
  };

  const keyBindingsModal = mountKeyBindingsModal({
    container: root,
    inputManager,
    localStore,
    onOpenChange(isOpen: boolean): void {
      keyBindingsOpen = isOpen;
      syncModalInputSuspension();
    },
  });

  const legalHelpModal = mountLegalHelpModal({
    container: root,
    onOpenChange(isOpen: boolean): void {
      legalHelpOpen = isOpen;
      syncModalInputSuspension();
    },
  });
  startInputUpdateLoop(
    inputManager,
    () => driveSession?.getSnapshot().running === true,
    () => {
      audioMixer.unlockFromUserGesture();
      audioMixer.toggleMuted();
    },
  );

  if (typeof Worker === 'undefined') {
    return;
  }

  const worker = createHealthWorker();
  worker.addEventListener('message', (event: MessageEvent<HealthPongMessage>) => {
    if (event.data.type === 'pong') {
      root.dataset['worker'] = 'ready';
      worker.terminate();
    }
  });
  const ping: HealthPingMessage = { type: 'ping' };
  worker.postMessage(ping);
}

initApp();
