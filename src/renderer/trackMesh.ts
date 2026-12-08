import { ps1Color15ToRgba } from '../formats/ps1';
import {
  TRP_CLUT_4BPP_COLORS,
  TRP_PAGE_HEIGHT,
  TRP_PAGE_WIDTH_PX_4BPP,
  type TrackCullingMode,
  type TrackMeshPart,
  type TrackModel,
  type TrackRenderLayer,
  type TrackTextureAtlas,
} from '../formats/track';
import {
  GL_MAX_ARRAY_TEXTURE_LAYERS,
  applyTextureAnisotropy,
} from './hdQuality';
import { type WebGL2MeshContext, applyPolygonOffset, clearPolygonOffset } from './mesh';
import type { GpuResourceCounts } from './types';

export const TRACK_MESH_ATTR_POSITION = 0;
export const TRACK_MESH_ATTR_UV = 1;
export const TRACK_MESH_ATTR_COLOR = 2;
export const TRACK_MESH_ATTR_MATERIAL = 3;

export const TRACK_OVERLAY_POLYGON_OFFSET_FACTOR = -1.5;
export const TRACK_OVERLAY_POLYGON_OFFSET_UNITS = -3.0;

const UNSIGNED_INT_BYTE_SIZE = 4;

export interface WebGL2TrackMeshContext extends WebGL2MeshContext {
  readonly UNSIGNED_INT: number;
  readonly R8: number;
  readonly RED: number;
  readonly RGBA8: number;
  readonly RGBA: number;
  readonly TEXTURE_2D: number;
  readonly TEXTURE_2D_ARRAY: number;
  readonly TEXTURE_MIN_FILTER: number;
  readonly TEXTURE_MAG_FILTER: number;
  readonly TEXTURE_WRAP_S: number;
  readonly TEXTURE_WRAP_T: number;
  readonly NEAREST: number;
  readonly LINEAR?: number;
  readonly LINEAR_MIPMAP_LINEAR?: number;
  readonly CLAMP_TO_EDGE: number;
  readonly UNPACK_ALIGNMENT: number;
  readonly MAX_ARRAY_TEXTURE_LAYERS?: number;

  createTexture(): WebGLTexture | null;
  deleteTexture(texture: WebGLTexture | null): void;
  bindTexture(target: number, texture: WebGLTexture | null): void;
  texParameteri(target: number, pname: number, param: number): void;
  texParameterf?(target: number, pname: number, param: number): void;
  generateMipmap?(target: number): void;
  getExtension?(extensionName: string): unknown;
  pixelStorei(pname: number, param: number): void;
  getParameter(pname: number): unknown;
  texImage2D(
    target: number,
    level: number,
    internalformat: number,
    width: number,
    height: number,
    border: number,
    format: number,
    type: number,
    pixels: ArrayBufferView | null,
  ): void;
  texImage3D(
    target: number,
    level: number,
    internalformat: number,
    width: number,
    height: number,
    depth: number,
    border: number,
    format: number,
    type: number,
    srcData: ArrayBufferView | null,
  ): void;
}

export interface TrackSegmentDrawMeta {
  readonly segmentIndex: number;
  readonly ccwIndexStart: number;
  readonly ccwIndexCount: number;
  readonly doubleSidedIndexStart: number;
  readonly doubleSidedIndexCount: number;
  readonly overlayCcwIndexStart: number;
  readonly overlayCcwIndexCount: number;
  readonly overlayDoubleSidedIndexStart: number;
  readonly overlayDoubleSidedIndexCount: number;
  readonly wireCcwIndexStart: number;
  readonly wireCcwIndexCount: number;
  readonly wireDoubleSidedIndexStart: number;
  readonly wireDoubleSidedIndexCount: number;
}

export interface TrackHdTexturePair {
  readonly pageIndex: number;
  readonly paletteIndex: number;
}

export interface TrackMeshBufferData {
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly positionsFloat32: Float32Array;
  readonly uvsUint8: Uint8Array;
  readonly colorsUint8: Uint8Array;
  /** Interleaved `uvec4`: `[pageIndex, paletteIndex, isTextured, hdLayerIndex]`. */
  readonly materialsUint16: Uint16Array;
  readonly hdTexturePairs: readonly TrackHdTexturePair[];
  readonly indicesUint32: Uint32Array;
  readonly wireframeIndicesUint32: Uint32Array;
  readonly segmentDraws: readonly TrackSegmentDrawMeta[];
}

export interface TrackDrawRange {
  readonly indexStart: number;
  readonly indexCount: number;
}

export interface TrackTextureAtlasCpuData {
  readonly pageCount: number;
  readonly paletteCount: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly clutWidth: number;
  readonly hasTextureData: boolean;
  /** Contiguous `256 × 256 × pageCount` `R8` index layers (`0..15`). */
  readonly pageLayersR8: Uint8Array;
  /** Contiguous `16 × paletteCount × 4` `RGBA8` CLUT rows. */
  readonly paletteRgba8: Uint8Array;
}

function appendWireframeEdgesFromTriangles(
  indices: Uint16Array,
  vertexBase: number,
  seenEdges: Set<string>,
  outEdges: number[],
): void {
  for (let i = 0; i < indices.length; i += 3) {
    const a = vertexBase + (indices[i] ?? 0);
    const b = vertexBase + (indices[i + 1] ?? 0);
    const c = vertexBase + (indices[i + 2] ?? 0);
    const pairs: readonly (readonly [number, number])[] = [
      [a, b],
      [b, c],
      [c, a],
    ];
    for (const [u, v] of pairs) {
      const lo = Math.min(u, v);
      const hi = Math.max(u, v);
      const key = `${String(lo)}:${String(hi)}`;
      if (!seenEdges.has(key)) {
        seenEdges.add(key);
        outEdges.push(lo, hi);
      }
    }
  }
}

/**
 * Pure CPU preparation of a single-VAO `TrackModel` mesh (`M8.7`):
 * - packs all primary render vertices into flat typed arrays
 * - groups triangle indices by `cullingMode` (`ccw` region first, `none` double-sided region second),
 *   ordered by `segmentIndex` within each region so contiguous visible segments coalesce into
 *   minimal `gl.drawElements` calls with zero texture rebinds.
 */
export function buildTrackMeshData(track: TrackModel): TrackMeshBufferData {
  const segmentCount = track.segments.length;
  let totalVertices = 0;
  let totalTriangles = 0;

  for (const part of track.render) {
    totalVertices += part.vertexCount;
    totalTriangles += part.triangleCount;
  }

  const positionsFloat32 = new Float32Array(totalVertices * 3);
  const uvsUint8 = new Uint8Array(totalVertices * 2);
  const colorsUint8 = new Uint8Array(totalVertices * 3);
  const materialsUint16 = new Uint16Array(totalVertices * 4);
  const hdTexturePairs: TrackHdTexturePair[] = [];
  const hdPairIndexByKey = new Map<number, number>();

  const partVertexBases = new Uint32Array(track.render.length);
  let vertCursor = 0;
  for (let pi = 0; pi < track.render.length; pi += 1) {
    const part = track.render[pi]!;
    partVertexBases[pi] = vertCursor;

    positionsFloat32.set(part.positions, vertCursor * 3);
    uvsUint8.set(part.uvs, vertCursor * 2);
    colorsUint8.set(part.colors, vertCursor * 3);

    const pageIdx = part.textured && part.texturePageIndex !== null ? part.texturePageIndex : 0;
    const isTextured = part.textured ? 1 : 0;
    for (let vi = 0; vi < part.vertexCount; vi += 1) {
      const palIdx = part.paletteIndices[vi] ?? 0;
      let hdLayerIdx = 0;
      if (isTextured === 1) {
        const pairKey = (pageIdx << 16) | (palIdx & 0xffff);
        const existingLayer = hdPairIndexByKey.get(pairKey);
        if (existingLayer !== undefined) {
          hdLayerIdx = existingLayer;
        } else {
          hdLayerIdx = hdTexturePairs.length;
          hdPairIndexByKey.set(pairKey, hdLayerIdx);
          hdTexturePairs.push({ pageIndex: pageIdx, paletteIndex: palIdx });
        }
      }
      const matBase = (vertCursor + vi) * 4;
      materialsUint16[matBase] = pageIdx;
      materialsUint16[matBase + 1] = palIdx;
      materialsUint16[matBase + 2] = isTextured;
      materialsUint16[matBase + 3] = hdLayerIdx;
    }

    vertCursor += part.vertexCount;
  }

  const baseCcwIndices: number[] = [];
  const baseDoubleSidedIndices: number[] = [];
  const overlayCcwIndices: number[] = [];
  const overlayDoubleSidedIndices: number[] = [];
  const wireCcwIndices: number[] = [];
  const wireDoubleSidedIndices: number[] = [];

  const baseCcwRanges: { start: number; count: number }[] = [];
  const baseDsRanges: { start: number; count: number }[] = [];
  const overlayCcwRanges: { start: number; count: number }[] = [];
  const overlayDsRanges: { start: number; count: number }[] = [];
  const wireCcwRanges: { start: number; count: number }[] = [];
  const wireDsRanges: { start: number; count: number }[] = [];

  const collectSegmentParts = (
    segIndex: number,
    filterMode: TrackCullingMode,
    filterLayer: TrackRenderLayer | 'all',
    triOut: number[],
    wireOut: number[] | null,
  ): {
    readonly triStart: number;
    readonly triCount: number;
    readonly wireStart: number;
    readonly wireCount: number;
  } => {
    const seg = track.segments[segIndex]!;
    const triStart = triOut.length;
    const wireStart = wireOut !== null ? wireOut.length : 0;
    const seenEdges = wireOut !== null ? new Set<string>() : null;
    const partEnd = seg.primaryPartStart + seg.primaryPartCount;

    for (let pi = seg.primaryPartStart; pi < partEnd; pi += 1) {
      const part: TrackMeshPart | undefined = track.render[pi];
      if (part === undefined || part.cullingMode !== filterMode || part.triangleCount === 0) {
        continue;
      }
      const partLayer: TrackRenderLayer = part.renderLayer ?? 'base';
      if (filterLayer !== 'all' && partLayer !== filterLayer) {
        continue;
      }
      const vBase = partVertexBases[pi] ?? 0;
      for (let ii = 0; ii < part.indices.length; ii += 1) {
        triOut.push(vBase + (part.indices[ii] ?? 0));
      }
      if (wireOut !== null && seenEdges !== null) {
        appendWireframeEdgesFromTriangles(part.indices, vBase, seenEdges, wireOut);
      }
    }

    return {
      triStart,
      triCount: triOut.length - triStart,
      wireStart,
      wireCount: wireOut !== null ? wireOut.length - wireStart : 0,
    };
  };

  for (let si = 0; si < segmentCount; si += 1) {
    const baseCcw = collectSegmentParts(si, 'ccw', 'base', baseCcwIndices, null);
    baseCcwRanges.push({ start: baseCcw.triStart, count: baseCcw.triCount });
    const wireCcw = collectSegmentParts(si, 'ccw', 'all', [], wireCcwIndices);
    wireCcwRanges.push({ start: wireCcw.wireStart, count: wireCcw.wireCount });
  }

  for (let si = 0; si < segmentCount; si += 1) {
    const baseDs = collectSegmentParts(si, 'none', 'base', baseDoubleSidedIndices, null);
    baseDsRanges.push({ start: baseDs.triStart, count: baseDs.triCount });
    const wireDs = collectSegmentParts(si, 'none', 'all', [], wireDoubleSidedIndices);
    wireDsRanges.push({ start: wireDs.wireStart, count: wireDs.wireCount });
  }

  for (let si = 0; si < segmentCount; si += 1) {
    const overlayCcw = collectSegmentParts(si, 'ccw', 'overlay', overlayCcwIndices, null);
    overlayCcwRanges.push({ start: overlayCcw.triStart, count: overlayCcw.triCount });
  }

  for (let si = 0; si < segmentCount; si += 1) {
    const overlayDs = collectSegmentParts(si, 'none', 'overlay', overlayDoubleSidedIndices, null);
    overlayDsRanges.push({ start: overlayDs.triStart, count: overlayDs.triCount });
  }

  const baseCcwOffset = 0;
  const baseDsOffset = baseCcwIndices.length;
  const overlayCcwOffset = baseDsOffset + baseDoubleSidedIndices.length;
  const overlayDsOffset = overlayCcwOffset + overlayCcwIndices.length;
  const indicesUint32 = new Uint32Array(
    baseCcwIndices.length +
      baseDoubleSidedIndices.length +
      overlayCcwIndices.length +
      overlayDoubleSidedIndices.length,
  );
  indicesUint32.set(baseCcwIndices, baseCcwOffset);
  indicesUint32.set(baseDoubleSidedIndices, baseDsOffset);
  indicesUint32.set(overlayCcwIndices, overlayCcwOffset);
  indicesUint32.set(overlayDoubleSidedIndices, overlayDsOffset);

  const wireCcwOffset = 0;
  const wireDsOffset = wireCcwIndices.length;
  const wireframeIndicesUint32 = new Uint32Array(
    wireCcwIndices.length + wireDoubleSidedIndices.length,
  );
  wireframeIndicesUint32.set(wireCcwIndices, wireCcwOffset);
  wireframeIndicesUint32.set(wireDoubleSidedIndices, wireDsOffset);

  const segmentDraws: TrackSegmentDrawMeta[] = [];
  for (let si = 0; si < segmentCount; si += 1) {
    const ccwR = baseCcwRanges[si]!;
    const dsR = baseDsRanges[si]!;
    const ovCcwR = overlayCcwRanges[si]!;
    const ovDsR = overlayDsRanges[si]!;
    const wCcwR = wireCcwRanges[si]!;
    const wDsR = wireDsRanges[si]!;
    segmentDraws.push({
      segmentIndex: si,
      ccwIndexStart: baseCcwOffset + ccwR.start,
      ccwIndexCount: ccwR.count,
      doubleSidedIndexStart: baseDsOffset + dsR.start,
      doubleSidedIndexCount: dsR.count,
      overlayCcwIndexStart: overlayCcwOffset + ovCcwR.start,
      overlayCcwIndexCount: ovCcwR.count,
      overlayDoubleSidedIndexStart: overlayDsOffset + ovDsR.start,
      overlayDoubleSidedIndexCount: ovDsR.count,
      wireCcwIndexStart: wireCcwOffset + wCcwR.start,
      wireCcwIndexCount: wCcwR.count,
      wireDoubleSidedIndexStart: wireDsOffset + wDsR.start,
      wireDoubleSidedIndexCount: wDsR.count,
    });
  }

  return {
    vertexCount: totalVertices,
    triangleCount: totalTriangles,
    positionsFloat32,
    uvsUint8,
    colorsUint8,
    materialsUint16,
    hdTexturePairs,
    indicesUint32,
    wireframeIndicesUint32,
    segmentDraws,
  };
}

/**
 * Coalesces contiguous visible segment index ranges into minimal `gl.drawElements` spans (`M8.7`).
 */
export function coalesceVisibleDrawRanges(
  segments: readonly TrackSegmentDrawMeta[],
  visibleMask: Uint8Array,
  cullingMode: TrackCullingMode,
  wireframe = false,
  renderLayer: TrackRenderLayer = 'base',
): TrackDrawRange[] {
  const ranges: TrackDrawRange[] = [];
  let activeStart = -1;
  let activeCount = 0;

  for (let i = 0; i < segments.length; i += 1) {
    if (visibleMask[i] !== 1) {
      continue;
    }
    const seg = segments[i]!;
    const start = wireframe
      ? cullingMode === 'ccw'
        ? seg.wireCcwIndexStart
        : seg.wireDoubleSidedIndexStart
      : renderLayer === 'overlay'
        ? cullingMode === 'ccw'
          ? seg.overlayCcwIndexStart
          : seg.overlayDoubleSidedIndexStart
        : cullingMode === 'ccw'
          ? seg.ccwIndexStart
          : seg.doubleSidedIndexStart;
    const count = wireframe
      ? cullingMode === 'ccw'
        ? seg.wireCcwIndexCount
        : seg.wireDoubleSidedIndexCount
      : renderLayer === 'overlay'
        ? cullingMode === 'ccw'
          ? seg.overlayCcwIndexCount
          : seg.overlayDoubleSidedIndexCount
        : cullingMode === 'ccw'
          ? seg.ccwIndexCount
          : seg.doubleSidedIndexCount;

    if (count <= 0) {
      continue;
    }

    if (activeStart >= 0 && start === activeStart + activeCount) {
      activeCount += count;
    } else {
      if (activeStart >= 0) {
        ranges.push({ indexStart: activeStart, indexCount: activeCount });
      }
      activeStart = start;
      activeCount = count;
    }
  }

  if (activeStart >= 0) {
    ranges.push({ indexStart: activeStart, indexCount: activeCount });
  }

  return ranges;
}

/**
 * Prepares `R8` texture-page array layers (`256 × 256 × N`) and `RGBA8` CLUT rows (`16 × M`)
 * from a `TrackTextureAtlas` (`M8.7`). Shared identically by both HD and PS1 pipelines.
 */
export function prepareTrackTextureAtlasData(
  atlas: TrackTextureAtlas | null,
): TrackTextureAtlasCpuData {
  if (atlas === null || atlas.pages.length === 0 || atlas.palettes.length === 0) {
    return {
      pageCount: 1,
      paletteCount: 1,
      pageWidth: TRP_PAGE_WIDTH_PX_4BPP,
      pageHeight: TRP_PAGE_HEIGHT,
      clutWidth: TRP_CLUT_4BPP_COLORS,
      hasTextureData: false,
      pageLayersR8: new Uint8Array(TRP_PAGE_WIDTH_PX_4BPP * TRP_PAGE_HEIGHT),
      paletteRgba8: new Uint8Array(TRP_CLUT_4BPP_COLORS * 4),
    };
  }

  const pageSize = TRP_PAGE_WIDTH_PX_4BPP * TRP_PAGE_HEIGHT;
  const pageCount = atlas.pages.length;
  const pageLayersR8 = new Uint8Array(pageSize * pageCount);
  for (let i = 0; i < pageCount; i += 1) {
    const page = atlas.pages[i]!;
    pageLayersR8.set(page.indices.subarray(0, pageSize), i * pageSize);
  }

  const paletteCount = atlas.palettes.length;
  const paletteRgba8 = new Uint8Array(TRP_CLUT_4BPP_COLORS * paletteCount * 4);
  for (let pi = 0; pi < paletteCount; pi += 1) {
    const pal = atlas.palettes[pi]!;
    const rowOffset = pi * TRP_CLUT_4BPP_COLORS * 4;
    for (let ci = 0; ci < TRP_CLUT_4BPP_COLORS; ci += 1) {
      const word = pal.colors[ci] ?? 0x0000;
      const rgba = ps1Color15ToRgba(word, { transparencyMode: 'transparent-zero' });
      const dst = rowOffset + ci * 4;
      paletteRgba8[dst] = rgba.r;
      paletteRgba8[dst + 1] = rgba.g;
      paletteRgba8[dst + 2] = rgba.b;
      paletteRgba8[dst + 3] = rgba.a;
    }
  }

  return {
    pageCount,
    paletteCount,
    pageWidth: TRP_PAGE_WIDTH_PX_4BPP,
    pageHeight: TRP_PAGE_HEIGHT,
    clutWidth: TRP_CLUT_4BPP_COLORS,
    hasTextureData: true,
    pageLayersR8,
    paletteRgba8,
  };
}

/**
 * Pure CPU preparation of HD `RGBA8` `TEXTURE_2D_ARRAY` layers (`256 × 256 × pairs.length`)
 * decoded strictly from original `.trp` pages and CLUTs (`M13.2`).
 *
 * Applies 1-pass transparent-edge RGB dilation (copying average RGB of opaque 4-neighbors into
 * adjacent `alpha === 0` texels while preserving `alpha = 0`) so hardware mipmaps and MSAA
 * `SAMPLE_ALPHA_TO_COVERAGE` cutouts never bleed dark black halos.
 */
export function prepareHdTrackTextureArrayData(
  atlas: TrackTextureAtlas | null,
  pairs: readonly TrackHdTexturePair[],
): Uint8Array {
  const width = TRP_PAGE_WIDTH_PX_4BPP;
  const height = TRP_PAGE_HEIGHT;
  const pixelCount = width * height;
  const layerByteSize = pixelCount * 4;
  if (atlas === null || pairs.length === 0) {
    return new Uint8Array(0);
  }

  const output = new Uint8Array(layerByteSize * pairs.length);
  const palRgba = new Uint8Array(TRP_CLUT_4BPP_COLORS * 4);

  for (let li = 0; li < pairs.length; li += 1) {
    const pair = pairs[li]!;
    const page = atlas.pages[pair.pageIndex];
    const pal = atlas.palettes[pair.paletteIndex];
    if (page === undefined || pal === undefined) {
      continue;
    }

    for (let ci = 0; ci < TRP_CLUT_4BPP_COLORS; ci += 1) {
      const rgba = ps1Color15ToRgba(pal.colors[ci] ?? 0x0000, {
        transparencyMode: 'transparent-zero',
      });
      const base = ci * 4;
      palRgba[base] = rgba.r;
      palRgba[base + 1] = rgba.g;
      palRgba[base + 2] = rgba.b;
      palRgba[base + 3] = rgba.a;
    }

    const layerBase = li * layerByteSize;
    const indices = page.indices;
    let hasTransparent = false;
    for (let p = 0; p < pixelCount; p += 1) {
      const ci = (indices[p] ?? 0) & 0x0f;
      const src = ci * 4;
      const dst = layerBase + p * 4;
      const a = palRgba[src + 3]!;
      output[dst] = palRgba[src]!;
      output[dst + 1] = palRgba[src + 1]!;
      output[dst + 2] = palRgba[src + 2]!;
      output[dst + 3] = a;
      if (a === 0) {
        hasTransparent = true;
      }
    }

    // Transparent-edge RGB dilation prevents dark fringes under mipmapping & alpha-to-coverage.
    if (hasTransparent) {
      for (let y = 0; y < height; y += 1) {
        const rowBase = y * width;
        for (let x = 0; x < width; x += 1) {
          const dst = layerBase + (rowBase + x) * 4;
          if (output[dst + 3] !== 0) {
            continue;
          }
          let rSum = 0;
          let gSum = 0;
          let bSum = 0;
          let count = 0;

          if (x > 0) {
            const n = dst - 4;
            if (output[n + 3]! > 0) {
              rSum += output[n]!;
              gSum += output[n + 1]!;
              bSum += output[n + 2]!;
              count += 1;
            }
          }
          if (x + 1 < width) {
            const n = dst + 4;
            if (output[n + 3]! > 0) {
              rSum += output[n]!;
              gSum += output[n + 1]!;
              bSum += output[n + 2]!;
              count += 1;
            }
          }
          if (y > 0) {
            const n = dst - width * 4;
            if (output[n + 3]! > 0) {
              rSum += output[n]!;
              gSum += output[n + 1]!;
              bSum += output[n + 2]!;
              count += 1;
            }
          }
          if (y + 1 < height) {
            const n = dst + width * 4;
            if (output[n + 3]! > 0) {
              rSum += output[n]!;
              gSum += output[n + 1]!;
              bSum += output[n + 2]!;
              count += 1;
            }
          }

          if (count > 0) {
            output[dst] = Math.round(rSum / count);
            output[dst + 1] = Math.round(gSum / count);
            output[dst + 2] = Math.round(bSum / count);
          }
        }
      }
    }
  }

  return output;
}

export interface TrackTextureGpuAtlasOptions {
  readonly hdTexturePairs?: readonly TrackHdTexturePair[];
  readonly anisotropy?: number;
}

/**
 * Shared GPU texture atlas providing:
 * - PS1 `NEAREST` indexed `R8` `TEXTURE_2D_ARRAY` (`pageArrayTex`) + `16×M RGBA8` CLUT (`paletteTex`),
 *   strictly untouched by anisotropic or linear filtering.
 * - Optional HD mipmapped + anisotropic `RGBA8` `TEXTURE_2D_ARRAY` (`hdRgbaArrayTex`, `M13.2`) decoded
 *   directly from original `.trp` pages and CLUTs for unique `(page, palette)` pairs.
 */
export class TrackTextureGpuAtlas {
  public readonly pageArrayTex: WebGLTexture;
  public readonly paletteTex: WebGLTexture;
  public readonly hdRgbaArrayTex: WebGLTexture | null;
  public readonly pageCount: number;
  public readonly paletteCount: number;
  public readonly hdLayerCount: number;
  public readonly hasTextureData: boolean;
  public readonly hasHdRgbaArray: boolean;

  private readonly gl: WebGL2TrackMeshContext;
  private appliedAnisotropy = 1;
  private disposed = false;

  public constructor(
    gl: WebGL2TrackMeshContext,
    atlas: TrackTextureAtlas | null,
    options: TrackTextureGpuAtlasOptions = {},
  ) {
    this.gl = gl;
    const cpu = prepareTrackTextureAtlasData(atlas);
    this.pageCount = cpu.pageCount;
    this.paletteCount = cpu.paletteCount;
    this.hasTextureData = cpu.hasTextureData;

    const pairs = options.hdTexturePairs ?? [];
    const maxLayersRaw: unknown = gl.getParameter(
      gl.MAX_ARRAY_TEXTURE_LAYERS ?? GL_MAX_ARRAY_TEXTURE_LAYERS,
    );
    const maxArrayLayers =
      typeof maxLayersRaw === 'number' && Number.isFinite(maxLayersRaw) && maxLayersRaw >= 1
        ? Math.floor(maxLayersRaw)
        : 256;

    const shouldBuildHdArray =
      cpu.hasTextureData &&
      pairs.length > 0 &&
      pairs.length <= maxArrayLayers &&
      typeof gl.generateMipmap === 'function' &&
      typeof gl.LINEAR_MIPMAP_LINEAR === 'number' &&
      typeof gl.LINEAR === 'number';

    const pageArrayTex = gl.createTexture();
    const paletteTex = gl.createTexture();
    const hdRgbaArrayTex = shouldBuildHdArray ? gl.createTexture() : null;
    if (
      pageArrayTex === null ||
      paletteTex === null ||
      (shouldBuildHdArray && hdRgbaArrayTex === null)
    ) {
      if (pageArrayTex !== null) gl.deleteTexture(pageArrayTex);
      if (paletteTex !== null) gl.deleteTexture(paletteTex);
      if (hdRgbaArrayTex !== null) gl.deleteTexture(hdRgbaArrayTex);
      throw new Error('Failed to create WebGL2 textures for TrackTextureGpuAtlas.');
    }

    const prevRaw: unknown = gl.getParameter(gl.UNPACK_ALIGNMENT);
    const prevAlign = typeof prevRaw === 'number' && Number.isFinite(prevRaw) ? prevRaw : 4;

    try {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

      // PS1 NEAREST indexed textures — never touched by linear filtering or anisotropy.
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, pageArrayTex);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        gl.R8,
        cpu.pageWidth,
        cpu.pageHeight,
        cpu.pageCount,
        0,
        gl.RED,
        gl.UNSIGNED_BYTE,
        cpu.pageLayersR8,
      );

      gl.bindTexture(gl.TEXTURE_2D, paletteTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        cpu.clutWidth,
        cpu.paletteCount,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        cpu.paletteRgba8,
      );

      if (hdRgbaArrayTex !== null) {
        const hdRgbaBytes = prepareHdTrackTextureArrayData(atlas, pairs);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, hdRgbaArrayTex);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR!);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR!);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        this.appliedAnisotropy = applyTextureAnisotropy(
          gl,
          gl.TEXTURE_2D_ARRAY,
          options.anisotropy ?? 8,
        );
        gl.texImage3D(
          gl.TEXTURE_2D_ARRAY,
          0,
          gl.RGBA8,
          cpu.pageWidth,
          cpu.pageHeight,
          pairs.length,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          hdRgbaBytes,
        );
        gl.generateMipmap!(gl.TEXTURE_2D_ARRAY);
      }
    } catch (error) {
      gl.deleteTexture(pageArrayTex);
      gl.deleteTexture(paletteTex);
      if (hdRgbaArrayTex !== null) {
        gl.deleteTexture(hdRgbaArrayTex);
      }
      throw error;
    } finally {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevAlign);
    }

    this.pageArrayTex = pageArrayTex;
    this.paletteTex = paletteTex;
    this.hdRgbaArrayTex = hdRgbaArrayTex;
    this.hdLayerCount = hdRgbaArrayTex !== null ? pairs.length : 0;
    this.hasHdRgbaArray = hdRgbaArrayTex !== null;
  }

  public getAppliedAnisotropy(): number {
    return this.appliedAnisotropy;
  }

  /**
   * Updates `TEXTURE_MAX_ANISOTROPY_EXT` live on the HD mipmapped track array without
   * re-uploading texture data or touching PS1 `NEAREST` indexed textures (`M13.2`).
   */
  public setAnisotropy(requestedLevel: number): number {
    if (this.disposed || this.hdRgbaArrayTex === null) {
      return 1;
    }
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.hdRgbaArrayTex);
    this.appliedAnisotropy = applyTextureAnisotropy(gl, gl.TEXTURE_2D_ARRAY, requestedLevel);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    return this.appliedAnisotropy;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getResourceCounts(): GpuResourceCounts {
    return {
      programs: 0,
      vaos: 0,
      buffers: 0,
      textures: this.disposed ? 0 : 2 + (this.hdRgbaArrayTex !== null ? 1 : 0),
      framebuffers: 0,
      renderbuffers: 0,
    };
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.gl.deleteTexture(this.pageArrayTex);
    this.gl.deleteTexture(this.paletteTex);
    if (this.hdRgbaArrayTex !== null) {
      this.gl.deleteTexture(this.hdRgbaArrayTex);
    }
  }
}

/**
 * Single-VAO WebGL2 mesh for an entire `TrackModel` (`M8.7`), supporting frustum-culled
 * coalesced `UNSIGNED_INT` draw calls and `?debug=1` wireframe overlay.
 */
export class TrackRenderMesh {
  public readonly data: TrackMeshBufferData;

  private readonly gl: WebGL2TrackMeshContext;
  private readonly vao: WebGLVertexArrayObject;
  private readonly positionVbo: WebGLBuffer;
  private readonly uvVbo: WebGLBuffer;
  private readonly colorVbo: WebGLBuffer;
  private readonly materialVbo: WebGLBuffer;
  private readonly indexIbo: WebGLBuffer;
  private readonly wireframeIbo: WebGLBuffer;
  private readonly lastDrawResult = {
    drawCalls: 0,
    renderedTriangles: 0,
  };
  private disposed = false;

  public constructor(gl: WebGL2TrackMeshContext, data: TrackMeshBufferData) {
    this.gl = gl;
    this.data = data;

    const createdBuffers: WebGLBuffer[] = [];
    let vao: WebGLVertexArrayObject | null = null;

    const createBuffer = (target: number, bytes: ArrayBufferView): WebGLBuffer => {
      const buffer = gl.createBuffer();
      if (buffer === null) {
        throw new Error('Failed to create WebGL2 buffer for TrackRenderMesh.');
      }
      createdBuffers.push(buffer);
      gl.bindBuffer(target, buffer);
      gl.bufferData(target, bytes, gl.STATIC_DRAW);
      return buffer;
    };

    try {
      vao = gl.createVertexArray();
      if (vao === null) {
        throw new Error('Failed to create WebGL2 VAO for TrackRenderMesh.');
      }
      gl.bindVertexArray(vao);

      this.positionVbo = createBuffer(gl.ARRAY_BUFFER, data.positionsFloat32);
      gl.enableVertexAttribArray(TRACK_MESH_ATTR_POSITION);
      gl.vertexAttribPointer(TRACK_MESH_ATTR_POSITION, 3, gl.FLOAT, false, 0, 0);

      this.uvVbo = createBuffer(gl.ARRAY_BUFFER, data.uvsUint8);
      gl.enableVertexAttribArray(TRACK_MESH_ATTR_UV);
      gl.vertexAttribPointer(TRACK_MESH_ATTR_UV, 2, gl.UNSIGNED_BYTE, false, 0, 0);

      this.colorVbo = createBuffer(gl.ARRAY_BUFFER, data.colorsUint8);
      gl.enableVertexAttribArray(TRACK_MESH_ATTR_COLOR);
      gl.vertexAttribPointer(TRACK_MESH_ATTR_COLOR, 3, gl.UNSIGNED_BYTE, true, 0, 0);

      this.materialVbo = createBuffer(gl.ARRAY_BUFFER, data.materialsUint16);
      gl.enableVertexAttribArray(TRACK_MESH_ATTR_MATERIAL);
      gl.vertexAttribIPointer(TRACK_MESH_ATTR_MATERIAL, 4, gl.UNSIGNED_SHORT, 0, 0);

      this.indexIbo = createBuffer(gl.ELEMENT_ARRAY_BUFFER, data.indicesUint32);
      this.wireframeIbo = createBuffer(gl.ELEMENT_ARRAY_BUFFER, data.wireframeIndicesUint32);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexIbo);
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);

      this.vao = vao;
    } catch (error) {
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
      for (const buffer of createdBuffers) {
        gl.deleteBuffer(buffer);
      }
      if (vao !== null) {
        gl.deleteVertexArray(vao);
      }
      throw error;
    }
  }

  public static fromTrackModel(gl: WebGL2TrackMeshContext, track: TrackModel): TrackRenderMesh {
    return new TrackRenderMesh(gl, buildTrackMeshData(track));
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Draws visible segments coalesced by render layer (`base` then `overlay` with polygon offset)
   * and culling mode (`ccw` then `none`), returning draw-call and rendered-triangle counts
   * without per-frame range-array allocations (`M12.1`).
   */
  public drawVisibleSegments(visibleMask: Uint8Array): {
    readonly drawCalls: number;
    readonly renderedTriangles: number;
  } {
    if (this.disposed) {
      throw new Error('Cannot draw a disposed TrackRenderMesh.');
    }
    if (this.data.indicesUint32.length === 0) {
      this.lastDrawResult.drawCalls = 0;
      this.lastDrawResult.renderedTriangles = 0;
      return this.lastDrawResult;
    }

    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexIbo);

    clearPolygonOffset(gl);
    let drawCalls = 0;
    let renderedIndices = 0;

    // Base CCW
    {
      const segments = this.data.segmentDraws;
      let activeStart = -1;
      let activeCount = 0;
      let bound = false;
      for (let i = 0; i < segments.length; i += 1) {
        if (visibleMask[i] !== 1) continue;
        const seg = segments[i]!;
        const count = seg.ccwIndexCount;
        if (count <= 0) continue;
        const start = seg.ccwIndexStart;
        if (activeStart >= 0 && start === activeStart + activeCount) {
          activeCount += count;
        } else {
          if (activeStart >= 0) {
            if (!bound) {
              gl.enable(gl.CULL_FACE);
              gl.cullFace(gl.BACK);
              gl.frontFace(gl.CCW);
              bound = true;
            }
            gl.drawElements(gl.TRIANGLES, activeCount, gl.UNSIGNED_INT, activeStart * UNSIGNED_INT_BYTE_SIZE);
            drawCalls += 1;
            renderedIndices += activeCount;
          }
          activeStart = start;
          activeCount = count;
        }
      }
      if (activeStart >= 0) {
        if (!bound) {
          gl.enable(gl.CULL_FACE);
          gl.cullFace(gl.BACK);
          gl.frontFace(gl.CCW);
        }
        gl.drawElements(gl.TRIANGLES, activeCount, gl.UNSIGNED_INT, activeStart * UNSIGNED_INT_BYTE_SIZE);
        drawCalls += 1;
        renderedIndices += activeCount;
      }
    }

    // Base double-sided
    {
      const segments = this.data.segmentDraws;
      let activeStart = -1;
      let activeCount = 0;
      let bound = false;
      for (let i = 0; i < segments.length; i += 1) {
        if (visibleMask[i] !== 1) continue;
        const seg = segments[i]!;
        const count = seg.doubleSidedIndexCount;
        if (count <= 0) continue;
        const start = seg.doubleSidedIndexStart;
        if (activeStart >= 0 && start === activeStart + activeCount) {
          activeCount += count;
        } else {
          if (activeStart >= 0) {
            if (!bound) {
              gl.disable(gl.CULL_FACE);
              bound = true;
            }
            gl.drawElements(gl.TRIANGLES, activeCount, gl.UNSIGNED_INT, activeStart * UNSIGNED_INT_BYTE_SIZE);
            drawCalls += 1;
            renderedIndices += activeCount;
          }
          activeStart = start;
          activeCount = count;
        }
      }
      if (activeStart >= 0) {
        if (!bound) {
          gl.disable(gl.CULL_FACE);
        }
        gl.drawElements(gl.TRIANGLES, activeCount, gl.UNSIGNED_INT, activeStart * UNSIGNED_INT_BYTE_SIZE);
        drawCalls += 1;
        renderedIndices += activeCount;
      }
    }

    // Overlay CCW + double-sided (with polygon offset applied only when overlay indices exist)
    let overlayApplied = false;
    {
      const segments = this.data.segmentDraws;
      let activeStart = -1;
      let activeCount = 0;
      let bound = false;
      for (let i = 0; i < segments.length; i += 1) {
        if (visibleMask[i] !== 1) continue;
        const seg = segments[i]!;
        const count = seg.overlayCcwIndexCount;
        if (count <= 0) continue;
        const start = seg.overlayCcwIndexStart;
        if (activeStart >= 0 && start === activeStart + activeCount) {
          activeCount += count;
        } else {
          if (activeStart >= 0) {
            if (!overlayApplied) {
              applyPolygonOffset(gl, TRACK_OVERLAY_POLYGON_OFFSET_FACTOR, TRACK_OVERLAY_POLYGON_OFFSET_UNITS);
              overlayApplied = true;
            }
            if (!bound) {
              gl.enable(gl.CULL_FACE);
              gl.cullFace(gl.BACK);
              gl.frontFace(gl.CCW);
              bound = true;
            }
            gl.drawElements(gl.TRIANGLES, activeCount, gl.UNSIGNED_INT, activeStart * UNSIGNED_INT_BYTE_SIZE);
            drawCalls += 1;
            renderedIndices += activeCount;
          }
          activeStart = start;
          activeCount = count;
        }
      }
      if (activeStart >= 0) {
        if (!overlayApplied) {
          applyPolygonOffset(gl, TRACK_OVERLAY_POLYGON_OFFSET_FACTOR, TRACK_OVERLAY_POLYGON_OFFSET_UNITS);
          overlayApplied = true;
        }
        if (!bound) {
          gl.enable(gl.CULL_FACE);
          gl.cullFace(gl.BACK);
          gl.frontFace(gl.CCW);
        }
        gl.drawElements(gl.TRIANGLES, activeCount, gl.UNSIGNED_INT, activeStart * UNSIGNED_INT_BYTE_SIZE);
        drawCalls += 1;
        renderedIndices += activeCount;
      }
    }

    {
      const segments = this.data.segmentDraws;
      let activeStart = -1;
      let activeCount = 0;
      let bound = false;
      for (let i = 0; i < segments.length; i += 1) {
        if (visibleMask[i] !== 1) continue;
        const seg = segments[i]!;
        const count = seg.overlayDoubleSidedIndexCount;
        if (count <= 0) continue;
        const start = seg.overlayDoubleSidedIndexStart;
        if (activeStart >= 0 && start === activeStart + activeCount) {
          activeCount += count;
        } else {
          if (activeStart >= 0) {
            if (!overlayApplied) {
              applyPolygonOffset(gl, TRACK_OVERLAY_POLYGON_OFFSET_FACTOR, TRACK_OVERLAY_POLYGON_OFFSET_UNITS);
              overlayApplied = true;
            }
            if (!bound) {
              gl.disable(gl.CULL_FACE);
              bound = true;
            }
            gl.drawElements(gl.TRIANGLES, activeCount, gl.UNSIGNED_INT, activeStart * UNSIGNED_INT_BYTE_SIZE);
            drawCalls += 1;
            renderedIndices += activeCount;
          }
          activeStart = start;
          activeCount = count;
        }
      }
      if (activeStart >= 0) {
        if (!overlayApplied) {
          applyPolygonOffset(gl, TRACK_OVERLAY_POLYGON_OFFSET_FACTOR, TRACK_OVERLAY_POLYGON_OFFSET_UNITS);
          overlayApplied = true;
        }
        if (!bound) {
          gl.disable(gl.CULL_FACE);
        }
        gl.drawElements(gl.TRIANGLES, activeCount, gl.UNSIGNED_INT, activeStart * UNSIGNED_INT_BYTE_SIZE);
        drawCalls += 1;
        renderedIndices += activeCount;
      }
    }

    if (overlayApplied) {
      clearPolygonOffset(gl);
    }

    gl.bindVertexArray(null);
    this.lastDrawResult.drawCalls = drawCalls;
    this.lastDrawResult.renderedTriangles = Math.floor(renderedIndices / 3);
    return this.lastDrawResult;
  }

  public drawVisibleWireframe(visibleMask: Uint8Array): number {
    if (this.disposed) {
      throw new Error('Cannot draw wireframe of a disposed TrackRenderMesh.');
    }
    if (this.data.wireframeIndicesUint32.length === 0) {
      return 0;
    }

    let drawCalls = 0;
    const gl = this.gl;
    const segments = this.data.segmentDraws;
    let vaoBound = false;

    const emitLines = (start: number, count: number): void => {
      if (!vaoBound) {
        gl.bindVertexArray(this.vao);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.wireframeIbo);
        gl.disable(gl.CULL_FACE);
        vaoBound = true;
      }
      gl.drawElements(gl.LINES, count, gl.UNSIGNED_INT, start * UNSIGNED_INT_BYTE_SIZE);
      drawCalls += 1;
    };

    // Wireframe CCW
    {
      let activeStart = -1;
      let activeCount = 0;
      for (let i = 0; i < segments.length; i += 1) {
        if (visibleMask[i] !== 1) continue;
        const seg = segments[i]!;
        const count = seg.wireCcwIndexCount;
        if (count <= 0) continue;
        const start = seg.wireCcwIndexStart;
        if (activeStart >= 0 && start === activeStart + activeCount) {
          activeCount += count;
        } else {
          if (activeStart >= 0) emitLines(activeStart, activeCount);
          activeStart = start;
          activeCount = count;
        }
      }
      if (activeStart >= 0) emitLines(activeStart, activeCount);
    }

    // Wireframe double-sided
    {
      let activeStart = -1;
      let activeCount = 0;
      for (let i = 0; i < segments.length; i += 1) {
        if (visibleMask[i] !== 1) continue;
        const seg = segments[i]!;
        const count = seg.wireDoubleSidedIndexCount;
        if (count <= 0) continue;
        const start = seg.wireDoubleSidedIndexStart;
        if (activeStart >= 0 && start === activeStart + activeCount) {
          activeCount += count;
        } else {
          if (activeStart >= 0) emitLines(activeStart, activeCount);
          activeStart = start;
          activeCount = count;
        }
      }
      if (activeStart >= 0) emitLines(activeStart, activeCount);
    }

    if (vaoBound) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexIbo);
      gl.bindVertexArray(null);
    }
    return drawCalls;
  }

  public getResourceCounts(): GpuResourceCounts {
    if (this.disposed) {
      return {
        programs: 0,
        vaos: 0,
        buffers: 0,
        textures: 0,
        framebuffers: 0,
        renderbuffers: 0,
      };
    }
    return {
      programs: 0,
      vaos: 1,
      buffers: 6, // 4 VBOs + indexIbo + wireframeIbo
      textures: 0,
      framebuffers: 0,
      renderbuffers: 0,
    };
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.gl.deleteBuffer(this.positionVbo);
    this.gl.deleteBuffer(this.uvVbo);
    this.gl.deleteBuffer(this.colorVbo);
    this.gl.deleteBuffer(this.materialVbo);
    this.gl.deleteBuffer(this.indexIbo);
    this.gl.deleteBuffer(this.wireframeIbo);
    this.gl.deleteVertexArray(this.vao);
  }
}
