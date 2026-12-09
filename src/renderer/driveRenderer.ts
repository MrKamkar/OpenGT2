import { type CarModel } from '../formats/car';
import { type IndexedImage } from '../formats/ps1';
import type { TrackModel } from '../formats/track';
import type { VehiclePose } from '../physics';
import {
  CarGpuSlot,
  computeCarVisualBottomY,
} from './carGpuSlot';
import type { RenderMode, SetCarOptions, WebGL2CarRendererContext } from './carRenderer';
import {
  DynamicEnvCubemap,
  ENV_CUBEMAP_MAX_OPPONENT_DISTANCE_METERS,
  ENV_CUBEMAP_MAX_TRACK_DISTANCE_METERS,
  GL_TEXTURE_CUBE_MAP,
  computeCubemapFaceViewProjectionInto,
} from './envCubemap';
import {
  type FrustumPlanes,
  type MutableFrustumPlanes,
  createFrustumPlanesScratch,
  extractFrustumPlanesInto,
  isTrackBoxInFrustum,
} from './frustum';
import {
  DEFAULT_HD_ASPECT_MODE,
  type HdAspectMode,
  SHARED_PRESENT_FRAGMENT_SHADER,
  SHARED_PRESENT_VERTEX_SHADER,
  applyPresentCrtUniforms,
  computePresentationFramingInto,
  createPresentationFramingScratch,
} from './graphicsOptions';
import {
  HD_CAR_FRAGMENT_SHADER,
  HD_CAR_VERTEX_SHADER,
  applyHdCarEnvironmentUniforms,
  computeWheelSpinBlurAmount,
} from './hdCarShader';
import { HD_DEFAULT_MAX_ANISOTROPY } from './hdPipeline';
import { GL_SAMPLE_ALPHA_TO_COVERAGE, type HdReflectionMode } from './hdQuality';
import {
  HD_TRACK_DEFAULT_MICRO_BUMP_STRENGTH,
  HD_TRACK_DEFAULT_MIP_BIAS,
  HD_TRACK_FRAGMENT_SHADER,
  HD_TRACK_HEADLIGHT_AI_MAX_DISTANCE_METERS,
  HD_TRACK_HEADLIGHT_DEFAULT_HALF_SPREAD_METERS,
  HD_TRACK_HEADLIGHT_DEFAULT_RANGE_METERS,
  HD_TRACK_VERTEX_SHADER,
  MAX_TRACK_HEADLIGHT_CARS,
  applyHdTrackHeadlightUniforms,
  createTrackHeadlightSlotsScratch,
  fillTrackHeadlightSlotFromPose,
} from './hdTrackShader';
import {
  STUDIO_DAY_ENVIRONMENT_PROFILE,
  type TrackEnvironmentProfile,
  analyzeTrackEnvironment,
} from './trackEnvironment';
import { PS1_FIXED_POINT_SCALE } from './math';
import { CarRenderMesh } from './mesh';
import {
  CAR_FACE_MODE_TEXTURED_MODULATED,
  CAR_FACE_MODE_TEXTURED_RAW,
  CAR_FACE_MODE_UNTEXTURED,
  CAR_MESH_ATTR_COLOR,
  CAR_MESH_ATTR_MATERIAL,
  CAR_MESH_ATTR_NORMAL,
  CAR_MESH_ATTR_POSITION,
  CAR_MESH_ATTR_UV,
} from './meshData';
import {
  DEFAULT_PS1_DISPLAY_ASPECT,
  DEFAULT_PS1_HEIGHT,
  DEFAULT_PS1_WIDTH,
  getPaletteRowOffsetForSlot,
} from './ps1Math';
import { ShaderProgram } from './shaderProgram';
import {
  TRACK_MESH_ATTR_COLOR,
  TRACK_MESH_ATTR_MATERIAL,
  TRACK_MESH_ATTR_POSITION,
  TRACK_MESH_ATTR_UV,
  TrackRenderMesh,
  TrackTextureGpuAtlas,
} from './trackMesh';
import type { TrackRenderOptions, WebGL2TrackRendererContext } from './trackRenderer';
import {
  EMPTY_GPU_RESOURCE_COUNTS,
  type GlErrorStatus,
  type GpuResourceCounts,
  type WebGL2ErrorContext,
  addResourceCounts,
  pollGlError,
} from './types';
import {
  type DriveWheelRenderTuple,
  buildWheelLocalMatrixInto,
  computeWheelCenterLateralX,
} from './wheelMesh';

export { computeCarVisualBottomY };

export type WebGL2DriveRendererContext = WebGL2TrackRendererContext & WebGL2CarRendererContext;

export interface DriveRenderStats {
  readonly totalSegments: number;
  readonly visibleSegments: number;
  readonly culledSegments: number;
  readonly drawCalls: number;
  readonly renderedTriangles: number;
  readonly instancedDrawCalls?: number;
}

export const EMPTY_DRIVE_RENDER_STATS: DriveRenderStats = Object.freeze({
  totalSegments: 0,
  visibleSegments: 0,
  culledSegments: 0,
  drawCalls: 0,
  renderedTriangles: 0,
  instancedDrawCalls: 0,
});

export interface DriveCameraLike {
  getViewProjectionMatrix(): Float32Array;
  getPosition?(): readonly [number, number, number];
}

export interface DriveOpponentCarAsset {
  readonly id: string;
  readonly carModel: CarModel;
  readonly colorSlotIndex: number;
  readonly wheelFallbackTexture?: IndexedImage | null;
}

export interface DriveOpponentCarRenderInstance {
  readonly id: string;
  readonly pose: VehiclePose;
  readonly comHeightMeters: number;
  readonly wheelStates?: DriveWheelRenderTuple;
  /** Live braking intensity `[0..1]` driving dynamic HD brake lights (`M13.4`). */
  readonly brakeIntensity?: number;
}

export interface DriveGhostCarAsset {
  readonly carModel: CarModel;
  readonly colorSlotIndex: number;
  readonly wheelFallbackTexture?: IndexedImage | null;
}

export interface DriveGhostCarRenderInstance {
  readonly pose: VehiclePose;
  readonly comHeightMeters: number;
  readonly wheelStates?: DriveWheelRenderTuple;
}

export interface DriveRendererOptions {
  readonly initialMode?: RenderMode;
  readonly msaa?: boolean;
  readonly maxSamples?: number;
  readonly hdAnisotropy?: number;
  readonly ps1InternalWidth?: number;
  readonly ps1InternalHeight?: number;
  readonly ps1DisplayAspect?: number;
  readonly crtFilter?: boolean;
  readonly hdAspectMode?: HdAspectMode;
  readonly clearColor?: readonly [number, number, number, number];
}

export interface DriveRenderOptions extends TrackRenderOptions {
  readonly lodIndex?: number;
  readonly wheelStates?: DriveWheelRenderTuple;
  readonly opponents?: readonly DriveOpponentCarRenderInstance[];
  readonly ghost?: DriveGhostCarRenderInstance;
  readonly paintClearcoat?: boolean;
  readonly reflectionMode?: HdReflectionMode;
  readonly wheelSpinBlur?: boolean;
  readonly dynamicLights?: boolean;
  readonly nightLightsEnabled?: boolean;
  readonly brakeIntensity?: number;
  readonly headlightProjection?: boolean;
}

const PS1_TRACK_VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

layout(location = ${String(TRACK_MESH_ATTR_POSITION)}) in vec3 a_position;
layout(location = ${String(TRACK_MESH_ATTR_UV)}) in vec2 a_uv;
layout(location = ${String(TRACK_MESH_ATTR_COLOR)}) in vec3 a_color;
layout(location = ${String(TRACK_MESH_ATTR_MATERIAL)}) in uvec3 a_material;

uniform mat4 u_viewProj;
uniform vec2 u_internalRes;
uniform int u_vertexSnap;

out vec3 v_uvw;
out vec2 v_uvPerspective;
out vec3 v_color;
flat out uvec3 v_material;

void main() {
  vec4 clipPos = u_viewProj * vec4(a_position, 1.0);

  if (u_vertexSnap != 0 && abs(clipPos.w) > 1e-6) {
    vec2 ndc = clipPos.xy / clipPos.w;
    vec2 px = floor((ndc * 0.5 + 0.5) * u_internalRes + 0.5);
    vec2 snappedNdc = (px / u_internalRes - 0.5) * 2.0;
    clipPos.xy = snappedNdc * clipPos.w;
  }

  gl_Position = clipPos;
  v_uvw = vec3(a_uv * clipPos.w, clipPos.w);
  v_uvPerspective = a_uv;
  v_color = a_color;
  v_material = a_material;
}
`;

const PS1_TRACK_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
precision highp sampler2D;

uniform sampler2DArray u_pageArrayTex;
uniform sampler2D u_paletteTex;
uniform int u_hasTexture;
uniform int u_affineMapping;
uniform int u_dithering;
uniform int u_quantize15;

in vec3 v_uvw;
in vec2 v_uvPerspective;
in vec3 v_color;
flat in uvec3 v_material;

out vec4 fragColor;

float ps1DitherOffset(ivec2 px) {
  int x = px.x & 3;
  int y = px.y & 3;
  int idx = y * 4 + x;
  if (idx == 0 || idx == 10) return -4.0;
  if (idx == 1 || idx == 11) return 0.0;
  if (idx == 2 || idx == 8) return -3.0;
  if (idx == 3 || idx == 9) return 1.0;
  if (idx == 4 || idx == 14) return 2.0;
  if (idx == 5 || idx == 15) return -2.0;
  if (idx == 6 || idx == 12) return 3.0;
  return -1.0;
}

void main() {
  vec3 finalRgb = v_color;

  if (v_material.z != 0u && u_hasTexture != 0) {
    vec2 uvTexel = (u_affineMapping != 0 && abs(v_uvw.z) > 1e-6)
      ? (v_uvw.xy / v_uvw.z)
      : v_uvPerspective;
    ivec2 texCoord = clamp(ivec2(floor(uvTexel)), ivec2(0), ivec2(255));
    float rawIdx = texelFetch(u_pageArrayTex, ivec3(texCoord.x, texCoord.y, int(v_material.x)), 0).r * 255.0;
    int colorIdx = int(rawIdx + 0.5);
    vec4 texel = texelFetch(u_paletteTex, ivec2(colorIdx, int(v_material.y)), 0);

    if (texel.a < 0.5) {
      discard;
    }

    finalRgb = clamp(texel.rgb * (v_color * 2.0), 0.0, 1.0);
  }

  if (u_dithering != 0) {
    float dither = ps1DitherOffset(ivec2(gl_FragCoord.xy)) / 255.0;
    finalRgb = clamp(finalRgb + vec3(dither), 0.0, 1.0);
  }

  if (u_quantize15 != 0) {
    vec3 c5 = floor(finalRgb * 255.0 / 8.0);
    finalRgb = (c5 * 8.0 + floor(c5 * 0.25)) / 255.0;
  }

  fragColor = vec4(finalRgb, 1.0);
}
`;

const PS1_CAR_VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

layout(location = ${String(CAR_MESH_ATTR_POSITION)}) in vec3 a_position;
layout(location = ${String(CAR_MESH_ATTR_NORMAL)}) in vec3 a_normal;
layout(location = ${String(CAR_MESH_ATTR_UV)}) in vec2 a_uv;
layout(location = ${String(CAR_MESH_ATTR_COLOR)}) in vec3 a_color;
layout(location = ${String(CAR_MESH_ATTR_MATERIAL)}) in uvec2 a_material;

uniform mat4 u_mvp;
uniform mat4 u_model;
uniform int u_useInstancing;
uniform mat4 u_instanceMvp[2];
uniform mat4 u_instanceModel[2];
uniform vec2 u_internalRes;
uniform int u_vertexSnap;
uniform vec3 u_lightDir;
uniform float u_vertexScale;

out vec3 v_uvw;
out vec2 v_uvPerspective;
out vec3 v_color;
out float v_lightFront;
out float v_lightBack;
flat out uvec2 v_material;

void main() {
  mat4 activeMvp = u_useInstancing != 0 ? u_instanceMvp[gl_InstanceID & 1] : u_mvp;
  mat4 activeModel = u_useInstancing != 0 ? u_instanceModel[gl_InstanceID & 1] : u_model;
  vec3 posMeters = (a_position * u_vertexScale) / ${String(PS1_FIXED_POINT_SCALE)}.0;
  vec4 clipPos = activeMvp * vec4(posMeters, 1.0);

  if (u_vertexSnap != 0 && abs(clipPos.w) > 1e-6) {
    vec2 ndc = clipPos.xy / clipPos.w;
    vec2 px = floor((ndc * 0.5 + 0.5) * u_internalRes + 0.5);
    vec2 snappedNdc = (px / u_internalRes - 0.5) * 2.0;
    clipPos.xy = snappedNdc * clipPos.w;
  }

  gl_Position = clipPos;
  v_uvw = vec3(a_uv * clipPos.w, clipPos.w);
  v_uvPerspective = a_uv;

  vec3 worldNormal = mat3(activeModel) * a_normal;
  float normLen = length(worldNormal);
  vec3 n = normLen > 1e-5 ? worldNormal / normLen : vec3(0.0, 1.0, 0.0);
  vec3 l = normalize(u_lightDir);
  float hemiFront = 0.5 + 0.5 * n.y;
  float hemiBack = 0.5 - 0.5 * n.y;
  v_lightFront = clamp(
    mix(0.42, 0.60, hemiFront) + 0.52 * max(dot(n, l), 0.0) + 0.12 * max(dot(n, -l), 0.0),
    0.0,
    1.15
  );
  v_lightBack = clamp(
    mix(0.42, 0.60, hemiBack) + 0.52 * max(dot(-n, l), 0.0) + 0.12 * max(dot(-n, -l), 0.0),
    0.0,
    1.15
  );

  v_color = a_color;
  v_material = a_material;
}
`;

const PS1_CAR_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D u_indexTex;
uniform sampler2D u_paletteTex;
uniform ivec2 u_texSize;
uniform int u_paletteRowOffset;
uniform int u_hasTexture;
uniform int u_affineMapping;
uniform int u_dithering;
uniform int u_quantize15;
uniform float u_ghostTintMix;

in vec3 v_uvw;
in vec2 v_uvPerspective;
in vec3 v_color;
in float v_lightFront;
in float v_lightBack;
flat in uvec2 v_material;

out vec4 fragColor;

float ps1DitherOffset(ivec2 px) {
  int x = px.x & 3;
  int y = px.y & 3;
  int idx = y * 4 + x;
  if (idx == 0 || idx == 10) return -4.0;
  if (idx == 1 || idx == 11) return 0.0;
  if (idx == 2 || idx == 8) return -3.0;
  if (idx == 3 || idx == 9) return 1.0;
  if (idx == 4 || idx == 14) return 2.0;
  if (idx == 5 || idx == 15) return -2.0;
  if (idx == 6 || idx == 12) return 3.0;
  return -1.0;
}

void main() {
  uint faceMode = v_material.y;
  vec4 baseColor = vec4(v_color, 1.0);

  if (faceMode != ${String(CAR_FACE_MODE_UNTEXTURED)}u && u_hasTexture != 0) {
    vec2 uvTexel = (u_affineMapping != 0 && abs(v_uvw.z) > 1e-6)
      ? (v_uvw.xy / v_uvw.z)
      : v_uvPerspective;
    ivec2 texCoord = clamp(ivec2(floor(uvTexel)), ivec2(0), u_texSize - ivec2(1));
    float rawIndex = texelFetch(u_indexTex, texCoord, 0).r * 255.0;
    int colorIndex = int(rawIndex + 0.5);
    int paletteRow = int(v_material.x) + u_paletteRowOffset;
    vec4 texel = texelFetch(u_paletteTex, ivec2(colorIndex, paletteRow), 0);

    if (texel.a < 0.5) {
      discard;
    }

    if (faceMode == ${String(CAR_FACE_MODE_TEXTURED_MODULATED)}u) {
      baseColor = vec4(clamp(texel.rgb * (v_color * 2.0), 0.0, 1.0), texel.a);
    } else if (faceMode == ${String(CAR_FACE_MODE_TEXTURED_RAW)}u) {
      baseColor = texel;
    }
  }

  float light = gl_FrontFacing ? v_lightFront : v_lightBack;
  vec3 lit = clamp(baseColor.rgb * light, 0.0, 1.0);
  if (u_ghostTintMix > 0.0) {
    lit = mix(lit, vec3(0.42, 0.85, 1.0), u_ghostTintMix);
  }

  if (u_dithering != 0) {
    float dither = ps1DitherOffset(ivec2(gl_FragCoord.xy)) / 255.0;
    lit = clamp(lit + vec3(dither), 0.0, 1.0);
  }

  if (u_quantize15 != 0) {
    vec3 c5 = floor(lit * 255.0 / 8.0);
    lit = (c5 * 8.0 + floor(c5 * 0.25)) / 255.0;
  }

  fragColor = vec4(lit, baseColor.a);
}
`;

const TRACK_WIREFRAME_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = ${String(TRACK_MESH_ATTR_POSITION)}) in vec3 a_position;

uniform mat4 u_viewProj;
uniform vec2 u_internalRes;
uniform int u_vertexSnap;

void main() {
  vec4 clipPos = u_viewProj * vec4(a_position, 1.0);
  if (u_vertexSnap != 0 && abs(clipPos.w) > 1e-6) {
    vec2 ndc = clipPos.xy / clipPos.w;
    vec2 px = floor((ndc * 0.5 + 0.5) * u_internalRes + 0.5);
    vec2 snappedNdc = (px / u_internalRes - 0.5) * 2.0;
    clipPos.xy = snappedNdc * clipPos.w;
  }
  gl_Position = clipPos;
}
`;

const CAR_WIREFRAME_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = ${String(CAR_MESH_ATTR_POSITION)}) in vec3 a_position;

uniform mat4 u_mvp;
uniform vec2 u_internalRes;
uniform int u_vertexSnap;
uniform float u_vertexScale;

void main() {
  vec3 posMeters = (a_position * u_vertexScale) / ${String(PS1_FIXED_POINT_SCALE)}.0;
  vec4 clipPos = u_mvp * vec4(posMeters, 1.0);
  if (u_vertexSnap != 0 && abs(clipPos.w) > 1e-6) {
    vec2 ndc = clipPos.xy / clipPos.w;
    vec2 px = floor((ndc * 0.5 + 0.5) * u_internalRes + 0.5);
    vec2 snappedNdc = (px / u_internalRes - 0.5) * 2.0;
    clipPos.xy = snappedNdc * clipPos.w;
  }
  gl_Position = clipPos;
}
`;

const WIREFRAME_FRAGMENT_SHADER = `#version 300 es
precision mediump float;

uniform vec4 u_wireColor;
out vec4 fragColor;

void main() {
  fragColor = u_wireColor;
}
`;

/** Bounding sphere radius (m) for fast frustum culling of opponent vehicles. */
const OPPONENT_CULL_RADIUS_METERS = 3.5;
/** Constant alpha used when blending the authentic translucent ghost car mesh (matches PS1 B.5 blend). */
const GHOST_RENDER_ALPHA = 0.48;
/** Subtle ice-cyan tint factor distinguishing the translucent ghost car from identical player paint. */
const GHOST_TINT_MIX = 0.28;

function isSphereInFrustum(
  planes: FrustumPlanes,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
): boolean {
  for (let i = 0; i < 6; i += 1) {
    const plane = planes[i]!;
    if (plane[0] * cx + plane[1] * cy + plane[2] * cz + plane[3] < -radius) {
      return false;
    }
  }
  return true;
}

/**
 * Writes column-major `u_model` = `T(pose.position) * R(pose.orientation) * T(0, -(comHeightMeters + visualBottomY), 0)`
 * into pre-allocated `out` (zero allocations).
 */
export function buildCarWorldModelMatrixInto(
  pose: VehiclePose,
  comHeightMeters: number,
  visualBottomY: number,
  out: Float32Array,
): Float32Array {
  const { x, y, z, w } = pose.orientation;
  const norm = Math.hypot(x, y, z, w);
  const inv = norm > 1e-8 && Number.isFinite(norm) ? 1 / norm : 1;
  const qx = norm > 1e-8 ? x * inv : 0;
  const qy = norm > 1e-8 ? y * inv : 0;
  const qz = norm > 1e-8 ? z * inv : 0;
  const qw = norm > 1e-8 ? w * inv : 1;

  const xx = qx * qx;
  const yy = qy * qy;
  const zz = qz * qz;
  const xy = qx * qy;
  const xz = qx * qz;
  const yz = qy * qz;
  const wx = qw * qx;
  const wy = qw * qy;
  const wz = qw * qz;

  const c00 = 1 - 2 * (yy + zz);
  const c01 = 2 * (xy + wz);
  const c02 = 2 * (xz - wy);

  const c10 = 2 * (xy - wz);
  const c11 = 1 - 2 * (xx + zz);
  const c12 = 2 * (yz + wx);

  const c20 = 2 * (xz + wy);
  const c21 = 2 * (yz - wx);
  const c22 = 1 - 2 * (xx + yy);

  const offsetY = -(comHeightMeters + visualBottomY);

  out[0] = c00;
  out[1] = c01;
  out[2] = c02;
  out[3] = 0;

  out[4] = c10;
  out[5] = c11;
  out[6] = c12;
  out[7] = 0;

  out[8] = c20;
  out[9] = c21;
  out[10] = c22;
  out[11] = 0;

  out[12] = pose.position.x + c10 * offsetY;
  out[13] = pose.position.y + c11 * offsetY;
  out[14] = pose.position.z + c12 * offsetY;
  out[15] = 1;
  return out;
}

/**
 * Builds column-major `u_model` = `T(pose.position) * R(pose.orientation) * T(0, -(comHeightMeters + visualBottomY), 0)`.
 * Both `CarModel` (E3) and `VehicleSimulation` use right-handed `+X` right, `+Y` up, `-Z` forward.
 */
export function buildCarWorldModelMatrix(
  pose: VehiclePose,
  comHeightMeters: number,
  visualBottomY: number,
): Float32Array {
  return buildCarWorldModelMatrixInto(pose, comHeightMeters, visualBottomY, new Float32Array(16));
}

function multiplyMat4Into(
  a: Float32Array,
  b: Float32Array,
  out: Float32Array,
  outOffset = 0,
): void {
  const a0 = a[0] ?? 0;
  const a1 = a[1] ?? 0;
  const a2 = a[2] ?? 0;
  const a3 = a[3] ?? 0;
  const a4 = a[4] ?? 0;
  const a5 = a[5] ?? 0;
  const a6 = a[6] ?? 0;
  const a7 = a[7] ?? 0;
  const a8 = a[8] ?? 0;
  const a9 = a[9] ?? 0;
  const a10 = a[10] ?? 0;
  const a11 = a[11] ?? 0;
  const a12 = a[12] ?? 0;
  const a13 = a[13] ?? 0;
  const a14 = a[14] ?? 0;
  const a15 = a[15] ?? 0;

  for (let col = 0; col < 4; col += 1) {
    const bBase = col * 4;
    const b0 = b[bBase] ?? 0;
    const b1 = b[bBase + 1] ?? 0;
    const b2 = b[bBase + 2] ?? 0;
    const b3 = b[bBase + 3] ?? 0;
    const dst = outOffset + bBase;
    out[dst] = a0 * b0 + a4 * b1 + a8 * b2 + a12 * b3;
    out[dst + 1] = a1 * b0 + a5 * b1 + a9 * b2 + a13 * b3;
    out[dst + 2] = a2 * b0 + a6 * b1 + a10 * b2 + a14 * b3;
    out[dst + 3] = a3 * b0 + a7 * b1 + a11 * b2 + a15 * b3;
  }
}

/**
 * Combined WebGL2 Track + Car renderer drawing both meshes into a single shared
 * depth-tested FBO (HD MSAA or PS1 low-resolution) without reloading VOL assets (`M9.9`).
 */
export class DriveRenderer {
  private readonly gl: WebGL2DriveRendererContext;
  private readonly hdTrackProgram: ShaderProgram;
  private readonly ps1TrackProgram: ShaderProgram;
  private readonly hdCarProgram: ShaderProgram;
  private readonly ps1CarProgram: ShaderProgram;
  private readonly trackWireframeProgram: ShaderProgram;
  private readonly carWireframeProgram: ShaderProgram;
  private readonly presentProgram: ShaderProgram;
  private readonly presentVao: WebGLVertexArrayObject;

  private mode: RenderMode;
  private readonly msaaRequested: boolean;
  private readonly maxRequestedSamples: number;
  private hdAnisotropy: number;
  private readonly ps1DisplayAspect: number;
  private readonly defaultCrtFilter: boolean;
  private readonly defaultHdAspectMode: HdAspectMode;
  private readonly clearColor: readonly [number, number, number, number];
  private readonly framingScratch = createPresentationFramingScratch();

  private ps1Width: number;
  private ps1Height: number;
  private ps1Fbo: WebGLFramebuffer | null = null;
  private ps1ColorTex: WebGLTexture | null = null;
  private ps1DepthRb: WebGLRenderbuffer | null = null;

  private hdWidth = 0;
  private hdHeight = 0;
  private hdActiveSamples = 0;
  private hdResolveFbo: WebGLFramebuffer | null = null;
  private hdResolveColorTex: WebGLTexture | null = null;
  private hdResolveDepthRb: WebGLRenderbuffer | null = null;
  private hdMsaaFbo: WebGLFramebuffer | null = null;
  private hdMsaaColorRb: WebGLRenderbuffer | null = null;
  private hdMsaaDepthRb: WebGLRenderbuffer | null = null;

  private trackModel: TrackModel | null = null;
  private trackMesh: TrackRenderMesh | null = null;
  private trackAtlas: TrackTextureGpuAtlas | null = null;
  private trackEnvironment: TrackEnvironmentProfile = STUDIO_DAY_ENVIRONMENT_PROFILE;
  private visibleMask = new Uint8Array(0);
  private readonly envCubemap: DynamicEnvCubemap;
  private readonly cubemapViewProjScratch = new Float32Array(16);
  private readonly cubemapFrustumScratch: MutableFrustumPlanes = createFrustumPlanesScratch();
  private readonly cubemapOriginScratch: [number, number, number] = [0, 0, 0];
  private cubemapVisibleMask = new Uint8Array(0);
  private readonly headlightSlotsScratch = createTrackHeadlightSlotsScratch();
  private readonly nearestAiIndicesScratch: [number, number] = [-1, -1];
  private readonly nearestAiDistSqScratch: [number, number] = [Infinity, Infinity];

  private carSlot: CarGpuSlot<WebGL2DriveRendererContext> | null = null;
  private carLodIndex = 0;
  private carColorSlotIndex = 0;
  private pendingWheelFallbackImage: IndexedImage | null = null;
  private readonly opponentSlots = new Map<string, CarGpuSlot<WebGL2DriveRendererContext>>();
  private ghostSlot: CarGpuSlot<WebGL2DriveRendererContext> | null = null;

  private readonly lastStatsScratch = {
    totalSegments: 0,
    visibleSegments: 0,
    culledSegments: 0,
    drawCalls: 0,
    renderedTriangles: 0,
    instancedDrawCalls: 0,
  };
  private lastStats: DriveRenderStats = EMPTY_DRIVE_RENDER_STATS;

  // Pre-allocated per-frame scratch buffers eliminating GC in DriveRenderer.render() (M12.1).
  private readonly frustumPlanesScratch: MutableFrustumPlanes = createFrustumPlanesScratch();
  private readonly fallbackCamPosScratch: [number, number, number] = [0, 0, 0];
  private readonly carModelMatScratch = new Float32Array(16);
  private readonly carMvpScratch = new Float32Array(16);
  private readonly wheelLocalMatScratch = new Float32Array(16);
  private readonly wheelModelMatScratch = new Float32Array(16);
  private readonly wheelMvpScratch = new Float32Array(16);
  private readonly axleModelPairScratch = new Float32Array(32);
  private readonly axleMvpPairScratch = new Float32Array(32);
  private readonly wheelWireMvpScratch: readonly [
    Float32Array,
    Float32Array,
    Float32Array,
    Float32Array,
  ] = [
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
    new Float32Array(16),
  ];
  private readonly wheelWireMeshesScratch: (CarRenderMesh | null)[] = [null, null, null, null];
  private frameDrawCalls = 0;
  private frameRenderedTriangles = 0;
  private frameInstancedDrawCalls = 0;
  private disposed = false;

  public constructor(gl: WebGL2DriveRendererContext, options: DriveRendererOptions = {}) {
    this.gl = gl;
    this.mode = options.initialMode ?? 'hd';
    this.msaaRequested = options.msaa ?? true;
    this.maxRequestedSamples = Math.max(1, Math.floor(options.maxSamples ?? 4));
    this.hdAnisotropy = options.hdAnisotropy ?? HD_DEFAULT_MAX_ANISOTROPY;
    this.ps1Width = Math.max(1, Math.floor(options.ps1InternalWidth ?? DEFAULT_PS1_WIDTH));
    this.ps1Height = Math.max(1, Math.floor(options.ps1InternalHeight ?? DEFAULT_PS1_HEIGHT));
    this.ps1DisplayAspect = options.ps1DisplayAspect ?? DEFAULT_PS1_DISPLAY_ASPECT;
    this.defaultCrtFilter = options.crtFilter ?? false;
    this.defaultHdAspectMode = options.hdAspectMode ?? DEFAULT_HD_ASPECT_MODE;
    this.clearColor = options.clearColor ?? [12 / 255, 16 / 255, 24 / 255, 1];
    this.envCubemap = new DynamicEnvCubemap(gl);

    const vao = gl.createVertexArray();
    if (vao === null) {
      throw new Error('Failed to create present VAO for DriveRenderer.');
    }
    this.presentVao = vao;

    let hdTrack: ShaderProgram | null = null;
    let ps1Track: ShaderProgram | null = null;
    let hdCar: ShaderProgram | null = null;
    let ps1Car: ShaderProgram | null = null;
    let trackWire: ShaderProgram | null = null;
    let carWire: ShaderProgram | null = null;
    let present: ShaderProgram | null = null;

    try {
      hdTrack = new ShaderProgram(gl, HD_TRACK_VERTEX_SHADER, HD_TRACK_FRAGMENT_SHADER, 'drive-hd-track');
      ps1Track = new ShaderProgram(
        gl,
        PS1_TRACK_VERTEX_SHADER,
        PS1_TRACK_FRAGMENT_SHADER,
        'drive-ps1-track',
      );
      hdCar = new ShaderProgram(gl, HD_CAR_VERTEX_SHADER, HD_CAR_FRAGMENT_SHADER, 'drive-hd-car');
      ps1Car = new ShaderProgram(gl, PS1_CAR_VERTEX_SHADER, PS1_CAR_FRAGMENT_SHADER, 'drive-ps1-car');
      trackWire = new ShaderProgram(
        gl,
        TRACK_WIREFRAME_VERTEX_SHADER,
        WIREFRAME_FRAGMENT_SHADER,
        'drive-track-wire',
      );
      carWire = new ShaderProgram(
        gl,
        CAR_WIREFRAME_VERTEX_SHADER,
        WIREFRAME_FRAGMENT_SHADER,
        'drive-car-wire',
      );
      present = new ShaderProgram(
        gl,
        SHARED_PRESENT_VERTEX_SHADER,
        SHARED_PRESENT_FRAGMENT_SHADER,
        'drive-present',
      );

      this.hdTrackProgram = hdTrack;
      this.ps1TrackProgram = ps1Track;
      this.hdCarProgram = hdCar;
      this.ps1CarProgram = ps1Car;
      this.trackWireframeProgram = trackWire;
      this.carWireframeProgram = carWire;
      this.presentProgram = present;
    } catch (error) {
      hdTrack?.dispose();
      ps1Track?.dispose();
      hdCar?.dispose();
      ps1Car?.dispose();
      trackWire?.dispose();
      carWire?.dispose();
      present?.dispose();
      gl.deleteVertexArray(this.presentVao);
      throw error;
    }
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getMode(): RenderMode {
    return this.mode;
  }

  public setMode(mode: RenderMode): void {
    this.mode = mode;
  }

  public getColorSlotIndex(): number {
    return this.carColorSlotIndex;
  }

  public getPs1InternalResolution(): { readonly width: number; readonly height: number } {
    return { width: this.ps1Width, height: this.ps1Height };
  }

  public setPs1InternalResolution(width: number, height: number): void {
    if (this.disposed) {
      return;
    }
    const nextW = Math.max(1, Math.floor(width));
    const nextH = Math.max(1, Math.floor(height));
    if (nextW === this.ps1Width && nextH === this.ps1Height) {
      return;
    }
    this.ps1Width = nextW;
    this.ps1Height = nextH;
    if (this.ps1Fbo !== null) {
      this.allocatePs1Framebuffer(nextW, nextH);
    }
  }

  public getLastRenderStats(): DriveRenderStats {
    return this.lastStats;
  }

  public getTrackAtlas(): TrackTextureGpuAtlas | null {
    return this.trackAtlas;
  }

  public getTrackEnvironment(): TrackEnvironmentProfile {
    return this.trackEnvironment;
  }

  public getEnvCubemap(): DynamicEnvCubemap {
    return this.envCubemap;
  }

  public setHdAnisotropy(requestedLevel: number): void {
    if (this.disposed || this.hdAnisotropy === requestedLevel) {
      return;
    }
    this.hdAnisotropy = requestedLevel;
    this.trackAtlas?.setAnisotropy(requestedLevel);
    this.carSlot?.setHdAnisotropy(requestedLevel);
    for (const slot of this.opponentSlots.values()) {
      slot.setHdAnisotropy(requestedLevel);
    }
    this.ghostSlot?.setHdAnisotropy(requestedLevel);
  }

  public setTrack(trackModel: TrackModel): void {
    if (this.disposed) {
      throw new Error('Cannot setTrack on a disposed DriveRenderer.');
    }

    const nextMesh = TrackRenderMesh.fromTrackModel(this.gl, trackModel);
    let nextAtlas: TrackTextureGpuAtlas | null = null;
    try {
      nextAtlas = new TrackTextureGpuAtlas(this.gl, trackModel.textureAtlas, {
        hdTexturePairs: nextMesh.data.hdTexturePairs,
        anisotropy: this.hdAnisotropy,
      });
    } catch (error) {
      nextMesh.dispose();
      nextAtlas?.dispose();
      throw error;
    }

    this.releaseTrackResources();
    this.trackModel = trackModel;
    this.trackMesh = nextMesh;
    this.trackAtlas = nextAtlas;
    this.trackEnvironment = analyzeTrackEnvironment(trackModel);
    this.visibleMask = new Uint8Array(trackModel.segments.length);
    this.cubemapVisibleMask = new Uint8Array(trackModel.segments.length);
    this.envCubemap.scheduler.reset();
  }

  public setCar(carModel: CarModel, options: SetCarOptions = {}): void {
    if (this.disposed) {
      throw new Error('Cannot setCar on a disposed DriveRenderer.');
    }

    const lodIndex = options.lodIndex ?? 0;
    const colorSlotIndex = options.colorSlotIndex ?? carModel.texture?.colorSlotIndex ?? 0;

    const nextSlot = new CarGpuSlot(this.gl, carModel, this.mode, {
      lodIndex,
      colorSlotIndex,
      enableDistanceLod: false,
      wheelFallbackTexture: this.pendingWheelFallbackImage,
      hdAnisotropy: this.hdAnisotropy,
    });

    this.releaseCarResources();
    this.carSlot = nextSlot;
    this.carLodIndex = lodIndex;
    this.carColorSlotIndex = colorSlotIndex;
  }

  public setWheelFallbackTexture(image: IndexedImage | null): void {
    if (this.disposed) {
      throw new Error('Cannot setWheelFallbackTexture on a disposed DriveRenderer.');
    }
    this.pendingWheelFallbackImage = image;
    this.carSlot?.setWheelFallbackTexture(image, this.mode);
  }

  public setPaintSlot(colorSlotIndex: number): void {
    if (this.disposed) {
      throw new Error('Cannot setPaintSlot on a disposed DriveRenderer.');
    }
    this.carColorSlotIndex = colorSlotIndex;
    this.carSlot?.setPaintSlot(colorSlotIndex, this.mode);
  }

  /**
   * Replaces the active opponent GPU slots (authentic `CDO`/`CDP` models + wheels with distance-based LOD0/1/2).
   * Rolls back cleanly on any allocation error so zero GPU resources leak.
   */
  public setOpponentCars(opponents: readonly DriveOpponentCarAsset[]): void {
    if (this.disposed) {
      throw new Error('Cannot setOpponentCars on a disposed DriveRenderer.');
    }
    const nextSlots = new Map<string, CarGpuSlot<WebGL2DriveRendererContext>>();
    try {
      for (const opp of opponents) {
        const slot = new CarGpuSlot(this.gl, opp.carModel, this.mode, {
          lodIndex: 0,
          colorSlotIndex: opp.colorSlotIndex,
          enableDistanceLod: true,
          wheelFallbackTexture: opp.wheelFallbackTexture ?? null,
          hdAnisotropy: this.hdAnisotropy,
        });
        nextSlots.set(opp.id, slot);
      }
    } catch (error) {
      for (const slot of nextSlots.values()) {
        slot.dispose();
      }
      throw error;
    }

    this.clearOpponentCars();
    for (const [id, slot] of nextSlots) {
      this.opponentSlots.set(id, slot);
    }
  }

  public clearOpponentCars(): void {
    for (const slot of this.opponentSlots.values()) {
      slot.dispose();
    }
    this.opponentSlots.clear();
  }

  public getOpponentCarCount(): number {
    return this.opponentSlots.size;
  }

  /**
   * Uploads or clears the authentic `CDO`/`CDP` car GPU slot used to render the translucent ghost
   * vehicle (`M10.6`). Guarantees 0 GPU leaks when replacing or clearing the ghost slot.
   */
  public setGhostCar(asset: DriveGhostCarAsset | null): void {
    if (this.disposed) {
      throw new Error('Cannot setGhostCar on a disposed DriveRenderer.');
    }
    if (asset === null) {
      this.clearGhostCar();
      return;
    }
    const nextSlot = new CarGpuSlot(this.gl, asset.carModel, this.mode, {
      lodIndex: 0,
      colorSlotIndex: asset.colorSlotIndex,
      enableDistanceLod: true,
      wheelFallbackTexture: asset.wheelFallbackTexture ?? null,
      hdAnisotropy: this.hdAnisotropy,
    });
    this.clearGhostCar();
    this.ghostSlot = nextSlot;
  }

  public clearGhostCar(): void {
    this.ghostSlot?.dispose();
    this.ghostSlot = null;
  }

  public hasGhostCar(): boolean {
    return this.ghostSlot !== null;
  }

  public render(
    camera: DriveCameraLike,
    carPose: VehiclePose,
    comHeightMeters: number,
    viewportWidth: number,
    viewportHeight: number,
    options: DriveRenderOptions = {},
  ): DriveRenderStats {
    if (this.disposed) {
      throw new Error('Cannot render with a disposed DriveRenderer.');
    }
    if (this.trackModel === null && this.carSlot === null) {
      this.lastStats = EMPTY_DRIVE_RENDER_STATS;
      return this.lastStats;
    }

    const safeW = Math.max(1, Math.floor(viewportWidth));
    const safeH = Math.max(1, Math.floor(viewportHeight));
    const viewProj = camera.getViewProjectionMatrix();
    const planes = extractFrustumPlanesInto(viewProj, this.frustumPlanesScratch);
    let camPos: readonly [number, number, number];
    if (typeof camera.getPosition === 'function') {
      camPos = camera.getPosition();
    } else {
      this.fallbackCamPosScratch[0] = carPose.position.x;
      this.fallbackCamPosScratch[1] = carPose.position.y;
      this.fallbackCamPosScratch[2] = carPose.position.z;
      camPos = this.fallbackCamPosScratch;
    }

    let visibleCount = 0;
    let totalSegments = 0;
    if (this.trackModel !== null) {
      const segments = this.trackModel.segments;
      totalSegments = segments.length;
      if (this.visibleMask.length !== totalSegments) {
        this.visibleMask = new Uint8Array(totalSegments);
      }
      for (let i = 0; i < totalSegments; i += 1) {
        const seg = segments[i]!;
        if (seg.primaryPartCount > 0 && isTrackBoxInFrustum(planes, seg.bounds)) {
          this.visibleMask[i] = 1;
          visibleCount += 1;
        } else {
          this.visibleMask[i] = 0;
        }
      }
    }

    if (this.mode === 'ps1') {
      return this.renderPs1(
        viewProj,
        planes,
        camPos,
        carPose,
        comHeightMeters,
        safeW,
        safeH,
        visibleCount,
        totalSegments,
        options,
      );
    }
    return this.renderHd(
      viewProj,
      planes,
      camPos,
      carPose,
      comHeightMeters,
      safeW,
      safeH,
      visibleCount,
      totalSegments,
      options,
    );
  }

  private bindTrackAtlas(program: ShaderProgram, bindHdRgbaArray: boolean): void {
    const gl = this.gl;
    const atlas = this.trackAtlas!;
    program.setInt('u_hasTexture', atlas.hasTextureData ? 1 : 0);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas.pageArrayTex);
    program.setInt('u_pageArrayTex', 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, atlas.paletteTex);
    program.setInt('u_paletteTex', 1);

    if (bindHdRgbaArray) {
      const useHdTexArray = atlas.hasHdRgbaArray && atlas.hdRgbaArrayTex !== null;
      program.setInt('u_useHdTexArray', useHdTexArray ? 1 : 0);
      if (useHdTexArray) {
        const texUnit2 = gl.TEXTURE2 ?? gl.TEXTURE0 + 2;
        gl.activeTexture(texUnit2);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, atlas.hdRgbaArrayTex);
        program.setInt('u_hdTrackTexArray', 2);
      }
    }
  }

  /**
   * Draws all 4 wheels for `slot` with zero per-frame matrix allocations and WebGL2 per-axle
   * instancing (`drawElementsInstanced(2)` for front axle FL+FR and rear axle RL+RR), halving
   * wheel draw calls across 6-car grids with automatic fallback on minimal WebGL mocks (`M12.1`).
   */
  private drawSlotWheels(
    program: ShaderProgram,
    slot: CarGpuSlot<WebGL2DriveRendererContext>,
    viewProj: Float32Array,
    wheelStates: DriveWheelRenderTuple | undefined,
    wireframe: boolean,
    applySpinBlurUniforms = false,
  ): number {
    if (
      slot.frontWheelMesh === null ||
      slot.rearWheelMesh === null ||
      slot.carModel.wheels.length < 4
    ) {
      return 0;
    }

    const canInstance = typeof this.gl.drawElementsInstanced === 'function';
    let wireCount = 0;

    // Axle 0 = front wheels [0, 1], Axle 1 = rear wheels [2, 3].
    for (let axle = 0; axle < 2; axle += 1) {
      const idx0 = axle * 2;
      const idx1 = idx0 + 1;
      const wMesh = axle === 0 ? slot.frontWheelMesh : slot.rearWheelMesh;
      let blur0 = 0;
      let blur1 = 0;

      for (let pairSlot = 0; pairSlot < 2; pairSlot += 1) {
        const wi = pairSlot === 0 ? idx0 : idx1;
        const wSpec = slot.carModel.wheels[wi]!;
        const wState = wheelStates?.[wi];
        const centerX = computeWheelCenterLateralX(wSpec);
        const restY = wSpec.positionMeters.y;
        const maxUp = slot.wheelArchMaxUpJounce[wi] ?? 0.035;
        const suspY = Math.max(-0.09, Math.min(maxUp, wState?.suspensionDeltaMeters ?? 0));
        buildWheelLocalMatrixInto(
          centerX,
          restY + suspY,
          wSpec.positionMeters.z,
          wSpec.side === 'left',
          wSpec.axle === 'front' ? (wState?.steerAngleRad ?? 0) : 0,
          wState?.spinAngleRad ?? 0,
          this.wheelLocalMatScratch,
        );
        multiplyMat4Into(this.carModelMatScratch, this.wheelLocalMatScratch, this.wheelModelMatScratch);
        multiplyMat4Into(viewProj, this.wheelModelMatScratch, this.wheelMvpScratch);

        const offset = pairSlot * 16;
        this.axleModelPairScratch.set(this.wheelModelMatScratch, offset);
        this.axleMvpPairScratch.set(this.wheelMvpScratch, offset);

        if (applySpinBlurUniforms) {
          const blurAmt = computeWheelSpinBlurAmount(wState?.angularSpeedRadS ?? 0);
          if (pairSlot === 0) {
            blur0 = blurAmt;
          } else {
            blur1 = blurAmt;
          }
        }

        if (wireframe) {
          this.wheelWireMvpScratch[wireCount]!.set(this.wheelMvpScratch);
          this.wheelWireMeshesScratch[wireCount] = wMesh;
          wireCount += 1;
        }
      }

      program.setFloat('u_vertexScale', wMesh.data.vertexScale);
      if (canInstance) {
        program.setInt('u_useInstancing', 1);
        program.setMat4('u_instanceModel[0]', this.axleModelPairScratch);
        program.setMat4('u_instanceMvp[0]', this.axleMvpPairScratch);
        if (applySpinBlurUniforms) {
          program.setVec2('u_instanceWheelSpinBlur', blur0, blur1);
        }
        if (wMesh.drawBatchesInstanced(2)) {
          const batches = wMesh.data.batches.length;
          this.frameDrawCalls += batches;
          this.frameInstancedDrawCalls += batches;
          this.frameRenderedTriangles += wMesh.data.triangleCount * 2;
          continue;
        }
      }

      // Fallback when context lacks drawElementsInstanced (minimal Node WebGL mocks).
      program.setInt('u_useInstancing', 0);
      for (let pairSlot = 0; pairSlot < 2; pairSlot += 1) {
        const start = pairSlot * 16;
        const end = start + 16;
        this.wheelModelMatScratch.set(this.axleModelPairScratch.subarray(start, end));
        this.wheelMvpScratch.set(this.axleMvpPairScratch.subarray(start, end));
        program.setMat4('u_mvp', this.wheelMvpScratch);
        program.setMat4('u_model', this.wheelModelMatScratch);
        if (applySpinBlurUniforms) {
          program.setFloat('u_wheelSpinBlur', pairSlot === 0 ? blur0 : blur1);
        }
        wMesh.drawBatches();
        this.frameDrawCalls += wMesh.data.batches.length;
        this.frameRenderedTriangles += wMesh.data.triangleCount;
      }
    }

    program.setInt('u_useInstancing', 0);
    if (applySpinBlurUniforms) {
      program.setFloat('u_wheelSpinBlur', 0);
      program.setVec2('u_instanceWheelSpinBlur', 0, 0);
    }
    return wireCount;
  }

  /**
   * Amortized 1-face/frame `64×64` dynamic environment cubemap pass rendered from the player
   * car's world pose (`M13.3`). Uses simplified track + nearby opponent draws (no MSAA/A2C/
   * micro-bump/wheels/wireframe/ghost and never draws the player car or samples the cubemap).
   */
  private renderEnvCubemapFace(
    carPose: VehiclePose,
    opponents: readonly DriveOpponentCarRenderInstance[] | undefined,
  ): boolean {
    const faceIndex = this.envCubemap.scheduler.nextFaceIndex();
    const bg = this.trackEnvironment.backdropRgb;
    if (!this.envCubemap.beginFacePass(faceIndex, bg[0], bg[1], bg[2])) {
      return false;
    }

    const originX = carPose.position.x;
    const originY = carPose.position.y + 0.65;
    const originZ = carPose.position.z;
    this.cubemapOriginScratch[0] = originX;
    this.cubemapOriginScratch[1] = originY;
    this.cubemapOriginScratch[2] = originZ;

    computeCubemapFaceViewProjectionInto(
      faceIndex,
      originX,
      originY,
      originZ,
      this.cubemapViewProjScratch,
    );
    const facePlanes = extractFrustumPlanesInto(
      this.cubemapViewProjScratch,
      this.cubemapFrustumScratch,
    );
    const gl = this.gl;

    try {
      if (this.trackModel !== null && this.trackMesh !== null && this.trackAtlas !== null) {
        const segments = this.trackModel.segments;
        if (this.cubemapVisibleMask.length !== segments.length) {
          this.cubemapVisibleMask = new Uint8Array(segments.length);
        }
        const maxDistSq =
          ENV_CUBEMAP_MAX_TRACK_DISTANCE_METERS * ENV_CUBEMAP_MAX_TRACK_DISTANCE_METERS;
        let faceSegCount = 0;
        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i]!;
          if (seg.primaryPartCount <= 0) {
            this.cubemapVisibleMask[i] = 0;
            continue;
          }
          const cx = (seg.bounds.min.x + seg.bounds.max.x) * 0.5 - originX;
          const cz = (seg.bounds.min.z + seg.bounds.max.z) * 0.5 - originZ;
          if (cx * cx + cz * cz <= maxDistSq && isTrackBoxInFrustum(facePlanes, seg.bounds)) {
            this.cubemapVisibleMask[i] = 1;
            faceSegCount += 1;
          } else {
            this.cubemapVisibleMask[i] = 0;
          }
        }

        if (faceSegCount > 0) {
          this.hdTrackProgram.use();
          this.hdTrackProgram.setMat4('u_viewProj', this.cubemapViewProjScratch);
          this.hdTrackProgram.setInt('u_alphaToCoverage', 0);
          this.hdTrackProgram.setInt('u_microBumpEnabled', 0);
          this.hdTrackProgram.setFloat('u_microBumpStrength', 0);
          this.hdTrackProgram.setFloat('u_mipBias', 0);
          this.hdTrackProgram.setVec3('u_cameraPos', originX, originY, originZ);
          this.hdTrackProgram.setVec3(
            'u_lightDir',
            this.trackEnvironment.lightDir[0],
            this.trackEnvironment.lightDir[1],
            this.trackEnvironment.lightDir[2],
          );
          applyHdTrackHeadlightUniforms(this.hdTrackProgram, false, 0);
          this.bindTrackAtlas(this.hdTrackProgram, true);
          const res = this.trackMesh.drawVisibleSegments(this.cubemapVisibleMask);
          this.frameDrawCalls += res.drawCalls;
          this.frameRenderedTriangles += res.renderedTriangles;

          const texUnit2 = gl.TEXTURE2 ?? gl.TEXTURE0 + 2;
          gl.activeTexture(texUnit2);
          gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, null);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
        }
      }

      // Draw nearby opponent cars (simplified: no wheels/reflections/wireframe) so overtaking cars glide across hood.
      if (opponents !== undefined && this.opponentSlots.size > 0) {
        const maxOppDistSq =
          ENV_CUBEMAP_MAX_OPPONENT_DISTANCE_METERS * ENV_CUBEMAP_MAX_OPPONENT_DISTANCE_METERS;
        this.hdCarProgram.use();
        this.hdCarProgram.setInt('u_useInstancing', 0);
        this.hdCarProgram.setInt('u_isWheelMesh', 0);
        this.hdCarProgram.setInt('u_hasMaterialMask', 0);
        this.hdCarProgram.setFloat('u_wheelSpinBlur', 0);
        this.hdCarProgram.setVec2('u_instanceWheelSpinBlur', 0, 0);
        this.hdCarProgram.setFloat('u_ghostTintMix', 0);
        applyHdCarEnvironmentUniforms(this.hdCarProgram, {
          clearcoatEnabled: false,
          reflectionMode: 'off',
          wheelSpinBlurEnabled: false,
          cameraPos: this.cubemapOriginScratch,
          environment: this.trackEnvironment,
          hasCubemap: false,
        });

        for (let i = 0; i < opponents.length; i += 1) {
          const opp = opponents[i]!;
          const slot = this.opponentSlots.get(opp.id);
          if (slot === undefined) {
            continue;
          }
          const p = opp.pose.position;
          const dx = p.x - originX;
          const dy = p.y - originY;
          const dz = p.z - originZ;
          const distSq = dx * dx + dy * dy + dz * dz;
          if (
            distSq > maxOppDistSq ||
            !isSphereInFrustum(facePlanes, p.x, p.y, p.z, OPPONENT_CULL_RADIUS_METERS)
          ) {
            continue;
          }
          const mesh = slot.getMeshForDistance(Math.max(30, Math.sqrt(distSq)));
          if (mesh === null) {
            continue;
          }
          const hdTex = slot.ensureHdTexture();
          buildCarWorldModelMatrixInto(
            opp.pose,
            opp.comHeightMeters,
            slot.visualBottomY,
            this.carModelMatScratch,
          );
          multiplyMat4Into(this.cubemapViewProjScratch, this.carModelMatScratch, this.carMvpScratch);
          this.hdCarProgram.setMat4('u_mvp', this.carMvpScratch);
          this.hdCarProgram.setMat4('u_model', this.carModelMatScratch);
          this.hdCarProgram.setFloat('u_vertexScale', mesh.data.vertexScale);
          if (hdTex !== null) {
            this.hdCarProgram.setInt('u_hasTexture', 1);
            this.hdCarProgram.setVec2('u_texSize', hdTex.width, hdTex.height);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D_ARRAY, hdTex.texture);
            this.hdCarProgram.setInt('u_carTexArray', 0);
          } else {
            this.hdCarProgram.setInt('u_hasTexture', 0);
            this.hdCarProgram.setVec2('u_texSize', 1, 1);
          }
          mesh.drawBatches();
          this.frameDrawCalls += mesh.data.batches.length;
          this.frameRenderedTriangles += Math.floor(mesh.data.indicesUint16.length / 3);
        }

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
      }
    } finally {
      this.envCubemap.endFacePass();
    }

    return true;
  }

  private drawCarSlotHd(
    slot: CarGpuSlot<WebGL2DriveRendererContext>,
    mesh: CarRenderMesh,
    viewProj: Float32Array,
    camPos: readonly [number, number, number],
    pose: VehiclePose,
    comHeightMeters: number,
    wheelStates: DriveWheelRenderTuple | undefined,
    safeW: number,
    safeH: number,
    wireframe: boolean,
    paintClearcoat: boolean,
    reflectionMode: HdReflectionMode,
    wheelSpinBlur: boolean,
    cubemapReady: boolean,
    dynamicLights: boolean,
    nightLightsEnabled: boolean,
    brakeIntensity: number,
    isGhost = false,
  ): void {
    const gl = this.gl;

    const hdTex = slot.ensureHdTexture();
    const hdMask = slot.ensureHdMaterialMaskTexture();
    buildCarWorldModelMatrixInto(pose, comHeightMeters, slot.visualBottomY, this.carModelMatScratch);
    multiplyMat4Into(viewProj, this.carModelMatScratch, this.carMvpScratch);

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    if (isGhost) {
      gl.depthMask(false);
      gl.enable(gl.BLEND);
      gl.blendColor(0, 0, 0, GHOST_RENDER_ALPHA);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
    } else {
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    this.hdCarProgram.use();
    this.hdCarProgram.setInt('u_useInstancing', 0);
    this.hdCarProgram.setInt('u_isWheelMesh', 0);
    this.hdCarProgram.setFloat('u_wheelSpinBlur', 0);
    this.hdCarProgram.setVec2('u_instanceWheelSpinBlur', 0, 0);
    this.hdCarProgram.setMat4('u_mvp', this.carMvpScratch);
    this.hdCarProgram.setMat4('u_model', this.carModelMatScratch);
    this.hdCarProgram.setFloat('u_vertexScale', mesh.data.vertexScale);
    this.hdCarProgram.setFloat('u_ghostTintMix', isGhost ? GHOST_TINT_MIX : 0);

    const effectiveReflMode: HdReflectionMode = isGhost ? 'off' : reflectionMode;
    const useCubemap = effectiveReflMode === 'cubemap' && cubemapReady && this.envCubemap.getTexture() !== null;
    applyHdCarEnvironmentUniforms(this.hdCarProgram, {
      clearcoatEnabled: paintClearcoat && !isGhost,
      reflectionMode: effectiveReflMode,
      wheelSpinBlurEnabled: wheelSpinBlur,
      dynamicLightsEnabled: dynamicLights && !isGhost,
      nightLightsEnabled: nightLightsEnabled && !isGhost,
      brakeIntensity: isGhost ? 0 : brakeIntensity,
      cameraPos: camPos,
      environment: this.trackEnvironment,
      hasCubemap: useCubemap,
    });

    if (hdTex !== null) {
      this.hdCarProgram.setInt('u_hasTexture', 1);
      this.hdCarProgram.setVec2('u_texSize', hdTex.width, hdTex.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, hdTex.texture);
      this.hdCarProgram.setInt('u_carTexArray', 0);
    } else {
      this.hdCarProgram.setInt('u_hasTexture', 0);
      this.hdCarProgram.setVec2('u_texSize', 1, 1);
      this.hdCarProgram.setInt('u_carTexArray', 0);
    }

    const texUnit1 = gl.TEXTURE1 ?? gl.TEXTURE0 + 1;
    this.hdCarProgram.setInt('u_materialMaskArray', 1);
    if (hdMask !== null && !hdMask.isDisposed()) {
      this.hdCarProgram.setInt('u_hasMaterialMask', 1);
      gl.activeTexture(texUnit1);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, hdMask.texture);
    } else {
      this.hdCarProgram.setInt('u_hasMaterialMask', 0);
    }

    const texUnit2 = gl.TEXTURE2 ?? gl.TEXTURE0 + 2;
    const cubeTarget = gl.TEXTURE_CUBE_MAP ?? GL_TEXTURE_CUBE_MAP;
    this.hdCarProgram.setInt('u_envCubemap', 2);
    if (useCubemap) {
      gl.activeTexture(texUnit2);
      gl.bindTexture(cubeTarget, this.envCubemap.getTexture());
    }

    mesh.drawBatches();
    this.frameDrawCalls += mesh.data.batches.length;
    this.frameRenderedTriangles += Math.floor(mesh.data.indicesUint16.length / 3);

    let wireWheelCount = 0;
    if (
      slot.frontWheelMesh !== null &&
      slot.rearWheelMesh !== null &&
      slot.carModel.wheels.length >= 4
    ) {
      this.hdCarProgram.setInt('u_isWheelMesh', 1);
      if (!slot.usesCdpWheelPalette) {
        const fallbackImg = slot.getWheelFallbackImage();
        const fallbackTex = slot.ensureWheelFallbackHdTex();
        this.hdCarProgram.setInt('u_hasMaterialMask', 0);
        if (fallbackImg !== null && fallbackTex !== null) {
          this.hdCarProgram.setInt('u_hasTexture', 1);
          this.hdCarProgram.setVec2('u_texSize', fallbackImg.width, fallbackImg.height);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D_ARRAY, fallbackTex);
          this.hdCarProgram.setInt('u_carTexArray', 0);
        } else {
          this.hdCarProgram.setInt('u_hasTexture', 0);
        }
      }
      wireWheelCount = this.drawSlotWheels(
        this.hdCarProgram,
        slot,
        viewProj,
        wheelStates,
        wireframe,
        wheelSpinBlur,
      );
      this.hdCarProgram.setInt('u_isWheelMesh', 0);
    }

    if (useCubemap) {
      gl.activeTexture(texUnit2);
      gl.bindTexture(cubeTarget, null);
    }
    gl.activeTexture(texUnit1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    if (isGhost) {
      gl.disable(gl.BLEND);
      gl.depthMask(true);
    }

    if (wireframe) {
      this.carWireframeProgram.use();
      this.carWireframeProgram.setMat4('u_mvp', this.carMvpScratch);
      this.carWireframeProgram.setFloat('u_vertexScale', mesh.data.vertexScale);
      this.carWireframeProgram.setVec2('u_internalRes', safeW, safeH);
      this.carWireframeProgram.setInt('u_vertexSnap', 0);
      this.carWireframeProgram.setVec4('u_wireColor', 0.95, 0.75, 0.2, 1.0);
      mesh.drawWireframe();
      this.frameDrawCalls += 1;

      for (let wi = 0; wi < wireWheelCount; wi += 1) {
        const wMesh = this.wheelWireMeshesScratch[wi];
        if (wMesh === null || wMesh === undefined) continue;
        this.carWireframeProgram.setMat4('u_mvp', this.wheelWireMvpScratch[wi]!);
        this.carWireframeProgram.setFloat('u_vertexScale', wMesh.data.vertexScale);
        wMesh.drawWireframe();
        this.frameDrawCalls += 1;
      }
    }
  }

  private drawCarSlotPs1(
    slot: CarGpuSlot<WebGL2DriveRendererContext>,
    mesh: CarRenderMesh,
    viewProj: Float32Array,
    pose: VehiclePose,
    comHeightMeters: number,
    wheelStates: DriveWheelRenderTuple | undefined,
    vertexSnap: boolean,
    affineMapping: boolean,
    dithering: boolean,
    quantize15: boolean,
    wireframe: boolean,
    isGhost = false,
  ): void {
    const gl = this.gl;

    buildCarWorldModelMatrixInto(pose, comHeightMeters, slot.visualBottomY, this.carModelMatScratch);
    multiplyMat4Into(viewProj, this.carModelMatScratch, this.carMvpScratch);

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    if (isGhost) {
      gl.depthMask(false);
      gl.enable(gl.BLEND);
      gl.blendColor(0, 0, 0, GHOST_RENDER_ALPHA);
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
    } else {
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    const paletteRowOffset =
      slot.carModel.texture !== null
        ? getPaletteRowOffsetForSlot(
            slot.getColorSlotIndex(),
            slot.carModel.texture.source.colorCount,
          )
        : 0;

    this.ps1CarProgram.use();
    this.ps1CarProgram.setInt('u_useInstancing', 0);
    this.ps1CarProgram.setMat4('u_mvp', this.carMvpScratch);
    this.ps1CarProgram.setMat4('u_model', this.carModelMatScratch);
    this.ps1CarProgram.setFloat('u_vertexScale', mesh.data.vertexScale);
    this.ps1CarProgram.setVec2('u_internalRes', this.ps1Width, this.ps1Height);
    this.ps1CarProgram.setInt('u_vertexSnap', vertexSnap ? 1 : 0);
    this.ps1CarProgram.setVec3('u_lightDir', 0.45, 0.8, -0.55);
    this.ps1CarProgram.setInt('u_paletteRowOffset', paletteRowOffset);
    this.ps1CarProgram.setInt('u_affineMapping', affineMapping ? 1 : 0);
    this.ps1CarProgram.setInt('u_dithering', dithering ? 1 : 0);
    this.ps1CarProgram.setInt('u_quantize15', quantize15 ? 1 : 0);
    this.ps1CarProgram.setFloat('u_ghostTintMix', isGhost ? GHOST_TINT_MIX : 0);

    if (slot.ps1Tex !== null) {
      this.ps1CarProgram.setInt('u_hasTexture', 1);
      this.ps1CarProgram.setIVec2('u_texSize', slot.ps1Tex.width, slot.ps1Tex.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, slot.ps1Tex.indexTex);
      this.ps1CarProgram.setInt('u_indexTex', 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, slot.ps1Tex.paletteTex);
      this.ps1CarProgram.setInt('u_paletteTex', 1);
    } else {
      this.ps1CarProgram.setInt('u_hasTexture', 0);
      this.ps1CarProgram.setIVec2('u_texSize', 1, 1);
    }

    mesh.drawBatches();
    this.frameDrawCalls += mesh.data.batches.length;
    this.frameRenderedTriangles += Math.floor(mesh.data.indicesUint16.length / 3);

    let wireWheelCount = 0;
    if (
      slot.frontWheelMesh !== null &&
      slot.rearWheelMesh !== null &&
      slot.carModel.wheels.length >= 4
    ) {
      if (!slot.usesCdpWheelPalette) {
        const fallbackPs1Tex = slot.getWheelFallbackPs1Tex();
        if (fallbackPs1Tex !== null) {
          this.ps1CarProgram.setInt('u_hasTexture', 1);
          this.ps1CarProgram.setInt('u_paletteRowOffset', 0);
          this.ps1CarProgram.setIVec2('u_texSize', fallbackPs1Tex.width, fallbackPs1Tex.height);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, fallbackPs1Tex.indexTex);
          this.ps1CarProgram.setInt('u_indexTex', 0);

          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, fallbackPs1Tex.paletteTex);
          this.ps1CarProgram.setInt('u_paletteTex', 1);
        } else {
          this.ps1CarProgram.setInt('u_hasTexture', 0);
        }
      }
      wireWheelCount = this.drawSlotWheels(this.ps1CarProgram, slot, viewProj, wheelStates, wireframe);
    }

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (isGhost) {
      gl.disable(gl.BLEND);
      gl.depthMask(true);
    }

    if (wireframe) {
      this.carWireframeProgram.use();
      this.carWireframeProgram.setMat4('u_mvp', this.carMvpScratch);
      this.carWireframeProgram.setFloat('u_vertexScale', mesh.data.vertexScale);
      this.carWireframeProgram.setVec2('u_internalRes', this.ps1Width, this.ps1Height);
      this.carWireframeProgram.setInt('u_vertexSnap', vertexSnap ? 1 : 0);
      this.carWireframeProgram.setVec4('u_wireColor', 0.95, 0.75, 0.2, 1.0);
      mesh.drawWireframe();
      this.frameDrawCalls += 1;

      for (let wi = 0; wi < wireWheelCount; wi += 1) {
        const wMesh = this.wheelWireMeshesScratch[wi];
        if (wMesh === null || wMesh === undefined) continue;
        this.carWireframeProgram.setMat4('u_mvp', this.wheelWireMvpScratch[wi]!);
        this.carWireframeProgram.setFloat('u_vertexScale', wMesh.data.vertexScale);
        wMesh.drawWireframe();
        this.frameDrawCalls += 1;
      }
    }
  }

  private renderHd(
    viewProj: Float32Array,
    planes: FrustumPlanes,
    camPos: readonly [number, number, number],
    carPose: VehiclePose,
    comHeightMeters: number,
    safeW: number,
    safeH: number,
    visibleCount: number,
    totalSegments: number,
    options: DriveRenderOptions,
  ): DriveRenderStats {
    if (options.hdAnisotropy !== undefined && options.hdAnisotropy !== this.hdAnisotropy) {
      this.setHdAnisotropy(options.hdAnisotropy);
    }

    const hdAspectMode = options.hdAspectMode ?? this.defaultHdAspectMode;
    const crtFilter = options.crtFilter ?? this.defaultCrtFilter;
    const framing = computePresentationFramingInto(
      this.framingScratch,
      safeW,
      safeH,
      'hd',
      safeW,
      safeH,
      hdAspectMode,
      undefined,
      options.hdRenderScale ?? 1,
    );
    const rtW = framing.renderTargetWidth;
    const rtH = framing.renderTargetHeight;
    this.ensureHdFramebuffers(rtW, rtH, options.msaaSamples);
    const gl = this.gl;

    this.frameDrawCalls = 0;
    this.frameRenderedTriangles = 0;
    this.frameInstancedDrawCalls = 0;
    const wireframe = options.wireframe === true;
    const paintClearcoat = options.paintClearcoat ?? true;
    const reflectionMode = options.reflectionMode ?? 'gradient';
    const wheelSpinBlur = options.wheelSpinBlur ?? true;
    const dynamicLights = options.dynamicLights ?? true;
    const nightLightsEnabled = options.nightLightsEnabled ?? this.trackEnvironment.isNight;
    const playerBrakeIntensity = options.brakeIntensity ?? 0;
    const headlightProjectionEnabled =
      dynamicLights && nightLightsEnabled && (options.headlightProjection ?? true);

    // Pass 0 (High/Ultra only): Amortized 1-face/frame 64×64 Env Cubemap from player pose.
    let cubemapReady = false;
    if (paintClearcoat && reflectionMode === 'cubemap' && this.carSlot !== null) {
      cubemapReady = this.renderEnvCubemapFace(carPose, options.opponents);
    } else if (reflectionMode !== 'cubemap' && this.envCubemap.isAllocated()) {
      this.envCubemap.releaseResources();
    }

    const renderTarget = this.hdMsaaFbo ?? this.hdResolveFbo;
    gl.bindFramebuffer(gl.FRAMEBUFFER, renderTarget);
    gl.viewport(0, 0, rtW, rtH);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.BLEND);
    gl.clearColor(
      this.clearColor[0],
      this.clearColor[1],
      this.clearColor[2],
      this.clearColor[3],
    );
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Pass 1: Track into shared depth-tested FBO
    if (this.trackMesh !== null && this.trackAtlas !== null) {
      const useAlphaToCoverage = (options.alphaToCoverage ?? false) && this.hdMsaaFbo !== null;
      const microBumpEnabled = options.trackMicroBump ?? false;
      const microBumpStrength = microBumpEnabled
        ? Math.max(0, options.microBumpStrength ?? HD_TRACK_DEFAULT_MICRO_BUMP_STRENGTH)
        : 0;
      const microBumpActive = microBumpEnabled && microBumpStrength > 0;
      const mipBias =
        options.mipBias ??
        (microBumpActive || this.hdAnisotropy > 1 ? HD_TRACK_DEFAULT_MIP_BIAS : 0);

      this.hdTrackProgram.use();
      this.hdTrackProgram.setMat4('u_viewProj', viewProj);
      this.hdTrackProgram.setInt('u_alphaToCoverage', useAlphaToCoverage ? 1 : 0);
      this.hdTrackProgram.setInt('u_microBumpEnabled', microBumpActive ? 1 : 0);
      this.hdTrackProgram.setFloat('u_microBumpStrength', microBumpStrength);
      this.hdTrackProgram.setFloat('u_mipBias', mipBias);
      this.hdTrackProgram.setVec3('u_cameraPos', camPos[0], camPos[1], camPos[2]);
      this.hdTrackProgram.setVec3(
        'u_lightDir',
        this.trackEnvironment.lightDir[0],
        this.trackEnvironment.lightDir[1],
        this.trackEnvironment.lightDir[2],
      );

      // M13.4: Optional shader-based asphalt headlight cone projection (player + up to 2 nearest AI cars on night tracks).
      let headlightCount = 0;
      if (headlightProjectionEnabled && this.carSlot !== null) {
        const playerBounds = this.carSlot.getPrimaryMesh()?.data.boundsMeters;
        const playerOverhang = playerBounds !== undefined ? Math.max(1.2, -playerBounds.min[2]) : 2.0;
        const playerHalfSpread =
          playerBounds !== undefined
            ? Math.max(0.42, Math.min(0.85, (playerBounds.max[0] - playerBounds.min[0]) * 0.36))
            : HD_TRACK_HEADLIGHT_DEFAULT_HALF_SPREAD_METERS;
        fillTrackHeadlightSlotFromPose(
          carPose,
          playerOverhang,
          playerHalfSpread,
          HD_TRACK_HEADLIGHT_DEFAULT_RANGE_METERS,
          1.15,
          this.headlightSlotsScratch[0],
        );
        headlightCount = 1;

        if (options.opponents !== undefined && options.opponents.length > 0) {
          this.nearestAiIndicesScratch[0] = -1;
          this.nearestAiIndicesScratch[1] = -1;
          this.nearestAiDistSqScratch[0] = Infinity;
          this.nearestAiDistSqScratch[1] = Infinity;
          const maxDistSq =
            HD_TRACK_HEADLIGHT_AI_MAX_DISTANCE_METERS * HD_TRACK_HEADLIGHT_AI_MAX_DISTANCE_METERS;

          for (let i = 0; i < options.opponents.length; i += 1) {
            const opp = options.opponents[i]!;
            const p = opp.pose.position;
            const dx = p.x - camPos[0];
            const dy = p.y - camPos[1];
            const dz = p.z - camPos[2];
            const distSq = dx * dx + dy * dy + dz * dz;
            if (distSq > maxDistSq) {
              continue;
            }
            if (distSq < this.nearestAiDistSqScratch[0]) {
              this.nearestAiDistSqScratch[1] = this.nearestAiDistSqScratch[0];
              this.nearestAiIndicesScratch[1] = this.nearestAiIndicesScratch[0];
              this.nearestAiDistSqScratch[0] = distSq;
              this.nearestAiIndicesScratch[0] = i;
            } else if (distSq < this.nearestAiDistSqScratch[1]) {
              this.nearestAiDistSqScratch[1] = distSq;
              this.nearestAiIndicesScratch[1] = i;
            }
          }

          for (let k = 0; k < 2 && headlightCount < MAX_TRACK_HEADLIGHT_CARS; k += 1) {
            const aiIdx = this.nearestAiIndicesScratch[k]!;
            if (aiIdx < 0) {
              continue;
            }
            const opp = options.opponents[aiIdx]!;
            const aiSlot = this.opponentSlots.get(opp.id);
            const aiBounds = aiSlot?.getPrimaryMesh()?.data.boundsMeters;
            const aiOverhang = aiBounds !== undefined ? Math.max(1.2, -aiBounds.min[2]) : 1.95;
            const aiHalfSpread =
              aiBounds !== undefined
                ? Math.max(0.42, Math.min(0.85, (aiBounds.max[0] - aiBounds.min[0]) * 0.36))
                : HD_TRACK_HEADLIGHT_DEFAULT_HALF_SPREAD_METERS;
            fillTrackHeadlightSlotFromPose(
              opp.pose,
              aiOverhang,
              aiHalfSpread,
              HD_TRACK_HEADLIGHT_DEFAULT_RANGE_METERS * 0.85,
              0.85,
              this.headlightSlotsScratch[headlightCount]!,
            );
            headlightCount += 1;
          }
        }
      }
      applyHdTrackHeadlightUniforms(
        this.hdTrackProgram,
        headlightProjectionEnabled && headlightCount > 0,
        headlightCount,
        this.headlightSlotsScratch,
      );
      this.bindTrackAtlas(this.hdTrackProgram, true);

      const sampleAlphaToCoverageCap =
        gl.SAMPLE_ALPHA_TO_COVERAGE ?? GL_SAMPLE_ALPHA_TO_COVERAGE;
      if (useAlphaToCoverage) {
        gl.enable(sampleAlphaToCoverageCap);
      }
      let trackRes: { readonly drawCalls: number; readonly renderedTriangles: number };
      try {
        trackRes = this.trackMesh.drawVisibleSegments(this.visibleMask);
      } finally {
        if (useAlphaToCoverage) {
          gl.disable(sampleAlphaToCoverageCap);
        }
      }
      this.frameDrawCalls += trackRes.drawCalls;
      this.frameRenderedTriangles += trackRes.renderedTriangles;

      const texUnit2 = gl.TEXTURE2 ?? gl.TEXTURE0 + 2;
      gl.activeTexture(texUnit2);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);

      if (wireframe) {
        this.trackWireframeProgram.use();
        this.trackWireframeProgram.setMat4('u_viewProj', viewProj);
        this.trackWireframeProgram.setVec2('u_internalRes', rtW, rtH);
        this.trackWireframeProgram.setInt('u_vertexSnap', 0);
        this.trackWireframeProgram.setVec4('u_wireColor', 0.15, 0.95, 0.65, 1.0);
        this.frameDrawCalls += this.trackMesh.drawVisibleWireframe(this.visibleMask);
      }
    }

    // Pass 2: Player car + visible frustum-culled opponent cars into the exact same FBO & depth buffer
    if (this.carSlot !== null) {
      const playerMesh = this.carSlot.getPrimaryMesh();
      if (playerMesh !== null) {
        this.drawCarSlotHd(
          this.carSlot,
          playerMesh,
          viewProj,
          camPos,
          carPose,
          comHeightMeters,
          options.wheelStates,
          rtW,
          rtH,
          wireframe,
          paintClearcoat,
          reflectionMode,
          wheelSpinBlur,
          cubemapReady,
          dynamicLights,
          nightLightsEnabled,
          playerBrakeIntensity,
        );
      }
    }

    if (options.opponents !== undefined && this.opponentSlots.size > 0) {
      for (let i = 0; i < options.opponents.length; i += 1) {
        const opp = options.opponents[i]!;
        const slot = this.opponentSlots.get(opp.id);
        if (slot === undefined) {
          continue;
        }
        const p = opp.pose.position;
        if (!isSphereInFrustum(planes, p.x, p.y, p.z, OPPONENT_CULL_RADIUS_METERS)) {
          continue;
        }
        const dist = Math.hypot(p.x - camPos[0], p.y - camPos[1], p.z - camPos[2]);
        const mesh = slot.getMeshForDistance(dist);
        if (mesh === null) {
          continue;
        }
        this.drawCarSlotHd(
          slot,
          mesh,
          viewProj,
          camPos,
          opp.pose,
          opp.comHeightMeters,
          opp.wheelStates,
          rtW,
          rtH,
          wireframe,
          paintClearcoat,
          reflectionMode === 'cubemap' ? 'gradient' : reflectionMode,
          wheelSpinBlur,
          false,
          dynamicLights,
          nightLightsEnabled,
          opp.brakeIntensity ?? 0,
        );
      }
    }

    // Pass 3: Translucent authentic ghost car (depth-tested against opaque track/cars, depthMask=false)
    if (options.ghost !== undefined && this.ghostSlot !== null) {
      const gp = options.ghost.pose.position;
      if (isSphereInFrustum(planes, gp.x, gp.y, gp.z, OPPONENT_CULL_RADIUS_METERS)) {
        const dist = Math.hypot(gp.x - camPos[0], gp.y - camPos[1], gp.z - camPos[2]);
        const ghostMesh = this.ghostSlot.getMeshForDistance(dist);
        if (ghostMesh !== null) {
          this.drawCarSlotHd(
            this.ghostSlot,
            ghostMesh,
            viewProj,
            camPos,
            options.ghost.pose,
            options.ghost.comHeightMeters,
            options.ghost.wheelStates,
            rtW,
            rtH,
            wireframe,
            false,
            'off',
            false,
            false,
            false,
            false,
            0,
            true,
          );
        }
      }
    }

    if (this.hdMsaaFbo !== null) {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.hdMsaaFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, this.hdResolveFbo);
      gl.blitFramebuffer(0, 0, rtW, rtH, 0, 0, rtW, rtH, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    if (framing.isLetterboxed) {
      gl.viewport(0, 0, safeW, safeH);
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    gl.viewport(
      framing.presentRect.x,
      framing.presentRect.y,
      framing.presentRect.width,
      framing.presentRect.height,
    );
    this.presentProgram.use();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.hdResolveColorTex);
    this.presentProgram.setInt('u_colorTex', 0);
    applyPresentCrtUniforms(
      this.presentProgram,
      crtFilter,
      rtW,
      rtH,
      framing.presentRect.width,
      framing.presentRect.height,
    );
    gl.bindVertexArray(this.presentVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.lastStatsScratch.totalSegments = totalSegments;
    this.lastStatsScratch.visibleSegments = visibleCount;
    this.lastStatsScratch.culledSegments = Math.max(0, totalSegments - visibleCount);
    this.lastStatsScratch.drawCalls = this.frameDrawCalls;
    this.lastStatsScratch.renderedTriangles = this.frameRenderedTriangles;
    this.lastStatsScratch.instancedDrawCalls = this.frameInstancedDrawCalls;
    this.lastStats = this.lastStatsScratch;
    return this.lastStats;
  }

  private renderPs1(
    viewProj: Float32Array,
    planes: FrustumPlanes,
    camPos: readonly [number, number, number],
    carPose: VehiclePose,
    comHeightMeters: number,
    safeW: number,
    safeH: number,
    visibleCount: number,
    totalSegments: number,
    options: DriveRenderOptions,
  ): DriveRenderStats {
    if (this.ps1Fbo === null) {
      this.allocatePs1Framebuffer(this.ps1Width, this.ps1Height);
    }
    const gl = this.gl;
    const vertexSnap = options.ps1VertexSnap ?? true;
    const affineMapping = options.ps1AffineMapping ?? true;
    const dithering = options.ps1Dithering ?? true;
    const quantize15 = options.ps1Quantize15Bit ?? dithering;
    const displayAspect = options.ps1DisplayAspect ?? this.ps1DisplayAspect;
    const crtFilter = options.crtFilter ?? this.defaultCrtFilter;
    const wireframe = options.wireframe === true;

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.ps1Fbo);
    gl.viewport(0, 0, this.ps1Width, this.ps1Height);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.BLEND);
    gl.clearColor(
      this.clearColor[0],
      this.clearColor[1],
      this.clearColor[2],
      this.clearColor[3],
    );
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    this.frameDrawCalls = 0;
    this.frameRenderedTriangles = 0;
    this.frameInstancedDrawCalls = 0;

    // Pass 1: Track into PS1 low-res FBO
    if (this.trackMesh !== null && this.trackAtlas !== null) {
      this.ps1TrackProgram.use();
      this.ps1TrackProgram.setMat4('u_viewProj', viewProj);
      this.ps1TrackProgram.setVec2('u_internalRes', this.ps1Width, this.ps1Height);
      this.ps1TrackProgram.setInt('u_vertexSnap', vertexSnap ? 1 : 0);
      this.ps1TrackProgram.setInt('u_affineMapping', affineMapping ? 1 : 0);
      this.ps1TrackProgram.setInt('u_dithering', dithering ? 1 : 0);
      this.ps1TrackProgram.setInt('u_quantize15', quantize15 ? 1 : 0);
      this.bindTrackAtlas(this.ps1TrackProgram, false);

      const trackRes = this.trackMesh.drawVisibleSegments(this.visibleMask);
      this.frameDrawCalls += trackRes.drawCalls;
      this.frameRenderedTriangles += trackRes.renderedTriangles;

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);

      if (wireframe) {
        this.trackWireframeProgram.use();
        this.trackWireframeProgram.setMat4('u_viewProj', viewProj);
        this.trackWireframeProgram.setVec2('u_internalRes', this.ps1Width, this.ps1Height);
        this.trackWireframeProgram.setInt('u_vertexSnap', vertexSnap ? 1 : 0);
        this.trackWireframeProgram.setVec4('u_wireColor', 0.15, 0.95, 0.65, 1.0);
        this.frameDrawCalls += this.trackMesh.drawVisibleWireframe(this.visibleMask);
      }
    }

    // Pass 2: Player car + visible frustum-culled opponent cars into the exact same PS1 FBO
    if (this.carSlot !== null) {
      const playerMesh = this.carSlot.getPrimaryMesh();
      if (playerMesh !== null) {
        this.drawCarSlotPs1(
          this.carSlot,
          playerMesh,
          viewProj,
          carPose,
          comHeightMeters,
          options.wheelStates,
          vertexSnap,
          affineMapping,
          dithering,
          quantize15,
          wireframe,
        );
      }
    }

    if (options.opponents !== undefined && this.opponentSlots.size > 0) {
      for (let i = 0; i < options.opponents.length; i += 1) {
        const opp = options.opponents[i]!;
        const slot = this.opponentSlots.get(opp.id);
        if (slot === undefined) {
          continue;
        }
        const p = opp.pose.position;
        if (!isSphereInFrustum(planes, p.x, p.y, p.z, OPPONENT_CULL_RADIUS_METERS)) {
          continue;
        }
        const dist = Math.hypot(p.x - camPos[0], p.y - camPos[1], p.z - camPos[2]);
        const mesh = slot.getMeshForDistance(dist);
        if (mesh === null) {
          continue;
        }
        this.drawCarSlotPs1(
          slot,
          mesh,
          viewProj,
          opp.pose,
          opp.comHeightMeters,
          opp.wheelStates,
          vertexSnap,
          affineMapping,
          dithering,
          quantize15,
          wireframe,
        );
      }
    }

    // Pass 3: Translucent authentic ghost car into PS1 FBO
    if (options.ghost !== undefined && this.ghostSlot !== null) {
      const gp = options.ghost.pose.position;
      if (isSphereInFrustum(planes, gp.x, gp.y, gp.z, OPPONENT_CULL_RADIUS_METERS)) {
        const dist = Math.hypot(gp.x - camPos[0], gp.y - camPos[1], gp.z - camPos[2]);
        const ghostMesh = this.ghostSlot.getMeshForDistance(dist);
        if (ghostMesh !== null) {
          this.drawCarSlotPs1(
            this.ghostSlot,
            ghostMesh,
            viewProj,
            options.ghost.pose,
            options.ghost.comHeightMeters,
            options.ghost.wheelStates,
            vertexSnap,
            affineMapping,
            dithering,
            quantize15,
            wireframe,
            true,
          );
        }
      }
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.viewport(0, 0, safeW, safeH);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const framing = computePresentationFramingInto(
      this.framingScratch,
      safeW,
      safeH,
      'ps1',
      this.ps1Width,
      this.ps1Height,
      'widescreen',
      displayAspect,
    );
    const rect = framing.presentRect;
    gl.viewport(rect.x, rect.y, rect.width, rect.height);

    this.presentProgram.use();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.ps1ColorTex);
    this.presentProgram.setInt('u_colorTex', 0);
    applyPresentCrtUniforms(
      this.presentProgram,
      crtFilter,
      this.ps1Width,
      this.ps1Height,
      rect.width,
      rect.height,
    );
    gl.bindVertexArray(this.presentVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.lastStatsScratch.totalSegments = totalSegments;
    this.lastStatsScratch.visibleSegments = visibleCount;
    this.lastStatsScratch.culledSegments = Math.max(0, totalSegments - visibleCount);
    this.lastStatsScratch.drawCalls = this.frameDrawCalls;
    this.lastStatsScratch.renderedTriangles = this.frameRenderedTriangles;
    this.lastStatsScratch.instancedDrawCalls = this.frameInstancedDrawCalls;
    this.lastStats = this.lastStatsScratch;
    return this.lastStats;
  }

  private ensureHdFramebuffers(
    width: number,
    height: number,
    requestedSamplesOverride?: number,
  ): void {
    const gl = this.gl;
    const maxSamplesRaw: unknown = gl.getParameter(gl.MAX_SAMPLES);
    const maxDriverSamples =
      typeof maxSamplesRaw === 'number' && Number.isFinite(maxSamplesRaw) ? maxSamplesRaw : 0;
    const requestedSamples =
      requestedSamplesOverride !== undefined
        ? Math.max(0, Math.floor(requestedSamplesOverride))
        : this.msaaRequested
          ? this.maxRequestedSamples
          : 0;
    const samples =
      requestedSamples >= 2 && maxDriverSamples >= 2
        ? Math.min(requestedSamples, maxDriverSamples)
        : 0;

    if (
      width === this.hdWidth &&
      height === this.hdHeight &&
      samples === this.hdActiveSamples &&
      this.hdResolveFbo !== null
    ) {
      return;
    }

    this.releaseHdFramebuffers();

    const resolveFbo = gl.createFramebuffer();
    const resolveColorTex = gl.createTexture();
    const resolveDepthRb = samples < 2 ? gl.createRenderbuffer() : null;

    if (
      resolveFbo === null ||
      resolveColorTex === null ||
      (samples < 2 && resolveDepthRb === null)
    ) {
      if (resolveFbo !== null) gl.deleteFramebuffer(resolveFbo);
      if (resolveColorTex !== null) gl.deleteTexture(resolveColorTex);
      if (resolveDepthRb !== null) gl.deleteRenderbuffer(resolveDepthRb);
      throw new Error('Failed to allocate HD drive resolve framebuffer resources.');
    }

    let msaaFbo: WebGLFramebuffer | null = null;
    let msaaColorRb: WebGLRenderbuffer | null = null;
    let msaaDepthRb: WebGLRenderbuffer | null = null;

    try {
      gl.bindTexture(gl.TEXTURE_2D, resolveColorTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, null);

      gl.bindFramebuffer(gl.FRAMEBUFFER, resolveFbo);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        resolveColorTex,
        0,
      );

      if (resolveDepthRb !== null) {
        gl.bindRenderbuffer(gl.RENDERBUFFER, resolveDepthRb);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
        gl.bindRenderbuffer(gl.RENDERBUFFER, null);
        gl.framebufferRenderbuffer(
          gl.FRAMEBUFFER,
          gl.DEPTH_ATTACHMENT,
          gl.RENDERBUFFER,
          resolveDepthRb,
        );
      }

      const resolveStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (resolveStatus !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error(`Incomplete HD drive resolve framebuffer: 0x${resolveStatus.toString(16)}`);
      }

      if (samples >= 2) {
        msaaFbo = gl.createFramebuffer();
        msaaColorRb = gl.createRenderbuffer();
        msaaDepthRb = gl.createRenderbuffer();
        if (msaaFbo === null || msaaColorRb === null || msaaDepthRb === null) {
          throw new Error('Failed to allocate HD drive MSAA framebuffer resources.');
        }

        gl.bindRenderbuffer(gl.RENDERBUFFER, msaaColorRb);
        gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, width, height);

        gl.bindRenderbuffer(gl.RENDERBUFFER, msaaDepthRb);
        gl.renderbufferStorageMultisample(
          gl.RENDERBUFFER,
          samples,
          gl.DEPTH_COMPONENT24,
          width,
          height,
        );
        gl.bindRenderbuffer(gl.RENDERBUFFER, null);

        gl.bindFramebuffer(gl.FRAMEBUFFER, msaaFbo);
        gl.framebufferRenderbuffer(
          gl.FRAMEBUFFER,
          gl.COLOR_ATTACHMENT0,
          gl.RENDERBUFFER,
          msaaColorRb,
        );
        gl.framebufferRenderbuffer(
          gl.FRAMEBUFFER,
          gl.DEPTH_ATTACHMENT,
          gl.RENDERBUFFER,
          msaaDepthRb,
        );

        const msaaStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (msaaStatus !== gl.FRAMEBUFFER_COMPLETE) {
          throw new Error(`Incomplete HD drive MSAA framebuffer: 0x${msaaStatus.toString(16)}`);
        }
      }
    } catch (error) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (msaaFbo !== null) gl.deleteFramebuffer(msaaFbo);
      if (msaaColorRb !== null) gl.deleteRenderbuffer(msaaColorRb);
      if (msaaDepthRb !== null) gl.deleteRenderbuffer(msaaDepthRb);
      gl.deleteFramebuffer(resolveFbo);
      gl.deleteTexture(resolveColorTex);
      if (resolveDepthRb !== null) gl.deleteRenderbuffer(resolveDepthRb);
      throw error;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.hdWidth = width;
    this.hdHeight = height;
    this.hdActiveSamples = samples;
    this.hdResolveFbo = resolveFbo;
    this.hdResolveColorTex = resolveColorTex;
    this.hdResolveDepthRb = resolveDepthRb;
    this.hdMsaaFbo = msaaFbo;
    this.hdMsaaColorRb = msaaColorRb;
    this.hdMsaaDepthRb = msaaDepthRb;
  }

  private allocatePs1Framebuffer(width: number, height: number): void {
    this.releasePs1Framebuffer();
    const gl = this.gl;
    const fbo = gl.createFramebuffer();
    const tex = gl.createTexture();
    const rb = gl.createRenderbuffer();
    if (fbo === null || tex === null || rb === null) {
      if (fbo !== null) gl.deleteFramebuffer(fbo);
      if (tex !== null) gl.deleteTexture(tex);
      if (rb !== null) gl.deleteRenderbuffer(rb);
      throw new Error('Failed to allocate PS1 drive framebuffer resources.');
    }

    try {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, null);

      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, width, height);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);

      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error(`Incomplete PS1 drive framebuffer: 0x${status.toString(16)}`);
      }
    } catch (error) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      gl.deleteRenderbuffer(rb);
      throw error;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.ps1Fbo = fbo;
    this.ps1ColorTex = tex;
    this.ps1DepthRb = rb;
  }

  private releaseHdFramebuffers(): void {
    const gl = this.gl;
    if (this.hdMsaaFbo !== null) {
      gl.deleteFramebuffer(this.hdMsaaFbo);
      this.hdMsaaFbo = null;
    }
    if (this.hdMsaaColorRb !== null) {
      gl.deleteRenderbuffer(this.hdMsaaColorRb);
      this.hdMsaaColorRb = null;
    }
    if (this.hdMsaaDepthRb !== null) {
      gl.deleteRenderbuffer(this.hdMsaaDepthRb);
      this.hdMsaaDepthRb = null;
    }
    if (this.hdResolveFbo !== null) {
      gl.deleteFramebuffer(this.hdResolveFbo);
      this.hdResolveFbo = null;
    }
    if (this.hdResolveColorTex !== null) {
      gl.deleteTexture(this.hdResolveColorTex);
      this.hdResolveColorTex = null;
    }
    if (this.hdResolveDepthRb !== null) {
      gl.deleteRenderbuffer(this.hdResolveDepthRb);
      this.hdResolveDepthRb = null;
    }
    this.hdWidth = 0;
    this.hdHeight = 0;
    this.hdActiveSamples = 0;
  }

  private releasePs1Framebuffer(): void {
    const gl = this.gl;
    if (this.ps1Fbo !== null) {
      gl.deleteFramebuffer(this.ps1Fbo);
      this.ps1Fbo = null;
    }
    if (this.ps1ColorTex !== null) {
      gl.deleteTexture(this.ps1ColorTex);
      this.ps1ColorTex = null;
    }
    if (this.ps1DepthRb !== null) {
      gl.deleteRenderbuffer(this.ps1DepthRb);
      this.ps1DepthRb = null;
    }
  }

  private releaseTrackResources(): void {
    this.trackMesh?.dispose();
    this.trackMesh = null;
    this.trackAtlas?.dispose();
    this.trackAtlas = null;
  }

  private releaseCarResources(): void {
    this.carSlot?.dispose();
    this.carSlot = null;
  }

  public getLodIndex(): number {
    return this.carLodIndex;
  }

  public pollGlError(): GlErrorStatus {
    return pollGlError(this.gl as unknown as WebGL2ErrorContext);
  }

  public getResourceCounts(): GpuResourceCounts {
    if (this.disposed) {
      return EMPTY_GPU_RESOURCE_COUNTS;
    }
    const fboCount =
      (this.ps1Fbo !== null ? 1 : 0) +
      (this.hdResolveFbo !== null ? 1 : 0) +
      (this.hdMsaaFbo !== null ? 1 : 0);
    const rbCount =
      (this.ps1DepthRb !== null ? 1 : 0) +
      (this.hdResolveDepthRb !== null ? 1 : 0) +
      (this.hdMsaaColorRb !== null ? 1 : 0) +
      (this.hdMsaaDepthRb !== null ? 1 : 0);
    const fboTexCount =
      (this.ps1ColorTex !== null ? 1 : 0) +
      (this.hdResolveColorTex !== null ? 1 : 0);

    let counts = addResourceCounts(
      this.hdTrackProgram.getResourceCounts(),
      this.ps1TrackProgram.getResourceCounts(),
      this.hdCarProgram.getResourceCounts(),
      this.ps1CarProgram.getResourceCounts(),
      this.trackWireframeProgram.getResourceCounts(),
      this.carWireframeProgram.getResourceCounts(),
      this.presentProgram.getResourceCounts(),
      this.trackMesh?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.trackAtlas?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.carSlot?.getResourceCounts() ?? EMPTY_GPU_RESOURCE_COUNTS,
      this.envCubemap.getResourceCounts(),
      {
        programs: 0,
        vaos: 1,
        buffers: 0,
        textures: fboTexCount,
        framebuffers: fboCount,
        renderbuffers: rbCount,
      },
    );

    for (const slot of this.opponentSlots.values()) {
      counts = addResourceCounts(counts, slot.getResourceCounts());
    }
    if (this.ghostSlot !== null) {
      counts = addResourceCounts(counts, this.ghostSlot.getResourceCounts());
    }
    return counts;
  }

  public invalidateOnContextLost(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.ps1Fbo = null;
    this.ps1ColorTex = null;
    this.ps1DepthRb = null;
    this.hdResolveFbo = null;
    this.hdResolveColorTex = null;
    this.hdResolveDepthRb = null;
    this.hdMsaaFbo = null;
    this.hdMsaaColorRb = null;
    this.hdMsaaDepthRb = null;
    this.hdWidth = 0;
    this.hdHeight = 0;
    this.hdActiveSamples = 0;
    this.trackMesh = null;
    this.trackAtlas = null;
    this.trackModel = null;
    this.carSlot?.invalidateOnContextLost();
    this.carSlot = null;
    this.pendingWheelFallbackImage = null;
    for (const slot of this.opponentSlots.values()) {
      slot.invalidateOnContextLost();
    }
    this.opponentSlots.clear();
    this.ghostSlot?.invalidateOnContextLost();
    this.ghostSlot = null;
    this.envCubemap.invalidateOnContextLost();
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.releaseTrackResources();
    this.releaseCarResources();
    this.clearOpponentCars();
    this.clearGhostCar();
    this.envCubemap.dispose();
    this.pendingWheelFallbackImage = null;
    this.releasePs1Framebuffer();
    this.releaseHdFramebuffers();
    this.trackModel = null;
    this.hdTrackProgram.dispose();
    this.ps1TrackProgram.dispose();
    this.hdCarProgram.dispose();
    this.ps1CarProgram.dispose();
    this.trackWireframeProgram.dispose();
    this.carWireframeProgram.dispose();
    this.presentProgram.dispose();
    this.gl.deleteVertexArray(this.presentVao);
  }
}
