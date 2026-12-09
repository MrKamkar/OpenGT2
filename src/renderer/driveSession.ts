import type { AssetRepository, AssetRepositoryCacheStats } from '../assets';
import {
  type AudioMixer,
  EngineAudio,
  VehicleSfx,
  type VehicleSfxToneAuditionResult,
} from '../audio';
import type { GamepadProvider, InputManager } from '../core/input';
import type { SerializedInstBank } from '../formats/audio';
import type { CarModel, CarTextureVariant } from '../formats/car';
import type { CarCatalogEntry } from '../formats/gtdb';
import type { IndexedImage } from '../formats/ps1';
import {
  COLLISION_SURFACE_GROUND,
  type TrackModel,
  type TrackSegmentInfo,
} from '../formats/track';
import {
  AiController,
  type AiTrackProfile,
  DEFAULT_GHOST_SEED,
  DEFAULT_RACE_COUNTDOWN_SECONDS,
  DEFAULT_RACE_TARGET_LAPS,
  GhostPlayer,
  GhostRecorder,
  type GhostRecording,
  LapTracker,
  type MutableRacerLapMeta,
  type RaceCountdownCue,
  type RaceOpponentCandidate,
  type RacePhase,
  RaceStandings,
  RaceStateMachine,
  type ResolvedTrackCourse,
  buildAiTrackProfile,
  buildRaceStartGrid,
  resolveTrackCourse,
  selectRaceOpponents,
} from '../game';
import type { GhostStore } from '../io';
import type { VolReaderEngineAudioResult } from '../workers/volReaderProtocol';
import {
  CAR_COLLISION_AUDIO_THRESHOLD_MPS,
  type CarCollisionBody,
  type CarPhysicsSpec,
  CollisionIndex,
  DriveControlAdapter,
  FIXED_DT,
  FixedTimestepLoop,
  type MutableInterpolatedWheelRenderState,
  type MutableMultiCarCollisionSummary,
  type MutablePhysicsVec3,
  type MutableVehicleAiState,
  type MutableVehiclePose,
  type PhysicsVec3,
  type TransmissionMode,
  VEC3_FORWARD,
  type VehicleControls,
  type VehiclePose,
  VehicleSimulation,
  buildCarPhysicsSpec,
  quatRotateVec3Into,
  resolveMultiCarCollisions,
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
import {
  DynamicQualityScaler,
  type DynamicScaleState,
  applyDynamicQualityStepDownInto,
} from './dynamicScaler';
import {
  FrameProfiler,
  type FrameProfilerSummary,
  type MutableFrameProfilerSummary,
  SINGLE_CAR_DRAW_CALL_BUDGET,
} from './frameProfiler';
import { FreeCamera } from './freecam';
import {
  DEFAULT_HD_ASPECT_MODE,
  type HdAspectMode,
  computePresentationFramingInto,
  createPresentationFramingScratch,
} from './graphicsOptions';
import { computeBrakeLightIntensity } from './hdCarShader';
import {
  DEFAULT_HD_QUALITY_SETTINGS,
  type HdHardwareCapabilities,
  type HdQualityPresetId,
  type HdQualitySettings,
  type HdReflectionMode,
  type MutableResolvedHdQualityConfig,
  type ResolvedHdQualityConfig,
  cloneHdQualitySettings,
  createMutableResolvedHdQualityScratch,
  probeHdHardwareCapabilities,
  resolveHdQualityConfig,
} from './hdQuality';
import {
  type DriveGhostCarAsset,
  type DriveGhostCarRenderInstance,
  type DriveOpponentCarAsset,
  type DriveOpponentCarRenderInstance,
  DriveRenderer,
  type DriveRendererOptions,
  type DriveRenderStats,
  EMPTY_DRIVE_RENDER_STATS,
  type WebGL2DriveRendererContext,
} from './driveRenderer';
import { DEFAULT_PS1_HEIGHT, DEFAULT_PS1_WIDTH } from './ps1Math';
import { analyzeTrackEnvironment } from './trackEnvironment';
import {
  EMPTY_GPU_RESOURCE_COUNTS,
  GL_NO_ERROR_CODE,
  type GlErrorStatus,
  type GpuResourceCounts,
} from './types';
import { type DriveWheelRenderTuple, hasCdpWheelPalette } from './wheelMesh';

export type DriveSessionMode = 'free-drive' | 'time-trial' | 'race';

export interface DriveRaceStandingRow {
  readonly racerId: string;
  readonly position: number;
  readonly label: string;
  readonly isPlayer: boolean;
  readonly completedLaps: number;
  readonly bestLapTimeSec: number | null;
  readonly finishTimeSec: number | null;
  readonly totalRaceTimeSec: number;
  readonly finished: boolean;
  readonly lapTimesSec: readonly number[];
}

export interface DriveTrackCourseSummary {
  readonly isClosedCircuit: boolean;
  readonly hasJumpReturnEdge: boolean;
  readonly totalLengthMeters: number;
}

export interface DriveLapCompletedEvent {
  readonly trackStem: string;
  readonly carId: number;
  readonly carName: string;
  readonly sessionMode: DriveSessionMode;
  readonly lapTimeSec: number;
  readonly bestLapTimeSec: number | null;
  readonly completedLaps: number;
  readonly finished: boolean;
  readonly finishTimeSec: number | null;
  readonly ghostSaved: boolean;
}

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
  readonly ghostActive: boolean;
  readonly ghostAvailable: boolean;
  readonly ghostBestLapTimeSec: number | null;
  readonly ghostSavedThisSession: boolean;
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
  readonly profiler: FrameProfilerSummary;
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
  readonly isNightTrack: boolean;
  readonly carVariant: CarTextureVariant;
  readonly colorSlotIndex: number;
  readonly renderMode: RenderMode;
  readonly ps1Width: number;
  readonly ps1Height: number;
  readonly ps1Dithering: boolean;
  readonly crtFilterEnabled: boolean;
  readonly hdAspectMode: HdAspectMode;
  readonly hdQualitySettings: HdQualitySettings;
  readonly resolvedHdQuality: ResolvedHdQualityConfig;
  readonly dynamicRenderScale: number;
  readonly ps1VertexSnap: boolean;
  readonly ps1AffineMapping: boolean;
  readonly wireframe: boolean;
  readonly transmissionMode: TransmissionMode;
  readonly absEnabled: boolean;
  readonly sessionMode: DriveSessionMode;
  readonly racePhase: RacePhase;
  readonly targetLaps: number;
  readonly ghostEnabled: boolean;
  readonly ghostAvailable: boolean;
  readonly ghostBestLapTimeSec: number | null;
  readonly ghostSavedThisSession: boolean;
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
  readonly ghostStore?: GhostStore;
  readonly initialGhostEnabled?: boolean;
  readonly audioMixer?: AudioMixer;
  /**
   * When `true`, `main.ts` owns global `KeyM` mute toggling across all contexts so `DriveSession`
   * does not double-toggle mute on the same keypress.
   */
  readonly externalMuteControl?: boolean;
  readonly gamepadProvider?: GamepadProvider;
  readonly initialMode?: RenderMode;
  readonly initialPs1Width?: number;
  readonly initialPs1Height?: number;
  readonly initialPs1Dithering?: boolean;
  readonly initialCrtFilterEnabled?: boolean;
  readonly initialHdAspectMode?: HdAspectMode;
  readonly initialHdQualitySettings?: HdQualitySettings;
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
  readonly onLapCompleted?: (event: DriveLapCompletedEvent) => void;
}

const MAX_FRAME_DT_SECONDS = 0.1;
const FPS_WINDOW_MS = 250;
const RAD_TO_DEG = 180 / Math.PI;
const DEFAULT_RACE_OPPONENT_COUNT = 5;
const CAR_IMPACT_SFX_COOLDOWN_SECONDS = 0.12;

interface MutableOpponentRenderSlot {
  id: string;
  readonly pose: MutableVehiclePose;
  comHeightMeters: number;
  readonly wheelStates: readonly [
    MutableInterpolatedWheelRenderState,
    MutableInterpolatedWheelRenderState,
    MutableInterpolatedWheelRenderState,
    MutableInterpolatedWheelRenderState,
  ];
  brakeIntensity: number;
}

interface MutableGhostRenderSlot {
  readonly pose: MutableVehiclePose;
  comHeightMeters: number;
  readonly wheelStates: readonly [
    MutableInterpolatedWheelRenderState,
    MutableInterpolatedWheelRenderState,
    MutableInterpolatedWheelRenderState,
    MutableInterpolatedWheelRenderState,
  ];
}

function createMutablePoseScratch(): MutableVehiclePose {
  return {
    position: { x: 0, y: 0, z: 0 },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
  };
}

function createMutableWheelTupleScratch(): readonly [
  MutableInterpolatedWheelRenderState,
  MutableInterpolatedWheelRenderState,
  MutableInterpolatedWheelRenderState,
  MutableInterpolatedWheelRenderState,
] {
  return [
    { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 0, angularSpeedRadS: 0 },
    { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 0, angularSpeedRadS: 0 },
    { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 0, angularSpeedRadS: 0 },
    { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 0, angularSpeedRadS: 0 },
  ];
}

interface MutableNearbyCarScratch {
  id: string;
  position: { x: number; y: number; z: number };
  linearVelocity: { x: number; y: number; z: number };
  halfWidthMeters: number;
  halfLengthMeters: number;
  finished: boolean;
}

interface AiRacerRuntime {
  readonly id: string;
  readonly gridOrder: number;
  readonly carEntry: CarCatalogEntry;
  readonly bodyCode: string;
  readonly colorSlotIndex: number;
  readonly carModel: CarModel;
  readonly wheelFallbackTexture: IndexedImage | null;
  readonly spec: CarPhysicsSpec;
  readonly simulation: VehicleSimulation;
  readonly controller: AiController;
  readonly gridPose: DriveSpawnPose;
  readonly collisionBody: CarCollisionBody;
  lastBrakeIntensity: number;
}

interface GhostPlaybackRuntime {
  readonly recording: GhostRecording;
  readonly player: GhostPlayer;
  readonly carModel: CarModel;
  readonly colorSlotIndex: number;
  readonly wheelFallbackTexture: IndexedImage | null;
  readonly spec: CarPhysicsSpec;
  readonly simulation: VehicleSimulation;
}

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
  private readonly ghostStore: GhostStore | undefined;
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
  private readonly onLapCompleted: ((event: DriveLapCompletedEvent) => void) | undefined;

  public readonly camera = new ChaseCamera();
  public readonly freeCamera = new FreeCamera({ moveSpeedMps: 20 });

  private renderer: DriveRenderer | null = null;
  private carEntry: CarCatalogEntry | null = null;
  private bodyCode: string | null = null;
  private trackStem: string | null = null;
  private isNightTrack = false;
  private carVariant: CarTextureVariant = 'day';
  private playerBrakeIntensity = 0;
  private activeCarModel: CarModel | null = null;
  private activeWheelFallbackTexture: IndexedImage | null = null;
  private activeTrackModel: TrackModel | null = null;
  private activePhysicsSpec: CarPhysicsSpec | null = null;
  private collisionIndex: CollisionIndex | null = null;
  private simulation: VehicleSimulation | null = null;
  private readonly simLoop = new FixedTimestepLoop({
    fixedDt: FIXED_DT,
    maxFrameDt: MAX_FRAME_DT_SECONDS,
  });
  private playerCollisionBody: CarCollisionBody | null = null;
  private spawnPose: DriveSpawnPose = { position: { x: 0, y: 0.5, z: 0 }, yawRad: 0 };
  private playerGridPose: DriveSpawnPose | null = null;
  private opponentCandidates: readonly RaceOpponentCandidate[] = [];
  private aiRacers: AiRacerRuntime[] = [];
  private collisionBodies: CarCollisionBody[] = [];
  private nearbyScratch: MutableNearbyCarScratch[] = [];
  private renderOpponentsScratch: MutableOpponentRenderSlot[] = [];
  // Reusable hot-loop scratch structs eliminating per-tick/per-frame allocations (M12.1).
  private readonly playerPoseScratch: MutableVehiclePose = createMutablePoseScratch();
  private readonly playerWheelsScratch = createMutableWheelTupleScratch();
  private readonly ghostRenderScratch: MutableGhostRenderSlot = {
    pose: createMutablePoseScratch(),
    comHeightMeters: 0.45,
    wheelStates: createMutableWheelTupleScratch(),
  };
  private readonly aiStateScratch: MutableVehicleAiState = {
    position: { x: 0, y: 0, z: 0 },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    linearVelocity: { x: 0, y: 0, z: 0 },
    angularVelocity: { x: 0, y: 0, z: 0 },
    forwardSpeedMps: 0,
    gear: 1,
    wallCollisionCount: 0,
  };
  private readonly aiStepOptsScratch: { launchLocked: boolean; finished: boolean } = {
    launchLocked: false,
    finished: false,
  };
  private readonly collisionSummaryScratch: MutableMultiCarCollisionSummary = {
    pairCollisionCount: 0,
    maxClosingSpeedMps: 0,
    playerMaxClosingSpeedMps: 0,
  };
  private readonly fwdDirScratch: MutablePhysicsVec3 = { x: 0, y: 0, z: -1 };
  private readonly lapInputScratch: {
    position: PhysicsVec3;
    forwardDir: PhysicsVec3;
    trackForwardDir: PhysicsVec3;
  } = {
    position: { x: 0, y: 0, z: 0 },
    forwardDir: { x: 0, y: 0, z: -1 },
    trackForwardDir: { x: 0, y: 0, z: -1 },
  };
  private readonly lapMetaScratch: MutableRacerLapMeta = {
    completedLaps: 0,
    lapStarted: false,
    finished: false,
    finishTimeSec: null,
  };
  private readonly renderOptionsScratch: {
    wireframe: boolean;
    ps1VertexSnap: boolean;
    ps1AffineMapping: boolean;
    ps1Dithering: boolean;
    ps1Quantize15Bit: boolean;
    crtFilter: boolean;
    hdAspectMode: HdAspectMode;
    hdRenderScale: number;
    msaaSamples: number;
    hdAnisotropy: number;
    alphaToCoverage: boolean;
    trackMicroBump: boolean;
    paintClearcoat: boolean;
    reflectionMode: HdReflectionMode;
    wheelSpinBlur: boolean;
    dynamicLights: boolean;
    nightLightsEnabled: boolean;
    brakeIntensity: number;
    headlightProjection: boolean;
    wheelStates: DriveWheelRenderTuple;
    opponents?: readonly DriveOpponentCarRenderInstance[];
    ghost?: DriveGhostCarRenderInstance;
  } = {
    wireframe: false,
    ps1VertexSnap: true,
    ps1AffineMapping: true,
    ps1Dithering: true,
    ps1Quantize15Bit: true,
    crtFilter: false,
    hdAspectMode: DEFAULT_HD_ASPECT_MODE,
    hdRenderScale: 1,
    msaaSamples: 4,
    hdAnisotropy: 8,
    alphaToCoverage: true,
    trackMicroBump: true,
    paintClearcoat: true,
    reflectionMode: 'gradient',
    wheelSpinBlur: true,
    dynamicLights: true,
    nightLightsEnabled: false,
    brakeIntensity: 0,
    headlightProjection: true,
    wheelStates: createMutableWheelTupleScratch(),
  };
  private readonly framingScratch = createPresentationFramingScratch();
  private readonly frameProfiler = new FrameProfiler();
  private readonly profilerSummaryScratch: MutableFrameProfilerSummary = {
    sampleCount: 0,
    windowSize: 60,
    avgFrameMs: 0,
    maxFrameMs: 0,
    avgSimMs: 0,
    maxSimMs: 0,
    avgRenderMs: 0,
    maxRenderMs: 0,
    avgDrawCalls: 0,
    maxDrawCalls: 0,
    lastDrawCalls: 0,
    lastTriangles: 0,
    activeCars: 1,
    drawCallBudget: SINGLE_CAR_DRAW_CALL_BUDGET,
    withinDrawCallBudget: true,
    budgetUtilizationPct: 0,
  };
  private readonly dynamicScaler = new DynamicQualityScaler();
  private hardwareCapabilities: HdHardwareCapabilities;
  private hdQualitySettings: HdQualitySettings;
  private resolvedHdQuality: ResolvedHdQualityConfig;
  private readonly effectiveHdQualityScratch: MutableResolvedHdQualityConfig;
  private cachedTrackCourse: ResolvedTrackCourse | null = null;
  private cachedAiTrackProfile: AiTrackProfile | null = null;
  private opponentLoadGeneration = 0;
  private activeOpponentAbort: AbortController | null = null;
  private activeOpponentLoadPromise: Promise<void> | null = null;
  private ghostEnabled = true;
  private ghostRecorder: GhostRecorder | null = null;
  private ghostRecorderStandingLapActive = false;
  private ghostRuntime: GhostPlaybackRuntime | null = null;
  private lastRecordedGhost: GhostRecording | null = null;
  private ghostSavedThisSession = false;
  private ghostLoadGeneration = 0;
  private ghostClearGeneration = 0;
  private resetGeneration = 0;
  private activeGhostAbort: AbortController | null = null;
  private readonly pendingGhostOps = new Set<Promise<void>>();
  private savedGhostLoadInFlightForGen: number | null = null;
  private carImpactSfxCooldownSec = 0;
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
  private ps1Width: number;
  private ps1Height: number;
  private ps1Dithering: boolean;
  private crtFilterEnabled: boolean;
  private hdAspectMode: HdAspectMode;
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
    this.ghostStore = options.ghostStore;
    this.ghostEnabled = options.initialGhostEnabled ?? true;
    this.audioMixer = options.audioMixer;
    this.externalMuteControl = options.externalMuteControl === true;
    this.muted = options.audioMixer?.isMuted() ?? false;
    this.controlsAdapter = new DriveControlAdapter({
      inputManager: options.inputManager,
      consumeMute: !this.externalMuteControl,
      ...(options.gamepadProvider !== undefined ? { gamepadProvider: options.gamepadProvider } : {}),
    });
    this.renderMode = options.initialMode ?? 'hd';
    this.ps1Width = options.initialPs1Width ?? DEFAULT_PS1_WIDTH;
    this.ps1Height = options.initialPs1Height ?? DEFAULT_PS1_HEIGHT;
    this.ps1Dithering = options.initialPs1Dithering ?? true;
    this.crtFilterEnabled = options.initialCrtFilterEnabled ?? false;
    this.hdAspectMode = options.initialHdAspectMode ?? DEFAULT_HD_ASPECT_MODE;
    this.hardwareCapabilities = probeHdHardwareCapabilities({ gl: this.gl });
    this.hdQualitySettings = cloneHdQualitySettings(
      options.initialHdQualitySettings ?? DEFAULT_HD_QUALITY_SETTINGS,
    );
    this.resolvedHdQuality = resolveHdQualityConfig(
      this.hdQualitySettings,
      this.hardwareCapabilities,
    );
    this.effectiveHdQualityScratch = createMutableResolvedHdQualityScratch(this.resolvedHdQuality);
    this.dynamicScaler.configureFromResolved(this.resolvedHdQuality);
    this.glContext.setMaxDevicePixelRatio?.(this.resolvedHdQuality.maxDpr);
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
    this.onLapCompleted = options.onLapCompleted;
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
    this.resetGeneration += 1;
    const targetPlayerPose =
      this.sessionMode === 'race' && this.playerGridPose !== null
        ? this.playerGridPose
        : this.spawnPose;
    this.simulation.reset(targetPlayerPose.position, targetPlayerPose.yawRad);
    this.playerBrakeIntensity = 0;
    for (const ai of this.aiRacers) {
      ai.simulation.reset(ai.gridPose.position, ai.gridPose.yawRad);
      ai.controller.reset(ai.gridPose.position);
      ai.lastBrakeIntensity = 0;
    }
    this.simLoop.reset();
    this.elapsedSeconds = 0;
    this.prevWallCollisionCount = 0;
    this.prevLinearVelocity = { x: 0, y: 0, z: 0 };
    this.prevAudioGear = this.simulation.getSnapshot().gear;
    this.carImpactSfxCooldownSec = 0;
    this.ghostSavedThisSession = false;
    this.resetGhostRecorderAndPlayer();
    if (this.sessionMode !== 'race') {
      if (this.ghostRuntime !== null) {
        if (this.ghostEnabled && this.renderer !== null && !this.renderer.hasGhostCar()) {
          this.syncGhostSlotToRenderer();
        }
      } else {
        this.ensureSavedGhostLoaded();
      }
    }
    this.resetRaceTrackers(targetPlayerPose.position, this.sessionMode === 'race');
    this.inputManager.releaseAll();
    this.camera.snapToPose(this.simulation.getPose());
    this.renderCurrentFrame();
    this.emitStateChange();
    this.emitTelemetry();
  }

  public getSessionMode(): DriveSessionMode {
    return this.sessionMode;
  }

  public getGhostEnabled(): boolean {
    return this.ghostEnabled;
  }

  public setGhostEnabled(enabled: boolean): void {
    if (this.disposed || this.ghostEnabled === enabled) {
      return;
    }
    this.ghostEnabled = enabled;
    if (enabled) {
      if (this.ghostRuntime !== null) {
        if (this.sessionMode !== 'race') {
          this.syncGhostSlotToRenderer();
        }
      } else {
        this.ensureSavedGhostLoaded();
      }
    } else {
      this.renderer?.clearGhostCar();
    }
    this.renderCurrentFrame();
    this.emitStateChange();
    this.emitTelemetry();
    this.emitDebugStats();
  }

  public getActiveGhostRecording(): GhostRecording | null {
    return this.ghostRuntime?.recording ?? null;
  }

  public getLastRecordedGhost(): GhostRecording | null {
    return this.lastRecordedGhost;
  }

  public async waitForGhostReady(): Promise<void> {
    while (this.pendingGhostOps.size > 0) {
      await Promise.all(Array.from(this.pendingGhostOps));
    }
  }

  /**
   * Loads an explicit `GhostRecording` into the active session for deterministic lockstep 120 Hz
   * playback (reusing the player's authentic `CarModel`/`CarPhysicsSpec` when matching or loading
   * the ghost's `bodyCode` from `AssetRepository` — zero placeholder assets per §1.1).
   */
  public async loadGhostRecording(recording: GhostRecording | null): Promise<boolean> {
    if (this.disposed) {
      return false;
    }
    if (recording === null) {
      this.clearGhostPlayback();
      this.renderCurrentFrame();
      this.emitStateChange();
      this.emitTelemetry();
      this.emitDebugStats();
      return true;
    }
    if (
      this.collisionIndex === null ||
      this.activeTrackModel === null ||
      this.trackStem === null ||
      recording.trackId !== this.trackStem
    ) {
      return false;
    }

    this.ghostLoadGeneration += 1;
    const ghostGen = this.ghostLoadGeneration;
    const loadGen = this.loadGeneration;
    const clearGen = this.ghostClearGeneration;
    if (this.activeGhostAbort !== null) {
      this.activeGhostAbort.abort('Superseded by newer ghost load');
    }
    const controller = new AbortController();
    this.activeGhostAbort = controller;
    const colIndex = this.collisionIndex;

    let loadedOk = false;
    const task = (async (): Promise<void> => {
      try {
        let carModel: CarModel | null = null;
        let spec: CarPhysicsSpec | null = null;
        let wheelFallbackTexture: IndexedImage | null = null;

        if (
          this.activeCarModel !== null &&
          this.activePhysicsSpec !== null &&
          this.bodyCode === recording.bodyCode &&
          this.carEntry?.carId === recording.carId
        ) {
          carModel = this.activeCarModel;
          spec = this.activePhysicsSpec;
          wheelFallbackTexture = this.activeWheelFallbackTexture;
        } else {
          const matchedCandidate = this.opponentCandidates.find(
            (c) => c.carEntry.carId === recording.carId,
          );
          const candidateEntry = matchedCandidate?.carEntry ?? this.carEntry;
          if (candidateEntry === null) {
            return;
          }
          const ghostCarLoaded = await this.assetRepository.getCarModelWithFallback(
            recording.bodyCode,
            this.isNightTrack ? 'night' : 'day',
            { signal: controller.signal },
          );
          carModel = ghostCarLoaded.carModel;
          if (
            this.disposed ||
            ghostGen !== this.ghostLoadGeneration ||
            loadGen !== this.loadGeneration ||
            clearGen !== this.ghostClearGeneration
          ) {
            return;
          }
          const maxSlots = carModel.texture?.source.colorCount ?? 1;
          const clampedSlot = Math.max(0, Math.min(recording.paintIndex, Math.max(0, maxSlots - 1)));
          if (
            !hasCdpWheelPalette(carModel, clampedSlot) &&
            this.assetRepository.wheelAssetIndex.getCount() > 0
          ) {
            const wheelPath = this.assetRepository.wheelAssetIndex.getPathByIndex(
              candidateEntry.carId,
            );
            if (wheelPath !== null) {
              wheelFallbackTexture = await this.assetRepository
                .getWheelTexture(wheelPath, { signal: controller.signal })
                .catch(() => null);
              if (
                this.disposed ||
                ghostGen !== this.ghostLoadGeneration ||
                loadGen !== this.loadGeneration ||
                clearGen !== this.ghostClearGeneration
              ) {
                return;
              }
            }
          }
          spec = buildCarPhysicsSpec(candidateEntry, { carModel });
        }

        if (
          this.disposed ||
          ghostGen !== this.ghostLoadGeneration ||
          loadGen !== this.loadGeneration ||
          clearGen !== this.ghostClearGeneration ||
          carModel === null ||
          spec === null
        ) {
          return;
        }

        const maxSlots = carModel.texture?.source.colorCount ?? 1;
        const clampedSlot = Math.max(0, Math.min(recording.paintIndex, Math.max(0, maxSlots - 1)));
        const ghostSim = new VehicleSimulation(spec, colIndex, {
          initialPosition: recording.spawnPose.position,
          initialYawRad: recording.spawnPose.yawRad,
          transmissionMode: recording.transmissionMode,
          absEnabled: recording.absEnabled,
        });
        const ghostPlayer = new GhostPlayer(recording);
        this.ghostRuntime = {
          recording,
          player: ghostPlayer,
          carModel,
          colorSlotIndex: clampedSlot,
          wheelFallbackTexture,
          spec,
          simulation: ghostSim,
        };
        if (this.ghostEnabled && this.sessionMode !== 'race') {
          this.syncGhostSlotToRenderer();
        } else {
          this.renderer?.clearGhostCar();
        }
        loadedOk = true;
        this.renderCurrentFrame();
        this.emitStateChange();
        this.emitTelemetry();
        this.emitDebugStats();
      } catch (error: unknown) {
        if (error instanceof Error && error.name === 'AbortError') {
          return;
        }
      }
    })().finally(() => {
      if (this.activeGhostAbort === controller) {
        this.activeGhostAbort = null;
      }
    });

    await this.trackGhostOp(task);
    return loadedOk;
  }

  /**
   * Returns ordered race standings (`1..N`) suitable for HUD & Race Results screens (`M10.7`).
   */
  public getRaceStandingsSnapshot(): readonly DriveRaceStandingRow[] {
    if (this.lapTracker === null || this.raceStandings === null) {
      return [];
    }
    const labelById = new Map<string, string>();
    labelById.set('player', this.carEntry?.name.displayName ?? 'Player');
    for (const ai of this.aiRacers) {
      labelById.set(ai.id, ai.carEntry.name.displayName);
    }

    const ordered = this.raceStandings.getStandings();
    return ordered.map((s) => {
      const lap = this.lapTracker!.hasRacer(s.racerId)
        ? this.lapTracker!.getRacerSnapshot(s.racerId)
        : null;
      return {
        racerId: s.racerId,
        position: s.position,
        label: labelById.get(s.racerId) ?? s.racerId,
        isPlayer: s.racerId === 'player',
        completedLaps: lap?.completedLaps ?? s.completedLaps,
        bestLapTimeSec: lap?.bestLapTimeSec ?? null,
        finishTimeSec: lap?.finishTimeSec ?? s.finishTimeSec,
        totalRaceTimeSec: lap?.totalRaceTimeSec ?? this.elapsedSeconds,
        finished: lap?.finished ?? s.finished,
        lapTimesSec: lap?.lapTimesSec ?? [],
      };
    });
  }

  /**
   * Returns verified E3 track course topology (closed circuit vs. point-to-point jump strip).
   */
  public getTrackCourseSummary(): DriveTrackCourseSummary | null {
    const course = this.getOrBuildTrackCourse(this.activeTrackModel);
    if (course === null) {
      return null;
    }
    return {
      isClosedCircuit: !course.hasJumpReturnEdge,
      hasJumpReturnEdge: course.hasJumpReturnEdge,
      totalLengthMeters: course.totalLengthMeters,
    };
  }

  /**
   * Enters `'time-trial'` mode (single-car timed laps with automatic ghost recording & playback).
   */
  public startTimeTrial(options?: { readonly ghostEnabled?: boolean }): void {
    if (this.disposed) {
      return;
    }
    if (options?.ghostEnabled !== undefined) {
      this.ghostEnabled = options.ghostEnabled;
    }
    this.resetGeneration += 1;
    this.sessionMode = 'time-trial';
    this.clearAiOpponents();
    this.ghostSavedThisSession = false;
    if (this.simulation !== null) {
      this.simulation.reset(this.spawnPose.position, this.spawnPose.yawRad);
      this.simLoop.reset();
      this.elapsedSeconds = 0;
      this.prevWallCollisionCount = 0;
      this.prevLinearVelocity = { x: 0, y: 0, z: 0 };
      this.prevAudioGear = this.simulation.getSnapshot().gear;
      this.carImpactSfxCooldownSec = 0;
      this.inputManager.releaseAll();
      this.camera.snapToPose(this.simulation.getPose());
      this.initRaceTrackersForTrack(this.activeTrackModel, this.spawnPose.position, false);
      this.resetGhostRecorderAndPlayer();
      if (this.ghostRuntime !== null) {
        if (this.ghostEnabled) {
          this.syncGhostSlotToRenderer();
        } else {
          this.renderer?.clearGhostCar();
        }
      } else {
        if (!this.ghostEnabled) {
          this.renderer?.clearGhostCar();
        }
        this.ensureSavedGhostLoaded();
      }
      this.renderCurrentFrame();
    } else {
      this.raceStateMachine.reset({
        targetLaps: this.targetLaps,
        countdownSeconds: this.countdownSeconds,
      });
    }
    this.emitStateChange();
    this.emitTelemetry();
    this.emitDebugStats();
  }

  /**
   * Registers the authentic `CarCatalog` candidate pool used to pick 5 `PS / kg`-matched AI
   * opponents in Race mode (zero placeholder assets per §1.1).
   */
  public setOpponentCandidates(candidates: readonly RaceOpponentCandidate[]): void {
    this.opponentCandidates = [...candidates];
  }

  /**
   * Resolves once any in-flight async opponent asset loading has settled (or immediately if idle).
   */
  public async waitForOpponentsReady(): Promise<void> {
    if (this.activeOpponentLoadPromise !== null) {
      await this.activeOpponentLoadPromise;
    }
  }

  /**
   * Switches between `'free-drive'` (single-car immediate driving with live lap/best timing) and
   * `'race'` (6-car timed multi-lap race on closed circuits with `Grid -> Countdown -> Racing -> Finished`).
   */
  public setSessionMode(mode: DriveSessionMode): void {
    if (this.disposed || this.sessionMode === mode) {
      return;
    }
    if (mode === 'time-trial') {
      this.startTimeTrial();
      return;
    }
    this.sessionMode = mode;
    if (mode === 'free-drive') {
      this.resetGeneration += 1;
      this.clearAiOpponents();
      this.ghostSavedThisSession = false;
      if (this.simulation !== null) {
        this.simulation.reset(this.spawnPose.position, this.spawnPose.yawRad);
        this.simLoop.reset();
        this.elapsedSeconds = 0;
        this.prevWallCollisionCount = 0;
        this.prevLinearVelocity = { x: 0, y: 0, z: 0 };
        this.prevAudioGear = this.simulation.getSnapshot().gear;
        this.carImpactSfxCooldownSec = 0;
        this.inputManager.releaseAll();
        this.camera.snapToPose(this.simulation.getPose());
        this.initRaceTrackersForTrack(this.activeTrackModel, this.spawnPose.position, false);
        this.resetGhostRecorderAndPlayer();
        if (this.ghostRuntime !== null) {
          if (this.ghostEnabled) {
            this.syncGhostSlotToRenderer();
          } else {
            this.renderer?.clearGhostCar();
          }
        } else {
          this.ensureSavedGhostLoaded();
        }
        this.renderCurrentFrame();
      } else {
        this.raceStateMachine.reset({
          targetLaps: this.targetLaps,
          countdownSeconds: this.countdownSeconds,
        });
      }
      this.emitStateChange();
      this.emitTelemetry();
      this.emitDebugStats();
      return;
    }

    this.startRace({
      targetLaps: this.targetLaps,
      countdownSeconds: this.countdownSeconds,
      autoStartCountdown: true,
    });
  }

  /**
   * Enters `'race'` mode, places the player (and 5 AI opponents on closed circuits when catalog
   * candidates are available) on the standing grid, and starts (or holds in `grid`) the race.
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
    this.resetGeneration += 1;
    this.sessionMode = 'race';
    this.ghostRecorderStandingLapActive = false;
    this.ghostSavedThisSession = false;
    this.renderer?.clearGhostCar();
    const autoStart = options?.autoStartCountdown !== false;

    if (this.simulation !== null && this.activeTrackModel !== null) {
      const course = this.getOrBuildTrackCourse(this.activeTrackModel);
      const canSpawnOpponents =
        course !== null &&
        !course.hasJumpReturnEdge &&
        course.centerline.length >= 4 &&
        this.opponentCandidates.length > 0 &&
        this.carEntry !== null &&
        this.bodyCode !== null;

      if (canSpawnOpponents) {
        if (this.aiRacers.length > 0 && this.playerGridPose !== null) {
          this.resetRaceGridSynchronously(autoStart);
          this.emitStateChange();
          this.emitTelemetry();
          return;
        }
        // Hold cleanly in Grid while authentic opponent CDO/CDP models load asynchronously.
        this.simulation.reset(this.spawnPose.position, this.spawnPose.yawRad);
        this.simLoop.reset();
        this.elapsedSeconds = 0;
        this.prevWallCollisionCount = 0;
        this.prevLinearVelocity = { x: 0, y: 0, z: 0 };
        this.prevAudioGear = this.simulation.getSnapshot().gear;
        this.carImpactSfxCooldownSec = 0;
        this.inputManager.releaseAll();
        this.initRaceTrackersForTrack(this.activeTrackModel, this.spawnPose.position, false);
        this.camera.snapToPose(this.simulation.getPose());
        this.renderCurrentFrame();
        this.emitStateChange();
        this.emitTelemetry();
        void this.loadRaceOpponentsForCurrentSession(autoStart);
        return;
      }

      // Single-car Race fallback (straight-line jump-edge strips or no opponent catalog provided).
      this.clearAiOpponents();
      this.simulation.reset(this.spawnPose.position, this.spawnPose.yawRad);
      this.simLoop.reset();
      this.elapsedSeconds = 0;
      this.prevWallCollisionCount = 0;
      this.prevLinearVelocity = { x: 0, y: 0, z: 0 };
      this.prevAudioGear = this.simulation.getSnapshot().gear;
      this.carImpactSfxCooldownSec = 0;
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
    this.renderCurrentFrame();
    this.emitStateChange();
  }

  public setCrtFilterEnabled(enabled: boolean): void {
    if (this.disposed || this.crtFilterEnabled === enabled) {
      return;
    }
    this.crtFilterEnabled = enabled;
    this.renderCurrentFrame();
    this.emitStateChange();
  }

  public setHdAspectMode(mode: HdAspectMode): void {
    if (this.disposed || this.hdAspectMode === mode) {
      return;
    }
    this.hdAspectMode = mode;
    this.renderCurrentFrame();
    this.emitStateChange();
    this.emitDebugStats();
  }

  public setHdQualitySettings(settings: HdQualitySettings): void {
    if (this.disposed) {
      return;
    }
    this.hdQualitySettings = cloneHdQualitySettings(settings);
    this.resolvedHdQuality = resolveHdQualityConfig(
      this.hdQualitySettings,
      this.hardwareCapabilities,
    );
    this.dynamicScaler.configureFromResolved(this.resolvedHdQuality);
    applyDynamicQualityStepDownInto(
      this.resolvedHdQuality,
      this.dynamicScaler.fillState(),
      this.effectiveHdQualityScratch,
    );
    this.glContext.setMaxDevicePixelRatio?.(this.resolvedHdQuality.maxDpr);
    this.renderCurrentFrame();
    this.emitStateChange();
    this.emitDebugStats();
  }

  public setHdQualityPreset(preset: HdQualityPresetId): void {
    if (this.disposed) {
      return;
    }
    this.setHdQualitySettings({
      preset,
      overrides: this.hdQualitySettings.overrides,
    });
  }

  public getDynamicScaleState(): DynamicScaleState {
    return this.dynamicScaler.getSnapshot();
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
    readonly opponentCandidates?: readonly RaceOpponentCandidate[];
  }): Promise<boolean> {
    if (this.disposed) {
      return false;
    }

    const normalizedBody = params.bodyCode.trim().toLowerCase();
    const normalizedStem = params.trackStem.trim().toLowerCase();
    const requestedSlot = params.colorSlotIndex ?? 0;
    if (params.opponentCandidates !== undefined) {
      this.opponentCandidates = [...params.opponentCandidates];
    }

    this.loadGeneration += 1;
    const generation = this.loadGeneration;
    this.clearAiOpponents();
    this.clearGhostPlayback();
    this.ghostRecorder = null;
    this.lastRecordedGhost = null;
    this.ghostSavedThisSession = false;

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

      const [trackModel, engineAudioBundle, raceSfxBank] = await Promise.all([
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

      const trackEnv = analyzeTrackEnvironment(trackModel);
      const preferredVariant: CarTextureVariant = trackEnv.isNight ? 'night' : 'day';
      const { carModel, resolvedVariant } = await this.assetRepository.getCarModelWithFallback(
        normalizedBody,
        preferredVariant,
        { signal: controller.signal },
      );
      if (this.disposed || generation !== this.loadGeneration) {
        return false;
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
      this.isNightTrack = trackEnv.isNight;
      this.carVariant = resolvedVariant;
      this.playerBrakeIntensity = 0;
      this.cachedTrackCourse = null;
      this.cachedAiTrackProfile = null;
      this.activePhysicsSpec = spec;
      this.collisionIndex = colIndex;
      this.spawnPose = spawn;
      this.playerGridPose = null;
      this.simulation = sim;
      this.playerCollisionBody = sim.createCarCollisionBody('player');
      this.simLoop.reset();
      this.activeCarIsTurbo = isStockTurbo;
      this.pendingEngineAudioBundle = engineAudioBundle;
      if (raceSfxBank !== null) {
        this.pendingRaceSfxBank = raceSfxBank;
      }
      const initialSimSnap = sim.getSnapshot();
      this.prevWallCollisionCount = initialSimSnap.wallCollisionCount;
      this.prevLinearVelocity = { ...initialSimSnap.linearVelocity };
      this.prevAudioGear = initialSimSnap.gear;
      this.carImpactSfxCooldownSec = 0;
      this.ensureAudioAttached();
      this.colorSlotIndex = clampedSlot;
      this.elapsedSeconds = 0;
      this.ghostRecorder = this.createGhostRecorderForSession(spawn);
      this.ghostRecorderStandingLapActive =
        this.ghostRecorder !== null && this.sessionMode !== 'race';

      const course = this.getOrBuildTrackCourse(trackModel);
      const shouldSpawnOpponents =
        this.sessionMode === 'race' &&
        course !== null &&
        !course.hasJumpReturnEdge &&
        course.centerline.length >= 4 &&
        this.opponentCandidates.length > 0;
      this.initRaceTrackersForTrack(
        trackModel,
        spawn.position,
        this.sessionMode === 'race' && !shouldSpawnOpponents,
      );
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
        renderer.clearOpponentCars();
        renderer.clearGhostCar();
      } else {
        this.renderer?.dispose();
        this.renderer = null;
      }

      this.renderCurrentFrame();
      this.emitStateChange();
      this.emitTelemetry();
      this.emitDebugStats();

      if (shouldSpawnOpponents) {
        void this.loadRaceOpponentsForCurrentSession(true);
      }
      if (this.ghostStore !== undefined) {
        this.ensureSavedGhostLoaded();
      }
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
      const keyFLatched = this.inputManager.consumeCodePress('KeyF');
      if ((keyFDown && !this.prevDebugFreeCamKeyDown) || (keyFLatched && (!this.prevDebugFreeCamKeyDown || !keyFDown))) {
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

    const frameStartMs = this.now();
    const currentSpeedMps = this.simulation?.getLiveSpeedMps() ?? 0;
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
    let renderOpponents: readonly DriveOpponentCarRenderInstance[] | undefined;
    let renderGhost: DriveGhostCarRenderInstance | undefined;
    let phaseChanged = false;
    let simStepMs = 0;
    if (this.simulation !== null && !this.loading) {
      if (!this.paused) {
        const simStartMs = this.now();
        const sim = this.simulation;
        const prevPhase = this.raceStateMachine.getPhase();
        let lastPlayerThrottle = 0;
        let maxPlayerCarImpactClosing = 0;

        if (this.carImpactSfxCooldownSec > 0) {
          this.carImpactSfxCooldownSec = Math.max(0, this.carImpactSfxCooldownSec - safeDt);
        }

        const stepResult = this.simLoop.advance(safeDt, (dt) => {
          const isRaceMode = this.sessionMode === 'race';
          const effectiveControls = this.resolveControlsForRacePhase(frameInput.controls);
          lastPlayerThrottle = effectiveControls.throttle;
          const raceStateBefore = isRaceMode ? this.raceStateMachine.getState() : null;
          const launchLocked = raceStateBefore?.launchLocked === true;
          const isRacingTick = !isRaceMode || raceStateBefore?.phase === 'racing';

          if (isRaceMode) {
            this.raceStateMachine.step(dt);
          }

          // 1. Step AI controllers & vehicles in lockstep with player at 120 Hz (zero per-tick allocs).
          const aiCount = this.aiRacers.length;
          if (aiCount > 0) {
            this.syncNearbyCarsScratch();
            this.aiStepOptsScratch.launchLocked = launchLocked;
            for (let i = 0; i < aiCount; i += 1) {
              const ai = this.aiRacers[i]!;
              ai.simulation.fillAiVehicleState(this.aiStateScratch);
              this.aiStepOptsScratch.finished =
                this.lapTracker !== null && this.lapTracker.isRacerFinished(ai.id);
              const aiControls = ai.controller.step(
                this.aiStateScratch,
                this.nearbyScratch,
                dt,
                this.aiStepOptsScratch,
              );
              ai.lastBrakeIntensity = computeBrakeLightIntensity(
                aiControls.brake,
                aiControls.handbrake,
                this.aiStateScratch.gear,
                launchLocked,
              );
              ai.simulation.stepFixed(aiControls, dt);
            }
          }

          if (!launchLocked && this.sessionMode !== 'race') {
            if (this.ghostRecorder !== null && this.ghostRecorderStandingLapActive) {
              this.ghostRecorder.recordTick(effectiveControls);
            }
            if (
              this.ghostEnabled &&
              this.ghostRuntime !== null &&
              !this.ghostRuntime.player.isFinished()
            ) {
              const ghostControls = this.ghostRuntime.player.stepTick();
              this.ghostRuntime.simulation.stepFixed(ghostControls, dt);
            }
          }

          this.playerBrakeIntensity = computeBrakeLightIntensity(
            effectiveControls.brake,
            effectiveControls.handbrake,
            sim.getLiveGear(),
            launchLocked,
          );
          sim.stepFixed(effectiveControls, dt);

          // 2. Horizontal OBB car-to-car collision resolution + immediate swept wall-sandwich clamping.
          if (aiCount > 0 && !launchLocked && this.playerCollisionBody !== null) {
            sim.syncCarCollisionBody(this.playerCollisionBody);
            for (let i = 0; i < aiCount; i += 1) {
              const ai = this.aiRacers[i]!;
              ai.simulation.syncCarCollisionBody(ai.collisionBody);
            }
            const colSummary = resolveMultiCarCollisions(
              this.collisionBodies,
              2,
              this.collisionSummaryScratch,
            );
            if (colSummary.pairCollisionCount > 0) {
              if (this.playerCollisionBody.collided) {
                sim.applyExternalCarCollisionResponse(
                  this.playerCollisionBody.deltaPosX,
                  this.playerCollisionBody.deltaPosZ,
                  this.playerCollisionBody.deltaVelX,
                  this.playerCollisionBody.deltaVelZ,
                  this.playerCollisionBody.deltaYawRate,
                );
              }
              for (let i = 0; i < aiCount; i += 1) {
                const ai = this.aiRacers[i]!;
                if (ai.collisionBody.collided) {
                  ai.simulation.applyExternalCarCollisionResponse(
                    ai.collisionBody.deltaPosX,
                    ai.collisionBody.deltaPosZ,
                    ai.collisionBody.deltaVelX,
                    ai.collisionBody.deltaVelZ,
                    ai.collisionBody.deltaYawRate,
                  );
                }
              }
              if (colSummary.playerMaxClosingSpeedMps > maxPlayerCarImpactClosing) {
                maxPlayerCarImpactClosing = colSummary.playerMaxClosingSpeedMps;
              }
            }
          }

          // 3. Per-tick lap & standings tracking for player + all AI opponents (zero alloc steady-state).
          this.stepAllRacersTracking(
            sim.getLivePosePosition(),
            sim.getLivePoseOrientation(),
            dt,
            isRacingTick,
          );
        });

        simStepMs = Math.max(0, this.now() - simStartMs);
        this.elapsedSeconds += safeDt;
        const alpha = stepResult.alpha;
        renderPose = sim.fillInterpolatedPose(alpha, this.playerPoseScratch);
        sim.fillInterpolatedWheelStates(alpha, this.playerWheelsScratch);
        renderWheels = this.playerWheelsScratch;
        renderOpponents = this.buildInterpolatedOpponentRenderList(alpha);
        renderGhost = this.buildInterpolatedGhostRenderInstance(alpha);
        const simSnap = sim.getSnapshot();
        phaseChanged =
          this.sessionMode === 'race' && this.raceStateMachine.getPhase() !== prevPhase;
        this.camera.update(renderPose, safeDt, simSnap.linearVelocity);
        this.updateAudioFromSimulation(simSnap, lastPlayerThrottle, maxPlayerCarImpactClosing);
      } else {
        this.silenceAudio();
        renderPose = this.simulation.fillInterpolatedPose(1, this.playerPoseScratch);
        this.simulation.fillInterpolatedWheelStates(1, this.playerWheelsScratch);
        renderWheels = this.playerWheelsScratch;
        renderOpponents = this.buildInterpolatedOpponentRenderList(1);
        renderGhost = this.buildInterpolatedGhostRenderInstance(1);
      }
    } else {
      this.silenceAudio();
    }

    const renderStartMs = this.now();
    this.renderCurrentFrame(
      renderPose ?? undefined,
      renderWheels ?? undefined,
      renderOpponents,
      renderGhost,
    );
    const renderEndMs = this.now();
    const renderMs = Math.max(0, renderEndMs - renderStartMs);
    const totalFrameMs = Math.max(0, renderEndMs - frameStartMs);
    const activeCars =
      1 + this.aiRacers.length + (renderGhost !== undefined ? 1 : 0);
    this.frameProfiler.recordFrame(
      totalFrameMs,
      simStepMs,
      renderMs,
      this.lastRenderStats.drawCalls,
      this.lastRenderStats.renderedTriangles,
      activeCars,
    );
    if (this.renderMode === 'hd' && this.resolvedHdQuality.dynamicResolution) {
      const summary = this.frameProfiler.fillSummary(this.profilerSummaryScratch);
      const scaleState = this.dynamicScaler.update(summary, safeDt);
      applyDynamicQualityStepDownInto(
        this.resolvedHdQuality,
        scaleState,
        this.effectiveHdQualityScratch,
      );
    }
    if (phaseChanged) {
      this.emitStateChange();
    }
    this.emitTelemetry();
  }

  public renderCurrentFrame(
    poseOverride?: VehiclePose,
    wheelStatesOverride?: DriveWheelRenderTuple,
    opponentsOverride?: readonly DriveOpponentCarRenderInstance[],
    ghostOverride?: DriveGhostCarRenderInstance,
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
      this.syncOpponentSlotsToRenderer(renderer);
      if (this.ghostEnabled && this.sessionMode !== 'race') {
        this.syncGhostSlotToRenderer(renderer);
      }
    }

    const { width, height } = this.glContext.getSize();
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);

    const framing = computePresentationFramingInto(
      this.framingScratch,
      safeW,
      safeH,
      this.renderMode,
      this.ps1Width,
      this.ps1Height,
      this.hdAspectMode,
    );
    this.camera.setAspect(framing.cameraAspect);
    this.freeCamera.setAspect(framing.cameraAspect);

    let wheelStates: DriveWheelRenderTuple;
    if (wheelStatesOverride !== undefined) {
      wheelStates = wheelStatesOverride;
    } else {
      this.simulation.fillInterpolatedWheelStates(1, this.playerWheelsScratch);
      wheelStates = this.playerWheelsScratch;
    }
    const pose =
      poseOverride ?? this.simulation.fillInterpolatedPose(1, this.playerPoseScratch);
    const opponents =
      opponentsOverride ??
      (this.aiRacers.length > 0 ? this.buildInterpolatedOpponentRenderList(1) : undefined);
    const ghost = ghostOverride ?? this.buildInterpolatedGhostRenderInstance(1);
    const activeCamera = this.debugFreeCamActive ? this.freeCamera : this.camera;

    this.renderOptionsScratch.wireframe = this.wireframe;
    this.renderOptionsScratch.ps1VertexSnap = this.ps1VertexSnap;
    this.renderOptionsScratch.ps1AffineMapping = this.ps1AffineMapping;
    this.renderOptionsScratch.ps1Dithering = this.ps1Dithering;
    this.renderOptionsScratch.ps1Quantize15Bit = this.ps1Dithering;
    this.renderOptionsScratch.crtFilter = this.crtFilterEnabled;
    this.renderOptionsScratch.hdAspectMode = this.hdAspectMode;
    this.renderOptionsScratch.hdRenderScale = this.dynamicScaler.getRenderScale();
    this.renderOptionsScratch.msaaSamples = this.effectiveHdQualityScratch.msaaSamples;
    this.renderOptionsScratch.hdAnisotropy = this.effectiveHdQualityScratch.anisotropy;
    this.renderOptionsScratch.alphaToCoverage = this.effectiveHdQualityScratch.alphaToCoverage;
    this.renderOptionsScratch.trackMicroBump = this.effectiveHdQualityScratch.trackMicroBump;
    this.renderOptionsScratch.paintClearcoat = this.effectiveHdQualityScratch.paintClearcoat;
    this.renderOptionsScratch.reflectionMode = this.effectiveHdQualityScratch.reflectionMode;
    this.renderOptionsScratch.wheelSpinBlur = this.effectiveHdQualityScratch.wheelSpinBlur;
    this.renderOptionsScratch.dynamicLights = this.effectiveHdQualityScratch.dynamicLights;
    this.renderOptionsScratch.nightLightsEnabled = this.isNightTrack;
    this.renderOptionsScratch.brakeIntensity = this.playerBrakeIntensity;
    this.renderOptionsScratch.headlightProjection =
      this.effectiveHdQualityScratch.headlightProjection;
    this.renderOptionsScratch.wheelStates = wheelStates;
    if (opponents !== undefined) {
      this.renderOptionsScratch.opponents = opponents;
    } else {
      delete this.renderOptionsScratch.opponents;
    }
    if (ghost !== undefined) {
      this.renderOptionsScratch.ghost = ghost;
    } else {
      delete this.renderOptionsScratch.ghost;
    }

    this.lastRenderStats = renderer.render(
      activeCamera,
      pose,
      this.activePhysicsSpec.comHeightMeters,
      safeW,
      safeH,
      this.renderOptionsScratch,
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
      isNightTrack: this.isNightTrack,
      carVariant: this.carVariant,
      colorSlotIndex: this.colorSlotIndex,
      renderMode: this.renderMode,
      ps1Width: this.ps1Width,
      ps1Height: this.ps1Height,
      ps1Dithering: this.ps1Dithering,
      crtFilterEnabled: this.crtFilterEnabled,
      hdAspectMode: this.hdAspectMode,
      hdQualitySettings: this.hdQualitySettings,
      resolvedHdQuality: this.resolvedHdQuality,
      dynamicRenderScale: this.dynamicScaler.getRenderScale(),
      ps1VertexSnap: this.ps1VertexSnap,
      ps1AffineMapping: this.ps1AffineMapping,
      wireframe: this.wireframe,
      transmissionMode: this.transmissionMode,
      absEnabled: this.absEnabled,
      sessionMode: this.sessionMode,
      racePhase: this.sessionMode === 'race' ? this.raceStateMachine.getPhase() : 'racing',
      targetLaps: this.targetLaps,
      ghostEnabled: this.ghostEnabled,
      ghostAvailable: this.ghostRuntime !== null,
      ghostBestLapTimeSec: this.ghostRuntime?.recording.bestLapTimeSec ?? null,
      ghostSavedThisSession: this.ghostSavedThisSession,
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
      renderStats: { ...this.lastRenderStats },
      profiler: this.frameProfiler.getSnapshot(),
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
    this.clearAiOpponents();
    this.clearGhostPlayback();
    this.ghostRecorder = null;
    this.lastRecordedGhost = null;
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
    this.cachedTrackCourse = null;
    this.cachedAiTrackProfile = null;
    this.activePhysicsSpec = null;
    this.collisionIndex = null;
    this.simulation = null;
    this.playerCollisionBody = null;
    this.playerGridPose = null;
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
    this.hardwareCapabilities = probeHdHardwareCapabilities({ gl: this.gl, forceRefresh: true });
    this.resolvedHdQuality = resolveHdQualityConfig(
      this.hdQualitySettings,
      this.hardwareCapabilities,
    );
    this.dynamicScaler.configureFromResolved(this.resolvedHdQuality);
    applyDynamicQualityStepDownInto(
      this.resolvedHdQuality,
      this.dynamicScaler.fillState(),
      this.effectiveHdQualityScratch,
    );
    this.glContext.setMaxDevicePixelRatio?.(this.resolvedHdQuality.maxDpr);
    this.lastGlError = {
      code: GL_NO_ERROR_CODE,
      name: 'NO_ERROR',
      hasError: false,
    };

    if (this.bodyCode !== null) {
      this.activeCarModel =
        this.assetRepository.getCachedCarModel(this.bodyCode, this.carVariant) ??
        this.activeCarModel;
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
        this.syncOpponentSlotsToRenderer(renderer);
        if (this.ghostEnabled && this.sessionMode !== 'race') {
          this.syncGhostSlotToRenderer(renderer);
        }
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
      msaa: this.resolvedHdQuality.msaaSamples >= 2,
      maxSamples: Math.max(1, this.resolvedHdQuality.msaaSamples),
      hdAnisotropy: this.resolvedHdQuality.anisotropy,
      ps1InternalWidth: this.ps1Width,
      ps1InternalHeight: this.ps1Height,
      crtFilter: this.crtFilterEnabled,
      hdAspectMode: this.hdAspectMode,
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
    playerCarImpactClosingMps = 0,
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
      } else if (
        playerCarImpactClosingMps >= CAR_COLLISION_AUDIO_THRESHOLD_MPS &&
        this.carImpactSfxCooldownSec <= 0
      ) {
        this.vehicleSfx.triggerWallImpact(playerCarImpactClosingMps);
        this.carImpactSfxCooldownSec = CAR_IMPACT_SFX_COOLDOWN_SECONDS;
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

  private getOrBuildTrackCourse(track: TrackModel | null): ResolvedTrackCourse | null {
    if (track === null) {
      return null;
    }
    if (this.cachedTrackCourse !== null && this.activeTrackModel === track) {
      return this.cachedTrackCourse;
    }
    const course = resolveTrackCourse(track);
    if (this.activeTrackModel === track) {
      this.cachedTrackCourse = course;
    }
    return course;
  }

  private getOrBuildAiTrackProfile(
    course: ResolvedTrackCourse,
    collisionIndex: CollisionIndex,
  ): AiTrackProfile {
    if (this.cachedAiTrackProfile !== null) {
      return this.cachedAiTrackProfile;
    }
    const profile = buildAiTrackProfile(course, { collisionIndex });
    this.cachedAiTrackProfile = profile;
    return profile;
  }

  private clearAiOpponents(): void {
    this.opponentLoadGeneration += 1;
    if (this.activeOpponentAbort !== null) {
      this.activeOpponentAbort.abort('Cleared race opponents');
      this.activeOpponentAbort = null;
    }
    this.activeOpponentLoadPromise = null;
    this.aiRacers = [];
    this.playerGridPose = null;
    this.collisionBodies = this.playerCollisionBody !== null ? [this.playerCollisionBody] : [];
    this.nearbyScratch = [];
    this.renderOpponentsScratch = [];
    this.renderer?.clearOpponentCars();
  }

  private syncOpponentSlotsToRenderer(renderer: DriveRenderer): void {
    if (this.aiRacers.length === 0) {
      renderer.clearOpponentCars();
      return;
    }
    const assets: DriveOpponentCarAsset[] = this.aiRacers.map((ai) => ({
      id: ai.id,
      carModel: ai.carModel,
      colorSlotIndex: ai.colorSlotIndex,
      wheelFallbackTexture: ai.wheelFallbackTexture,
    }));
    renderer.setOpponentCars(assets);
  }

  private resetRaceGridSynchronously(autoStartCountdown: boolean): void {
    if (this.simulation === null || this.playerGridPose === null) {
      return;
    }
    this.simulation.reset(this.playerGridPose.position, this.playerGridPose.yawRad);
    this.playerBrakeIntensity = 0;
    for (const ai of this.aiRacers) {
      ai.simulation.reset(ai.gridPose.position, ai.gridPose.yawRad);
      ai.controller.reset(ai.gridPose.position);
      ai.lastBrakeIntensity = 0;
    }
    this.simLoop.reset();
    this.elapsedSeconds = 0;
    this.prevWallCollisionCount = 0;
    this.prevLinearVelocity = { x: 0, y: 0, z: 0 };
    this.prevAudioGear = this.simulation.getSnapshot().gear;
    this.carImpactSfxCooldownSec = 0;
    this.inputManager.releaseAll();
    this.camera.snapToPose(this.simulation.getPose());
    this.initRaceTrackersForTrack(
      this.activeTrackModel,
      this.playerGridPose.position,
      autoStartCountdown,
    );
    this.renderCurrentFrame();
  }

  private async loadRaceOpponentsForCurrentSession(autoStartCountdown: boolean): Promise<void> {
    if (
      this.disposed ||
      this.sessionMode !== 'race' ||
      this.activeTrackModel === null ||
      this.collisionIndex === null ||
      this.activePhysicsSpec === null ||
      this.simulation === null ||
      this.carEntry === null ||
      this.bodyCode === null
    ) {
      return;
    }

    const course = this.getOrBuildTrackCourse(this.activeTrackModel);
    if (course === null || course.hasJumpReturnEdge || course.centerline.length < 4) {
      return;
    }

    this.opponentLoadGeneration += 1;
    const oppGen = this.opponentLoadGeneration;
    const loadGen = this.loadGeneration;
    if (this.activeOpponentAbort !== null) {
      this.activeOpponentAbort.abort('Superseded by newer opponent load');
    }
    const controller = new AbortController();
    this.activeOpponentAbort = controller;

    const playerCar = this.carEntry;
    const playerBodyCode = this.bodyCode;
    const playerSpec = this.activePhysicsSpec;
    const colIndex = this.collisionIndex;
    const trackModel = this.activeTrackModel;

    const task = (async (): Promise<void> => {
      // Request extra ranked candidates so any failing CDO/CDP skips cleanly to the next valid catalog entry.
      const poolSize = Math.min(
        Math.max(DEFAULT_RACE_OPPONENT_COUNT, Math.min(12, this.opponentCandidates.length)),
        12,
      );
      const rankedOpponents = selectRaceOpponents({
        playerCar,
        playerBodyCode,
        playerColorSlotIndex: this.colorSlotIndex,
        candidates: this.opponentCandidates,
        count: poolSize,
      });

      const loaded: {
        readonly selected: (typeof rankedOpponents)[number];
        readonly carModel: CarModel;
        readonly colorSlotIndex: number;
        readonly wheelFallbackTexture: IndexedImage | null;
        readonly spec: CarPhysicsSpec;
      }[] = [];

      for (const candidate of rankedOpponents) {
        if (loaded.length >= DEFAULT_RACE_OPPONENT_COUNT) {
          break;
        }
        if (
          this.disposed ||
          oppGen !== this.opponentLoadGeneration ||
          loadGen !== this.loadGeneration ||
          this.sessionMode !== 'race'
        ) {
          return;
        }
        try {
          const oppLoaded = await this.assetRepository.getCarModelWithFallback(
            candidate.bodyCode,
            this.isNightTrack ? 'night' : 'day',
            { signal: controller.signal },
          );
          const carModel = oppLoaded.carModel;
          if (
            this.disposed ||
            oppGen !== this.opponentLoadGeneration ||
            loadGen !== this.loadGeneration ||
            this.sessionMode !== 'race'
          ) {
            return;
          }
          const maxSlots = carModel.texture?.source.colorCount ?? 1;
          const clampedSlot = candidate.colorSlotIndex % Math.max(1, maxSlots);

          let wheelFallbackTexture: IndexedImage | null = null;
          if (
            !hasCdpWheelPalette(carModel, clampedSlot) &&
            this.assetRepository.wheelAssetIndex.getCount() > 0
          ) {
            const wheelPath = this.assetRepository.wheelAssetIndex.getPathByIndex(
              candidate.carEntry.carId,
            );
            if (wheelPath !== null) {
              wheelFallbackTexture = await this.assetRepository
                .getWheelTexture(wheelPath, { signal: controller.signal })
                .catch(() => null);
              if (
                this.disposed ||
                oppGen !== this.opponentLoadGeneration ||
                loadGen !== this.loadGeneration ||
                this.sessionMode !== 'race'
              ) {
                return;
              }
            }
          }

          const spec = buildCarPhysicsSpec(candidate.carEntry, { carModel });
          loaded.push({
            selected: candidate,
            carModel,
            colorSlotIndex: clampedSlot,
            wheelFallbackTexture,
            spec,
          });
        } catch (error: unknown) {
          if (error instanceof Error && error.name === 'AbortError') {
            return;
          }
          // Skip cleanly to the next valid catalog entry (zero placeholder models per §1.1).
          continue;
        }
      }

      if (
        this.disposed ||
        oppGen !== this.opponentLoadGeneration ||
        loadGen !== this.loadGeneration ||
        this.sessionMode !== 'race' ||
        this.simulation === null
      ) {
        return;
      }

      const aiTrackProfile = this.getOrBuildAiTrackProfile(course, colIndex);
      const totalGridSlots = loaded.length + 1;
      const comHeights: number[] = [
        ...loaded.map((item) => item.spec.comHeightMeters),
        playerSpec.comHeightMeters,
      ];
      const gridSlots = buildRaceStartGrid(course, aiTrackProfile, colIndex, {
        slotCount: totalGridSlots,
        comHeightsMeters: comHeights,
        defaultComHeightMeters: playerSpec.comHeightMeters,
      });

      const nextAiRacers: AiRacerRuntime[] = [];
      for (let i = 0; i < loaded.length; i += 1) {
        const item = loaded[i]!;
        const slotPose = gridSlots[i]!;
        const id = `ai-${String(i)}`;
        const gridPose: DriveSpawnPose = {
          position: slotPose.position,
          yawRad: slotPose.yawRad,
        };
        const aiSim = new VehicleSimulation(item.spec, colIndex, {
          initialPosition: gridPose.position,
          initialYawRad: gridPose.yawRad,
          transmissionMode: 'auto',
          absEnabled: true,
        });
        const aiCtrl = new AiController({
          racerId: id,
          trackProfile: aiTrackProfile,
          spec: item.spec,
          skill: item.selected.skill,
          preferredLaneOffsetMeters: item.selected.preferredLaneOffsetMeters,
        });
        aiCtrl.reset(gridPose.position);
        nextAiRacers.push({
          id,
          gridOrder: i,
          carEntry: item.selected.carEntry,
          bodyCode: item.selected.bodyCode,
          colorSlotIndex: item.colorSlotIndex,
          carModel: item.carModel,
          wheelFallbackTexture: item.wheelFallbackTexture,
          spec: item.spec,
          simulation: aiSim,
          controller: aiCtrl,
          gridPose,
          collisionBody: aiSim.createCarCollisionBody(id),
          lastBrakeIntensity: 0,
        });
      }

      const playerSlot = gridSlots[loaded.length]!;
      const nextPlayerGridPose: DriveSpawnPose = {
        position: playerSlot.position,
        yawRad: playerSlot.yawRad,
      };

      this.aiRacers = nextAiRacers;
      this.playerGridPose = nextPlayerGridPose;
      this.rebuildMultiCarScratchBuffers();

      this.simulation.reset(nextPlayerGridPose.position, nextPlayerGridPose.yawRad);
      this.simLoop.reset();
      this.elapsedSeconds = 0;
      const initialSnap = this.simulation.getSnapshot();
      this.prevWallCollisionCount = initialSnap.wallCollisionCount;
      this.prevLinearVelocity = { ...initialSnap.linearVelocity };
      this.prevAudioGear = initialSnap.gear;
      this.carImpactSfxCooldownSec = 0;

      this.initRaceTrackersForTrack(trackModel, nextPlayerGridPose.position, autoStartCountdown);
      this.camera.snapToPose(this.simulation.getPose());

      if (this.renderer !== null && !this.renderer.isDisposed()) {
        this.syncOpponentSlotsToRenderer(this.renderer);
      }

      this.renderCurrentFrame();
      this.emitStateChange();
      this.emitTelemetry();
      this.emitDebugStats();
    })().finally(() => {
      if (this.activeOpponentAbort === controller) {
        this.activeOpponentAbort = null;
      }
      if (this.activeOpponentLoadPromise === task) {
        this.activeOpponentLoadPromise = null;
      }
    });

    this.activeOpponentLoadPromise = task;
    await task;
  }

  private rebuildMultiCarScratchBuffers(): void {
    const bodies: CarCollisionBody[] = [];
    const nearby: MutableNearbyCarScratch[] = [];
    if (this.playerCollisionBody !== null && this.activePhysicsSpec !== null) {
      bodies.push(this.playerCollisionBody);
      nearby.push({
        id: 'player',
        position: { x: 0, y: 0, z: 0 },
        linearVelocity: { x: 0, y: 0, z: 0 },
        halfWidthMeters: this.activePhysicsSpec.halfExtents.x,
        halfLengthMeters: this.activePhysicsSpec.halfExtents.z,
        finished: false,
      });
    }
    for (const ai of this.aiRacers) {
      bodies.push(ai.collisionBody);
      nearby.push({
        id: ai.id,
        position: { x: 0, y: 0, z: 0 },
        linearVelocity: { x: 0, y: 0, z: 0 },
        halfWidthMeters: ai.spec.halfExtents.x,
        halfLengthMeters: ai.spec.halfExtents.z,
        finished: false,
      });
    }
    this.collisionBodies = bodies;
    this.nearbyScratch = nearby;
    const renderPool: MutableOpponentRenderSlot[] = [];
    for (const ai of this.aiRacers) {
      renderPool.push({
        id: ai.id,
        pose: createMutablePoseScratch(),
        comHeightMeters: ai.spec.comHeightMeters,
        wheelStates: createMutableWheelTupleScratch(),
        brakeIntensity: 0,
      });
    }
    this.renderOpponentsScratch = renderPool;
  }

  private syncNearbyCarsScratch(): void {
    if (this.simulation === null) {
      return;
    }
    const pSlot = this.nearbyScratch[0];
    if (pSlot !== undefined) {
      this.simulation.fillNearbyCarState(pSlot.position, pSlot.linearVelocity);
      pSlot.finished = this.lapTracker !== null && this.lapTracker.isRacerFinished('player');
    }
    for (let i = 0; i < this.aiRacers.length; i += 1) {
      const ai = this.aiRacers[i]!;
      const slot = this.nearbyScratch[i + 1];
      if (slot === undefined) {
        continue;
      }
      ai.simulation.fillNearbyCarState(slot.position, slot.linearVelocity);
      slot.finished = this.lapTracker !== null && this.lapTracker.isRacerFinished(ai.id);
    }
  }

  private buildInterpolatedOpponentRenderList(
    alpha: number,
  ): readonly DriveOpponentCarRenderInstance[] | undefined {
    const count = this.aiRacers.length;
    if (count === 0) {
      return undefined;
    }
    if (this.renderOpponentsScratch.length !== count) {
      const nextPool: MutableOpponentRenderSlot[] = [];
      for (let i = 0; i < count; i += 1) {
        const ai = this.aiRacers[i]!;
        nextPool.push({
          id: ai.id,
          pose: createMutablePoseScratch(),
          comHeightMeters: ai.spec.comHeightMeters,
          wheelStates: createMutableWheelTupleScratch(),
          brakeIntensity: ai.lastBrakeIntensity,
        });
      }
      this.renderOpponentsScratch = nextPool;
    }
    for (let i = 0; i < count; i += 1) {
      const ai = this.aiRacers[i]!;
      const slot = this.renderOpponentsScratch[i]!;
      slot.id = ai.id;
      slot.comHeightMeters = ai.spec.comHeightMeters;
      slot.brakeIntensity = ai.lastBrakeIntensity;
      ai.simulation.fillInterpolatedPose(alpha, slot.pose);
      ai.simulation.fillInterpolatedWheelStates(alpha, slot.wheelStates);
    }
    return this.renderOpponentsScratch;
  }

  private initRaceTrackersForTrack(
    track: TrackModel | null,
    playerSpawnPosition: PhysicsVec3,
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

    const course = this.getOrBuildTrackCourse(track);
    if (
      course !== null &&
      course.checkpoints.length >= 2 &&
      course.centerline.length >= 2 &&
      course.totalLengthMeters > 1e-4
    ) {
      const tracker = new LapTracker({
        checkpoints: course.checkpoints,
        targetLaps: this.sessionMode === 'race' ? this.targetLaps : null,
      });
      const standings = new RaceStandings({ centerline: course.centerline });

      const isMultiCarGrid = this.sessionMode === 'race' && this.aiRacers.length > 0;
      for (const ai of this.aiRacers) {
        const aiLapSnap = tracker.registerRacer(ai.id, ai.gridPose.position, {
          startBehindFinish: isMultiCarGrid,
        });
        standings.registerRacer(ai.id, ai.gridPose.position, {
          gridOrder: ai.gridOrder,
          lapStarted: aiLapSnap.lapStarted,
        });
      }

      const playerLapSnap = tracker.registerRacer('player', playerSpawnPosition, {
        startBehindFinish: isMultiCarGrid,
      });
      standings.registerRacer('player', playerSpawnPosition, {
        gridOrder: this.aiRacers.length,
        lapStarted: playerLapSnap.lapStarted,
      });
      this.lapTracker = tracker;
      this.raceStandings = standings;
    }
  }

  private resetRaceTrackers(playerSpawnPosition: PhysicsVec3, autoStartCountdown: boolean): void {
    this.raceStateMachine.reset({
      targetLaps: this.targetLaps,
      countdownSeconds: this.countdownSeconds,
    });
    if (this.sessionMode === 'race' && autoStartCountdown) {
      this.raceStateMachine.startCountdown();
    }
    if (this.lapTracker !== null && this.raceStandings !== null) {
      const isMultiCarGrid = this.sessionMode === 'race' && this.aiRacers.length > 0;
      for (const ai of this.aiRacers) {
        const aiSnap = this.lapTracker.resetRacer(ai.id, ai.gridPose.position, {
          startBehindFinish: isMultiCarGrid,
        });
        this.raceStandings.resetRacer(ai.id, ai.gridPose.position, aiSnap.lapStarted);
      }
      const lapSnap = this.lapTracker.resetRacer('player', playerSpawnPosition, {
        startBehindFinish: isMultiCarGrid,
      });
      this.raceStandings.resetRacer('player', playerSpawnPosition, lapSnap.lapStarted);
    } else if (this.activeTrackModel !== null) {
      this.initRaceTrackersForTrack(
        this.activeTrackModel,
        playerSpawnPosition,
        autoStartCountdown,
      );
    }
  }

  private stepAllRacersTracking(
    playerPosition: PhysicsVec3,
    playerOrientation: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
    dtSeconds: number,
    isRacingTick: boolean,
  ): void {
    if (this.lapTracker === null || this.raceStandings === null) {
      return;
    }

    // Update player tracking (zero steady-state allocations via reusable scratch inputs).
    let completedLapTimeSec: number | null = null;
    if (isRacingTick) {
      const prevProj = this.raceStandings.getRacerProjection('player');
      quatRotateVec3Into(playerOrientation, VEC3_FORWARD, this.fwdDirScratch);
      this.lapInputScratch.position = playerPosition;
      this.lapInputScratch.forwardDir = this.fwdDirScratch;
      this.lapInputScratch.trackForwardDir = prevProj.tangent;
      const events = this.lapTracker.updateRacer('player', this.lapInputScratch, dtSeconds);
      for (let e = 0; e < events.length; e += 1) {
        const ev = events[e]!;
        if (ev.kind === 'lap-completed') {
          completedLapTimeSec = ev.lapTimeSec;
        } else if (ev.kind === 'shortcut-detected') {
          // A shortcut invalidates the standing-start lap so a later rolling lap cannot be saved as a standing ghost.
          this.ghostRecorderStandingLapActive = false;
        }
      }
    }
    this.lapTracker.fillRacerProgressMeta('player', this.lapMetaScratch);
    this.raceStandings.updateRacerValues(
      'player',
      playerPosition,
      this.lapMetaScratch.completedLaps,
      this.lapMetaScratch.lapStarted,
      this.lapMetaScratch.finished,
      this.lapMetaScratch.finishTimeSec,
    );

    if (
      this.sessionMode === 'race' &&
      this.lapMetaScratch.finished &&
      this.raceStateMachine.getPhase() === 'racing'
    ) {
      this.raceStateMachine.finishRace(this.lapMetaScratch.finishTimeSec ?? undefined);
    }

    if (completedLapTimeSec !== null) {
      const playerLap = this.lapTracker.getRacerSnapshot('player');
      this.handlePlayerLapCompleted(completedLapTimeSec, playerLap);
    }

    // Update every AI racer's lap timing and standings (zero allocations on steady-state ticks).
    for (let i = 0; i < this.aiRacers.length; i += 1) {
      const ai = this.aiRacers[i]!;
      if (!this.lapTracker.hasRacer(ai.id)) {
        continue;
      }
      const aiPos = ai.simulation.getLivePosePosition();
      if (isRacingTick) {
        const prevProj = this.raceStandings.getRacerProjection(ai.id);
        quatRotateVec3Into(ai.simulation.getLivePoseOrientation(), VEC3_FORWARD, this.fwdDirScratch);
        this.lapInputScratch.position = aiPos;
        this.lapInputScratch.forwardDir = this.fwdDirScratch;
        this.lapInputScratch.trackForwardDir = prevProj.tangent;
        this.lapTracker.updateRacer(ai.id, this.lapInputScratch, dtSeconds);
      }
      this.lapTracker.fillRacerProgressMeta(ai.id, this.lapMetaScratch);
      this.raceStandings.updateRacerValues(
        ai.id,
        aiPos,
        this.lapMetaScratch.completedLaps,
        this.lapMetaScratch.lapStarted,
        this.lapMetaScratch.finished,
        this.lapMetaScratch.finishTimeSec,
      );
    }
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
      ghostActive: this.sessionMode !== 'race' && this.ghostEnabled && this.ghostRuntime !== null,
      ghostAvailable: this.ghostRuntime !== null,
      ghostBestLapTimeSec: this.ghostRuntime?.recording.bestLapTimeSec ?? null,
      ghostSavedThisSession: this.ghostSavedThisSession,
    };
  }

  private createGhostRecorderForSession(spawn: DriveSpawnPose): GhostRecorder | null {
    if (this.carEntry === null || this.bodyCode === null || this.trackStem === null) {
      return null;
    }
    return new GhostRecorder({
      volFingerprint: this.assetRepository.volInfo.fingerprint,
      trackId: this.trackStem,
      carId: this.carEntry.carId,
      bodyCode: this.bodyCode,
      paintIndex: this.colorSlotIndex,
      transmissionMode: this.transmissionMode,
      absEnabled: this.absEnabled,
      spawnPose: spawn,
      seed: DEFAULT_GHOST_SEED,
      fixedDt: FIXED_DT,
    });
  }

  private trackGhostOp<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.then(
      () => undefined,
      () => undefined,
    );
    this.pendingGhostOps.add(tracked);
    void tracked.finally(() => {
      this.pendingGhostOps.delete(tracked);
    });
    return promise;
  }

  private resetGhostRecorderAndPlayer(): void {
    const activeSpawn =
      this.sessionMode === 'race' && this.playerGridPose !== null
        ? this.playerGridPose
        : this.spawnPose;
    this.ghostRecorder = this.createGhostRecorderForSession(activeSpawn);
    this.ghostRecorderStandingLapActive =
      this.ghostRecorder !== null && this.sessionMode !== 'race';
    this.resetGhostPlaybackToStart();
  }

  private resetGhostPlaybackToStart(): void {
    if (this.ghostRuntime !== null) {
      this.ghostRuntime.player.reset();
      this.ghostRuntime.simulation.reset(
        this.ghostRuntime.recording.spawnPose.position,
        this.ghostRuntime.recording.spawnPose.yawRad,
      );
    }
  }

  private clearGhostPlayback(): void {
    this.ghostClearGeneration += 1;
    this.ghostLoadGeneration += 1;
    if (this.activeGhostAbort !== null) {
      this.activeGhostAbort.abort('Cleared ghost playback');
      this.activeGhostAbort = null;
    }
    this.savedGhostLoadInFlightForGen = null;
    this.ghostRuntime = null;
    this.ghostSavedThisSession = false;
    this.renderer?.clearGhostCar();
  }

  private syncGhostSlotToRenderer(rendererOverride?: DriveRenderer): void {
    const target = rendererOverride ?? this.renderer;
    if (target === null || target.isDisposed()) {
      return;
    }
    if (this.sessionMode === 'race' || !this.ghostEnabled || this.ghostRuntime === null) {
      target.clearGhostCar();
      return;
    }
    const asset: DriveGhostCarAsset = {
      carModel: this.ghostRuntime.carModel,
      colorSlotIndex: this.ghostRuntime.colorSlotIndex,
      wheelFallbackTexture: this.ghostRuntime.wheelFallbackTexture,
    };
    target.setGhostCar(asset);
  }

  private ensureSavedGhostLoaded(): void {
    if (
      this.disposed ||
      this.ghostStore === undefined ||
      this.ghostRuntime !== null ||
      this.trackStem === null ||
      this.activeTrackModel === null ||
      this.collisionIndex === null
    ) {
      return;
    }
    const loadGen = this.loadGeneration;
    if (this.savedGhostLoadInFlightForGen === loadGen) {
      return;
    }
    const clearGen = this.ghostClearGeneration;
    void this.loadSavedGhostForCurrentTrack(loadGen, clearGen);
  }

  private async loadSavedGhostForCurrentTrack(loadGen: number, clearGen: number): Promise<void> {
    if (this.disposed || this.ghostStore === undefined || this.trackStem === null) {
      return;
    }
    const fp = this.assetRepository.volInfo.fingerprint;
    const trackId = this.trackStem;
    this.savedGhostLoadInFlightForGen = loadGen;

    const task = (async (): Promise<void> => {
      try {
        const saved = await this.ghostStore!.loadBestGhost(fp, trackId);
        if (
          this.disposed ||
          loadGen !== this.loadGeneration ||
          clearGen !== this.ghostClearGeneration ||
          saved === null ||
          this.ghostRuntime !== null
        ) {
          return;
        }
        await this.loadGhostRecording(saved);
      } catch {
        // Ghost persistence errors never block driving.
      } finally {
        if (this.savedGhostLoadInFlightForGen === loadGen) {
          this.savedGhostLoadInFlightForGen = null;
        }
      }
    })();

    await this.trackGhostOp(task);
  }

  private buildInterpolatedGhostRenderInstance(
    alpha: number,
  ): DriveGhostCarRenderInstance | undefined {
    if (this.sessionMode === 'race' || !this.ghostEnabled || this.ghostRuntime === null) {
      return undefined;
    }
    this.ghostRenderScratch.comHeightMeters = this.ghostRuntime.spec.comHeightMeters;
    this.ghostRuntime.simulation.fillInterpolatedPose(alpha, this.ghostRenderScratch.pose);
    this.ghostRuntime.simulation.fillInterpolatedWheelStates(
      alpha,
      this.ghostRenderScratch.wheelStates,
    );
    return this.ghostRenderScratch;
  }

  private handlePlayerLapCompleted(
    lapTimeSec: number,
    playerLap: ReturnType<LapTracker['getRacerSnapshot']>,
  ): void {
    const trackStem = this.trackStem;
    const carEntry = this.carEntry;
    const sessionMode = this.sessionMode;
    const loadGen = this.loadGeneration;
    const clearGen = this.ghostClearGeneration;
    const resetGen = this.resetGeneration;

    const emitLapEvent = (ghostSaved: boolean): void => {
      if (this.disposed || trackStem === null || carEntry === null) {
        return;
      }
      this.onLapCompleted?.({
        trackStem,
        carId: carEntry.carId,
        carName: carEntry.name.displayName,
        sessionMode,
        lapTimeSec,
        bestLapTimeSec: playerLap.bestLapTimeSec,
        completedLaps: playerLap.completedLaps,
        finished: playerLap.finished,
        finishTimeSec: playerLap.finishTimeSec,
        ghostSaved,
      });
    };

    // Only commit standing-start Lap 1 recordings anchored at spawnPose (0 km/h) so OG2G v1
    // deterministic replay from spawnPose never diverges on rolling-start inputs.
    const canCommitStandingLap =
      sessionMode !== 'race' &&
      this.ghostRecorder !== null &&
      this.ghostRecorderStandingLapActive &&
      playerLap.completedLaps === 1 &&
      this.ghostRecorder.getTickCount() > 0;

    if (sessionMode !== 'race') {
      this.ghostRecorderStandingLapActive = false;
    }

    if (canCommitStandingLap && this.ghostRecorder !== null) {
      const candidate = this.ghostRecorder.finalize({
        bestLapTimeSec: lapTimeSec,
        totalTimeSec: this.ghostRecorder.getElapsedSeconds(),
      });
      this.lastRecordedGhost = candidate;

      if (this.ghostStore !== undefined) {
        const saveTask = this.ghostStore
          .saveIfFaster(candidate)
          .then(async (result) => {
            if (this.disposed) {
              return;
            }
            const sameTrackAndUnclear =
              loadGen === this.loadGeneration && clearGen === this.ghostClearGeneration;

            if (result.saved) {
              if (sameTrackAndUnclear) {
                if (resetGen === this.resetGeneration) {
                  this.ghostSavedThisSession = true;
                }
                await this.loadGhostRecording(candidate);
              }
              emitLapEvent(true);
              return;
            }

            if (sameTrackAndUnclear) {
              if (this.ghostRuntime !== null) {
                if (resetGen === this.resetGeneration) {
                  this.resetGhostPlaybackToStart();
                  this.renderCurrentFrame();
                  this.emitStateChange();
                  this.emitTelemetry();
                }
              } else {
                await this.loadSavedGhostForCurrentTrack(loadGen, clearGen);
              }
            }
            emitLapEvent(false);
          })
          .catch(() => {
            if (
              !this.disposed &&
              loadGen === this.loadGeneration &&
              clearGen === this.ghostClearGeneration &&
              resetGen === this.resetGeneration &&
              this.ghostRuntime !== null
            ) {
              this.resetGhostPlaybackToStart();
              this.renderCurrentFrame();
              this.emitStateChange();
              this.emitTelemetry();
            }
            emitLapEvent(false);
          });

        void this.trackGhostOp(saveTask);
        return;
      }
    }

    // Rolling laps (Lap 2+) or sessions without GhostStore: restart existing ghost cleanly for the next lap.
    if (sessionMode !== 'race') {
      if (this.ghostRuntime !== null) {
        this.resetGhostPlaybackToStart();
        this.renderCurrentFrame();
        this.emitStateChange();
        this.emitTelemetry();
      } else {
        this.ensureSavedGhostLoaded();
      }
    }

    emitLapEvent(false);
  }
}
