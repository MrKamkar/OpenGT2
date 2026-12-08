/**
 * Zero-allocation rolling frame profiler and draw-call budget tracker (`M12.1`).
 * Surfaced exclusively in `?debug=1` telemetry overlays (never shown in the default view per §1.1).
 */

/** Draw-call budget ceiling for single-car Drive / Time Trial rendering (track + player + optional ghost). */
export const SINGLE_CAR_DRAW_CALL_BUDGET = 48;

/** Draw-call budget ceiling for 6-car Race mode rendering (track + player + 5 AI cars with axle wheel instancing). */
export const SIX_CAR_RACE_DRAW_CALL_BUDGET = 96;

/** Default rolling ring-buffer sample count (1 second at 60 FPS). */
export const DEFAULT_PROFILER_WINDOW_SIZE = 60;

export interface FrameProfilerSummary {
  readonly sampleCount: number;
  readonly windowSize: number;
  readonly avgFrameMs: number;
  readonly maxFrameMs: number;
  readonly avgSimMs: number;
  readonly maxSimMs: number;
  readonly avgRenderMs: number;
  readonly maxRenderMs: number;
  readonly avgDrawCalls: number;
  readonly maxDrawCalls: number;
  readonly lastDrawCalls: number;
  readonly lastTriangles: number;
  readonly activeCars: number;
  readonly drawCallBudget: number;
  readonly withinDrawCallBudget: boolean;
  readonly budgetUtilizationPct: number;
}

export interface MutableFrameProfilerSummary {
  sampleCount: number;
  windowSize: number;
  avgFrameMs: number;
  maxFrameMs: number;
  avgSimMs: number;
  maxSimMs: number;
  avgRenderMs: number;
  maxRenderMs: number;
  avgDrawCalls: number;
  maxDrawCalls: number;
  lastDrawCalls: number;
  lastTriangles: number;
  activeCars: number;
  drawCallBudget: number;
  withinDrawCallBudget: boolean;
  budgetUtilizationPct: number;
}

export const EMPTY_FRAME_PROFILER_SUMMARY: FrameProfilerSummary = Object.freeze({
  sampleCount: 0,
  windowSize: DEFAULT_PROFILER_WINDOW_SIZE,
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
});

/**
 * Resolves the explicit draw-call budget ceiling for the active vehicle count.
 */
export function resolveDrawCallBudget(activeCars: number): number {
  return activeCars > 1 ? SIX_CAR_RACE_DRAW_CALL_BUDGET : SINGLE_CAR_DRAW_CALL_BUDGET;
}

/**
 * Fixed-capacity typed-array ring buffer recording frame timing, 120 Hz simulation cost,
 * render pass cost, draw calls, and triangles with zero per-frame heap allocations.
 */
export class FrameProfiler {
  private readonly capacity: number;
  private readonly frameMsRing: Float64Array;
  private readonly simMsRing: Float64Array;
  private readonly renderMsRing: Float64Array;
  private readonly drawCallsRing: Uint32Array;
  private readonly trianglesRing: Uint32Array;

  private writeIndex = 0;
  private sampleCount = 0;
  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private activeCars = 1;

  private readonly summaryScratch: MutableFrameProfilerSummary;

  public constructor(windowSize = DEFAULT_PROFILER_WINDOW_SIZE) {
    const cap = Math.max(4, Math.min(300, Math.floor(windowSize)));
    this.capacity = cap;
    this.frameMsRing = new Float64Array(cap);
    this.simMsRing = new Float64Array(cap);
    this.renderMsRing = new Float64Array(cap);
    this.drawCallsRing = new Uint32Array(cap);
    this.trianglesRing = new Uint32Array(cap);
    this.summaryScratch = {
      sampleCount: 0,
      windowSize: cap,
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
  }

  public reset(): void {
    this.frameMsRing.fill(0);
    this.simMsRing.fill(0);
    this.renderMsRing.fill(0);
    this.drawCallsRing.fill(0);
    this.trianglesRing.fill(0);
    this.writeIndex = 0;
    this.sampleCount = 0;
    this.lastDrawCalls = 0;
    this.lastTriangles = 0;
    this.activeCars = 1;
  }

  /**
   * Records a single frame's timings and draw counts into the pre-allocated ring buffers (zero GC).
   */
  public recordFrame(
    frameTimeMs: number,
    simStepMs: number,
    renderTimeMs: number,
    drawCalls: number,
    triangles: number,
    activeCars = 1,
  ): void {
    const idx = this.writeIndex;
    this.frameMsRing[idx] = Number.isFinite(frameTimeMs) && frameTimeMs >= 0 ? frameTimeMs : 0;
    this.simMsRing[idx] = Number.isFinite(simStepMs) && simStepMs >= 0 ? simStepMs : 0;
    this.renderMsRing[idx] = Number.isFinite(renderTimeMs) && renderTimeMs >= 0 ? renderTimeMs : 0;
    const safeDraws = Number.isFinite(drawCalls) && drawCalls >= 0 ? Math.trunc(drawCalls) : 0;
    const safeTris = Number.isFinite(triangles) && triangles >= 0 ? Math.trunc(triangles) : 0;
    this.drawCallsRing[idx] = safeDraws;
    this.trianglesRing[idx] = safeTris;

    this.lastDrawCalls = safeDraws;
    this.lastTriangles = safeTris;
    this.activeCars = Math.max(1, Math.trunc(activeCars));
    this.writeIndex = idx + 1 >= this.capacity ? 0 : idx + 1;
    if (this.sampleCount < this.capacity) {
      this.sampleCount += 1;
    }
  }

  /**
   * Computes rolling averages and peaks into `out` (or the internal reusable scratch struct) with zero allocations.
   */
  public fillSummary(out: MutableFrameProfilerSummary = this.summaryScratch): FrameProfilerSummary {
    const count = this.sampleCount;
    const budget = resolveDrawCallBudget(this.activeCars);
    out.sampleCount = count;
    out.windowSize = this.capacity;
    out.activeCars = this.activeCars;
    out.drawCallBudget = budget;
    out.lastDrawCalls = this.lastDrawCalls;
    out.lastTriangles = this.lastTriangles;

    if (count === 0) {
      out.avgFrameMs = 0;
      out.maxFrameMs = 0;
      out.avgSimMs = 0;
      out.maxSimMs = 0;
      out.avgRenderMs = 0;
      out.maxRenderMs = 0;
      out.avgDrawCalls = 0;
      out.maxDrawCalls = 0;
      out.withinDrawCallBudget = true;
      out.budgetUtilizationPct = 0;
      return out;
    }

    let sumFrame = 0;
    let maxFrame = 0;
    let sumSim = 0;
    let maxSim = 0;
    let sumRender = 0;
    let maxRender = 0;
    let sumDraws = 0;
    let maxDraws = 0;

    for (let i = 0; i < count; i += 1) {
      const f = this.frameMsRing[i]!;
      const s = this.simMsRing[i]!;
      const r = this.renderMsRing[i]!;
      const d = this.drawCallsRing[i]!;
      sumFrame += f;
      if (f > maxFrame) maxFrame = f;
      sumSim += s;
      if (s > maxSim) maxSim = s;
      sumRender += r;
      if (r > maxRender) maxRender = r;
      sumDraws += d;
      if (d > maxDraws) maxDraws = d;
    }

    out.avgFrameMs = sumFrame / count;
    out.maxFrameMs = maxFrame;
    out.avgSimMs = sumSim / count;
    out.maxSimMs = maxSim;
    out.avgRenderMs = sumRender / count;
    out.maxRenderMs = maxRender;
    out.avgDrawCalls = sumDraws / count;
    out.maxDrawCalls = maxDraws;
    out.withinDrawCallBudget = maxDraws <= budget;
    out.budgetUtilizationPct = budget > 0 ? (this.lastDrawCalls / budget) * 100 : 0;
    return out;
  }

  /**
   * Returns a frozen snapshot copy suitable for debug UI updates (called at ~4 Hz, not per frame).
   */
  public getSnapshot(): FrameProfilerSummary {
    this.fillSummary(this.summaryScratch);
    return { ...this.summaryScratch };
  }
}
