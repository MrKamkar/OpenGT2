import { describe, expect, it } from 'vitest';
import { buildCarModel, parseCdo, parseCdp } from '../../src/formats/car';
import type { CarCatalogEntry } from '../../src/formats/gtdb';
import { buildTrackModel, parseTro, parseTrp } from '../../src/formats/track';
import { LapTracker, type MutableRacerLapMeta, RaceStandings } from '../../src/game';
import {
  CollisionIndex,
  FIXED_DT,
  type MutableInterpolatedWheelRenderState,
  type MutableMultiCarCollisionSummary,
  type MutableVehicleAiState,
  type MutableVehiclePose,
  VehicleSimulation,
  buildCarPhysicsSpec,
  resolveMultiCarCollisions,
} from '../../src/physics';
import {
  ChaseCamera,
  DriveRenderer,
  EMPTY_GPU_RESOURCE_COUNTS,
  FrameProfiler,
  SINGLE_CAR_DRAW_CALL_BUDGET,
  SIX_CAR_RACE_DRAW_CALL_BUDGET,
  type WebGL2DriveRendererContext,
  buildCarWorldModelMatrix,
  buildCarWorldModelMatrixInto,
  buildWheelLocalMatrix,
  buildWheelLocalMatrixInto,
  resolveDrawCallBudget,
} from '../../src/renderer';
import {
  createFrustumPlanesScratch,
  extractFrustumPlanes,
  extractFrustumPlanesInto,
} from '../../src/renderer/frustum';
import { buildSyntheticCdo } from '../fixtures/buildCdo';
import { buildSyntheticCdp } from '../fixtures/buildCdp';
import { buildSyntheticTro, type SyntheticSegmentSpec } from '../fixtures/buildTro';
import { buildSyntheticTrp, encodeClutWord, encodeTpageWord, pack4BppPixels } from '../fixtures/buildTrp';

function createSyntheticCatalogEntry(carId = 42): CarCatalogEntry {
  return {
    carId,
    carIdHex: `0x${carId.toString(16).padStart(8, '0')}`,
    name: { displayName: 'Perf Test Car', firstPart: 'Perf', secondPart: 'Car', isFallback: false },
    carData: {
      carId,
      brakePart: 0,
      specialCar: 0,
      weightPartId: 0,
      unk_0x0c: 0,
      unk_0x0e: 0,
      enginePartId: 0,
      unk_0x12: 0,
      unk_0x14: 0,
      unk_0x18: 0,
      turboPart: 0,
      drivetrainPart: 0,
      flywheel: 0,
      clutch: 0,
      unk_0x24: 0,
      differential: 0,
      transmission: 0,
      suspension: 0,
      unk_0x2c: 0,
      frontTyres: 0,
      rearTyres: 0,
      unk_0x34: 0,
      rimsCode3: 0,
      manufacturerId: 0,
      nameFirstPartIndex: 0,
      nameSecondPartIndex: 0,
      unk_0x40: 0,
      year: 99,
      unk_0x42: 0,
      newPrice: 20000,
    },
    dimensions: {
      carId,
      unk_0x04: 0,
      length: 4200,
      height: 1300,
      unk_0x0c: 0,
      weightKg: 1200,
      rmWeightMultiplier: 55,
      unk_0x11: 0,
      unk_0x12: 0,
    },
    engine: {
      carId,
      engineTypeNameIndex: 0,
      engineTypeName2Index: 0,
      unk_0x08: 0,
      unk_0x0a: 0,
      bandAcceleration: [1600, 2200, 2700, 3000, 2850, 2450, 2000],
      engineCc: 2000,
      ps: 240,
      maxPowerRpmRaw: 700,
      torqueKgmRaw: 280,
      torqueRpmStringIndex: 0,
      baseUnits: [1, 1, 1, 1, 1],
      bandRpms: [10, 22, 36, 52, 62, 70, 76],
      bandPointCount: 7,
    },
    engineSummary: null,
    gearboxes: [
      {
        carId,
        price: 0,
        type: 0,
        unk_0x09: 0,
        unk_0x0a: new Uint8Array(16),
        finalGear: 3900,
        unk_0x1c: 0,
        unk_0x20: 0,
      },
    ],
    suspensions: [],
    frontTyres: [],
    rearTyres: [],
    racingModifications: [],
  };
}

function makeSyntheticCarModel(color15 = 0x001f) {
  const cdo = parseCdo(
    buildSyntheticCdo({
      lods: [
        {
          maxDistance: 5,
          vertices: [
            [-2000, -1000, -4000, 0],
            [2000, -1000, -4000, 0],
            [2000, 1500, 4000, 0],
            [-2000, 1500, 4000, 0],
          ],
          normals: [
            [0, 500, 0],
            [0, 500, 0],
            [0, 500, 0],
            [0, 500, 0],
          ],
        },
        { maxDistance: 15 },
        { maxDistance: 300 },
      ],
    }),
  );
  const cdp = parseCdp(
    buildSyntheticCdp({
      colorCount: 2,
      colorIds: [0x30, 0x31],
      slots: [
        { colorId: 0x30, palettes: [[0x0000, color15]] },
        { colorId: 0x31, palettes: [[0x0000, 0x7c00]] },
      ],
      pixels: new Uint8Array(256 * 224).fill(1),
    }),
  );
  return buildCarModel(cdo, { texture: cdp, variant: 'day' });
}

function makeSyntheticTrackModel() {
  const pal = new Array<number>(16).fill(0x7fff);
  pal[0] = 0x0000;
  const trp = parseTrp(
    buildSyntheticTrp({
      tims: [
        {
          pixelMode: 0,
          clutPalettes: [pal],
          clutVramX: 640,
          clutVramY: 480,
          imageVramX: 640,
          imageVramY: 0,
          imageVramWidth: 8,
          imageHeight: 32,
          pixelData: pack4BppPixels(32, 32, () => 1),
        },
      ],
    }),
  );

  const segments: SyntheticSegmentSpec[] = [];
  for (let cellIdx = -1; cellIdx < 6; cellIdx += 1) {
    const cellCenterRawY = cellIdx * 4096 + 2048;
    segments.push({
      prevSegment: cellIdx <= -1 ? 0 : cellIdx,
      nextSegment: cellIdx >= 5 ? 0 : cellIdx + 2,
      centerRaw: [0, cellCenterRawY, 0],
      subMesh0: {
        localVertices: [
          [-2560, 0, 0],
          [-2560, 4096, 0],
          [2560, 4096, 0],
          [2560, 0, 0],
        ],
        polygons: [
          {
            listIndex: 6,
            vertices: [0, 1, 2, 3],
            uvIndex: 0,
            colors: [{ r: 128, g: 128, b: 128 }],
          },
        ],
      },
      subMesh1: { localVertices: [], polygons: [] },
    });
  }

  const tro = parseTro(
    buildSyntheticTro({
      trackLengthRaw: 65536 * 400,
      uvEntries: [
        {
          hiRes: {
            u: [0, 0, 15, 15],
            v: [0, 15, 15, 0],
            clutRaw: encodeClutWord(640, 480),
            tpageRaw: encodeTpageWord(10, 0),
          },
        },
      ],
      segments,
    }),
  );
  return buildTrackModel(tro, trp, { includeCollision: true, includeLod1: false });
}

interface MockGlTracker {
  readonly gl: WebGL2DriveRendererContext;
  readonly drawElementsCalls: number[];
  readonly drawElementsInstancedCalls: { readonly count: number; readonly instanceCount: number }[];
  getLiveCounts(): {
    readonly programs: number;
    readonly vaos: number;
    readonly buffers: number;
    readonly textures: number;
    readonly framebuffers: number;
    readonly renderbuffers: number;
  };
}

function createMockDriveGl(options: { readonly supportInstancing?: boolean } = {}): MockGlTracker {
  const livePrograms = new Set<object>();
  const liveVaos = new Set<object>();
  const liveBuffers = new Set<object>();
  const liveTextures = new Set<object>();
  const liveFramebuffers = new Set<object>();
  const liveRenderbuffers = new Set<object>();
  const drawElementsCalls: number[] = [];
  const drawElementsInstancedCalls: { readonly count: number; readonly instanceCount: number }[] = [];

  const baseGl: Record<string, unknown> = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    SHORT: 0x1402,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    UNSIGNED_SHORT: 0x1403,
    UNSIGNED_INT: 0x1405,
    TRIANGLES: 0x0004,
    LINES: 0x0001,
    CULL_FACE: 0x0b44,
    BACK: 0x0405,
    CCW: 0x0901,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    NEAREST: 0x2600,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    CLAMP_TO_EDGE: 0x812f,
    UNPACK_ALIGNMENT: 0x0cf5,
    R8: 0x8229,
    RED: 0x1903,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    DEPTH_COMPONENT24: 0x81a6,
    FRAMEBUFFER: 0x8d40,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    RENDERBUFFER: 0x8d41,
    COLOR_ATTACHMENT0: 0x8ce0,
    DEPTH_ATTACHMENT: 0x8d00,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    DEPTH_TEST: 0x0b71,
    LEQUAL: 0x0203,
    BLEND: 0x0be2,
    FUNC_ADD: 0x8006,
    FUNC_REVERSE_SUBTRACT: 0x800b,
    ONE: 1,
    ZERO: 0,
    CONSTANT_ALPHA: 0x8003,
    ONE_MINUS_CONSTANT_ALPHA: 0x8004,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    MAX_SAMPLES: 0x8d57,
    NO_ERROR: 0,

    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => {
      const p = {};
      livePrograms.add(p);
      return p;
    },
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: (p: object | null) => {
      if (p !== null) livePrograms.delete(p);
    },
    useProgram: () => {},
    getUniformLocation: () => ({}),
    getAttribLocation: () => 0,
    uniform1i: () => {},
    uniform1ui: () => {},
    uniform1f: () => {},
    uniform2i: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    uniform4f: () => {},
    uniformMatrix4fv: () => {},
    createVertexArray: () => {
      const v = {};
      liveVaos.add(v);
      return v;
    },
    deleteVertexArray: (v: object | null) => {
      if (v !== null) liveVaos.delete(v);
    },
    bindVertexArray: () => {},
    createBuffer: () => {
      const b = {};
      liveBuffers.add(b);
      return b;
    },
    deleteBuffer: (b: object | null) => {
      if (b !== null) liveBuffers.delete(b);
    },
    bindBuffer: () => {},
    bufferData: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribIPointer: () => {},
    enable: () => {},
    disable: () => {},
    cullFace: () => {},
    frontFace: () => {},
    drawElements: (_mode: number, count: number) => {
      drawElementsCalls.push(count);
    },
    drawArrays: () => {},
    blendEquation: () => {},
    blendFunc: () => {},
    blendColor: () => {},
    createTexture: () => {
      const t = {};
      liveTextures.add(t);
      return t;
    },
    deleteTexture: (t: object | null) => {
      if (t !== null) liveTextures.delete(t);
    },
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texParameterf: () => {},
    pixelStorei: () => {},
    getParameter: (pname: number) => (pname === 0x8d57 ? 4 : 4),
    getExtension: () => null,
    texImage2D: () => {},
    texImage3D: () => {},
    texSubImage3D: () => {},
    generateMipmap: () => {},
    createFramebuffer: () => {
      const f = {};
      liveFramebuffers.add(f);
      return f;
    },
    deleteFramebuffer: (f: object | null) => {
      if (f !== null) liveFramebuffers.delete(f);
    },
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    framebufferRenderbuffer: () => {},
    checkFramebufferStatus: () => 0x8cd5,
    blitFramebuffer: () => {},
    createRenderbuffer: () => {
      const r = {};
      liveRenderbuffers.add(r);
      return r;
    },
    deleteRenderbuffer: (r: object | null) => {
      if (r !== null) liveRenderbuffers.delete(r);
    },
    bindRenderbuffer: () => {},
    renderbufferStorage: () => {},
    renderbufferStorageMultisample: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    depthFunc: () => {},
    depthMask: () => {},
    getError: () => 0,
  };

  if (options.supportInstancing !== false) {
    baseGl['drawElementsInstanced'] = (
      _mode: number,
      count: number,
      _type: number,
      _offset: number,
      instanceCount: number,
    ) => {
      drawElementsInstancedCalls.push({ count, instanceCount });
    };
  }

  return {
    gl: baseGl as unknown as WebGL2DriveRendererContext,
    drawElementsCalls,
    drawElementsInstancedCalls,
    getLiveCounts: () => ({
      programs: livePrograms.size,
      vaos: liveVaos.size,
      buffers: liveBuffers.size,
      textures: liveTextures.size,
      framebuffers: liveFramebuffers.size,
      renderbuffers: liveRenderbuffers.size,
    }),
  };
}

describe('M12.1 — FrameProfiler, Zero-GC Scratch Pools & Draw-Call Budgets', () => {
  it('computes exact rolling frame/sim/render/draw-call metrics and wraps cleanly without reallocating summary', () => {
    const profiler = new FrameProfiler(8);
    const scratch = {
      sampleCount: 0,
      windowSize: 0,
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
      drawCallBudget: 0,
      withinDrawCallBudget: true,
      budgetUtilizationPct: 0,
    };

    // Push 20 frames (exceeds window size 8 so early spike of 40 ms must evict cleanly)
    profiler.recordFrame(40, 10, 20, 60, 15000, 1);
    for (let i = 0; i < 19; i += 1) {
      profiler.recordFrame(16.0, 2.5, 4.5, 24, 9000, 6);
    }

    const res = profiler.fillSummary(scratch);
    expect(res).toBe(scratch);
    expect(res.sampleCount).toBe(8);
    expect(res.avgFrameMs).toBeCloseTo(16.0, 6);
    expect(res.maxFrameMs).toBeCloseTo(16.0, 6);
    expect(res.avgSimMs).toBeCloseTo(2.5, 6);
    expect(res.avgRenderMs).toBeCloseTo(4.5, 6);
    expect(res.avgDrawCalls).toBeCloseTo(24, 6);
    expect(res.maxDrawCalls).toBe(24);
    expect(res.lastTriangles).toBe(9000);
    expect(res.activeCars).toBe(6);
    expect(res.drawCallBudget).toBe(SIX_CAR_RACE_DRAW_CALL_BUDGET);
    expect(res.withinDrawCallBudget).toBe(true);
    expect(resolveDrawCallBudget(1)).toBe(SINGLE_CAR_DRAW_CALL_BUDGET);
    expect(resolveDrawCallBudget(6)).toBe(SIX_CAR_RACE_DRAW_CALL_BUDGET);

    // Budget violation check on single-car mode
    profiler.recordFrame(16.5, 2.0, 6.0, SINGLE_CAR_DRAW_CALL_BUDGET + 5, 5000, 1);
    profiler.fillSummary(scratch);
    expect(scratch.drawCallBudget).toBe(SINGLE_CAR_DRAW_CALL_BUDGET);
    expect(scratch.withinDrawCallBudget).toBe(false);

    profiler.reset();
    profiler.fillSummary(scratch);
    expect(scratch.sampleCount).toBe(0);
    expect(scratch.withinDrawCallBudget).toBe(true);
  });

  it('keeps scratch buffers bit-identical and reference-stable across 120 Hz VehicleSimulation, LapTracker, RaceStandings, and CarCollision ticks', () => {
    const track = makeSyntheticTrackModel();
    const colIndex = new CollisionIndex(track.collision!);
    const carModel = makeSyntheticCarModel();
    const spec = buildCarPhysicsSpec(createSyntheticCatalogEntry(1), { carModel });

    const sim = new VehicleSimulation(spec, colIndex, {
      initialPosition: { x: 0, y: spec.comHeightMeters + 0.05, z: -10 },
      initialYawRad: 0,
    });

    const poseScratch: MutableVehiclePose = {
      position: { x: 0, y: 0, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    };
    const wheelsScratch: readonly [
      MutableInterpolatedWheelRenderState,
      MutableInterpolatedWheelRenderState,
      MutableInterpolatedWheelRenderState,
      MutableInterpolatedWheelRenderState,
    ] = [
      { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 0 },
      { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 0 },
      { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 0 },
      { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 0 },
    ];
    const aiStateScratch: MutableVehicleAiState = {
      position: { x: 0, y: 0, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0, y: 0, z: 0 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      forwardSpeedMps: 0,
      gear: 1,
      wallCollisionCount: 0,
    };

    const tracker = new LapTracker({
      checkpoints: [
        { point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 0, z: -1 }, width: 40 },
        { point: { x: 0, y: 0, z: -100 }, normal: { x: 0, y: 0, z: -1 }, width: 40 },
      ],
    });
    tracker.registerRacer('player', { x: 0, y: 0, z: -10 });

    const standings = new RaceStandings({
      centerline: [
        { x: 0, y: 0, z: 0 },
        { x: 0, y: 0, z: -50 },
        { x: 0, y: 0, z: -100 },
        { x: 0, y: 0, z: -150 },
      ],
    });
    standings.registerRacer('player', { x: 0, y: 0, z: -10 });
    const initialProjRef = standings.getRacerProjection('player');

    const bodyA = sim.createCarCollisionBody('player');
    const bodyB = sim.createCarCollisionBody('ai-0');
    const colSummary: MutableMultiCarCollisionSummary = {
      pairCollisionCount: 0,
      maxClosingSpeedMps: 0,
      playerMaxClosingSpeedMps: 0,
    };
    const lapMeta: MutableRacerLapMeta = {
      completedLaps: 0,
      lapStarted: false,
      finished: false,
      finishTimeSec: null,
    };

    let sharedEmptyEventsRef: readonly unknown[] | null = null;
    for (let tick = 0; tick < 120; tick += 1) {
      sim.stepFixed({ throttle: 0.7, brake: 0, handbrake: 0, steer: 0.05 }, FIXED_DT);
      sim.syncCarCollisionBody(bodyA);
      const summaryOut = resolveMultiCarCollisions([bodyA, bodyB], 2, colSummary);
      expect(summaryOut).toBe(colSummary);

      const events = tracker.updateRacer(
        'player',
        { position: sim.getLivePosePosition() },
        FIXED_DT,
      );
      if (events.length === 0) {
        if (sharedEmptyEventsRef === null) {
          sharedEmptyEventsRef = events;
        } else {
          // Steady-state ticks must return the exact frozen empty-events reference (zero alloc).
          expect(events).toBe(sharedEmptyEventsRef);
        }
      }

      tracker.fillRacerProgressMeta('player', lapMeta);
      const projOut = standings.updateRacerValues(
        'player',
        sim.getLivePosePosition(),
        lapMeta.completedLaps,
        lapMeta.lapStarted,
        lapMeta.finished,
        lapMeta.finishTimeSec,
      );
      expect(projOut).toBe(initialProjRef);
    }

    // Verify scratch interpolation matches allocating APIs bit-for-bit.
    const alpha = 0.375;
    sim.fillInterpolatedPose(alpha, poseScratch);
    const refPose = sim.getInterpolatedPose(alpha);
    expect(poseScratch.position).toEqual(refPose.position);
    expect(poseScratch.orientation).toEqual(refPose.orientation);

    sim.fillInterpolatedWheelStates(alpha, wheelsScratch);
    const refWheels = sim.getInterpolatedWheelStates(alpha);
    for (let i = 0; i < 4; i += 1) {
      expect(wheelsScratch[i]).toEqual(refWheels[i]);
    }

    sim.fillAiVehicleState(aiStateScratch);
    const snap = sim.getSnapshot();
    expect(aiStateScratch.position).toEqual(snap.pose.position);
    expect(aiStateScratch.forwardSpeedMps).toBeCloseTo(snap.forwardSpeedMps, 12);
  });

  it('matches allocating math helpers bit-for-bit in zero-GC frustum and matrix scratch routines', () => {
    const cam = new ChaseCamera();
    cam.snapToPose({
      position: { x: 4, y: 1.2, z: -15 },
      orientation: { x: 0, y: 0.258819, z: 0, w: 0.9659258 },
    });
    const vp = cam.getViewProjectionMatrix();
    const scratchPlanes = createFrustumPlanesScratch();
    const planesOut = extractFrustumPlanesInto(vp, scratchPlanes);
    expect(planesOut).toBe(scratchPlanes);
    expect(planesOut).toEqual(extractFrustumPlanes(vp));

    const pose = {
      position: { x: 3.5, y: 0.72, z: -18.4 },
      orientation: { x: 0.01, y: 0.3, z: -0.02, w: 0.9537 },
    };
    const carMatScratch = new Float32Array(16);
    expect(buildCarWorldModelMatrixInto(pose, 0.45, -0.35, carMatScratch)).toBe(carMatScratch);
    expect(Array.from(carMatScratch)).toEqual(Array.from(buildCarWorldModelMatrix(pose, 0.45, -0.35)));

    const wheelMatScratch = new Float32Array(16);
    expect(buildWheelLocalMatrixInto(-0.75, 0.32, -1.25, true, 0.18, 2.4, wheelMatScratch)).toBe(
      wheelMatScratch,
    );
    expect(Array.from(wheelMatScratch)).toEqual(
      Array.from(buildWheelLocalMatrix({ x: -0.75, y: 0.32, z: -1.25 }, true, 0.18, 2.4)),
    );
  });

  it('enforces single-car & 6-car draw-call budgets via WebGL2 axle wheel instancing with 0 GPU leaks', () => {
    const track = makeSyntheticTrackModel();
    const carModel = makeSyntheticCarModel();
    const cam = new ChaseCamera();
    const playerPose = {
      position: { x: 0, y: 0.5, z: -10 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    };
    cam.snapToPose(playerPose);

    const opponentsAssets = Array.from({ length: 5 }, (_, i) => ({
      id: `ai-${String(i)}`,
      carModel,
      colorSlotIndex: 0,
    }));
    const opponentInstances = Array.from({ length: 5 }, (_, i) => ({
      id: `ai-${String(i)}`,
      pose: {
        position: { x: (i % 2 === 0 ? -2.5 : 2.5), y: 0.5, z: -18 - i * 4 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
      comHeightMeters: 0.45,
    }));

    // 1. Instanced WebGL2 path
    const instMock = createMockDriveGl({ supportInstancing: true });
    const instRenderer = new DriveRenderer(instMock.gl, { initialMode: 'hd' });
    instRenderer.setTrack(track);
    instRenderer.setCar(carModel);

    // Single-car HD render
    const singleStats = instRenderer.render(cam, playerPose, 0.45, 1280, 720);
    expect(singleStats.drawCalls).toBeLessThanOrEqual(SINGLE_CAR_DRAW_CALL_BUDGET);
    // 2 instanced axle draws (front FL+FR + rear RL+RR)
    expect(singleStats.instancedDrawCalls).toBe(2);
    expect(instMock.drawElementsInstancedCalls.every((c) => c.instanceCount === 2)).toBe(true);

    // 6-car Race HD render
    instRenderer.setOpponentCars(opponentsAssets);
    const sixCarHdStats = instRenderer.render(cam, playerPose, 0.45, 1280, 720, {
      opponents: opponentInstances,
    });
    expect(sixCarHdStats.drawCalls).toBeLessThanOrEqual(SIX_CAR_RACE_DRAW_CALL_BUDGET);
    // 6 visible cars × 2 instanced axles = 12 instanced wheel draw calls (down from 24)
    expect(sixCarHdStats.instancedDrawCalls).toBe(12);

    // 6-car Race PS1 render (and verify reusable stats object reference stability)
    instRenderer.setMode('ps1');
    const sixCarPs1Stats = instRenderer.render(cam, playerPose, 0.45, 1280, 720, {
      opponents: opponentInstances,
    });
    expect(sixCarPs1Stats).toBe(sixCarHdStats);
    expect(sixCarPs1Stats.drawCalls).toBeLessThanOrEqual(SIX_CAR_RACE_DRAW_CALL_BUDGET);
    expect(sixCarPs1Stats.instancedDrawCalls).toBe(12);

    // 2. Fallback path (context without drawElementsInstanced) must draw 12 more calls for 6 cars
    const fallbackMock = createMockDriveGl({ supportInstancing: false });
    const fallbackRenderer = new DriveRenderer(fallbackMock.gl, { initialMode: 'hd' });
    fallbackRenderer.setTrack(track);
    fallbackRenderer.setCar(carModel);
    fallbackRenderer.setOpponentCars(opponentsAssets);
    const fallbackSixStats = fallbackRenderer.render(cam, playerPose, 0.45, 1280, 720, {
      opponents: opponentInstances,
    });
    expect(fallbackSixStats.instancedDrawCalls).toBe(0);
    expect(fallbackSixStats.drawCalls).toBe(sixCarHdStats.drawCalls + 12);

    // Clean disposal -> 0 GPU leaks
    instRenderer.dispose();
    fallbackRenderer.dispose();
    expect(instRenderer.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(instMock.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(fallbackMock.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });
});
