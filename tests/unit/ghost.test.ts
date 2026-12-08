import { describe, expect, it } from 'vitest';
import { AssetRepository } from '../../src/assets';
import { InputManager } from '../../src/core/input';
import { buildCarModel, parseCdo, parseCdp, withCarModelTexture } from '../../src/formats/car';
import type { CarCatalogEntry } from '../../src/formats/gtdb';
import {
  COLLISION_SURFACE_GROUND,
  type CollisionMesh,
  buildTrackModel,
  parseTro,
  parseTrp,
  type TrackModel,
} from '../../src/formats/track';
import type { VolEntry, VolInfo } from '../../src/formats/vol';
import {
  DEFAULT_GHOST_SEED,
  GHOST_BINARY_MAGIC,
  GHOST_FIXED_DT,
  GHOST_FORMAT_VERSION,
  GhostFormatError,
  GhostPlayer,
  GhostRecorder,
  LapTracker,
  buildGhostStorageKey,
  decodeGhostRecording,
  encodeGhostRecording,
} from '../../src/game';
import {
  GhostStore,
  createIndexedDbGhostBackend,
  createMemoryGhostBackend,
} from '../../src/io';
import {
  CollisionIndex,
  FIXED_DT,
  type VehicleControls,
  VehicleSimulation,
  buildCarPhysicsSpec,
} from '../../src/physics';
import {
  DriveRenderer,
  DriveSession,
  type DriveLapCompletedEvent,
  type DriveRenderOptions,
  type DriveSessionSnapshot,
  type DriveTelemetrySnapshot,
  EMPTY_GPU_RESOURCE_COUNTS,
  type GlCanvasTarget,
  GlContext,
  type WebGL2DriveRendererContext,
} from '../../src/renderer';
import { buildSyntheticCdo } from '../fixtures/buildCdo';
import { buildSyntheticCdp } from '../fixtures/buildCdp';
import { buildSyntheticTro, type SyntheticSegmentSpec } from '../fixtures/buildTro';
import {
  buildSyntheticTrp,
  encodeClutWord,
  encodeTpageWord,
  pack4BppPixels,
} from '../fixtures/buildTrp';

function createFlatOvalCollisionMesh(): CollisionMesh {
  // Large flat 600 m x 600 m asphalt sheet at y = 0 so a deterministic synthetic closed loop runs smoothly.
  const half = 300;
  const vertices = new Float32Array([
    -half, 0, -half,
    -half, 0, half,
    half, 0, half,
    -half, 0, -half,
    half, 0, half,
    half, 0, -half,
  ]);
  const normals = new Float32Array([
    0, 1, 0,
    0, 1, 0,
  ]);
  return {
    source: 'render-geometry',
    triangleCount: 2,
    vertices,
    normals,
    surfaceTypes: new Uint8Array([COLLISION_SURFACE_GROUND, COLLISION_SURFACE_GROUND]),
    groundMaterials: new Uint8Array([0, 0]),
    segmentIndices: new Uint16Array([0, 0]),
    wallBarriers: [],
    segments: [
      {
        segmentIndex: 0,
        triangleStart: 0,
        triangleCount: 2,
        wallBarrierStart: 0,
        wallBarrierCount: 0,
        bounds: {
          min: { x: -half, y: 0, z: -half },
          max: { x: half, y: 0, z: half },
        },
      },
    ],
    bounds: {
      min: { x: -half, y: 0, z: -half },
      max: { x: half, y: 0, z: half },
    },
  };
}

function createTestCarEntry(carId = 42): CarCatalogEntry {
  return {
    carId,
    carIdHex: `0x${carId.toString(16).padStart(8, '0')}`,
    name: { displayName: 'Ghost Test Coupe', firstPart: 'Ghost', secondPart: 'Coupe', isFallback: false },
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
      newPrice: 30000,
    },
    dimensions: {
      carId,
      unk_0x04: 0,
      length: 4300,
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
      bandAcceleration: [1800, 2400, 2900, 3200, 3100, 2700, 2200],
      engineCc: 2500,
      ps: 280,
      maxPowerRpmRaw: 700,
      torqueKgmRaw: 320,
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

function makeTestCarModel() {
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
        { colorId: 0x30, palettes: [[0x0000, 0x001f]] },
        { colorId: 0x31, palettes: [[0x0000, 0x7c00]] },
      ],
      pixels: new Uint8Array(256 * 224).fill(1),
    }),
  );
  return withCarModelTexture(buildCarModel(cdo, { variant: 'day' }), cdp, { colorSlotIndex: 0 });
}

function makeTestTrackModel(): TrackModel {
  const pal = new Array<number>(16).fill(0x03e0);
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
  for (let i = 0; i < 6; i += 1) {
    segments.push({
      prevSegment: i === 0 ? 5 : i - 1,
      nextSegment: (i + 1) % 6,
      centerRaw: [0, i * 4096 + 2048, 0],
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
      trackLengthRaw: 65536 * 240,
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

function createDriveGlHarness() {
  const livePrograms = new Set<object>();
  const liveVaos = new Set<object>();
  const liveBuffers = new Set<object>();
  const liveTextures = new Set<object>();
  const liveFramebuffers = new Set<object>();
  const liveRenderbuffers = new Set<object>();
  const blendEnableCalls: number[] = [];
  const blendColorAlphas: number[] = [];
  const depthMaskCalls: boolean[] = [];

  const gl = {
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
    POLYGON_OFFSET_FILL: 0x8037,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    BLEND: 0x0be2,
    FUNC_ADD: 0x8006,
    FUNC_REVERSE_SUBTRACT: 0x800b,
    ONE: 1,
    CONSTANT_ALPHA: 0x8003,
    ONE_MINUS_CONSTANT_ALPHA: 0x8004,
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
      if (p) livePrograms.delete(p);
    },
    useProgram: () => {},
    getUniformLocation: () => ({}),
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform2i: () => {},
    uniform3f: () => {},
    uniform4f: () => {},
    uniformMatrix4fv: () => {},
    createVertexArray: () => {
      const v = {};
      liveVaos.add(v);
      return v;
    },
    deleteVertexArray: (v: object | null) => {
      if (v) liveVaos.delete(v);
    },
    bindVertexArray: () => {},
    createBuffer: () => {
      const b = {};
      liveBuffers.add(b);
      return b;
    },
    deleteBuffer: (b: object | null) => {
      if (b) liveBuffers.delete(b);
    },
    bindBuffer: () => {},
    bufferData: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribIPointer: () => {},
    drawElements: () => {},
    drawArrays: () => {},
    createTexture: () => {
      const t = {};
      liveTextures.add(t);
      return t;
    },
    deleteTexture: (t: object | null) => {
      if (t) liveTextures.delete(t);
    },
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texParameterf: () => {},
    pixelStorei: () => {},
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
      if (f) liveFramebuffers.delete(f);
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
      if (r) liveRenderbuffers.delete(r);
    },
    bindRenderbuffer: () => {},
    renderbufferStorage: () => {},
    renderbufferStorageMultisample: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    enable: (cap: number) => {
      if (cap === 0x0be2) blendEnableCalls.push(1);
    },
    disable: (cap: number) => {
      if (cap === 0x0be2) blendEnableCalls.push(0);
    },
    cullFace: () => {},
    frontFace: () => {},
    depthFunc: () => {},
    depthMask: (flag: boolean) => {
      depthMaskCalls.push(flag);
    },
    polygonOffset: () => {},
    blendEquation: () => {},
    blendFunc: () => {},
    blendColor: (_r: number, _g: number, _b: number, a: number) => {
      blendColorAlphas.push(a);
    },
    getParameter: () => 4,
    getExtension: () => null,
    getError: () => 0,
    isContextLost: () => false,
  };

  const canvas: GlCanvasTarget = {
    width: 640,
    height: 480,
    clientWidth: 640,
    clientHeight: 480,
    getContext: () => gl as unknown as WebGL2RenderingContext,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const glContext = new GlContext(canvas);

  return {
    gl: gl as unknown as WebGL2DriveRendererContext,
    glContext,
    blendEnableCalls,
    blendColorAlphas,
    depthMaskCalls,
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

describe('M10.6 — Pure Ghost Recorder, Lossless RLE Binary Codec & Player', () => {
  it('round-trips arbitrary IEEE-754 controls losslessly with high RLE compression', () => {
    const recorder = new GhostRecorder({
      volFingerprint: 'fp-abc123',
      trackId: 'test_oval',
      carId: 77,
      bodyCode: 'tcar0',
      paintIndex: 2,
      transmissionMode: 'manual',
      absEnabled: false,
      spawnPose: { position: { x: 1.25, y: 0.52, z: -4.5 }, yawRad: 0.125 },
      seed: 0x13572468,
      fixedDt: GHOST_FIXED_DT,
    });

    const sourceControls: VehicleControls[] = [];
    // 240 ticks steady full throttle straight (1 RLE run!)
    for (let i = 0; i < 240; i += 1) {
      const c: VehicleControls = {
        throttle: 1,
        brake: 0,
        handbrake: 0,
        steer: 0,
        shiftUp: false,
        shiftDown: false,
      };
      sourceControls.push(c);
      recorder.recordTick(c);
    }
    // 1 tick manual upshift
    const shiftTick: VehicleControls = {
      throttle: 1,
      brake: 0,
      handbrake: 0,
      steer: 0,
      shiftUp: true,
      shiftDown: false,
    };
    sourceControls.push(shiftTick);
    recorder.recordTick(shiftTick);

    // 30 ticks smooth analog steering ramp + fractional brake
    for (let i = 1; i <= 30; i += 1) {
      const c: VehicleControls = {
        throttle: Math.max(0, 1 - i / 30),
        brake: i / 30,
        handbrake: i === 15 ? 0.5 : 0,
        steer: Math.sin(i * 0.173) * 0.85,
        shiftUp: false,
        shiftDown: i === 25,
      };
      sourceControls.push(c);
      recorder.recordTick(c);
    }
    // 120 ticks full lock right + full brake
    for (let i = 0; i < 120; i += 1) {
      const c: VehicleControls = {
        throttle: 0,
        brake: 1,
        handbrake: 0,
        steer: -1,
        shiftUp: false,
        shiftDown: false,
      };
      sourceControls.push(c);
      recorder.recordTick(c);
    }

    const recording = recorder.finalize({
      bestLapTimeSec: 42.345,
      totalTimeSec: sourceControls.length * GHOST_FIXED_DT,
      createdAtIso: '2026-12-03T05:00:00.000Z',
    });

    expect(recording.version).toBe(GHOST_FORMAT_VERSION);
    expect(recording.tickCount).toBe(sourceControls.length);
    // 391 ticks compressed into only 33 RLE runs!
    expect(recording.runs.length).toBeLessThan(40);

    const encoded = encodeGhostRecording(recording);
    // 391 ticks of float64 controls (raw >13 KB) packs into < 1.5 KB (~10x compression including JSON metadata).
    expect(encoded.byteLength).toBeLessThan(1500);

    const decoded = decodeGhostRecording(encoded);
    expect(decoded.volFingerprint).toBe('fp-abc123');
    expect(decoded.trackId).toBe('test_oval');
    expect(decoded.carId).toBe(77);
    expect(decoded.bodyCode).toBe('tcar0');
    expect(decoded.paintIndex).toBe(2);
    expect(decoded.transmissionMode).toBe('manual');
    expect(decoded.absEnabled).toBe(false);
    expect(decoded.seed).toBe(0x13572468);
    expect(decoded.bestLapTimeSec).toBe(42.345);
    expect(decoded.tickCount).toBe(sourceControls.length);
    expect(decoded.spawnPose).toEqual(recording.spawnPose);

    const player = new GhostPlayer(decoded);
    for (let i = 0; i < sourceControls.length; i += 1) {
      expect(player.isFinished()).toBe(false);
      const played = player.stepTick();
      const expected = sourceControls[i]!;
      expect(Object.is(played.throttle, expected.throttle)).toBe(true);
      expect(Object.is(played.brake, expected.brake)).toBe(true);
      expect(Object.is(played.handbrake, expected.handbrake)).toBe(true);
      expect(Object.is(played.steer, expected.steer)).toBe(true);
      expect(played.shiftUp).toBe(expected.shiftUp);
      expect(played.shiftDown).toBe(expected.shiftDown);
    }
    expect(player.isFinished()).toBe(true);
    expect(player.getProgressRatio()).toBe(1);

    // Stepping past end returns safe neutral controls without throwing.
    const postEnd = player.stepTick();
    expect(postEnd.throttle).toBe(0);
    expect(postEnd.brake).toBe(0);
    expect(postEnd.steer).toBe(0);

    // Reset replays identically from tick 0.
    player.reset();
    expect(player.getTickIndex()).toBe(0);
    expect(player.stepTick().throttle).toBe(1);
  });

  it('rejects corrupt, truncated, or mismatched binary payloads with typed GhostFormatError', () => {
    const rec = new GhostRecorder({
      volFingerprint: 'fp',
      trackId: 'trk',
      carId: 1,
      bodyCode: 'abcde',
      paintIndex: 0,
      spawnPose: { position: { x: 0, y: 0.5, z: 0 }, yawRad: 0 },
    });
    rec.recordTick({ throttle: 1, brake: 0, handbrake: 0, steer: 0 });
    const valid = encodeGhostRecording(rec.finalize({ bestLapTimeSec: 10 }));

    // Truncated header
    expect(() => decodeGhostRecording(valid.slice(0, 8))).toThrowError(GhostFormatError);

    // Invalid magic
    const badMagic = valid.slice();
    badMagic[0] = 0x00;
    expect(() => decodeGhostRecording(badMagic)).toThrowError(GhostFormatError);

    // Unsupported version
    const badVer = valid.slice();
    new DataView(badVer.buffer).setUint16(4, 99, true);
    expect(() => decodeGhostRecording(badVer)).toThrowError(GhostFormatError);

    // Trailing garbage
    const trailing = new Uint8Array(valid.byteLength + 2);
    trailing.set(valid);
    expect(() => decodeGhostRecording(trailing)).toThrowError(GhostFormatError);

    // Magic constant check
    expect(new DataView(valid.buffer).getUint32(0, true)).toBe(GHOST_BINARY_MAGIC);
  });

  it('produces bit-identical 120 Hz VehicleSimulation poses and lap times on deterministic replay', async () => {
    const mesh = createFlatOvalCollisionMesh();
    const colIndex = new CollisionIndex(mesh);
    const carEntry = createTestCarEntry(99);
    const spec = buildCarPhysicsSpec(carEntry);
    const spawnPose = {
      position: { x: 0, y: spec.comHeightMeters + 0.05, z: 0 },
      yawRad: 0,
    };

    // Synthetic closed 2-gate loop (Start/Finish at z=-20 going -Z, turnaround checkpoint at x=-55 going +Z, return to Start/Finish)
    // Simpler: 3-checkpoint left-turn circuit that completes a valid lap within ~14 seconds!
    const checkpoints = [
      { point: { x: 0, y: 0, z: -20 }, normal: { x: 0, y: 0, z: -1 }, width: 90 },
      { point: { x: -45, y: 0, z: -75 }, normal: { x: -1, y: 0, z: 0 }, width: 90 },
      { point: { x: -55, y: 0, z: -10 }, normal: { x: 0, y: 0, z: 1 }, width: 90 },
      { point: { x: -15, y: 0, z: 25 }, normal: { x: 1, y: 0, z: 0 }, width: 90 },
    ];

    const runWithInput = (
      sim: VehicleSimulation,
      tracker: LapTracker,
      nextControls: (tick: number) => VehicleControls,
      totalTicks: number,
    ) => {
      tracker.registerRacer('player', spawnPose.position, { startBehindFinish: true });
      const poseSamples: ReturnType<VehicleSimulation['getPose']>[] = [];
      for (let tick = 0; tick < totalTicks; tick += 1) {
        const ctrl = nextControls(tick);
        sim.stepFixed(ctrl, FIXED_DT);
        const pose = sim.getPose();
        tracker.updateRacer('player', { position: pose.position }, FIXED_DT);
        if (tick % 120 === 0 || tick === totalTicks - 1) {
          poseSamples.push(pose);
        }
      }
      return {
        poseSamples,
        lapSnap: tracker.getRacerSnapshot('player'),
      };
    };

    const totalTicks = 120 * 16; // 16 seconds at 120 Hz
    const recorder = new GhostRecorder({
      volFingerprint: 'fp-det',
      trackId: 'synth_circuit',
      carId: carEntry.carId,
      bodyCode: 'tcar0',
      paintIndex: 0,
      transmissionMode: 'auto',
      absEnabled: true,
      spawnPose,
      seed: DEFAULT_GHOST_SEED,
      fixedDt: FIXED_DT,
    });

    const simLive = new VehicleSimulation(spec, colIndex, {
      initialPosition: spawnPose.position,
      initialYawRad: spawnPose.yawRad,
      transmissionMode: 'auto',
      absEnabled: true,
    });
    const trackerLive = new LapTracker({ checkpoints });

    const liveResult = runWithInput(
      simLive,
      trackerLive,
      (tick) => {
        // Drive forward (-Z), turn left through checkpoints 1->2->3 and back across Start/Finish.
        let ctrl: VehicleControls;
        if (tick < 240) {
          ctrl = { throttle: 1, brake: 0, handbrake: 0, steer: 0 };
        } else if (tick < 300) {
          ctrl = { throttle: 0.4, brake: 0.25, handbrake: 0, steer: 0.62 };
        } else if (tick < 1100) {
          ctrl = { throttle: 0.65, brake: 0, handbrake: 0, steer: 0.55 };
        } else {
          ctrl = { throttle: 0.85, brake: 0, handbrake: 0, steer: 0.22 };
        }
        recorder.recordTick(ctrl);
        return ctrl;
      },
      totalTicks,
    );

    const recording = recorder.finalize({
      bestLapTimeSec: liveResult.lapSnap.bestLapTimeSec,
      totalTimeSec: totalTicks * FIXED_DT,
    });

    // Store in GhostStore (binary encode -> store -> load -> decode)
    const store = new GhostStore({ backend: createMemoryGhostBackend() });
    await store.saveGhost(recording);
    const loaded = await store.loadBestGhost('fp-det', 'synth_circuit');
    expect(loaded).not.toBeNull();

    // Replay on a completely fresh VehicleSimulation & LapTracker
    const player = new GhostPlayer(loaded!);
    const simReplay = new VehicleSimulation(spec, colIndex, {
      initialPosition: loaded!.spawnPose.position,
      initialYawRad: loaded!.spawnPose.yawRad,
      transmissionMode: loaded!.transmissionMode,
      absEnabled: loaded!.absEnabled,
    });
    const trackerReplay = new LapTracker({ checkpoints });

    const replayResult = runWithInput(
      simReplay,
      trackerReplay,
      () => player.stepTick(),
      loaded!.tickCount,
    );

    expect(replayResult.poseSamples.length).toBe(liveResult.poseSamples.length);
    for (let i = 0; i < liveResult.poseSamples.length; i += 1) {
      const a = liveResult.poseSamples[i]!;
      const b = replayResult.poseSamples[i]!;
      expect(Object.is(b.position.x, a.position.x)).toBe(true);
      expect(Object.is(b.position.y, a.position.y)).toBe(true);
      expect(Object.is(b.position.z, a.position.z)).toBe(true);
      expect(Object.is(b.orientation.x, a.orientation.x)).toBe(true);
      expect(Object.is(b.orientation.y, a.orientation.y)).toBe(true);
      expect(Object.is(b.orientation.z, a.orientation.z)).toBe(true);
      expect(Object.is(b.orientation.w, a.orientation.w)).toBe(true);
    }
    expect(replayResult.lapSnap.completedLaps).toBe(liveResult.lapSnap.completedLaps);
    expect(replayResult.lapSnap.clearedCheckpoints).toBe(liveResult.lapSnap.clearedCheckpoints);
    expect(Object.is(replayResult.lapSnap.bestLapTimeSec, liveResult.lapSnap.bestLapTimeSec)).toBe(
      true,
    );
    expect(Object.is(replayResult.lapSnap.currentLapTimeSec, liveResult.lapSnap.currentLapTimeSec)).toBe(
      true,
    );
  });
});

describe('M10.6 — GhostStore Persistence, Fallback & Clear', () => {
  const makeRec = (trackId: string, bestLapTimeSec: number, fp = 'vol-1') => {
    const r = new GhostRecorder({
      volFingerprint: fp,
      trackId,
      carId: 10,
      bodyCode: 'tcar0',
      paintIndex: 1,
      spawnPose: { position: { x: 0, y: 0.5, z: 0 }, yawRad: 0 },
    });
    r.recordTick({ throttle: 1, brake: 0, handbrake: 0, steer: 0 });
    return r.finalize({ bestLapTimeSec, totalTimeSec: bestLapTimeSec });
  };

  it('saves only strictly faster ghosts via saveIfFaster and clears cleanly', async () => {
    const store = new GhostStore({ backend: createMemoryGhostBackend() });
    expect(buildGhostStorageKey('vol-1', 'TRACK_A')).toContain('track_a');

    const first = await store.saveIfFaster(makeRec('track_a', 65.5));
    expect(first.saved).toBe(true);
    expect(first.reason).toBe('first');
    expect(first.previousBestSec).toBeNull();

    const slower = await store.saveIfFaster(makeRec('track_a', 68.0));
    expect(slower.saved).toBe(false);
    expect(slower.reason).toBe('not-faster');
    expect(slower.previousBestSec).toBe(65.5);

    const faster = await store.saveIfFaster(makeRec('track_a', 61.25));
    expect(faster.saved).toBe(true);
    expect(faster.reason).toBe('faster');
    expect(faster.previousBestSec).toBe(65.5);

    await store.saveIfFaster(makeRec('track_b', 48.0));
    await store.saveIfFaster(makeRec('track_a', 50.0, 'vol-2'));

    expect(await store.hasGhost('vol-1', 'track_a')).toBe(true);
    const listVol1 = await store.listGhostSummaries('vol-1');
    expect(listVol1.map((s) => s.trackId)).toEqual(['track_a', 'track_b']);
    expect(listVol1[0]?.bestLapTimeSec).toBe(61.25);
    expect((await store.listGhostSummaries('  vol-1  ')).map((s) => s.trackId)).toEqual([
      'track_a',
      'track_b',
    ]);

    await store.deleteGhost('vol-1', 'track_b');
    expect(await store.hasGhost('vol-1', 'track_b')).toBe(false);

    await store.clear();
    expect(await store.listGhostSummaries()).toEqual([]);
    expect(await store.loadBestGhost('vol-1', 'track_a')).toBeNull();
  });

  it('falls back seamlessly to in-memory storage when indexedDB is unavailable or throws', async () => {
    const noIdbStore = new GhostStore({
      backend: createIndexedDbGhostBackend({ indexedDB: undefined }),
    });
    await noIdbStore.saveGhost(makeRec('fallback_trk', 55.2));
    const loaded = await noIdbStore.loadBestGhost('vol-1', 'fallback_trk');
    expect(loaded?.bestLapTimeSec).toBe(55.2);
    await noIdbStore.clear();
    expect(await noIdbStore.loadBestGhost('vol-1', 'fallback_trk')).toBeNull();

    // Throwing IndexedDB open (e.g. private browsing SecurityError)
    const throwingIdb = {
      open: () => {
        throw new Error('SecurityError: IndexedDB blocked');
      },
    } as unknown as IDBFactory;
    const restrictedStore = new GhostStore({
      backend: createIndexedDbGhostBackend({ indexedDB: throwingIdb }),
    });
    await restrictedStore.saveGhost(makeRec('private_trk', 52.0));
    const loadedPrivate = await restrictedStore.loadBestGhost('vol-1', 'private_trk');
    expect(loadedPrivate?.bestLapTimeSec).toBe(52.0);
  });
});

describe('M10.6 — DriveRenderer & DriveSession Translucent Ghost Playback & 0 GPU Leaks', () => {
  it('renders authentic ghost mesh with translucent blending in HD & PS1 and leaks 0 GPU handles', async () => {
    const harness = createDriveGlHarness();
    const carModel = makeTestCarModel();
    const trackModel = makeTestTrackModel();
    const carEntry = createTestCarEntry(77);

    const volInfo: VolInfo = {
      fingerprint: 'ghost-vol-fp',
      fileCount: 4,
      entryCount: 5,
      warnings: [],
      variant: 'synthetic',
    };
    const entries: VolEntry[] = [
      { path: 'carobj/tcar0.cdo.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/tcar0.cdp.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/test_trk.tro.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/test_trk.trp.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
    ];
    const repo = new AssetRepository({
      volInfo,
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: async () => ({ carModel }),
        loadTrackResources: async () => ({ trackModel }),
      },
    });

    const ghostStore = new GhostStore({ backend: createMemoryGhostBackend() });
    const inputManager = new InputManager({ initialContext: 'race' });

    const session = new DriveSession({
      glContext: harness.glContext,
      gl: harness.gl,
      inputManager,
      assetRepository: repo,
      ghostStore,
      initialMode: 'hd',
      initialSessionMode: 'time-trial',
      rendererFactory: (gl, opts) => new DriveRenderer(gl, opts),
    });

    session.start();
    const ok = await session.loadSession({
      carEntry,
      bodyCode: 'tcar0',
      trackStem: 'test_trk',
      colorSlotIndex: 0,
    });
    expect(ok).toBe(true);

    // Record a short 10-tick ghost starting at the exact session spawn pose
    const initialPose = session.getTelemetry().pose;
    const rec = new GhostRecorder({
      volFingerprint: volInfo.fingerprint,
      trackId: 'test_trk',
      carId: carEntry.carId,
      bodyCode: 'tcar0',
      paintIndex: 0,
      spawnPose: { position: initialPose.position, yawRad: 0 },
    });
    for (let i = 0; i < 60; i += 1) {
      rec.recordTick({ throttle: 1, brake: 0, handbrake: 0, steer: 0 });
    }
    const ghostRec = rec.finalize({ bestLapTimeSec: 30.5 });

    const loadedGhost = await session.loadGhostRecording(ghostRec);
    expect(loadedGhost).toBe(true);
    expect(session.getSnapshot().ghostAvailable).toBe(true);
    expect(session.getTelemetry().race.ghostActive).toBe(true);

    // Step frames in HD and PS1 modes: ghost blends cleanly without colliding with stationary player
    harness.blendEnableCalls.length = 0;
    harness.blendColorAlphas.length = 0;
    harness.depthMaskCalls.length = 0;
    session.stepFrame(1 / 60);
    expect(harness.blendEnableCalls).toContain(1);
    expect(harness.blendEnableCalls[harness.blendEnableCalls.length - 1]).toBe(0);
    expect(harness.blendColorAlphas.some((a) => a > 0.3 && a < 0.7)).toBe(true);
    expect(harness.depthMaskCalls).toContain(false);
    expect(harness.depthMaskCalls[harness.depthMaskCalls.length - 1]).toBe(true);

    // Switch to PS1 mode and render ghost
    harness.blendEnableCalls.length = 0;
    session.setRenderMode('ps1');
    session.stepFrame(1 / 60);
    expect(harness.blendEnableCalls).toContain(1);

    // Ghost is strictly non-colliding: stationary player stays unpushed even though ghost spawned on same spot
    expect(session.getTelemetry().speedMps).toBeLessThan(0.5);

    // Toggle ghost off and back on, then dispose -> exact 0 leaked GPU resources
    session.setGhostEnabled(false);
    expect(session.getTelemetry().race.ghostActive).toBe(false);
    session.setGhostEnabled(true);
    expect(session.getTelemetry().race.ghostActive).toBe(true);

    session.dispose();
    expect(session.getGpuResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });

  it('activates saved ghost immediately after Lap 1 for Lap 2+, KeyR reset, Ghost On/Off, Time Trial re-entry, and HD/PS1 rendering with 0 GPU leaks (M10.9)', async () => {
    const harness = createDriveGlHarness();
    const carModel = makeTestCarModel();
    const baseTrack = makeTestTrackModel();
    const ovalTrack: TrackModel = {
      ...baseTrack,
      collision: createFlatOvalCollisionMesh(),
      startGrid: [
        { position: { x: 0, y: 0, z: 0 }, forward: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 } },
      ],
      checkpoints: [
        { point: { x: 0, y: 0, z: 5 }, normal: { x: 0, y: 0, z: -1 }, width: 240 },
        { point: { x: -45, y: 0, z: -20 }, normal: { x: 0, y: 0, z: 1 }, width: 240 },
      ],
    };
    const carEntry = createTestCarEntry(99);

    const volInfo: VolInfo = {
      fingerprint: 'm109-vol-fp',
      fileCount: 4,
      entryCount: 5,
      warnings: [],
      variant: 'synthetic',
    };
    const entries: VolEntry[] = [
      { path: 'carobj/tcar0.cdo.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/tcar0.cdp.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/oval_m109.tro.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/oval_m109.trp.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
    ];
    const repo = new AssetRepository({
      volInfo,
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: async () => ({ carModel }),
        loadTrackResources: async () => ({ trackModel: ovalTrack }),
      },
    });

    const ghostStore = new GhostStore({ backend: createMemoryGhostBackend() });
    const inputManager = new InputManager({ initialContext: 'race' });

    const renderedGhostPositions: { x: number; y: number; z: number }[] = [];
    const stateHistory: DriveSessionSnapshot[] = [];
    const lapEvents: DriveLapCompletedEvent[] = [];
    const telemetryHistory: DriveTelemetrySnapshot[] = [];

    const session = new DriveSession({
      glContext: harness.glContext,
      gl: harness.gl,
      inputManager,
      assetRepository: repo,
      ghostStore,
      initialMode: 'hd',
      initialSessionMode: 'time-trial',
      onStateChange: (snap) => stateHistory.push(snap),
      onTelemetryUpdate: (tel) => telemetryHistory.push(tel),
      onLapCompleted: (ev) => lapEvents.push(ev),
      rendererFactory: (gl, opts) => {
        const inner = new DriveRenderer(gl, opts);
        const origRender = inner.render.bind(inner);
        inner.render = (camera, carPose, comHeight, w, h, options?: DriveRenderOptions) => {
          if (options?.ghost !== undefined) {
            renderedGhostPositions.push({ ...options.ghost.pose.position });
          }
          return origRender(camera, carPose, comHeight, w, h, options);
        };
        return inner;
      },
    });

    session.start();
    const ok = await session.loadSession({
      carEntry,
      bodyCode: 'tcar0',
      trackStem: 'oval_m109',
      colorSlotIndex: 0,
    });
    expect(ok).toBe(true);
    await session.waitForGhostReady();

    expect(session.getSnapshot().ghostAvailable).toBe(false);
    expect(session.getSnapshot().ghostBestLapTimeSec).toBeNull();
    expect(renderedGhostPositions.length).toBe(0);

    // Helper: drive a complete valid lap using real InputManager KeyboardEvent.code keys (W + A left-turn oval).
    const driveOneLap = (maxFrames = 2400, steerDelayFrames = 120): boolean => {
      const startCompleted = session.getTelemetry().race.completedLaps;
      inputManager.handleKeyEvent({ type: 'keydown', code: 'KeyW', repeat: false });
      if (steerDelayFrames === 0) {
        inputManager.handleKeyEvent({ type: 'keydown', code: 'KeyA', repeat: false });
      }
      for (let f = 0; f < maxFrames; f += 1) {
        if (steerDelayFrames > 0 && f === steerDelayFrames) {
          inputManager.handleKeyEvent({ type: 'keydown', code: 'KeyA', repeat: false });
        }
        session.stepFrame(1 / 60);
        if (session.getTelemetry().race.completedLaps > startCompleted) {
          inputManager.releaseAll();
          return true;
        }
      }
      inputManager.releaseAll();
      return false;
    };

    // 1. Complete valid standing-start Lap 1 -> ghost persists & activates IMMEDIATELY for UI + Lap 2.
    expect(driveOneLap(2400)).toBe(true);
    await session.waitForGhostReady();

    expect(session.getTelemetry().race.shortcutCount).toBe(0);
    expect(lapEvents.length).toBe(1);
    expect(lapEvents[0]?.ghostSaved).toBe(true);
    expect(await ghostStore.hasGhost(volInfo.fingerprint, 'oval_m109')).toBe(true);

    const savedSummary = await ghostStore.getGhostSummary(volInfo.fingerprint, 'oval_m109');
    expect(savedSummary).not.toBeNull();
    expect(savedSummary!.bestLapTimeSec).toBeCloseTo(lapEvents[0]!.lapTimeSec, 5);

    const postLap1Snap = session.getSnapshot();
    expect(postLap1Snap.ghostAvailable).toBe(true);
    expect(postLap1Snap.ghostBestLapTimeSec).toBeCloseTo(lapEvents[0]!.lapTimeSec, 5);
    expect(postLap1Snap.ghostSavedThisSession).toBe(true);
    expect(stateHistory[stateHistory.length - 1]?.ghostAvailable).toBe(true);
    const latestTelemetry = telemetryHistory[telemetryHistory.length - 1];
    expect(latestTelemetry?.race.ghostActive).toBe(true);
    expect(latestTelemetry?.race.ghostSavedThisSession).toBe(true);

    // 2. Continue onto Lap 2: ghost spawns at start pose, moves forward, and draws translucently in HD & PS1.
    // Verify PS1 translucent ghost draw call right at Lap 2 entry while ghost is ahead in the camera frustum.
    harness.blendEnableCalls.length = 0;
    harness.blendColorAlphas.length = 0;
    harness.depthMaskCalls.length = 0;
    session.setRenderMode('ps1');
    session.stepFrame(1 / 60);
    expect(harness.blendEnableCalls).toContain(1);
    expect(harness.blendEnableCalls[harness.blendEnableCalls.length - 1]).toBe(0);
    expect(harness.blendColorAlphas.some((a) => a > 0.3 && a < 0.7)).toBe(true);
    expect(harness.depthMaskCalls).toContain(false);
    expect(harness.depthMaskCalls[harness.depthMaskCalls.length - 1]).toBe(true);
    session.setRenderMode('hd');

    renderedGhostPositions.length = 0;
    harness.blendEnableCalls.length = 0;
    harness.blendColorAlphas.length = 0;
    harness.depthMaskCalls.length = 0;

    for (let f = 0; f < 120; f += 1) {
      session.stepFrame(1 / 60);
    }
    expect(renderedGhostPositions.length).toBeGreaterThanOrEqual(120);
    const lap2Start = renderedGhostPositions[0]!;
    const lap2End = renderedGhostPositions[renderedGhostPositions.length - 1]!;
    const lap2GhostDist = Math.hypot(lap2End.x - lap2Start.x, lap2End.z - lap2Start.z);
    expect(lap2GhostDist).toBeGreaterThan(5.0);
    expect(harness.blendEnableCalls).toContain(1);
    expect(harness.blendEnableCalls[harness.blendEnableCalls.length - 1]).toBe(0);
    expect(harness.blendColorAlphas.some((a) => a > 0.3 && a < 0.7)).toBe(true);
    expect(harness.depthMaskCalls).toContain(false);
    expect(harness.depthMaskCalls[harness.depthMaskCalls.length - 1]).toBe(true);

    // 3. Complete rolling Lap 2 -> must NOT corrupt/overwrite standing-start ghost in GhostStore, and restarts ghost.
    const lap1TickCount = savedSummary!.tickCount;
    expect(driveOneLap(2400, 0)).toBe(true);
    await session.waitForGhostReady();
    expect(lapEvents.length).toBe(2);
    expect(lapEvents[1]?.ghostSaved).toBe(false);
    const afterLap2Summary = await ghostStore.getGhostSummary(volInfo.fingerprint, 'oval_m109');
    expect(afterLap2Summary?.tickCount).toBe(lap1TickCount);

    // Ghost restarted back at spawnPose for Lap 3 instead of staying frozen at the end of Lap 1.
    renderedGhostPositions.length = 0;
    session.stepFrame(1 / 60);
    expect(renderedGhostPositions.length).toBeGreaterThanOrEqual(1);
    expect(Math.hypot(renderedGhostPositions[0]!.x, renderedGhostPositions[0]!.z)).toBeLessThan(1.0);

    // 4. KeyR Reset -> ghost stays available & active, resets to start, and moves forward cleanly.
    inputManager.handleKeyEvent({ type: 'keydown', code: 'KeyR', repeat: false });
    session.stepFrame(1 / 60);
    inputManager.handleKeyEvent({ type: 'keyup', code: 'KeyR', repeat: false });
    await session.waitForGhostReady();

    expect(session.getSnapshot().ghostAvailable).toBe(true);
    expect(session.getSnapshot().ghostSavedThisSession).toBe(false);
    expect(session.getTelemetry().race.ghostActive).toBe(true);

    renderedGhostPositions.length = 0;
    harness.blendEnableCalls.length = 0;
    harness.blendColorAlphas.length = 0;
    harness.depthMaskCalls.length = 0;
    for (let f = 0; f < 120; f += 1) {
      session.stepFrame(1 / 60);
    }
    const resetStart = renderedGhostPositions[0]!;
    const resetEnd = renderedGhostPositions[renderedGhostPositions.length - 1]!;
    expect(Math.hypot(resetEnd.x - resetStart.x, resetEnd.z - resetStart.z)).toBeGreaterThan(5.0);
    expect(harness.blendEnableCalls).toContain(1);
    expect(harness.blendEnableCalls[harness.blendEnableCalls.length - 1]).toBe(0);
    expect(harness.blendColorAlphas.some((a) => a > 0.3 && a < 0.7)).toBe(true);
    expect(harness.depthMaskCalls).toContain(false);
    expect(harness.depthMaskCalls[harness.depthMaskCalls.length - 1]).toBe(true);

    // Verify PS1 translucent ghost draw calls after KeyR reset too.
    harness.blendEnableCalls.length = 0;
    harness.depthMaskCalls.length = 0;
    session.setRenderMode('ps1');
    session.stepFrame(1 / 60);
    expect(harness.blendEnableCalls).toContain(1);
    expect(harness.blendEnableCalls[harness.blendEnableCalls.length - 1]).toBe(0);
    expect(harness.depthMaskCalls).toContain(false);
    expect(harness.depthMaskCalls[harness.depthMaskCalls.length - 1]).toBe(true);
    session.setRenderMode('hd');

    // 5. Toggle Ghost Off / On, re-select Time Trial, suppress in Race mode, and verify reload from GhostStore.
    session.setGhostEnabled(false);
    expect(session.getTelemetry().race.ghostActive).toBe(false);
    const drawCallsGhostOff = session.getDebugStats().renderStats.drawCalls;

    session.setGhostEnabled(true);
    expect(session.getTelemetry().race.ghostActive).toBe(true);
    const drawCallsGhostOn = session.getDebugStats().renderStats.drawCalls;
    expect(drawCallsGhostOn).toBeGreaterThan(drawCallsGhostOff);

    session.startRace({ targetLaps: 3, countdownSeconds: 3 });
    expect(session.getTelemetry().race.ghostActive).toBe(false);

    session.startTimeTrial({ ghostEnabled: true });
    await session.waitForGhostReady();
    expect(session.getSnapshot().ghostAvailable).toBe(true);
    expect(session.getTelemetry().race.ghostActive).toBe(true);

    // Explicitly clear in-memory ghost, then re-enter Time Trial -> automatically reloads persisted ghost from GhostStore.
    await session.loadGhostRecording(null);
    expect(session.getSnapshot().ghostAvailable).toBe(false);
    session.startTimeTrial({ ghostEnabled: true });
    await session.waitForGhostReady();
    expect(session.getSnapshot().ghostAvailable).toBe(true);
    expect(session.getTelemetry().race.ghostActive).toBe(true);

    // Dispose -> exact 0 leaked GPU handles.
    session.dispose();
    expect(session.getGpuResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });

  it('handles immediate KeyR reset while async GhostStore.saveIfFaster is still in flight without losing the ghost (M10.9)', async () => {
    const harness = createDriveGlHarness();
    const carModel = makeTestCarModel();
    const baseTrack = makeTestTrackModel();
    const ovalTrack: TrackModel = {
      ...baseTrack,
      collision: createFlatOvalCollisionMesh(),
      startGrid: [
        { position: { x: 0, y: 0, z: 0 }, forward: { x: 0, y: 0, z: -1 }, up: { x: 0, y: 1, z: 0 } },
      ],
      checkpoints: [
        { point: { x: 0, y: 0, z: 5 }, normal: { x: 0, y: 0, z: -1 }, width: 240 },
        { point: { x: -45, y: 0, z: -20 }, normal: { x: 0, y: 0, z: 1 }, width: 240 },
      ],
    };
    const carEntry = createTestCarEntry(99);
    const volInfo: VolInfo = {
      fingerprint: 'm109-race-fp',
      fileCount: 4,
      entryCount: 5,
      warnings: [],
      variant: 'synthetic',
    };
    const entries: VolEntry[] = [
      { path: 'carobj/tcar0.cdo.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/tcar0.cdp.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/oval_race.tro.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/oval_race.trp.gz', kind: 'file', address: 0, size: 100, unixTime: 0, isGzip: true },
    ];
    const repo = new AssetRepository({
      volInfo,
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: async () => ({ carModel }),
        loadTrackResources: async () => ({ trackModel: ovalTrack }),
      },
    });

    // Gate backend.put() behind a deferred promise to simulate slow IndexedDB commit during immediate KeyR.
    const innerBackend = createMemoryGhostBackend();
    const putGate: { release: (() => void) | null } = { release: null };
    const delayedBackend = {
      get: (k: string) => innerBackend.get(k),
      put: async (rec: Parameters<typeof innerBackend.put>[0]) => {
        await new Promise<void>((resolve) => {
          putGate.release = resolve;
        });
        await innerBackend.put(rec);
      },
      delete: (k: string) => innerBackend.delete(k),
      clear: () => innerBackend.clear(),
      listAll: () => innerBackend.listAll(),
    };

    const ghostStore = new GhostStore({ backend: delayedBackend });
    const inputManager = new InputManager({ initialContext: 'race' });
    const session = new DriveSession({
      glContext: harness.glContext,
      gl: harness.gl,
      inputManager,
      assetRepository: repo,
      ghostStore,
      initialMode: 'hd',
      initialSessionMode: 'time-trial',
      rendererFactory: (gl, opts) => new DriveRenderer(gl, opts),
    });

    session.start();
    expect(
      await session.loadSession({
        carEntry,
        bodyCode: 'tcar0',
        trackStem: 'oval_race',
        colorSlotIndex: 0,
      }),
    ).toBe(true);
    await session.waitForGhostReady();

    // Drive Lap 1 until completion triggers async saveIfFaster().
    inputManager.handleKeyEvent({ type: 'keydown', code: 'KeyW', repeat: false });
    let completed = false;
    for (let f = 0; f < 2400; f += 1) {
      if (f === 120) {
        inputManager.handleKeyEvent({ type: 'keydown', code: 'KeyA', repeat: false });
      }
      session.stepFrame(1 / 60);
      if (session.getTelemetry().race.completedLaps >= 1) {
        completed = true;
        break;
      }
    }
    inputManager.releaseAll();
    expect(completed).toBe(true);

    // Wait one microtask so saveIfFaster reaches the gated put(), then immediately press KeyR!
    await Promise.resolve();
    await Promise.resolve();
    session.resetCar();

    // Release the pending IndexedDB put and await ghost readiness.
    putGate.release?.();
    await session.waitForGhostReady();

    expect(session.getSnapshot().ghostAvailable).toBe(true);
    expect(session.getSnapshot().ghostSavedThisSession).toBe(false);
    expect(session.getTelemetry().race.ghostActive).toBe(true);

    session.dispose();
    expect(session.getGpuResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });
});
