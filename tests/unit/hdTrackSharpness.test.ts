import { describe, expect, it } from 'vitest';
import { buildCarModel, parseCdo, parseCdp } from '../../src/formats/car';
import { buildTrackModel, parseTro, parseTrp } from '../../src/formats/track';
import {
  CarRenderer,
  ChaseCamera,
  DriveRenderer,
  EMPTY_GPU_RESOURCE_COUNTS,
  FreeCamera,
  GL_SAMPLE_ALPHA_TO_COVERAGE,
  HD_TRACK_DEFAULT_MICRO_BUMP_STRENGTH,
  HD_TRACK_DEFAULT_MIP_BIAS,
  HD_TRACK_FRAGMENT_SHADER,
  HD_TRACK_VERTEX_SHADER,
  OrbitCamera,
  TrackRenderer,
  type WebGL2DriveRendererContext,
  buildTrackMeshData,
  invalidateGlCapabilityCache,
  prepareHdTrackTextureArrayData,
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

interface RecordedAnisoCall {
  readonly textureId: number;
  readonly target: number;
  readonly pname: number;
  readonly value: number;
}

interface RecordedDrawCall {
  readonly kind: 'elements' | 'arrays';
  readonly alphaToCoverageEnabled: boolean;
  readonly programId: number;
}

interface SharpnessMockGl {
  readonly gl: WebGL2DriveRendererContext;
  readonly shaderSources: string[];
  readonly anisoCalls: RecordedAnisoCall[];
  readonly drawCalls: RecordedDrawCall[];
  readonly uniforms: { readonly name: string; readonly values: readonly number[] }[];
  readonly texFilterByTexId: Map<number, { min?: number; mag?: number }>;
  readonly mipmapTexIds: number[];
  readonly doubleDeletes: string[];
  getExtensionCallCount(): number;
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

function createSharpnessMockGl(options: {
  readonly maxAnisotropy?: number | null;
  readonly maxSamples?: number;
  readonly maxArrayLayers?: number;
} = {}): SharpnessMockGl {
  const maxAniso = 'maxAnisotropy' in options ? options.maxAnisotropy : 16;
  const maxSamples = options.maxSamples ?? 4;
  const maxArrayLayers = options.maxArrayLayers ?? 256;

  let nextId = 1;
  let extCallCount = 0;
  let createProgramCount = 0;
  let activeProgramId = 0;
  let activeTexUnit = 0;
  let alphaToCoverageEnabled = false;
  const boundTex2DByUnit = new Map<number, number>();
  const boundTexArrayByUnit = new Map<number, number>();

  const livePrograms = new Set<object>();
  const liveVaos = new Set<object>();
  const liveBuffers = new Set<object>();
  const liveTextures = new Set<object>();
  const liveFramebuffers = new Set<object>();
  const liveRenderbuffers = new Set<object>();
  const uniformNameByLoc = new Map<object, string>();
  const shaderSources: string[] = [];
  const anisoCalls: RecordedAnisoCall[] = [];
  const drawCalls: RecordedDrawCall[] = [];
  const uniforms: { readonly name: string; readonly values: readonly number[] }[] = [];
  const texFilterByTexId = new Map<number, { min?: number; mag?: number }>();
  const mipmapTexIds: number[] = [];
  const doubleDeletes: string[] = [];

  const trackDelete = (set: Set<object>, obj: object | null, kind: string): void => {
    if (obj === null) return;
    if (!set.delete(obj)) {
      doubleDeletes.push(kind);
    }
  };

  const getBoundTexId = (target: number): number => {
    if (target === 0x8c1a) {
      return boundTexArrayByUnit.get(activeTexUnit) ?? 0;
    }
    return boundTex2DByUnit.get(activeTexUnit) ?? 0;
  };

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
    POLYGON_OFFSET_FILL: 0x8037,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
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
    SAMPLE_ALPHA_TO_COVERAGE: GL_SAMPLE_ALPHA_TO_COVERAGE,
    FUNC_ADD: 0x8006,
    FUNC_REVERSE_SUBTRACT: 0x800b,
    ONE: 1,
    ZERO: 0,
    CONSTANT_ALPHA: 0x8003,
    ONE_MINUS_CONSTANT_ALPHA: 0x8004,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    MAX_SAMPLES: 0x8d57,
    MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
    NO_ERROR: 0,

    createShader: () => ({ id: nextId++ }),
    shaderSource: (_s: object, src: string) => {
      shaderSources.push(src);
    },
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => {
      createProgramCount += 1;
      const p = { id: nextId++ };
      livePrograms.add(p);
      return p;
    },
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: (p: object | null) => trackDelete(livePrograms, p, 'program'),
    useProgram: (p: { id?: number } | null) => {
      activeProgramId = p?.id ?? 0;
    },
    getUniformLocation: (_p: object, name: string) => {
      const loc = { name };
      uniformNameByLoc.set(loc, name);
      return loc;
    },
    uniform1i: (loc: object | null, v: number) => {
      if (loc !== null) uniforms.push({ name: uniformNameByLoc.get(loc) ?? '', values: [v] });
    },
    uniform1f: (loc: object | null, v: number) => {
      if (loc !== null) uniforms.push({ name: uniformNameByLoc.get(loc) ?? '', values: [v] });
    },
    uniform2i: (loc: object | null, x: number, y: number) => {
      if (loc !== null) uniforms.push({ name: uniformNameByLoc.get(loc) ?? '', values: [x, y] });
    },
    uniform2f: (loc: object | null, x: number, y: number) => {
      if (loc !== null) uniforms.push({ name: uniformNameByLoc.get(loc) ?? '', values: [x, y] });
    },
    uniform3f: (loc: object | null, x: number, y: number, z: number) => {
      if (loc !== null) uniforms.push({ name: uniformNameByLoc.get(loc) ?? '', values: [x, y, z] });
    },
    uniform4f: (loc: object | null, x: number, y: number, z: number, w: number) => {
      if (loc !== null) {
        uniforms.push({ name: uniformNameByLoc.get(loc) ?? '', values: [x, y, z, w] });
      }
    },
    uniformMatrix4fv: () => {},

    createVertexArray: () => {
      const v = { id: nextId++ };
      liveVaos.add(v);
      return v;
    },
    deleteVertexArray: (v: object | null) => trackDelete(liveVaos, v, 'vao'),
    bindVertexArray: () => {},
    createBuffer: () => {
      const b = { id: nextId++ };
      liveBuffers.add(b);
      return b;
    },
    deleteBuffer: (b: object | null) => trackDelete(liveBuffers, b, 'buffer'),
    bindBuffer: () => {},
    bufferData: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribIPointer: () => {},
    enable: (cap: number) => {
      if (cap === GL_SAMPLE_ALPHA_TO_COVERAGE) {
        alphaToCoverageEnabled = true;
      }
    },
    disable: (cap: number) => {
      if (cap === GL_SAMPLE_ALPHA_TO_COVERAGE) {
        alphaToCoverageEnabled = false;
      }
    },
    polygonOffset: () => {},
    cullFace: () => {},
    frontFace: () => {},
    blendEquation: () => {},
    blendFunc: () => {},
    blendColor: () => {},
    drawElements: () => {
      drawCalls.push({
        kind: 'elements',
        alphaToCoverageEnabled,
        programId: activeProgramId,
      });
    },
    drawElementsInstanced: () => {
      drawCalls.push({
        kind: 'elements',
        alphaToCoverageEnabled,
        programId: activeProgramId,
      });
    },
    drawArrays: () => {
      drawCalls.push({
        kind: 'arrays',
        alphaToCoverageEnabled,
        programId: activeProgramId,
      });
    },

    createTexture: () => {
      const t = { id: nextId++ };
      liveTextures.add(t);
      return t;
    },
    deleteTexture: (t: object | null) => trackDelete(liveTextures, t, 'texture'),
    activeTexture: (unit: number) => {
      activeTexUnit = unit - 0x84c0;
    },
    bindTexture: (target: number, t: { id?: number } | null) => {
      const id = t?.id ?? 0;
      if (target === 0x8c1a) {
        boundTexArrayByUnit.set(activeTexUnit, id);
      } else {
        boundTex2DByUnit.set(activeTexUnit, id);
      }
    },
    texParameteri: (target: number, pname: number, param: number) => {
      const id = getBoundTexId(target);
      const entry = texFilterByTexId.get(id) ?? {};
      if (pname === 0x2801) entry.min = param;
      if (pname === 0x2800) entry.mag = param;
      texFilterByTexId.set(id, entry);
    },
    texParameterf: (target: number, pname: number, param: number) => {
      if (pname === 0x84fe) {
        anisoCalls.push({
          textureId: getBoundTexId(target),
          target,
          pname,
          value: param,
        });
      }
    },
    pixelStorei: () => {},
    getParameter: (pname: number) => {
      if (pname === 0x0cf5) return 4;
      if (pname === 0x8d57) return maxSamples;
      if (pname === 0x88ff) return maxArrayLayers;
      if (pname === 0x84ff) return maxAniso ?? 1;
      return null;
    },
    getExtension: (name: string) => {
      extCallCount += 1;
      if (maxAniso !== null && name === 'EXT_texture_filter_anisotropic') {
        return {
          TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe,
          MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff,
        };
      }
      return null;
    },
    texImage2D: () => {},
    texImage3D: () => {},
    texSubImage3D: () => {},
    generateMipmap: (target: number) => {
      mipmapTexIds.push(getBoundTexId(target));
    },

    createFramebuffer: () => {
      const f = { id: nextId++ };
      liveFramebuffers.add(f);
      return f;
    },
    deleteFramebuffer: (f: object | null) => trackDelete(liveFramebuffers, f, 'framebuffer'),
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    framebufferRenderbuffer: () => {},
    checkFramebufferStatus: () => 0x8cd5,
    blitFramebuffer: () => {},

    createRenderbuffer: () => {
      const r = { id: nextId++ };
      liveRenderbuffers.add(r);
      return r;
    },
    deleteRenderbuffer: (r: object | null) => trackDelete(liveRenderbuffers, r, 'renderbuffer'),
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

  return {
    gl: glObj as unknown as WebGL2DriveRendererContext,
    shaderSources,
    anisoCalls,
    drawCalls,
    uniforms,
    texFilterByTexId,
    mipmapTexIds,
    doubleDeletes,
    getExtensionCallCount: () => extCallCount,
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
      anisoCalls.length = 0;
      drawCalls.length = 0;
      uniforms.length = 0;
    },
  };
}

function makeTexturedTrack() {
  const pal0 = new Array<number>(16).fill(0x801f);
  pal0[0] = 0x0000; // transparent black cutout
  pal0[1] = 0x801f; // opaque red (5-bit R=31, STP=1)
  pal0[2] = 0x83e0; // opaque green (5-bit G=31, STP=1)

  const trp = parseTrp(
    buildSyntheticTrp({
      tims: [
        {
          pixelMode: 0,
          clutPalettes: [pal0],
          clutVramX: 512,
          clutVramY: 480,
          imageVramX: 512,
          imageVramY: 0,
          imageVramWidth: 16,
          imageHeight: 64,
          pixelData: pack4BppPixels(64, 64, (x, y) => {
            if (x === 0 && y === 0) return 0; // transparent cutout pixel
            if (x === 1 && y === 0) return 1; // opaque red neighbor
            if (x === 0 && y === 1) return 2; // opaque green neighbor
            return 1;
          }),
        },
      ],
    }),
  );

  const segments: SyntheticSegmentSpec[] = [
    {
      prevSegment: 0,
      nextSegment: 0,
      centerRaw: [0, 0, 0],
      subMesh0: {
        localVertices: [
          [-256, -256, 0],
          [256, -256, 0],
          [256, 256, 0],
          [-256, 256, 0],
        ],
        polygons: [
          {
            listIndex: 6,
            vertices: [0, 1, 2, 3],
            uvIndex: 0,
            colors: [{ r: 128, g: 128, b: 128 }],
            surfaceCode: 0,
          },
        ],
      },
      subMesh1: { localVertices: [], polygons: [] },
    },
  ];

  const tro = parseTro(
    buildSyntheticTro({
      trackLengthRaw: 65536 * 20,
      uvEntries: [
        {
          hiRes: {
            u: [0, 63, 63, 0],
            v: [0, 0, 63, 63],
            clutRaw: encodeClutWord(512, 480),
            tpageRaw: encodeTpageWord(8, 0),
          },
        },
      ],
      segments,
    }),
  );

  return buildTrackModel(tro, trp);
}

function makeSyntheticCar() {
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
        { colorId: 0x30, palettes: [[0x0000, 0x801f]] },
        { colorId: 0x31, palettes: [[0x0000, 0x83e0]] },
      ],
      pixels: new Uint8Array(256 * 224).fill(1),
    }),
  );
  return buildCarModel(cdo, { texture: cdp, variant: 'day' });
}

describe('M13.2 — HD Track Sharpness, Anisotropy, Alpha-to-Coverage & Micro-Bump', () => {
  it('dilates opaque neighbor RGB into transparent cutout texels while keeping alpha === 0', () => {
    const track = makeTexturedTrack();
    const meshData = buildTrackMeshData(track);
    expect(meshData.hdTexturePairs).toHaveLength(1);

    const rgba = prepareHdTrackTextureArrayData(track.textureAtlas, meshData.hdTexturePairs);
    expect(rgba.byteLength).toBe(256 * 256 * 4);

    // Pixel (0,0) was 0x0000 (transparent) with neighbors (1,0)=red (255,0,0) and (0,1)=green (0,255,0)
    expect(rgba[3]).toBe(0); // alpha remains 0
    expect(rgba[0]).toBe(128); // dilated R = avg(255, 0)
    expect(rgba[1]).toBe(128); // dilated G = avg(0, 255)
    expect(rgba[2]).toBe(0);

    // Pixel (1,0) remains exact opaque red
    expect(rgba[4]).toBe(255);
    expect(rgba[5]).toBe(0);
    expect(rgba[6]).toBe(0);
    expect(rgba[7]).toBe(255);
  });

  it('applies clamped anisotropy to HD tracks & cars, updates live without re-upload, and never touches PS1 NEAREST textures', () => {
    // GPU supports up to 8x anisotropy; requesting 16x must clamp to 8x
    const mock8x = createSharpnessMockGl({ maxAnisotropy: 8, maxSamples: 4 });
    const driveRenderer = new DriveRenderer(mock8x.gl, { initialMode: 'hd', hdAnisotropy: 16 });
    const track = makeTexturedTrack();
    const car = makeSyntheticCar();

    driveRenderer.setTrack(track);
    driveRenderer.setCar(car);

    const atlas = driveRenderer.getTrackAtlas()!;
    expect(atlas.hasHdRgbaArray).toBe(true);
    expect(atlas.getAppliedAnisotropy()).toBe(8);

    // Extension was queried only ONCE for this GL context across both track + car textures!
    expect(mock8x.getExtensionCallCount()).toBeLessThanOrEqual(2); // 1x aniso + optional color_buffer_float

    // Every anisotropy call targeted an HD mipmapped texture (LINEAR_MIPMAP_LINEAR), never a PS1 NEAREST texture
    expect(mock8x.anisoCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of mock8x.anisoCalls) {
      expect(call.value).toBe(8);
      const filter = mock8x.texFilterByTexId.get(call.textureId);
      expect(filter?.min).toBe(mock8x.gl.LINEAR_MIPMAP_LINEAR);
      expect(mock8x.mipmapTexIds).toContain(call.textureId);
    }

    // Live preset anisotropy update: 16x -> 4x -> 1x -> 8x with 0 shader recompiles and 0 texture leaks
    const programsBefore = mock8x.getCreateProgramCount();
    const countsBefore = mock8x.getLiveCounts();
    mock8x.clearEvents();

    driveRenderer.setHdAnisotropy(4);
    expect(atlas.getAppliedAnisotropy()).toBe(4);
    expect(mock8x.anisoCalls.every((c) => c.value === 4)).toBe(true);

    mock8x.clearEvents();
    driveRenderer.setHdAnisotropy(1);
    expect(atlas.getAppliedAnisotropy()).toBe(1);
    expect(mock8x.anisoCalls.every((c) => c.value === 1)).toBe(true);

    expect(mock8x.getCreateProgramCount()).toBe(programsBefore);
    expect(mock8x.getLiveCounts()).toEqual(countsBefore);

    // Car Viewer CarRenderer also applies clamped anisotropy and updates live
    const carRenderer = new CarRenderer(mock8x.gl, { initialMode: 'hd', hdAnisotropy: 16 });
    carRenderer.setCar(car);
    expect(carRenderer.getHdTextureArray()?.getAppliedAnisotropy()).toBe(8);
    carRenderer.setHdAnisotropy(2);
    expect(carRenderer.getHdTextureArray()?.getAppliedAnisotropy()).toBe(2);

    driveRenderer.dispose();
    carRenderer.dispose();
    expect(mock8x.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mock8x.doubleDeletes).toEqual([]);
  });

  it('falls back cleanly to 1x anisotropy when EXT_texture_filter_anisotropic is unsupported', () => {
    const mockNoAniso = createSharpnessMockGl({ maxAnisotropy: null, maxSamples: 4 });
    const trackRenderer = new TrackRenderer(mockNoAniso.gl, { initialMode: 'hd', hdAnisotropy: 16 });
    trackRenderer.setTrack(makeTexturedTrack());

    expect(trackRenderer.getTrackAtlas()?.getAppliedAnisotropy()).toBe(1);
    expect(mockNoAniso.anisoCalls).toHaveLength(0);

    trackRenderer.dispose();
    expect(mockNoAniso.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });

  it('enables SAMPLE_ALPHA_TO_COVERAGE only on MSAA HD track pass, restores GL state cleanly, and falls back on non-MSAA / PS1', () => {
    const mockMsaa = createSharpnessMockGl({ maxAnisotropy: 16, maxSamples: 4 });
    const track = makeTexturedTrack();
    const car = makeSyntheticCar();
    const cam = new ChaseCamera();
    cam.snapToPose({ position: { x: 0, y: 1, z: 4 }, orientation: { x: 0, y: 0, z: 0, w: 1 } });

    const driveRenderer = new DriveRenderer(mockMsaa.gl, { initialMode: 'hd', msaa: true, maxSamples: 4 });
    driveRenderer.setTrack(track);
    driveRenderer.setCar(car);

    const programsAfterInit = mockMsaa.getCreateProgramCount();
    const pose = { position: { x: 0, y: 0.5, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };

    // 1. HD MSAA + alphaToCoverage=true + trackMicroBump=true
    mockMsaa.clearEvents();
    driveRenderer.render(cam, pose, 0.5, 1280, 720, {
      msaaSamples: 4,
      hdAnisotropy: 16,
      alphaToCoverage: true,
      trackMicroBump: true,
    });

    const a2cUniform = mockMsaa.uniforms.find((u) => u.name === 'u_alphaToCoverage');
    const bumpUniform = mockMsaa.uniforms.find((u) => u.name === 'u_microBumpEnabled');
    const strengthUniform = mockMsaa.uniforms.find((u) => u.name === 'u_microBumpStrength');
    const mipBiasUniform = mockMsaa.uniforms.find((u) => u.name === 'u_mipBias');
    expect(a2cUniform?.values).toEqual([1]);
    expect(bumpUniform?.values).toEqual([1]);
    expect(strengthUniform?.values[0]).toBeCloseTo(HD_TRACK_DEFAULT_MICRO_BUMP_STRENGTH, 5);
    expect(mipBiasUniform?.values[0]).toBeCloseTo(HD_TRACK_DEFAULT_MIP_BIAS, 5);

    // Track draw(s) had A2C enabled, while subsequent car & present draws had A2C cleanly disabled!
    const a2cElementDraws = mockMsaa.drawCalls.filter((d) => d.kind === 'elements' && d.alphaToCoverageEnabled);
    const nonA2cElementDraws = mockMsaa.drawCalls.filter((d) => d.kind === 'elements' && !d.alphaToCoverageEnabled);
    const presentDraws = mockMsaa.drawCalls.filter((d) => d.kind === 'arrays');
    expect(a2cElementDraws.length).toBeGreaterThanOrEqual(1);
    expect(nonA2cElementDraws.length).toBeGreaterThanOrEqual(1); // car body/wheels drawn with A2C disabled
    expect(presentDraws.every((d) => !d.alphaToCoverageEnabled)).toBe(true);

    // 2. Non-MSAA fallback (msaaSamples: 0, e.g. Mobile-Eco) -> A2C forced OFF even if alphaToCoverage: true
    mockMsaa.clearEvents();
    driveRenderer.render(cam, pose, 0.5, 1280, 720, {
      msaaSamples: 0,
      hdAnisotropy: 4,
      alphaToCoverage: true,
      trackMicroBump: false,
    });
    expect(mockMsaa.uniforms.find((u) => u.name === 'u_alphaToCoverage')?.values).toEqual([0]);
    expect(mockMsaa.uniforms.find((u) => u.name === 'u_microBumpEnabled')?.values).toEqual([0]);
    expect(mockMsaa.uniforms.find((u) => u.name === 'u_microBumpStrength')?.values).toEqual([0]);
    expect(mockMsaa.drawCalls.every((d) => !d.alphaToCoverageEnabled)).toBe(true);

    // 3. PS1 mode -> completely untouched (0 A2C, 0 micro-bump uniforms, 0 anisotropy changes)
    mockMsaa.clearEvents();
    driveRenderer.setMode('ps1');
    driveRenderer.render(cam, pose, 0.5, 1280, 720, {
      alphaToCoverage: true,
      trackMicroBump: true,
      hdAnisotropy: 16,
    });
    expect(mockMsaa.drawCalls.every((d) => !d.alphaToCoverageEnabled)).toBe(true);
    expect(mockMsaa.uniforms.find((u) => u.name === 'u_microBumpEnabled')).toBeUndefined();
    expect(mockMsaa.uniforms.find((u) => u.name === 'u_alphaToCoverage')).toBeUndefined();

    // 4. Zero shader recompiles and zero GPU leaks across toggles and dispose
    expect(mockMsaa.getCreateProgramCount()).toBe(programsAfterInit);
    driveRenderer.dispose();
    expect(driveRenderer.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mockMsaa.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mockMsaa.doubleDeletes).toEqual([]);
  });

  it('compiles HD track shaders with micro-bump/A2C uniforms, handles TrackRenderer toggles, and survives context-loss cache invalidation', () => {
    expect(HD_TRACK_VERTEX_SHADER).toContain('out vec3 v_worldPos;');
    expect(HD_TRACK_FRAGMENT_SHADER).toContain('uniform int u_alphaToCoverage;');
    expect(HD_TRACK_FRAGMENT_SHADER).toContain('uniform int u_microBumpEnabled;');
    expect(HD_TRACK_FRAGMENT_SHADER).toContain('u_microBumpStrength > 0.0');
    expect(HD_TRACK_FRAGMENT_SHADER).toContain('uniform float u_mipBias;');
    expect(HD_TRACK_FRAGMENT_SHADER).toContain('u_hdTrackTexArray');

    const mock = createSharpnessMockGl({ maxAnisotropy: 16, maxSamples: 4 });
    const trackRenderer = new TrackRenderer(mock.gl, { initialMode: 'hd', hdAnisotropy: 16 });
    const track = makeTexturedTrack();
    const cam = new FreeCamera({ position: [0, 3, 5], yaw: 0, pitch: -0.2 });

    trackRenderer.setTrack(track);
    const progCount = mock.getCreateProgramCount();

    trackRenderer.render(cam, 1280, 720, {
      msaaSamples: 4,
      hdAnisotropy: 16,
      alphaToCoverage: true,
      trackMicroBump: true,
    });
    expect(mock.uniforms.find((u) => u.name === 'u_useHdTexArray')?.values).toEqual([1]);
    expect(mock.uniforms.find((u) => u.name === 'u_alphaToCoverage')?.values).toEqual([1]);
    expect(mock.uniforms.find((u) => u.name === 'u_microBumpEnabled')?.values).toEqual([1]);
    expect(mock.getCreateProgramCount()).toBe(progCount);

    // Context-loss invalidation clears extension cache so restored context re-queries safely
    const extCallsBeforeLoss = mock.getExtensionCallCount();
    trackRenderer.invalidateOnContextLost();
    invalidateGlCapabilityCache(mock.gl);
    expect(trackRenderer.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);

    const restoredRenderer = new TrackRenderer(mock.gl, { initialMode: 'hd', hdAnisotropy: 8 });
    restoredRenderer.setTrack(track);
    expect(mock.getExtensionCallCount()).toBeGreaterThan(extCallsBeforeLoss);
    expect(restoredRenderer.getTrackAtlas()?.getAppliedAnisotropy()).toBe(8);

    // Also verify CarRenderer zero-leak round-trip with OrbitCamera
    const carMock = createSharpnessMockGl({ maxAnisotropy: 16, maxSamples: 4 });
    const carRenderer = new CarRenderer(carMock.gl, { initialMode: 'hd', hdAnisotropy: 16 });
    carRenderer.setCar(makeSyntheticCar());
    const orbit = new OrbitCamera();
    carRenderer.render(orbit, 800, 600, { hdAnisotropy: 8 });
    expect(carRenderer.getHdTextureArray()?.getAppliedAnisotropy()).toBe(8);
    carRenderer.dispose();
    expect(carMock.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);

    restoredRenderer.dispose();
  });
});
