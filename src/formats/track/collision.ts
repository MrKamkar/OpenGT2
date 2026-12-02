import {
  COLLISION_SURFACE_CEILING,
  COLLISION_SURFACE_GROUND,
  COLLISION_SURFACE_WALL,
  TRO_UNITS_PER_METER,
  TRO_WALL_NORMAL_SCALE,
  type CollisionMesh,
  type CollisionRaycastHit,
  type CollisionSegmentRange,
  type CollisionSurfaceType,
  type CollisionWallBarrier,
  type TrackBoundingBox,
  type TroFile,
  type TroSubMesh,
  type Vec3,
  troRawToEngineVec3,
} from './types';

export const DEFAULT_GROUND_MIN_NORMAL_Y = 0.5;
export const DEFAULT_CEILING_MAX_NORMAL_Y = -0.5;
export const DEFAULT_DEGENERATE_AREA_EPSILON = 1e-8;
const RAYCAST_EPSILON = 1e-7;

const TRI_CW_TO_CCW = [0, 2, 1] as const;
const TRI_CCW = [0, 1, 2] as const;
const QUAD_CW_TO_CCW = [
  [0, 2, 1],
  [0, 3, 2],
] as const;
const QUAD_CCW = [
  [0, 1, 2],
  [0, 2, 3],
] as const;

export interface SurfaceClassificationOptions {
  readonly groundMinNormalY?: number;
  readonly ceilingMaxNormalY?: number;
}

export interface BuildCollisionMeshOptions extends SurfaceClassificationOptions {
  readonly unitsPerMeter?: number;
  /** Max height of floating road-marking overlays excluded from collision (default 0.15 m). */
  readonly maxDecalHeightMeters?: number;
  readonly degenerateAreaEpsilon?: number;
}

export interface CollisionRaycastOptions {
  readonly doubleSided?: boolean;
  readonly surfaceFilter?: readonly CollisionSurfaceType[];
}

/**
 * Classifies a unit triangle normal's vertical `Y` component into `'ground'`, `'wall'`, or `'ceiling'`.
 */
export function classifySurfaceNormalY(
  normalY: number,
  options: SurfaceClassificationOptions = {},
): CollisionSurfaceType {
  const groundMin = options.groundMinNormalY ?? DEFAULT_GROUND_MIN_NORMAL_Y;
  const ceilingMax = options.ceilingMaxNormalY ?? DEFAULT_CEILING_MAX_NORMAL_Y;
  if (normalY >= groundMin) {
    return 'ground';
  }
  if (normalY <= ceilingMax) {
    return 'ceiling';
  }
  return 'wall';
}

export function surfaceTypeToCode(surfaceType: CollisionSurfaceType): number {
  switch (surfaceType) {
    case 'ground':
      return COLLISION_SURFACE_GROUND;
    case 'wall':
      return COLLISION_SURFACE_WALL;
    case 'ceiling':
      return COLLISION_SURFACE_CEILING;
  }
}

export function surfaceCodeToType(code: number): CollisionSurfaceType {
  switch (code) {
    case COLLISION_SURFACE_GROUND:
      return 'ground';
    case COLLISION_SURFACE_WALL:
      return 'wall';
    case COLLISION_SURFACE_CEILING:
      return 'ceiling';
    default:
      throw new RangeError(`Unknown collision surface code: ${String(code)}.`);
  }
}

function createEmptyBox(): {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
} {
  return {
    minX: Infinity,
    minY: Infinity,
    minZ: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
    maxZ: -Infinity,
  };
}

function expandBox(
  box: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number },
  x: number,
  y: number,
  z: number,
): void {
  if (x < box.minX) box.minX = x;
  if (x > box.maxX) box.maxX = x;
  if (y < box.minY) box.minY = y;
  if (y > box.maxY) box.maxY = y;
  if (z < box.minZ) box.minZ = z;
  if (z > box.maxZ) box.maxZ = z;
}

function finalizeBox(
  box: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number },
  fallback?: Vec3,
): TrackBoundingBox {
  if (box.minX === Infinity) {
    const p = fallback ?? { x: 0, y: 0, z: 0 };
    return { min: { ...p }, max: { ...p } };
  }
  return {
    min: { x: box.minX, y: box.minY, z: box.minZ },
    max: { x: box.maxX, y: box.maxY, z: box.maxZ },
  };
}

function transformSubMeshVertices(subMesh: TroSubMesh, invScale: number): Float32Array {
  const out = new Float32Array(subMesh.vertexCount * 3);
  for (let vi = 0; vi < subMesh.vertexCount; vi += 1) {
    const src = vi * 3;
    const rawX = subMesh.worldVerticesRaw[src] ?? 0;
    const rawY = subMesh.worldVerticesRaw[src + 1] ?? 0;
    const rawZ = subMesh.worldVerticesRaw[src + 2] ?? 0;
    out[src] = rawX * invScale;
    out[src + 1] = rawZ * invScale;
    out[src + 2] = -rawY * invScale;
  }
  return out;
}

function makeUndirectedEdgeKey(a: number, b: number): string {
  return a < b ? `${String(a)}:${String(b)}` : `${String(b)}:${String(a)}`;
}

interface GroundEdgeRef {
  sumX: number;
  sumZ: number;
  count: number;
  hasPos: boolean;
  hasNeg: boolean;
}

function addGroundTriangleEdgeRefs(
  edgeRefs: Map<string, GroundEdgeRef>,
  v0: number,
  v1: number,
  v2: number,
  engVerts: Float32Array,
): void {
  const edges: readonly (readonly [number, number, number])[] = [
    [v0, v1, v2],
    [v1, v2, v0],
    [v2, v0, v1],
  ];
  for (const [a, b, opp] of edges) {
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    const loBase = lo * 3;
    const hiBase = hi * 3;
    const oppBase = opp * 3;
    const loX = engVerts[loBase] ?? 0;
    const loZ = engVerts[loBase + 2] ?? 0;
    const hiX = engVerts[hiBase] ?? 0;
    const hiZ = engVerts[hiBase + 2] ?? 0;
    const ox = engVerts[oppBase] ?? 0;
    const oz = engVerts[oppBase + 2] ?? 0;
    const ex = hiX - loX;
    const ez = hiZ - loZ;
    const side = (ox - loX) * -ez + (oz - loZ) * ex;
    const pos = side > 1e-4;
    const neg = side < -1e-4;
    const key = makeUndirectedEdgeKey(a, b);
    const existing = edgeRefs.get(key);
    if (existing === undefined) {
      edgeRefs.set(key, { sumX: ox, sumZ: oz, count: 1, hasPos: pos, hasNeg: neg });
    } else {
      existing.sumX += ox;
      existing.sumZ += oz;
      existing.count += 1;
      if (pos) existing.hasPos = true;
      if (neg) existing.hasNeg = true;
    }
  }
}

function orientHorizontalNormalInward(
  nx: number,
  nz: number,
  startX: number,
  startZ: number,
  endX: number,
  endZ: number,
  refX: number,
  refZ: number,
): readonly [number, number] {
  const midX = (startX + endX) * 0.5;
  const midZ = (startZ + endZ) * 0.5;
  const dot = (refX - midX) * nx + (refZ - midZ) * nz;
  if (dot < 0) {
    return [-nx, -nz];
  }
  return [nx, nz];
}

/** Default max height (m) of a flat/arched road-marking overlay above the asphalt it sits on. */
export const DEFAULT_MAX_DECAL_HEIGHT_METERS = 0.28;
/** Minimum height (m) above the base so exactly coplanar seams are never treated as decals. */
const DECAL_MIN_HEIGHT_METERS = 0.005;
/** Lower vertical gap tolerance (m) for decal vertices that touch a curved/segmented road base. */
const DECAL_VERTEX_TOUCH_MIN_GAP_METERS = -0.01;
/** Minimum normal alignment between a decal and its base triangle (covers banked curves). */
const DECAL_MIN_NORMAL_DOT = 0.94;
const DECAL_XZ_EPSILON = 1e-4;
const TRO_SURFACE_CODE_ASPHALT = 0;
/** Minimum normal alignment (20 deg dihedral) for averaging adjacent asphalt vertex normals. */
const SMOOTH_ASPHALT_MIN_NORMAL_DOT = Math.cos((20 * Math.PI) / 180);
const COPLANAR_NORMAL_DOT_THRESHOLD = 1 - 1e-10;

interface CandidateTriangle {
  readonly verts: readonly [number, number, number, number, number, number, number, number, number];
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly surfaceType: CollisionSurfaceType;
  readonly surfaceCode: number;
  readonly vIdx: readonly [number, number, number];
}

/** Returns the base plane height at (px, pz) when the point lies inside the triangle's XZ projection, else `null`. */
function triangleHeightAtXZ(tri: CandidateTriangle, px: number, pz: number): number | null {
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
  const e = DECAL_XZ_EPSILON;
  if (l0 < -e || l1 < -e || l2 < -e) {
    return null;
  }
  return l0 * v[1] + l1 * v[4] + l2 * v[7];
}

const DECAL_GRID_CELL_METERS = 8;

function decalCellKey(cx: number, cz: number): number {
  return (cx + 32768) * 65536 + (cz + 32768);
}

/**
 * Flags thin, flat overlay triangles (painted road markings) that float a few centimeters above
 * a continuous asphalt ground triangle (any segment). Only ground-classified, asphalt-coded
 * triangles can be flagged, and a base must be a different, near-parallel asphalt ground
 * triangle whose XZ projection contains the sample point with a vertical gap in
 * `(0.005, maxDecalHeight]` m. A triangle is flagged when either every vertex is supported, or
 * its centroid and at least one vertex are supported (decal partially overhanging the road
 * edge or touching the asphalt). Bases are always evaluated against the unfiltered set, so the
 * lowest layer of any stack is never removed. Kerbs, ramps, bridges/overpasses (large vertical
 * gaps) and neighbouring seams (no XZ overlap) are never flagged. Heuristic (E2): no binary
 * decal flag is verified in `.tro`.
 *
 * @returns One byte per input triangle (`1` = excluded from collision).
 */
function markStackedDecalTriangles(
  tris: readonly CandidateTriangle[],
  maxDecalHeight: number = DEFAULT_MAX_DECAL_HEIGHT_METERS,
): Uint8Array {
  const flags = new Uint8Array(tris.length);
  if (!(maxDecalHeight > DECAL_MIN_HEIGHT_METERS)) {
    return flags;
  }
  const bases: number[] = [];
  const grid = new Map<number, number[]>();
  const cellOf = (v: number): number => Math.floor(v / DECAL_GRID_CELL_METERS);
  for (let i = 0; i < tris.length; i += 1) {
    const t = tris[i];
    if (t === undefined || t.surfaceType !== 'ground' || t.surfaceCode !== TRO_SURFACE_CODE_ASPHALT) {
      continue;
    }
    bases.push(i);
    const v = t.verts;
    const minCx = cellOf(Math.min(v[0], v[3], v[6]));
    const maxCx = cellOf(Math.max(v[0], v[3], v[6]));
    const minCz = cellOf(Math.min(v[2], v[5], v[8]));
    const maxCz = cellOf(Math.max(v[2], v[5], v[8]));
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      for (let cz = minCz; cz <= maxCz; cz += 1) {
        const key = decalCellKey(cx, cz);
        const cell = grid.get(key);
        if (cell === undefined) {
          grid.set(key, [i]);
        } else {
          cell.push(i);
        }
      }
    }
  }

  const supportKind = (
    cand: CandidateTriangle,
    selfIndex: number,
    px: number,
    py: number,
    pz: number,
    requireUnflaggedBase: boolean,
  ): 0 | 1 | 2 => {
    const cell = grid.get(decalCellKey(cellOf(px), cellOf(pz)));
    if (cell === undefined) return 0;
    let best: 0 | 1 | 2 = 0;
    for (const bi of cell) {
      if (bi === selfIndex) continue;
      if (requireUnflaggedBase && flags[bi] === 1) continue;
      const base = tris[bi];
      if (base === undefined) continue;
      if (cand.nx * base.nx + cand.ny * base.ny + cand.nz * base.nz < DECAL_MIN_NORMAL_DOT) {
        continue;
      }
      const h = triangleHeightAtXZ(base, px, pz);
      if (h === null) continue;
      const gap = py - h;
      if (gap > DECAL_MIN_HEIGHT_METERS && gap <= maxDecalHeight) {
        return 2;
      }
      if (gap >= DECAL_VERTEX_TOUCH_MIN_GAP_METERS && gap <= DECAL_MIN_HEIGHT_METERS) {
        best = 1;
      }
    }
    return best;
  };

  for (const ci of bases) {
    const cand = tris[ci];
    if (cand === undefined) continue;
    const v = cand.verts;
    let elevatedVerts = 0;
    let touchingOrElevatedVerts = 0;
    for (let k = 0; k < 3; k += 1) {
      const kind = supportKind(cand, ci, v[k * 3] ?? 0, v[k * 3 + 1] ?? 0, v[k * 3 + 2] ?? 0, false);
      if (kind === 2) elevatedVerts += 1;
      if (kind >= 1) touchingOrElevatedVerts += 1;
    }
    if (elevatedVerts === 0 && touchingOrElevatedVerts < 2) continue;
    if (
      supportKind(
        cand,
        ci,
        (v[0] + v[3] + v[6]) / 3,
        (v[1] + v[4] + v[7]) / 3,
        (v[2] + v[5] + v[8]) / 3,
        false,
      ) === 2
    ) {
      flags[ci] = 1;
    }
  }

  for (let pass = 0; pass < 4; pass += 1) {
    let changed = false;
    for (const ci of bases) {
      if (flags[ci] !== 1) continue;
      const cand = tris[ci];
      if (cand === undefined) continue;
      const v = cand.verts;
      if (
        supportKind(
          cand,
          ci,
          (v[0] + v[3] + v[6]) / 3,
          (v[1] + v[4] + v[7]) / 3,
          (v[2] + v[5] + v[8]) / 3,
          true,
        ) !== 2
      ) {
        flags[ci] = 0;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return flags;
}

/**
 * Computes area-weighted smoothed per-triangle-vertex unit normals for continuous asphalt
 * ground triangles (`surfaceCode === 0`) within a 20 deg dihedral threshold. Coplanar
 * neighborhoods preserve bit-exact face normals, and non-asphalt/wall/ceiling triangles keep
 * their flat face normals.
 */
function buildSmoothAsphaltVertexNormals(
  vertices: Float32Array,
  normals: Float32Array,
  surfaceTypes: Uint8Array,
  groundMaterials: Uint8Array,
  triangleCount: number,
  unitsPerMeter: number,
): Float32Array {
  const out = new Float32Array(triangleCount * 9);
  const vertTris = new Map<string, number[]>();
  const areas = new Float32Array(triangleCount);
  const makeQuantizedKey = (x: number, y: number, z: number): string =>
    `${String(Math.round(x * unitsPerMeter))},${String(Math.round(y * unitsPerMeter))},${String(Math.round(z * unitsPerMeter))}`;

  for (let ti = 0; ti < triangleCount; ti += 1) {
    const nb = ti * 3;
    const nx = normals[nb] ?? 0;
    const ny = normals[nb + 1] ?? 1;
    const nz = normals[nb + 2] ?? 0;
    const vb = ti * 9;
    out[vb] = nx;
    out[vb + 1] = ny;
    out[vb + 2] = nz;
    out[vb + 3] = nx;
    out[vb + 4] = ny;
    out[vb + 5] = nz;
    out[vb + 6] = nx;
    out[vb + 7] = ny;
    out[vb + 8] = nz;

    if (
      surfaceTypes[ti] !== COLLISION_SURFACE_GROUND ||
      groundMaterials[ti] !== TRO_SURFACE_CODE_ASPHALT
    ) {
      continue;
    }

    const x0 = vertices[vb] ?? 0;
    const y0 = vertices[vb + 1] ?? 0;
    const z0 = vertices[vb + 2] ?? 0;
    const e1x = (vertices[vb + 3] ?? 0) - x0;
    const e1y = (vertices[vb + 4] ?? 0) - y0;
    const e1z = (vertices[vb + 5] ?? 0) - z0;
    const e2x = (vertices[vb + 6] ?? 0) - x0;
    const e2y = (vertices[vb + 7] ?? 0) - y0;
    const e2z = (vertices[vb + 8] ?? 0) - z0;
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    areas[ti] = 0.5 * Math.hypot(cx, cy, cz);

    for (let k = 0; k < 3; k += 1) {
      const key = makeQuantizedKey(
        vertices[vb + k * 3] ?? 0,
        vertices[vb + k * 3 + 1] ?? 0,
        vertices[vb + k * 3 + 2] ?? 0,
      );
      const list = vertTris.get(key);
      if (list === undefined) {
        vertTris.set(key, [ti]);
      } else {
        list.push(ti);
      }
    }
  }

  for (let ti = 0; ti < triangleCount; ti += 1) {
    if (
      surfaceTypes[ti] !== COLLISION_SURFACE_GROUND ||
      groundMaterials[ti] !== TRO_SURFACE_CODE_ASPHALT
    ) {
      continue;
    }
    const nb = ti * 3;
    const fnx = normals[nb] ?? 0;
    const fny = normals[nb + 1] ?? 1;
    const fnz = normals[nb + 2] ?? 0;
    const vb = ti * 9;

    for (let k = 0; k < 3; k += 1) {
      const key = makeQuantizedKey(
        vertices[vb + k * 3] ?? 0,
        vertices[vb + k * 3 + 1] ?? 0,
        vertices[vb + k * 3 + 2] ?? 0,
      );
      const neighbors = vertTris.get(key);
      if (neighbors === undefined || neighbors.length <= 1) {
        continue;
      }

      let allMatch = true;
      let sx = 0;
      let sy = 0;
      let sz = 0;
      for (const oi of neighbors) {
        const onb = oi * 3;
        const onx = normals[onb] ?? 0;
        const ony = normals[onb + 1] ?? 1;
        const onz = normals[onb + 2] ?? 0;
        const dot = fnx * onx + fny * ony + fnz * onz;
        if (dot >= SMOOTH_ASPHALT_MIN_NORMAL_DOT) {
          if (dot < COPLANAR_NORMAL_DOT_THRESHOLD) {
            allMatch = false;
          }
          const weight = Math.max(0.05, areas[oi] ?? 0);
          sx += onx * weight;
          sy += ony * weight;
          sz += onz * weight;
        }
      }

      if (!allMatch) {
        const len = Math.hypot(sx, sy, sz);
        if (len > 1e-6) {
          out[vb + k * 3] = sx / len;
          out[vb + k * 3 + 1] = sy / len;
          out[vb + k * 3 + 2] = sz / len;
        }
      }
    }
  }

  return out;
}
/**
 * Builds a deterministic `CollisionMesh` from the E3 primary renderable track geometry
 * (`subMesh0`, falling back to `subMesh1` when `subMesh0` is empty) plus converted
 * E3 `subBlock98` 2D barrier walls (guaranteed inward-facing), indexed per segment
 * with world-space AABBs for M9.2 raycasting and wall containment.
 *
 * @evidence E3
 */
export function buildCollisionMesh(
  tro: TroFile,
  options: BuildCollisionMeshOptions = {},
): CollisionMesh {
  const unitsPerMeter = options.unitsPerMeter ?? TRO_UNITS_PER_METER;
  if (!Number.isFinite(unitsPerMeter) || unitsPerMeter <= 0) {
    throw new RangeError(
      `unitsPerMeter must be a positive finite number, got ${String(unitsPerMeter)}.`,
    );
  }
  const areaEps = options.degenerateAreaEpsilon ?? DEFAULT_DEGENERATE_AREA_EPSILON;
  const invScale = 1 / unitsPerMeter;

  const verticesList: number[] = [];
  const normalsList: number[] = [];
  const surfaceTypesList: number[] = [];
  const groundMaterialsList: number[] = [];
  const segmentIndicesList: number[] = [];
  const segments: CollisionSegmentRange[] = [];
  const wallBarriers: CollisionWallBarrier[] = [];
  const globalBox = createEmptyBox();
  let triangleCount = 0;

  interface PreparedSegment {
    readonly engVerts: Float32Array;
    readonly tris: CandidateTriangle[];
  }
  const prepared: (PreparedSegment | null)[] = [];
  const allTris: CandidateTriangle[] = [];
  const triFlagOffsets: number[] = [];
  for (const seg of tro.segments) {
    const useSub0 = seg.subMesh0.vertexCount > 0;
    const sm = useSub0 ? seg.subMesh0 : seg.subMesh1.vertexCount > 0 ? seg.subMesh1 : null;
    triFlagOffsets.push(allTris.length);
    if (sm === null || sm.polygons.length === 0) {
      prepared.push(null);
      continue;
    }
    const engVerts = transformSubMeshVertices(sm, invScale);
    const reverseWinding = useSub0;
    const segTris: CandidateTriangle[] = [];

    for (const poly of sm.polygons) {
      const triSets = poly.isQuad
        ? reverseWinding
          ? QUAD_CW_TO_CCW
          : QUAD_CCW
        : [reverseWinding ? TRI_CW_TO_CCW : TRI_CCW];

      for (const tri of triSets) {
        const vIdx0 = poly.vertices[tri[0]] ?? 0;
        const vIdx1 = poly.vertices[tri[1]] ?? 0;
        const vIdx2 = poly.vertices[tri[2]] ?? 0;
        const i0 = vIdx0 * 3;
        const i1 = vIdx1 * 3;
        const i2 = vIdx2 * 3;

        const x0 = engVerts[i0] ?? 0;
        const y0 = engVerts[i0 + 1] ?? 0;
        const z0 = engVerts[i0 + 2] ?? 0;
        const x1 = engVerts[i1] ?? 0;
        const y1 = engVerts[i1 + 1] ?? 0;
        const z1 = engVerts[i1 + 2] ?? 0;
        const x2 = engVerts[i2] ?? 0;
        const y2 = engVerts[i2 + 1] ?? 0;
        const z2 = engVerts[i2 + 2] ?? 0;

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
        if (!Number.isFinite(len) || len <= areaEps) {
          continue;
        }

        const invLen = 1 / len;
        const nx = cx * invLen;
        const ny = cy * invLen;
        const nz = cz * invLen;
        const surfaceType = classifySurfaceNormalY(ny, options);

        segTris.push({
          verts: [x0, y0, z0, x1, y1, z1, x2, y2, z2],
          ny,
          surfaceType,
          surfaceCode: poly.surfaceCode,
          vIdx: [vIdx0, vIdx1, vIdx2],
          nx,
          nz,
        });
      }
    }
    prepared.push({ engVerts, tris: segTris });
    for (const t of segTris) {
      allTris.push(t);
    }
  }
  const decalFlags = markStackedDecalTriangles(allTris, options.maxDecalHeightMeters);

  for (let segLoopIndex = 0; segLoopIndex < tro.segments.length; segLoopIndex += 1) {
    const seg = tro.segments[segLoopIndex]!;
    const triStart = triangleCount;
    const wallStart = wallBarriers.length;
    const segBox = createEmptyBox();

    const useSubMesh0 = seg.subMesh0.vertexCount > 0;
    const activeSubMesh = useSubMesh0
      ? seg.subMesh0
      : seg.subMesh1.vertexCount > 0
        ? seg.subMesh1
        : null;

    const groundEdgeRefs = new Map<string, GroundEdgeRef>();
    let segGroundSumX = 0;
    let segGroundSumZ = 0;
    let segGroundCount = 0;

    if (activeSubMesh !== null && activeSubMesh.polygons.length > 0) {
      const prep = prepared[segLoopIndex];
      if (prep === undefined || prep === null) {
        throw new Error('Internal error: missing prepared segment triangles.');
      }
      const engVerts = prep.engVerts;
      const segTris = prep.tris;
      const flagBase = triFlagOffsets[segLoopIndex] ?? 0;

      for (let ti = 0; ti < segTris.length; ti += 1) {
        const tri = segTris[ti];
        if (tri === undefined || decalFlags[flagBase + ti] === 1) {
          continue;
        }
        const [x0, y0, z0, x1, y1, z1, x2, y2, z2] = tri.verts;
        verticesList.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
        normalsList.push(tri.nx, tri.ny, tri.nz);
        surfaceTypesList.push(surfaceTypeToCode(tri.surfaceType));
        groundMaterialsList.push(tri.surfaceCode);
        segmentIndicesList.push(seg.segmentIndex);

        if (tri.surfaceType === 'ground') {
          segGroundSumX += (x0 + x1 + x2) / 3;
          segGroundSumZ += (z0 + z1 + z2) / 3;
          segGroundCount += 1;
          addGroundTriangleEdgeRefs(
            groundEdgeRefs,
            tri.vIdx[0],
            tri.vIdx[1],
            tri.vIdx[2],
            engVerts,
          );
        }

        expandBox(segBox, x0, y0, z0);
        expandBox(segBox, x1, y1, z1);
        expandBox(segBox, x2, y2, z2);
        triangleCount += 1;
      }
    }

    const centerlineFallback = troRawToEngineVec3(
      seg.centerlineCenterRaw.x,
      seg.centerlineCenterRaw.y,
      seg.centerlineCenterRaw.z,
      unitsPerMeter,
    );
    const defaultInwardRefX =
      segGroundCount > 0 ? segGroundSumX / segGroundCount : centerlineFallback.x;
    const defaultInwardRefZ =
      segGroundCount > 0 ? segGroundSumZ / segGroundCount : centerlineFallback.z;

    // Convert E3 subBlock98 2D barrier walls (indices into subMesh0 vertices) and enforce inward normals.
    if (seg.walls2D.length > 0 && seg.subMesh0.vertexCount > 0) {
      const sm0Verts = seg.subMesh0.worldVerticesRaw;
      for (const wall of seg.walls2D) {
        const b0 = wall.v0 * 3;
        const b1 = wall.v1 * 3;
        const start = troRawToEngineVec3(
          sm0Verts[b0] ?? 0,
          sm0Verts[b0 + 1] ?? 0,
          sm0Verts[b0 + 2] ?? 0,
          unitsPerMeter,
        );
        const end = troRawToEngineVec3(
          sm0Verts[b1] ?? 0,
          sm0Verts[b1 + 1] ?? 0,
          sm0Verts[b1 + 2] ?? 0,
          unitsPerMeter,
        );

        const segDx = end.x - start.x;
        const segDz = end.z - start.z;
        const segLen = Math.hypot(segDx, segDz);
        const rawNx = wall.nxFixed12 / TRO_WALL_NORMAL_SCALE;
        const rawNy = wall.nyFixed12 / TRO_WALL_NORMAL_SCALE;
        const nLen = Math.hypot(rawNx, rawNy);

        let nx = 0;
        let nz = 0;
        if (nLen > 1e-6) {
          nx = rawNx / nLen;
          nz = -rawNy / nLen;
        } else if (segLen > 1e-5) {
          nx = -segDz / segLen;
          nz = segDx / segLen;
        }

        if (nx !== 0 || nz !== 0) {
          const edgeRef = groundEdgeRefs.get(makeUndirectedEdgeKey(wall.v0, wall.v1));
          const midX = (start.x + end.x) * 0.5;
          const midZ = (start.z + end.z) * 0.5;
          let refX: number;
          let refZ: number;
          if (edgeRef !== undefined && edgeRef.hasPos !== edgeRef.hasNeg) {
            refX = edgeRef.sumX / edgeRef.count;
            refZ = edgeRef.sumZ / edgeRef.count;
          } else if (Math.hypot(defaultInwardRefX - midX, defaultInwardRefZ - midZ) >= 0.1) {
            refX = defaultInwardRefX;
            refZ = defaultInwardRefZ;
          } else {
            refX = centerlineFallback.x;
            refZ = centerlineFallback.z;
          }
          const [orientedNx, orientedNz] = orientHorizontalNormalInward(
            nx,
            nz,
            start.x,
            start.z,
            end.x,
            end.z,
            refX,
            refZ,
          );
          nx = orientedNx;
          nz = orientedNz;
        }

        wallBarriers.push({
          segmentIndex: seg.segmentIndex,
          start,
          end,
          normal: { x: nx, y: 0, z: nz },
        });
      }
    }

    const triSegCount = triangleCount - triStart;
    const bounds = finalizeBox(segBox, centerlineFallback);
    if (triSegCount > 0) {
      expandBox(globalBox, bounds.min.x, bounds.min.y, bounds.min.z);
      expandBox(globalBox, bounds.max.x, bounds.max.y, bounds.max.z);
    }

    segments.push({
      segmentIndex: seg.segmentIndex,
      bounds,
      triangleStart: triStart,
      triangleCount: triSegCount,
      wallBarrierStart: wallStart,
      wallBarrierCount: wallBarriers.length - wallStart,
    });
  }

  const vertices = new Float32Array(verticesList);
  const normals = new Float32Array(normalsList);
  const surfaceTypes = new Uint8Array(surfaceTypesList);
  const groundMaterials = new Uint8Array(groundMaterialsList);
  const segmentIndices = new Uint16Array(segmentIndicesList);
  const smoothVertexNormals = buildSmoothAsphaltVertexNormals(
    vertices,
    normals,
    surfaceTypes,
    groundMaterials,
    triangleCount,
    unitsPerMeter,
  );

  return {
    source: 'render-geometry',
    triangleCount,
    bounds: finalizeBox(globalBox),
    vertices,
    normals,
    smoothVertexNormals,
    surfaceTypes,
    groundMaterials,
    segmentIndices,
    segments,
    wallBarriers,
  };
}

function rayIntersectsBox(
  originX: number,
  originY: number,
  originZ: number,
  invDirX: number,
  invDirY: number,
  invDirZ: number,
  maxDistance: number,
  box: TrackBoundingBox,
): boolean {
  let tMin = 0;
  let tMax = maxDistance;

  const tx1 = (box.min.x - originX) * invDirX;
  const tx2 = (box.max.x - originX) * invDirX;
  tMin = Math.max(tMin, Math.min(tx1, tx2));
  tMax = Math.min(tMax, Math.max(tx1, tx2));

  const ty1 = (box.min.y - originY) * invDirY;
  const ty2 = (box.max.y - originY) * invDirY;
  tMin = Math.max(tMin, Math.min(ty1, ty2));
  tMax = Math.min(tMax, Math.max(ty1, ty2));

  const tz1 = (box.min.z - originZ) * invDirZ;
  const tz2 = (box.max.z - originZ) * invDirZ;
  tMin = Math.max(tMin, Math.min(tz1, tz2));
  tMax = Math.min(tMax, Math.max(tz1, tz2));

  return tMax >= tMin;
}

/**
 * Casts a ray against a `CollisionMesh` accelerated by global and per-segment world AABBs.
 * Returns the closest hit within `maxDistance` (meters), or `null` on miss.
 */
export function raycastCollisionMesh(
  mesh: CollisionMesh,
  origin: Vec3,
  direction: Vec3,
  maxDistance = Infinity,
  options: CollisionRaycastOptions = {},
): CollisionRaycastHit | null {
  if (mesh.triangleCount === 0 || maxDistance <= 0) {
    return null;
  }

  const dirLen = Math.hypot(direction.x, direction.y, direction.z);
  if (!Number.isFinite(dirLen) || dirLen <= RAYCAST_EPSILON) {
    return null;
  }

  const dx = direction.x / dirLen;
  const dy = direction.y / dirLen;
  const dz = direction.z / dirLen;

  const invDirX = dx !== 0 ? 1 / dx : Infinity;
  const invDirY = dy !== 0 ? 1 / dy : Infinity;
  const invDirZ = dz !== 0 ? 1 / dz : Infinity;

  if (!rayIntersectsBox(origin.x, origin.y, origin.z, invDirX, invDirY, invDirZ, maxDistance, mesh.bounds)) {
    return null;
  }

  let allowedMask = 0b111;
  if (options.surfaceFilter !== undefined) {
    allowedMask = 0;
    for (const surface of options.surfaceFilter) {
      allowedMask |= 1 << surfaceTypeToCode(surface);
    }
    if (allowedMask === 0) {
      return null;
    }
  }

  const doubleSided = options.doubleSided ?? false;
  let bestDist = maxDistance;
  let bestTri = -1;
  let bestSeg = -1;

  const { vertices, normals, surfaceTypes, segmentIndices, segments } = mesh;

  for (const seg of segments) {
    if (seg.triangleCount === 0) {
      continue;
    }
    if (!rayIntersectsBox(origin.x, origin.y, origin.z, invDirX, invDirY, invDirZ, bestDist, seg.bounds)) {
      continue;
    }

    const triEnd = seg.triangleStart + seg.triangleCount;
    for (let ti = seg.triangleStart; ti < triEnd; ti += 1) {
      const sCode = surfaceTypes[ti] ?? 0;
      if ((allowedMask & (1 << sCode)) === 0) {
        continue;
      }

      const vBase = ti * 9;
      const x0 = vertices[vBase] ?? 0;
      const y0 = vertices[vBase + 1] ?? 0;
      const z0 = vertices[vBase + 2] ?? 0;

      const e1x = (vertices[vBase + 3] ?? 0) - x0;
      const e1y = (vertices[vBase + 4] ?? 0) - y0;
      const e1z = (vertices[vBase + 5] ?? 0) - z0;
      const e2x = (vertices[vBase + 6] ?? 0) - x0;
      const e2y = (vertices[vBase + 7] ?? 0) - y0;
      const e2z = (vertices[vBase + 8] ?? 0) - z0;

      const px = dy * e2z - dz * e2y;
      const py = dz * e2x - dx * e2z;
      const pz = dx * e2y - dy * e2x;

      const det = e1x * px + e1y * py + e1z * pz;
      if (doubleSided) {
        if (Math.abs(det) <= RAYCAST_EPSILON) {
          continue;
        }
      } else if (det <= RAYCAST_EPSILON) {
        continue;
      }

      const invDet = 1 / det;
      const tx = origin.x - x0;
      const ty = origin.y - y0;
      const tz = origin.z - z0;

      const u = (tx * px + ty * py + tz * pz) * invDet;
      if (u < 0 || u > 1) {
        continue;
      }

      const qx = ty * e1z - tz * e1y;
      const qy = tz * e1x - tx * e1z;
      const qz = tx * e1y - ty * e1x;

      const v = (dx * qx + dy * qy + dz * qz) * invDet;
      if (v < 0 || u + v > 1) {
        continue;
      }

      const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
      if (t >= 0 && t < bestDist) {
        bestDist = t;
        bestTri = ti;
        bestSeg = segmentIndices[ti] ?? seg.segmentIndex;
      }
    }
  }

  if (bestTri < 0) {
    return null;
  }

  const nBase = bestTri * 3;
  const sCode = surfaceTypes[bestTri] ?? 0;

  return {
    distance: bestDist,
    point: {
      x: origin.x + dx * bestDist,
      y: origin.y + dy * bestDist,
      z: origin.z + dz * bestDist,
    },
    normal: {
      x: normals[nBase] ?? 0,
      y: normals[nBase + 1] ?? 1,
      z: normals[nBase + 2] ?? 0,
    },
    surfaceType: surfaceCodeToType(sCode),
    segmentIndex: bestSeg,
    triangleIndex: bestTri,
  };
}
