import { buildCollisionMesh } from './collision';
import {
  extractVram4BppPage,
  extractVramClut16,
  isVramClutPopulated,
  isVramPixelPopulated,
} from './trp';
import {
  TRO_UNITS_PER_METER,
  TRP_PAGE_WIDTH_WORDS,
  TrackError,
  type TrackBoundingBox,
  type TrackCullingMode,
  type TrackMeshPart,
  type TrackModel,
  type TrackPaletteEntry,
  type TrackRenderLayer,
  type TrackSegmentInfo,
  type TrackSubMeshRole,
  type TrackTextureAtlas,
  type TrackTexturePage,
  type TroFile,
  type TroPolygon,
  type TroSubMesh,
  type TroUvEntry,
  type TroUvHalf,
  type TrpTexturePack,
  type Vec3,
  troRawToEngineVec3,
} from './types';

const MAX_PART_VERTICES = 65_532;
const TRI_CORNERS_CW_TO_CCW = [0, 2, 1] as const;
const TRI_CORNERS_CCW = [0, 1, 2] as const;
const QUAD_TRIS_CW_TO_CCW = [
  [0, 2, 1],
  [0, 3, 2],
] as const;
const QUAD_TRIS_CCW = [
  [0, 1, 2],
  [0, 2, 3],
] as const;

export const TRACK_OVERLAY_MIN_NORMAL_Y = 0.5;
export const TRACK_OVERLAY_MIN_NORMAL_DOT = 0.9;
export const TRACK_OVERLAY_MIN_GAP_METERS = -0.16;
export const TRACK_OVERLAY_MAX_GAP_METERS = 0.28;
export const TRACK_OVERLAY_MIN_CLEARANCE_METERS = 0.015;
export const TRACK_OVERLAY_MAX_LIFT_METERS = 0.18;
const TRACK_OVERLAY_GRID_CELL_METERS = 8;
const TRACK_OVERLAY_XZ_EPSILON = 1e-4;

export type TrackUvMode = 'hires' | 'mipmap';

export interface BuildTrackModelOptions {
  readonly unitsPerMeter?: number;
  readonly uvMode?: TrackUvMode;
  readonly cullingMode?: TrackCullingMode;
  readonly includeLod1?: boolean;
  readonly strictVram?: boolean;
  readonly includeCollision?: boolean;
}

interface MutableBoundingBox {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

function createEmptyMutableBox(): MutableBoundingBox {
  return {
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
  };
}

function expandMutableBox(box: MutableBoundingBox, x: number, y: number, z: number): void {
  if (x < box.minX) box.minX = x;
  if (x > box.maxX) box.maxX = x;
  if (y < box.minY) box.minY = y;
  if (y > box.maxY) box.maxY = y;
  if (z < box.minZ) box.minZ = z;
  if (z > box.maxZ) box.maxZ = z;
}

function mergeMutableBoxes(dst: MutableBoundingBox, src: TrackBoundingBox): void {
  expandMutableBox(dst, src.min.x, src.min.y, src.min.z);
  expandMutableBox(dst, src.max.x, src.max.y, src.max.z);
}

function finalizeBox(box: MutableBoundingBox, fallback?: Vec3): TrackBoundingBox {
  if (box.minX === Infinity) {
    const p = fallback ?? { x: 0, y: 0, z: 0 };
    return { min: { ...p }, max: { ...p } };
  }
  return {
    min: { x: box.minX, y: box.minY, z: box.minZ },
    max: { x: box.maxX, y: box.maxY, z: box.maxZ },
  };
}

interface AtlasBuildResult {
  readonly atlas: TrackTextureAtlas;
  readonly uvToPageIndex: Int32Array;
  readonly uvToPaletteIndex: Int32Array;
  readonly warnings: string[];
}

function selectUvHalf(entry: TroUvEntry, uvMode: TrackUvMode): TroUvHalf {
  return uvMode === 'hires' ? entry.hiRes : entry.mipmap;
}

function buildTextureAtlas(
  tro: TroFile,
  trp: TrpTexturePack,
  uvMode: TrackUvMode,
  includeLod1: boolean,
  strictVram: boolean,
): AtlasBuildResult {
  const referencedUv = new Uint8Array(tro.uvCount);
  for (const seg of tro.segments) {
    for (const poly of seg.subMesh0.polygons) {
      if (poly.isTextured) {
        referencedUv[poly.uvIndex] = 1;
      }
    }
    if (includeLod1 || seg.subMesh0.vertexCount === 0) {
      for (const poly of seg.subMesh1.polygons) {
        if (poly.isTextured) {
          referencedUv[poly.uvIndex] = 1;
        }
      }
    }
  }

  const pages: TrackTexturePage[] = [];
  const palettes: TrackPaletteEntry[] = [];
  const pageIndexByKey = new Map<number, number>();
  const paletteIndexByKey = new Map<number, number>();
  const uvToPageIndex = new Int32Array(tro.uvCount).fill(-1);
  const uvToPaletteIndex = new Int32Array(tro.uvCount).fill(-1);
  const warnings: string[] = [];

  for (let ui = 0; ui < tro.uvCount; ui += 1) {
    if (referencedUv[ui] !== 1) {
      continue;
    }
    const entry = tro.uvTable[ui]!;
    const half = selectUvHalf(entry, uvMode);

    if (!isVramClutPopulated(trp.vram, half.clutX, half.clutY)) {
      const msg = `UV[${String(ui)}] (${uvMode}) CLUT at VRAM (${String(half.clutX)}, ${String(half.clutY)}) is missing or incomplete in TRP.`;
      if (strictVram) {
        throw new TrackError(TrackError.MissingVramResource, msg);
      }
      warnings.push(msg);
    }

    const cornerCount = 4;
    for (let c = 0; c < cornerCount; c += 1) {
      const vramWordX = half.vramX + ((half.u[c] ?? 0) >>> 2);
      const vramY = half.vramY + (half.v[c] ?? 0);
      if (!isVramPixelPopulated(trp.vram, vramWordX, vramY)) {
        const msg = `UV[${String(ui)}] (${uvMode}) corner ${String(c)} at VRAM word (${String(vramWordX)}, ${String(vramY)}) is unpopulated in TRP.`;
        if (strictVram) {
          throw new TrackError(TrackError.MissingVramResource, msg);
        }
        warnings.push(msg);
        break;
      }
    }

    const pageKey = (half.pageY << 4) | half.pageX;
    let pageIndex = pageIndexByKey.get(pageKey);
    if (pageIndex === undefined) {
      pageIndex = pages.length;
      pageIndexByKey.set(pageKey, pageIndex);
      pages.push({
        pageIndex,
        pageX: half.pageX,
        pageY: half.pageY,
        vramX: half.pageX * TRP_PAGE_WIDTH_WORDS,
        vramY: half.vramY,
        width: 256,
        height: 256,
        bpp: 4,
        indices: extractVram4BppPage(trp.vram, half.pageX, half.pageY),
      });
    }

    const clutKey = half.clutRaw;
    let paletteIndex = paletteIndexByKey.get(clutKey);
    if (paletteIndex === undefined) {
      paletteIndex = palettes.length;
      paletteIndexByKey.set(clutKey, paletteIndex);
      palettes.push({
        paletteIndex,
        clutRaw: half.clutRaw,
        clutX: half.clutX,
        clutY: half.clutY,
        colors: extractVramClut16(trp.vram, half.clutX, half.clutY),
      });
    }

    uvToPageIndex[ui] = pageIndex;
    uvToPaletteIndex[ui] = paletteIndex;
  }

  return {
    atlas: {
      pages,
      palettes,
      pageIndexByKey,
      paletteIndexByKey,
    },
    uvToPageIndex,
    uvToPaletteIndex,
    warnings,
  };
}

interface PartAccumulator {
  readonly textured: boolean;
  readonly texturePageIndex: number | null;
  readonly cullingMode: TrackCullingMode;
  readonly renderLayer: TrackRenderLayer;
  readonly positions: number[];
  readonly uvs: number[];
  readonly colors: number[];
  readonly paletteIndices: number[];
  readonly indices: number[];
  readonly vertexDedupe: Map<string, number>;
  readonly bounds: MutableBoundingBox;
  vertexCount: number;
  triangleCount: number;
}

function createAccumulator(
  textured: boolean,
  texturePageIndex: number | null,
  cullingMode: TrackCullingMode,
  renderLayer: TrackRenderLayer,
): PartAccumulator {
  return {
    textured,
    texturePageIndex,
    cullingMode,
    renderLayer,
    positions: [],
    uvs: [],
    colors: [],
    paletteIndices: [],
    indices: [],
    vertexDedupe: new Map<string, number>(),
    bounds: createEmptyMutableBox(),
    vertexCount: 0,
    triangleCount: 0,
  };
}

function flushAccumulator(
  acc: PartAccumulator,
  segmentIndex: number,
  subMeshRole: Exclude<TrackSubMeshRole, 'empty'>,
  out: TrackMeshPart[],
): void {
  if (acc.triangleCount === 0) {
    return;
  }
  out.push({
    segmentIndex,
    subMeshRole,
    textured: acc.textured,
    texturePageIndex: acc.texturePageIndex,
    cullingMode: acc.cullingMode,
    renderLayer: acc.renderLayer,
    vertexCount: acc.vertexCount,
    triangleCount: acc.triangleCount,
    bounds: finalizeBox(acc.bounds),
    positions: new Float32Array(acc.positions),
    uvs: new Uint8Array(acc.uvs),
    colors: new Uint8Array(acc.colors),
    paletteIndices: new Uint16Array(acc.paletteIndices),
    indices: new Uint16Array(acc.indices),
  });
}

interface OverlayGroundTriangle {
  readonly globalPolyIdx: number;
  readonly segLoopIdx: number;
  readonly unk5Low3: number;
  readonly vIdx: readonly [number, number, number];
  readonly verts: readonly [number, number, number, number, number, number, number, number, number];
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
}

interface PrimaryOverlayClassification {
  readonly polyIsOverlayBySegment: readonly Uint8Array[];
  readonly vertexLiftBySegment: readonly Float32Array[];
}

function overlayCellKey(cx: number, cz: number): number {
  return (cx + 32768) * 65536 + (cz + 32768);
}

function overlayTriangleHeightAtXZ(
  tri: OverlayGroundTriangle,
  px: number,
  pz: number,
): number | null {
  const v = tri.verts;
  const ax = v[0];
  const az = v[2];
  const bx = v[3];
  const bz = v[5];
  const cx = v[6];
  const cz = v[8];
  const det = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
  if (Math.abs(det) < 1e-9) {
    return null;
  }
  const l0 = ((bz - cz) * (px - cx) + (cx - bx) * (pz - cz)) / det;
  const l1 = ((cz - az) * (px - cx) + (ax - cx) * (pz - cz)) / det;
  const l2 = 1 - l0 - l1;
  const e = TRACK_OVERLAY_XZ_EPSILON;
  if (l0 < -e || l1 < -e || l2 < -e) {
    return null;
  }
  return l0 * v[1] + l1 * v[4] + l2 * v[7];
}

function transformSubMeshEngineVerts(subMesh: TroSubMesh, invScale: number): Float32Array {
  const engVerts = new Float32Array(subMesh.vertexCount * 3);
  for (let vi = 0; vi < subMesh.vertexCount; vi += 1) {
    const src = vi * 3;
    const rawX = subMesh.worldVerticesRaw[src] ?? 0;
    const rawY = subMesh.worldVerticesRaw[src + 1] ?? 0;
    const rawZ = subMesh.worldVerticesRaw[src + 2] ?? 0;
    engVerts[src] = rawX * invScale;
    engVerts[src + 1] = rawZ * invScale;
    engVerts[src + 2] = -rawY * invScale;
  }
  return engVerts;
}

/**
 * Classifies primary ground polygons whose centroids sit in `[-12 cm, +28 cm]` above a lower
 * `unk5 & 7` ground base (`dot >= 0.90`) as `'overlay'` and computes per-vertex chord-clearance
 * lift (`+1.5 cm`, capped at `+3.5 cm`) strictly for dipping/coplanar overlay vertices.
 */
function classifyPrimaryTrackOverlays(
  tro: TroFile,
  invScale: number,
  primaryEngVerts: readonly (Float32Array | null)[],
): PrimaryOverlayClassification {
  const polyIsOverlayBySegment: Uint8Array[] = [];
  const vertexLiftBySegment: Float32Array[] = [];
  const groundTris: OverlayGroundTriangle[] = [];
  const polyTriStart: number[] = [];
  const polyTriCount: number[] = [];
  const polyHasNonGround: number[] = [];
  const polySegmentAndLocal: { readonly segLoopIdx: number; readonly polyIdx: number }[] = [];

  for (let si = 0; si < tro.segments.length; si += 1) {
    const seg = tro.segments[si]!;
    const useSub0 = seg.subMesh0.vertexCount > 0;
    const sm = useSub0 ? seg.subMesh0 : seg.subMesh1.vertexCount > 0 ? seg.subMesh1 : null;
    const engVerts = primaryEngVerts[si] ?? null;

    if (sm === null || engVerts === null) {
      polyIsOverlayBySegment.push(new Uint8Array(0));
      vertexLiftBySegment.push(new Float32Array(0));
      continue;
    }

    polyIsOverlayBySegment.push(new Uint8Array(sm.polygons.length));
    vertexLiftBySegment.push(new Float32Array(sm.vertexCount));

    const reverseWinding = useSub0;
    for (let pi = 0; pi < sm.polygons.length; pi += 1) {
      const poly = sm.polygons[pi]!;
      const globalPolyIdx = polySegmentAndLocal.length;
      polySegmentAndLocal.push({ segLoopIdx: si, polyIdx: pi });
      const start = groundTris.length;
      polyTriStart.push(start);

      let nonGround = 0;
      const triCornerSets = poly.isQuad
        ? reverseWinding
          ? QUAD_TRIS_CW_TO_CCW
          : QUAD_TRIS_CCW
        : [reverseWinding ? TRI_CORNERS_CW_TO_CCW : TRI_CORNERS_CCW];

      const unk5Low3 = poly.unk5 & 7;
      for (const tri of triCornerSets) {
        const v0 = poly.vertices[tri[0]] ?? 0;
        const v1 = poly.vertices[tri[1]] ?? 0;
        const v2 = poly.vertices[tri[2]] ?? 0;
        const b0 = v0 * 3;
        const b1 = v1 * 3;
        const b2 = v2 * 3;
        const x0 = engVerts[b0] ?? 0;
        const y0 = engVerts[b0 + 1] ?? 0;
        const z0 = engVerts[b0 + 2] ?? 0;
        const x1 = engVerts[b1] ?? 0;
        const y1 = engVerts[b1 + 1] ?? 0;
        const z1 = engVerts[b1 + 2] ?? 0;
        const x2 = engVerts[b2] ?? 0;
        const y2 = engVerts[b2 + 1] ?? 0;
        const z2 = engVerts[b2 + 2] ?? 0;

        const ex1 = x1 - x0;
        const ey1 = y1 - y0;
        const ez1 = z1 - z0;
        const ex2 = x2 - x0;
        const ey2 = y2 - y0;
        const ez2 = z2 - z0;
        const cx = ey1 * ez2 - ez1 * ey2;
        const cy = ez1 * ex2 - ex1 * ez2;
        const cz = ex1 * ey2 - ey1 * ex2;
        const len = Math.hypot(cx, cy, cz);
        if (!Number.isFinite(len) || len <= 1e-8) {
          continue;
        }
        const invLen = 1 / len;
        const ny = cy * invLen;
        if (ny < TRACK_OVERLAY_MIN_NORMAL_Y) {
          nonGround = 1;
          continue;
        }
        groundTris.push({
          globalPolyIdx,
          segLoopIdx: si,
          unk5Low3,
          vIdx: [v0, v1, v2],
          verts: [x0, y0, z0, x1, y1, z1, x2, y2, z2],
          nx: cx * invLen,
          ny,
          nz: cz * invLen,
          cx: (x0 + x1 + x2) / 3,
          cy: (y0 + y1 + y2) / 3,
          cz: (z0 + z1 + z2) / 3,
        });
      }

      polyTriCount.push(groundTris.length - start);
      polyHasNonGround.push(nonGround);
    }
  }

  if (groundTris.length === 0) {
    return { polyIsOverlayBySegment, vertexLiftBySegment };
  }

  const grid = new Map<number, number[]>();
  const cellOf = (v: number): number => Math.floor(v / TRACK_OVERLAY_GRID_CELL_METERS);
  for (let ti = 0; ti < groundTris.length; ti += 1) {
    const v = groundTris[ti]!.verts;
    const minCx = cellOf(Math.min(v[0], v[3], v[6]));
    const maxCx = cellOf(Math.max(v[0], v[3], v[6]));
    const minCz = cellOf(Math.min(v[2], v[5], v[8]));
    const maxCz = cellOf(Math.max(v[2], v[5], v[8]));
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = overlayCellKey(cx, cz);
        const cell = grid.get(key);
        if (cell === undefined) {
          grid.set(key, [ti]);
        } else {
          cell.push(ti);
        }
      }
    }
  }

  const findHighestLowerBaseY = (
    cand: OverlayGroundTriangle,
    px: number,
    py: number,
    pz: number,
    requireBaseLayerOnly: boolean,
    polyOverlayMask: Uint8Array,
  ): number | null => {
    const cell = grid.get(overlayCellKey(cellOf(px), cellOf(pz)));
    if (cell === undefined) {
      return null;
    }
    let bestBaseH: number | null = null;
    for (const bi of cell) {
      const base = groundTris[bi]!;
      if (base.globalPolyIdx === cand.globalPolyIdx) {
        continue;
      }
      if (base.unk5Low3 >= cand.unk5Low3) {
        continue;
      }
      if (requireBaseLayerOnly && polyOverlayMask[base.globalPolyIdx] === 1) {
        continue;
      }
      if (cand.nx * base.nx + cand.ny * base.ny + cand.nz * base.nz < TRACK_OVERLAY_MIN_NORMAL_DOT) {
        continue;
      }
      const h = overlayTriangleHeightAtXZ(base, px, pz);
      if (h === null) {
        continue;
      }
      const gap = py - h;
      if (gap < TRACK_OVERLAY_MIN_GAP_METERS || gap > TRACK_OVERLAY_MAX_GAP_METERS) {
        continue;
      }
      if (bestBaseH === null || h > bestBaseH) {
        bestBaseH = h;
      }
    }
    return bestBaseH;
  };

  // Pass 1: classify overlay polygons when all non-degenerate triangles are ground and supported at centroid
  const polyCount = polySegmentAndLocal.length;
  const polyOverlayMask = new Uint8Array(polyCount);
  for (let gp = 0; gp < polyCount; gp += 1) {
    const count = polyTriCount[gp] ?? 0;
    if (count === 0 || polyHasNonGround[gp] === 1) {
      continue;
    }
    const start = polyTriStart[gp] ?? 0;
    let allSupported = true;
    for (let k = 0; k < count; k += 1) {
      const tri = groundTris[start + k]!;
      const baseH = findHighestLowerBaseY(tri, tri.cx, tri.cy, tri.cz, false, polyOverlayMask);
      if (baseH === null) {
        allSupported = false;
        break;
      }
    }
    if (allSupported) {
      polyOverlayMask[gp] = 1;
      const meta = polySegmentAndLocal[gp]!;
      polyIsOverlayBySegment[meta.segLoopIdx]![meta.polyIdx] = 1;
    }
  }

  // Pass 2: compute seam-consistent per-vertex chord-clearance lift strictly for dipping/coplanar overlay vertices
  void invScale;
  for (let gp = 0; gp < polyCount; gp += 1) {
    if (polyOverlayMask[gp] !== 1) {
      continue;
    }
    const start = polyTriStart[gp] ?? 0;
    const count = polyTriCount[gp] ?? 0;
    for (let k = 0; k < count; k += 1) {
      const tri = groundTris[start + k]!;
      const lifts = vertexLiftBySegment[tri.segLoopIdx]!;
      const baseHC = findHighestLowerBaseY(tri, tri.cx, tri.cy, tri.cz, true, polyOverlayMask);
      const reqCentroid =
        baseHC !== null ? Math.max(0, baseHC + TRACK_OVERLAY_MIN_CLEARANCE_METERS - tri.cy) : 0;

      for (let corner = 0; corner < 3; corner += 1) {
        const vx = tri.verts[corner * 3] ?? 0;
        const vy = tri.verts[corner * 3 + 1] ?? 0;
        const vz = tri.verts[corner * 3 + 2] ?? 0;
        const baseHK = findHighestLowerBaseY(tri, vx, vy, vz, true, polyOverlayMask);
        const reqVert =
          baseHK !== null ? Math.max(0, baseHK + TRACK_OVERLAY_MIN_CLEARANCE_METERS - vy) : 0;
        const needed = Math.min(TRACK_OVERLAY_MAX_LIFT_METERS, Math.max(reqVert, reqCentroid));
        const vi = tri.vIdx[corner]!;
        if (needed > (lifts[vi] ?? 0)) {
          lifts[vi] = needed;
        }
      }
    }
  }

  return { polyIsOverlayBySegment, vertexLiftBySegment };
}

function convertSubMeshToParts(
  subMesh: TroSubMesh,
  segmentIndex: number,
  subMeshRole: Exclude<TrackSubMeshRole, 'empty'>,
  reverseSourceWinding: boolean,
  uvTable: readonly TroUvEntry[],
  uvMode: TrackUvMode,
  uvToPageIndex: Int32Array | null,
  uvToPaletteIndex: Int32Array | null,
  cullingMode: TrackCullingMode,
  invScale: number,
  out: TrackMeshPart[],
  preTransformedVerts?: Float32Array,
  polyIsOverlay?: Uint8Array,
  overlayVertexLifts?: Float32Array,
): void {
  if (subMesh.polygons.length === 0 || subMesh.vertexCount === 0) {
    return;
  }

  // Pre-transform sub-mesh vertices once into engine right-handed +Y up coordinates (det = +1).
  const engVerts = preTransformedVerts ?? transformSubMeshEngineVerts(subMesh, invScale);

  const batches = new Map<string, PartAccumulator>();

  const pushPolygonTriangles = (poly: TroPolygon, polyIndex: number): void => {
    const textured = poly.isTextured;
    const texturePageIndex =
      textured && uvToPageIndex !== null ? (uvToPageIndex[poly.uvIndex] ?? 0) : null;
    const paletteIndex =
      textured && uvToPaletteIndex !== null ? Math.max(0, uvToPaletteIndex[poly.uvIndex] ?? 0) : 0;
    const uvHalf = textured ? selectUvHalf(uvTable[poly.uvIndex]!, uvMode) : null;
    const renderLayer: TrackRenderLayer =
      polyIsOverlay !== undefined && polyIsOverlay[polyIndex] === 1 ? 'overlay' : 'base';

    const batchKey = `${textured ? 'T' : 'U'}:${String(texturePageIndex ?? -1)}:${cullingMode}:${renderLayer}`;
    let acc = batches.get(batchKey);
    if (acc === undefined) {
      acc = createAccumulator(textured, texturePageIndex, cullingMode, renderLayer);
      batches.set(batchKey, acc);
    }

    const triCornerSets = poly.isQuad
      ? reverseSourceWinding
        ? QUAD_TRIS_CW_TO_CCW
        : QUAD_TRIS_CCW
      : [reverseSourceWinding ? TRI_CORNERS_CW_TO_CCW : TRI_CORNERS_CCW];

    const maxAddedVerts = poly.isQuad ? 4 : 3;
    if (acc.vertexCount + maxAddedVerts > MAX_PART_VERTICES) {
      flushAccumulator(acc, segmentIndex, subMeshRole, out);
      acc = createAccumulator(textured, texturePageIndex, cullingMode, renderLayer);
      batches.set(batchKey, acc);
    }

    const addCorner = (cornerIdx: number): number => {
      const vIdx = poly.vertices[cornerIdx] ?? 0;
      const color = poly.isGouraud ? poly.colors[cornerIdx]! : poly.colors[0]!;
      const u = uvHalf !== null ? (uvHalf.u[cornerIdx] ?? 0) : 0;
      const v = uvHalf !== null ? (uvHalf.v[cornerIdx] ?? 0) : 0;

      const dedupeKey = `${String(vIdx)}:${String(u)}:${String(v)}:${String(color.r)}:${String(color.g)}:${String(color.b)}:${String(paletteIndex)}`;
      const existing = acc.vertexDedupe.get(dedupeKey);
      if (existing !== undefined) {
        return existing;
      }

      const outVertIdx = acc.vertexCount;
      acc.vertexDedupe.set(dedupeKey, outVertIdx);

      const pBase = vIdx * 3;
      const px = engVerts[pBase] ?? 0;
      const liftY =
        renderLayer === 'overlay' && overlayVertexLifts !== undefined
          ? (overlayVertexLifts[vIdx] ?? 0)
          : 0;
      const py = (engVerts[pBase + 1] ?? 0) + liftY;
      const pz = engVerts[pBase + 2] ?? 0;

      acc.positions.push(px, py, pz);
      acc.uvs.push(u, v);
      acc.colors.push(color.r, color.g, color.b);
      acc.paletteIndices.push(paletteIndex);
      expandMutableBox(acc.bounds, px, py, pz);
      acc.vertexCount += 1;
      return outVertIdx;
    };

    for (const tri of triCornerSets) {
      const i0 = addCorner(tri[0]);
      const i1 = addCorner(tri[1]);
      const i2 = addCorner(tri[2]);
      acc.indices.push(i0, i1, i2);
      acc.triangleCount += 1;
    }
  };

  for (let pi = 0; pi < subMesh.polygons.length; pi += 1) {
    pushPolygonTriangles(subMesh.polygons[pi]!, pi);
  }

  for (const acc of batches.values()) {
    flushAccumulator(acc, segmentIndex, subMeshRole, out);
  }
}

/**
 * Converts a parsed `.tro` track geometry file (and optional `.trp` texture pack) into a
 * renderer-ready `TrackModel` with normalized `gl.CCW` winding, right-handed `+Y` up coordinates,
 * per-segment AABBs, and texture-page-batched `TrackMeshPart`s using per-vertex `paletteIndices`.
 *
 * @evidence E3 (geometry, winding, VRAM/UV mapping) / E1 (`unitsPerMeter = 64`)
 */
export function buildTrackModel(
  tro: TroFile,
  trp?: TrpTexturePack,
  options: BuildTrackModelOptions = {},
): TrackModel {
  const unitsPerMeter = options.unitsPerMeter ?? TRO_UNITS_PER_METER;
  if (!Number.isFinite(unitsPerMeter) || unitsPerMeter <= 0) {
    throw new RangeError(
      `unitsPerMeter must be a positive finite number, got ${String(unitsPerMeter)}.`,
    );
  }

  const uvMode = options.uvMode ?? 'hires';
  const cullingMode = options.cullingMode ?? 'ccw';
  const includeLod1 = options.includeLod1 ?? true;
  const strictVram = options.strictVram ?? true;
  const invScale = 1 / unitsPerMeter;

  const warnings: string[] = [...tro.warnings];
  let textureAtlas: TrackTextureAtlas | null = null;
  let uvToPageIndex: Int32Array | null = null;
  let uvToPaletteIndex: Int32Array | null = null;

  if (trp !== undefined) {
    warnings.push(...trp.warnings);
    const built = buildTextureAtlas(tro, trp, uvMode, includeLod1, strictVram);
    textureAtlas = built.atlas;
    uvToPageIndex = built.uvToPageIndex;
    uvToPaletteIndex = built.uvToPaletteIndex;
    warnings.push(...built.warnings);
  }

  const primaryEngVerts: (Float32Array | null)[] = tro.segments.map((seg) => {
    const sm =
      seg.subMesh0.vertexCount > 0
        ? seg.subMesh0
        : seg.subMesh1.vertexCount > 0
          ? seg.subMesh1
          : null;
    return sm !== null ? transformSubMeshEngineVerts(sm, invScale) : null;
  });
  const overlayClass = classifyPrimaryTrackOverlays(tro, invScale, primaryEngVerts);

  const render: TrackMeshPart[] = [];
  const lod1Render: TrackMeshPart[] = [];
  const segments: TrackSegmentInfo[] = [];
  const trackBounds = createEmptyMutableBox();

  for (let segLoopIdx = 0; segLoopIdx < tro.segments.length; segLoopIdx += 1) {
    const seg = tro.segments[segLoopIdx]!;
    const primaryPartStart = render.length;
    const segBox = createEmptyMutableBox();
    let subMeshRole: Exclude<TrackSubMeshRole, 'lod1'> = 'empty';
    const segEngVerts = primaryEngVerts[segLoopIdx] ?? undefined;
    const segPolyIsOverlay = overlayClass.polyIsOverlayBySegment[segLoopIdx];
    const segOverlayLifts = overlayClass.vertexLiftBySegment[segLoopIdx];

    if (seg.subMesh0.vertexCount > 0) {
      subMeshRole = 'lod0';
      convertSubMeshToParts(
        seg.subMesh0,
        seg.segmentIndex,
        'lod0',
        true,
        tro.uvTable,
        uvMode,
        uvToPageIndex,
        uvToPaletteIndex,
        cullingMode,
        invScale,
        render,
        segEngVerts,
        segPolyIsOverlay,
        segOverlayLifts,
      );
    } else if (seg.subMesh1.vertexCount > 0) {
      subMeshRole = 'lod1-fallback';
      convertSubMeshToParts(
        seg.subMesh1,
        seg.segmentIndex,
        'lod1-fallback',
        false,
        tro.uvTable,
        uvMode,
        uvToPageIndex,
        uvToPaletteIndex,
        cullingMode,
        invScale,
        render,
        segEngVerts,
        segPolyIsOverlay,
        segOverlayLifts,
      );
    }

    const primaryPartCount = render.length - primaryPartStart;
    for (let i = primaryPartStart; i < render.length; i += 1) {
      mergeMutableBoxes(segBox, render[i]!.bounds);
    }

    const lod1PartStart = lod1Render.length;
    const hasLod1 = includeLod1 && seg.subMesh1.vertexCount > 0;
    if (hasLod1) {
      convertSubMeshToParts(
        seg.subMesh1,
        seg.segmentIndex,
        'lod1',
        false,
        tro.uvTable,
        uvMode,
        uvToPageIndex,
        uvToPaletteIndex,
        cullingMode,
        invScale,
        lod1Render,
      );
    }
    const lod1PartCount = lod1Render.length - lod1PartStart;

    const centerlineCenter = troRawToEngineVec3(
      seg.centerlineCenterRaw.x,
      seg.centerlineCenterRaw.y,
      seg.centerlineCenterRaw.z,
      unitsPerMeter,
    );
    const centerlineStart = troRawToEngineVec3(
      seg.centerlineStartRaw.x,
      seg.centerlineStartRaw.y,
      seg.centerlineStartRaw.z,
      unitsPerMeter,
    );

    const bounds = finalizeBox(segBox, centerlineCenter);
    if (primaryPartCount > 0) {
      mergeMutableBoxes(trackBounds, bounds);
    }

    segments.push({
      segmentIndex: seg.segmentIndex,
      prevSegment: seg.prevSegment,
      nextSegment: seg.nextSegment,
      bounds,
      subMeshRole,
      hasLod1,
      centerlineStart,
      centerlineCenter,
      cellOriginRaw: seg.cellOriginRaw,
      primaryPartStart,
      primaryPartCount,
      lod1PartStart,
      lod1PartCount,
    });
  }

  const collision =
    options.includeCollision === true ? buildCollisionMesh(tro, { unitsPerMeter }) : undefined;

  return {
    coordinateSystem: {
      right: '+X',
      up: '+Y',
      forward: '-Z',
      unitsPerMeter,
      unitMeters: invScale,
      windingOrder: 'ccw',
    },
    render,
    lod1Render,
    segments,
    bounds: finalizeBox(trackBounds),
    textureAtlas,
    ...(collision !== undefined ? { collision } : {}),
    startGrid: [],
    checkpoints: [],
    trackLengthMeters: tro.trackLengthRaw / (1024 * unitsPerMeter),
    warnings,
  };
}
