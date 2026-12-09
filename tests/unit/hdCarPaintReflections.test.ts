import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CDO_FACE_TYPE_UV_TRI,
  CDP_COLORS_PER_PALETTE,
  CDP_HEIGHT,
  CDP_PALETTES_PER_COLOR,
  CDP_WIDTH,
  buildCarModel,
  parseCdo,
  parseCdp,
} from '../../src/formats/car';
import { gunzip } from '../../src/formats/gzip';
import { buildTrackModel, parseTro, parseTrp } from '../../src/formats/track';
import { VolReader } from '../../src/formats/vol';
import {
  type ByteSource,
  CachedByteSource,
  SlicedByteSource,
  validateByteRange,
} from '../../src/io';
import {
  CarRenderer,
  ChaseCamera,
  DynamicEnvCubemap,
  DriveRenderer,
  EMPTY_GPU_RESOURCE_COUNTS,
  ENV_CUBEMAP_FACE_COUNT,
  ENV_CUBEMAP_SIZE,
  EnvCubemapScheduler,
  GL_RG,
  GL_RG8,
  GL_TEXTURE_CUBE_MAP,
  GL_TEXTURE_CUBE_MAP_POSITIVE_X,
  HD_CAR_FRAGMENT_SHADER,
  HD_CAR_MASK_CLEARCOAT_GLASS,
  HD_CAR_MASK_CLEARCOAT_LENS,
  HD_CAR_MASK_CLEARCOAT_MATTE,
  HD_CAR_MASK_CLEARCOAT_PAINT,
  HD_CAR_MASK_CLEARCOAT_RIM,
  HD_CAR_MASK_EMISSIVE_LIT,
  HD_CAR_MASK_EMISSIVE_NONE,
  HD_CAR_VERTEX_SHADER,
  HdCarMaterialMaskArray,
  OrbitCamera,
  WHEEL_SPIN_BLUR_FULL_RAD_S,
  WHEEL_SPIN_BLUR_START_RAD_S,
  type WebGL2DriveRendererContext,
  analyzeTrackEnvironment,
  classifyCdpClutMaterial,
  computeCdpSlotMaskSignature,
  computeCubemapFaceViewProjectionInto,
  computeWheelSpinBlurAmount,
  decodeCdpIlluminationMaskBit,
  decodeCdpPaintMaskBit,
  encodeReflectionModeUniform,
  invalidateGlCapabilityCache,
  prepareHdCarMaterialMaskData,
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

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REAL_VOL_PATH = path.resolve(PROJECT_ROOT, 'local_assets', 'GT2.VOL');
const HAS_REAL_VOL = existsSync(REAL_VOL_PATH);

class NodeFileByteSource implements ByteSource {
  readonly size: number;
  private readonly handle: FileHandle;

  constructor(handle: FileHandle, size: number) {
    this.handle = handle;
    this.size = size;
  }

  async read(start: number, end: number): Promise<Uint8Array> {
    validateByteRange(start, end, this.size);
    const length = end - start;
    if (length === 0) {
      return new Uint8Array(0);
    }
    const out = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await this.handle.read(out, offset, length - offset, start + offset);
      if (bytesRead === 0) {
        throw new RangeError(`Unexpected EOF at ${String(start + offset)}`);
      }
      offset += bytesRead;
    }
    return out;
  }

  slice(start: number, end: number): ByteSource {
    validateByteRange(start, end, this.size);
    return new SlicedByteSource(this, start, end);
  }
}

interface RecordedTexImage3d {
  readonly internalformat: number;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly format: number;
}

interface RecordedCubemapAttach {
  readonly textarget: number;
  readonly textureBoundOnUnit2AtAttach: number | null;
}

interface PaintMockGl {
  readonly gl: WebGL2DriveRendererContext;
  readonly texImage3dCalls: RecordedTexImage3d[];
  readonly texSubImage3dCalls: { readonly format: number; readonly depth: number }[];
  readonly cubemapFaceAttaches: RecordedCubemapAttach[];
  readonly uniforms: { readonly name: string; readonly values: readonly number[] }[];
  readonly doubleDeletes: string[];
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

function createPaintMockGl(options: { readonly maxSamples?: number } = {}): PaintMockGl {
  const maxSamples = options.maxSamples ?? 4;
  let nextId = 1;
  let createProgramCount = 0;
  let activeTexUnit = 0;
  let boundCubemapOnUnit2: number | null = null;

  const livePrograms = new Set<object>();
  const liveVaos = new Set<object>();
  const liveBuffers = new Set<object>();
  const liveTextures = new Set<object>();
  const liveFramebuffers = new Set<object>();
  const liveRenderbuffers = new Set<object>();

  const texImage3dCalls: RecordedTexImage3d[] = [];
  const texSubImage3dCalls: { readonly format: number; readonly depth: number }[] = [];
  const cubemapFaceAttaches: RecordedCubemapAttach[] = [];
  const uniforms: { readonly name: string; readonly values: readonly number[] }[] = [];
  const doubleDeletes: string[] = [];

  const anisoExt = {
    TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe,
    MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff,
  };

  const trackDelete = (set: Set<object>, kind: string, handle: unknown): void => {
    if (handle === null || handle === undefined) {
      return;
    }
    if (!set.delete(handle as object)) {
      doubleDeletes.push(kind);
    }
  };

  const gl: Record<string, unknown> = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    SHORT: 0x1402,
    UNSIGNED_SHORT: 0x1403,
    UNSIGNED_BYTE: 0x1401,
    FLOAT: 0x1406,
    TRIANGLES: 0x0004,
    LINES: 0x0001,
    CULL_FACE: 0x0b44,
    BACK: 0x0405,
    CCW: 0x0901,
    POLYGON_OFFSET_FILL: 0x8037,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE_CUBE_MAP: GL_TEXTURE_CUBE_MAP,
    TEXTURE_CUBE_MAP_POSITIVE_X: GL_TEXTURE_CUBE_MAP_POSITIVE_X,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_WRAP_R: 0x8072,
    LINEAR: 0x2601,
    NEAREST: 0x2600,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    CLAMP_TO_EDGE: 0x812f,
    UNPACK_ALIGNMENT: 0x0cf5,
    R8: 0x8229,
    RED: 0x1903,
    RG8: GL_RG8,
    RG: GL_RG,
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
    SAMPLE_ALPHA_TO_COVERAGE: 0x809e,
    FUNC_ADD: 0x8006,
    FUNC_REVERSE_SUBTRACT: 0x800b,
    ONE: 1,
    ZERO: 0,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    CONSTANT_ALPHA: 0x8003,
    ONE_MINUS_CONSTANT_ALPHA: 0x8004,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    MAX_SAMPLES: 0x8d57,
    MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
    NO_ERROR: 0,

    createShader: () => ({ id: nextId++ }),
    shaderSource: () => undefined,
    compileShader: () => undefined,
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => undefined,
    createProgram: () => {
      createProgramCount += 1;
      const p = { id: nextId++ };
      livePrograms.add(p);
      return p;
    },
    attachShader: () => undefined,
    detachShader: () => undefined,
    linkProgram: () => undefined,
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: (p: unknown) => trackDelete(livePrograms, 'program', p),
    useProgram: () => undefined,
    getUniformLocation: (_p: unknown, name: string) => ({ name }),
    getAttribLocation: () => 0,
    uniform1i: (loc: { name: string } | null, v: number) => {
      if (loc !== null) uniforms.push({ name: loc.name, values: [v] });
    },
    uniform1f: (loc: { name: string } | null, v: number) => {
      if (loc !== null) uniforms.push({ name: loc.name, values: [v] });
    },
    uniform2i: (loc: { name: string } | null, x: number, y: number) => {
      if (loc !== null) uniforms.push({ name: loc.name, values: [x, y] });
    },
    uniform2f: (loc: { name: string } | null, x: number, y: number) => {
      if (loc !== null) uniforms.push({ name: loc.name, values: [x, y] });
    },
    uniform3f: (loc: { name: string } | null, x: number, y: number, z: number) => {
      if (loc !== null) uniforms.push({ name: loc.name, values: [x, y, z] });
    },
    uniform4f: (loc: { name: string } | null, x: number, y: number, z: number, w: number) => {
      if (loc !== null) uniforms.push({ name: loc.name, values: [x, y, z, w] });
    },
    uniformMatrix4fv: () => undefined,

    createVertexArray: () => {
      const v = { id: nextId++ };
      liveVaos.add(v);
      return v;
    },
    deleteVertexArray: (v: unknown) => trackDelete(liveVaos, 'vao', v),
    bindVertexArray: () => undefined,
    createBuffer: () => {
      const b = { id: nextId++ };
      liveBuffers.add(b);
      return b;
    },
    deleteBuffer: (b: unknown) => trackDelete(liveBuffers, 'buffer', b),
    bindBuffer: () => undefined,
    bufferData: () => undefined,
    bufferSubData: () => undefined,
    enableVertexAttribArray: () => undefined,
    vertexAttribPointer: () => undefined,
    vertexAttribIPointer: () => undefined,
    drawElements: () => undefined,
    drawElementsInstanced: () => undefined,
    drawArrays: () => undefined,
    enable: () => undefined,
    disable: () => undefined,
    cullFace: () => undefined,
    frontFace: () => undefined,
    polygonOffset: () => undefined,
    blendEquation: () => undefined,
    blendFunc: () => undefined,
    blendColor: () => undefined,

    createTexture: () => {
      const t = { id: nextId++ };
      liveTextures.add(t);
      return t;
    },
    deleteTexture: (t: unknown) => trackDelete(liveTextures, 'texture', t),
    activeTexture: (unit: number) => {
      activeTexUnit = unit;
    },
    bindTexture: (target: number, t: { id: number } | null) => {
      if (activeTexUnit === 0x84c2 && target === GL_TEXTURE_CUBE_MAP) {
        boundCubemapOnUnit2 = t?.id ?? null;
      }
    },
    texParameteri: () => undefined,
    texParameterf: () => undefined,
    pixelStorei: () => undefined,
    getParameter: (pname: number) => {
      if (pname === 0x0cf5) return 4;
      if (pname === 0x8d57) return maxSamples;
      if (pname === 0x88ff) return 256;
      if (pname === 0x84ff) return 16;
      return 0;
    },
    getExtension: (name: string) =>
      name === 'EXT_texture_filter_anisotropic' ? anisoExt : null,
    texImage2D: () => undefined,
    texImage3D: (
      _target: number,
      _level: number,
      internalformat: number,
      width: number,
      height: number,
      depth: number,
      _border: number,
      format: number,
    ) => {
      texImage3dCalls.push({ internalformat, width, height, depth, format });
    },
    texSubImage3D: (
      _target: number,
      _level: number,
      _x: number,
      _y: number,
      _z: number,
      _w: number,
      _h: number,
      depth: number,
      format: number,
    ) => {
      texSubImage3dCalls.push({ format, depth });
    },
    generateMipmap: () => undefined,

    createFramebuffer: () => {
      const f = { id: nextId++ };
      liveFramebuffers.add(f);
      return f;
    },
    deleteFramebuffer: (f: unknown) => trackDelete(liveFramebuffers, 'fbo', f),
    bindFramebuffer: () => undefined,
    framebufferTexture2D: (
      _target: number,
      _att: number,
      textarget: number,
    ) => {
      if (
        textarget >= GL_TEXTURE_CUBE_MAP_POSITIVE_X &&
        textarget < GL_TEXTURE_CUBE_MAP_POSITIVE_X + 6
      ) {
        cubemapFaceAttaches.push({
          textarget,
          textureBoundOnUnit2AtAttach: boundCubemapOnUnit2,
        });
      }
    },
    framebufferRenderbuffer: () => undefined,
    checkFramebufferStatus: () => 0x8cd5,
    blitFramebuffer: () => undefined,

    createRenderbuffer: () => {
      const r = { id: nextId++ };
      liveRenderbuffers.add(r);
      return r;
    },
    deleteRenderbuffer: (r: unknown) => trackDelete(liveRenderbuffers, 'rb', r),
    bindRenderbuffer: () => undefined,
    renderbufferStorage: () => undefined,
    renderbufferStorageMultisample: () => undefined,

    viewport: () => undefined,
    clearColor: () => undefined,
    clear: () => undefined,
    depthFunc: () => undefined,
    depthMask: () => undefined,
    getError: () => 0,
  };

  return {
    gl: gl as unknown as WebGL2DriveRendererContext,
    texImage3dCalls,
    texSubImage3dCalls,
    cubemapFaceAttaches,
    uniforms,
    doubleDeletes,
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
      texImage3dCalls.length = 0;
      texSubImage3dCalls.length = 0;
      cubemapFaceAttaches.length = 0;
      uniforms.length = 0;
    },
  };
}

function buildMaskedSyntheticCar() {
  const verts: readonly (readonly [number, number, number, number])[] = [
    [-2048, 0, -2048, 0],
    [2048, 0, -2048, 0],
    [0, 2048, 2048, 0],
  ];
  const norms: readonly (readonly [number, number, number])[] = [[0, 500, 0]];
  const cdo = parseCdo(
    buildSyntheticCdo({
      lods: [
        {
          vertices: verts,
          normals: norms,
          triangles: [],
          quads: [],
          uvTriangles: [
            {
              vertices: [0, 1, 2, 0],
              normals: [0, 0, 0, 0],
              faceType: CDO_FACE_TYPE_UV_TRI,
              paletteRaw: 2,
              uvs: [
                [0, 0],
                [64, 0],
                [32, 64],
                [0, 0],
              ],
            },
          ],
          uvQuads: [],
        },
        { vertices: verts, normals: norms, triangles: [], quads: [], uvTriangles: [], uvQuads: [] },
        { vertices: verts, normals: norms, triangles: [], quads: [], uvTriangles: [], uvQuads: [] },
      ],
    }),
  );
  const pixels = new Uint8Array(CDP_WIDTH * CDP_HEIGHT);
  pixels[0] = 1; // painted entry
  pixels[1] = 2; // matte plastic entry
  pixels[2] = 3; // cool glass entry
  pixels[3] = 4; // illuminated entry

  const makeSlotPalettes = (paintRgbWord: number): number[][] => {
    const pals: number[][] = [];
    for (let p = 0; p < CDP_PALETTES_PER_COLOR; p += 1) {
      const pal = new Array<number>(CDP_COLORS_PER_PALETTE).fill(0x0000);
      // Entry 1: paint color on painted palette 2, neutral mid-grey on other palettes
      pal[1] = p === 2 ? paintRgbWord : 14 | (14 << 5) | (14 << 10);
      // Entry 2: warm dark matte plastic (r=6, g=5, b=5)
      pal[2] = 6 | (5 << 5) | (5 << 10);
      // Entry 3: dark cool automotive glass (r=3, g=5, b=8)
      pal[3] = 3 | (5 << 5) | (8 << 10);
      // Entry 4: bright light color
      pal[4] = 31 | (28 << 5) | (24 << 10);
      pals.push(pal);
    }
    return pals;
  };

  const paintMasks0 = new Array<number>(16).fill(0);
  paintMasks0[2] = 1 << 1; // palette 2 entry 1 = painted bodywork
  const illumMasks0 = new Array<number>(16).fill(0);
  illumMasks0[12] = 1 << 4; // palette 12 entry 4 = illuminated headlight

  const paintMasks1 = [...paintMasks0];
  const paintMasksDiff = [...paintMasks0];
  paintMasksDiff[2] = (1 << 1) | (1 << 2);

  const cdp = parseCdp(
    buildSyntheticCdp({
      colorCount: 3,
      pixels,
      slots: [
        {
          palettes: makeSlotPalettes(28 | (4 << 5) | (4 << 10)),
          paintMasks: paintMasks0,
          illuminationMasks: illumMasks0,
        },
        {
          palettes: makeSlotPalettes(4 | (8 << 5) | (28 << 10)),
          paintMasks: paintMasks1,
          illuminationMasks: illumMasks0,
        },
        {
          palettes: makeSlotPalettes(4 | (24 << 5) | (6 << 10)),
          paintMasks: paintMasksDiff,
          illuminationMasks: illumMasks0,
        },
      ],
    }),
  );

  return { carModel: buildCarModel(cdo, { texture: cdp, colorSlotIndex: 0 }), cdp };
}

function buildTrackWithLighting(vcolRgb: readonly [number, number, number], clutWord: number) {
  const pal0 = Array.from({ length: 16 }, (_, i) => (i === 0 ? 0 : clutWord));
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
          pixelData: pack4BppPixels(64, 64, () => 1),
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
            colors: [{ r: vcolRgb[0], g: vcolRgb[1], b: vcolRgb[2] }],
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
      segments,
      uvEntries: [
        {
          hiRes: {
            clutRaw: encodeClutWord(512, 480),
            tpageRaw: encodeTpageWord(8, 0),
            u: [0, 63, 63, 0],
            v: [0, 0, 63, 63],
          },
        },
      ],
    }),
  );

  return buildTrackModel(tro, trp);
}

describe('M13.3: HD car clearcoat/Fresnel, RG8 material masks, reflections & wheel spin blur', () => {
  it('decodes forward paint/illumination bits and prepares compact RG8 256x224x16 material masks', () => {
    const { cdp } = buildMaskedSyntheticCar();
    const slot0 = cdp.colorSlots[0]!;

    expect(decodeCdpPaintMaskBit(slot0, 2, 1)).toBe(true);
    expect(decodeCdpPaintMaskBit(slot0, 2, 2)).toBe(false);
    expect(decodeCdpPaintMaskBit(slot0, -1, 0)).toBe(false);
    expect(decodeCdpIlluminationMaskBit(slot0, 12, 4)).toBe(true);
    expect(decodeCdpIlluminationMaskBit(slot0, 12, 1)).toBe(false);

    // Painted bodywork -> 255; matte plastic -> 0; cool glass -> 172; palette 0 rim -> 204; palette 12 lens -> 184
    expect(classifyCdpClutMaterial(slot0, 2, 1)).toEqual([
      HD_CAR_MASK_CLEARCOAT_PAINT,
      HD_CAR_MASK_EMISSIVE_NONE,
    ]);
    expect(classifyCdpClutMaterial(slot0, 2, 2)).toEqual([
      HD_CAR_MASK_CLEARCOAT_MATTE,
      HD_CAR_MASK_EMISSIVE_NONE,
    ]);
    expect(classifyCdpClutMaterial(slot0, 2, 3)).toEqual([
      HD_CAR_MASK_CLEARCOAT_GLASS,
      HD_CAR_MASK_EMISSIVE_NONE,
    ]);
    expect(classifyCdpClutMaterial(slot0, 0, 2)).toEqual([
      HD_CAR_MASK_CLEARCOAT_RIM,
      HD_CAR_MASK_EMISSIVE_NONE,
    ]);
    expect(classifyCdpClutMaterial(slot0, 12, 4)).toEqual([
      HD_CAR_MASK_CLEARCOAT_LENS,
      HD_CAR_MASK_EMISSIVE_LIT,
    ]);
    // Transparent entry 0 -> matte & unlit
    expect(classifyCdpClutMaterial(slot0, 2, 0)).toEqual([
      HD_CAR_MASK_CLEARCOAT_MATTE,
      HD_CAR_MASK_EMISSIVE_NONE,
    ]);

    const rg8Bytes = prepareHdCarMaterialMaskData(cdp, 0);
    expect(rg8Bytes.byteLength).toBe(CDP_WIDTH * CDP_HEIGHT * CDP_PALETTES_PER_COLOR * 2);

    const layer2Base = 2 * CDP_WIDTH * CDP_HEIGHT * 2;
    expect(rg8Bytes[layer2Base]).toBe(HD_CAR_MASK_CLEARCOAT_PAINT);
    expect(rg8Bytes[layer2Base + 1]).toBe(HD_CAR_MASK_EMISSIVE_NONE);
    expect(rg8Bytes[layer2Base + 2]).toBe(HD_CAR_MASK_CLEARCOAT_MATTE);
    expect(rg8Bytes[layer2Base + 4]).toBe(HD_CAR_MASK_CLEARCOAT_GLASS);

    const layer12Base = 12 * CDP_WIDTH * CDP_HEIGHT * 2;
    expect(rg8Bytes[layer12Base + 6]).toBe(HD_CAR_MASK_CLEARCOAT_LENS);
    expect(rg8Bytes[layer12Base + 7]).toBe(HD_CAR_MASK_EMISSIVE_LIT);

    // Slot 0 and Slot 1 have identical mask signatures; Slot 2 differs
    expect(computeCdpSlotMaskSignature(cdp, 0)).toBe(computeCdpSlotMaskSignature(cdp, 1));
    expect(computeCdpSlotMaskSignature(cdp, 0)).not.toBe(computeCdpSlotMaskSignature(cdp, 2));
  });

  it('uploads compact RG8 material-mask TEXTURE_2D_ARRAY, skips redundant paint-slot uploads, and disposes cleanly', () => {
    const { cdp } = buildMaskedSyntheticCar();
    const mock = createPaintMockGl();

    const maskArr = new HdCarMaterialMaskArray(mock.gl, cdp, 0, 8);
    expect(mock.texImage3dCalls).toHaveLength(1);
    expect(mock.texImage3dCalls[0]).toEqual({
      internalformat: GL_RG8,
      width: CDP_WIDTH,
      height: CDP_HEIGHT,
      depth: CDP_PALETTES_PER_COLOR,
      format: GL_RG,
    });
    expect(maskArr.getResourceCounts().textures).toBe(1);

    // Identical masks on slot 1 -> skips texSubImage3D
    expect(maskArr.updatePaintSlot(cdp, 1)).toBe(false);
    expect(mock.texSubImage3dCalls).toHaveLength(0);

    // Different masks on slot 2 -> updates in place with RG format
    expect(maskArr.updatePaintSlot(cdp, 2)).toBe(true);
    expect(mock.texSubImage3dCalls).toHaveLength(1);
    expect(mock.texSubImage3dCalls[0]?.format).toBe(GL_RG);

    maskArr.dispose();
    maskArr.dispose();
    expect(maskArr.getResourceCounts().textures).toBe(0);
    expect(mock.getLiveCounts().textures).toBe(0);
    expect(mock.doubleDeletes).toEqual([]);
  });

  it('computes smooth monotonic wheel spin blur factors and reflection mode uniforms', () => {
    expect(computeWheelSpinBlurAmount(0)).toBe(0);
    expect(computeWheelSpinBlurAmount(WHEEL_SPIN_BLUR_START_RAD_S)).toBe(0);
    expect(computeWheelSpinBlurAmount(Number.NaN)).toBe(0);

    const midOmega = (WHEEL_SPIN_BLUR_START_RAD_S + WHEEL_SPIN_BLUR_FULL_RAD_S) * 0.5;
    const midBlur = computeWheelSpinBlurAmount(midOmega);
    expect(midBlur).toBeGreaterThan(0.45);
    expect(midBlur).toBeLessThan(0.55);
    expect(computeWheelSpinBlurAmount(-midOmega)).toBeCloseTo(midBlur, 6);
    expect(computeWheelSpinBlurAmount(WHEEL_SPIN_BLUR_FULL_RAD_S)).toBe(1);
    expect(computeWheelSpinBlurAmount(200)).toBe(1);

    expect(encodeReflectionModeUniform('off')).toBe(0);
    expect(encodeReflectionModeUniform('gradient')).toBe(1);
    expect(encodeReflectionModeUniform('cubemap')).toBe(2);
    expect(HD_CAR_VERTEX_SHADER).toContain('u_instanceWheelSpinBlur');
    expect(HD_CAR_FRAGMENT_SHADER).toContain('u_materialMaskArray');
    expect(HD_CAR_FRAGMENT_SHADER).toContain('u_envCubemap');
  });

  it('amortizes 64x64 Env Cubemap strictly 1 face per frame with zero feedback loops and finite face matrices', () => {
    const scheduler = new EnvCubemapScheduler();
    const faces: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      faces.push(scheduler.nextFaceIndex());
    }
    expect(faces).toEqual([0, 1, 2, 3, 4, 5, 0, 1]);
    expect(scheduler.isFullyPrimed()).toBe(true);
    expect(scheduler.getRenderedFaceCount()).toBe(ENV_CUBEMAP_FACE_COUNT);
    expect(scheduler.getTotalUpdates()).toBe(8);

    const vp = new Float32Array(16);
    for (let f = 0; f < ENV_CUBEMAP_FACE_COUNT; f += 1) {
      computeCubemapFaceViewProjectionInto(f, 10, 2, -5, vp);
      for (let k = 0; k < 16; k += 1) {
        expect(Number.isFinite(vp[k])).toBe(true);
      }
    }

    const mock = createPaintMockGl();
    const cubemap = new DynamicEnvCubemap(mock.gl);
    expect(cubemap.size).toBe(ENV_CUBEMAP_SIZE);
    expect(cubemap.isAllocated()).toBe(false);
    expect(cubemap.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);

    expect(cubemap.beginFacePass(0, 0.1, 0.2, 0.3)).toBe(true);
    cubemap.endFacePass();
    expect(cubemap.isAllocated()).toBe(true);
    expect(cubemap.getResourceCounts()).toEqual({
      programs: 0,
      vaos: 0,
      buffers: 0,
      textures: 1,
      framebuffers: 1,
      renderbuffers: 1,
    });
    // Feedback-loop guard: texture unit 2 cubemap was explicitly unbound before attaching face
    expect(mock.cubemapFaceAttaches[0]?.textureBoundOnUnit2AtAttach).toBeNull();

    cubemap.dispose();
    cubemap.dispose();
    expect(cubemap.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mock.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mock.doubleDeletes).toEqual([]);
  });

  it('derives authentic track reflection palettes and switches gradient <-> cubemap <-> PS1 with 0 recompiles and 0 leaks', () => {
    const dayTrack = buildTrackWithLighting([84, 84, 80], 24 | (24 << 5) | (24 << 10));
    const nightTrack = buildTrackWithLighting([50, 50, 52], 12 | (12 << 5) | (13 << 10));
    const sunsetTrack = buildTrackWithLighting([70, 60, 38], 22 | (18 << 5) | (14 << 10));

    const dayEnv = analyzeTrackEnvironment(dayTrack);
    const nightEnv = analyzeTrackEnvironment(nightTrack);
    const sunsetEnv = analyzeTrackEnvironment(sunsetTrack);

    expect(dayEnv.isNight).toBe(false);
    expect(dayEnv.isSunset).toBe(false);
    expect(nightEnv.isNight).toBe(true);
    expect(sunsetEnv.isNight).toBe(false);
    expect(sunsetEnv.isSunset).toBe(true);
    expect(sunsetEnv.skyHorizonRgb[0]).toBeGreaterThan(sunsetEnv.skyHorizonRgb[2]);
    expect(dayEnv.skyZenithRgb[2]).toBeGreaterThan(nightEnv.skyZenithRgb[2]);

    const { carModel } = buildMaskedSyntheticCar();
    const mock = createPaintMockGl({ maxSamples: 4 });
    invalidateGlCapabilityCache(mock.gl);

    const renderer = new DriveRenderer(mock.gl, { initialMode: 'hd' });
    const programsAfterInit = mock.getCreateProgramCount();
    renderer.setTrack(dayTrack);
    renderer.setCar(carModel);

    const camera = new ChaseCamera();
    const pose = {
      position: { x: 0, y: 0.6, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    };
    const spinningWheels = [
      { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 1, angularSpeedRadS: 60 },
      { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 1, angularSpeedRadS: 60 },
      { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 1, angularSpeedRadS: 62 },
      { suspensionDeltaMeters: 0, steerAngleRad: 0, spinAngleRad: 1, angularSpeedRadS: 62 },
    ] as const;

    // 1. Medium/gradient mode: 0 cubemap allocation, u_reflectionMode = 1, wheel spin blur active
    mock.clearEvents();
    renderer.render(camera, pose, 0.5, 1280, 720, {
      paintClearcoat: true,
      reflectionMode: 'gradient',
      wheelSpinBlur: true,
      wheelStates: spinningWheels,
    });
    expect(renderer.getEnvCubemap().isAllocated()).toBe(false);
    expect(mock.cubemapFaceAttaches).toHaveLength(0);
    expect(mock.uniforms.some((u) => u.name === 'u_reflectionMode' && u.values[0] === 1)).toBe(true);
    expect(mock.uniforms.some((u) => u.name === 'u_envCubemap' && u.values[0] === 2)).toBe(true);
    expect(
      mock.uniforms.some(
        (u) => u.name === 'u_instanceWheelSpinBlur' && (u.values[0] ?? 0) > 0.8,
      ),
    ).toBe(true);

    // 2. High/cubemap mode: allocates 64x64 cubemap and updates strictly 1 face per frame
    mock.clearEvents();
    renderer.render(camera, pose, 0.5, 1280, 720, {
      paintClearcoat: true,
      reflectionMode: 'cubemap',
      wheelSpinBlur: true,
      wheelStates: spinningWheels,
    });
    expect(renderer.getEnvCubemap().isAllocated()).toBe(true);
    expect(renderer.getEnvCubemap().scheduler.getTotalUpdates()).toBe(1);
    const lastAttach = mock.cubemapFaceAttaches[mock.cubemapFaceAttaches.length - 1];
    expect(lastAttach?.textarget).toBe(GL_TEXTURE_CUBE_MAP_POSITIVE_X);
    expect(lastAttach?.textureBoundOnUnit2AtAttach).toBeNull();
    expect(mock.uniforms.some((u) => u.name === 'u_reflectionMode' && u.values[0] === 2)).toBe(true);

    // Next frame renders face 1 (+X -> -X), still 1 face per frame
    mock.clearEvents();
    renderer.render(camera, pose, 0.5, 1280, 720, {
      paintClearcoat: true,
      reflectionMode: 'cubemap',
      wheelSpinBlur: false,
      wheelStates: spinningWheels,
    });
    expect(mock.cubemapFaceAttaches).toHaveLength(1);
    expect(mock.cubemapFaceAttaches[0]?.textarget).toBe(GL_TEXTURE_CUBE_MAP_POSITIVE_X + 1);
    expect(mock.uniforms.some((u) => u.name === 'u_wheelSpinBlurEnabled' && u.values[0] === 0)).toBe(true);

    // 3. Stepping down to gradient releases cubemap GPU handles immediately
    renderer.render(camera, pose, 0.5, 1280, 720, {
      paintClearcoat: true,
      reflectionMode: 'gradient',
      wheelSpinBlur: true,
      wheelStates: spinningWheels,
    });
    expect(renderer.getEnvCubemap().isAllocated()).toBe(false);

    // 4. PS1 mode invariance: zero clearcoat/cubemap/spin-blur uniforms touched
    mock.clearEvents();
    renderer.setMode('ps1');
    renderer.render(camera, pose, 0.5, 1280, 720, {
      paintClearcoat: true,
      reflectionMode: 'cubemap',
      wheelSpinBlur: true,
      wheelStates: spinningWheels,
    });
    expect(mock.cubemapFaceAttaches).toHaveLength(0);
    expect(mock.uniforms.some((u) => u.name === 'u_clearcoatEnabled')).toBe(false);
    expect(mock.uniforms.some((u) => u.name === 'u_wheelSpinBlurEnabled')).toBe(false);

    // 5. Zero shader recompiles across all mode & preset switches
    expect(mock.getCreateProgramCount()).toBe(programsAfterInit);

    // 6. Clean dispose -> exact zero GPU resources & zero double deletes
    renderer.dispose();
    expect(renderer.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mock.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mock.doubleDeletes).toEqual([]);

    // 7. CarRenderer HD clearcoat & context loss hygiene
    const viewerMock = createPaintMockGl({ maxSamples: 4 });
    const carRenderer = new CarRenderer(viewerMock.gl, { initialMode: 'hd' });
    carRenderer.setCar(carModel);
    const orbit = new OrbitCamera();
    carRenderer.render(orbit, 800, 600, {
      hd: { paintClearcoat: true, reflectionMode: 'gradient' },
    });
    expect(carRenderer.getHdMaterialMaskArray()).not.toBeNull();
    expect(viewerMock.uniforms.some((u) => u.name === 'u_hasMaterialMask' && u.values[0] === 1)).toBe(true);
    expect(viewerMock.uniforms.some((u) => u.name === 'u_envCubemap' && u.values[0] === 2)).toBe(true);

    // Switching paint slot while already in HD mode updates both HD color texture and material mask in place
    const subUploadsBefore = viewerMock.texSubImage3dCalls.length;
    carRenderer.setPaintSlot(2);
    expect(viewerMock.texSubImage3dCalls.length).toBeGreaterThanOrEqual(subUploadsBefore + 2);

    carRenderer.dispose();
    expect(carRenderer.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(viewerMock.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(viewerMock.doubleDeletes).toEqual([]);

    const lostMock = createPaintMockGl({ maxSamples: 4 });
    const lostDrive = new DriveRenderer(lostMock.gl, { initialMode: 'hd' });
    lostDrive.setTrack(dayTrack);
    lostDrive.setCar(carModel);
    lostDrive.render(camera, pose, 0.5, 1280, 720, {
      paintClearcoat: true,
      reflectionMode: 'cubemap',
    });
    lostDrive.invalidateOnContextLost();
    expect(lostDrive.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
  });
});

describe.skipIf(!HAS_REAL_VOL)(
  'Real GT2.VOL CDP/CNP paintMasks & RG8 material mask verification (M13.3)',
  () => {
    let fileHandle: FileHandle;
    let cachedSource: CachedByteSource;
    let reader: VolReader;

    beforeAll(async () => {
      fileHandle = await open(REAL_VOL_PATH, 'r');
      const stats = await fileHandle.stat();
      cachedSource = new CachedByteSource(new NodeFileByteSource(fileHandle, stats.size));
      reader = new VolReader();
      await reader.open(cachedSource, { lastModified: stats.mtimeMs });
    });

    afterAll(async () => {
      reader?.close();
      if (fileHandle !== undefined) {
        await fileHandle.close();
      }
    });

    it('confirms forward bit-to-CLUT-index paintMasks and matte/rim separation across real .cdp archives', async () => {
      const cdpEntries = reader
        .getAllEntries()
        .filter((e) => e.kind === 'file' && e.path.toLowerCase().endsWith('.cdp.gz'))
        .sort((a, b) => a.path.localeCompare(b.path));

      expect(cdpEntries.length).toBe(1110);

      let fwdVaryAndBit = 0;
      let fwdVaryNoBit = 0;
      let revVaryAndBit = 0;
      let palette0PaintBits = 0;
      let sampledPaintPixels = 0;
      let sampledMattePixels = 0;

      // Sample every 10th car (~111 authentic .cdp archives) for fast deterministic CI/local verification.
      for (let i = 0; i < cdpEntries.length; i += 10) {
        const entry = cdpEntries[i]!;
        const cdp = parseCdp(
          await gunzip(await cachedSource.read(entry.address, entry.address + entry.size)),
        );
        const s0 = cdp.colorSlots[0]!;
        palette0PaintBits += s0.paintMasks[0] ?? 0;

        if (cdp.colorCount > 1) {
          for (let p = 0; p < CDP_PALETTES_PER_COLOR; p += 1) {
            for (let c = 0; c < CDP_COLORS_PER_PALETTE; c += 1) {
              const baseW = s0.palettes[p]![c]!;
              let varies = false;
              for (let s = 1; s < cdp.colorCount; s += 1) {
                if (cdp.colorSlots[s]!.palettes[p]![c] !== baseW) {
                  varies = true;
                  break;
                }
              }
              if (varies) {
                if (decodeCdpPaintMaskBit(s0, p, c)) fwdVaryAndBit += 1;
                else fwdVaryNoBit += 1;
                if (decodeCdpPaintMaskBit(s0, p, 15 - c)) revVaryAndBit += 1;
              }
            }
          }
        }

        if (i < 50) {
          const rg8 = prepareHdCarMaterialMaskData(cdp, 0);
          for (let k = 0; k < rg8.length; k += 2) {
            const coat = rg8[k] ?? 0;
            if (coat === HD_CAR_MASK_CLEARCOAT_PAINT) sampledPaintPixels += 1;
            else if (coat === HD_CAR_MASK_CLEARCOAT_MATTE) sampledMattePixels += 1;
          }
        }
      }

      // Stock alloy rim palette 0 never carries paint mask bits
      expect(palette0PaintBits).toBe(0);
      // Forward bit order matches > 95% of multi-color paint variations and decisively beats reversed bit order
      const fwdRatio = fwdVaryAndBit / Math.max(1, fwdVaryAndBit + fwdVaryNoBit);
      expect(fwdRatio).toBeGreaterThan(0.95);
      expect(fwdVaryAndBit).toBeGreaterThan(revVaryAndBit * 1.5);
      // Real cars yield both glossy painted bodywork texels and matte non-paint texels
      expect(sampledPaintPixels).toBeGreaterThan(0);
      expect(sampledMattePixels).toBeGreaterThan(0);
    }, 30_000);
  },
);
