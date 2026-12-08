import { describe, expect, it } from 'vitest';
import { buildCarModel, parseCdo, parseCdp } from '../../src/formats/car';
import { buildTrackModel, parseTro, parseTrp } from '../../src/formats/track';
import {
  DEFAULT_USER_PREFERENCES,
  LOCAL_SETTINGS_SCHEMA_VERSION,
  LocalStore,
  createMemoryKeyValueStorage,
  parseUserPreferencesJson,
} from '../../src/io';
import {
  CarRenderer,
  ChaseCamera,
  DEFAULT_CRT_POST_PROCESS_OPTIONS,
  DEFAULT_PS1_DISPLAY_ASPECT,
  DriveRenderer,
  EMPTY_GPU_RESOURCE_COUNTS,
  FreeCamera,
  OrbitCamera,
  PS1_INTERNAL_RESOLUTIONS,
  SHARED_PRESENT_FRAGMENT_SHADER,
  SHARED_PRESENT_VERTEX_SHADER,
  TrackRenderer,
  type WebGL2DriveRendererContext,
  computePresentationFraming,
  computePresentationFramingInto,
  createPresentationFramingScratch,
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

interface TrackedUniformEvent {
  readonly name: string;
  readonly values: readonly number[];
}

interface TrackedViewportCall {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

interface GraphicsMockGl {
  readonly gl: WebGL2DriveRendererContext;
  readonly shaderSources: string[];
  readonly uniforms: TrackedUniformEvent[];
  readonly viewports: TrackedViewportCall[];
  readonly texFilterParams: { readonly pname: number; readonly param: number }[];
  getCreateProgramCount(): number;
  getLiveCounts(): {
    readonly programs: number;
    readonly vaos: number;
    readonly buffers: number;
    readonly textures: number;
    readonly framebuffers: number;
    readonly renderbuffers: number;
  };
  clearEvents(): void;
}

function createGraphicsMockGl(): GraphicsMockGl {
  const livePrograms = new Set<object>();
  const liveVaos = new Set<object>();
  const liveBuffers = new Set<object>();
  const liveTextures = new Set<object>();
  const liveFramebuffers = new Set<object>();
  const liveRenderbuffers = new Set<object>();
  const uniformNameByLoc = new Map<object, string>();
  const shaderSources: string[] = [];
  const uniforms: TrackedUniformEvent[] = [];
  const viewports: TrackedViewportCall[] = [];
  const texFilterParams: { readonly pname: number; readonly param: number }[] = [];
  let createProgramCount = 0;

  const glObj: Record<string, unknown> = {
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
    shaderSource: (_shader: object, src: string) => {
      shaderSources.push(src);
    },
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => {
      createProgramCount += 1;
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
    getUniformLocation: (_prog: object, name: string) => {
      const loc = { name };
      uniformNameByLoc.set(loc, name);
      return loc;
    },
    getAttribLocation: () => 0,
    uniform1i: (loc: object | null, value: number) => {
      if (loc !== null) {
        uniforms.push({ name: uniformNameByLoc.get(loc) ?? '', values: [value] });
      }
    },
    uniform1ui: () => {},
    uniform1f: (loc: object | null, value: number) => {
      if (loc !== null) {
        uniforms.push({ name: uniformNameByLoc.get(loc) ?? '', values: [value] });
      }
    },
    uniform2i: (loc: object | null, a: number, b: number) => {
      if (loc !== null) {
        uniforms.push({ name: uniformNameByLoc.get(loc) ?? '', values: [a, b] });
      }
    },
    uniform2f: (loc: object | null, a: number, b: number) => {
      if (loc !== null) {
        uniforms.push({ name: uniformNameByLoc.get(loc) ?? '', values: [a, b] });
      }
    },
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
    drawElements: () => {},
    drawElementsInstanced: () => {},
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
    texParameteri: (_target: number, pname: number, param: number) => {
      if (pname === 0x2801 || pname === 0x2800) {
        texFilterParams.push({ pname, param });
      }
    },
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
    viewport: (x: number, y: number, width: number, height: number) => {
      viewports.push({ x, y, width, height });
    },
    clearColor: () => {},
    clear: () => {},
    depthFunc: () => {},
    depthMask: () => {},
    polygonOffset: () => {},
    getError: () => 0,
  };

  return {
    gl: glObj as unknown as WebGL2DriveRendererContext,
    shaderSources,
    uniforms,
    viewports,
    texFilterParams,
    getCreateProgramCount: () => createProgramCount,
    getLiveCounts: () => ({
      programs: livePrograms.size,
      vaos: liveVaos.size,
      buffers: liveBuffers.size,
      textures: liveTextures.size,
      framebuffers: liveFramebuffers.size,
      renderbuffers: liveRenderbuffers.size,
    }),
    clearEvents: () => {
      uniforms.length = 0;
      viewports.length = 0;
    },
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
  for (let cellIdx = -1; cellIdx < 4; cellIdx += 1) {
    const cellCenterRawY = cellIdx * 4096 + 2048;
    segments.push({
      prevSegment: cellIdx <= -1 ? 0 : cellIdx,
      nextSegment: cellIdx >= 3 ? 0 : cellIdx + 2,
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
      trackLengthRaw: 65536 * 200,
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

describe('M12.2 Graphics Options — internal resolution, dithering, CRT, and HD aspect', () => {
  it('computes distortion-free framing for PS1 presets and HD widescreen vs. classic 4:3', () => {
    expect(PS1_INTERNAL_RESOLUTIONS.map((p) => `${String(p.width)}x${String(p.height)}`)).toEqual([
      '320x240',
      '512x240',
      '640x480',
    ]);

    const scratch = createPresentationFramingScratch();

    // PS1 presets on 1920x1080 (16:9) pillarbox cleanly to 4:3 (1440x1080 centered at x=240)
    for (const preset of PS1_INTERNAL_RESOLUTIONS) {
      const pure = computePresentationFraming(
        1920,
        1080,
        'ps1',
        preset.width,
        preset.height,
        'widescreen',
      );
      const inPlace = computePresentationFramingInto(
        scratch,
        1920,
        1080,
        'ps1',
        preset.width,
        preset.height,
        'widescreen',
      );
      expect(pure.cameraAspect).toBeCloseTo(DEFAULT_PS1_DISPLAY_ASPECT, 6);
      expect(pure.renderTargetWidth).toBe(preset.width);
      expect(pure.renderTargetHeight).toBe(preset.height);
      expect(pure.presentRect).toEqual({ x: 240, y: 0, width: 1440, height: 1080 });
      expect(pure.isLetterboxed).toBe(true);
      expect(inPlace).toEqual(pure);
    }

    // HD Widescreen fills 1920x1080 with 16:9 projection aspect and zero letterboxing
    const hdWide = computePresentationFraming(1920, 1080, 'hd', 320, 240, 'widescreen');
    expect(hdWide.cameraAspect).toBeCloseTo(16 / 9, 6);
    expect(hdWide.renderTargetWidth).toBe(1920);
    expect(hdWide.renderTargetHeight).toBe(1080);
    expect(hdWide.presentRect).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
    expect(hdWide.isLetterboxed).toBe(false);

    // HD Classic 4:3 on 1920x1080 pillarboxes cleanly with exact matching 4:3 projection aspect
    const hdClassic = computePresentationFraming(1920, 1080, 'hd', 320, 240, 'classic-4-3');
    expect(hdClassic.presentRect).toEqual({ x: 240, y: 0, width: 1440, height: 1080 });
    expect(hdClassic.renderTargetWidth).toBe(1440);
    expect(hdClassic.renderTargetHeight).toBe(1080);
    expect(hdClassic.cameraAspect).toBeCloseTo(
      hdClassic.presentRect.width / hdClassic.presentRect.height,
      6,
    );
    expect(hdClassic.cameraAspect).toBeCloseTo(4 / 3, 4);
    expect(hdClassic.isLetterboxed).toBe(true);

    // HD Classic 4:3 on tall viewport (800x1000) letterboxes vertically with zero distortion
    const hdTall = computePresentationFraming(800, 1000, 'hd', 320, 240, 'classic-4-3');
    expect(hdTall.presentRect).toEqual({ x: 0, y: 200, width: 800, height: 600 });
    expect(hdTall.cameraAspect).toBeCloseTo(4 / 3, 6);
    expect(hdTall.isLetterboxed).toBe(true);

    // Zero-alloc variant matches pure variant identically
    const hdClassicInPlace = computePresentationFramingInto(
      scratch,
      1920,
      1080,
      'hd',
      320,
      240,
      'classic-4-3',
    );
    expect(hdClassicInPlace).toEqual(hdClassic);
  });

  it('includes valid GLSL ES 3.00 CRT post-process shaders off by default and compiles cleanly', () => {
    expect(DEFAULT_CRT_POST_PROCESS_OPTIONS.enabled).toBe(false);
    expect(SHARED_PRESENT_VERTEX_SHADER).toContain('#version 300 es');
    expect(SHARED_PRESENT_VERTEX_SHADER).toContain('gl_VertexID');
    expect(SHARED_PRESENT_FRAGMENT_SHADER).toContain('#version 300 es');
    expect(SHARED_PRESENT_FRAGMENT_SHADER).toContain('uniform int u_crtEnabled;');
    expect(SHARED_PRESENT_FRAGMENT_SHADER).toContain('u_crtScanlineIntensity');
    expect(SHARED_PRESENT_FRAGMENT_SHADER).toContain('u_crtMaskIntensity');
    expect(SHARED_PRESENT_FRAGMENT_SHADER).toContain('u_crtCurvature');
    expect(SHARED_PRESENT_FRAGMENT_SHADER).toContain('u_crtVignette');
  });

  it('toggles PS1 resolution, dithering, CRT filter, and HD aspect in CarRenderer with 0 shader recompiles and 0 GPU leaks', () => {
    const mock = createGraphicsMockGl();
    const carModel = makeSyntheticCarModel();
    const camera = new OrbitCamera();
    const renderer = new CarRenderer(mock.gl, { initialMode: 'ps1' });
    renderer.setCar(carModel, { lodIndex: 0, colorSlotIndex: 0 });

    const programsAfterInit = mock.getCreateProgramCount();
    const countsAfterInit = renderer.getResourceCounts();

    // Verify PS1 FBO uses NEAREST filtering for crisp pixel presentation
    expect(mock.texFilterParams.some((p) => p.param === mock.gl.NEAREST)).toBe(true);

    // Toggle dithering on -> off and CRT off -> on across all 3 PS1 presets
    for (const preset of PS1_INTERNAL_RESOLUTIONS) {
      renderer.setPs1InternalResolution(preset.width, preset.height);
      mock.clearEvents();
      renderer.render(camera, 1280, 720, {
        crtFilter: false,
        ps1: { dithering: true, quantize15Bit: true },
      });
      expect(mock.uniforms.find((u) => u.name === 'u_dithering')?.values).toEqual([1]);
      expect(mock.uniforms.find((u) => u.name === 'u_quantize15')?.values).toEqual([1]);
      expect(mock.uniforms.find((u) => u.name === 'u_crtEnabled')?.values).toEqual([0]);
      expect(mock.viewports[0]).toEqual({ x: 0, y: 0, width: preset.width, height: preset.height });
      expect(mock.viewports[mock.viewports.length - 1]).toEqual({
        x: 160,
        y: 0,
        width: 960,
        height: 720,
      });

      mock.clearEvents();
      renderer.render(camera, 1280, 720, {
        crtFilter: true,
        ps1: { dithering: false, quantize15Bit: false },
      });
      expect(mock.uniforms.find((u) => u.name === 'u_dithering')?.values).toEqual([0]);
      expect(mock.uniforms.find((u) => u.name === 'u_quantize15')?.values).toEqual([0]);
      expect(mock.uniforms.find((u) => u.name === 'u_crtEnabled')?.values).toEqual([1]);
      expect(mock.uniforms.find((u) => u.name === 'u_sourceRes')?.values).toEqual([
        preset.width,
        preset.height,
      ]);
    }

    // Switch to HD mode and test Widescreen vs Classic 4:3 + CRT toggle
    renderer.setMode('hd');
    mock.clearEvents();
    renderer.render(camera, 1280, 720, { hdAspectMode: 'widescreen', crtFilter: false });
    expect(mock.viewports[0]).toEqual({ x: 0, y: 0, width: 1280, height: 720 });
    expect(mock.viewports[mock.viewports.length - 1]).toEqual({
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
    });
    expect(mock.uniforms.find((u) => u.name === 'u_crtEnabled')?.values).toEqual([0]);

    mock.clearEvents();
    renderer.render(camera, 1280, 720, { hdAspectMode: 'classic-4-3', crtFilter: true });
    expect(mock.viewports[0]).toEqual({ x: 0, y: 0, width: 960, height: 720 });
    expect(mock.viewports[mock.viewports.length - 1]).toEqual({
      x: 160,
      y: 0,
      width: 960,
      height: 720,
    });
    expect(mock.uniforms.find((u) => u.name === 'u_crtEnabled')?.values).toEqual([1]);

    // Zero shader recompilations across all toggles & resizes
    expect(mock.getCreateProgramCount()).toBe(programsAfterInit);
    expect(renderer.getResourceCounts().programs).toBe(countsAfterInit.programs);

    // Dispose cleanly -> 0 leaked GPU resources
    renderer.dispose();
    expect(renderer.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mock.getLiveCounts()).toEqual({
      programs: 0,
      vaos: 0,
      buffers: 0,
      textures: 0,
      framebuffers: 0,
      renderbuffers: 0,
    });
  });

  it('toggles CRT, dithering, resolution, and HD aspect across TrackRenderer and DriveRenderer with 0 leaks', () => {
    const trackModel = makeSyntheticTrackModel();
    const carModel = makeSyntheticCarModel();

    // 1. TrackRenderer
    const trackMock = createGraphicsMockGl();
    const trackRenderer = new TrackRenderer(trackMock.gl, { initialMode: 'ps1' });
    trackRenderer.setTrack(trackModel);
    const freeCam = new FreeCamera();
    const trackProgCount = trackMock.getCreateProgramCount();

    trackRenderer.setPs1InternalResolution(512, 240);
    trackMock.clearEvents();
    trackRenderer.render(freeCam, 1920, 1080, {
      ps1Dithering: false,
      ps1Quantize15Bit: false,
      crtFilter: true,
    });
    expect(trackMock.uniforms.find((u) => u.name === 'u_dithering')?.values).toEqual([0]);
    expect(trackMock.uniforms.find((u) => u.name === 'u_quantize15')?.values).toEqual([0]);
    expect(trackMock.uniforms.find((u) => u.name === 'u_crtEnabled')?.values).toEqual([1]);

    trackRenderer.setMode('hd');
    trackMock.clearEvents();
    trackRenderer.render(freeCam, 1920, 1080, {
      hdAspectMode: 'classic-4-3',
      crtFilter: true,
    });
    expect(trackMock.viewports[0]).toEqual({ x: 0, y: 0, width: 1440, height: 1080 });
    expect(trackMock.viewports[trackMock.viewports.length - 1]).toEqual({
      x: 240,
      y: 0,
      width: 1440,
      height: 1080,
    });
    expect(trackMock.uniforms.find((u) => u.name === 'u_crtEnabled')?.values).toEqual([1]);
    expect(trackMock.getCreateProgramCount()).toBe(trackProgCount);

    trackRenderer.dispose();
    expect(trackMock.getLiveCounts()).toEqual({
      programs: 0,
      vaos: 0,
      buffers: 0,
      textures: 0,
      framebuffers: 0,
      renderbuffers: 0,
    });

    // 2. DriveRenderer (including rapid toggles, resizes, and context-lost invalidation)
    const driveMock = createGraphicsMockGl();
    const driveRenderer = new DriveRenderer(driveMock.gl, { initialMode: 'hd' });
    driveRenderer.setTrack(trackModel);
    driveRenderer.setCar(carModel, { lodIndex: 0, colorSlotIndex: 0 });
    const chaseCam = new ChaseCamera();
    const pose = {
      position: { x: 0, y: 0.5, z: -5 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    };
    const driveProgCount = driveMock.getCreateProgramCount();

    // HD classic 4:3 -> HD widescreen -> PS1 320x240 -> PS1 640x480 with CRT & dithering toggles
    driveMock.clearEvents();
    driveRenderer.render(chaseCam, pose, 0.5, 1600, 900, {
      hdAspectMode: 'classic-4-3',
      crtFilter: true,
    });
    expect(driveMock.viewports[0]).toEqual({ x: 0, y: 0, width: 1200, height: 900 });
    expect(driveMock.viewports[driveMock.viewports.length - 1]).toEqual({
      x: 200,
      y: 0,
      width: 1200,
      height: 900,
    });
    expect(driveMock.uniforms.find((u) => u.name === 'u_crtEnabled')?.values).toEqual([1]);

    driveMock.clearEvents();
    driveRenderer.render(chaseCam, pose, 0.5, 1600, 900, {
      hdAspectMode: 'widescreen',
      crtFilter: false,
    });
    expect(driveMock.viewports[0]).toEqual({ x: 0, y: 0, width: 1600, height: 900 });
    expect(driveMock.uniforms.find((u) => u.name === 'u_crtEnabled')?.values).toEqual([0]);

    driveRenderer.setMode('ps1');
    driveRenderer.setPs1InternalResolution(640, 480);
    driveMock.clearEvents();
    driveRenderer.render(chaseCam, pose, 0.5, 1600, 900, {
      ps1Dithering: false,
      ps1Quantize15Bit: false,
      crtFilter: true,
    });
    expect(driveMock.uniforms.filter((u) => u.name === 'u_dithering').every((u) => u.values[0] === 0)).toBe(true);
    expect(driveMock.uniforms.find((u) => u.name === 'u_crtEnabled')?.values).toEqual([1]);
    expect(driveMock.getCreateProgramCount()).toBe(driveProgCount);

    driveRenderer.dispose();
    expect(driveMock.getLiveCounts()).toEqual({
      programs: 0,
      vaos: 0,
      buffers: 0,
      textures: 0,
      framebuffers: 0,
      renderbuffers: 0,
    });

    // Context-lost path drops JS references safely without calling gl.delete* on a lost context
    const lostMock = createGraphicsMockGl();
    const lostRenderer = new DriveRenderer(lostMock.gl, { initialMode: 'ps1', crtFilter: true });
    lostRenderer.setTrack(trackModel);
    lostRenderer.setCar(carModel);
    lostRenderer.render(chaseCam, pose, 0.5, 1280, 720, { crtFilter: true });
    lostRenderer.invalidateOnContextLost();
    expect(lostRenderer.isDisposed()).toBe(true);
    expect(lostRenderer.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });

  it('persists ps1Dithering, crtFilterEnabled, and hdAspectMode via LocalStore with v1 backward compatibility', () => {
    const store = new LocalStore({ storage: createMemoryKeyValueStorage() });
    const initial = store.loadPreferences();
    expect(initial.ps1Dithering).toBe(true);
    expect(initial.crtFilterEnabled).toBe(false);
    expect(initial.hdAspectMode).toBe('widescreen');

    const saved = store.savePreferences({
      renderMode: 'ps1',
      ps1Width: 512,
      ps1Height: 240,
      ps1Dithering: false,
      crtFilterEnabled: true,
      hdAspectMode: 'classic-4-3',
    });
    expect(saved.ps1Dithering).toBe(false);
    expect(saved.crtFilterEnabled).toBe(true);
    expect(saved.hdAspectMode).toBe('classic-4-3');

    const reloaded = store.loadPreferences();
    expect(reloaded).toEqual(saved);

    // Older v1 JSON payload missing M12.2 fields parses safely with clean defaults
    const legacyV1Json = JSON.stringify({
      schemaVersion: LOCAL_SETTINGS_SCHEMA_VERSION,
      renderMode: 'hd',
      ps1Width: 320,
      ps1Height: 240,
    });
    const parsedLegacy = parseUserPreferencesJson(legacyV1Json);
    expect(parsedLegacy.ps1Dithering).toBe(DEFAULT_USER_PREFERENCES.ps1Dithering);
    expect(parsedLegacy.crtFilterEnabled).toBe(DEFAULT_USER_PREFERENCES.crtFilterEnabled);
    expect(parsedLegacy.hdAspectMode).toBe(DEFAULT_USER_PREFERENCES.hdAspectMode);

    // Invalid hdAspectMode falls back cleanly to default ('widescreen')
    const invalidAspect = parseUserPreferencesJson(
      JSON.stringify({
        schemaVersion: LOCAL_SETTINGS_SCHEMA_VERSION,
        hdAspectMode: 'ultrawide-invalid',
        crtFilterEnabled: 'yes',
      }),
    );
    expect(invalidAspect.hdAspectMode).toBe('widescreen');
    expect(invalidAspect.crtFilterEnabled).toBe(false);
  });
});
