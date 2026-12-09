/**
 * Hardware capability probing, HD Remaster quality presets (`auto` / `low` / `medium` / `high` / `ultra`),
 * mobile auto-adaptation (`Mobile-Eco` / `Balanced` / `High` / `Ultra`), and per-context WebGL2 extension
 * caching (`M13.1` / `M13.2`).
 *
 * Resolution logic is strictly pure and DOM/WebGL-free so it runs deterministically in Node/Vitest.
 */

export type HdQualityPresetId = 'auto' | 'low' | 'medium' | 'high' | 'ultra';

export type ResolvedHdQualityProfileId = 'mobile-eco' | 'balanced' | 'high' | 'ultra';

export type HdAnisotropyLevel = 1 | 2 | 4 | 8 | 16;

export type HdReflectionMode = 'off' | 'gradient' | 'cubemap';

export type HdShadowMode = 'off' | 'contact' | 'contact-and-sun';

export type HdParticleBudget = 'off' | 'low' | 'medium' | 'high';

export const HD_QUALITY_PRESET_IDS: readonly HdQualityPresetId[] = Object.freeze([
  'auto',
  'low',
  'medium',
  'high',
  'ultra',
]);

export const HD_ANISOTROPY_LEVELS: readonly HdAnisotropyLevel[] = Object.freeze([1, 2, 4, 8, 16]);

export const HD_MIN_RENDER_SCALE = 0.65;
export const HD_MAX_RENDER_SCALE = 1.0;

export const MOBILE_ECO_MAX_DPR = 1.5;
export const BALANCED_MAX_DPR = 2.0;
export const HIGH_MAX_DPR = 2.0;
export const ULTRA_MAX_DPR = 2.5;

/** Standard WebGL2 enum constants for structural mocks that may omit optional fields. */
export const GL_RENDERER = 0x1f01;
export const GL_MAX_SAMPLES = 0x8d57;
export const GL_MAX_ARRAY_TEXTURE_LAYERS = 0x88ff;
export const GL_SAMPLE_ALPHA_TO_COVERAGE = 0x809e;

const SOFTWARE_RENDERER_PATTERN =
  /(?:swiftshader|llvmpipe|softpipe|lavapipe|microsoft basic render driver|\bsoftware\b)/i;

/**
 * Pure classifier identifying CPU-only software WebGL rasterizers (e.g. SwiftShader, llvmpipe,
 * Microsoft Basic Render Driver, generic Software renderers).
 */
export function isSoftwareWebGlRendererString(renderer: string | null | undefined): boolean {
  if (typeof renderer !== 'string' || renderer.length === 0) {
    return false;
  }
  return SOFTWARE_RENDERER_PATTERN.test(renderer);
}

export interface HdHardwareCapabilities {
  readonly isMobile: boolean;
  readonly isSoftwareRenderer: boolean;
  readonly hasCoarsePointer: boolean;
  readonly hasFinePointer: boolean;
  readonly maxTouchPoints: number;
  readonly rawDevicePixelRatio: number;
  readonly maxSamples: number;
  readonly supportsAnisotropy: boolean;
  readonly maxAnisotropy: number;
  readonly supportsColorBufferFloat: boolean;
  readonly maxArrayTextureLayers: number;
}

export const DEFAULT_DESKTOP_CAPABILITIES: HdHardwareCapabilities = Object.freeze({
  isMobile: false,
  isSoftwareRenderer: false,
  hasCoarsePointer: false,
  hasFinePointer: true,
  maxTouchPoints: 0,
  rawDevicePixelRatio: 1,
  maxSamples: 4,
  supportsAnisotropy: true,
  maxAnisotropy: 16,
  supportsColorBufferFloat: true,
  maxArrayTextureLayers: 256,
});

/**
 * Forward-ready per-feature override surface covering `M13.1`–`M13.10` so subsequent M13
 * milestones consume resolved flags directly without further settings schema migrations.
 */
export interface HdQualityOverrides {
  readonly dynamicResolution?: boolean;
  readonly renderScale?: number;
  readonly msaa?: boolean;
  readonly anisotropy?: HdAnisotropyLevel;
  readonly alphaToCoverage?: boolean;
  readonly trackMicroBump?: boolean;
  readonly paintClearcoat?: boolean;
  readonly reflectionMode?: HdReflectionMode;
  readonly wheelSpinBlur?: boolean;
  readonly dynamicLights?: boolean;
  readonly headlightProjection?: boolean;
  readonly shadowMode?: HdShadowMode;
  readonly ssao?: boolean;
  readonly particles?: HdParticleBudget;
  readonly skidmarks?: boolean;
  readonly hdr?: boolean;
  readonly acesTonemapping?: boolean;
  readonly autoExposure?: boolean;
  readonly bloom?: boolean;
  readonly sunFlare?: boolean;
  readonly casSharpening?: boolean;
  readonly motionBlur?: boolean;
  readonly dynamicCamera?: boolean;
}

export interface HdQualitySettings {
  readonly preset: HdQualityPresetId;
  readonly overrides: HdQualityOverrides;
}

export const DEFAULT_HD_QUALITY_SETTINGS: HdQualitySettings = Object.freeze({
  preset: 'auto',
  overrides: Object.freeze({}),
});

export interface ResolvedHdQualityConfig {
  readonly requestedPreset: HdQualityPresetId;
  readonly profileId: ResolvedHdQualityProfileId;
  readonly maxDpr: number;
  readonly effectiveDpr: number;
  readonly dynamicResolution: boolean;
  readonly minRenderScale: number;
  readonly maxRenderScale: number;
  readonly msaaSamples: number;
  readonly anisotropy: number;
  readonly alphaToCoverage: boolean;
  readonly trackMicroBump: boolean;
  readonly paintClearcoat: boolean;
  readonly reflectionMode: HdReflectionMode;
  readonly wheelSpinBlur: boolean;
  readonly dynamicLights: boolean;
  readonly headlightProjection: boolean;
  readonly shadowMode: HdShadowMode;
  readonly ssao: boolean;
  readonly particles: HdParticleBudget;
  readonly skidmarks: boolean;
  readonly hdr: boolean;
  readonly acesTonemapping: boolean;
  readonly autoExposure: boolean;
  readonly bloom: boolean;
  readonly sunFlare: boolean;
  readonly casSharpening: boolean;
  readonly motionBlur: boolean;
  readonly dynamicCamera: boolean;
}

export interface MutableResolvedHdQualityConfig {
  requestedPreset: HdQualityPresetId;
  profileId: ResolvedHdQualityProfileId;
  maxDpr: number;
  effectiveDpr: number;
  dynamicResolution: boolean;
  minRenderScale: number;
  maxRenderScale: number;
  msaaSamples: number;
  anisotropy: number;
  alphaToCoverage: boolean;
  trackMicroBump: boolean;
  paintClearcoat: boolean;
  reflectionMode: HdReflectionMode;
  wheelSpinBlur: boolean;
  dynamicLights: boolean;
  headlightProjection: boolean;
  shadowMode: HdShadowMode;
  ssao: boolean;
  particles: HdParticleBudget;
  skidmarks: boolean;
  hdr: boolean;
  acesTonemapping: boolean;
  autoExposure: boolean;
  bloom: boolean;
  sunFlare: boolean;
  casSharpening: boolean;
  motionBlur: boolean;
  dynamicCamera: boolean;
}

interface HdProfileTemplate {
  readonly maxDpr: number;
  readonly dynamicResolution: boolean;
  readonly minRenderScale: number;
  readonly maxRenderScale: number;
  readonly msaaSamples: number;
  readonly anisotropy: HdAnisotropyLevel;
  readonly alphaToCoverage: boolean;
  readonly trackMicroBump: boolean;
  readonly paintClearcoat: boolean;
  readonly reflectionMode: HdReflectionMode;
  readonly wheelSpinBlur: boolean;
  readonly dynamicLights: boolean;
  readonly headlightProjection: boolean;
  readonly shadowMode: HdShadowMode;
  readonly ssao: boolean;
  readonly particles: HdParticleBudget;
  readonly skidmarks: boolean;
  readonly hdr: boolean;
  readonly acesTonemapping: boolean;
  readonly autoExposure: boolean;
  readonly bloom: boolean;
  readonly sunFlare: boolean;
  readonly casSharpening: boolean;
  readonly motionBlur: boolean;
  readonly dynamicCamera: boolean;
}

const PROFILE_TEMPLATES: Readonly<Record<ResolvedHdQualityProfileId, HdProfileTemplate>> =
  Object.freeze({
    'mobile-eco': Object.freeze({
      maxDpr: MOBILE_ECO_MAX_DPR,
      dynamicResolution: true,
      minRenderScale: HD_MIN_RENDER_SCALE,
      maxRenderScale: HD_MAX_RENDER_SCALE,
      msaaSamples: 0,
      anisotropy: 4,
      alphaToCoverage: false,
      trackMicroBump: false,
      paintClearcoat: false,
      reflectionMode: 'gradient',
      wheelSpinBlur: false,
      dynamicLights: true,
      headlightProjection: false,
      shadowMode: 'contact',
      ssao: false,
      particles: 'low',
      skidmarks: true,
      hdr: false,
      acesTonemapping: true,
      autoExposure: false,
      bloom: false,
      sunFlare: false,
      casSharpening: false,
      motionBlur: false,
      dynamicCamera: true,
    }),
    balanced: Object.freeze({
      maxDpr: BALANCED_MAX_DPR,
      dynamicResolution: true,
      minRenderScale: 0.7,
      maxRenderScale: HD_MAX_RENDER_SCALE,
      msaaSamples: 2,
      anisotropy: 8,
      alphaToCoverage: true,
      trackMicroBump: true,
      paintClearcoat: true,
      reflectionMode: 'gradient',
      wheelSpinBlur: true,
      dynamicLights: true,
      headlightProjection: true,
      shadowMode: 'contact',
      ssao: false,
      particles: 'medium',
      skidmarks: true,
      hdr: true,
      acesTonemapping: true,
      autoExposure: true,
      bloom: true,
      sunFlare: false,
      casSharpening: true,
      motionBlur: false,
      dynamicCamera: true,
    }),
    high: Object.freeze({
      maxDpr: HIGH_MAX_DPR,
      dynamicResolution: false,
      minRenderScale: 0.75,
      maxRenderScale: HD_MAX_RENDER_SCALE,
      msaaSamples: 4,
      anisotropy: 8,
      alphaToCoverage: true,
      trackMicroBump: true,
      paintClearcoat: true,
      reflectionMode: 'cubemap',
      wheelSpinBlur: true,
      dynamicLights: true,
      headlightProjection: true,
      shadowMode: 'contact-and-sun',
      ssao: true,
      particles: 'high',
      skidmarks: true,
      hdr: true,
      acesTonemapping: true,
      autoExposure: true,
      bloom: true,
      sunFlare: true,
      casSharpening: true,
      motionBlur: false,
      dynamicCamera: true,
    }),
    ultra: Object.freeze({
      maxDpr: ULTRA_MAX_DPR,
      dynamicResolution: false,
      minRenderScale: 0.8,
      maxRenderScale: HD_MAX_RENDER_SCALE,
      msaaSamples: 4,
      anisotropy: 16,
      alphaToCoverage: true,
      trackMicroBump: true,
      paintClearcoat: true,
      reflectionMode: 'cubemap',
      wheelSpinBlur: true,
      dynamicLights: true,
      headlightProjection: true,
      shadowMode: 'contact-and-sun',
      ssao: true,
      particles: 'high',
      skidmarks: true,
      hdr: true,
      acesTonemapping: true,
      autoExposure: true,
      bloom: true,
      sunFlare: true,
      casSharpening: true,
      motionBlur: true,
      dynamicCamera: true,
    }),
  });

export interface HdQualityPresetOptionMeta {
  readonly id: HdQualityPresetId;
  readonly label: string;
}

export const HD_QUALITY_PRESET_OPTIONS: readonly HdQualityPresetOptionMeta[] = Object.freeze([
  Object.freeze({ id: 'auto', label: 'Auto' }),
  Object.freeze({ id: 'low', label: 'Low / Mobile' }),
  Object.freeze({ id: 'medium', label: 'Medium' }),
  Object.freeze({ id: 'high', label: 'High' }),
  Object.freeze({ id: 'ultra', label: 'Ultra' }),
]);

export function formatResolvedProfileLabel(profileId: ResolvedHdQualityProfileId): string {
  switch (profileId) {
    case 'mobile-eco':
      return 'Mobile-Eco';
    case 'balanced':
      return 'Balanced';
    case 'high':
      return 'High';
    case 'ultra':
      return 'Ultra';
  }
}

export function isValidHdQualityPreset(value: unknown): value is HdQualityPresetId {
  return (
    value === 'auto' ||
    value === 'low' ||
    value === 'medium' ||
    value === 'high' ||
    value === 'ultra'
  );
}

export function isValidHdAnisotropyLevel(value: unknown): value is HdAnisotropyLevel {
  return value === 1 || value === 2 || value === 4 || value === 8 || value === 16;
}

export function isValidHdReflectionMode(value: unknown): value is HdReflectionMode {
  return value === 'off' || value === 'gradient' || value === 'cubemap';
}

export function isValidHdShadowMode(value: unknown): value is HdShadowMode {
  return value === 'off' || value === 'contact' || value === 'contact-and-sun';
}

export function isValidHdParticleBudget(value: unknown): value is HdParticleBudget {
  return value === 'off' || value === 'low' || value === 'medium' || value === 'high';
}

export function clampRenderScale(value: number): number {
  if (!Number.isFinite(value)) {
    return HD_MAX_RENDER_SCALE;
  }
  if (value < HD_MIN_RENDER_SCALE) {
    return HD_MIN_RENDER_SCALE;
  }
  if (value > HD_MAX_RENDER_SCALE) {
    return HD_MAX_RENDER_SCALE;
  }
  return Math.round(value * 100) / 100;
}

export function cloneHdQualitySettings(settings: HdQualitySettings): HdQualitySettings {
  return Object.freeze({
    preset: settings.preset,
    overrides: Object.freeze({ ...settings.overrides }),
  });
}

export function createDefaultHdQualitySettings(): HdQualitySettings {
  return cloneHdQualitySettings(DEFAULT_HD_QUALITY_SETTINGS);
}

/**
 * Defensively sanitizes an untrusted `HdQualitySettings` payload (e.g. from persisted storage).
 * Drops unknown keys and invalid/out-of-range overrides cleanly.
 */
export function sanitizeHdQualitySettings(raw: unknown): HdQualitySettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return createDefaultHdQualitySettings();
  }

  const record = raw as Record<string, unknown>;
  const preset: HdQualityPresetId = isValidHdQualityPreset(record['preset'])
    ? record['preset']
    : 'auto';

  const rawOverrides = record['overrides'];
  const cleaned: {
    dynamicResolution?: boolean;
    renderScale?: number;
    msaa?: boolean;
    anisotropy?: HdAnisotropyLevel;
    alphaToCoverage?: boolean;
    trackMicroBump?: boolean;
    paintClearcoat?: boolean;
    reflectionMode?: HdReflectionMode;
    wheelSpinBlur?: boolean;
    dynamicLights?: boolean;
    headlightProjection?: boolean;
    shadowMode?: HdShadowMode;
    ssao?: boolean;
    particles?: HdParticleBudget;
    skidmarks?: boolean;
    hdr?: boolean;
    acesTonemapping?: boolean;
    autoExposure?: boolean;
    bloom?: boolean;
    sunFlare?: boolean;
    casSharpening?: boolean;
    motionBlur?: boolean;
    dynamicCamera?: boolean;
  } = {};

  if (typeof rawOverrides === 'object' && rawOverrides !== null && !Array.isArray(rawOverrides)) {
    const ov = rawOverrides as Record<string, unknown>;
    if (typeof ov['dynamicResolution'] === 'boolean') {
      cleaned.dynamicResolution = ov['dynamicResolution'];
    }
    if (typeof ov['renderScale'] === 'number' && Number.isFinite(ov['renderScale'])) {
      cleaned.renderScale = clampRenderScale(ov['renderScale']);
    }
    if (typeof ov['msaa'] === 'boolean') {
      cleaned.msaa = ov['msaa'];
    }
    if (isValidHdAnisotropyLevel(ov['anisotropy'])) {
      cleaned.anisotropy = ov['anisotropy'];
    }
    if (typeof ov['alphaToCoverage'] === 'boolean') {
      cleaned.alphaToCoverage = ov['alphaToCoverage'];
    }
    if (typeof ov['trackMicroBump'] === 'boolean') {
      cleaned.trackMicroBump = ov['trackMicroBump'];
    }
    if (typeof ov['paintClearcoat'] === 'boolean') {
      cleaned.paintClearcoat = ov['paintClearcoat'];
    }
    if (isValidHdReflectionMode(ov['reflectionMode'])) {
      cleaned.reflectionMode = ov['reflectionMode'];
    }
    if (typeof ov['wheelSpinBlur'] === 'boolean') {
      cleaned.wheelSpinBlur = ov['wheelSpinBlur'];
    }
    if (typeof ov['dynamicLights'] === 'boolean') {
      cleaned.dynamicLights = ov['dynamicLights'];
    }
    if (typeof ov['headlightProjection'] === 'boolean') {
      cleaned.headlightProjection = ov['headlightProjection'];
    }
    if (isValidHdShadowMode(ov['shadowMode'])) {
      cleaned.shadowMode = ov['shadowMode'];
    }
    if (typeof ov['ssao'] === 'boolean') {
      cleaned.ssao = ov['ssao'];
    }
    if (isValidHdParticleBudget(ov['particles'])) {
      cleaned.particles = ov['particles'];
    }
    if (typeof ov['skidmarks'] === 'boolean') {
      cleaned.skidmarks = ov['skidmarks'];
    }
    if (typeof ov['hdr'] === 'boolean') {
      cleaned.hdr = ov['hdr'];
    }
    if (typeof ov['acesTonemapping'] === 'boolean') {
      cleaned.acesTonemapping = ov['acesTonemapping'];
    }
    if (typeof ov['autoExposure'] === 'boolean') {
      cleaned.autoExposure = ov['autoExposure'];
    }
    if (typeof ov['bloom'] === 'boolean') {
      cleaned.bloom = ov['bloom'];
    }
    if (typeof ov['sunFlare'] === 'boolean') {
      cleaned.sunFlare = ov['sunFlare'];
    }
    if (typeof ov['casSharpening'] === 'boolean') {
      cleaned.casSharpening = ov['casSharpening'];
    }
    if (typeof ov['motionBlur'] === 'boolean') {
      cleaned.motionBlur = ov['motionBlur'];
    }
    if (typeof ov['dynamicCamera'] === 'boolean') {
      cleaned.dynamicCamera = ov['dynamicCamera'];
    }
  }

  return Object.freeze({
    preset,
    overrides: Object.freeze(cleaned),
  });
}

/**
 * Pure automatic hardware profile resolver for `preset === 'auto'`:
 * - Mobile / touch-primary devices and CPU software rasterizers (SwiftShader, llvmpipe,
 *   Microsoft Basic Render Driver, Software) -> `'mobile-eco'` (caps DPR at `1.5×`, disables
 *   MSAA/A2C/micro-bump/cubemap/SSAO/bloom/motion-blur).
 * - Capable desktop GPUs (`MAX_SAMPLES >= 4`, `RGBA16F`, anisotropy `>= 8×`) -> `'high'`.
 * - Constrained desktop GPUs (missing `RGBA16F`, `MAX_SAMPLES < 4`, or no anisotropy) -> `'balanced'`.
 */
export function resolveAutoHdProfile(caps: HdHardwareCapabilities): ResolvedHdQualityProfileId {
  if (caps.isMobile || caps.isSoftwareRenderer) {
    return 'mobile-eco';
  }
  if (
    caps.supportsColorBufferFloat &&
    caps.maxSamples >= 4 &&
    caps.supportsAnisotropy &&
    caps.maxAnisotropy >= 8
  ) {
    return 'high';
  }
  return 'balanced';
}

function mapPresetToProfile(
  preset: HdQualityPresetId,
  caps: HdHardwareCapabilities,
): ResolvedHdQualityProfileId {
  switch (preset) {
    case 'auto':
      return resolveAutoHdProfile(caps);
    case 'low':
      return 'mobile-eco';
    case 'medium':
      return 'balanced';
    case 'high':
      return 'high';
    case 'ultra':
      return 'ultra';
  }
}

function clampAnisotropyToCaps(requested: number, caps: HdHardwareCapabilities): number {
  if (!caps.supportsAnisotropy) {
    return 1;
  }
  const gpuMax = Number.isFinite(caps.maxAnisotropy) ? Math.max(1, Math.floor(caps.maxAnisotropy)) : 1;
  if (gpuMax <= 1) {
    return 1;
  }
  const safeReq = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : 1;
  return Math.min(safeReq, gpuMax);
}

function clampSamplesToCaps(requestedSamples: number, caps: HdHardwareCapabilities): number {
  const gpuMax = Number.isFinite(caps.maxSamples) ? Math.max(0, Math.floor(caps.maxSamples)) : 0;
  if (requestedSamples < 2 || gpuMax < 2) {
    return 0;
  }
  return Math.min(requestedSamples, gpuMax);
}

/**
 * Resolves concrete hardware-clamped HD Remaster settings from a user `HdQualitySettings`
 * object and probed `HdHardwareCapabilities` (pure, deterministic, DOM/WebGL-free).
 */
export function resolveHdQualityConfig(
  settings: HdQualitySettings,
  caps: HdHardwareCapabilities,
): ResolvedHdQualityConfig {
  const profileId = mapPresetToProfile(settings.preset, caps);
  const base = PROFILE_TEMPLATES[profileId];
  const ov = settings.overrides;

  const rawDpr =
    Number.isFinite(caps.rawDevicePixelRatio) && caps.rawDevicePixelRatio > 0
      ? caps.rawDevicePixelRatio
      : 1;
  // On mobile devices or software rasterizers, always cap DPR at MOBILE_ECO_MAX_DPR in auto mode;
  // explicit presets use their template cap.
  const maxDpr =
    (caps.isMobile || caps.isSoftwareRenderer) && settings.preset === 'auto'
      ? MOBILE_ECO_MAX_DPR
      : base.maxDpr;
  const effectiveDpr = Math.min(rawDpr, maxDpr);

  const requestedMsaaSamples =
    ov.msaa === false
      ? 0
      : ov.msaa === true
        ? Math.max(2, base.msaaSamples || 4)
        : base.msaaSamples;
  const msaaSamples = clampSamplesToCaps(requestedMsaaSamples, caps);

  // Explicit 'low' preset and software-renderer 'auto' target 2× anisotropy; mobile 'auto' targets 4×.
  const defaultAniso =
    settings.preset === 'low' || (settings.preset === 'auto' && caps.isSoftwareRenderer)
      ? 2
      : base.anisotropy;
  const anisotropy = clampAnisotropyToCaps(ov.anisotropy ?? defaultAniso, caps);

  // SAMPLE_ALPHA_TO_COVERAGE requires an active MSAA framebuffer (>= 2 samples).
  const alphaToCoverageRequested = ov.alphaToCoverage ?? base.alphaToCoverage;
  const alphaToCoverage = alphaToCoverageRequested && msaaSamples >= 2;

  const maxRenderScale =
    ov.renderScale !== undefined ? clampRenderScale(ov.renderScale) : base.maxRenderScale;
  const minRenderScale = Math.min(base.minRenderScale, maxRenderScale);

  // HDR (RGBA16F) falls back cleanly to RGBA8 whenever EXT_color_buffer_float is absent.
  const hdrRequested = ov.hdr ?? base.hdr;
  const hdr = hdrRequested && caps.supportsColorBufferFloat;

  return Object.freeze({
    requestedPreset: settings.preset,
    profileId,
    maxDpr,
    effectiveDpr,
    dynamicResolution: ov.dynamicResolution ?? base.dynamicResolution,
    minRenderScale,
    maxRenderScale,
    msaaSamples,
    anisotropy,
    alphaToCoverage,
    trackMicroBump: ov.trackMicroBump ?? base.trackMicroBump,
    paintClearcoat: ov.paintClearcoat ?? base.paintClearcoat,
    reflectionMode: ov.reflectionMode ?? base.reflectionMode,
    wheelSpinBlur: ov.wheelSpinBlur ?? base.wheelSpinBlur,
    dynamicLights: ov.dynamicLights ?? base.dynamicLights,
    headlightProjection: ov.headlightProjection ?? base.headlightProjection,
    shadowMode: ov.shadowMode ?? base.shadowMode,
    ssao: ov.ssao ?? base.ssao,
    particles: ov.particles ?? base.particles,
    skidmarks: ov.skidmarks ?? base.skidmarks,
    hdr,
    acesTonemapping: ov.acesTonemapping ?? base.acesTonemapping,
    autoExposure: ov.autoExposure ?? base.autoExposure,
    bloom: ov.bloom ?? base.bloom,
    sunFlare: ov.sunFlare ?? base.sunFlare,
    casSharpening: ov.casSharpening ?? base.casSharpening,
    motionBlur: ov.motionBlur ?? base.motionBlur,
    dynamicCamera: ov.dynamicCamera ?? base.dynamicCamera,
  });
}

export function createMutableResolvedHdQualityScratch(
  source: ResolvedHdQualityConfig,
): MutableResolvedHdQualityConfig {
  return { ...source };
}

export function copyResolvedHdQualityInto(
  src: ResolvedHdQualityConfig,
  dst: MutableResolvedHdQualityConfig,
): MutableResolvedHdQualityConfig {
  dst.requestedPreset = src.requestedPreset;
  dst.profileId = src.profileId;
  dst.maxDpr = src.maxDpr;
  dst.effectiveDpr = src.effectiveDpr;
  dst.dynamicResolution = src.dynamicResolution;
  dst.minRenderScale = src.minRenderScale;
  dst.maxRenderScale = src.maxRenderScale;
  dst.msaaSamples = src.msaaSamples;
  dst.anisotropy = src.anisotropy;
  dst.alphaToCoverage = src.alphaToCoverage;
  dst.trackMicroBump = src.trackMicroBump;
  dst.paintClearcoat = src.paintClearcoat;
  dst.reflectionMode = src.reflectionMode;
  dst.wheelSpinBlur = src.wheelSpinBlur;
  dst.dynamicLights = src.dynamicLights;
  dst.headlightProjection = src.headlightProjection;
  dst.shadowMode = src.shadowMode;
  dst.ssao = src.ssao;
  dst.particles = src.particles;
  dst.skidmarks = src.skidmarks;
  dst.hdr = src.hdr;
  dst.acesTonemapping = src.acesTonemapping;
  dst.autoExposure = src.autoExposure;
  dst.bloom = src.bloom;
  dst.sunFlare = src.sunFlare;
  dst.casSharpening = src.casSharpening;
  dst.motionBlur = src.motionBlur;
  dst.dynamicCamera = src.dynamicCamera;
  return dst;
}

// ----- Per-Context WebGL2 Extension Cache & Thin Environment Probe -------------------------------

export interface AnisotropicExtensionInfo {
  readonly supported: boolean;
  readonly TEXTURE_MAX_ANISOTROPY_EXT: number;
  readonly MAX_TEXTURE_MAX_ANISOTROPY_EXT: number;
  readonly maxAnisotropy: number;
}

const UNSUPPORTED_ANISO_INFO: AnisotropicExtensionInfo = Object.freeze({
  supported: false,
  TEXTURE_MAX_ANISOTROPY_EXT: 0,
  MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0,
  maxAnisotropy: 1,
});

export interface WebGL2CapabilityProbeContext {
  readonly RENDERER?: number;
  readonly MAX_SAMPLES?: number;
  readonly MAX_ARRAY_TEXTURE_LAYERS?: number;
  getParameter?(pname: number): unknown;
  getExtension?(extensionName: string): unknown;
  texParameterf?(target: number, pname: number, param: number): void;
  isContextLost?(): boolean;
}

interface CachedGlExtensions {
  readonly aniso: AnisotropicExtensionInfo;
  readonly supportsColorBufferFloat: boolean;
  readonly maxSamples: number;
  readonly maxArrayTextureLayers: number;
  readonly isSoftwareRenderer: boolean;
}

const glAnisoCache = new WeakMap<object, AnisotropicExtensionInfo>();
const glExtensionCache = new WeakMap<object, CachedGlExtensions>();

function probeAnisotropicExtensionRaw(gl: WebGL2CapabilityProbeContext): AnisotropicExtensionInfo {
  if (typeof gl.getExtension !== 'function') {
    return UNSUPPORTED_ANISO_INFO;
  }
  const ext =
    gl.getExtension('EXT_texture_filter_anisotropic') ??
    gl.getExtension('MOZ_EXT_texture_filter_anisotropic') ??
    gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic');

  if (
    ext !== null &&
    typeof ext === 'object' &&
    'TEXTURE_MAX_ANISOTROPY_EXT' in ext &&
    'MAX_TEXTURE_MAX_ANISOTROPY_EXT' in ext
  ) {
    const candidate = ext as {
      TEXTURE_MAX_ANISOTROPY_EXT?: unknown;
      MAX_TEXTURE_MAX_ANISOTROPY_EXT?: unknown;
    };
    if (
      typeof candidate.TEXTURE_MAX_ANISOTROPY_EXT === 'number' &&
      typeof candidate.MAX_TEXTURE_MAX_ANISOTROPY_EXT === 'number'
    ) {
      let maxAniso = 1;
      if (typeof gl.getParameter === 'function') {
        const raw: unknown = gl.getParameter(candidate.MAX_TEXTURE_MAX_ANISOTROPY_EXT);
        if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
          maxAniso = Math.floor(raw);
        }
      }
      if (maxAniso > 1) {
        return Object.freeze({
          supported: true,
          TEXTURE_MAX_ANISOTROPY_EXT: candidate.TEXTURE_MAX_ANISOTROPY_EXT,
          MAX_TEXTURE_MAX_ANISOTROPY_EXT: candidate.MAX_TEXTURE_MAX_ANISOTROPY_EXT,
          maxAnisotropy: maxAniso,
        });
      }
    }
  }

  return UNSUPPORTED_ANISO_INFO;
}

function getOrProbeAnisotropicExtension(gl: WebGL2CapabilityProbeContext): AnisotropicExtensionInfo {
  const existing = glAnisoCache.get(gl as object);
  if (existing !== undefined) {
    return existing;
  }
  const aniso = probeAnisotropicExtensionRaw(gl);
  glAnisoCache.set(gl as object, aniso);
  return aniso;
}

function probeIsSoftwareRendererRaw(gl: WebGL2CapabilityProbeContext): boolean {
  if (typeof gl.getParameter !== 'function') {
    return false;
  }

  const rawRenderer: unknown = gl.getParameter(gl.RENDERER ?? GL_RENDERER);
  if (typeof rawRenderer === 'string' && isSoftwareWebGlRendererString(rawRenderer)) {
    return true;
  }

  if (typeof gl.getExtension === 'function') {
    const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
    if (
      debugInfo !== null &&
      typeof debugInfo === 'object' &&
      'UNMASKED_RENDERER_WEBGL' in debugInfo
    ) {
      const unmaskedParam = (debugInfo as { UNMASKED_RENDERER_WEBGL?: unknown })
        .UNMASKED_RENDERER_WEBGL;
      if (typeof unmaskedParam === 'number') {
        const rawUnmasked: unknown = gl.getParameter(unmaskedParam);
        if (typeof rawUnmasked === 'string' && isSoftwareWebGlRendererString(rawUnmasked)) {
          return true;
        }
      }
    }
  }

  return false;
}

function getOrProbeGlExtensions(gl: WebGL2CapabilityProbeContext): CachedGlExtensions {
  const existing = glExtensionCache.get(gl as object);
  if (existing !== undefined) {
    return existing;
  }

  const aniso = getOrProbeAnisotropicExtension(gl);
  const supportsColorBufferFloat =
    typeof gl.getExtension === 'function' ? gl.getExtension('EXT_color_buffer_float') !== null : false;
  const isSoftwareRenderer = probeIsSoftwareRendererRaw(gl);

  let maxSamples = 0;
  let maxArrayTextureLayers = 256;
  if (typeof gl.getParameter === 'function') {
    const samplesRaw: unknown = gl.getParameter(gl.MAX_SAMPLES ?? GL_MAX_SAMPLES);
    if (typeof samplesRaw === 'number' && Number.isFinite(samplesRaw) && samplesRaw >= 0) {
      maxSamples = Math.floor(samplesRaw);
    }
    const layersRaw: unknown = gl.getParameter(
      gl.MAX_ARRAY_TEXTURE_LAYERS ?? GL_MAX_ARRAY_TEXTURE_LAYERS,
    );
    if (typeof layersRaw === 'number' && Number.isFinite(layersRaw) && layersRaw >= 1) {
      maxArrayTextureLayers = Math.floor(layersRaw);
    }
  }

  const cached: CachedGlExtensions = Object.freeze({
    aniso,
    supportsColorBufferFloat,
    maxSamples,
    maxArrayTextureLayers,
    isSoftwareRenderer,
  });
  glExtensionCache.set(gl as object, cached);
  return cached;
}

/**
 * Invalidates cached WebGL2 extension/limit probe results for `gl`.
 * Must be invoked on `webglcontextlost` / `webglcontextrestored` so extensions are re-queried cleanly.
 */
export function invalidateGlCapabilityCache(gl: object | null | undefined): void {
  if (gl !== null && gl !== undefined) {
    glAnisoCache.delete(gl);
    glExtensionCache.delete(gl);
  }
}

/**
 * Returns cached `EXT_texture_filter_anisotropic` info for `gl`, querying the context at most once
 * until `invalidateGlCapabilityCache(gl)` is called (`M13.2`).
 */
export function getAnisotropicExtensionInfo(
  gl: WebGL2CapabilityProbeContext,
): AnisotropicExtensionInfo {
  return getOrProbeAnisotropicExtension(gl);
}

/**
 * Applies `TEXTURE_MAX_ANISOTROPY_EXT` clamped to `[1, min(requestedLevel, gpuMax)]` on the
 * currently bound HD texture target (`TEXTURE_2D` or `TEXTURE_2D_ARRAY`).
 * Never call this on PS1 `NEAREST` indexed textures.
 *
 * Returns the applied anisotropy factor (`1` when unsupported or disabled).
 */
export function applyTextureAnisotropy(
  gl: WebGL2CapabilityProbeContext,
  target: number,
  requestedLevel: number,
): number {
  const info = getAnisotropicExtensionInfo(gl);
  if (!info.supported || typeof gl.texParameterf !== 'function') {
    return 1;
  }
  const safeReq = Number.isFinite(requestedLevel) ? Math.max(1, Math.floor(requestedLevel)) : 1;
  const clamped = Math.min(safeReq, info.maxAnisotropy);
  gl.texParameterf(target, info.TEXTURE_MAX_ANISOTROPY_EXT, clamped);
  return clamped;
}

export interface BrowserEnvironmentProbeHost {
  readonly devicePixelRatio?: number;
  matchMedia?(query: string): { readonly matches: boolean };
}

export interface NavigatorEnvironmentProbeHost {
  readonly maxTouchPoints?: number;
}

export interface ProbeHdCapabilitiesOptions {
  readonly gl?: WebGL2CapabilityProbeContext | null;
  readonly targetWindow?: BrowserEnvironmentProbeHost | null;
  readonly targetNavigator?: NavigatorEnvironmentProbeHost | null;
  readonly forceRefresh?: boolean;
}

/**
 * Thin WebGL2 + browser environment capability probe (`M13.1`).
 * Accepts structural host interfaces so desktop, mobile, and legacy-GPU scenarios are
 * deterministically testable in Node without a DOM or live WebGL2 driver.
 */
export function probeHdHardwareCapabilities(
  options: ProbeHdCapabilitiesOptions = {},
): HdHardwareCapabilities {
  const win =
    options.targetWindow !== undefined
      ? options.targetWindow
      : typeof window !== 'undefined'
        ? (window as BrowserEnvironmentProbeHost)
        : null;
  const nav =
    options.targetNavigator !== undefined
      ? options.targetNavigator
      : typeof navigator !== 'undefined'
        ? (navigator as NavigatorEnvironmentProbeHost)
        : null;

  let hasCoarsePointer = false;
  let hasFinePointer = false;
  if (win !== null && typeof win.matchMedia === 'function') {
    try {
      hasCoarsePointer = win.matchMedia('(pointer: coarse)').matches;
      hasFinePointer = win.matchMedia('(pointer: fine)').matches;
    } catch {
      hasCoarsePointer = false;
      hasFinePointer = false;
    }
  }

  const rawTouchPoints = nav?.maxTouchPoints;
  const maxTouchPoints =
    typeof rawTouchPoints === 'number' && Number.isFinite(rawTouchPoints) && rawTouchPoints > 0
      ? Math.trunc(rawTouchPoints)
      : 0;

  const isMobile = hasCoarsePointer || (maxTouchPoints > 0 && !hasFinePointer);

  const rawDprCandidate = win?.devicePixelRatio;
  const rawDevicePixelRatio =
    typeof rawDprCandidate === 'number' && Number.isFinite(rawDprCandidate) && rawDprCandidate > 0
      ? rawDprCandidate
      : 1;

  const gl = options.gl ?? null;
  if (gl === null) {
    return Object.freeze({
      isMobile,
      isSoftwareRenderer: false,
      hasCoarsePointer,
      hasFinePointer,
      maxTouchPoints,
      rawDevicePixelRatio,
      maxSamples: 0,
      supportsAnisotropy: false,
      maxAnisotropy: 1,
      supportsColorBufferFloat: false,
      maxArrayTextureLayers: 256,
    });
  }

  if (options.forceRefresh === true) {
    invalidateGlCapabilityCache(gl);
  }
  const glCaps = getOrProbeGlExtensions(gl);

  return Object.freeze({
    isMobile,
    isSoftwareRenderer: glCaps.isSoftwareRenderer,
    hasCoarsePointer,
    hasFinePointer,
    maxTouchPoints,
    rawDevicePixelRatio,
    maxSamples: glCaps.maxSamples,
    supportsAnisotropy: glCaps.aniso.supported,
    maxAnisotropy: glCaps.aniso.maxAnisotropy,
    supportsColorBufferFloat: glCaps.supportsColorBufferFloat,
    maxArrayTextureLayers: glCaps.maxArrayTextureLayers,
  });
}
