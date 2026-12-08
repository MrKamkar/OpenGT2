import { existsSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AssetRepository,
  type AssetRepositoryWorkerBackend,
} from '../../src/assets';
import { InputManager } from '../../src/core/input';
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
import { type CarCatalogEntry } from '../../src/formats/gtdb';
import { gunzip } from '../../src/formats/gzip';
import { buildTrackModel, parseTro, parseTrp } from '../../src/formats/track';
import { type VolEntry, VolReader } from '../../src/formats/vol';
import {
  type ByteSource,
  CachedByteSource,
  SlicedByteSource,
  validateByteRange,
} from '../../src/io';
import {
  CarRenderer,
  CarViewerSession,
  ChaseCamera,
  DriveRenderer,
  DriveSession,
  EMPTY_GPU_RESOURCE_COUNTS,
  GL_RG,
  GL_RG8,
  GL_TEXTURE_CUBE_MAP,
  GL_TEXTURE_CUBE_MAP_POSITIVE_X,
  GlContext,
  HD_CAR_FRAGMENT_SHADER,
  HD_CAR_MASK_EMISSIVE_LIT,
  HD_CAR_MASK_EMISSIVE_NONE,
  HD_TRACK_FRAGMENT_SHADER,
  MAX_TRACK_HEADLIGHT_CARS,
  OrbitCamera,
  type WebGL2DriveRendererContext,
  analyzeTrackEnvironment,
  computeBrakeLightIntensity,
  createTrackHeadlightSlotsScratch,
  decodeCdpIlluminationMaskBit,
  fillTrackHeadlightSlotFromPose,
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

interface LightsMockGl {
  readonly gl: WebGL2DriveRendererContext;
  readonly canvas: {
    width: number;
    height: number;
    clientWidth: number;
    clientHeight: number;
    getContext(): unknown;
    addEventListener(type: string, listener: (ev: unknown) => void): void;
    removeEventListener(type: string, listener: (ev: unknown) => void): void;
  };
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

function createLightsMockGl(options: { readonly maxSamples?: number } = {}): LightsMockGl {
  const maxSamples = options.maxSamples ?? 4;
  let nextId = 1;
  let createProgramCount = 0;

  const livePrograms = new Set<object>();
  const liveVaos = new Set<object>();
  const liveBuffers = new Set<object>();
  const liveTextures = new Set<object>();
  const liveFramebuffers = new Set<object>();
  const liveRenderbuffers = new Set<object>();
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
    activeTexture: () => undefined,
    bindTexture: () => undefined,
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
    texImage3D: () => undefined,
    texSubImage3D: () => undefined,
    generateMipmap: () => undefined,

    createFramebuffer: () => {
      const f = { id: nextId++ };
      liveFramebuffers.add(f);
      return f;
    },
    deleteFramebuffer: (f: unknown) => trackDelete(liveFramebuffers, 'fbo', f),
    bindFramebuffer: () => undefined,
    framebufferTexture2D: () => undefined,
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
    isContextLost: () => false,
  };

  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const canvas = {
    width: 800,
    height: 600,
    clientWidth: 800,
    clientHeight: 600,
    getContext: () => gl,
    addEventListener: (type: string, listener: (ev: unknown) => void) => {
      let set = listeners.get(type);
      if (set === undefined) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: (ev: unknown) => void) => {
      listeners.get(type)?.delete(listener);
    },
  };

  return {
    gl: gl as unknown as WebGL2DriveRendererContext,
    canvas,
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
      uniforms.length = 0;
    },
  };
}

function buildLitSyntheticCar(variant: 'day' | 'night') {
  const verts: readonly (readonly [number, number, number, number])[] = [
    [-2048, 0, -4096, 0],
    [2048, 0, -4096, 0],
    [2048, 2048, 4096, 0],
    [-2048, 2048, 4096, 0],
  ];
  const norms: readonly (readonly [number, number, number])[] = [
    [0, 500, 0],
    [0, 0, -500],
    [0, 0, 500],
    [0, 500, 0],
  ];
  const cdo = parseCdo(
    buildSyntheticCdo({
      lods: [
        {
          maxDistance: 5,
          vertices: verts,
          normals: norms,
          uvTriangles: [
            // Front headlight (palette 12 = 0x00C0)
            {
              vertices: [0, 1, 2, 0],
              normals: [1, 1, 1, 0],
              faceType: CDO_FACE_TYPE_UV_TRI,
              paletteRaw: 0x00c0,
              uvs: [
                [0, 0],
                [16, 0],
                [8, 16],
                [0, 0],
              ],
            },
            // Rear brake/taillight overlay (palette 14 = 0x00C2, renderFlags 0x0C)
            {
              vertices: [2, 3, 0, 0],
              normals: [2, 2, 2, 0],
              faceType: CDO_FACE_TYPE_UV_TRI,
              renderFlags: 12,
              paletteRaw: 0x00c2,
              uvs: [
                [16, 0],
                [32, 0],
                [24, 16],
                [0, 0],
              ],
            },
          ],
        },
        { maxDistance: 15, vertices: verts, normals: norms },
        { maxDistance: 300, vertices: verts, normals: norms },
      ],
    }),
  );

  const palettes: number[][] = [];
  for (let p = 0; p < CDP_PALETTES_PER_COLOR; p += 1) {
    const pal = new Array<number>(CDP_COLORS_PER_PALETTE).fill(0x2108);
    pal[0] = 0x0000;
    if (p === 12) {
      // Headlight lamp entries
      pal[3] = variant === 'night' ? 0x7fff : 0x4210;
    } else if (p === 14) {
      // Rear brake/taillight housing & lens
      pal[2] = 0x1084; // dark bezel (opaque in p14)
      pal[5] = variant === 'night' ? 0x001a : 0x000b; // red taillight lens
    } else if (p === 15) {
      // Active brake-light swap palette: housing transparent (0x0000), lens bright red (0x001f)
      pal.fill(0x0000);
      pal[5] = 0x001f;
    } else if (p === 1) {
      // LOD2 unified atlas
      pal[4] = variant === 'night' ? 0x7fff : 0x2108;
      pal[5] = 0x001f;
    }
    palettes.push(pal);
  }

  const illum = new Array<number>(CDP_PALETTES_PER_COLOR).fill(0);
  illum[15] = 1 << 5; // Brake lens bit active in both day & night
  if (variant === 'night') {
    illum[12] = 1 << 3; // Headlights lit at night
    illum[14] = 1 << 5; // Taillights lit at night
    illum[1] = (1 << 4) | (1 << 5); // LOD2 front & rear lamps lit at night
  }

  const paint = new Array<number>(CDP_PALETTES_PER_COLOR).fill(0);
  paint[2] = 0x00fe;

  const pixels = new Uint8Array(CDP_WIDTH * CDP_HEIGHT);
  pixels[0] = 3; // headlight pixel (palette 12)
  pixels[1] = 5; // brake/taillight lens pixel (palette 14 / 15)
  pixels[2] = 2; // brake housing bezel (opaque in p14, transparent in p15)
  pixels[3] = 4; // LOD2 headlight pixel (palette 1)

  const cdp = parseCdp(
    buildSyntheticCdp({
      colorCount: 1,
      slots: [
        {
          palettes,
          illuminationMasks: illum,
          paintMasks: paint,
        },
      ],
      pixels,
    }),
  );
  return buildCarModel(cdo, { texture: cdp, variant });
}

function buildTrackWithPalette(kind: 'day' | 'night' | 'sunset', includeCollision = true) {
  const colorRgb: readonly [number, number, number] =
    kind === 'night' ? [48, 48, 52] : kind === 'sunset' ? [80, 62, 38] : [88, 92, 96];
  const clutWord =
    kind === 'night'
      ? 12 | (12 << 5) | (13 << 10)
      : kind === 'sunset'
        ? 24 | (18 << 5) | (12 << 10)
        : 24 | (24 << 5) | (24 << 10);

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

  // Large flat ground quad for collision & DriveSession spawning
  const seg: SyntheticSegmentSpec = {
    prevSegment: 0,
    nextSegment: 0,
    centerRaw: [0, 0, 0],
    subMesh0: {
      localVertices: [
        [-2048, -2048, 0],
        [2048, -2048, 0],
        [2048, 2048, 0],
        [-2048, 2048, 0],
      ],
      polygons: [
        {
          listIndex: 6,
          vertices: [0, 1, 2, 3],
          uvIndex: 0,
          colors: [{ r: colorRgb[0], g: colorRgb[1], b: colorRgb[2] }],
          surfaceCode: 0,
        },
      ],
    },
    subMesh1: { localVertices: [], polygons: [] },
  };

  const tro = parseTro(
    buildSyntheticTro({
      trackLengthRaw: 65536 * 120,
      segments: [seg],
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
  return buildTrackModel(tro, trp, { includeCollision });
}

function makeTestCatalogEntry(carId: number): CarCatalogEntry {
  return {
    carId,
    carIdHex: `0x${carId.toString(16).padStart(8, '0')}`,
    name: {
      displayName: `Test Car #${String(carId)}`,
      firstPart: 'Test',
      secondPart: `Car #${String(carId)}`,
      isFallback: false,
    },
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

describe('HD Car Lights, Night Variants & Asphalt Headlight Cones (M13.4)', () => {
  it('decodes forward illuminationMasks bits into RG8 channel G and maps brake-light intensity cleanly', () => {
    const dayCar = buildLitSyntheticCar('day');
    const nightCar = buildLitSyntheticCar('night');

    expect(decodeCdpIlluminationMaskBit(nightCar.texture!.source.colorSlots[0]!, 12, 3)).toBe(true);
    expect(decodeCdpIlluminationMaskBit(nightCar.texture!.source.colorSlots[0]!, 12, 12)).toBe(false);
    expect(decodeCdpIlluminationMaskBit(dayCar.texture!.source.colorSlots[0]!, 12, 3)).toBe(false);
    expect(decodeCdpIlluminationMaskBit(dayCar.texture!.source.colorSlots[0]!, 15, 5)).toBe(true);
    expect(decodeCdpIlluminationMaskBit(nightCar.texture!.source.colorSlots[0]!, 14, 5)).toBe(true);

    const dayMasks = prepareHdCarMaterialMaskData(dayCar.texture!.source, 0);
    const nightMasks = prepareHdCarMaterialMaskData(nightCar.texture!.source, 0);
    const layerStride = CDP_WIDTH * CDP_HEIGHT * 2;

    // Layer 12 pixel 0 (index 3): lit in night (.cnp), dark in day (.cdp)
    expect(dayMasks[12 * layerStride + 0 * 2 + 1]).toBe(HD_CAR_MASK_EMISSIVE_NONE);
    expect(nightMasks[12 * layerStride + 0 * 2 + 1]).toBe(HD_CAR_MASK_EMISSIVE_LIT);

    // Layer 15 pixel 1 (index 5): brake lens lit in both day & night
    expect(dayMasks[15 * layerStride + 1 * 2 + 1]).toBe(HD_CAR_MASK_EMISSIVE_LIT);
    expect(nightMasks[15 * layerStride + 1 * 2 + 1]).toBe(HD_CAR_MASK_EMISSIVE_LIT);

    // Layer 15 pixel 2 (index 2): bezel housing stays non-emissive
    expect(dayMasks[15 * layerStride + 2 * 2 + 1]).toBe(HD_CAR_MASK_EMISSIVE_NONE);

    // Layer 14 pixel 1 (index 5): running taillight lit at night, off in day
    expect(dayMasks[14 * layerStride + 1 * 2 + 1]).toBe(HD_CAR_MASK_EMISSIVE_NONE);
    expect(nightMasks[14 * layerStride + 1 * 2 + 1]).toBe(HD_CAR_MASK_EMISSIVE_LIT);

    // computeBrakeLightIntensity: foot brake, handbrake, reverse suppression, grid launch lock
    expect(computeBrakeLightIntensity(0, 0, 1, false)).toBe(0);
    expect(computeBrakeLightIntensity(0.75, 0, 2, false)).toBeCloseTo(0.75, 4);
    expect(computeBrakeLightIntensity(0, 1, 2, false)).toBeCloseTo(0.65, 4);
    expect(computeBrakeLightIntensity(1, 0, -1, false)).toBe(0); // reverse suppresses foot brake light
    expect(computeBrakeLightIntensity(0, 0.9, -1, false)).toBeCloseTo(0.65, 4); // handbrake still lights
    expect(computeBrakeLightIntensity(1, 1, 1, true)).toBeCloseTo(0.9, 4); // standing start grid hold
    expect(computeBrakeLightIntensity(Number.NaN, -1, 1, false)).toBe(0);
  });

  it('classifies night vs. day vs. sunset tracks purely from authentic .tro/.trp data and falls back gracefully when .cno is missing', async () => {
    const dayEnv = analyzeTrackEnvironment(buildTrackWithPalette('day'));
    const sunsetEnv = analyzeTrackEnvironment(buildTrackWithPalette('sunset'));
    const nightEnv = analyzeTrackEnvironment(buildTrackWithPalette('night'));

    expect(dayEnv.isNight).toBe(false);
    expect(sunsetEnv.isNight).toBe(false);
    expect(nightEnv.isNight).toBe(true);
    expect(nightEnv.effectiveSceneLum).toBeLessThan(0.2);

    // AssetRepository.getCarModelWithFallback:
    // Car 'a1000' has both day & night; car 'b2000' has day only (.cno/.cnp missing).
    const entries: VolEntry[] = [
      { path: 'carobj/a1000.cdo.gz', kind: 'file', address: 2048, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/a1000.cdp.gz', kind: 'file', address: 4096, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/a1000.cno.gz', kind: 'file', address: 6144, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/a1000.cnp.gz', kind: 'file', address: 8192, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/b2000.cdo.gz', kind: 'file', address: 10240, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/b2000.cdp.gz', kind: 'file', address: 12288, size: 100, unixTime: 0, isGzip: true },
    ];
    const loadCarResources = vi.fn(async (params: { variant: 'day' | 'night' }) => ({
      carModel: buildLitSyntheticCar(params.variant),
    }));
    const backend: AssetRepositoryWorkerBackend = {
      list: async () => entries,
      read: async () => new Uint8Array(0),
      readDecompressed: async () => new Uint8Array(0),
      loadCarResources,
    };
    const repo = new AssetRepository({
      volInfo: { fingerprint: 'fp_fallback', fileCount: 6, entryCount: 7, warnings: [], variant: 'unknown' },
      entries,
      backend,
    });

    const nightRes = await repo.getCarModelWithFallback('a1000', 'night');
    expect(nightRes.resolvedVariant).toBe('night');
    expect(nightRes.carModel.texture?.variant).toBe('night');

    const fallbackRes = await repo.getCarModelWithFallback('b2000', 'night');
    expect(fallbackRes.resolvedVariant).toBe('day');
    expect(fallbackRes.carModel.texture?.variant).toBe('day');
    expect(loadCarResources).toHaveBeenCalledTimes(2);
  });

  it('routes CarViewerSession Day/Night toggle and Brake Lights Preview cleanly with 0 shader recompiles and 0 GPU leaks', async () => {
    const mock = createLightsMockGl({ maxSamples: 4 });
    invalidateGlCapabilityCache(mock.gl);
    const glContext = new GlContext(mock.canvas as unknown as HTMLCanvasElement, {
      getDevicePixelRatio: () => 1,
      createResizeObserver: () => ({ observe: () => {}, disconnect: () => {} }),
    });
    const entries: VolEntry[] = [
      { path: 'carobj/a1000.cdo.gz', kind: 'file', address: 2048, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/a1000.cdp.gz', kind: 'file', address: 4096, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/a1000.cno.gz', kind: 'file', address: 6144, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/a1000.cnp.gz', kind: 'file', address: 8192, size: 100, unixTime: 0, isGzip: true },
    ];
    const repo = new AssetRepository({
      volInfo: { fingerprint: 'fp_cv_night', fileCount: 4, entryCount: 5, warnings: [], variant: 'unknown' },
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: async (params) => ({ carModel: buildLitSyntheticCar(params.variant) }),
      },
    });
    const input = new InputManager({ initialContext: 'viewer' });
    const session = new CarViewerSession({
      glContext,
      gl: mock.gl,
      inputManager: input,
      assetRepository: repo,
      raf: { request: () => 1, cancel: () => {} },
    });

    session.start();
    const loadedDay = await session.loadCar('a1000', 'day');
    expect(loadedDay).not.toBeNull();
    session.renderCurrentFrame();
    expect(session.getSnapshot().timeOfDay).toBe('day');
    expect(session.getSnapshot().brakeLightsPreview).toBe(false);

    const programsAfterDay = mock.getCreateProgramCount();
    mock.clearEvents();

    // Switch to Night (.cno/.cnp) and enable Brake Lights Preview
    await session.loadCar('a1000', 'night');
    session.setBrakeLightsPreview(true);
    session.renderCurrentFrame();

    expect(session.getSnapshot().timeOfDay).toBe('night');
    expect(session.getSnapshot().brakeLightsPreview).toBe(true);
    expect(mock.getCreateProgramCount()).toBe(programsAfterDay);

    const lastUniform = (name: string) => {
      for (let i = mock.uniforms.length - 1; i >= 0; i -= 1) {
        if (mock.uniforms[i]!.name === name) return mock.uniforms[i]!.values;
      }
      return undefined;
    };
    expect(lastUniform('u_dynamicLightsEnabled')).toEqual([1]);
    expect(lastUniform('u_nightLightsEnabled')).toEqual([1]);
    expect(lastUniform('u_brakeIntensity')).toEqual([1]);

    // Switching to PS1 mode leaves PS1 pipeline untouched (no HD light uniforms written)
    mock.clearEvents();
    session.setRenderMode('ps1');
    session.renderCurrentFrame();
    expect(mock.uniforms.some((u) => u.name === 'u_brakeIntensity')).toBe(false);

    session.dispose();
    expect(mock.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mock.doubleDeletes).toEqual([]);
  });

  it('auto-selects .cno/.cnp on night tracks in DriveSession and routes live player brake lights without leaks', async () => {
    const mock = createLightsMockGl({ maxSamples: 4 });
    invalidateGlCapabilityCache(mock.gl);
    const glContext = new GlContext(mock.canvas as unknown as HTMLCanvasElement, {
      getDevicePixelRatio: () => 1,
      createResizeObserver: () => ({ observe: () => {}, disconnect: () => {} }),
    });

    const nightTrack = buildTrackWithPalette('night', true);
    const dayTrack = buildTrackWithPalette('day', true);
    const loadedVariants: string[] = [];

    const entries: VolEntry[] = [
      { path: 'carobj/a1000.cdo.gz', kind: 'file', address: 2048, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/a1000.cdp.gz', kind: 'file', address: 4096, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/a1000.cno.gz', kind: 'file', address: 6144, size: 100, unixTime: 0, isGzip: true },
      { path: 'carobj/a1000.cnp.gz', kind: 'file', address: 8192, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/syn_night_trk.tro.gz', kind: 'file', address: 10240, size: 100, unixTime: 0, isGzip: true },
      { path: 'crsobj/syn_day_trk.tro.gz', kind: 'file', address: 12288, size: 100, unixTime: 0, isGzip: true },
    ];

    const repo = new AssetRepository({
      volInfo: { fingerprint: 'fp_drive_night', fileCount: 6, entryCount: 7, warnings: [], variant: 'unknown' },
      entries,
      backend: {
        list: async () => entries,
        read: async () => new Uint8Array(0),
        readDecompressed: async () => new Uint8Array(0),
        loadCarResources: async (params) => {
          loadedVariants.push(params.variant);
          return { carModel: buildLitSyntheticCar(params.variant) };
        },
        loadTrackResources: async (params) => ({
          trackModel: params.troPath.includes('syn_night_trk') ? nightTrack : dayTrack,
        }),
      },
    });

    const input = new InputManager({ initialContext: 'race' });
    const session = new DriveSession({
      glContext,
      gl: mock.gl,
      inputManager: input,
      assetRepository: repo,
      gamepadProvider: () => [],
      raf: { request: () => 1, cancel: () => {} },
    });

    session.start();
    const okNight = await session.loadSession({
      carEntry: makeTestCatalogEntry(10),
      bodyCode: 'a1000',
      trackStem: 'syn_night_trk',
    });
    expect(okNight).toBe(true);
    expect(session.getSnapshot().isNightTrack).toBe(true);
    expect(session.getSnapshot().carVariant).toBe('night');
    expect(loadedVariants).toEqual(['night']);

    // Accelerate forward first so car is moving in Gear 1, then press brake (ArrowDown) -> brake lights illuminate
    input.handleKeyEvent({ type: 'keydown', code: 'ArrowUp', repeat: false });
    for (let i = 0; i < 8; i += 1) {
      session.stepFrame(0.05);
    }
    input.handleKeyEvent({ type: 'keyup', code: 'ArrowUp', repeat: false });
    mock.clearEvents();
    input.handleKeyEvent({ type: 'keydown', code: 'ArrowDown', repeat: false });
    for (let i = 0; i < 4; i += 1) {
      session.stepFrame(0.05);
    }

    const brakeUniforms = mock.uniforms.filter((u) => u.name === 'u_brakeIntensity');
    expect(brakeUniforms.some((u) => (u.values[0] ?? 0) > 0.5)).toBe(true);
    expect(
      mock.uniforms.some((u) => u.name === 'u_headlightConeEnabled' && u.values[0] === 1),
    ).toBe(true);
    expect(
      mock.uniforms.some((u) => u.name === 'u_headlightCount' && (u.values[0] ?? 0) >= 1),
    ).toBe(true);

    // Switch to Day track -> auto-loads 'day' variant and disables night lights & headlight cones
    mock.clearEvents();
    const okDay = await session.loadSession({
      carEntry: makeTestCatalogEntry(10),
      bodyCode: 'a1000',
      trackStem: 'syn_day_trk',
    });
    expect(okDay).toBe(true);
    expect(session.getSnapshot().isNightTrack).toBe(false);
    expect(session.getSnapshot().carVariant).toBe('day');
    expect(loadedVariants).toEqual(['night', 'day']);
    expect(
      mock.uniforms.some((u) => u.name === 'u_headlightConeEnabled' && u.values[0] === 0),
    ).toBe(true);

    session.dispose();
    expect(mock.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mock.doubleDeletes).toEqual([]);
  });

  it('gates DriveRenderer per-car brake lights, asphalt headlight cone budget (<=3), cubemap exclusion, and PS1 invariance', () => {
    expect(HD_CAR_FRAGMENT_SHADER).toContain('u_brakeIntensity');
    expect(HD_CAR_FRAGMENT_SHADER).toContain('u_nightLightsEnabled');
    expect(HD_CAR_FRAGMENT_SHADER).toContain('u_dynamicLightsEnabled');
    expect(HD_TRACK_FRAGMENT_SHADER).toContain('u_headlightConeEnabled');
    expect(HD_TRACK_FRAGMENT_SHADER).toContain('u_headlightOrigin');

    // Pure headlight slot pose math check
    const slots = createTrackHeadlightSlotsScratch();
    expect(slots.length).toBe(MAX_TRACK_HEADLIGHT_CARS);
    fillTrackHeadlightSlotFromPose(
      { position: { x: 10, y: 0.5, z: -20 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
      1.9,
      0.64,
      48,
      1.0,
      slots[0]!,
    );
    expect(slots[0]!.forwardZ).toBeCloseTo(-1, 4);
    expect(slots[0]!.originY).toBeCloseTo(0.62, 2);

    const mock = createLightsMockGl({ maxSamples: 4 });
    invalidateGlCapabilityCache(mock.gl);
    const renderer = new DriveRenderer(mock.gl, { initialMode: 'hd', msaa: true, maxSamples: 4 });
    const nightTrack = buildTrackWithPalette('night', false);
    const nightCar = buildLitSyntheticCar('night');

    renderer.setTrack(nightTrack);
    renderer.setCar(nightCar, { colorSlotIndex: 0 });
    renderer.setOpponentCars([
      { id: 'ai-0', carModel: nightCar, colorSlotIndex: 0 },
      { id: 'ai-1', carModel: nightCar, colorSlotIndex: 0 },
      { id: 'ai-2', carModel: nightCar, colorSlotIndex: 0 },
    ]);
    renderer.setGhostCar({ carModel: nightCar, colorSlotIndex: 0 });

    const cam = new ChaseCamera();
    const playerPose = { position: { x: 0, y: 0.45, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } };
    cam.snapToPose(playerPose);

    const opponents = [
      {
        id: 'ai-0',
        pose: { position: { x: 2, y: 0.45, z: -12 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
        comHeightMeters: 0.45,
        brakeIntensity: 0.9,
      },
      {
        id: 'ai-1',
        pose: { position: { x: -2, y: 0.45, z: -28 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
        comHeightMeters: 0.45,
        brakeIntensity: 0.0,
      },
      {
        id: 'ai-2',
        pose: { position: { x: 4, y: 0.45, z: -90 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
        comHeightMeters: 0.45,
        brakeIntensity: 0.5,
      },
    ];

    // Warm up programs once
    renderer.render(cam, playerPose, 0.45, 800, 600, {
      dynamicLights: true,
      nightLightsEnabled: true,
      brakeIntensity: 0.8,
      headlightProjection: true,
      reflectionMode: 'cubemap',
      opponents,
      ghost: { pose: playerPose, comHeightMeters: 0.45 },
    });
    const programsAfterWarmup = mock.getCreateProgramCount();
    mock.clearEvents();

    // Render again: check per-car brake values, cubemap pass cone disable, and main pass cone cap (<= 3)
    renderer.render(cam, playerPose, 0.45, 800, 600, {
      dynamicLights: true,
      nightLightsEnabled: true,
      brakeIntensity: 0.8,
      headlightProjection: true,
      reflectionMode: 'cubemap',
      opponents,
      ghost: { pose: playerPose, comHeightMeters: 0.45 },
    });
    expect(mock.getCreateProgramCount()).toBe(programsAfterWarmup);

    // Cubemap pass sets u_headlightConeEnabled = 0; main pass sets u_headlightConeEnabled = 1 with count === 3 (player + 2 nearest within 75 m)
    const coneEnabled = mock.uniforms
      .filter((u) => u.name === 'u_headlightConeEnabled')
      .map((u) => u.values[0]);
    expect(coneEnabled).toEqual([0, 1]);

    const coneCounts = mock.uniforms
      .filter((u) => u.name === 'u_headlightCount')
      .map((u) => u.values[0]);
    expect(coneCounts).toEqual([0, 3]);

    // Player (0.8), AI-0 (0.9), AI-1 (0), AI-2 (0.5), Ghost (0) brake intensities routed independently
    const brakes = mock.uniforms
      .filter((u) => u.name === 'u_brakeIntensity')
      .map((u) => u.values[0]);
    expect(brakes).toContain(0.8);
    expect(brakes).toContain(0.9);
    expect(brakes).toContain(0.5);
    expect(brakes).toContain(0);

    // Toggle headlightProjection off -> 0 shader recompiles, cones disabled
    mock.clearEvents();
    renderer.render(cam, playerPose, 0.45, 800, 600, {
      dynamicLights: true,
      nightLightsEnabled: true,
      brakeIntensity: 0.25,
      headlightProjection: false,
      reflectionMode: 'gradient',
    });
    expect(mock.getCreateProgramCount()).toBe(programsAfterWarmup);
    expect(
      mock.uniforms.find((u) => u.name === 'u_headlightConeEnabled')?.values[0],
    ).toBe(0);

    // PS1 mode untouched: zero HD light or headlight uniforms emitted
    mock.clearEvents();
    renderer.setMode('ps1');
    renderer.render(cam, playerPose, 0.45, 800, 600, {
      dynamicLights: true,
      nightLightsEnabled: true,
      brakeIntensity: 1,
      headlightProjection: true,
    });
    expect(mock.uniforms.some((u) => u.name === 'u_brakeIntensity')).toBe(false);
    expect(mock.uniforms.some((u) => u.name === 'u_headlightConeEnabled')).toBe(false);

    // Verify zero leaks on context lost and on full dispose
    const carRenderer = new CarRenderer(mock.gl, { initialMode: 'hd' });
    carRenderer.setCar(nightCar, { colorSlotIndex: 0 });
    carRenderer.render(new OrbitCamera(), 640, 480, {
      hd: {
        dynamicLights: true,
        nightLightsEnabled: true,
        brakeIntensity: 1,
      },
    });
    carRenderer.dispose();

    renderer.invalidateOnContextLost();
    expect(renderer.getResourceCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);

    // Also test direct dispose on a fresh renderer
    const mock2 = createLightsMockGl({ maxSamples: 4 });
    invalidateGlCapabilityCache(mock2.gl);
    const renderer2 = new DriveRenderer(mock2.gl, { initialMode: 'hd' });
    renderer2.setTrack(nightTrack);
    renderer2.setCar(nightCar, { colorSlotIndex: 0 });
    renderer2.render(cam, playerPose, 0.45, 800, 600, {
      dynamicLights: true,
      nightLightsEnabled: true,
      brakeIntensity: 1,
      headlightProjection: true,
      reflectionMode: 'cubemap',
    });
    renderer2.dispose();
    expect(mock2.getLiveCounts()).toEqual(EMPTY_GPU_RESOURCE_COUNTS);
    expect(mock2.doubleDeletes).toEqual([]);
  });
});

describe.skipIf(!HAS_REAL_VOL)(
  'Real GT2.VOL .cdp/.cnp illuminationMasks, palette 14->15 brake swap & night-track E3 verification (M13.4)',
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
    }, 30_000);

    afterAll(async () => {
      reader?.close();
      if (fileHandle !== undefined) {
        await fileHandle.close();
      }
    });

    it(
      'confirms E3 forward illuminationMasks bit order, palette 14->15 brake-light swap, and bimodal night-track classification',
      async () => {
        const entries = reader.getAllEntries();
        const cdpEntries = entries
          .filter((e) => e.kind === 'file' && /^carobj\/[^/]+\.cdp\.gz$/i.test(e.path))
          .sort((a, b) => a.path.localeCompare(b.path));
        const entryByPath = new Map(entries.map((e) => [e.path.toLowerCase(), e]));

        const readDecompressed = async (entry: VolEntry): Promise<Uint8Array> =>
          gunzip(await cachedSource.read(entry.address, entry.address + entry.size));

        let fwdMatchBright = 0;
        let fwdMissBright = 0;
        let revMatchBright = 0;
        let revMissBright = 0;
        let p15Populated = 0;
        let p15BrighterThanP14 = 0;
        let p12NightIllum = 0;
        let p1NightIllum = 0;
        let p15DirectPolyRefs = 0;
        let sampledCars = 0;

        // Deterministic stride sample across all 1,110 real car pairs (~140 cars)
        for (let idx = 0; idx < cdpEntries.length; idx += 8) {
          const dayEntry = cdpEntries[idx]!;
          const nightEntry = entryByPath.get(dayEntry.path.replace(/\.cdp\.gz$/i, '.cnp.gz').toLowerCase());
          const cdoEntry = entryByPath.get(dayEntry.path.replace(/\.cdp\.gz$/i, '.cdo.gz').toLowerCase());
          if (nightEntry === undefined || cdoEntry === undefined) {
            continue;
          }

          const dayCdp = parseCdp(await readDecompressed(dayEntry));
          const nightCdp = parseCdp(await readDecompressed(nightEntry));
          const cdo = parseCdo(await readDecompressed(cdoEntry));
          sampledCars += 1;

          const sDay = dayCdp.colorSlots[0]!;
          const sNight = nightCdp.colorSlots[0]!;

          if ((sNight.illuminationMasks[12] ?? 0) !== 0) p12NightIllum += 1;
          if ((sNight.illuminationMasks[1] ?? 0) !== 0) p1NightIllum += 1;

          let p15LumSum = 0;
          let p14LumSum = 0;
          let p15LitEntries = 0;

          for (let p = 0; p < 16; p += 1) {
            const dPal = sDay.palettes[p]!;
            const nPal = sNight.palettes[p]!;
            for (let c = 0; c < 16; c += 1) {
              const wd = dPal[c]!;
              const wn = nPal[c]!;
              const ld =
                wd === 0 || wd === 0xffff
                  ? 0
                  : ((wd & 31) * 0.299 + ((wd >>> 5) & 31) * 0.587 + ((wd >>> 10) & 31) * 0.114) / 31;
              const ln =
                wn === 0 || wn === 0xffff
                  ? 0
                  : ((wn & 31) * 0.299 + ((wn >>> 5) & 31) * 0.587 + ((wn >>> 10) & 31) * 0.114) / 31;

              if (ln > ld + 0.15) {
                const fwd = decodeCdpIlluminationMaskBit(sNight, p, c);
                const rev = decodeCdpIlluminationMaskBit(sNight, p, 15 - c);
                if (fwd) fwdMatchBright += 1;
                else fwdMissBright += 1;
                if (rev) revMatchBright += 1;
                else revMissBright += 1;
              }

              if (p === 15 && decodeCdpIlluminationMaskBit(sDay, 15, c) && wd !== 0 && wd !== 0xffff) {
                const w14 = sDay.palettes[14]![c]!;
                const l14 =
                  w14 === 0 || w14 === 0xffff
                    ? 0
                    : ((w14 & 31) * 0.299 + ((w14 >>> 5) & 31) * 0.587 + ((w14 >>> 10) & 31) * 0.114) / 31;
                p15LumSum += ld;
                p14LumSum += l14;
                p15LitEntries += 1;
              }
            }
          }

          if (p15LitEntries > 0) {
            p15Populated += 1;
            if (p15LumSum > p14LumSum) p15BrighterThanP14 += 1;
          }

          for (const lod of cdo.lods) {
            for (const tri of lod.polygons.uvTriangles) {
              if (((tri.paletteRaw >>> 4) + (tri.paletteRaw & 0x3f)) === 15) p15DirectPolyRefs += 1;
            }
            for (const quad of lod.polygons.uvQuads) {
              if (((quad.paletteRaw >>> 4) + (quad.paletteRaw & 0x3f)) === 15) p15DirectPolyRefs += 1;
            }
          }
        }

        expect(sampledCars).toBeGreaterThanOrEqual(130);
        const fwdAcc = fwdMatchBright / Math.max(1, fwdMatchBright + fwdMissBright);
        const revAcc = revMatchBright / Math.max(1, revMatchBright + revMissBright);
        expect(fwdAcc).toBeGreaterThan(0.93);
        expect(fwdAcc).toBeGreaterThan(revAcc + 0.3);
        expect(p15DirectPolyRefs).toBe(0);
        expect(p15Populated / sampledCars).toBeGreaterThan(0.95);
        expect(p15BrighterThanP14 / Math.max(1, p15Populated)).toBeGreaterThan(0.95);
        expect(p12NightIllum / sampledCars).toBeGreaterThan(0.95);
        expect(p1NightIllum / sampledCars).toBeGreaterThan(0.95);

        // Verify bimodal night-track classification across all 126 .tro/.trp tracks
        const troEntries = entries
          .filter((e) => e.kind === 'file' && /^crsobj\/[^/]+\.tro\.gz$/i.test(e.path))
          .sort((a, b) => a.path.localeCompare(b.path));
        let nightCount = 0;
        let maxNightLum = 0;
        let minDayLum = 1;

        for (const te of troEntries) {
          const trpEntry = entryByPath.get(te.path.replace(/\.tro\.gz$/i, '.trp.gz').toLowerCase());
          if (trpEntry === undefined) continue;
          const tro = parseTro(await readDecompressed(te));
          const trp = parseTrp(await readDecompressed(trpEntry));
          const model = buildTrackModel(tro, trp, { includeCollision: false });
          const env = analyzeTrackEnvironment(model);
          if (env.isNight) {
            nightCount += 1;
            if (env.effectiveSceneLum > maxNightLum) maxNightLum = env.effectiveSceneLum;
          } else {
            if (env.effectiveSceneLum < minDayLum) minDayLum = env.effectiveSceneLum;
          }
        }

        expect(troEntries.length).toBe(126);
        expect(nightCount).toBe(9);
        expect(maxNightLum).toBeLessThan(0.2);
        expect(minDayLum).toBeGreaterThan(0.205);
      },
      120_000,
    );
  },
);
