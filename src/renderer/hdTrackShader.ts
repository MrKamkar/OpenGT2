import type { VehiclePose } from '../physics';
import type { ShaderProgram } from './shaderProgram';
import {
  TRACK_MESH_ATTR_COLOR,
  TRACK_MESH_ATTR_MATERIAL,
  TRACK_MESH_ATTR_POSITION,
  TRACK_MESH_ATTR_UV,
} from './trackMesh';

/** Maximum concurrent vehicles projecting shader headlight cones onto track asphalt (`M13.4`: player + 2 nearest AI). */
export const MAX_TRACK_HEADLIGHT_CARS = 3;

/** Default forward reach (meters) of projected asphalt headlight cones on night tracks (`M13.4`). */
export const HD_TRACK_HEADLIGHT_DEFAULT_RANGE_METERS = 48.0;

/** Default half-spacing (meters) between left & right car headlamps (`M13.4`). */
export const HD_TRACK_HEADLIGHT_DEFAULT_HALF_SPREAD_METERS = 0.64;

/** Maximum distance (meters) from camera for nearby AI cars to project headlight cones on asphalt (`M13.4`). */
export const HD_TRACK_HEADLIGHT_AI_MAX_DISTANCE_METERS = 75.0;

export interface MutableTrackHeadlightSlot {
  originX: number;
  originY: number;
  originZ: number;
  forwardX: number;
  forwardY: number;
  forwardZ: number;
  halfSpreadMeters: number;
  rangeMeters: number;
  intensity: number;
}

export function createTrackHeadlightSlotsScratch(): readonly [
  MutableTrackHeadlightSlot,
  MutableTrackHeadlightSlot,
  MutableTrackHeadlightSlot,
] {
  const make = (): MutableTrackHeadlightSlot => ({
    originX: 0,
    originY: 0,
    originZ: 0,
    forwardX: 0,
    forwardY: 0,
    forwardZ: -1,
    halfSpreadMeters: HD_TRACK_HEADLIGHT_DEFAULT_HALF_SPREAD_METERS,
    rangeMeters: HD_TRACK_HEADLIGHT_DEFAULT_RANGE_METERS,
    intensity: 0,
  });
  return [make(), make(), make()];
}

/**
 * Projects a vehicle's world pose into a front-bumper headlight origin and horizontal forward unit vector
 * into pre-allocated `out` (zero heap allocations per frame, `M13.4`).
 * Vehicle forward in OpenGT2 local space is `-Z` (`E3`).
 */
export function fillTrackHeadlightSlotFromPose(
  pose: VehiclePose,
  frontOverhangMeters: number,
  halfSpreadMeters: number,
  rangeMeters: number,
  intensity: number,
  out: MutableTrackHeadlightSlot,
): MutableTrackHeadlightSlot {
  const qx = pose.orientation.x;
  const qy = pose.orientation.y;
  const qz = pose.orientation.z;
  const qw = pose.orientation.w;

  // Rotate local -Z forward vector (0, 0, -1) by unit quaternion q.
  const fx = -(2 * (qx * qz + qw * qy));
  const fy = -(2 * (qy * qz - qw * qx));
  const fz = -(1 - 2 * (qx * qx + qy * qy));
  const fLen = Math.hypot(fx, fy, fz);
  const invLen = fLen > 1e-6 ? 1 / fLen : 1;
  const nfx = fLen > 1e-6 ? fx * invLen : 0;
  const nfy = fLen > 1e-6 ? fy * invLen : 0;
  const nfz = fLen > 1e-6 ? fz * invLen : -1;

  const overhang = Number.isFinite(frontOverhangMeters) ? Math.max(0.8, frontOverhangMeters) : 1.9;
  out.originX = pose.position.x + nfx * overhang;
  out.originY = pose.position.y + nfy * overhang + 0.12;
  out.originZ = pose.position.z + nfz * overhang;
  out.forwardX = nfx;
  out.forwardY = nfy;
  out.forwardZ = nfz;
  out.halfSpreadMeters =
    Number.isFinite(halfSpreadMeters) && halfSpreadMeters > 0.2
      ? halfSpreadMeters
      : HD_TRACK_HEADLIGHT_DEFAULT_HALF_SPREAD_METERS;
  out.rangeMeters =
    Number.isFinite(rangeMeters) && rangeMeters > 4
      ? rangeMeters
      : HD_TRACK_HEADLIGHT_DEFAULT_RANGE_METERS;
  out.intensity = Number.isFinite(intensity) ? Math.max(0, Math.min(2, intensity)) : 0;
  return out;
}

const HEADLIGHT_ORIGIN_UNIFORMS = [
  'u_headlightOrigin[0]',
  'u_headlightOrigin[1]',
  'u_headlightOrigin[2]',
] as const;
const HEADLIGHT_FORWARD_UNIFORMS = [
  'u_headlightForward[0]',
  'u_headlightForward[1]',
  'u_headlightForward[2]',
] as const;
const HEADLIGHT_PARAMS_UNIFORMS = [
  'u_headlightParams[0]',
  'u_headlightParams[1]',
  'u_headlightParams[2]',
] as const;

/**
 * Applies uniform-gated asphalt headlight cone uniforms onto a bound `HD_TRACK_*` shader program
 * with strictly zero allocations per frame (`M13.4`).
 */
export function applyHdTrackHeadlightUniforms(
  program: ShaderProgram,
  enabled: boolean,
  count: number,
  slots?: readonly MutableTrackHeadlightSlot[],
): void {
  const safeCount =
    enabled && slots !== undefined
      ? Math.max(0, Math.min(MAX_TRACK_HEADLIGHT_CARS, Math.min(Math.trunc(count), slots.length)))
      : 0;
  program.setInt('u_headlightConeEnabled', safeCount > 0 ? 1 : 0);
  program.setInt('u_headlightCount', safeCount);
  if (safeCount === 0 || slots === undefined) {
    return;
  }
  for (let i = 0; i < safeCount; i += 1) {
    const slot = slots[i]!;
    program.setVec3(HEADLIGHT_ORIGIN_UNIFORMS[i]!, slot.originX, slot.originY, slot.originZ);
    program.setVec3(HEADLIGHT_FORWARD_UNIFORMS[i]!, slot.forwardX, slot.forwardY, slot.forwardZ);
    program.setVec3(
      HEADLIGHT_PARAMS_UNIFORMS[i]!,
      slot.halfSpreadMeters,
      slot.rangeMeters,
      slot.intensity,
    );
  }
}

/** Gentle shimmer-free mip-bias keeping painted road markings & kerbs crisp under anisotropy (`M13.2`). */
export const HD_TRACK_DEFAULT_MIP_BIAS = -0.35;

/** Default micro-bump normal perturbation scale derived strictly from `.trp` luminance gradients (`M13.2`). */
export const HD_TRACK_DEFAULT_MICRO_BUMP_STRENGTH = 0.4;

/** Default directional sunlight vector aligned with HD car lighting (`DriveRenderer` / `HdPipeline`). */
export const HD_TRACK_DEFAULT_LIGHT_DIR: readonly [number, number, number] = Object.freeze([
  0.45,
  0.8,
  -0.55,
]);

/**
 * Shared HD Remaster Track Vertex Shader (`M13.2`):
 * - Passes world-space position (`v_worldPos`), raw `.tro` texel UV (`v_uv`), vertex color (`v_color`),
 *   and `uvec4` material (`[pageIdx, palIdx, isTextured, hdLayerIdx]`).
 */
export const HD_TRACK_VERTEX_SHADER = `#version 300 es
precision highp float;
precision highp int;

layout(location = ${String(TRACK_MESH_ATTR_POSITION)}) in vec3 a_position;
layout(location = ${String(TRACK_MESH_ATTR_UV)}) in vec2 a_uv;
layout(location = ${String(TRACK_MESH_ATTR_COLOR)}) in vec3 a_color;
layout(location = ${String(TRACK_MESH_ATTR_MATERIAL)}) in uvec4 a_material;

uniform mat4 u_viewProj;

out vec3 v_worldPos;
out vec2 v_uv;
out vec3 v_color;
flat out uvec4 v_material;

void main() {
  gl_Position = u_viewProj * vec4(a_position, 1.0);
  v_worldPos = a_position;
  v_uv = a_uv;
  v_color = a_color;
  v_material = a_material;
}
`;

/**
 * Shared HD Remaster Track Fragment Shader (`M13.2`):
 * - Uniform-gated (zero shader recompilation on preset or toggle switches):
 *   - `u_useHdTexArray`: hardware mipmapped + anisotropic `RGBA8` `TEXTURE_2D_ARRAY` decoded directly
 *     from `.trp` pages/palettes, with automatic 4-tap indexed `texelFetch` fallback when unavailable.
 *   - `u_alphaToCoverage`: smooth `fwidth`-sharpened alpha coverage output for MSAA `SAMPLE_ALPHA_TO_COVERAGE`
 *     on cutout fences/barriers/trees, falling back cleanly to crisp `alpha < 0.5` cutoff on non-MSAA targets.
 *   - `u_microBumpEnabled`: shader-derived asphalt, road-marking, and kerb micro-texture computed purely
 *     from local `.trp` luminance gradients (texel-neighborhood Sobel/central difference; zero external or
 *     procedural textures per §1.1), perturbing geometric surface normals and specular roughness for realistic
 *     low-angle grazing sheen.
 */
export const HD_TRACK_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
precision highp sampler2D;

uniform sampler2DArray u_pageArrayTex;
uniform sampler2D u_paletteTex;
uniform sampler2DArray u_hdTrackTexArray;
uniform int u_useHdTexArray;
uniform int u_hasTexture;
uniform int u_alphaToCoverage;
uniform int u_microBumpEnabled;
uniform float u_microBumpStrength;
uniform float u_mipBias;
uniform vec3 u_cameraPos;
uniform vec3 u_lightDir;
uniform int u_headlightConeEnabled;
uniform int u_headlightCount;
uniform vec3 u_headlightOrigin[${String(MAX_TRACK_HEADLIGHT_CARS)}];
uniform vec3 u_headlightForward[${String(MAX_TRACK_HEADLIGHT_CARS)}];
uniform vec3 u_headlightParams[${String(MAX_TRACK_HEADLIGHT_CARS)}];

in vec3 v_worldPos;
in vec2 v_uv;
in vec3 v_color;
flat in uvec4 v_material;

out vec4 fragColor;

vec4 fetchTrackTexel(ivec2 coord, int pageIdx, int palIdx) {
  ivec2 clamped = clamp(coord, ivec2(0), ivec2(255));
  float rawIdx = texelFetch(u_pageArrayTex, ivec3(clamped.x, clamped.y, pageIdx), 0).r * 255.0;
  int colorIdx = int(rawIdx + 0.5);
  return texelFetch(u_paletteTex, ivec2(colorIdx, palIdx), 0);
}

float rgbLuminance(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

void main() {
  vec3 finalRgb = v_color;
  float outAlpha = 1.0;

  vec3 surfaceNormal = vec3(0.0, 1.0, 0.0);
  bool hasSurfaceNormal = false;

  if (v_material.z != 0u && u_hasTexture != 0) {
    vec2 uvNorm = clamp(v_uv / 256.0, vec2(0.5 / 256.0), vec2(255.5 / 256.0));
    vec3 texRgb = vec3(1.0);
    float texAlpha = 1.0;

    if (u_useHdTexArray != 0) {
      float layerF = float(v_material.w);
      vec4 sampled = texture(u_hdTrackTexArray, vec3(uvNorm, layerF), u_mipBias);
      texRgb = sampled.rgb;
      texAlpha = sampled.a;
    } else {
      int pageIdx = int(v_material.x);
      int palIdx = int(v_material.y);

      vec2 tc = clamp(v_uv - vec2(0.5), vec2(0.0), vec2(255.0));
      ivec2 p0 = ivec2(floor(tc));
      ivec2 p1 = min(p0 + ivec2(1), ivec2(255));
      vec2 f = fract(tc);

      vec4 c00 = fetchTrackTexel(p0, pageIdx, palIdx);
      vec4 c10 = fetchTrackTexel(ivec2(p1.x, p0.y), pageIdx, palIdx);
      vec4 c01 = fetchTrackTexel(ivec2(p0.x, p1.y), pageIdx, palIdx);
      vec4 c11 = fetchTrackTexel(p1, pageIdx, palIdx);

      float w00 = (1.0 - f.x) * (1.0 - f.y);
      float w10 = f.x * (1.0 - f.y);
      float w01 = (1.0 - f.x) * f.y;
      float w11 = f.x * f.y;

      float a00 = w00 * c00.a;
      float a10 = w10 * c10.a;
      float a01 = w01 * c01.a;
      float a11 = w11 * c11.a;
      texAlpha = a00 + a10 + a01 + a11;
      texRgb = (c00.rgb * a00 + c10.rgb * a10 + c01.rgb * a01 + c11.rgb * a11) / max(texAlpha, 1e-5);
    }

    if (u_alphaToCoverage != 0) {
      float fw = max(fwidth(texAlpha), 0.0001);
      float coverageAlpha = clamp((texAlpha - 0.5) / fw + 0.5, 0.0, 1.0);
      if (coverageAlpha <= 0.01) {
        discard;
      }
      outAlpha = coverageAlpha;
    } else {
      if (texAlpha < 0.5) {
        discard;
      }
      outAlpha = 1.0;
    }

    finalRgb = clamp(texRgb * (v_color * 2.0), 0.0, 1.0);

    // Shader-derived asphalt, road-line, and kerb micro-texture strictly from original .trp texels.
    if (u_microBumpEnabled != 0 && u_microBumpStrength > 0.0 && outAlpha > 0.92) {
      vec3 dp1 = dFdx(v_worldPos);
      vec3 dp2 = dFdy(v_worldPos);
      vec3 geomCross = cross(dp1, dp2);
      float geomLen = length(geomCross);

      if (geomLen > 1e-6) {
        vec3 n = geomCross / geomLen;
        vec3 viewVec = u_cameraPos - v_worldPos;
        float viewLen = length(viewVec);
        vec3 vDir = viewLen > 1e-5 ? viewVec / viewLen : vec3(0.0, 1.0, 0.0);
        if (dot(n, vDir) < 0.0) {
          n = -n;
        }
        surfaceNormal = n;
        hasSurfaceNormal = true;

        // Distance / footprint fade prevents sub-pixel shimmering on distant track segments.
        vec2 duv1 = dFdx(uvNorm);
        vec2 duv2 = dFdy(uvNorm);
        float uvFootprint = max(length(duv1), length(duv2));
        float distFade = 1.0 - smoothstep(0.014, 0.075, uvFootprint);

        if (distFade > 0.01) {
          float gx = 0.0;
          float gy = 0.0;
          float lCenter = rgbLuminance(texRgb);

          if (u_useHdTexArray != 0) {
            float layerF = float(v_material.w);
            const float stepUv = 1.0 / 256.0;
            // Sobel-like 4-cardinal texel-neighborhood luminance gradient (naturally mip-filtered).
            float lL = rgbLuminance(texture(u_hdTrackTexArray, vec3(clamp(uvNorm + vec2(-stepUv, 0.0), vec2(0.5 / 256.0), vec2(255.5 / 256.0)), layerF)).rgb);
            float lR = rgbLuminance(texture(u_hdTrackTexArray, vec3(clamp(uvNorm + vec2(stepUv, 0.0), vec2(0.5 / 256.0), vec2(255.5 / 256.0)), layerF)).rgb);
            float lD = rgbLuminance(texture(u_hdTrackTexArray, vec3(clamp(uvNorm + vec2(0.0, -stepUv), vec2(0.5 / 256.0), vec2(255.5 / 256.0)), layerF)).rgb);
            float lU = rgbLuminance(texture(u_hdTrackTexArray, vec3(clamp(uvNorm + vec2(0.0, stepUv), vec2(0.5 / 256.0), vec2(255.5 / 256.0)), layerF)).rgb);
            gx = lR - lL;
            gy = lU - lD;
          } else {
            int pageIdx = int(v_material.x);
            int palIdx = int(v_material.y);
            ivec2 tcInt = clamp(ivec2(floor(v_uv)), ivec2(0), ivec2(255));
            float lL = rgbLuminance(fetchTrackTexel(tcInt + ivec2(-1, 0), pageIdx, palIdx).rgb);
            float lR = rgbLuminance(fetchTrackTexel(tcInt + ivec2(1, 0), pageIdx, palIdx).rgb);
            float lD = rgbLuminance(fetchTrackTexel(tcInt + ivec2(0, -1), pageIdx, palIdx).rgb);
            float lU = rgbLuminance(fetchTrackTexel(tcInt + ivec2(0, 1), pageIdx, palIdx).rgb);
            gx = lR - lL;
            gy = lU - lD;
          }

          // Reconstruct world-space tangent frame (T, B) via screen-space cotangent projection.
          vec3 dp2Perp = cross(dp2, n);
          vec3 dp1Perp = cross(n, dp1);
          vec3 tVec = dp2Perp * duv1.x + dp1Perp * duv2.x;
          vec3 bVec = dp2Perp * duv1.y + dp1Perp * duv2.y;
          float invMax = inversesqrt(max(dot(tVec, tVec), max(dot(bVec, bVec), 1e-8)));
          vec3 T = tVec * invMax;
          vec3 B = bVec * invMax;

          float bumpScale = u_microBumpStrength * distFade;
          vec3 bumpedN = normalize(n - (T * gx + B * gy) * bumpScale);

          vec3 lDir = normalize(u_lightDir);
          float ndlGeom = max(dot(n, lDir), 0.0);
          float ndlBump = max(dot(bumpedN, lDir), 0.0);
          float microRelief = 1.0 + clamp((ndlBump - ndlGeom) * 0.45, -0.10, 0.12);

          // Grazing low-angle specular sheen weighted toward upward-facing road/curb surfaces.
          float upness = smoothstep(0.35, 0.85, abs(n.y));
          float gradMag = length(vec2(gx, gy));
          float roughness = clamp(0.74 - 0.30 * lCenter + 0.24 * gradMag, 0.24, 0.88);
          float shininess = mix(48.0, 10.0, roughness);
          vec3 halfVec = normalize(lDir + vDir);
          float ndh = max(dot(bumpedN, halfVec), 0.0);
          float fresnel = pow(1.0 - max(dot(bumpedN, vDir), 0.0), 3.0);
          float grazingSpec = pow(ndh, shininess) * (0.04 + 0.24 * fresnel) * upness * distFade;

          finalRgb = clamp(finalRgb * microRelief + vec3(grazingSpec), 0.0, 1.0);
        }
      }
    }
  }

  // M13.4: Optional shader-based asphalt headlight cone projection on night tracks (zero extra geometry/textures per §1.1).
  if (u_headlightConeEnabled != 0 && u_headlightCount > 0 && outAlpha > 0.5) {
    vec3 surfN = surfaceNormal;
    if (!hasSurfaceNormal) {
      vec3 gCross = cross(dFdx(v_worldPos), dFdy(v_worldPos));
      float gLen = length(gCross);
      if (gLen > 1e-6) {
        surfN = gCross / gLen;
        if (dot(surfN, u_cameraPos - v_worldPos) < 0.0) {
          surfN = -surfN;
        }
      }
    }
    float upness = smoothstep(0.12, 0.72, surfN.y);
    if (upness > 0.01) {
      vec3 headAccum = vec3(0.0);
      vec3 lampColor = vec3(1.0, 0.94, 0.80);
      for (int i = 0; i < ${String(MAX_TRACK_HEADLIGHT_CARS)}; i += 1) {
        if (i >= u_headlightCount) {
          break;
        }
        vec3 origin = u_headlightOrigin[i];
        vec3 fwd = u_headlightForward[i];
        vec3 params = u_headlightParams[i];
        float halfSpread = params.x;
        float maxRange = params.y;
        float intensity = params.z;

        float dy = abs(v_worldPos.y - origin.y);
        if (dy > 3.6 || intensity <= 0.001) {
          continue;
        }
        vec3 toFrag = v_worldPos - origin;
        float dist = dot(toFrag, fwd);
        if (dist < 0.25 || dist > maxRange) {
          continue;
        }

        // Horizontal right vector perpendicular to car forward direction.
        vec3 rightVec = normalize(vec3(-fwd.z, 0.0, fwd.x));
        float lat = dot(toFrag, rightVec);
        float latLeft = abs(lat + halfSpread);
        float latRight = abs(lat - halfSpread);

        float nearRamp = smoothstep(0.25, 2.2, dist);
        float rangeFade = 1.0 - smoothstep(maxRange * 0.42, maxRange, dist);
        float distAtten = nearRamp * rangeFade / (1.0 + dist * 0.055 + dist * dist * 0.0014);
        float vertFade = 1.0 - smoothstep(1.2, 3.6, dy);

        // Twin overlapping lamp cores + wide road-edge spill.
        float coreHalfW = 0.55 + dist * 0.145;
        float spillHalfW = 1.15 + dist * 0.36;
        float coreL = 1.0 - smoothstep(coreHalfW * 0.35, coreHalfW, latLeft);
        float coreR = 1.0 - smoothstep(coreHalfW * 0.35, coreHalfW, latRight);
        float spill = 1.0 - smoothstep(spillHalfW * 0.3, spillHalfW, abs(lat));
        float beam = clamp(max(coreL, coreR) * 0.95 + spill * 0.42, 0.0, 1.35);

        headAccum += lampColor * (beam * distAtten * vertFade * intensity * upness);
      }

      // Illuminate dark night asphalt cleanly (albedo bounce + gentle direct pool) with SDR shoulder headroom.
      vec3 roadLift = finalRgb * (vec3(1.0) + headAccum * 1.85) + headAccum * 0.22;
      finalRgb = clamp(roadLift / (vec3(1.0) + max(roadLift - vec3(0.90), vec3(0.0)) * 0.4), 0.0, 1.0);
    }
  }

  fragColor = vec4(finalRgb, outAlpha);
}
`;
