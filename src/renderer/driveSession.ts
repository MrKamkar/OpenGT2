import type { AssetRepository, AssetRepositoryCacheStats } from '../assets';
import {
  type AudioMixer,
  EngineAudio,
  VehicleSfx,
  type VehicleSfxToneAuditionResult,
} from '../audio';
import type { GamepadProvider, InputManager } from '../core/input';
import type { SerializedInstBank } from '../formats/audio';
import type { CarModel } from '../formats/car';
import type { CarCatalogEntry } from '../formats/gtdb';
import type { IndexedImage } from '../formats/ps1';
import {
  COLLISION_SURFACE_GROUND,
  type TrackModel,
  type TrackSegmentInfo,
} from '../formats/track';
import {
  DEFAULT_RACE_COUNTDOWN_SECONDS,
  DEFAULT_RACE_TARGET_LAPS,
  LapTracker,
  type RaceCountdownCue,
  type RacePhase,
  RaceStandings,
  RaceStateMachine,
  resolveTrackCourse,
} from '../game';
import type { VolReaderEngineAudioResult } from '../workers/volReaderProtocol';
import {
  type CarPhysicsSpec,
  CollisionIndex,
  DriveControlAdapter,
  FIXED_DT,
  type PhysicsVec3,
  type TransmissionMode,
  VEC3_FORWARD,
  type VehicleControls,
  type VehiclePose,
  VehicleSimulation,
  buildCarPhysicsSpec,
  quatRotateVec3,
} from '../physics';
import type { RenderMode } from './carRenderer';
import type {
  CarViewerCanvasInputTarget,
  CarViewerGlContextLike,
  CarViewerPixelSample,
  CarViewerPointerEventLike,
  CarViewerRafScheduler,
  CarViewerWheelEventLike,
} from './carViewerSession';
import { ChaseCamera, type ChaseCameraPresetId } from './chaseCamera';
import { FreeCamera } from './freecam';
import {
  DriveRenderer,
  type DriveRendererOptions,
  type DriveRenderStats,
  EMPTY_DRIVE_RENDER_STATS,
  type WebGL2DriveRendererContext,
} from './driveRenderer';
import { DEFAULT_PS1_DISPLAY_ASPECT, DEFAULT_PS1_HEIGHT, DEFAULT_PS1_WIDTH } from './ps1Math';
import {
  EMPTY_GPU_RESOURCE_COUNTS,
  GL_NO_ERROR_CODE,
  type GlErrorStatus,
  type GpuResourceCounts,
} from './types';
import { type DriveWheelRenderTuple, hasCdpWheelPalette } from './wheelMesh';

export type DriveSessionMode = 'free-drive' | 'race';

export interface DriveRaceTelemetry {
  readonly sessionMode: DriveSessionMode;
  readonly phase: RacePhase;
  readonly targetLaps: number;
  readonly countdownStep: number | null;
  readonly countdownCue: RaceCountdownCue;
  readonly countdownRemainingSec: number;
  readonly controlsLocked: boolean;
  readonly launchLocked: boolean;
  readonly raceElapsedSec: number;
  readonly finishTimeSec: number | null;
  readonly currentLap: number;
  readonly completedLaps: number;
  readonly currentLapTimeSec: number;
  readonly lastLapTimeSec: number | null;
  readonly bestLapTimeSec: number | null;
  readonly lapTimesSec: readonly number[];
  readonly clearedCheckpoints: number;
  readonly requiredCheckpoints: number;
  readonly currentLapInvalid: boolean;
  readonly shortcutCount: number;
  readonly wrongWay: boolean;
  readonly position: number;
  readonly totalRacers: number;
  readonly lapProgressMeters: number;
  readonly totalProgressMeters: number;
  readonly trackLengthMeters: number;
}

export interface DriveSpawnPose {
  readonly position: PhysicsVec3;
  readonly yawRad: number;
}

export interface DriveTelemetrySnapshot {
  readonly speedKph: number;
  readonly speedMps: number;
  readonly forwardSpeedMps: number;
  readonly gear: number;
  readonly engineRpm: number;
  readonly idleRpm: number;
  readonly redlineRpm: number;
  readonly elapsedSeconds: number;
  readonly groundedWheels: number;
  readonly maxSlipRatio: number;
  readonly maxSlipAngleDeg: number;
  readonly wallCollisionCount: number;
  readonly cameraPreset: ChaseCameraPresetId;
  readonly debugFreeCamActive: boolean;
  readonly transmissionMode: TransmissionMode;
  readonly absEnabled: boolean;
  readonly paused: boolean;
  readonly muted: boolean;
  readonly gamepadConnected: boolean;
  readonly pose: VehiclePose;
  readonly race: DriveRaceTelemetry;
}

export interface DriveDebugStats {
  readonly fps: number;
  readonly renderStats: DriveRenderStats;
  readonly gpuResources: GpuResourceCounts;
  readonly audioActiveNodes: number;
  readonly glError: GlErrorStatus;
  readonly glErrorCount: number;
  readonly carCacheStats: AssetRepositoryCacheStats;
  readonly trackCacheStats: AssetRepositoryCacheStats;
}

export interface DriveSessionSnapshot {
  readonly carId: number | null;
  readonly bodyCode: string | null;
  readonly trackStem: string | null;
  readonly colorSlotIndex: number;
  readonly renderMode: RenderMode;
  readonly ps1Width: number;
  readonly ps1Height: number;
  readonly ps1Dithering: boolean;
  readonly ps1VertexSnap: boolean;
  readonly ps1AffineMapping: boolean;
  readonly wireframe: boolean;
  readonly transmissionMode: TransmissionMode;
  readonly absEnabled: boolean;
  readonly sessionMode: DriveSessionMode;
  readonly racePhase: RacePhase;
  readonly targetLaps: number;
  readonly cameraPreset: ChaseCameraPresetId;
  readonly debugFreeCamActive: boolean;
  readonly paused: boolean;
  readonly muted: boolean;
  readonly loading: boolean;
  readonly loadProgress: number;
  readonly loadStageLabel: string | null;
  readonly errorMessage: string | null;
  readonly ready: boolean;
  readonly activeCarModel: CarModel | null;
  readonly activeTrackModel: TrackModel | null;
  readonly activePhysicsSpec: CarPhysicsSpec | null;
  readonly contextLost: boolean;
  readonly restoredCount: number;
  readonly running: boolean;
  readonly disposed: boolean;
}

export interface DriveSessionOptions {
  readonly glContext: CarViewerGlContextLike;
  readonly gl?: WebGL2DriveRendererContext;
  readonly canvas?: CarViewerCanvasInputTarget;
  readonly debugMode?: boolean;
  readonly inputManager: InputManager;
  readonly assetRepository: AssetRepository;
  readonly audioMixer?: AudioMixer;
  /**
   * When `true`, `main.ts` owns global `KeyM` mute toggling across all contexts so `DriveSession`
   * does not double-toggle mute on the same keypress.
   */
  readonly externalMuteControl?: boolean;
  readonly gamepadProvider?: GamepadProvider;
  readonly initialMode?: RenderMode;
  readonly initialSessionMode?: DriveSessionMode;
  readonly targetLaps?: number;
  readonly countdownSeconds?: number;
  readonly rendererFactory?: (
    gl: WebGL2DriveRendererContext,
    options: DriveRendererOptions,
  ) => DriveRenderer;
  readonly raf?: CarViewerRafScheduler;
  readonly now?: () => number;
  readonly onStateChange?: (snapshot: DriveSessionSnapshot) => void;
  readonly onTelemetryUpdate?: (telemetry: DriveTelemetrySnapshot) => void;
  readonly onStatsUpdate?: (stats: DriveDebugStats) => void;
}

const MAX_FRAME_DT_SECONDS = 0.1;
const FPS_WINDOW_MS = 250;
const RAD_TO_DEG = 180 / Math.PI;

interface WebGL2ReadPixelsContext {
  readonly RGBA: number;
  readonly UNSIGNED_BYTE: number;
  readonly FRAMEBUFFER: number;
  bindFramebuffer?(target: number, framebuffer: WebGLFramebuffer | null): void;
  readPixels?(
    x: number,
    y: number,
    width: number,
    height: number,
    format: number,
    type: number,
    pixels: ArrayBufferView,
  ): void;
}

function defaultRafScheduler(): CarViewerRafScheduler {
  if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
    return {
      request: (cb) => requestAnimationFrame(cb),
      cancel: (id) => cancelAnimationFrame(id),
    };
  }
  return {
    request: (cb) => Number(setTimeout(() => cb(Date.now()), 16)),
    cancel: (id) => clearTimeout(id),
  };
}

function defaultNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function computeSegmentGroundPoint(
  track: TrackModel,
  segment: TrackSegmentInfo,
): PhysicsVec3 {
  if (track.collision !== undefined) {
    const colSeg = track.collision.segments[segment.segmentIndex];
    if (colSeg !== undefined && colSeg.triangleCount > 0) {
      let sx = 0;
      let sy = 0;
      let sz = 0;
      let count = 0;
      const endTri = colSeg.triangleStart + colSeg.triangleCount;
      for (let ti = colSeg.triangleStart; ti < endTri; ti += 1) {
        if (track.collision.surfaceTypes[ti] !== COLLISION_SURFACE_GROUND) {
          continue;
        }
        const base = ti * 9;
        sx +=
          ((track.collision.vertices[base] ?? 0) +
            (track.collision.vertices[base + 3] ?? 0) +
            (track.collision.vertices[base + 6] ?? 0)) /
          3;
        sy +=
          ((track.collision.vertices[base + 1] ?? 0) +
            (track.collision.vertices[base + 4] ?? 0) +
            (track.collision.vertices[base + 7] ?? 0)) /
          3;
        sz +=
          ((track.collision.vertices[base + 2] ?? 0) +
            (track.collision.vertices[base + 5] ?? 0) +
            (track.collision.vertices[base + 8] ?? 0)) /
          3;
        count += 1;
      }
      if (count > 0) {
        return { x: sx / count, y: sy / count, z: sz / count };
      }
    }
  }
  return {
    x: (segment.bounds.min.x + segment.bounds.max.x) * 0.5,
    y: segment.bounds.min.y,
    z: (segment.bounds.min.z + segment.bounds.max.z) * 0.5,
  };
}

/**
 * Deterministically finds a grounded spawn pose on `track` using `startGrid[0]` if available
 * or a downward ground raycast onto the first renderable segment aimed toward `nextSegment` (`M9.9`).
 */
export function findTrackSpawnPose(
  track: TrackModel,
  collisionIndex: CollisionIndex,
  comHeightMeters: number,
): DriveSpawnPose {
  const gridPose = track.startGrid[0];
  if (gridPose !== undefined) {
    const horizLen = Math.hypot(gridPose.forward.x, gridPose.forward.z);
    const fx = horizLen > 1e-4 ? gridPose.forward.x / horizLen : 0;
    const fz = horizLen > 1e-4 ? gridPose.forward.z / horizLen : -1;
    const hit = collisionIndex.raycastWheelDown(
      { x: gridPose.position.x, y: gridPose.position.y + 4, z: gridPose.position.z },
      { x: 0, y: -1, z: 0 },
      24,
    );
    const baseY = hit !== null ? hit.point.y : gridPose.position.y;
    return {
      position: { x: gridPose.position.x, y: baseY + comHeightMeters + 0.05, z: gridPose.position.z },
      yawRad: Math.atan2(-fx, -fz),
    };
  }

  for (let i = 0; i < track.segments.length; i += 1) {
    const seg = track.segments[i]!;
    if (seg.primaryPartCount === 0) {
      continue;
    }

    const origin = computeSegmentGroundPoint(track, seg);
    const spanY = Math.max(10, seg.bounds.max.y - seg.bounds.min.y + 12);
    const hit = collisionIndex.raycastWheelDown(
      { x: origin.x, y: seg.bounds.max.y + 4, z: origin.z },
      { x: 0, y: -1, z: 0 },
      spanY + 12,
    );
    if (hit === null || hit.normal.y < 0.7) {
      continue;
    }

    let nextSeg = track.segments[seg.nextSegment];
    if (nextSeg === undefined || nextSeg.segmentIndex === seg.segmentIndex || nextSeg.primaryPartCount === 0) {
      const nextIdx = track.segments.length > 1 ? (i + 1) % track.segments.length : i;
      nextSeg = track.segments[nextIdx];
    }

    let fx = 0;
    let fz = -1;
    if (nextSeg !== undefined && nextSeg.segmentIndex !== seg.segmentIndex) {
      const nextPt = computeSegmentGroundPoint(track, nextSeg);
      const dx = nextPt.x - origin.x;
      const dz = nextPt.z - origin.z;
      const len = Math.hypot(dx, dz);
      if (len > 1e-3) {
        fx = dx / len;
        fz = dz / len;
      }
    }

    return {
      position: { x: hit.point.x, y: hit.point.y + comHeightMeters + 0.05, z: hit.point.z },
      yawRad: Math.atan2(-fx, -fz),
    };
  }

  const cx = (track.bounds.min.x + track.bounds.max.x) * 0.5;
  const cz = (track.bounds.min.z + track.bounds.max.z) * 0.5;
  const fallbackHit = collisionIndex.raycastWheelDown(
    { x: cx, y: track.bounds.max.y + 8, z: cz },
    { x: 0, y: -1, z: 0 },
    Math.max(24, track.bounds.max.y - track.bounds.min.y + 24),
  );
  return {
    position: {
      x: cx,
      y: (fallbackHit !== null ? fallbackHit.point.y : track.bounds.min.y) + comHeightMeters + 0.05,
      z: cz,
    },
    yawRad: 0,
  };
}

/**
 * Coordinates combined Track + Car Drive Mode (`M9.9`):
 * `DriveControlAdapter` (`race` context + optional Gamepad), fixed-120 Hz `VehicleSimulation`,
 * damped `ChaseCamera`, combined `DriveRenderer` (HD + PS1), HUD telemetry, and
 * isolated `webglcontextlost`/`restored` recovery from `AssetRepository` cache.
 */
export class DriveSession {
  private readonly glContext: CarViewerGlContextLike;
  private readonly gl: WebGL2DriveRendererContext;
  private readonly canvas: CarViewerCanvasInputTarget | undefined;
  private readonly debugMode: boolean;
  private readonly inputManager: InputManager;
  private readonly assetRepository: AssetRepository;
  private readonly audioMixer: AudioMixer | undefined;
  private readonly externalMuteControl: boolean;
  private readonly controlsAdapter: DriveControlAdapter;
  private readonly rendererFactory: (
    gl: WebGL2DriveRendererContext,
    options: DriveRendererOptions,
  ) => DriveRenderer;
  private readonly raf: CarViewerRafScheduler;
  private readonly now: () => number;
  private readonly onStateChange: ((snapshot: DriveSessionSnapshot) => void) | undefined;
  private readonly onTelemetryUpdate: ((telemetry: DriveTelemetrySnapshot) => void) | undefined;
  private readonly onStatsUpdate: ((stats: DriveDebugStats) => void) | undefined;

  public readonly camera = new ChaseCamera();
  public readonly freeCamera = new FreeCamera({ moveSpeedMps: 20 });

  private renderer: DriveRenderer | null = null;
  private carEntry: CarCatalogEntry | null = null;
  private bodyCode: string | null = null;
  private trackStem: string | null = null;
  private activeCarModel: CarModel | null = null;
  private activeWheelFallbackTexture: IndexedImage | null = null;
  private activeTrackModel: TrackModel | null = null;
  private activePhysicsSpec: CarPhysicsSpec | null = null;
  private collisionIndex: CollisionIndex | null = null;
  private simulation: VehicleSimulation | null = null;
  private spawnPose: DriveSpawnPose = { position: { x: 0, y: 0.5, z: 0 }, yawRad: 0 };
  private engineAudio: EngineAudio | null = null;
  private vehicleSfx: VehicleSfx | null = null;
  private pendingEngineAudioBundle: VolReaderEngineAudioResult | null = null;
  private pendingRaceSfxBank: SerializedInstBank | null = null;
  private activeCarIsTurbo = false;
  private prevWallCollisionCount = 0;
  private prevLinearVelocity: PhysicsVec3 = { x: 0, y: 0, z: 0 };
  private prevAudioGear = 1;
  private unsubscribeAudioUnlock: (() => void) | null = null;
  private unsubscribeAudioMixer: (() => void) | null = null;

  private colorSlotIndex = 0;
  private renderMode: RenderMode;
  private ps1Width = DEFAULT_PS1_WIDTH;
  private ps1Height = DEFAULT_PS1_HEIGHT;
  private ps1Dithering = true;
  private ps1VertexSnap = true;
  private ps1AffineMapping = true;
  private wireframe = false;
  private transmissionMode: TransmissionMode = 'auto';
  private absEnabled = true;
  private sessionMode: DriveSessionMode;
  private targetLaps: number;
  private countdownSeconds: number;
  private readonly raceStateMachine: RaceStateMachine;
  private lapTracker: LapTracker | null = null;
  private raceStandings: RaceStandings | null = null;
  private paused = false;
  private muted = false;
  private gamepadConnected = false;
  private elapsedSeconds = 0;

  private loading = false;
  private loadProgress = 0;
  private loadStageLabel: string | null = null;
  private errorMessage: string | null = null;
  private contextLost = false;
  private restoredCount = 0;
  private running = false;
  private pausedByContextLoss = false;
  private disposed = false;

  private loadGeneration = 0;
  private activeLoadAbort: AbortController | null = null;
  private rafId: number | null = null;
  private lastTickMs: number | null = null;
  private fpsWindowStartMs = 0;
  private fpsFrameCount = 0;
  private currentFps = 0;
  private lastRenderStats: DriveRenderStats = EMPTY_DRIVE_RENDER_STATS;
  private lastGlError: GlErrorStatus = {
    code: GL_NO_ERROR_CODE,
    name: 'NO_ERROR',
    hasError: false,
  };
  private glErrorCount = 0;
  private readonly removeContextListener: (() => void) | null = null;
  private debugFreeCamActive = false;
  private prevDebugFreeCamKeyDown = false;
  private readonly activePointers = new Map<number, { x: number; y: number }>();

  private readonly handlePointerDown = (event: CarViewerPointerEventLike): void => {
    if (this.disposed || !this.running || !this.debugFreeCamActive) {
      return;
    }
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return;
    }
    this.activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  };

  private readonly handlePointerMove = (event: CarViewerPointerEventLike): void => {
    if (this.disposed || !this.running || !this.debugFreeCamActive) {
      return;
    }
    const prev = this.activePointers.get(event.pointerId);
    if (prev === undefined) {
      return;
    }
    if (this.activePointers.size === 1) {
      const dx = event.clientX - prev.x;
      const dy = event.clientY - prev.y;
      prev.x = event.clientX;
      prev.y = event.clientY;
      const viewportHeight = Math.max(1, this.glContext.getSize().height);
      this.freeCamera.lookByPixels(dx, dy, viewportHeight);
    }
  };

  private readonly handlePointerUp = (event: CarViewerPointerEventLike): void => {
    this.activePointers.delete(event.pointerId);
  };

  private readonly handleWheel = (event: CarViewerWheelEventLike): void => {
    if (this.disposed || !this.running || !this.debugFreeCamActive) {
      return;
    }
    event.preventDefault();
    this.freeCamera.adjustSpeedByWheel(event.deltaY);
  };

  public constructor(options: DriveSessionOptions) {
    this.glContext = options.glContext;
    this.gl = options.gl ?? (options.glContext.gl as unknown as WebGL2DriveRendererContext);
    this.canvas = options.canvas;
    this.debugMode = options.debugMode === true;
    this.inputManager = options.inputManager;
    this.assetRepository = options.assetRepository;
    this.audioMixer = options.audioMixer;
    this.externalMuteControl = options.externalMuteControl === true;
    this.muted = options.audioMixer?.isMuted() ?? false;
    this.controlsAdapter = new DriveControlAdapter({
      inputManager: options.inputManager,
      ...(options.gamepadProvider !== undefined ? { gamepadProvider: options.gamepadProvider } : {}),
    });
    this.renderMode = options.initialMode ?? 'hd';
    this.sessionMode = options.initialSessionMode ?? 'free-drive';
    this.targetLaps = options.targetLaps ?? DEFAULT_RACE_TARGET_LAPS;
    this.countdownSeconds = options.countdownSeconds ?? DEFAULT_RACE_COUNTDOWN_SECONDS;
    this.raceStateMachine = new RaceStateMachine({
      targetLaps: this.targetLaps,
      countdownSeconds: this.countdownSeconds,
    });
    this.rendererFactory =
      options.rendererFactory ?? ((gl, rendererOpts) => new DriveRenderer(gl, rendererOpts));
    this.raf = options.raf ?? defaultRafScheduler();
    this.now = options.now ?? defaultNow;
    this.onStateChange = options.onStateChange;
    this.onTelemetryUpdate = options.onTelemetryUpdate;
    this.onStatsUpdate = options.onStatsUpdate;
    this.contextLost = this.glContext.isContextLost();

    if (this.canvas !== undefined) {
      this.canvas.addEventListener('pointerdown', this.handlePointerDown);
      this.canvas.addEventListener('pointermove', this.handlePointerMove);
      this.canvas.addEventListener('pointerup', this.handlePointerUp);
      this.canvas.addEventListener('pointercancel', this.handlePointerUp);
      this.canvas.addEventListener('wheel', this.handleWheel, { passive: false });
    }

    if (typeof this.glContext.addContextListener === 'function') {
      this.removeContextListener = this.glContext.addContextListener({
        onContextLost: () => this.handleContextLost(),
        onContextRestored: () => this.handleContextRestored(),
      });
    }

    if (this.audioMixer !== undefined) {
      this.unsubscribeAudioUnlock = this.audioMixer.onUnlocked(() => {
        this.ensureAudioAttached();
      });
      this.unsubscribeAudioMixer = this.audioMixer.subscribe((mixSnap) => {
        if (this.disposed || this.muted === mixSnap.muted) {
          return;
        }
        this.muted = mixSnap.muted;
        this.emitStateChange();
        this.emitTelemetry();
      });
    }
  }

  public start(): void {
    if (this.disposed) {
      return;
    }
    if (this.contextLost) {
      this.pausedByContextLoss = true;
      return;
    }
    if (this.running) {
      return;
    }
    this.running = true;
    this.controlsAdapter.resetLatches();
    this.lastTickMs = null;
    this.fpsWindowStartMs = this.now();
    this.fpsFrameCount = 0;
    this.scheduleNextFrame();
    this.emitStateChange();
    this.emitTelemetry();
  }

  public pause(): void {
    this.pausedByContextLoss = false;
    this.silenceAudio();
    if (this.debugFreeCamActive) {
      this.debugFreeCamActive = false;
      this.activePointers.clear();
      this.inputManager.releaseAll();
      this.controlsAdapter.resetLatches();
      this.inputManager.setContext('race');
    }
    this.prevDebugFreeCamKeyDown = false;
    if (!this.running) {
      return;
    }
    this.running = false;
    this.controlsAdapter.resetLatches();
    if (this.rafId !== null) {
      this.raf.cancel(this.rafId);
      this.rafId = null;
    }
    this.lastTickMs = null;
    this.emitStateChange();
  }

  public setPaused(paused: boolean): void {
    if (this.disposed || this.paused === paused) {
      return;
    }
    this.paused = paused;
    this.inputManager.releaseAll();
    this.lastTickMs = null;
    if (paused) {
      this.silenceAudio();
      this.renderCurrentFrame();
    }
    this.emitStateChange();
    this.emitTelemetry();
  }

  public togglePaused(): void {
    this.setPaused(!this.paused);
  }

  public setMuted(muted: boolean): void {
    if (this.disposed) {
      return;
    }
    if (this.audioMixer !== undefined) {
      this.audioMixer.setMuted(muted);
      // Subscriber synchronizes this.muted and emits state/telemetry; return if already synced.
      if (this.muted === muted) {
        return;
      }
    }
    if (this.muted === muted) {
      return;
    }
    this.muted = muted;
    this.emitStateChange();
    this.emitTelemetry();
  }

  public setTransmissionMode(mode: TransmissionMode): void {
    if (this.disposed || this.transmissionMode === mode) {
      return;
    }
    this.transmissionMode = mode;
    this.simulation?.setTransmissionMode(mode);
    this.emitStateChange();
    this.emitTelemetry();
  }

  public setAbsEnabled(enabled: boolean): void {
    if (this.disposed || this.absEnabled === enabled) {
      return;
    }
    this.absEnabled = enabled;
    this.simulation?.setAbsEnabled(enabled);
    this.emitStateChange();
    this.emitTelemetry();
  }

  public cycleCamera(): ChaseCameraPresetId {
    const preset = this.camera.cyclePreset();
    if (this.simulation !== null) {
      this.camera.snapToPose(this.simulation.getPose());
    }
    this.renderCurrentFrame();
    this.emitStateChange();
    this.emitTelemetry();
    return preset;
  }

  /**
   * Toggles spectator `FreeCamera` inspection mode in Drive Mode (active ONLY when `debugMode === true`).
   * Releases held inputs and latches cleanly across `'race' <-> 'freecam'` while freezing physics.
   */
  public setDebugFreeCam(enabled: boolean): void {
    if (!this.debugMode || this.disposed || this.debugFreeCamActive === enabled) {
      return;
    }
    this.activePointers.clear();
    this.inputManager.releaseAll();
    this.controlsAdapter.resetLatches();

    if (enabled) {
      this.silenceAudio();
      const eye = this.camera.getPosition();
      const target = this.camera.getTarget();
      const dx = target[0] - eye[0];
      const dy = target[1] - eye[1];
      const dz = target[2] - eye[2];
      const len = Math.hypot(dx, dy, dz);
      const yaw = len > 1e-6 ? Math.atan2(-dx, -dz) : 0;
      const pitch =
        len > 1e-6 ? Math.asin(Math.max(-1, Math.min(1, dy / len))) : 0;
      this.freeCamera.setPose(eye, yaw, pitch);
      this.inputManager.setContext('freecam');
      this.debugFreeCamActive = true;
    } else {
      this.inputManager.setContext('race');
      this.debugFreeCamActive = false;
    }

    this.renderCurrentFrame();
    this.emitStateChange();
    this.emitTelemetry();
  }

  public toggleDebugFreeCam(): void {
    this.setDebugFreeCam(!this.debugFreeCamActive);
  }

  public resetCar(): void {
    if (this.disposed || this.simulation === null) {
      return;
    }
    this.simulation.reset(this.spawnPose.position, this.spawnPose.yawRad);
    this.elapsedSeconds = 0;
    this.prevWallCollisionCount = 0;
    this.prevLinearVelocity = { x: 0, y: 0, z: 0 };
    this.prevAudioGear = this.simulation.getSnapshot().gear;
    this.resetRaceTrackers(this.spawnPose.position, this.sessionMode === 'race');
    this.inputManager.releaseAll();
    this.camera.snapToPose(this.simulation.getPose());
    this.renderCurrentFrame();
    this.emitStateChange();
    this.emitTelemetry();
  }

  public getSessionMode(): DriveSessionMode {
    return this.sessionMode;
  }

  /**
   * Switches between `'free-drive'` (immediate driving with live lap/best timing) and
   * `'race'` (timed multi-lap race with `Grid -> Countdown -> Racing -> Finished`).
   */
  public setSessionMode(mode: DriveSessionMode): void {
    if (this.disposed || this.sessionMode === mode) {
      return;
    }
    this.sessionMode = mode;
    if (this.simulation !== null) {
      this.simulation.reset(this.spawnPose.position, this.spawnPose.yawRad);
      this.elapsedSeconds = 0;
      this.prevWallCollisionCount = 0;
      this.prevLinearVelocity = { x: 0, y: 0, z: 0 };
      this.prevAudioGear = this.simulation.getSnapshot().gear;
      this.inputManager.releaseAll();
      this.camera.snapToPose(this.simulation.getPose());
      this.initRaceTrackersForTrack(this.activeTrackModel, this.spawnPose.position, mode === 'race');
      this.renderCurrentFrame();
    } else {
      this.raceStateMachine.reset({
        targetLaps: this.targetLaps,
        countdownSeconds: this.countdownSeconds,
      });
    }
    this.emitStateChange();
    this.emitTelemetry();
  }

  /**
   * Enters `'race'` mode, resets the vehicle to the start grid, and starts (or holds in `grid`
   * when `autoStartCountdown === false`) a timed race with the specified lap/countdown config.
   */
  public startRace(options?: {
    readonly targetLaps?: number;
    readonly countdownSeconds?: number;
    readonly autoStartCountdown?: boolean;
  }): void {
    if (this.disposed) {
      return;
    }
    if (options?.targetLaps !== undefined) {
      this.targetLaps = options.targetLaps;
    }
    if (options?.countdownSeconds !== undefined) {
      this.countdownSeconds = options.countdownSeconds;
    }
    this.sessionMode = 'race';
    const autoStart = options?.autoStartCountdown !== false;

    if (this.simulation !== null) {
      this.simulation.reset(this.spawnPose.position, this.spawnPose.yawRad);
      this.elapsedSeconds = 0;
      this.prevWallCollisionCount = 0;
      this.prevLinearVelocity = { x: 0, y: 0, z: 0 };
      this.prevAudioGear = this.simulation.getSnapshot().gear;
      this.inputManager.releaseAll();
      this.camera.snapToPose(this.simulation.getPose());
      this.initRaceTrackersForTrack(this.activeTrackModel, this.spawnPose.position, autoStart);
      this.renderCurrentFrame();
    } else {
      this.raceStateMachine.reset({
        targetLaps: this.targetLaps,
        countdownSeconds: this.countdownSeconds,
      });
      if (autoStart) {
        this.raceStateMachine.startCountdown();
      }
    }
    this.emitStateChange();
    this.emitTelemetry();
  }

  /**
   * Triggers `Grid -> Countdown` transition when in `'race'` mode and currently waiting on the grid.
   */
  public beginRaceCountdown(): void {
    if (this.disposed || this.sessionMode !== 'race') {
      return;
    }
    const events = this.raceStateMachine.startCountdown();
    if (events.length > 0) {
      this.emitStateChange();
      this.emitTelemetry();
    }
  }

  public setRenderMode(mode: RenderMode): void {
    if (this.disposed || this.renderMode === mode) {
      return;
    }
    this.renderMode = mode;
    this.renderer?.setMode(mode);
    this.renderCurrentFrame();
    this.emitStateChange();
    this.emitDebugStats();
  }

  public setPs1Resolution(width: number, height: number): void {
    if (this.disposed) {
      return;
    }
    this.ps1Width = width;
    this.ps1Height = height;
    this.renderer?.setPs1InternalResolution(width, height);
    this.renderCurrentFrame();
    this.emitStateChange();
    this.emitDebugStats();
  }

  public setPs1Dithering(enabled: boolean): void {
    if (this.disposed || this.ps1Dithering === enabled) {
      return;
    }
    this.ps1Dithering = enabled;
    this.emitStateChange();
  }

  public setPs1VertexSnap(enabled: boolean): void {
    if (this.disposed || this.ps1VertexSnap === enabled) {
      return;
    }
    this.ps1VertexSnap = enabled;
    this.emitStateChange();
  }

  public setPs1AffineMapping(enabled: boolean): void {
    if (this.disposed || this.ps1AffineMapping === enabled) {
      return;
    }
    this.ps1AffineMapping = enabled;
    this.emitStateChange();
  }

  public setWireframe(enabled: boolean): void {
    if (this.disposed || this.wireframe === enabled) {
      return;
    }
    this.wireframe = enabled;
    this.emitStateChange();
  }

  public setPaintSlot(slotIndex: number): void {
    if (this.disposed || this.colorSlotIndex === slotIndex) {
      return;
    }
    this.colorSlotIndex = slotIndex;
    this.renderer?.setPaintSlot(slotIndex);
    this.emitStateChange();
  }

  /**
   * Loads the selected car + track pair via `AssetRepository` (`includeCollision: true`),
   * constructs `CarPhysicsSpec` and `CollisionIndex`, spawns `VehicleSimulation`, and
   * snaps `ChaseCamera` cleanly behind the vehicle.
   */
  public async loadSession(params: {
    readonly carEntry: CarCatalogEntry;
    readonly bodyCode: string;
    readonly trackStem: string;
    readonly colorSlotIndex?: number;
  }): Promise<boolean> {
    if (this.disposed) {
      return false;
    }

    const normalizedBody = params.bodyCode.trim().toLowerCase();
    const normalizedStem = params.trackStem.trim().toLowerCase();
    const requestedSlot = params.colorSlotIndex ?? 0;

    this.loadGeneration += 1;
    const generation = this.loadGeneration;

    if (this.activeLoadAbort !== null) {
      this.activeLoadAbort.abort('Superseded by newer Drive selection');
    }
    const controller = new AbortController();
    this.activeLoadAbort = controller;

    this.carEntry = params.carEntry;
    this.bodyCode = normalizedBody;
    this.trackStem = normalizedStem;
    this.colorSlotIndex = requestedSlot;
    this.disposeEngineAudio();
    this.pendingEngineAudioBundle = null;
    this.loading = true;
    this.loadProgress = 0.05;
    this.loadStageLabel = `Loading ${normalizedBody} & ${normalizedStem}…`;
    this.errorMessage = null;
    this.emitStateChange();

    try {
      const soundId = params.carEntry.engine?.unk_0x0a ?? null;
      const isStockTurbo = params.carEntry.carData.turboPart > 0;

      const carPromise = this.assetRepository.getCarModel(normalizedBody, 'day', {
        signal: controller.signal,
      });
      const trackPromise = this.assetRepository.getTrackModel(normalizedStem, {
        signal: controller.signal,
        includeCollision: true,
        onProgress: (prog) => {
          if (this.disposed || generation !== this.loadGeneration) {
            return;
          }
          this.loadProgress = Math.max(0.05, Math.min(0.95, prog.progress));
          this.loadStageLabel = prog.label;
          this.emitStateChange();
        },
      });
      const engineAudioPromise =
        soundId !== null && this.audioMixer !== undefined
          ? this.assetRepository
              .getEngineAudio(soundId, isStockTurbo, { signal: controller.signal })
              .catch(() => null)
          : Promise.resolve(null);
      const raceSfxPromise =
        this.audioMixer !== undefined && this.pendingRaceSfxBank === null && this.vehicleSfx === null
          ? this.assetRepository
              .getRaceSfxBank({ signal: controller.signal })
              .catch(() => null)
          : Promise.resolve(this.pendingRaceSfxBank);

      const [carModel, trackModel, engineAudioBundle, raceSfxBank] = await Promise.all([
        carPromise,
        trackPromise,
        engineAudioPromise,
        raceSfxPromise,
      ]);
      if (this.disposed || generation !== this.loadGeneration) {
        return false;
      }
      if (trackModel.collision === undefined) {
        throw new Error(`Track "${normalizedStem}" does not contain collision geometry.`);
      }

      const maxSlots = carModel.texture?.source.colorCount ?? 1;
      const clampedSlot = Math.max(0, Math.min(requestedSlot, Math.max(0, maxSlots - 1)));

      let wheelFallbackTexture: IndexedImage | null = null;
      if (
        !hasCdpWheelPalette(carModel, clampedSlot) &&
        this.assetRepository.wheelAssetIndex.getCount() > 0
      ) {
        const wheelPath = this.assetRepository.wheelAssetIndex.getPathByIndex(params.carEntry.carId);
        if (wheelPath !== null) {
          wheelFallbackTexture = await this.assetRepository.getWheelTexture(wheelPath, {
            signal: controller.signal,
          });
          if (this.disposed || generation !== this.loadGeneration) {
            return false;
          }
        }
      }

      const spec = buildCarPhysicsSpec(params.carEntry, { carModel });
      const colIndex = new CollisionIndex(trackModel.collision);
      const spawn = findTrackSpawnPose(trackModel, colIndex, spec.comHeightMeters);
      const sim = new VehicleSimulation(spec, colIndex, {
        initialPosition: spawn.position,
        initialYawRad: spawn.yawRad,
        transmissionMode: this.transmissionMode,
        absEnabled: this.absEnabled,
      });

      this.activeCarModel = carModel;
      this.activeWheelFallbackTexture = wheelFallbackTexture;
      this.activeTrackModel = trackModel;
      this.activePhysicsSpec = spec;
      this.collisionIndex = colIndex;
      this.spawnPose = spawn;
      this.simulation = sim;
      this.activeCarIsTurbo = isStockTurbo;
      this.pendingEngineAudioBundle = engineAudioBundle;
      if (raceSfxBank !== null) {
        this.pendingRaceSfxBank = raceSfxBank;
      }
      const initialSimSnap = sim.getSnapshot();
      this.prevWallCollisionCount = initialSimSnap.wallCollisionCount;
      this.prevLinearVelocity = { ...initialSimSnap.linearVelocity };
      this.prevAudioGear = initialSimSnap.gear;
      this.ensureAudioAttached();
      this.colorSlotIndex = clampedSlot;
      this.elapsedSeconds = 0;
      this.initRaceTrackersForTrack(trackModel, spawn.position, this.sessionMode === 'race');
      this.paused = false;
      this.loading = false;
      this.loadProgress = 1;
      this.loadStageLabel = null;
      this.errorMessage = null;

      this.controlsAdapter.resetLatches();
      this.camera.snapToPose(sim.getPose());

      if (this.running && !this.contextLost && !this.glContext.isContextLost()) {
        const renderer = this.ensureRenderer();
        renderer.setTrack(trackModel);
        renderer.setCar(carModel, { lodIndex: 0, colorSlotIndex: clampedSlot });
        renderer.setWheelFallbackTexture(wheelFallbackTexture);
      } else {
        this.renderer?.dispose();
        this.renderer = null;
      }

      this.renderCurrentFrame();
      this.emitStateChange();
      this.emitTelemetry();
      this.emitDebugStats();
      return true;
    } catch (error: unknown) {
      if (this.disposed || generation !== this.loadGeneration) {
        return false;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        return false;
      }
      this.loading = false;
      this.loadProgress = 0;
      this.loadStageLabel = null;
      this.errorMessage =
        error instanceof Error ? error.message : 'Failed to initialize Drive session.';
      this.emitStateChange();
      return false;
    } finally {
      if (this.activeLoadAbort === controller) {
        this.activeLoadAbort = null;
      }
    }
  }

  public stepFrame(dtSeconds: number): void {
    if (this.disposed || this.contextLost || this.glContext.isContextLost()) {
      return;
    }

    const safeDt =
      Number.isFinite(dtSeconds) && dtSeconds > 0
        ? Math.min(dtSeconds, MAX_FRAME_DT_SECONDS)
        : 0;

    if (this.debugMode) {
      const keyFDown = this.inputManager.isCodePressed('KeyF');
      if (keyFDown && !this.prevDebugFreeCamKeyDown) {
        this.toggleDebugFreeCam();
      }
      this.prevDebugFreeCamKeyDown = keyFDown;
    }

    if (this.debugFreeCamActive) {
      this.freeCamera.updateFromInput(this.inputManager, safeDt);
      this.renderCurrentFrame(this.simulation?.getPose());
      this.emitTelemetry();
      return;
    }

    const currentSpeedMps = this.simulation?.getSnapshot().speedMps ?? 0;
    const frameInput = this.controlsAdapter.step(safeDt, currentSpeedMps);
    this.gamepadConnected = frameInput.gamepadConnected;

    if (!this.externalMuteControl && frameInput.edges.mute) {
      this.setMuted(!this.muted);
    }
    if (frameInput.edges.pause) {
      this.togglePaused();
    }
    if (frameInput.edges.cameraNext) {
      this.cycleCamera();
    }
    if (frameInput.edges.resetCar) {
      this.resetCar();
      return;
    }

    let renderPose: VehiclePose | null = null;
    let renderWheels: DriveWheelRenderTuple | null = null;
    let phaseChanged = false;
    if (this.simulation !== null && !this.loading) {
      if (!this.paused) {
        const effectiveControls = this.resolveControlsForRacePhase(frameInput.controls);
        const updateOut = this.simulation.update(safeDt, effectiveControls);
        this.elapsedSeconds += safeDt;
        renderPose = updateOut.interpolatedPose;
        renderWheels = updateOut.interpolatedWheels;
        const simSnap = this.simulation.getSnapshot();
        phaseChanged = this.stepRaceTracking(simSnap.pose, updateOut.stepsExecuted);
        this.camera.update(renderPose, safeDt, simSnap.linearVelocity);
        this.updateAudioFromSimulation(simSnap, effectiveControls.throttle);
      } else {
        this.silenceAudio();
        renderPose = this.simulation.getPose();
        renderWheels = this.simulation.getInterpolatedWheelStates(1);
      }
    } else {
      this.silenceAudio();
    }

    this.renderCurrentFrame(renderPose ?? undefined, renderWheels ?? undefined);
    if (phaseChanged) {
      this.emitStateChange();
    }
    this.emitTelemetry();
  }

  public renderCurrentFrame(
    poseOverride?: VehiclePose,
    wheelStatesOverride?: DriveWheelRenderTuple,
  ): void {
    if (this.disposed || this.contextLost || this.glContext.isContextLost()) {
      return;
    }
    if (
      this.activeTrackModel === null ||
      this.activeCarModel === null ||
      this.activePhysicsSpec === null ||
      this.simulation === null
    ) {
      this.glContext.clear();
      return;
    }

    let renderer = this.renderer;
    if (renderer === null || renderer.isDisposed()) {
      renderer = this.ensureRenderer();
      renderer.setTrack(this.activeTrackModel);
      renderer.setCar(this.activeCarModel, {
        lodIndex: 0,
        colorSlotIndex: this.colorSlotIndex,
      });
      renderer.setWheelFallbackTexture(this.activeWheelFallbackTexture);
    }

    const { width, height } = this.glContext.getSize();
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);

    const aspect = this.renderMode === 'ps1' ? DEFAULT_PS1_DISPLAY_ASPECT : safeW / safeH;
    this.camera.setAspect(aspect);
    this.freeCamera.setAspect(aspect);

    const simSnapshot = this.simulation.getSnapshot();
    const wheelStates: DriveWheelRenderTuple = wheelStatesOverride ?? [
      {
        suspensionDeltaMeters: simSnapshot.wheels[0].suspensionDeltaMeters,
        steerAngleRad: simSnapshot.wheels[0].steerAngleRad,
        spinAngleRad: simSnapshot.wheels[0].spinAngleRad,
      },
      {
        suspensionDeltaMeters: simSnapshot.wheels[1].suspensionDeltaMeters,
        steerAngleRad: simSnapshot.wheels[1].steerAngleRad,
        spinAngleRad: simSnapshot.wheels[1].spinAngleRad,
      },
      {
        suspensionDeltaMeters: simSnapshot.wheels[2].suspensionDeltaMeters,
        steerAngleRad: simSnapshot.wheels[2].steerAngleRad,
        spinAngleRad: simSnapshot.wheels[2].spinAngleRad,
      },
      {
        suspensionDeltaMeters: simSnapshot.wheels[3].suspensionDeltaMeters,
        steerAngleRad: simSnapshot.wheels[3].steerAngleRad,
        spinAngleRad: simSnapshot.wheels[3].spinAngleRad,
      },
    ];
    const pose = poseOverride ?? simSnapshot.pose;
    const activeCamera = this.debugFreeCamActive ? this.freeCamera : this.camera;
    this.lastRenderStats = renderer.render(
      activeCamera,
      pose,
      this.activePhysicsSpec.comHeightMeters,
      safeW,
      safeH,
      {
        wireframe: this.wireframe,
        ps1VertexSnap: this.ps1VertexSnap,
        ps1AffineMapping: this.ps1AffineMapping,
        ps1Dithering: this.ps1Dithering,
        ps1Quantize15Bit: this.ps1Dithering,
        wheelStates,
      },
    );

    const polledError = renderer.pollGlError();
    if (polledError.hasError && !(this.contextLost && polledError.code === 0x9242)) {
      this.lastGlError = polledError;
      this.glErrorCount += 1;
      this.emitDebugStats();
    } else if (this.lastGlError.hasError && !polledError.hasError) {
      this.lastGlError = polledError;
    }
  }

  public getGpuResourceCounts(): GpuResourceCounts {
    if (this.disposed || this.contextLost || this.renderer === null) {
      return EMPTY_GPU_RESOURCE_COUNTS;
    }
    return this.renderer.getResourceCounts();
  }

  public getTelemetry(): DriveTelemetrySnapshot {
    const spec = this.activePhysicsSpec;
    if (this.simulation === null || spec === null) {
      return {
        speedKph: 0,
        speedMps: 0,
        forwardSpeedMps: 0,
        gear: 1,
        engineRpm: 0,
        idleRpm: 900,
        redlineRpm: 7000,
        elapsedSeconds: this.elapsedSeconds,
        groundedWheels: 0,
        maxSlipRatio: 0,
        maxSlipAngleDeg: 0,
        wallCollisionCount: 0,
        cameraPreset: this.camera.getPresetId(),
        debugFreeCamActive: this.debugFreeCamActive,
        transmissionMode: this.transmissionMode,
        absEnabled: this.absEnabled,
        paused: this.paused,
        muted: this.muted,
        gamepadConnected: this.gamepadConnected,
        pose: {
          position: { ...this.spawnPose.position },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
        race: this.buildRaceTelemetry(),
      };
    }

    const snap = this.simulation.getSnapshot();
    let groundedWheels = 0;
    let maxSlipRatio = 0;
    let maxSlipAngleRad = 0;
    for (const w of snap.wheels) {
      if (w.grounded) {
        groundedWheels += 1;
      }
      maxSlipRatio = Math.max(maxSlipRatio, Math.abs(w.slipRatio));
      maxSlipAngleRad = Math.max(maxSlipAngleRad, Math.abs(w.slipAngleRad));
    }

    return {
      speedKph: snap.speedKph,
      speedMps: snap.speedMps,
      forwardSpeedMps: snap.forwardSpeedMps,
      gear: snap.gear,
      engineRpm: snap.engineRpm,
      idleRpm: spec.engine.idleRpm,
      redlineRpm: spec.engine.redlineRpm,
      elapsedSeconds: this.elapsedSeconds,
      groundedWheels,
      maxSlipRatio,
      maxSlipAngleDeg: maxSlipAngleRad * RAD_TO_DEG,
      wallCollisionCount: snap.wallCollisionCount,
      cameraPreset: this.camera.getPresetId(),
      debugFreeCamActive: this.debugFreeCamActive,
      transmissionMode: this.transmissionMode,
      absEnabled: this.absEnabled,
      paused: this.paused,
      muted: this.muted,
      gamepadConnected: this.gamepadConnected,
      pose: snap.pose,
      race: this.buildRaceTelemetry(),
    };
  }

  public getSnapshot(): DriveSessionSnapshot {
    return {
      carId: this.carEntry?.carId ?? null,
      bodyCode: this.bodyCode,
      trackStem: this.trackStem,
      colorSlotIndex: this.colorSlotIndex,
      renderMode: this.renderMode,
      ps1Width: this.ps1Width,
      ps1Height: this.ps1Height,
      ps1Dithering: this.ps1Dithering,
      ps1VertexSnap: this.ps1VertexSnap,
      ps1AffineMapping: this.ps1AffineMapping,
      wireframe: this.wireframe,
      transmissionMode: this.transmissionMode,
      absEnabled: this.absEnabled,
      sessionMode: this.sessionMode,
      racePhase: this.sessionMode === 'race' ? this.raceStateMachine.getPhase() : 'racing',
      targetLaps: this.targetLaps,
      cameraPreset: this.camera.getPresetId(),
      debugFreeCamActive: this.debugFreeCamActive,
      paused: this.paused,
      muted: this.muted,
      loading: this.loading,
      loadProgress: this.loadProgress,
      loadStageLabel: this.loadStageLabel,
      errorMessage: this.errorMessage,
      ready:
        this.activeCarModel !== null &&
        this.activeTrackModel !== null &&
        this.simulation !== null &&
        !this.loading,
      activeCarModel: this.activeCarModel,
      activeTrackModel: this.activeTrackModel,
      activePhysicsSpec: this.activePhysicsSpec,
      contextLost: this.contextLost,
      restoredCount: this.restoredCount,
      running: this.running,
      disposed: this.disposed,
    };
  }

  public getDebugStats(): DriveDebugStats {
    return {
      fps: this.currentFps,
      renderStats: this.lastRenderStats,
      gpuResources: this.getGpuResourceCounts(),
      audioActiveNodes: this.getAudioActiveNodeCount(),
      glError: this.lastGlError,
      glErrorCount: this.glErrorCount,
      carCacheStats: this.assetRepository.getCacheStats(),
      trackCacheStats: this.assetRepository.getTrackCacheStats(),
    };
  }

  /**
   * Returns total live Web Audio nodes currently owned by this `DriveSession`
   * (`EngineAudio` + `VehicleSfx`; drops to `0` after `dispose()`).
   */
  public getAudioActiveNodeCount(): number {
    if (this.disposed) {
      return 0;
    }
    return (
      (this.engineAudio?.getActiveNodeCount() ?? 0) +
      (this.vehicleSfx?.getActiveNodeCount() ?? 0)
    );
  }

  /**
   * `?debug=1` ear-verification helper forwarding directly to `VehicleSfx.auditionTone()`.
   */
  public auditionSfxTone(toneIndex: number): VehicleSfxToneAuditionResult {
    if (this.disposed) {
      return { played: false, toneIndex, sampleRateHz: 0, isLoop: false };
    }
    this.audioMixer?.unlockFromUserGesture();
    this.ensureAudioAttached();
    if (this.vehicleSfx === null) {
      return { played: false, toneIndex, sampleRateHz: 0, isLoop: false };
    }
    return this.vehicleSfx.auditionTone(toneIndex);
  }

  public sampleCenterPixels(boxSize = 48): CarViewerPixelSample {
    const { width, height } = this.glContext.getSize();
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);

    if (this.disposed || this.contextLost || this.glContext.isContextLost()) {
      return {
        width: safeW,
        height: safeH,
        totalSamples: 0,
        nonBackgroundPixels: 0,
        avgR: 0,
        avgG: 0,
        avgB: 0,
      };
    }

    this.renderCurrentFrame();

    const readGl = this.gl as unknown as WebGL2ReadPixelsContext;
    if (typeof readGl.readPixels !== 'function') {
      return {
        width: safeW,
        height: safeH,
        totalSamples: 0,
        nonBackgroundPixels: 0,
        avgR: 0,
        avgG: 0,
        avgB: 0,
      };
    }

    const readW = Math.min(safeW, Math.max(1, Math.trunc(boxSize)));
    const readH = Math.min(safeH, Math.max(1, Math.trunc(boxSize)));
    const readX = Math.max(0, Math.floor((safeW - readW) * 0.5));
    const readY = Math.max(0, Math.floor((safeH - readH) * 0.5));

    if (typeof readGl.bindFramebuffer === 'function') {
      readGl.bindFramebuffer(readGl.FRAMEBUFFER, null);
    }

    const pixels = new Uint8Array(readW * readH * 4);
    readGl.readPixels(readX, readY, readW, readH, readGl.RGBA, readGl.UNSIGNED_BYTE, pixels);

    let nonBackgroundPixels = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    const totalSamples = readW * readH;

    for (let i = 0; i < totalSamples; i += 1) {
      const base = i * 4;
      const r = pixels[base] ?? 0;
      const g = pixels[base + 1] ?? 0;
      const b = pixels[base + 2] ?? 0;
      const isBlackBg = r <= 2 && g <= 2 && b <= 2;
      const isClearBg =
        Math.abs(r - 12) <= 2 && Math.abs(g - 16) <= 2 && Math.abs(b - 24) <= 2;
      if (!isBlackBg && !isClearBg) {
        nonBackgroundPixels += 1;
        sumR += r;
        sumG += g;
        sumB += b;
      }
    }

    return {
      width: safeW,
      height: safeH,
      totalSamples,
      nonBackgroundPixels,
      avgR: nonBackgroundPixels > 0 ? sumR / nonBackgroundPixels : 0,
      avgG: nonBackgroundPixels > 0 ? sumG / nonBackgroundPixels : 0,
      avgB: nonBackgroundPixels > 0 ? sumB / nonBackgroundPixels : 0,
    };
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.pause();
    if (this.canvas !== undefined) {
      this.canvas.removeEventListener('pointerdown', this.handlePointerDown);
      this.canvas.removeEventListener('pointermove', this.handlePointerMove);
      this.canvas.removeEventListener('pointerup', this.handlePointerUp);
      this.canvas.removeEventListener('pointercancel', this.handlePointerUp);
      this.canvas.removeEventListener('wheel', this.handleWheel);
    }
    this.removeContextListener?.();
    this.loadGeneration += 1;
    if (this.activeLoadAbort !== null) {
      this.activeLoadAbort.abort('DriveSession disposed');
      this.activeLoadAbort = null;
    }
    this.unsubscribeAudioUnlock?.();
    this.unsubscribeAudioUnlock = null;
    this.unsubscribeAudioMixer?.();
    this.unsubscribeAudioMixer = null;
    this.disposeEngineAudio();
    this.disposeVehicleSfx();
    this.pendingEngineAudioBundle = null;
    this.pendingRaceSfxBank = null;
    this.renderer?.dispose();
    this.renderer = null;
    this.activeCarModel = null;
    this.activeWheelFallbackTexture = null;
    this.activeTrackModel = null;
    this.activePhysicsSpec = null;
    this.collisionIndex = null;
    this.simulation = null;
    this.lapTracker = null;
    this.raceStandings = null;
  }

  private handleContextLost(): void {
    if (this.disposed || this.contextLost) {
      return;
    }
    const wasRunning = this.running;
    this.pause();
    this.pausedByContextLoss = wasRunning;
    this.contextLost = true;
    this.renderer?.invalidateOnContextLost();
    this.renderer = null;
    this.emitStateChange();
    this.emitDebugStats();
  }

  private handleContextRestored(): void {
    if (this.disposed) {
      return;
    }
    this.contextLost = false;
    this.restoredCount += 1;
    this.lastGlError = {
      code: GL_NO_ERROR_CODE,
      name: 'NO_ERROR',
      hasError: false,
    };

    if (this.bodyCode !== null) {
      this.activeCarModel =
        this.assetRepository.getCachedCarModel(this.bodyCode, 'day') ?? this.activeCarModel;
    }
    if (this.trackStem !== null) {
      this.activeTrackModel =
        this.assetRepository.getCachedTrackModel(this.trackStem) ?? this.activeTrackModel;
    }

    if (this.pausedByContextLoss) {
      if (this.activeTrackModel !== null && this.activeCarModel !== null) {
        const renderer = this.ensureRenderer();
        renderer.setTrack(this.activeTrackModel);
        renderer.setCar(this.activeCarModel, {
          lodIndex: 0,
          colorSlotIndex: this.colorSlotIndex,
        });
        renderer.setWheelFallbackTexture(this.activeWheelFallbackTexture);
      }
      this.pausedByContextLoss = false;
      this.start();
      this.renderCurrentFrame();
    }

    this.emitStateChange();
    this.emitTelemetry();
    this.emitDebugStats();
  }

  private ensureRenderer(): DriveRenderer {
    if (this.renderer !== null && !this.renderer.isDisposed()) {
      return this.renderer;
    }
    this.renderer = this.rendererFactory(this.gl, {
      initialMode: this.renderMode,
      ps1InternalWidth: this.ps1Width,
      ps1InternalHeight: this.ps1Height,
    });
    return this.renderer;
  }

  private scheduleNextFrame(): void {
    if (this.disposed || !this.running) {
      return;
    }
    this.rafId = this.raf.request((timestampMs) => {
      if (this.disposed || !this.running) {
        return;
      }
      const prevMs = this.lastTickMs;
      this.lastTickMs = timestampMs;
      const dtSeconds =
        prevMs !== null
          ? Math.min(MAX_FRAME_DT_SECONDS, Math.max(0, (timestampMs - prevMs) / 1000))
          : 0;

      this.stepFrame(dtSeconds);

      this.fpsFrameCount += 1;
      const elapsed = timestampMs - this.fpsWindowStartMs;
      if (elapsed >= FPS_WINDOW_MS) {
        this.currentFps = Math.round((this.fpsFrameCount * 1000) / Math.max(1, elapsed));
        this.fpsFrameCount = 0;
        this.fpsWindowStartMs = timestampMs;
        this.emitDebugStats();
      }

      this.scheduleNextFrame();
    });
  }

  private emitStateChange(): void {
    this.onStateChange?.(this.getSnapshot());
  }

  private emitTelemetry(): void {
    this.onTelemetryUpdate?.(this.getTelemetry());
  }

  private emitDebugStats(): void {
    this.onStatsUpdate?.(this.getDebugStats());
  }

  private ensureAudioAttached(): void {
    if (this.disposed || this.audioMixer === undefined) {
      return;
    }
    const ctx = this.audioMixer.getContext();
    const sfxBus = this.audioMixer.getSfxBus();
    if (ctx === null || sfxBus === null) {
      return;
    }

    if (this.engineAudio === null && this.pendingEngineAudioBundle !== null) {
      this.engineAudio = new EngineAudio(
        ctx,
        sfxBus,
        this.pendingEngineAudioBundle.base,
        this.pendingEngineAudioBundle.exhaust,
      );
      if (this.paused || !this.running || this.debugFreeCamActive) {
        this.engineAudio.silence();
      }
    }

    if (this.vehicleSfx === null && this.pendingRaceSfxBank !== null) {
      this.vehicleSfx = new VehicleSfx(ctx, sfxBus, this.pendingRaceSfxBank);
      if (this.paused || !this.running || this.debugFreeCamActive) {
        this.vehicleSfx.silence();
      }
    }
  }

  private updateAudioFromSimulation(
    simSnap: ReturnType<VehicleSimulation['getSnapshot']>,
    throttle: number,
  ): void {
    if (this.audioMixer === undefined) {
      return;
    }
    this.ensureAudioAttached();

    if (this.engineAudio !== null) {
      this.engineAudio.update({
        rpm: simSnap.engineRpm,
        throttle,
        paused: false,
      });
    }

    if (this.vehicleSfx !== null) {
      this.vehicleSfx.update({
        speedMps: simSnap.speedMps,
        wheels: simSnap.wheels,
        paused: false,
      });

      if (simSnap.wallCollisionCount > this.prevWallCollisionCount) {
        const dvx = simSnap.linearVelocity.x - this.prevLinearVelocity.x;
        const dvy = simSnap.linearVelocity.y - this.prevLinearVelocity.y;
        const dvz = simSnap.linearVelocity.z - this.prevLinearVelocity.z;
        const deltaV = Math.hypot(dvx, dvy, dvz);
        this.vehicleSfx.triggerWallImpact(deltaV);
      }

      if (simSnap.gear !== this.prevAudioGear) {
        const redlineRpm = this.activePhysicsSpec?.engine.redlineRpm ?? 7000;
        this.vehicleSfx.triggerGearShift({
          isTurbo: this.activeCarIsTurbo,
          prevGear: this.prevAudioGear,
          nextGear: simSnap.gear,
          rpm: simSnap.engineRpm,
          redlineRpm,
        });
      }
    }

    this.prevWallCollisionCount = simSnap.wallCollisionCount;
    this.prevLinearVelocity = { ...simSnap.linearVelocity };
    this.prevAudioGear = simSnap.gear;
  }

  private silenceAudio(): void {
    this.engineAudio?.silence();
    this.vehicleSfx?.silence();
  }

  private disposeEngineAudio(): void {
    this.engineAudio?.dispose();
    this.engineAudio = null;
  }

  private disposeVehicleSfx(): void {
    this.vehicleSfx?.dispose();
    this.vehicleSfx = null;
  }

  private resolveControlsForRacePhase(inputControls: VehicleControls): VehicleControls {
    if (this.sessionMode !== 'race') {
      return inputControls;
    }
    const state = this.raceStateMachine.getState();
    if (state.launchLocked) {
      // Hold vehicle pinned on the start grid during Grid / Countdown without creeping forward.
      return {
        throttle: 0,
        brake: 1,
        handbrake: 1,
        steer: state.controlsLocked ? 0 : inputControls.steer,
      };
    }
    if (state.controlsLocked) {
      // Race finished: smoothly decelerate to a stop.
      return {
        throttle: 0,
        brake: 0.45,
        handbrake: 0,
        steer: 0,
      };
    }
    return inputControls;
  }

  private initRaceTrackersForTrack(
    track: TrackModel | null,
    spawnPosition: PhysicsVec3,
    autoStartCountdown: boolean,
  ): void {
    this.raceStateMachine.reset({
      targetLaps: this.targetLaps,
      countdownSeconds: this.countdownSeconds,
    });
    if (this.sessionMode === 'race' && autoStartCountdown) {
      this.raceStateMachine.startCountdown();
    }

    this.lapTracker = null;
    this.raceStandings = null;
    if (track === null) {
      return;
    }

    const course = resolveTrackCourse(track);
    if (course.checkpoints.length >= 2 && course.centerline.length >= 2 && course.totalLengthMeters > 1e-4) {
      const tracker = new LapTracker({
        checkpoints: course.checkpoints,
        targetLaps: this.sessionMode === 'race' ? this.targetLaps : null,
      });
      const initialLapSnap = tracker.registerRacer('player', spawnPosition);
      const standings = new RaceStandings({ centerline: course.centerline });
      standings.registerRacer('player', spawnPosition, {
        gridOrder: 0,
        lapStarted: initialLapSnap.lapStarted,
      });
      this.lapTracker = tracker;
      this.raceStandings = standings;
    }
  }

  private resetRaceTrackers(spawnPosition: PhysicsVec3, autoStartCountdown: boolean): void {
    this.raceStateMachine.reset({
      targetLaps: this.targetLaps,
      countdownSeconds: this.countdownSeconds,
    });
    if (this.sessionMode === 'race' && autoStartCountdown) {
      this.raceStateMachine.startCountdown();
    }
    if (this.lapTracker !== null && this.raceStandings !== null) {
      const lapSnap = this.lapTracker.resetRacer('player', spawnPosition);
      this.raceStandings.resetRacer('player', spawnPosition, lapSnap.lapStarted);
    } else if (this.activeTrackModel !== null) {
      this.initRaceTrackersForTrack(this.activeTrackModel, spawnPosition, autoStartCountdown);
    }
  }

  private stepRaceTracking(pose: VehiclePose, stepsExecuted: number): boolean {
    if (stepsExecuted <= 0) {
      return false;
    }

    const prevPhase = this.raceStateMachine.getPhase();
    let racingDt = 0;

    if (this.sessionMode === 'race') {
      for (let i = 0; i < stepsExecuted; i += 1) {
        const beforeStepPhase = this.raceStateMachine.getPhase();
        this.raceStateMachine.step(FIXED_DT);
        if (beforeStepPhase === 'racing') {
          racingDt += FIXED_DT;
        }
      }
    } else {
      racingDt = stepsExecuted * FIXED_DT;
    }

    if (this.lapTracker !== null && this.raceStandings !== null) {
      if (racingDt > 0) {
        const prevProj = this.raceStandings.getRacerProjection('player');
        const forwardDir = quatRotateVec3(pose.orientation, VEC3_FORWARD);
        this.lapTracker.updateRacer(
          'player',
          {
            position: pose.position,
            forwardDir,
            trackForwardDir: prevProj.tangent,
          },
          racingDt,
        );
        const lapSnap = this.lapTracker.getRacerSnapshot('player');
        this.raceStandings.updateRacer('player', {
          position: pose.position,
          completedLaps: lapSnap.completedLaps,
          lapStarted: lapSnap.lapStarted,
          finished: lapSnap.finished,
          finishTimeSec: lapSnap.finishTimeSec,
        });

        if (
          this.sessionMode === 'race' &&
          lapSnap.finished &&
          this.raceStateMachine.getPhase() === 'racing'
        ) {
          this.raceStateMachine.finishRace(lapSnap.finishTimeSec ?? undefined);
        }
      } else {
        const lapSnap = this.lapTracker.getRacerSnapshot('player');
        this.raceStandings.updateRacer('player', {
          position: pose.position,
          completedLaps: lapSnap.completedLaps,
          lapStarted: lapSnap.lapStarted,
          finished: lapSnap.finished,
          finishTimeSec: lapSnap.finishTimeSec,
        });
      }
    }

    return this.sessionMode === 'race' && this.raceStateMachine.getPhase() !== prevPhase;
  }

  private buildRaceTelemetry(): DriveRaceTelemetry {
    const isRace = this.sessionMode === 'race';
    const fsm = isRace ? this.raceStateMachine.getState() : null;
    const lapSnap =
      this.lapTracker !== null && this.lapTracker.hasRacer('player')
        ? this.lapTracker.getRacerSnapshot('player')
        : null;
    const standing =
      this.raceStandings !== null && lapSnap !== null
        ? this.raceStandings.getRacerStanding('player')
        : null;
    const trackLen =
      this.raceStandings?.getTrackLengthMeters() ?? this.activeTrackModel?.trackLengthMeters ?? 0;

    return {
      sessionMode: this.sessionMode,
      phase: fsm !== null ? fsm.phase : 'racing',
      targetLaps: this.targetLaps,
      countdownStep: fsm !== null ? fsm.countdownStep : null,
      countdownCue: fsm !== null ? fsm.countdownCue : null,
      countdownRemainingSec: fsm !== null ? fsm.countdownRemainingSec : 0,
      controlsLocked: fsm !== null ? fsm.controlsLocked : false,
      launchLocked: fsm !== null ? fsm.launchLocked : false,
      raceElapsedSec: fsm !== null ? fsm.raceElapsedSec : this.elapsedSeconds,
      finishTimeSec: fsm !== null ? fsm.finishTimeSec : null,
      currentLap: lapSnap?.currentLap ?? 1,
      completedLaps: lapSnap?.completedLaps ?? 0,
      currentLapTimeSec: lapSnap?.currentLapTimeSec ?? this.elapsedSeconds,
      lastLapTimeSec: lapSnap?.lastLapTimeSec ?? null,
      bestLapTimeSec: lapSnap?.bestLapTimeSec ?? null,
      lapTimesSec: lapSnap?.lapTimesSec ?? [],
      clearedCheckpoints: lapSnap?.clearedCheckpoints ?? 0,
      requiredCheckpoints: lapSnap?.requiredCheckpoints ?? 0,
      currentLapInvalid: lapSnap?.currentLapInvalid ?? false,
      shortcutCount: lapSnap?.shortcutCount ?? 0,
      wrongWay: lapSnap?.wrongWay ?? false,
      position: standing?.position ?? 1,
      totalRacers: standing?.totalRacers ?? 1,
      lapProgressMeters: standing?.lapProgressMeters ?? 0,
      totalProgressMeters: standing?.totalProgressMeters ?? 0,
      trackLengthMeters: trackLen,
    };
  }
}
