import type { RenderMode } from './carRenderer';
import {
  DEFAULT_PS1_DISPLAY_ASPECT,
  DEFAULT_PS1_HEIGHT,
  DEFAULT_PS1_WIDTH,
  type ViewportRect,
  computeLetterboxViewport,
} from './ps1Math';
import type { ShaderProgram } from './shaderProgram';

/**
 * Aspect-ratio presentation mode for HD Remaster rendering (`M12.2`):
 * - `'widescreen'`: fills the active canvas viewport (`16:9` or window aspect) with matching projection aspect.
 * - `'classic-4-3'`: frames the HD output into a centered `4:3` viewport with black pillarboxes/letterboxes
 *   and matching `4:3` camera projection aspect so vehicle and track proportions are never stretched.
 */
export type HdAspectMode = 'widescreen' | 'classic-4-3';

export const DEFAULT_HD_ASPECT_MODE: HdAspectMode = 'widescreen';

export interface CrtPostProcessOptions {
  readonly enabled: boolean;
  readonly scanlineIntensity: number;
  readonly maskIntensity: number;
  readonly curvature: number;
  readonly vignette: number;
}

export const DEFAULT_CRT_POST_PROCESS_OPTIONS: CrtPostProcessOptions = Object.freeze({
  enabled: false,
  scanlineIntensity: 0.26,
  maskIntensity: 0.14,
  curvature: 0.06,
  vignette: 0.18,
});

export interface GraphicsOptions {
  readonly renderMode: RenderMode;
  readonly ps1Width: number;
  readonly ps1Height: number;
  readonly ps1Dithering: boolean;
  readonly crtFilterEnabled: boolean;
  readonly hdAspectMode: HdAspectMode;
}

export const DEFAULT_GRAPHICS_OPTIONS: GraphicsOptions = Object.freeze({
  renderMode: 'hd',
  ps1Width: DEFAULT_PS1_WIDTH,
  ps1Height: DEFAULT_PS1_HEIGHT,
  ps1Dithering: true,
  crtFilterEnabled: false,
  hdAspectMode: DEFAULT_HD_ASPECT_MODE,
});

export interface MutableViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PresentationFraming {
  readonly cameraAspect: number;
  readonly renderTargetWidth: number;
  readonly renderTargetHeight: number;
  readonly presentRect: ViewportRect;
  readonly isLetterboxed: boolean;
}

export interface MutablePresentationFraming {
  cameraAspect: number;
  renderTargetWidth: number;
  renderTargetHeight: number;
  readonly presentRect: MutableViewportRect;
  isLetterboxed: boolean;
}

export function createPresentationFramingScratch(): MutablePresentationFraming {
  return {
    cameraAspect: DEFAULT_PS1_DISPLAY_ASPECT,
    renderTargetWidth: DEFAULT_PS1_WIDTH,
    renderTargetHeight: DEFAULT_PS1_HEIGHT,
    presentRect: { x: 0, y: 0, width: DEFAULT_PS1_WIDTH, height: DEFAULT_PS1_HEIGHT },
    isLetterboxed: false,
  };
}

function writeLetterboxViewportInto(
  out: MutableViewportRect,
  canvasWidth: number,
  canvasHeight: number,
  internalWidth: number,
  internalHeight: number,
  displayAspect: number,
): void {
  const cw = Math.max(1, Math.floor(canvasWidth));
  const ch = Math.max(1, Math.floor(canvasHeight));
  const fallbackAspect = Math.max(1, internalWidth) / Math.max(1, internalHeight);
  const targetAspect =
    Number.isFinite(displayAspect) && displayAspect > 0 ? displayAspect : fallbackAspect;
  const canvasAspect = cw / ch;

  if (canvasAspect > targetAspect) {
    const width = Math.max(1, Math.round(ch * targetAspect));
    out.x = Math.floor((cw - width) * 0.5);
    out.y = 0;
    out.width = width;
    out.height = ch;
    return;
  }

  const height = Math.max(1, Math.round(cw / targetAspect));
  out.x = 0;
  out.y = Math.floor((ch - height) * 0.5);
  out.width = cw;
  out.height = height;
}

/**
 * Zero-allocation variant of `computePresentationFraming` writing directly into `out`.
 * Guarantees exact alignment between camera projection aspect, FBO resolution, and
 * presentation viewport across PS1 and HD (widescreen / classic 4:3) modes (`M12.2`).
 */
export function computePresentationFramingInto(
  out: MutablePresentationFraming,
  viewportWidth: number,
  viewportHeight: number,
  renderMode: RenderMode,
  ps1Width: number,
  ps1Height: number,
  hdAspectMode: HdAspectMode = DEFAULT_HD_ASPECT_MODE,
  ps1DisplayAspect = DEFAULT_PS1_DISPLAY_ASPECT,
  hdRenderScale = 1,
): MutablePresentationFraming {
  const safeW = Math.max(1, Math.floor(viewportWidth));
  const safeH = Math.max(1, Math.floor(viewportHeight));

  if (renderMode === 'ps1') {
    const safePs1W = Math.max(1, Math.floor(ps1Width));
    const safePs1H = Math.max(1, Math.floor(ps1Height));
    const targetAspect =
      Number.isFinite(ps1DisplayAspect) && ps1DisplayAspect > 0
        ? ps1DisplayAspect
        : DEFAULT_PS1_DISPLAY_ASPECT;
    writeLetterboxViewportInto(out.presentRect, safeW, safeH, safePs1W, safePs1H, targetAspect);
    out.cameraAspect = targetAspect;
    out.renderTargetWidth = safePs1W;
    out.renderTargetHeight = safePs1H;
    out.isLetterboxed = out.presentRect.width !== safeW || out.presentRect.height !== safeH;
    return out;
  }

  const clampedScale =
    Number.isFinite(hdRenderScale) && hdRenderScale > 0
      ? Math.max(0.5, Math.min(1.0, hdRenderScale))
      : 1.0;

  if (hdAspectMode === 'classic-4-3') {
    writeLetterboxViewportInto(
      out.presentRect,
      safeW,
      safeH,
      safeW,
      safeH,
      DEFAULT_PS1_DISPLAY_ASPECT,
    );
    out.cameraAspect = out.presentRect.width / out.presentRect.height;
    out.renderTargetWidth = Math.max(1, Math.round(out.presentRect.width * clampedScale));
    out.renderTargetHeight = Math.max(1, Math.round(out.presentRect.height * clampedScale));
    out.isLetterboxed = out.presentRect.width !== safeW || out.presentRect.height !== safeH;
    return out;
  }

  out.presentRect.x = 0;
  out.presentRect.y = 0;
  out.presentRect.width = safeW;
  out.presentRect.height = safeH;
  out.cameraAspect = safeW / safeH;
  out.renderTargetWidth = Math.max(1, Math.round(safeW * clampedScale));
  out.renderTargetHeight = Math.max(1, Math.round(safeH * clampedScale));
  out.isLetterboxed = false;
  return out;
}

/**
 * Pure presentation framing calculator returning camera projection aspect, FBO dimensions,
 * and centered destination viewport rectangle for PS1 and HD (widescreen / classic 4:3) modes.
 */
export function computePresentationFraming(
  viewportWidth: number,
  viewportHeight: number,
  renderMode: RenderMode,
  ps1Width: number,
  ps1Height: number,
  hdAspectMode: HdAspectMode = DEFAULT_HD_ASPECT_MODE,
  ps1DisplayAspect = DEFAULT_PS1_DISPLAY_ASPECT,
  hdRenderScale = 1,
): PresentationFraming {
  const safeW = Math.max(1, Math.floor(viewportWidth));
  const safeH = Math.max(1, Math.floor(viewportHeight));

  if (renderMode === 'ps1') {
    const safePs1W = Math.max(1, Math.floor(ps1Width));
    const safePs1H = Math.max(1, Math.floor(ps1Height));
    const targetAspect =
      Number.isFinite(ps1DisplayAspect) && ps1DisplayAspect > 0
        ? ps1DisplayAspect
        : DEFAULT_PS1_DISPLAY_ASPECT;
    const presentRect = computeLetterboxViewport(
      safeW,
      safeH,
      safePs1W,
      safePs1H,
      targetAspect,
    );
    return {
      cameraAspect: targetAspect,
      renderTargetWidth: safePs1W,
      renderTargetHeight: safePs1H,
      presentRect,
      isLetterboxed: presentRect.width !== safeW || presentRect.height !== safeH,
    };
  }

  const clampedScale =
    Number.isFinite(hdRenderScale) && hdRenderScale > 0
      ? Math.max(0.5, Math.min(1.0, hdRenderScale))
      : 1.0;

  if (hdAspectMode === 'classic-4-3') {
    const presentRect = computeLetterboxViewport(
      safeW,
      safeH,
      safeW,
      safeH,
      DEFAULT_PS1_DISPLAY_ASPECT,
    );
    return {
      cameraAspect: presentRect.width / presentRect.height,
      renderTargetWidth: Math.max(1, Math.round(presentRect.width * clampedScale)),
      renderTargetHeight: Math.max(1, Math.round(presentRect.height * clampedScale)),
      presentRect,
      isLetterboxed: presentRect.width !== safeW || presentRect.height !== safeH,
    };
  }

  return {
    cameraAspect: safeW / safeH,
    renderTargetWidth: Math.max(1, Math.round(safeW * clampedScale)),
    renderTargetHeight: Math.max(1, Math.round(safeH * clampedScale)),
    presentRect: { x: 0, y: 0, width: safeW, height: safeH },
    isLetterboxed: false,
  };
}

/**
 * Shared fullscreen-triangle vertex shader (`gl_VertexID`, zero VBO / zero placeholder mesh)
 * used by `Ps1Pipeline`, `HdPipeline`, `TrackRenderer`, and `DriveRenderer` (`M12.2`).
 */
export const SHARED_PRESENT_VERTEX_SHADER = `#version 300 es
precision highp float;

out vec2 v_uv;

void main() {
  float x = float((gl_VertexID & 1) << 2) - 1.0;
  float y = float((gl_VertexID & 2) << 1) - 1.0;
  v_uv = vec2(x, y) * 0.5 + 0.5;
  gl_Position = vec4(x, y, 0.0, 1.0);
}
`;

/**
 * Shared presentation fragment shader with uniform-gated CRT post-process pass (`M12.2`):
 * - `u_crtEnabled == 0`: exact passthrough `texture(u_colorTex, v_uv)` with zero overhead
 * - `u_crtEnabled != 0`: gentle barrel curvature + scanlines + RGB aperture grille mask + corner vignette
 * Toggling CRT updates uniforms only (zero shader recompilation, zero extra FBOs, zero GPU leaks).
 */
export const SHARED_PRESENT_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

uniform sampler2D u_colorTex;
uniform int u_crtEnabled;
uniform vec2 u_sourceRes;
uniform vec2 u_outputRes;
uniform float u_crtScanlineIntensity;
uniform float u_crtMaskIntensity;
uniform float u_crtCurvature;
uniform float u_crtVignette;

in vec2 v_uv;
out vec4 fragColor;

void main() {
  if (u_crtEnabled == 0) {
    fragColor = texture(u_colorTex, v_uv);
    return;
  }

  vec2 centered = v_uv * 2.0 - 1.0;
  vec2 offset = centered.yx * centered.yx;
  vec2 curved = centered + centered * offset * u_crtCurvature;
  vec2 uv = curved * 0.5 + 0.5;

  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec4 sampleColor = texture(u_colorTex, uv);
  vec3 color = sampleColor.rgb;

  // Scanlines aligned to source vertical resolution (capped to 480 so HD scanlines avoid moire)
  float scanLines = clamp(u_sourceRes.y, 240.0, 480.0);
  float scanWave = 0.5 - 0.5 * cos(uv.y * scanLines * 6.2831853);
  color *= 1.0 - u_crtScanlineIntensity * scanWave;

  // Subtle RGB phosphor aperture grille across output pixel triads
  float safeOutW = max(u_outputRes.x, 1.0);
  float triad = mod(floor(v_uv.x * safeOutW), 3.0);
  vec3 mask = triad < 0.5
    ? vec3(1.0, 1.0 - u_crtMaskIntensity, 1.0 - u_crtMaskIntensity)
    : (triad < 1.5
      ? vec3(1.0 - u_crtMaskIntensity, 1.0, 1.0 - u_crtMaskIntensity)
      : vec3(1.0 - u_crtMaskIntensity, 1.0 - u_crtMaskIntensity, 1.0));
  color *= mask;

  // Gentle brightness compensation + corner vignette
  float boost = 1.0 + u_crtScanlineIntensity * 0.35 + u_crtMaskIntensity * 0.30;
  color *= boost;

  float vigDist = dot(centered, centered);
  float vignette = clamp(1.0 - u_crtVignette * vigDist * 0.5, 0.55, 1.0);
  fragColor = vec4(clamp(color * vignette, 0.0, 1.0), sampleColor.a);
}
`;

/**
 * Sets CRT post-process presentation uniforms on a bound fullscreen present `ShaderProgram`
 * without allocating temporary objects.
 */
export function applyPresentCrtUniforms(
  program: ShaderProgram,
  crtEnabled: boolean,
  sourceWidth: number,
  sourceHeight: number,
  outputWidth: number,
  outputHeight: number,
  options: CrtPostProcessOptions = DEFAULT_CRT_POST_PROCESS_OPTIONS,
): void {
  program.setInt('u_crtEnabled', crtEnabled ? 1 : 0);
  program.setVec2('u_sourceRes', Math.max(1, sourceWidth), Math.max(1, sourceHeight));
  program.setVec2('u_outputRes', Math.max(1, outputWidth), Math.max(1, outputHeight));
  program.setFloat('u_crtScanlineIntensity', options.scanlineIntensity);
  program.setFloat('u_crtMaskIntensity', options.maskIntensity);
  program.setFloat('u_crtCurvature', options.curvature);
  program.setFloat('u_crtVignette', options.vignette);
}
