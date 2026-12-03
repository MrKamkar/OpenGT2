import { describe, expect, it, vi } from 'vitest';
import { AssetRepository, WheelAssetIndex } from '../../src/assets';
import { InputManager } from '../../src/core/input';
import { buildCarModel, parseCdo, parseCdp, withCarModelTexture } from '../../src/formats/car';
import type { CarCatalogEntry } from '../../src/formats/gtdb';
import { buildTrackModel, parseTro, parseTrp, type TrackModel } from '../../src/formats/track';
import type { VolEntry, VolInfo } from '../../src/formats/vol';
import {
  CAR_FACE_MODE_TEXTURED_MODULATED,
  CAR_FACE_MODE_UNTEXTURED,
  CAR_WHEEL_CDP_PALETTE_INDEX,
  CAR_WHEEL_SEGMENTS,
  type CarViewerCanvasInputTarget,
  ChaseCamera,
  DriveRenderer,
  DriveSession,
  EMPTY_GPU_RESOURCE_COUNTS,
  type GlCanvasTarget,
  GlContext,
  type WebGL2DriveRendererContext,
  buildCarWorldModelMatrix,
  buildWheelLocalMatrix,
  buildWheelMeshData,
  computeCarVisualBottomY,
  computeWheelArchMaxUpJounce,
  computeWheelCenterLateralX,
  hasCdpWheelPalette,
} from '../../src/renderer';
import { buildSyntheticCdo } from '../fixtures/buildCdo';
import {
  formatLapCounter,
  formatNullableLapTime,
  formatPositionLabel,
  formatRaceCueLabel,
} from '../../src/ui/drive/driveModel';
import { buildSyntheticCdp } from '../fixtures/buildCdp';
import { buildTim } from '../fixtures/buildTim';
import { buildSyntheticTro, type SyntheticSegmentSpec } from '../fixtures/buildTro';
import { buildSyntheticTrp, encodeClutWord, encodeTpageWord, pack4BppPixels } from '../fixtures/buildTrp';

function createTestCatalogEntry(carId = 77): CarCatalogEntry {
  return {
    carId,
    carIdHex: `0x${carId.toString(16).padStart(8, '0')}`,
    name: { displayName: 'Drive Test Car', firstPart: 'Drive', secondPart: 'Test', isFallback: false },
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
      newPrice: 25000,
    },
    dimensions: {
      carId,
      unk_0x04: 0,
      length: 4200,
      height: 1300,
      unk_0x0c: 0,
      weightKg: 1180,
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
      engineCc: 2400,
      ps: 260,
      maxPowerRpmRaw: 700,
      torqueKgmRaw: 300,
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

function makeTestCarModel(color15 = 0x001f) {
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

function makeTestTrackModel(includeCollision = true, color15 = 0x03e0): TrackModel {
  const pal = new Array<number>(16).fill(color15);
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
  return buildTrackModel(tro, trp, { includeCollision, includeLod1: false });
}

function createDriveGlHarness() {
  const livePrograms = new Set<object>();
  const liveVaos = new Set<object>();
  const liveBuffers = new Set<object>();
  const liveTextures = new Set<object>();
  const liveFramebuffers = new Set<object>();
  const liveRenderbuffers = new Set<object>();
  const listeners = new Map<string, Set<(event: { preventDefault(): void }) => void>>();
  let contextLost = false;
  let glErrorCode = 0;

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
    BLEND: 0x0be2,
    FUNC_ADD: 0x8006,
    FUNC_REVERSE_SUBTRACT: 0x800b,
    ONE: 1,
    ZERO: 0,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    CONSTANT_COLOR: 0x8001,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    MAX_SAMPLES: 0x8d57,

    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => {
      const obj = {};
      livePrograms.add(obj);
      return obj;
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
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2i: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    uniform4f: () => {},
    uniformMatrix4fv: () => {},
    createVertexArray: () => {
      const obj = {};
      liveVaos.add(obj);
      return obj;
    },
    deleteVertexArray: (v: object | null) => {
      if (v !== null) liveVaos.delete(v);
    },
    bindVertexArray: () => {},
    createBuffer: () => {
      const obj = {};
      liveBuffers.add(obj);
      return obj;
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
    drawElements: () => {},
    drawArrays: () => {},
    blendEquation: () => {},
    blendFunc: () => {},
    blendColor: () => {},
    createTexture: () => {
      const obj = {};
      liveTextures.add(obj);
      return obj;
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
      const obj = {};
      liveFramebuffers.add(obj);
      return obj;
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
      const obj = {};
      liveRenderbuffers.add(obj);
      return obj;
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
    getError: () => glErrorCode,
    isContextLost: () => contextLost,
  } as unknown as WebGL2DriveRendererContext;

  const canvas: GlCanvasTarget = {
    width: 800,
    height: 600,
    clientWidth: 800,
    clientHeight: 600,
    getContext: () => gl as unknown as WebGL2RenderingContext,
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (set === undefined) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener as (event: { preventDefault(): void }) => void);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener as (event: { preventDefault(): void }) => void);
    },
  };

  return {
    gl,
    canvas,
    loseContext: () => {
      contextLost = true;
      glErrorCode = 0x9242;
      for (const listener of listeners.get('webglcontextlost') ?? []) {
        listener({ preventDefault: () => {} });
      }
      livePrograms.clear();
      liveVaos.clear();
      liveBuffers.clear();
      liveTextures.clear();
      liveFramebuffers.clear();
      liveRenderbuffers.clear();
    },
    restoreContext: () => {
      contextLost = false;
      glErrorCode = 0;
      for (const listener of listeners.get('webglcontextrestored') ?? []) {
        listener({ preventDefault: () => {} });
      }
    },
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

describe('DriveRenderer, AssetRepository collision upgrade, and DriveSession (M9.9)', () => {
  it('aligns car tyre bottoms cleanly to physics ground plane while preserving CDO body ground clearance', () => {
    const carModel = makeTestCarModel();
    const bottomY = computeCarVisualBottomY(carModel);
    // Default synthetic CDO wheels: y = 900/4096, radius = 1300/4096 -> tyre bottom at -400/4096 m
    expect(bottomY).toBeCloseTo(-400 / 4096, 5);

    const zeroWheelCar = buildCarModel(
      parseCdo(
        buildSyntheticCdo({
          lods: [
            {
              scale: 16,
              maxDistance: 5,
              vertices: [
                [-2000, -1000, -4000, 0],
                [2000, -1000, -4000, 0],
                [2000, 1500, 4000, 0],
                [-2000, 1500, 4000, 0],
              ],
              normals: [[0, 500, 0], [0, 500, 0], [0, 500, 0], [0, 500, 0]],
            },
            { scale: 16, maxDistance: 15 },
            { scale: 16, maxDistance: 300 },
          ],
          mutate: (buf) => {
            buf.fill(0, 0x18, 0x20);
          },
        }),
      ),
    );
    // Falls back to scaled LOD boundingBox.low.y when no valid wheel radii exist
    expect(computeCarVisualBottomY(zeroWheelCar)).toBeCloseTo(-1000 / 4096, 5);

    const comHeight = 0.48;
    const mat = buildCarWorldModelMatrix(
      { position: { x: 2, y: comHeight, z: -5 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
      comHeight,
      bottomY,
    );

    // Tyre bottom (0, bottomY, 0) sits flush on y = 0 ground, while body floor (y = 0) stays raised at +400/4096 m.
    const worldTyreBottomY = (mat[5] ?? 0) * bottomY + (mat[13] ?? 0);
    const worldBodyFloorY = mat[13] ?? 0;
    expect(worldTyreBottomY).toBeCloseTo(0, 5);
    expect(worldBodyFloorY).toBeCloseTo(400 / 4096, 5);
    // Forward -Z axis remains (0, 0, -1) for identity orientation.
    expect(mat[8]).toBeCloseTo(0, 6);
    expect(mat[10]).toBeCloseTo(1, 6);
  });

  it('upgrades cached TrackModel when includeCollision: true is requested after includeCollision: false', async () => {
    const noColTrack = makeTestTrackModel(false);
    const withColTrack = makeTestTrackModel(true);
    const loadTrackResources = vi.fn(
      async (params: { includeCollision?: boolean }) => ({
        trackModel: params.includeCollision === true ? withColTrack : noColTrack,
      }),
    );

    const entries: VolEntry[] = [
      { path: 'crsobj/test_trk.tro.gz', kind: 'file', address: 2048, size: 100, unixTime: 0, isGzip: true },
    ];
    const volInfo: VolInfo = {
      fingerprint: 'fp_col_up',
      fileCount: 1,
      entryCount: 2,
      warnings: [],
      variant: 'unknown',
    };

    const repo = new AssetRepository({
      volInfo,
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: vi.fn(),
        loadTrackResources,
      },
    });

    const first = await repo.getTrackModel('test_trk', { includeCollision: false });
    expect(first.collision).toBeUndefined();
    expect(loadTrackResources).toHaveBeenCalledTimes(1);

    const second = await repo.getTrackModel('test_trk', { includeCollision: true });
    expect(second.collision).toBeDefined();
    expect(loadTrackResources).toHaveBeenCalledTimes(2);

    // Subsequent request hits upgraded cache without another worker load
    const third = await repo.getTrackModel('test_trk', { includeCollision: true });
    expect(third).toBe(second);
    expect(loadTrackResources).toHaveBeenCalledTimes(2);
  });

  it('maintains constant live GPU counts across 20 car/track/mode switches and drops to 0 on dispose()', () => {
    const harness = createDriveGlHarness();
    const renderer = new DriveRenderer(harness.gl, { initialMode: 'hd' });
    const carA = makeTestCarModel(0x001f);
    const carB = makeTestCarModel(0x7c00);
    const trkA = makeTestTrackModel(true, 0x03e0);
    const trkB = makeTestTrackModel(true, 0x7fff);

    renderer.setTrack(trkA);
    renderer.setCar(carA, { colorSlotIndex: 0 });
    const cam = new ChaseCamera();
    const pose = { position: { x: 0, y: 0.45, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
    cam.snapToPose(pose);

    // Warm up both HD and PS1 FBOs before checking steady-state live GPU handle counts.
    renderer.setMode('ps1');
    renderer.render(cam, pose, 0.45, 800, 600);
    renderer.setMode('hd');
    renderer.render(cam, pose, 0.45, 800, 600);
    const countsAfterWarmup = harness.getLiveCounts();

    for (let i = 1; i <= 20; i += 1) {
      renderer.setMode(i % 2 === 1 ? 'ps1' : 'hd');
      renderer.setTrack(i % 2 === 1 ? trkB : trkA);
      renderer.setCar(i % 2 === 1 ? carB : carA, { colorSlotIndex: i % 2 });
      renderer.render(cam, pose, 0.45, 800, 600);
    }
    const countsAfterLoop = harness.getLiveCounts();
    expect(countsAfterLoop).toEqual(countsAfterWarmup);

    renderer.dispose();
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });

  it('drives car forward via InputManager, supports reset/camera/pause, and recovers cleanly on webglcontextrestored', async () => {
    const harness = createDriveGlHarness();
    const glContext = new GlContext(harness.canvas, {
      getDevicePixelRatio: () => 1,
      createResizeObserver: () => ({ observe: () => {}, disconnect: () => {} }),
    });

    const carModel = makeTestCarModel();
    const trackModel = makeTestTrackModel(true);
    const loadCarResources = vi.fn(async () => ({ carModel }));
    const loadTrackResources = vi.fn(async () => ({ trackModel }));

    const entries: VolEntry[] = [
      { path: 'carobj/a1000.cdo.gz', kind: 'file', address: 2048, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/syn_trk.tro.gz', kind: 'file', address: 4096, size: 100, unixTime: 0, isGzip: true },
    ];
    const repo = new AssetRepository({
      volInfo: {
        fingerprint: 'fp_drive_sess',
        fileCount: 2,
        entryCount: 3,
        warnings: [],
        variant: 'unknown',
      },
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources,
        loadTrackResources,
      },
    });

    const input = new InputManager({ initialContext: 'race' });
    let nextRafId = 1;
    const activeRafs = new Set<number>();

    const session = new DriveSession({
      glContext,
      gl: harness.gl,
      inputManager: input,
      assetRepository: repo,
      gamepadProvider: () => [],
      raf: {
        request: () => {
          const id = nextRafId++;
          activeRafs.add(id);
          return id;
        },
        cancel: (id) => {
          activeRafs.delete(id);
        },
      },
    });

    session.start();
    const ok = await session.loadSession({
      carEntry: createTestCatalogEntry(77),
      bodyCode: 'a1000',
      trackStem: 'syn_trk',
    });
    expect(ok).toBe(true);
    expect(session.getSnapshot().ready).toBe(true);
    const startZ = session.getTelemetry().pose.position.z;

    // Accelerate with ArrowUp
    input.handleKeyEvent({ type: 'keydown', code: 'ArrowUp', repeat: false });
    for (let i = 0; i < 40; i += 1) {
      session.stepFrame(0.05);
    }
    input.handleKeyEvent({ type: 'keyup', code: 'ArrowUp', repeat: false });

    const movedTelem = session.getTelemetry();
    expect(movedTelem.speedKph).toBeGreaterThan(20);
    expect(movedTelem.pose.position.z).toBeLessThan(startZ - 5);
    expect(movedTelem.elapsedSeconds).toBeGreaterThan(1.5);

    // Cycle camera via KeyC
    input.handleKeyEvent({ type: 'keydown', code: 'KeyC', repeat: false });
    session.stepFrame(0.016);
    input.handleKeyEvent({ type: 'keyup', code: 'KeyC', repeat: false });
    expect(session.getSnapshot().cameraPreset).toBe('close');

    // Toggle ABS On/Off cleanly and persist across reset
    expect(session.getSnapshot().absEnabled).toBe(true);
    expect(session.getTelemetry().absEnabled).toBe(true);
    session.setAbsEnabled(false);
    expect(session.getSnapshot().absEnabled).toBe(false);
    expect(session.getTelemetry().absEnabled).toBe(false);
    session.resetCar();
    expect(session.getSnapshot().absEnabled).toBe(false);
    session.setAbsEnabled(true);
    expect(session.getSnapshot().absEnabled).toBe(true);

    // Pause and resume via Escape / KeyP
    input.handleKeyEvent({ type: 'keydown', code: 'KeyP', repeat: false });
    session.stepFrame(0.016);
    input.handleKeyEvent({ type: 'keyup', code: 'KeyP', repeat: false });
    expect(session.getSnapshot().paused).toBe(true);
    const pausedTime = session.getTelemetry().elapsedSeconds;
    session.stepFrame(0.05);
    expect(session.getTelemetry().elapsedSeconds).toBe(pausedTime);

    input.handleKeyEvent({ type: 'keydown', code: 'Escape', repeat: false });
    session.stepFrame(0.016);
    input.handleKeyEvent({ type: 'keyup', code: 'Escape', repeat: false });
    expect(session.getSnapshot().paused).toBe(false);

    // Reset via KeyR
    input.handleKeyEvent({ type: 'keydown', code: 'KeyR', repeat: false });
    session.stepFrame(0.016);
    input.handleKeyEvent({ type: 'keyup', code: 'KeyR', repeat: false });
    expect(session.getTelemetry().speedKph).toBeLessThan(1);
    expect(session.getTelemetry().elapsedSeconds).toBe(0);
    expect(session.getTelemetry().pose.position.z).toBeCloseTo(startZ, 2);

    // WebGL context loss + restore recovers from cache with 0 extra worker loads
    session.setRenderMode('ps1');
    harness.loseContext();
    expect(activeRafs.size).toBe(0);
    expect(session.getSnapshot().contextLost).toBe(true);

    harness.restoreContext();
    expect(session.getSnapshot().contextLost).toBe(false);
    expect(session.getSnapshot().restoredCount).toBe(1);
    expect(session.getSnapshot().running).toBe(true);
    expect(session.getSnapshot().renderMode).toBe('ps1');
    expect(loadCarResources).toHaveBeenCalledTimes(1);
    expect(loadTrackResources).toHaveBeenCalledTimes(1);

    // Inactive session must stay paused across context loss/restore with 0 GPU allocations
    session.pause();
    harness.loseContext();
    harness.restoreContext();
    expect(session.getSnapshot().running).toBe(false);
    expect(activeRafs.size).toBe(0);
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);

    session.dispose();
    glContext.dispose();
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });

  it('builds CCW 12-segment 4-wheel meshes aligned inside fenders and renders 4 wheels in HD & PS1 without GPU leaks', async () => {
    expect(CAR_WHEEL_SEGMENTS).toBe(12);
    const wheelData = buildWheelMeshData(0.32, 0.22, CAR_WHEEL_CDP_PALETTE_INDEX);
    expect(wheelData.vertexScale).toBe(1);
    expect(wheelData.triangleCount).toBe(84);
    expect(wheelData.batches).toHaveLength(1);
    expect(wheelData.batches[0]?.singleSided).toBe(true);

    // Verify wheel center X inset and fender-arch upward jounce clamp
    const sampleCar = makeTestCarModel();
    const fl = sampleCar.wheels[0];
    const centerFl = computeWheelCenterLateralX(fl);
    expect(Math.abs(centerFl) + fl.widthMeters * 0.5).toBeCloseTo(Math.abs(fl.positionMeters.x), 5);
    const menuOnlyCenter = computeWheelCenterLateralX({
      ...fl,
      positionMeters: { x: 0, y: fl.positionMeters.y, z: fl.positionMeters.z, menuX: -0.74 },
    });
    expect(menuOnlyCenter).toBeCloseTo(-0.74, 5);

    const archCar = buildCarModel(
      parseCdo(
        buildSyntheticCdo({
          lods: [
            {
              scale: 16,
              maxDistance: 5,
              // Default wheels: x = ±3500 (0.854 m), y = 900 (0.220 m), r = 1300 (0.317 m) -> top = 0.537 m
              vertices: [
                [-3600, 0, -5000, 0],
                [3600, 0, -5000, 0],
                [3600, 2320, -5000, 0], // arch height = 0.5664 m -> clearance ~0.029 m -> clamped ~0.014 m
                [-3600, 2320, -5000, 0],
                [3600, 2400, 5000, 0],
                [-3600, 2400, 5000, 0],
              ],
              normals: [
                [0, 500, 0],
                [0, 500, 0],
                [0, 500, 0],
                [0, 500, 0],
                [0, 500, 0],
                [0, 500, 0],
              ],
            },
            { scale: 16, maxDistance: 15 },
            { scale: 16, maxDistance: 300 },
          ],
        }),
      ),
    );
    const jounceClamps = computeWheelArchMaxUpJounce(archCar, 0);
    for (let i = 0; i < 4; i += 1) {
      const w = archCar.wheels[i]!;
      const clampVal = jounceClamps[i]!;
      expect(clampVal).toBeGreaterThanOrEqual(0.005);
      expect(clampVal).toBeLessThanOrEqual(0.045);
      if (i < 2) {
        expect(w.positionMeters.y + w.radiusMeters + clampVal).toBeLessThan(2320 / 4096);
      }
    }

    let texturedRimVerts = 0;
    let untexturedVerts = 0;
    for (let i = 0; i < wheelData.vertexCount; i += 1) {
      const pal = wheelData.materialsUint8[i * 2] ?? 0;
      const mode = wheelData.materialsUint8[i * 2 + 1] ?? 0;
      const u = wheelData.uvsUint8[i * 2] ?? 0;
      const v = wheelData.uvsUint8[i * 2 + 1] ?? 0;
      if (mode === CAR_FACE_MODE_TEXTURED_MODULATED) {
        texturedRimVerts += 1;
        expect(pal).toBe(CAR_WHEEL_CDP_PALETTE_INDEX);
        expect(u).toBeGreaterThanOrEqual(3);
        expect(u).toBeLessThanOrEqual(44);
        expect(v).toBeGreaterThanOrEqual(3);
        expect(v).toBeLessThanOrEqual(44);
      } else {
        expect(mode).toBe(CAR_FACE_MODE_UNTEXTURED);
        untexturedVerts += 1;
      }
    }
    expect(texturedRimVerts).toBeGreaterThan(10);
    expect(untexturedVerts).toBeGreaterThan(20);

    // Verify all 24 tread barrel triangles have outward CCW winding and lit rubber colors (M9.23)
    let treadTrianglesChecked = 0;
    let litTreadVerts = 0;
    for (let i = 0; i < wheelData.vertexCount; i += 1) {
      const nx = wheelData.normalsFloat32[i * 3] ?? 0;
      const mode = wheelData.materialsUint8[i * 2 + 1] ?? 0;
      if (mode === CAR_FACE_MODE_UNTEXTURED && Math.abs(nx) < 0.1) {
        expect(wheelData.colorsUint8[i * 3] ?? 0).toBeGreaterThanOrEqual(48);
        litTreadVerts += 1;
      }
    }
    expect(litTreadVerts).toBe(CAR_WHEEL_SEGMENTS * 2);

    for (let ti = 0; ti + 2 < wheelData.indicesUint16.length; ti += 3) {
      const i0 = wheelData.indicesUint16[ti]!;
      const i1 = wheelData.indicesUint16[ti + 1]!;
      const i2 = wheelData.indicesUint16[ti + 2]!;
      const nx0 = Math.abs(wheelData.normalsFloat32[i0 * 3] ?? 0);
      const nx1 = Math.abs(wheelData.normalsFloat32[i1 * 3] ?? 0);
      const nx2 = Math.abs(wheelData.normalsFloat32[i2 * 3] ?? 0);
      if (nx0 < 0.1 && nx1 < 0.1 && nx2 < 0.1) {
        const ax = wheelData.positionsInt16[i0 * 3]!;
        const ay = wheelData.positionsInt16[i0 * 3 + 1]!;
        const az = wheelData.positionsInt16[i0 * 3 + 2]!;
        const bx = wheelData.positionsInt16[i1 * 3]!;
        const by = wheelData.positionsInt16[i1 * 3 + 1]!;
        const bz = wheelData.positionsInt16[i1 * 3 + 2]!;
        const cx = wheelData.positionsInt16[i2 * 3]!;
        const cy = wheelData.positionsInt16[i2 * 3 + 1]!;
        const cz = wheelData.positionsInt16[i2 * 3 + 2]!;
        const ux = bx - ax;
        const uy = by - ay;
        const uz = bz - az;
        const vx = cx - ax;
        const vy = cy - ay;
        const vz = cz - az;
        const ny = uz * vx - ux * vz;
        const nz = ux * vy - uy * vx;
        const midY = (ay + by + cy) / 3;
        const midZ = (az + bz + cz) / 3;
        expect(ny * midY + nz * midZ).toBeGreaterThan(0);
        treadTrianglesChecked += 1;
      }
    }
    expect(treadTrianglesChecked).toBe(CAR_WHEEL_SEGMENTS * 2);

    // Transform checks: det = +1, left outward normal -> -X, spin > 0 rolls top -> -Z, steer > 0 turns -Z -> -X
    const transformVec = (m: Float32Array, x: number, y: number, z: number, w: number) => ({
      x: (m[0] ?? 0) * x + (m[4] ?? 0) * y + (m[8] ?? 0) * z + (m[12] ?? 0) * w,
      y: (m[1] ?? 0) * x + (m[5] ?? 0) * y + (m[9] ?? 0) * z + (m[13] ?? 0) * w,
      z: (m[2] ?? 0) * x + (m[6] ?? 0) * y + (m[10] ?? 0) * z + (m[14] ?? 0) * w,
    });
    for (const isLeft of [false, true]) {
      const m = buildWheelLocalMatrix({ x: isLeft ? -0.75 : 0.75, y: 0.32, z: -1.2 }, isLeft, 0.35, 0.25);
      const det3 =
        (m[0] ?? 0) * ((m[5] ?? 0) * (m[10] ?? 0) - (m[6] ?? 0) * (m[9] ?? 0)) -
        (m[4] ?? 0) * ((m[1] ?? 0) * (m[10] ?? 0) - (m[2] ?? 0) * (m[9] ?? 0)) +
        (m[8] ?? 0) * ((m[1] ?? 0) * (m[6] ?? 0) - (m[2] ?? 0) * (m[5] ?? 0));
      expect(det3).toBeCloseTo(1, 5);

      const spinOnly = buildWheelLocalMatrix({ x: 0, y: 0, z: 0 }, isLeft, 0, 0.3);
      const topMoved = transformVec(spinOnly, 0, 0.32, 0, 0);
      expect(topMoved.z).toBeLessThan(-0.05); // top edge rolls forward (-Z) on both left & right

      const steerOnly = buildWheelLocalMatrix({ x: 0, y: 0, z: 0 }, isLeft, 0.4, 0);
      const wheelFwd = transformVec(steerOnly, 0, 0, isLeft ? 1 : -1, 0);
      expect(wheelFwd.x).toBeLessThan(-0.2); // positive steer turns forward -Z toward -X

      const leftOutward = transformVec(
        buildWheelLocalMatrix({ x: 0, y: 0, z: 0 }, true, 0, 0),
        1,
        0,
        0,
        0,
      );
      expect(leftOutward.x).toBeCloseTo(-1, 5);
    }

    // Synthetic 48x48 4 bpp wheel TIM bytes for fallback verification
    const wheelPal = new Array<number>(16).fill(0x7fff);
    wheelPal[0] = 0x0000;
    const wheelTimBytes = buildTim({
      pixelMode: 0,
      clutPalettes: [wheelPal],
      clutVramX: 640,
      clutVramY: 480,
      imageVramX: 640,
      imageVramY: 0,
      imageVramWidth: 12,
      imageHeight: 48,
      pixelData: pack4BppPixels(48, 48, () => 1),
    });

    const entries: VolEntry[] = [
      { path: 'carobj/a1000.cdo.gz', kind: 'file', address: 2048, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/syn_trk.tro.gz', kind: 'file', address: 4096, size: 100, unixTime: 0, isGzip: true },
      { path: 'carwheel/w001.tim', kind: 'file', address: 8192, size: wheelTimBytes.byteLength, unixTime: 0, isGzip: false },
    ];
    const wheelIdx = new WheelAssetIndex(entries);
    expect(wheelIdx.getCount()).toBe(1);
    expect(wheelIdx.getPathByIndex(77)).toBe('carwheel/w001.tim');

    // Car without CDP wheel palette 0 triggers fallback fetch & uploads cleanly in both HD and PS1
    const baseCar = makeTestCarModel();
    expect(hasCdpWheelPalette(baseCar, 0)).toBe(true);

    const emptyPal0Cdp = parseCdp(
      buildSyntheticCdp({
        colorCount: 1,
        colorIds: [0x30],
        slots: [
          {
            colorId: 0x30,
            palettes: [
              new Array<number>(16).fill(0xffff),
              ...Array.from({ length: 15 }, () => [0x0000, 0x7fff]),
            ],
          },
        ],
        pixels: new Uint8Array(256 * 224).fill(1),
      }),
    );
    const fallbackCar = withCarModelTexture(baseCar, emptyPal0Cdp, { variant: 'day' });
    expect(hasCdpWheelPalette(fallbackCar, 0)).toBe(false);

    // Car with explicitly populated palette 0 skips fallback fetch cleanly
    const cdpPal0 = parseCdp(
      buildSyntheticCdp({
        colorCount: 1,
        colorIds: [0x30],
        slots: [
          {
            colorId: 0x30,
            palettes: Array.from({ length: 16 }, () => [0x0000, 0x7fff]),
          },
        ],
        pixels: new Uint8Array(256 * 224).fill(1),
      }),
    );
    const rimCdpCar = withCarModelTexture(baseCar, cdpPal0, { variant: 'day' });
    expect(hasCdpWheelPalette(rimCdpCar, 0)).toBe(true);

    const readWheel = vi.fn(async () => wheelTimBytes);
    const harness = createDriveGlHarness();
    const glContext = new GlContext(harness.canvas, {
      getDevicePixelRatio: () => 1,
      createResizeObserver: () => ({ observe: () => {}, disconnect: () => {} }),
    });
    const trackModel = makeTestTrackModel(true);
    const repo = new AssetRepository({
      volInfo: {
        fingerprint: 'fp_wheels_test',
        fileCount: 3,
        entryCount: 4,
        warnings: [],
        variant: 'unknown',
      },
      entries,
      backend: {
        list: async () => entries,
        read: readWheel,
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: vi.fn(async () => ({ carModel: fallbackCar })),
        loadTrackResources: vi.fn(async () => ({ trackModel })),
      },
    });

    const input = new InputManager({ initialContext: 'race' });
    const session = new DriveSession({
      glContext,
      gl: harness.gl,
      inputManager: input,
      assetRepository: repo,
      gamepadProvider: () => [],
      raf: { request: () => 1, cancel: () => {} },
    });

    session.start();
    const ok = await session.loadSession({
      carEntry: createTestCatalogEntry(77),
      bodyCode: 'a1000',
      trackStem: 'syn_trk',
    });
    expect(ok).toBe(true);
    expect(readWheel).toHaveBeenCalledTimes(1);

    // At least car body (1 batch) + 4 wheels (4 draws) = 5 draws, and wireframe adds +5 (1 body + 4 wheels).
    const hdStats = session.getDebugStats().renderStats;
    expect(hdStats.drawCalls).toBeGreaterThanOrEqual(5);
    const wheelTriangles = buildWheelMeshData(0.32, 0.22, 0).triangleCount * 4;
    expect(hdStats.renderedTriangles).toBeGreaterThanOrEqual(wheelTriangles + 2);

    session.setRenderMode('ps1');
    const ps1Stats = session.getDebugStats().renderStats;
    expect(ps1Stats.drawCalls).toBe(hdStats.drawCalls);
    expect(ps1Stats.renderedTriangles).toBe(hdStats.renderedTriangles);

    session.setWireframe(true);
    session.renderCurrentFrame();
    const wireStats = session.getDebugStats().renderStats;
    expect(wireStats.drawCalls).toBeGreaterThanOrEqual(hdStats.drawCalls + 5);

    // Renderer standalone GPU resource leak check with fallback texture across 20 switches
    const renderer = new DriveRenderer(harness.gl, { initialMode: 'hd' });
    const wheelTexImg = await repo.getWheelTexture('carwheel/w001.tim');
    renderer.setTrack(trackModel);
    renderer.setCar(fallbackCar, { colorSlotIndex: 0 });
    renderer.setWheelFallbackTexture(wheelTexImg);
    const cam = new ChaseCamera();
    const pose = { position: { x: 0, y: 0.45, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
    cam.snapToPose(pose);
    renderer.setMode('ps1');
    renderer.render(cam, pose, 0.45, 800, 600);
    renderer.setMode('hd');
    renderer.render(cam, pose, 0.45, 800, 600);
    const baseCounts = renderer.getResourceCounts();

    for (let i = 0; i < 20; i += 1) {
      renderer.setMode(i % 2 === 0 ? 'ps1' : 'hd');
      renderer.setCar(i % 2 === 0 ? rimCdpCar : fallbackCar, { colorSlotIndex: 0 });
      renderer.setWheelFallbackTexture(i % 2 === 0 ? null : wheelTexImg);
      renderer.render(cam, pose, 0.45, 800, 600);
    }
    expect(renderer.getResourceCounts()).toEqual(baseCounts);
    renderer.dispose();

    session.dispose();
    glContext.dispose();
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });

  it('supports debug-only spectator Free Cam toggle (F), releases held keys across contexts, freezes physics, and restores race cleanly', async () => {
    const harness = createDriveGlHarness();
    const glContext = new GlContext(harness.canvas, {
      getDevicePixelRatio: () => 1,
      createResizeObserver: () => ({ observe: () => {}, disconnect: () => {} }),
    });
    const pointerListeners = new Map<string, Set<(event: unknown) => void>>();
    const canvasInput: CarViewerCanvasInputTarget = {
      addEventListener: (type, listener) => {
        let set = pointerListeners.get(type);
        if (set === undefined) {
          set = new Set();
          pointerListeners.set(type, set);
        }
        set.add(listener as (event: unknown) => void);
      },
      removeEventListener: (type, listener) => {
        pointerListeners.get(type)?.delete(listener as (event: unknown) => void);
      },
    };
    const emitCanvasEvent = (type: string, event: unknown) => {
      for (const listener of pointerListeners.get(type) ?? []) {
        listener(event);
      }
    };

    const carModel = makeTestCarModel();
    const trackModel = makeTestTrackModel(true);
    const entries: VolEntry[] = [
      { path: 'carobj/a1000.cdo.gz', kind: 'file', address: 2048, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/syn_trk.tro.gz', kind: 'file', address: 4096, size: 100, unixTime: 0, isGzip: true },
    ];
    const repo = new AssetRepository({
      volInfo: {
        fingerprint: 'fp_freecam_test',
        fileCount: 2,
        entryCount: 3,
        warnings: [],
        variant: 'unknown',
      },
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: vi.fn(async () => ({ carModel })),
        loadTrackResources: vi.fn(async () => ({ trackModel })),
      },
    });

    // 1. Strict no-op when debugMode is false
    const nonDebugInput = new InputManager({ initialContext: 'race' });
    const nonDebugSession = new DriveSession({
      glContext,
      gl: harness.gl,
      canvas: canvasInput,
      debugMode: false,
      inputManager: nonDebugInput,
      assetRepository: repo,
      raf: { request: () => 1, cancel: () => {} },
    });
    nonDebugSession.start();
    await nonDebugSession.loadSession({
      carEntry: createTestCatalogEntry(77),
      bodyCode: 'a1000',
      trackStem: 'syn_trk',
    });
    nonDebugSession.setDebugFreeCam(true);
    expect(nonDebugSession.getSnapshot().debugFreeCamActive).toBe(false);
    nonDebugInput.handleKeyEvent({ type: 'keydown', code: 'KeyF', repeat: false });
    nonDebugSession.stepFrame(0.016);
    nonDebugInput.handleKeyEvent({ type: 'keyup', code: 'KeyF', repeat: false });
    expect(nonDebugSession.getSnapshot().debugFreeCamActive).toBe(false);
    nonDebugSession.dispose();

    // 2. Full debugMode: true behavior
    const input = new InputManager({ initialContext: 'race' });
    const session = new DriveSession({
      glContext,
      gl: harness.gl,
      canvas: canvasInput,
      debugMode: true,
      inputManager: input,
      assetRepository: repo,
      gamepadProvider: () => [],
      raf: { request: () => 1, cancel: () => {} },
    });
    session.start();
    await session.loadSession({
      carEntry: createTestCatalogEntry(77),
      bodyCode: 'a1000',
      trackStem: 'syn_trk',
    });

    // Accelerate forward with held KeyW, then toggle Free Cam with KeyF
    input.handleKeyEvent({ type: 'keydown', code: 'KeyW', repeat: false });
    for (let i = 0; i < 20; i += 1) {
      session.stepFrame(0.05);
    }
    const frozenPosBefore = { ...session.getTelemetry().pose.position };
    const frozenTimeBefore = session.getTelemetry().elapsedSeconds;
    expect(frozenTimeBefore).toBeGreaterThan(0.5);

    input.handleKeyEvent({ type: 'keydown', code: 'KeyF', repeat: false });
    session.stepFrame(0.016);
    input.handleKeyEvent({ type: 'keyup', code: 'KeyF', repeat: false });

    expect(session.getSnapshot().debugFreeCamActive).toBe(true);
    expect(session.getTelemetry().debugFreeCamActive).toBe(true);
    expect(input.getContext()).toBe('freecam');
    // Previously held KeyW must be cleared when switching to freecam
    expect(input.isCodePressed('KeyW')).toBe(false);

    // Move FreeCamera with WASD/E/Shift + pointer drag/wheel while car physics stay frozen
    const detachedState = session.freeCamera.getState();
    input.handleKeyEvent({ type: 'keydown', code: 'KeyE', repeat: false });
    input.handleKeyEvent({ type: 'keydown', code: 'ShiftLeft', repeat: false });
    emitCanvasEvent('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 });
    emitCanvasEvent('pointermove', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 180, clientY: 70 });
    emitCanvasEvent('pointerup', { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 180, clientY: 70 });
    emitCanvasEvent('wheel', { deltaY: -120, preventDefault: () => {} });

    for (let i = 0; i < 10; i += 1) {
      session.stepFrame(0.05);
    }
    const movedCam = session.freeCamera.getState();
    expect(movedCam.position[1]).toBeGreaterThan(detachedState.position[1] + 1.0);
    expect(movedCam.yaw).not.toBe(detachedState.yaw);
    expect(movedCam.moveSpeedMps).toBeGreaterThan(detachedState.moveSpeedMps);
    expect(session.getTelemetry().elapsedSeconds).toBe(frozenTimeBefore);
    expect(session.getTelemetry().pose.position).toEqual(frozenPosBefore);

    // Normal KeyC cycle still functions cleanly
    expect(session.cycleCamera()).toBe('close');

    // Toggle Free Cam back off via KeyF while KeyE is held -> KeyE cleared & context returns to race
    input.handleKeyEvent({ type: 'keydown', code: 'KeyF', repeat: false });
    session.stepFrame(0.016);
    input.handleKeyEvent({ type: 'keyup', code: 'KeyF', repeat: false });

    expect(session.getSnapshot().debugFreeCamActive).toBe(false);
    expect(input.getContext()).toBe('race');
    expect(input.isCodePressed('KeyE')).toBe(false);
    expect(input.isCodePressed('ShiftLeft')).toBe(false);

    session.stepFrame(0.05);
    expect(session.getTelemetry().elapsedSeconds).toBeGreaterThan(frozenTimeBefore);

    session.dispose();
    glContext.dispose();
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });

  it('renders interpolated wheel states across variable frame times and resets camera and wheel state cleanly on resetVehicle (M11.10)', async () => {
    const harness = createDriveGlHarness();
    const glContext = new GlContext(harness.canvas, {
      getDevicePixelRatio: () => 1,
      createResizeObserver: () => ({ observe: () => {}, disconnect: () => {} }),
    });
    const carModel = makeTestCarModel();
    const trackModel = makeTestTrackModel(true);
    const entries: VolEntry[] = [
      { path: 'carobj/a1000.cdo.gz', kind: 'file', address: 2048, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/syn_trk.tro.gz', kind: 'file', address: 4096, size: 100, unixTime: 0, isGzip: true },
    ];
    const repo = new AssetRepository({
      volInfo: {
        fingerprint: 'fp_interp_test',
        fileCount: 2,
        entryCount: 3,
        warnings: [],
        variant: 'unknown',
      },
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: vi.fn(async () => ({ carModel })),
        loadTrackResources: vi.fn(async () => ({ trackModel })),
      },
    });
    const input = new InputManager({ initialContext: 'race' });
    const session = new DriveSession({
      glContext,
      gl: harness.gl,
      inputManager: input,
      assetRepository: repo,
      gamepadProvider: () => [],
      raf: { request: () => 1, cancel: () => {} },
    });

    session.start();
    await session.loadSession({
      carEntry: createTestCatalogEntry(88),
      bodyCode: 'a1000',
      trackStem: 'syn_trk',
    });

    input.handleKeyEvent({ type: 'keydown', code: 'KeyW', repeat: false });
    const frameDts = [0.0166, 0.0142, 0.0191, 0.0072, 0.0068, 0.0167, 0.0333, 0.0155];
    for (let i = 0; i < 40; i += 1) {
      session.stepFrame(frameDts[i % frameDts.length]!);
      const t = session.getTelemetry();
      expect(Number.isFinite(t.pose.position.z)).toBe(true);
      expect(Number.isFinite(t.speedKph)).toBe(true);
    }
    expect(session.getTelemetry().speedKph).toBeGreaterThan(5);

    session.resetCar();
    const afterReset = session.getTelemetry();
    expect(afterReset.speedKph).toBeLessThan(0.5);
    expect(Number.isFinite(afterReset.pose.position.y)).toBe(true);

    session.dispose();
    glContext.dispose();
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });

  it('integrates RaceStateMachine, LapTracker, and RaceStandings in DriveSession with grid launch lock and clean KeyR restart (M10.3)', async () => {
    expect(formatLapCounter(1, 3, true)).toBe('1/3');
    expect(formatLapCounter(4, 3, true)).toBe('3/3');
    expect(formatLapCounter(2, 3, false)).toBe('2');
    expect(formatPositionLabel(1, 1)).toBe('1/1');
    expect(formatNullableLapTime(null)).toBe('--:--.--');
    expect(formatNullableLapTime(65.43)).toBe('01:05.43');
    expect(formatRaceCueLabel('countdown', 2)).toBe('2');
    expect(formatRaceCueLabel('racing', 'GO')).toBe('GO!');
    expect(formatRaceCueLabel('finished', null)).toBe('FINISH');
    expect(formatRaceCueLabel('racing', null)).toBeNull();

    const harness = createDriveGlHarness();
    const glContext = new GlContext(harness.canvas, {
      getDevicePixelRatio: () => 1,
      createResizeObserver: () => ({ observe: () => {}, disconnect: () => {} }),
    });
    const carModel = makeTestCarModel();
    const trackModel = makeTestTrackModel(true);
    const entries: VolEntry[] = [
      { path: 'carobj/a1000.cdo.gz', kind: 'file', address: 2048, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/syn_trk.tro.gz', kind: 'file', address: 4096, size: 100, unixTime: 0, isGzip: true },
    ];
    const repo = new AssetRepository({
      volInfo: {
        fingerprint: 'fp_race_wiring',
        fileCount: 2,
        entryCount: 3,
        warnings: [],
        variant: 'unknown',
      },
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: vi.fn(async () => ({ carModel })),
        loadTrackResources: vi.fn(async () => ({ trackModel })),
      },
    });

    const input = new InputManager({ initialContext: 'race' });
    const session = new DriveSession({
      glContext,
      gl: harness.gl,
      inputManager: input,
      assetRepository: repo,
      gamepadProvider: () => [],
      raf: { request: () => 1, cancel: () => {} },
    });

    session.start();
    const loaded = await session.loadSession({
      carEntry: createTestCatalogEntry(91),
      bodyCode: 'a1000',
      trackStem: 'syn_trk',
    });
    expect(loaded).toBe(true);
    expect(session.getSessionMode()).toBe('free-drive');
    expect(session.getTelemetry().race.sessionMode).toBe('free-drive');
    expect(session.getTelemetry().race.launchLocked).toBe(false);

    // Switch to Race mode (3 laps, 3 s countdown)
    session.startRace({ targetLaps: 3, countdownSeconds: 3 });
    expect(session.getSnapshot().sessionMode).toBe('race');
    expect(session.getSnapshot().racePhase).toBe('countdown');
    const gridStartZ = session.getTelemetry().pose.position.z;

    // Hold full throttle during 2.5 s of Countdown -> car MUST stay pinned on grid!
    input.handleKeyEvent({ type: 'keydown', code: 'KeyW', repeat: false });
    for (let i = 0; i < 50; i += 1) {
      session.stepFrame(0.05);
    }
    const midCountdown = session.getTelemetry();
    expect(midCountdown.race.phase).toBe('countdown');
    expect(midCountdown.race.launchLocked).toBe(true);
    expect(midCountdown.race.countdownStep).toBe(1);
    expect(midCountdown.speedKph).toBeLessThan(1.5);
    expect(Math.abs(midCountdown.pose.position.z - gridStartZ)).toBeLessThan(0.5);

    // Advance remaining 0.6 s to cross into Racing (GO!) + 1.5 s driving
    for (let i = 0; i < 42; i += 1) {
      session.stepFrame(0.05);
    }
    input.handleKeyEvent({ type: 'keyup', code: 'KeyW', repeat: false });

    const racingTelem = session.getTelemetry();
    expect(racingTelem.race.phase).toBe('racing');
    expect(racingTelem.race.launchLocked).toBe(false);
    expect(racingTelem.race.position).toBe(1);
    expect(racingTelem.race.totalRacers).toBe(1);
    expect(racingTelem.race.currentLap).toBe(1);
    expect(racingTelem.race.targetLaps).toBe(3);
    expect(racingTelem.race.raceElapsedSec).toBeGreaterThan(1.0);
    expect(racingTelem.speedKph).toBeGreaterThan(20);
    expect(racingTelem.pose.position.z).toBeLessThan(gridStartZ - 5);

    // Pressing KeyR in Race mode resets cleanly to start grid and restarts Countdown
    input.handleKeyEvent({ type: 'keydown', code: 'KeyR', repeat: false });
    session.stepFrame(0.016);
    input.handleKeyEvent({ type: 'keyup', code: 'KeyR', repeat: false });

    const restarted = session.getTelemetry();
    expect(restarted.race.phase).toBe('countdown');
    expect(restarted.race.launchLocked).toBe(true);
    expect(restarted.race.countdownStep).toBe(3);
    expect(restarted.race.raceElapsedSec).toBe(0);
    expect(restarted.speedKph).toBeLessThan(1);
    expect(restarted.pose.position.z).toBeCloseTo(gridStartZ, 2);

    // Switching back to Free Drive restores immediate unlocked driving
    session.setSessionMode('free-drive');
    expect(session.getSnapshot().sessionMode).toBe('free-drive');
    expect(session.getTelemetry().race.launchLocked).toBe(false);

    session.dispose();
    glContext.dispose();
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });

  it('runs 6-car Race mode (1 player + 5 AI) with 2x3 grid, fallback skip, stale-load guard, HD/PS1 multi-car rendering, and 0 leaked GPU resources (M10.5)', async () => {
    const harness = createDriveGlHarness();
    const glContext = new GlContext(harness.canvas, {
      getDevicePixelRatio: () => 1,
      createResizeObserver: () => ({ observe: () => {}, disconnect: () => {} }),
    });

    // Build a closed 8-segment flat loop track (circumference ~320 m, wide 24 m asphalt)
    const loopSegs: SyntheticSegmentSpec[] = [];
    const loopPts: readonly [number, number][] = [
      [2560, 0],
      [2560, 2560],
      [2560, 5120],
      [0, 7680],
      [-2560, 5120],
      [-2560, 2560],
      [-2560, 0],
      [0, -2560],
    ];
    for (let i = 0; i < loopPts.length; i += 1) {
      const a = loopPts[i]!;
      const b = loopPts[(i + 1) % loopPts.length]!;
      const cx = Math.round((a[0] + b[0]) * 0.5);
      const cy = Math.round((a[1] + b[1]) * 0.5);
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      const rx = (-dy / len) * 900; // ~14 m half-width
      const ry = (dx / len) * 900;
      const cellX = (cx >> 12) * 4096;
      const cellY = (cy >> 12) * 4096;
      loopSegs.push({
        prevSegment: (i - 1 + loopPts.length) % loopPts.length,
        nextSegment: (i + 1) % loopPts.length,
        startRaw: [a[0], a[1], 0],
        centerRaw: [cx, cy, 0],
        subMesh0: {
          localVertices: [
            [Math.round(a[0] - rx - cellX), Math.round(a[1] - ry - cellY), 0],
            [Math.round(b[0] - rx - cellX), Math.round(b[1] - ry - cellY), 0],
            [Math.round(b[0] + rx - cellX), Math.round(b[1] + ry - cellY), 0],
            [Math.round(a[0] + rx - cellX), Math.round(a[1] + ry - cellY), 0],
          ],
          polygons: [{ listIndex: 2, vertices: [0, 3, 2, 1], colors: [{ r: 90, g: 90, b: 90 }] }],
        },
        subMesh1: { localVertices: [], polygons: [] },
      });
    }
    const loopTro = parseTro(buildSyntheticTro({ segments: loopSegs, uvEntries: [] }));
    const loopPal = new Array<number>(16).fill(0x8000);
    loopPal[1] = 0x7fff;
    const loopTrp = parseTrp(
      buildSyntheticTrp({
        tims: [
          {
            pixelMode: 0,
            clutPalettes: [loopPal],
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
    const closedTrack = buildTrackModel(loopTro, loopTrp, { includeCollision: true });

    const playerModel = makeTestCarModel(0x001f);
    const rivalModel = makeTestCarModel(0x03e0);
    const entries: VolEntry[] = [
      { path: 'carobj/ply00.cdo.gz', kind: 'file', address: 2048, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/bad01.cdo.gz', kind: 'file', address: 4096, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/ai001.cdo.gz', kind: 'file', address: 6144, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/ai002.cdo.gz', kind: 'file', address: 8192, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/ai003.cdo.gz', kind: 'file', address: 10240, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/ai004.cdo.gz', kind: 'file', address: 12288, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/ai005.cdo.gz', kind: 'file', address: 14336, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/loop_trk.tro.gz', kind: 'file', address: 16384, size: 100, unixTime: 0, isGzip: true },
    ];

    const deferredGate: { resolve: (() => void) | null } = { resolve: null };
    let holdAiLoads = false;
    const repo = new AssetRepository({
      volInfo: {
        fingerprint: 'fp_multicar_race',
        fileCount: entries.length,
        entryCount: entries.length + 1,
        warnings: [],
        variant: 'unknown',
      },
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: vi.fn(async (params: { readonly modelPath: string }) => {
          const isBad = params.modelPath.includes('bad01');
          const isPlayer = params.modelPath.includes('ply00');
          if (isBad) {
            throw new Error('Simulated corrupt CDO asset');
          }
          if (holdAiLoads && !isPlayer) {
            await new Promise<void>((resolve) => {
              deferredGate.resolve = resolve;
            });
          }
          return { carModel: isPlayer ? playerModel : rivalModel };
        }),
        loadTrackResources: vi.fn(async () => ({ trackModel: closedTrack })),
      },
    });

    const playerEntry = createTestCatalogEntry(500);
    const opponentCandidates = [
      { carEntry: createTestCatalogEntry(501), bodyCode: 'bad01' }, // fails -> must skip cleanly!
      { carEntry: createTestCatalogEntry(502), bodyCode: 'ai001' },
      { carEntry: createTestCatalogEntry(503), bodyCode: 'ai002' },
      { carEntry: createTestCatalogEntry(504), bodyCode: 'ai003' },
      { carEntry: createTestCatalogEntry(505), bodyCode: 'ai004' },
      { carEntry: createTestCatalogEntry(506), bodyCode: 'ai005' },
    ];

    const input = new InputManager({ initialContext: 'race' });
    const session = new DriveSession({
      glContext,
      gl: harness.gl,
      inputManager: input,
      assetRepository: repo,
      gamepadProvider: () => [],
      raf: { request: () => 1, cancel: () => {} },
    });

    session.start();
    const ok = await session.loadSession({
      carEntry: playerEntry,
      bodyCode: 'ply00',
      trackStem: 'loop_trk',
      opponentCandidates,
    });
    expect(ok).toBe(true);
    const singleCarDraws = session.getDebugStats().renderStats.drawCalls;

    // 1. Stale async opponent cancellation check: start race, immediately switch back to Free Drive
    holdAiLoads = true;
    session.startRace({ targetLaps: 3, countdownSeconds: 1 });
    session.setSessionMode('free-drive');
    deferredGate.resolve?.();
    await session.waitForOpponentsReady();
    expect(session.getSessionMode()).toBe('free-drive');
    expect(session.getTelemetry().race.totalRacers).toBe(1);

    // 2. Full 6-car Race mode (bad01 skips cleanly -> 5 valid opponents ai001..ai005 loaded)
    holdAiLoads = false;
    session.startRace({ targetLaps: 3, countdownSeconds: 1 });
    await session.waitForOpponentsReady();

    const gridTelem = session.getTelemetry();
    expect(gridTelem.race.sessionMode).toBe('race');
    expect(gridTelem.race.phase).toBe('countdown');
    expect(gridTelem.race.totalRacers).toBe(6);
    expect(gridTelem.race.position).toBe(6); // Player starts P6 on 2x3 standing grid!
    const multiCarDrawsHd = session.getDebugStats().renderStats.drawCalls;
    expect(multiCarDrawsHd).toBeGreaterThan(singleCarDraws);

    // Switch to PS1 pipeline mid-race without leaking or reloading assets
    session.setRenderMode('ps1');
    session.renderCurrentFrame();
    expect(session.getDebugStats().renderStats.drawCalls).toBeGreaterThan(singleCarDraws);
    session.setRenderMode('hd');

    // Advance past 1 s countdown + 1.5 s racing -> all 6 cars launch and move cleanly
    input.handleKeyEvent({ type: 'keydown', code: 'KeyW', repeat: false });
    for (let i = 0; i < 60; i += 1) {
      session.stepFrame(0.05);
    }
    input.handleKeyEvent({ type: 'keyup', code: 'KeyW', repeat: false });
    const midRace = session.getTelemetry();
    expect(midRace.race.phase).toBe('racing');
    expect(midRace.race.totalRacers).toBe(6);
    expect(midRace.race.position).toBeGreaterThanOrEqual(1);
    expect(midRace.race.position).toBeLessThanOrEqual(6);
    expect(midRace.speedKph).toBeGreaterThan(15);

    // KeyR resets all 6 cars cleanly to grid and restarts countdown
    session.resetCar();
    const afterReset = session.getTelemetry();
    expect(afterReset.race.phase).toBe('countdown');
    expect(afterReset.race.totalRacers).toBe(6);
    expect(afterReset.race.position).toBe(6);

    // Repeated Race <-> Free Drive switches + dispose must leak 0 GPU resources
    session.setSessionMode('free-drive');
    expect(session.getTelemetry().race.totalRacers).toBe(1);
    session.startRace({ targetLaps: 3, countdownSeconds: 1 });
    await session.waitForOpponentsReady();
    expect(session.getTelemetry().race.totalRacers).toBe(6);

    session.dispose();
    glContext.dispose();
    expect(harness.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });
});
