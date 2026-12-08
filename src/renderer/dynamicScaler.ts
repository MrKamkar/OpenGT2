import type { FrameProfilerSummary } from './frameProfiler';
import {
  HD_MAX_RENDER_SCALE,
  HD_MIN_RENDER_SCALE,
  type MutableResolvedHdQualityConfig,
  type ResolvedHdQualityConfig,
  copyResolvedHdQualityInto,
} from './hdQuality';

/**
 * Effect step-down tier applied by `DynamicQualityScaler` under sustained GPU load (`M13.1`):
 * - `0`: full resolved profile features.
 * - `1`: steps down heavy optional post/screen passes (motion blur, sun flare, SSAO).
 * - `2`: additionally steps down bloom, cubemap -> gradient reflections, and track micro-bump.
 */
export type DynamicEffectStepDownLevel = 0 | 1 | 2;

export interface DynamicScalerOptions {
  readonly enabled?: boolean;
  readonly minScale?: number;
  readonly maxScale?: number;
  readonly scaleStepDown?: number;
  readonly scaleStepUp?: number;
  /** Target frame budget in milliseconds (default `16.67 ms` for 60 FPS). */
  readonly targetFrameMs?: number;
  /** Average frame time threshold above which sustained drop timer accumulates (default `20.0 ms`). */
  readonly dropThresholdMs?: number;
  /** Average frame time threshold below which sustained recovery timer accumulates (default `14.5 ms`). */
  readonly recoverThresholdMs?: number;
  /** Sustained seconds above `dropThresholdMs` before stepping down (default `0.75 s`). */
  readonly dropWindowSeconds?: number;
  /** Sustained seconds below `recoverThresholdMs` before recovering one step (default `2.5 s`). */
  readonly recoverWindowSeconds?: number;
  /** Cooldown seconds after any scale/tier adjustment to prevent oscillation (default `1.5 s`). */
  readonly cooldownSeconds?: number;
  /** Minimum rolling profiler samples required before making adjustments (default `15`). */
  readonly minProfilerSamples?: number;
}

export interface DynamicScaleState {
  readonly enabled: boolean;
  readonly renderScale: number;
  readonly effectStepDownLevel: DynamicEffectStepDownLevel;
  readonly inCooldown: boolean;
  readonly stepDownCount: number;
  readonly recoverCount: number;
}

export interface MutableDynamicScaleState {
  enabled: boolean;
  renderScale: number;
  effectStepDownLevel: DynamicEffectStepDownLevel;
  inCooldown: boolean;
  stepDownCount: number;
  recoverCount: number;
}

const DEFAULT_SCALE_STEP_DOWN = 0.05;
const DEFAULT_SCALE_STEP_UP = 0.05;
const DEFAULT_TARGET_FRAME_MS = 1000 / 60;
const DEFAULT_DROP_THRESHOLD_MS = 20.0;
const DEFAULT_RECOVER_THRESHOLD_MS = 14.5;
const DEFAULT_DROP_WINDOW_SECONDS = 0.75;
const DEFAULT_RECOVER_WINDOW_SECONDS = 2.5;
const DEFAULT_COOLDOWN_SECONDS = 1.5;
const DEFAULT_MIN_PROFILER_SAMPLES = 15;
const LEVEL1_SCALE_THRESHOLD = 0.8;

function quantizeScale(scale: number, minScale: number, maxScale: number): number {
  const clamped = Math.max(minScale, Math.min(maxScale, scale));
  return Math.round(clamped * 100) / 100;
}

/**
 * Zero-GC Dynamic Resolution & Quality Scaler coupled to `FrameProfiler` (`M12.1` / `M13.1`).
 *
 * - Strictly 0 heap allocations in `update()` (operates on primitive fields + a single pre-allocated
 *   `MutableDynamicScaleState` scratch struct).
 * - Uses hysteresis (`dropThresholdMs > targetFrameMs > recoverThresholdMs`), sustained drop/recovery
 *   windows, and post-adjustment cooldown so internal FBOs never thrash or oscillate.
 * - Strictly decoupled from `FixedTimestepLoop` (0 effect on 120 Hz physics determinism).
 */
export class DynamicQualityScaler {
  private enabled: boolean;
  private minScale: number;
  private maxScale: number;
  private readonly scaleStepDown: number;
  private readonly scaleStepUp: number;
  private readonly dropThresholdMs: number;
  private readonly recoverThresholdMs: number;
  private readonly dropWindowSeconds: number;
  private readonly recoverWindowSeconds: number;
  private readonly cooldownSeconds: number;
  private readonly minProfilerSamples: number;

  private currentScale: number;
  private effectStepDownLevel: DynamicEffectStepDownLevel = 0;
  private dropAccumSeconds = 0;
  private recoverAccumSeconds = 0;
  private cooldownRemainingSeconds = 0;
  private stepDownCount = 0;
  private recoverCount = 0;

  private readonly stateScratch: MutableDynamicScaleState;

  public constructor(options: DynamicScalerOptions = {}) {
    const safeMin =
      options.minScale !== undefined && Number.isFinite(options.minScale)
        ? Math.max(0.5, Math.min(HD_MAX_RENDER_SCALE, options.minScale))
        : HD_MIN_RENDER_SCALE;
    const safeMax =
      options.maxScale !== undefined && Number.isFinite(options.maxScale)
        ? Math.max(safeMin, Math.min(HD_MAX_RENDER_SCALE, options.maxScale))
        : HD_MAX_RENDER_SCALE;

    this.enabled = options.enabled ?? false;
    this.minScale = Math.round(safeMin * 100) / 100;
    this.maxScale = Math.round(safeMax * 100) / 100;
    this.scaleStepDown =
      options.scaleStepDown !== undefined && options.scaleStepDown > 0
        ? options.scaleStepDown
        : DEFAULT_SCALE_STEP_DOWN;
    this.scaleStepUp =
      options.scaleStepUp !== undefined && options.scaleStepUp > 0
        ? options.scaleStepUp
        : DEFAULT_SCALE_STEP_UP;

    const targetMs =
      options.targetFrameMs !== undefined && options.targetFrameMs > 0
        ? options.targetFrameMs
        : DEFAULT_TARGET_FRAME_MS;
    this.dropThresholdMs =
      options.dropThresholdMs !== undefined && options.dropThresholdMs > targetMs
        ? options.dropThresholdMs
        : Math.max(DEFAULT_DROP_THRESHOLD_MS, targetMs * 1.2);
    this.recoverThresholdMs =
      options.recoverThresholdMs !== undefined && options.recoverThresholdMs > 0
        ? Math.min(options.recoverThresholdMs, this.dropThresholdMs * 0.85)
        : Math.min(DEFAULT_RECOVER_THRESHOLD_MS, targetMs * 0.87);

    this.dropWindowSeconds = Math.max(0.1, options.dropWindowSeconds ?? DEFAULT_DROP_WINDOW_SECONDS);
    this.recoverWindowSeconds = Math.max(
      0.2,
      options.recoverWindowSeconds ?? DEFAULT_RECOVER_WINDOW_SECONDS,
    );
    this.cooldownSeconds = Math.max(0, options.cooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS);
    this.minProfilerSamples = Math.max(
      1,
      Math.floor(options.minProfilerSamples ?? DEFAULT_MIN_PROFILER_SAMPLES),
    );

    this.currentScale = this.maxScale;
    this.stateScratch = {
      enabled: this.enabled,
      renderScale: this.currentScale,
      effectStepDownLevel: 0,
      inCooldown: false,
      stepDownCount: 0,
      recoverCount: 0,
    };
  }

  public configureFromResolved(config: ResolvedHdQualityConfig): void {
    const nextMin = Math.round(Math.max(0.5, Math.min(HD_MAX_RENDER_SCALE, config.minRenderScale)) * 100) / 100;
    const nextMax = Math.round(Math.max(nextMin, Math.min(HD_MAX_RENDER_SCALE, config.maxRenderScale)) * 100) / 100;
    const enabledChanged = this.enabled !== config.dynamicResolution;
    this.enabled = config.dynamicResolution;
    this.minScale = nextMin;
    this.maxScale = nextMax;

    if (!this.enabled) {
      this.currentScale = this.maxScale;
      this.effectStepDownLevel = 0;
      this.dropAccumSeconds = 0;
      this.recoverAccumSeconds = 0;
      this.cooldownRemainingSeconds = 0;
    } else {
      this.currentScale = quantizeScale(this.currentScale, this.minScale, this.maxScale);
      if (enabledChanged) {
        this.dropAccumSeconds = 0;
        this.recoverAccumSeconds = 0;
        this.cooldownRemainingSeconds = 0;
      }
    }
  }

  public reset(): void {
    this.currentScale = this.maxScale;
    this.effectStepDownLevel = 0;
    this.dropAccumSeconds = 0;
    this.recoverAccumSeconds = 0;
    this.cooldownRemainingSeconds = 0;
    this.stepDownCount = 0;
    this.recoverCount = 0;
  }

  public getRenderScale(): number {
    return this.currentScale;
  }

  public getEffectStepDownLevel(): DynamicEffectStepDownLevel {
    return this.effectStepDownLevel;
  }

  /**
   * Advances hysteresis timers and updates render scale / optional effect tier using the
   * rolling `FrameProfilerSummary`. Returns the internal reusable scratch struct (zero GC).
   */
  public update(summary: FrameProfilerSummary, dtSeconds: number): DynamicScaleState {
    const safeDt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? Math.min(dtSeconds, 0.25) : 0;

    if (!this.enabled) {
      this.currentScale = this.maxScale;
      this.effectStepDownLevel = 0;
      return this.fillState(this.stateScratch);
    }

    if (this.cooldownRemainingSeconds > 0) {
      this.cooldownRemainingSeconds = Math.max(0, this.cooldownRemainingSeconds - safeDt);
      this.dropAccumSeconds = 0;
      this.recoverAccumSeconds = 0;
      return this.fillState(this.stateScratch);
    }

    if (summary.sampleCount < this.minProfilerSamples || !Number.isFinite(summary.avgFrameMs)) {
      return this.fillState(this.stateScratch);
    }

    const avgMs = summary.avgFrameMs;
    if (avgMs >= this.dropThresholdMs) {
      this.dropAccumSeconds += safeDt;
      this.recoverAccumSeconds = 0;

      if (this.dropAccumSeconds >= this.dropWindowSeconds) {
        const changed = this.stepDownOne();
        this.dropAccumSeconds = 0;
        if (changed) {
          this.cooldownRemainingSeconds = this.cooldownSeconds;
        }
      }
    } else if (avgMs <= this.recoverThresholdMs) {
      this.recoverAccumSeconds += safeDt;
      this.dropAccumSeconds = 0;

      if (this.recoverAccumSeconds >= this.recoverWindowSeconds) {
        const changed = this.recoverOne();
        this.recoverAccumSeconds = 0;
        if (changed) {
          this.cooldownRemainingSeconds = this.cooldownSeconds;
        }
      }
    } else {
      // Inside hysteresis deadband: decay accumulators smoothly without triggering changes.
      this.dropAccumSeconds = Math.max(0, this.dropAccumSeconds - safeDt * 0.5);
      this.recoverAccumSeconds = Math.max(0, this.recoverAccumSeconds - safeDt * 0.5);
    }

    return this.fillState(this.stateScratch);
  }

  private stepDownOne(): boolean {
    if (this.currentScale > this.minScale + 1e-4) {
      const nextScale = quantizeScale(
        this.currentScale - this.scaleStepDown,
        this.minScale,
        this.maxScale,
      );
      if (nextScale < this.currentScale) {
        this.currentScale = nextScale;
        if (this.currentScale <= LEVEL1_SCALE_THRESHOLD + 1e-4 && this.effectStepDownLevel < 1) {
          this.effectStepDownLevel = 1;
        }
        this.stepDownCount += 1;
        return true;
      }
    }

    if (this.effectStepDownLevel < 2) {
      this.effectStepDownLevel = (this.effectStepDownLevel + 1) as DynamicEffectStepDownLevel;
      this.stepDownCount += 1;
      return true;
    }

    return false;
  }

  private recoverOne(): boolean {
    // Recover resolution scale first for road readability, then restore stepped-down optional passes.
    if (this.currentScale < this.maxScale - 1e-4) {
      const nextScale = quantizeScale(
        this.currentScale + this.scaleStepUp,
        this.minScale,
        this.maxScale,
      );
      if (nextScale > this.currentScale) {
        this.currentScale = nextScale;
        this.recoverCount += 1;
        return true;
      }
    }

    if (this.effectStepDownLevel > 0) {
      this.effectStepDownLevel = (this.effectStepDownLevel - 1) as DynamicEffectStepDownLevel;
      this.recoverCount += 1;
      return true;
    }

    return false;
  }

  public fillState(out: MutableDynamicScaleState = this.stateScratch): DynamicScaleState {
    out.enabled = this.enabled;
    out.renderScale = this.currentScale;
    out.effectStepDownLevel = this.effectStepDownLevel;
    out.inCooldown = this.cooldownRemainingSeconds > 0;
    out.stepDownCount = this.stepDownCount;
    out.recoverCount = this.recoverCount;
    return out;
  }

  public getSnapshot(): DynamicScaleState {
    this.fillState(this.stateScratch);
    return { ...this.stateScratch };
  }
}

/**
 * Zero-GC helper projecting a `DynamicScaleState` onto a base `ResolvedHdQualityConfig`,
 * writing the effective frame quality configuration directly into `out`.
 */
export function applyDynamicQualityStepDownInto(
  base: ResolvedHdQualityConfig,
  scaleState: DynamicScaleState,
  out: MutableResolvedHdQualityConfig,
): MutableResolvedHdQualityConfig {
  copyResolvedHdQualityInto(base, out);
  const level = scaleState.effectStepDownLevel;
  if (level >= 1) {
    out.motionBlur = false;
    out.sunFlare = false;
    out.ssao = false;
  }
  if (level >= 2) {
    out.bloom = false;
    out.trackMicroBump = false;
    if (out.reflectionMode === 'cubemap') {
      out.reflectionMode = 'gradient';
    }
  }
  return out;
}
