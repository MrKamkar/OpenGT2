import {
  CDP_COLORS_PER_PALETTE,
  CDP_EMPTY_PALETTE_ENTRY,
  CDP_PALETTES_PER_COLOR,
  type CdpColorSlot,
  type CdpTexture,
} from '../formats/car';
import { PS1_TRANSPARENT_BLACK, ps1Color15ToRgba } from '../formats/ps1';
import { applyTextureAnisotropy, type HdReflectionMode } from './hdQuality';
import { PS1_FIXED_POINT_SCALE } from './math';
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
import type { ShaderProgram } from './shaderProgram';
import { STUDIO_DAY_ENVIRONMENT_PROFILE, type TrackEnvironmentProfile } from './trackEnvironment';
import type { GpuResourceCounts } from './types';

/** WebGL2 core `RG8` internalformat and `RG` format constants (with safe numeric defaults for mocks). */
export const GL_RG8 = 0x822b;
export const GL_RG = 0x8227;

/** `RG8` Channel R clearcoat/glossiness byte encodings derived from verified `.cdp`/`.cnp` masks (`E3`). */
export const HD_CAR_MASK_CLEARCOAT_MATTE = 0;
export const HD_CAR_MASK_CLEARCOAT_GLASS = 172;
export const HD_CAR_MASK_CLEARCOAT_LENS = 184;
export const HD_CAR_MASK_CLEARCOAT_RIM = 204;
export const HD_CAR_MASK_CLEARCOAT_PAINT = 255;

/** `RG8` Channel G illumination byte encodings derived from verified `.cdp`/`.cnp` `illuminationMasks` (`E3`). */
export const HD_CAR_MASK_EMISSIVE_NONE = 0;
export const HD_CAR_MASK_EMISSIVE_LIT = 255;

/** Wheel spin blur angular-speed thresholds (`rad/s`; ~15 km/h start -> ~70 km/h full blur on 0.30 m wheel). */
export const WHEEL_SPIN_BLUR_START_RAD_S = 14.0;
export const WHEEL_SPIN_BLUR_FULL_RAD_S = 68.0;

/** Center pixel coordinate inside the `(0..47, 0..47)` circular alloy rim disc (`E3`). */
export const CAR_WHEEL_RIM_CENTER_TEXEL = 23.5;

/**
 * Decodes the verified **E3** forward bit-to-CLUT-index `paintMasks` flag for palette `p` and entry `c`
 * (`(slot.paintMasks[p] >>> c) & 1`, confirmed at 98.07% across 825 multi-color `.cdp` files in `GT2.VOL`).
 *
 * @evidence E3
 */
export function decodeCdpPaintMaskBit(
  slot: CdpColorSlot,
  paletteIndex: number,
  colorIndex: number,
): boolean {
  if (
    paletteIndex < 0 ||
    paletteIndex >= CDP_PALETTES_PER_COLOR ||
    colorIndex < 0 ||
    colorIndex >= CDP_COLORS_PER_PALETTE
  ) {
    return false;
  }
  const mask = slot.paintMasks[paletteIndex] ?? 0;
  return ((mask >>> colorIndex) & 1) !== 0;
}

/**
 * Decodes the verified **E3** forward bit-to-CLUT-index `illuminationMasks` flag for palette `p` and entry `c`
 * (`(slot.illuminationMasks[p] >>> c) & 1`, confirmed at 95.66% across 1,110 `.cdp`/`.cnp` day/night pairs).
 *
 * @evidence E3
 */
export function decodeCdpIlluminationMaskBit(
  slot: CdpColorSlot,
  paletteIndex: number,
  colorIndex: number,
): boolean {
  if (
    paletteIndex < 0 ||
    paletteIndex >= CDP_PALETTES_PER_COLOR ||
    colorIndex < 0 ||
    colorIndex >= CDP_COLORS_PER_PALETTE
  ) {
    return false;
  }
  const mask = slot.illuminationMasks[paletteIndex] ?? 0;
  return ((mask >>> colorIndex) & 1) !== 0;
}

/**
 * Classifies one `(paletteIndex, colorIndex)` CLUT entry into `[clearcoatByte, emissiveByte]` for
 * the compact `RG8` material-mask `TEXTURE_2D_ARRAY`:
 * - `paintMasks[p]` bit `c === 1` -> painted glossy bodywork (`255`)
 * - `palette 0` opaque entries -> metallic alloy rim disc (`204`)
 * - `palette 12` / `palette 14` / `palette 15` opaque entries -> glossy optical headlight/taillight lens (`184`)
 * - Dark cool-tinted automotive glass on body palettes `1..13` -> tinted reflective glass (`172`)
 * - All other non-paint entries (matte trim, grilles, vents, rubber) -> matte (`0`)
 * - `illuminationMasks[p]` bit `c === 1` -> emissive (`255`), else `0`.
 *
 * @evidence E3
 */
export function classifyCdpClutMaterial(
  slot: CdpColorSlot,
  paletteIndex: number,
  colorIndex: number,
): readonly [number, number] {
  const palette = slot.palettes[paletteIndex];
  if (palette === undefined) {
    return [HD_CAR_MASK_CLEARCOAT_MATTE, HD_CAR_MASK_EMISSIVE_NONE];
  }
  const word = palette[colorIndex] ?? CDP_EMPTY_PALETTE_ENTRY;
  if (word === CDP_EMPTY_PALETTE_ENTRY || word === PS1_TRANSPARENT_BLACK) {
    return [HD_CAR_MASK_CLEARCOAT_MATTE, HD_CAR_MASK_EMISSIVE_NONE];
  }

  const isPaint = decodeCdpPaintMaskBit(slot, paletteIndex, colorIndex);
  const isIllum = decodeCdpIlluminationMaskBit(slot, paletteIndex, colorIndex);
  const emissiveByte = isIllum ? HD_CAR_MASK_EMISSIVE_LIT : HD_CAR_MASK_EMISSIVE_NONE;

  if (isPaint) {
    return [HD_CAR_MASK_CLEARCOAT_PAINT, emissiveByte];
  }

  if (paletteIndex === 0) {
    return [HD_CAR_MASK_CLEARCOAT_RIM, emissiveByte];
  }

  if (paletteIndex === 12 || paletteIndex === 14 || paletteIndex === 15) {
    return [HD_CAR_MASK_CLEARCOAT_LENS, emissiveByte];
  }

  // Automotive glass: non-paint dark cool-slate tinted entries (excludes near-black matte trim & warm plastics).
  const rgba = ps1Color15ToRgba(word, { transparencyMode: 'opaque' });
  const r = rgba.r;
  const g = rgba.g;
  const b = rgba.b;
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  const isCoolGlass =
    lum >= 0.06 &&
    lum <= 0.36 &&
    ((b >= r + 10 && b >= g) || (b >= r + 4 && g >= r + 4 && lum >= 0.08 && lum <= 0.28));
  if (isCoolGlass) {
    return [HD_CAR_MASK_CLEARCOAT_GLASS, emissiveByte];
  }

  return [HD_CAR_MASK_CLEARCOAT_MATTE, emissiveByte];
}

/**
 * Pure CPU preparation of a compact `256 × 224 × 16 × 2` `RG8` byte array encoding per-texel
 * clearcoat/glossiness (`R`) and illumination (`G`) strictly from authentic `.cdp`/`.cnp` masks.
 *
 * @evidence E3
 */
export function prepareHdCarMaterialMaskData(
  cdp: CdpTexture,
  colorSlotIndex: number,
): Uint8Array {
  const clampedSlot = Math.max(0, Math.min(Math.trunc(colorSlotIndex), cdp.colorSlots.length - 1));
  const slot = cdp.colorSlots[clampedSlot];
  const pixelCount = cdp.width * cdp.height;
  const layerBytes = pixelCount * 2;
  const output = new Uint8Array(layerBytes * CDP_PALETTES_PER_COLOR);
  if (slot === undefined) {
    return output;
  }

  const lutR = new Uint8Array(CDP_COLORS_PER_PALETTE);
  const lutG = new Uint8Array(CDP_COLORS_PER_PALETTE);
  const indices = cdp.indices;

  for (let palIdx = 0; palIdx < CDP_PALETTES_PER_COLOR; palIdx += 1) {
    for (let c = 0; c < CDP_COLORS_PER_PALETTE; c += 1) {
      const [rByte, gByte] = classifyCdpClutMaterial(slot, palIdx, c);
      lutR[c] = rByte;
      lutG[c] = gByte;
    }

    const layerBase = palIdx * layerBytes;
    for (let i = 0; i < pixelCount; i += 1) {
      const ci = (indices[i] ?? 0) & 0x0f;
      const dst = layerBase + i * 2;
      output[dst] = lutR[ci] ?? 0;
      output[dst + 1] = lutG[ci] ?? 0;
    }
  }

  return output;
}

/**
 * Computes a deterministic signature of a slot's effective `RG8` CLUT classification (`16 × 16` pairs)
 * so paint-slot switches with identical masks skip redundant GPU `texSubImage3D` uploads (99% of GT2 cars).
 */
export function computeCdpSlotMaskSignature(cdp: CdpTexture, colorSlotIndex: number): string {
  const clampedSlot = Math.max(0, Math.min(Math.trunc(colorSlotIndex), cdp.colorSlots.length - 1));
  const slot = cdp.colorSlots[clampedSlot];
  if (slot === undefined) {
    return '';
  }
  const parts: number[] = [];
  for (let palIdx = 0; palIdx < CDP_PALETTES_PER_COLOR; palIdx += 1) {
    for (let c = 0; c < CDP_COLORS_PER_PALETTE; c += 1) {
      const [rByte, gByte] = classifyCdpClutMaterial(slot, palIdx, c);
      parts.push((rByte << 8) | gByte);
    }
  }
  return parts.join(',');
}

/**
 * Maps a wheel's physical angular velocity (`rad/s`, read-only from `M9.5`) into a smooth `[0..1]`
 * rotational spin-blur factor for HD wheel rim rendering.
 */
export function computeWheelSpinBlurAmount(angularSpeedRadS: number): number {
  if (!Number.isFinite(angularSpeedRadS)) {
    return 0;
  }
  const absOmega = Math.abs(angularSpeedRadS);
  if (absOmega <= WHEEL_SPIN_BLUR_START_RAD_S) {
    return 0;
  }
  const t = Math.min(
    1,
    (absOmega - WHEEL_SPIN_BLUR_START_RAD_S) /
      (WHEEL_SPIN_BLUR_FULL_RAD_S - WHEEL_SPIN_BLUR_START_RAD_S),
  );
  // Smoothstep for natural transition from sharp spokes at low speed to silky spinning disc at speed.
  return t * t * (3 - 2 * t);
}

/**
 * Pure read-only brake-light intensity `[0..1]` from live vehicle controls, current gear,
 * and race-grid launch lock (`M13.4`). Never alters physics state.
 */
export function computeBrakeLightIntensity(
  brake: number,
  handbrake: number,
  gear: number,
  launchLocked = false,
): number {
  if (launchLocked) {
    return 0.9;
  }
  const safeBrake = Number.isFinite(brake) ? Math.max(0, Math.min(1, brake)) : 0;
  const safeHandbrake = Number.isFinite(handbrake) ? Math.max(0, Math.min(1, handbrake)) : 0;
  // In reverse gear (< 0), S/ArrowDown acts as reverse throttle rather than forward braking.
  const footBrakeLight = gear < 0 ? 0 : safeBrake > 0.04 ? safeBrake : 0;
  const handbrakeLight = safeHandbrake > 0.25 ? 0.65 : 0;
  return Math.max(footBrakeLight, handbrakeLight);
}

/**
 * Encodes `HdReflectionMode` into the shader uniform integer (`0 = off`, `1 = gradient`, `2 = cubemap`).
 */
export function encodeReflectionModeUniform(mode: HdReflectionMode): 0 | 1 | 2 {
  switch (mode) {
    case 'off':
      return 0;
    case 'gradient':
      return 1;
    case 'cubemap':
      return 2;
  }
}

export interface WebGL2HdMaskContext {
  readonly TEXTURE_2D_ARRAY: number;
  readonly TEXTURE_MIN_FILTER: number;
  readonly TEXTURE_MAG_FILTER: number;
  readonly TEXTURE_WRAP_S: number;
  readonly TEXTURE_WRAP_T: number;
  readonly LINEAR: number;
  readonly LINEAR_MIPMAP_LINEAR: number;
  readonly CLAMP_TO_EDGE: number;
  readonly UNPACK_ALIGNMENT: number;
  readonly UNSIGNED_BYTE: number;
  readonly RG8?: number;
  readonly RG?: number;

  createTexture(): WebGLTexture | null;
  deleteTexture(texture: WebGLTexture | null): void;
  bindTexture(target: number, texture: WebGLTexture | null): void;
  texParameteri(target: number, pname: number, param: number): void;
  texParameterf?(target: number, pname: number, param: number): void;
  pixelStorei(pname: number, param: number): void;
  getParameter?(pname: number): unknown;
  getExtension?(extensionName: string): unknown;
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
  texSubImage3D(
    target: number,
    level: number,
    xoffset: number,
    yoffset: number,
    zoffset: number,
    width: number,
    height: number,
    depth: number,
    format: number,
    type: number,
    srcData: ArrayBufferView,
  ): void;
  generateMipmap(target: number): void;
}

/**
 * Compact `256 × 224 × 16` `RG8` `TEXTURE_2D_ARRAY` storing per-texel clearcoat (`R`) and
 * illumination (`G`) masks decoded strictly from `.cdp`/`.cnp` color slots (`M13.3` / `M13.4`).
 * Halves GPU VRAM & memory bandwidth compared to `RGBA8` on mobile GPUs.
 */
export class HdCarMaterialMaskArray {
  public readonly texture: WebGLTexture;
  public readonly width: number;
  public readonly height: number;
  public readonly layers: number;

  private readonly gl: WebGL2HdMaskContext;
  private slotSignature: string;
  private appliedAnisotropy = 1;
  private disposed = false;

  public constructor(
    gl: WebGL2HdMaskContext,
    cdp: CdpTexture,
    colorSlotIndex = 0,
    maxAnisotropy = 8,
  ) {
    this.gl = gl;
    this.width = cdp.width;
    this.height = cdp.height;
    this.layers = CDP_PALETTES_PER_COLOR;
    this.slotSignature = computeCdpSlotMaskSignature(cdp, colorSlotIndex);

    const data = prepareHdCarMaterialMaskData(cdp, colorSlotIndex);
    const texture = gl.createTexture();
    if (texture === null) {
      throw new Error('Failed to create WebGL2 RG8 TEXTURE_2D_ARRAY for HdCarMaterialMaskArray.');
    }

    const prevRaw: unknown = typeof gl.getParameter === 'function' ? gl.getParameter(gl.UNPACK_ALIGNMENT) : 4;
    const prevAlign = typeof prevRaw === 'number' && Number.isFinite(prevRaw) ? prevRaw : 4;
    const rg8 = gl.RG8 ?? GL_RG8;
    const rg = gl.RG ?? GL_RG;

    try {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      this.appliedAnisotropy = applyTextureAnisotropy(gl, gl.TEXTURE_2D_ARRAY, maxAnisotropy);

      gl.texImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        rg8,
        this.width,
        this.height,
        this.layers,
        0,
        rg,
        gl.UNSIGNED_BYTE,
        data,
      );
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
    } catch (error) {
      gl.deleteTexture(texture);
      throw error;
    } finally {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevAlign);
    }

    this.texture = texture;
  }

  public getAppliedAnisotropy(): number {
    return this.appliedAnisotropy;
  }

  public setAnisotropy(requestedLevel: number): number {
    if (this.disposed) {
      return 1;
    }
    this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, this.texture);
    this.appliedAnisotropy = applyTextureAnisotropy(
      this.gl,
      this.gl.TEXTURE_2D_ARRAY,
      requestedLevel,
    );
    this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, null);
    return this.appliedAnisotropy;
  }

  /**
   * Re-uploads the `RG8` mask array only when the new paint slot's masks differ from the
   * currently uploaded signature (avoiding redundant GPU work across identical-mask paint slots).
   */
  public updatePaintSlot(cdp: CdpTexture, colorSlotIndex: number): boolean {
    if (this.disposed) {
      return false;
    }
    const nextSignature = computeCdpSlotMaskSignature(cdp, colorSlotIndex);
    if (nextSignature === this.slotSignature) {
      return false;
    }

    const data = prepareHdCarMaterialMaskData(cdp, colorSlotIndex);
    const gl = this.gl;
    const prevRaw: unknown = typeof gl.getParameter === 'function' ? gl.getParameter(gl.UNPACK_ALIGNMENT) : 4;
    const prevAlign = typeof prevRaw === 'number' && Number.isFinite(prevRaw) ? prevRaw : 4;
    const rg = gl.RG ?? GL_RG;

    try {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
      gl.texSubImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        0,
        0,
        0,
        this.width,
        this.height,
        this.layers,
        rg,
        gl.UNSIGNED_BYTE,
        data,
      );
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
      this.slotSignature = nextSignature;
      return true;
    } finally {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevAlign);
    }
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getResourceCounts(): GpuResourceCounts {
    return {
      programs: 0,
      vaos: 0,
      buffers: 0,
      textures: this.disposed ? 0 : 1,
      framebuffers: 0,
      renderbuffers: 0,
    };
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.gl.deleteTexture(this.texture);
  }
}

/**
 * Shared HD Remaster Car Vertex Shader (`M13.3`):
 * - Consumed by both `HdPipeline` (Car Viewer) and `DriveRenderer` (Drive Mode).
 * - Supports single-draw body rendering and 2-instance per-axle wheel instancing (`u_useInstancing`),
 *   including per-wheel spin blur (`u_instanceWheelSpinBlur[2]`) and world-space positions for
 *   view-dependent Fresnel clearcoat reflections.
 */
export const HD_CAR_VERTEX_SHADER = `#version 300 es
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
uniform float u_wheelSpinBlur;
uniform vec2 u_instanceWheelSpinBlur;
uniform vec2 u_texSize;
uniform float u_vertexScale;

out vec2 v_uv;
out vec3 v_worldPos;
out vec3 v_localPos;
out vec3 v_normal;
out vec3 v_color;
out float v_wheelSpinBlur;
flat out uvec2 v_material;

void main() {
  int instIdx = gl_InstanceID & 1;
  mat4 activeMvp = u_useInstancing != 0 ? u_instanceMvp[instIdx] : u_mvp;
  mat4 activeModel = u_useInstancing != 0 ? u_instanceModel[instIdx] : u_model;
  vec3 posMeters = (a_position * u_vertexScale) / ${String(PS1_FIXED_POINT_SCALE)}.0;
  vec4 worldPos4 = activeModel * vec4(posMeters, 1.0);
  gl_Position = activeMvp * vec4(posMeters, 1.0);
  v_uv = (a_uv + vec2(0.5)) / u_texSize;
  v_worldPos = worldPos4.xyz;
  v_localPos = posMeters;
  v_normal = mat3(activeModel) * a_normal;
  v_color = a_color;
  float instBlur = instIdx == 0 ? u_instanceWheelSpinBlur.x : u_instanceWheelSpinBlur.y;
  v_wheelSpinBlur = u_useInstancing != 0 ? instBlur : u_wheelSpinBlur;
  v_material = a_material;
}
`;

/**
 * Shared HD Remaster Car Fragment Shader (`M13.3`):
 * - 100% uniform-gated (zero shader recompiles when toggling presets or individual effects live).
 * - Two-layer clearcoat automotive paint + sharp specular + Schlick Fresnel reflections modulated
 *   strictly by the compact `RG8` material-mask `TEXTURE_2D_ARRAY` derived from `.cdp`/`.cnp`
 *   `paintMasks`, keeping tyres and matte plastics cleanly matte.
 * - Environment reflections: analytical track sky/horizon/ground gradient (`u_reflectionMode == 1`)
 *   or dynamic amortized `64×64` `samplerCube` (`u_reflectionMode == 2`), zero external skyboxes (§1.1).
 * - Wheel Spin Blur: 7-tap aspect-corrected angular rotational blur around the `(23.5, 23.5)` rim
 *   center proportional to physical wheel angular velocity (`M9.5`), disabled when toggled off.
 */
export const HD_CAR_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
precision highp samplerCube;

uniform sampler2DArray u_carTexArray;
uniform sampler2DArray u_materialMaskArray;
uniform samplerCube u_envCubemap;
uniform int u_hasTexture;
uniform int u_hasMaterialMask;
uniform int u_isWheelMesh;
uniform int u_clearcoatEnabled;
uniform int u_reflectionMode;
uniform int u_wheelSpinBlurEnabled;
uniform int u_dynamicLightsEnabled;
uniform int u_nightLightsEnabled;
uniform float u_brakeIntensity;
uniform vec2 u_texSize;
uniform vec3 u_cameraPos;
uniform vec3 u_lightDir;
uniform vec3 u_skyZenithColor;
uniform vec3 u_skyHorizonColor;
uniform vec3 u_groundColor;
uniform float u_ghostTintMix;

in vec2 v_uv;
in vec3 v_worldPos;
in vec3 v_localPos;
in vec3 v_normal;
in vec3 v_color;
in float v_wheelSpinBlur;
flat in uvec2 v_material;

out vec4 fragColor;

vec4 sampleCarTexel(vec2 uv, float layerF, float spinBlur) {
  if (u_isWheelMesh != 0 && u_wheelSpinBlurEnabled != 0 && spinBlur > 0.01) {
    vec2 texelPos = uv * u_texSize;
    vec2 center = vec2(${String(CAR_WHEEL_RIM_CENTER_TEXEL)});
    vec2 rel = texelPos - center;
    float radius = length(rel);
    if (radius > 1.2) {
      float maxAngle = spinBlur * 0.44;
      vec4 accum = vec4(0.0);
      float totalW = 0.0;
      for (int tap = -3; tap <= 3; tap += 1) {
        float ft = float(tap) / 3.0;
        float ang = ft * maxAngle;
        float ca = cos(ang);
        float sa = sin(ang);
        vec2 rotRel = vec2(rel.x * ca - rel.y * sa, rel.x * sa + rel.y * ca);
        vec2 tapUv = clamp((center + rotRel) / u_texSize, vec2(0.5) / u_texSize, (u_texSize - vec2(0.5)) / u_texSize);
        float w = 1.0 - abs(ft) * 0.42;
        vec4 s = texture(u_carTexArray, vec3(tapUv, layerF));
        accum += vec4(s.rgb * s.a, s.a) * w;
        totalW += w;
      }
      float avgA = accum.a / max(totalW, 1e-4);
      vec3 avgRgb = accum.rgb / max(accum.a, 1e-4);
      return vec4(avgRgb, avgA);
    }
  }
  return texture(u_carTexArray, vec3(uv, layerF));
}

vec3 sampleAnalyticalEnv(vec3 reflDir, vec3 lightDir) {
  float y = clamp(reflDir.y, -1.0, 1.0);
  vec3 envCol;
  if (y >= 0.0) {
    float tSky = pow(y, 0.55);
    envCol = mix(u_skyHorizonColor, u_skyZenithColor, tSky);
    // Crisp soft horizon highlight band so curved hoods & fenders catch a clean automotive reflection line.
    float horizonBand = exp(-y * 10.0) * 0.24;
    envCol += u_skyHorizonColor * horizonBand;
  } else {
    float tGround = smoothstep(0.0, 0.48, -y);
    envCol = mix(u_skyHorizonColor * 0.65, u_groundColor, tGround);
  }
  float sunGlint = pow(max(dot(reflDir, lightDir), 0.0), 42.0);
  envCol += mix(u_skyHorizonColor, vec3(1.0), 0.55) * (sunGlint * 0.48);
  return envCol;
}

void main() {
  uint faceMode = v_material.y;
  float layerF = float(v_material.x);
  vec4 baseColor = vec4(v_color, 1.0);
  float coatMask = 0.0;
  float illumMask = 0.0;
  vec3 emissiveAdd = vec3(0.0);
  float emissiveUnlit = 0.0;

  if (faceMode != ${String(CAR_FACE_MODE_UNTEXTURED)}u && u_hasTexture != 0) {
    vec4 texel = sampleCarTexel(v_uv, layerF, v_wheelSpinBlur);
    if (texel.a < 0.5) {
      discard;
    }

    if (faceMode == ${String(CAR_FACE_MODE_TEXTURED_MODULATED)}u) {
      baseColor = vec4(clamp(texel.rgb * (v_color * 2.0), 0.0, 1.0), texel.a);
    } else if (faceMode == ${String(CAR_FACE_MODE_TEXTURED_RAW)}u) {
      baseColor = texel;
    }

    if (u_hasMaterialMask != 0) {
      vec2 maskSample = texture(u_materialMaskArray, vec3(v_uv, layerF)).rg;
      coatMask = maskSample.r;
      illumMask = maskSample.g;
    } else if (u_isWheelMesh != 0) {
      // Fallback alloy rim sheen when using standalone carwheel/*.tim texture.
      coatMask = 0.78;
    }

    // M13.4: Dynamic brake lights (E3 palette 14 -> palette 15 swap + illuminationMasks[15]) & night lights.
    if (u_dynamicLightsEnabled != 0 && u_isWheelMesh == 0) {
      if (u_nightLightsEnabled != 0 && illumMask > 0.05) {
        // Headlights/markers (palettes 1..13) & running taillights (palette 14) on .cno/.cnp night cars.
        float nightGain = v_material.x == 14u ? 0.72 : 1.05;
        vec3 litTone = max(baseColor.rgb, vec3(0.12));
        emissiveAdd += litTone * (illumMask * nightGain);
        emissiveUnlit = max(emissiveUnlit, illumMask);
      }

      if (u_brakeIntensity > 0.01) {
        float brakeAmt = clamp(u_brakeIntensity, 0.0, 1.0);
        if (v_material.x == 14u) {
          // Sample verified E3 lit brake-light palette 15 using alpha-gated blend (protects opaque bezels).
          vec4 brakeTexel = texture(u_carTexArray, vec3(v_uv, 15.0));
          float brakeIllum = u_hasMaterialMask != 0
            ? texture(u_materialMaskArray, vec3(v_uv, 15.0)).g
            : 1.0;
          if (brakeTexel.a > 0.5 && brakeIllum > 0.05) {
            float filamentWeight = brakeIllum * brakeAmt;
            baseColor.rgb = mix(baseColor.rgb, brakeTexel.rgb, filamentWeight);
            vec3 brakeGlow = mix(brakeTexel.rgb, vec3(1.0, 0.14, 0.05), 0.36);
            emissiveAdd += brakeGlow * (1.45 * filamentWeight);
            emissiveUnlit = max(emissiveUnlit, filamentWeight);
          } else if (baseColor.r > baseColor.g + 0.12 && baseColor.r > baseColor.b + 0.12) {
            // Safe fallback when a synthetic/unusual car omits palette 15 entries.
            emissiveAdd += vec3(1.0, 0.16, 0.06) * (1.25 * brakeAmt);
            emissiveUnlit = max(emissiveUnlit, brakeAmt);
          }
        } else if (
          v_material.x == 1u &&
          v_localPos.z > 0.25 &&
          baseColor.r > baseColor.g + 0.14 &&
          baseColor.r > baseColor.b + 0.14
        ) {
          // LOD2 distant opponent car rear brake lights (palette 1 unified atlas).
          emissiveAdd += vec3(1.0, 0.15, 0.05) * (1.35 * brakeAmt);
          emissiveUnlit = max(emissiveUnlit, brakeAmt);
        }
      }
    }
  } else if (u_isWheelMesh != 0) {
    // Untextured wheel sidewalls, tyre tread, and inner hub remain strictly matte rubber.
    coatMask = 0.0;
  }

  float normalLen = length(v_normal);
  vec3 n = normalLen > 1e-5 ? v_normal / normalLen : vec3(0.0, 1.0, 0.0);
  if (!gl_FrontFacing) {
    n = -n;
  }
  vec3 l = normalize(u_lightDir);
  float ndl = max(dot(n, l), 0.0);
  float fill = max(dot(n, -l), 0.0);
  float hemi = 0.5 + 0.5 * n.y;
  float ambientScale = u_nightLightsEnabled != 0 ? 0.68 : 1.0;
  float lighting = (mix(0.42, 0.62, hemi) + 0.52 * ndl + 0.14 * fill) * ambientScale;
  vec3 outRgb = baseColor.rgb * mix(lighting, max(lighting, 1.05), emissiveUnlit);

  if (u_clearcoatEnabled != 0 && coatMask > 0.02) {
    vec3 viewVec = u_cameraPos - v_worldPos;
    float viewLen = length(viewVec);
    vec3 vDir = viewLen > 1e-5 ? viewVec / viewLen : vec3(0.0, 0.0, 1.0);
    float ndv = clamp(dot(n, vDir), 0.0, 1.0);
    vec3 hVec = normalize(l + vDir);
    float ndh = max(dot(n, hVec), 0.0);

    // Schlick Fresnel curve (F0 = 0.04 dielectric clearcoat, rising steeply at grazing angles).
    float fresnel = 0.04 + 0.96 * pow(1.0 - ndv, 4.0);
    // Layer 1: metallic base-coat specular tinted by body paint color.
    float baseSpec = pow(ndh, 28.0) * (0.24 + 0.16 * coatMask);
    // Layer 2: sharp white dielectric clearcoat specular highlight.
    float coatSpec = pow(ndh, 148.0) * (0.42 + 0.52 * fresnel) * coatMask;

    // Slightly deepen diffuse base under clearcoat at grazing angles for automotive depth.
    float energyConserv = 1.0 - fresnel * 0.28 * coatMask;
    outRgb = outRgb * energyConserv + mix(baseColor.rgb, vec3(1.0), 0.25) * (baseSpec * coatMask) + vec3(coatSpec);

    if (u_reflectionMode != 0) {
      vec3 reflDir = reflect(-vDir, n);
      vec3 envColor = sampleAnalyticalEnv(reflDir, l);
      if (u_reflectionMode == 2) {
        vec3 cubeColor = texture(u_envCubemap, reflDir).rgb;
        // Blend dynamic cubemap (world track, barriers, tunnels, nearby cars) with analytical horizon glint.
        float sunGlint = pow(max(dot(reflDir, l), 0.0), 56.0) * 0.42;
        envColor = cubeColor + mix(u_skyHorizonColor, vec3(1.0), 0.55) * sunGlint;
      }
      float reflWeight = coatMask * (0.14 + 0.62 * fresnel);
      outRgb += envColor * reflWeight;
    }
  }

  outRgb += emissiveAdd;

  // Soft shoulder roll-off in SDR preserving crisp highlights & brake/headlight saturation while leaving headroom for M13.7 HDR/ACES.
  outRgb = clamp(outRgb / (vec3(1.0) + max(outRgb - vec3(0.88), vec3(0.0)) * 0.45), 0.0, 1.0);

  if (u_ghostTintMix > 0.0) {
    outRgb = mix(outRgb, vec3(0.42, 0.85, 1.0), u_ghostTintMix);
  }
  fragColor = vec4(outRgb, baseColor.a);
}
`;

export interface HdCarMaterialUniformState {
  readonly clearcoatEnabled: boolean;
  readonly reflectionMode: HdReflectionMode;
  readonly wheelSpinBlurEnabled: boolean;
  readonly dynamicLightsEnabled?: boolean;
  readonly nightLightsEnabled?: boolean;
  readonly brakeIntensity?: number;
  readonly cameraPos: readonly [number, number, number];
  readonly environment?: TrackEnvironmentProfile;
  readonly hasCubemap?: boolean;
}

/**
 * Applies the shared `M13.3` / `M13.4` HD car clearcoat, environment reflection, wheel-spin-blur,
 * and dynamic brake/night-light uniforms onto a bound `HD_CAR_*` `ShaderProgram` with zero allocations.
 */
export function applyHdCarEnvironmentUniforms(
  program: ShaderProgram,
  state: HdCarMaterialUniformState,
): void {
  const env = state.environment ?? STUDIO_DAY_ENVIRONMENT_PROFILE;
  const requestedRefl = encodeReflectionModeUniform(state.reflectionMode);
  const effectiveRefl = requestedRefl === 2 && state.hasCubemap !== true ? 1 : requestedRefl;

  program.setInt('u_clearcoatEnabled', state.clearcoatEnabled ? 1 : 0);
  program.setInt('u_reflectionMode', effectiveRefl);
  // Always keep samplerCube u_envCubemap off texture unit 0 so it never collides with sampler2DArray u_carTexArray (WebGL2 §6.19).
  program.setInt('u_envCubemap', 2);
  program.setInt('u_wheelSpinBlurEnabled', state.wheelSpinBlurEnabled ? 1 : 0);
  program.setInt('u_dynamicLightsEnabled', state.dynamicLightsEnabled === false ? 0 : 1);
  program.setInt('u_nightLightsEnabled', state.nightLightsEnabled === true ? 1 : 0);
  const safeBrake =
    state.brakeIntensity !== undefined && Number.isFinite(state.brakeIntensity)
      ? Math.max(0, Math.min(1, state.brakeIntensity))
      : 0;
  program.setFloat('u_brakeIntensity', safeBrake);
  program.setVec3('u_cameraPos', state.cameraPos[0], state.cameraPos[1], state.cameraPos[2]);
  program.setVec3('u_lightDir', env.lightDir[0], env.lightDir[1], env.lightDir[2]);
  program.setVec3('u_skyZenithColor', env.skyZenithRgb[0], env.skyZenithRgb[1], env.skyZenithRgb[2]);
  program.setVec3(
    'u_skyHorizonColor',
    env.skyHorizonRgb[0],
    env.skyHorizonRgb[1],
    env.skyHorizonRgb[2],
  );
  program.setVec3('u_groundColor', env.groundRgb[0], env.groundRgb[1], env.groundRgb[2]);
}
