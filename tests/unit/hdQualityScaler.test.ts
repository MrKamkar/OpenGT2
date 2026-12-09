import { describe, expect, it } from 'vitest';
import { DEFAULT_INPUT_BINDINGS } from '../../src/core/input';
import {
  DEFAULT_USER_PREFERENCES,
  LEGACY_SETTINGS_SCHEMA_VERSION_V1,
  LEGACY_SETTINGS_SCHEMA_VERSION_V2,
  LEGACY_SETTINGS_STORAGE_KEY_V1,
  LEGACY_SETTINGS_STORAGE_KEY_V2,
  LOCAL_SETTINGS_SCHEMA_VERSION,
  LOCAL_SETTINGS_STORAGE_KEY,
  LocalStore,
  createMemoryKeyValueStorage,
  migrateAndParseSettingsJson,
} from '../../src/io';
import {
  DEFAULT_HD_QUALITY_SETTINGS,
  DynamicQualityScaler,
  FrameProfiler,
  GlContext,
  GL_RENDERER,
  type GlCanvasTarget,
  type HdHardwareCapabilities,
  MOBILE_ECO_MAX_DPR,
  type WebGL2ClearContext,
  applyDynamicQualityStepDownInto,
  computePresentationFramingInto,
  createMutableResolvedHdQualityScratch,
  createPresentationFramingScratch,
  invalidateGlCapabilityCache,
  isSoftwareWebGlRendererString,
  probeHdHardwareCapabilities,
  resolveHdQualityConfig,
  sanitizeHdQualitySettings,
} from '../../src/renderer';

const DESKTOP_HIGH_CAPS: HdHardwareCapabilities = {
  isMobile: false,
  isSoftwareRenderer: false,
  hasCoarsePointer: false,
  hasFinePointer: true,
  maxTouchPoints: 0,
  rawDevicePixelRatio: 2,
  maxSamples: 8,
  supportsAnisotropy: true,
  maxAnisotropy: 16,
  supportsColorBufferFloat: true,
  maxArrayTextureLayers: 2048,
};

const MOBILE_PHONE_CAPS: HdHardwareCapabilities = {
  isMobile: true,
  isSoftwareRenderer: false,
  hasCoarsePointer: true,
  hasFinePointer: false,
  maxTouchPoints: 5,
  rawDevicePixelRatio: 3,
  maxSamples: 4,
  supportsAnisotropy: true,
  maxAnisotropy: 8,
  supportsColorBufferFloat: false,
  maxArrayTextureLayers: 256,
};

const LEGACY_DESKTOP_CAPS: HdHardwareCapabilities = {
  isMobile: false,
  isSoftwareRenderer: false,
  hasCoarsePointer: false,
  hasFinePointer: true,
  maxTouchPoints: 0,
  rawDevicePixelRatio: 1.5,
  maxSamples: 2,
  supportsAnisotropy: false,
  maxAnisotropy: 1,
  supportsColorBufferFloat: false,
  maxArrayTextureLayers: 256,
};

describe('M13.1 — Hardware Profiling, Quality Presets, Settings v3 & Dynamic Scaler', () => {
  it('resolves auto mode cleanly for desktop high-end, mobile phone, and constrained legacy GPUs', () => {
    const desktopHigh = resolveHdQualityConfig(DEFAULT_HD_QUALITY_SETTINGS, DESKTOP_HIGH_CAPS);
    expect(desktopHigh.profileId).toBe('high');
    expect(desktopHigh.effectiveDpr).toBe(2);
    expect(desktopHigh.msaaSamples).toBe(4);
    expect(desktopHigh.anisotropy).toBe(8);
    expect(desktopHigh.alphaToCoverage).toBe(true);
    expect(desktopHigh.trackMicroBump).toBe(true);
    expect(desktopHigh.hdr).toBe(true);
    expect(desktopHigh.ssao).toBe(true);
    expect(desktopHigh.reflectionMode).toBe('cubemap');
    expect(desktopHigh.dynamicResolution).toBe(false);

    const mobileAuto = resolveHdQualityConfig(DEFAULT_HD_QUALITY_SETTINGS, MOBILE_PHONE_CAPS);
    expect(mobileAuto.profileId).toBe('mobile-eco');
    expect(mobileAuto.maxDpr).toBe(MOBILE_ECO_MAX_DPR);
    expect(mobileAuto.effectiveDpr).toBe(1.5); // 3x phone DPR capped cleanly to 1.5x
    expect(mobileAuto.msaaSamples).toBe(0);
    expect(mobileAuto.alphaToCoverage).toBe(false); // Requires MSAA >= 2
    expect(mobileAuto.anisotropy).toBe(4);
    expect(mobileAuto.dynamicResolution).toBe(true);
    expect(mobileAuto.ssao).toBe(false);
    expect(mobileAuto.bloom).toBe(false);
    expect(mobileAuto.motionBlur).toBe(false);
    expect(mobileAuto.hdr).toBe(false);
    expect(mobileAuto.reflectionMode).toBe('gradient');
    expect(mobileAuto.shadowMode).toBe('contact');

    const legacyDesktop = resolveHdQualityConfig(DEFAULT_HD_QUALITY_SETTINGS, LEGACY_DESKTOP_CAPS);
    expect(legacyDesktop.profileId).toBe('balanced');
    expect(legacyDesktop.msaaSamples).toBe(2);
    expect(legacyDesktop.anisotropy).toBe(1); // Fallback 1x when extension unsupported
    expect(legacyDesktop.hdr).toBe(false); // RGBA8 fallback when EXT_color_buffer_float absent
    expect(legacyDesktop.alphaToCoverage).toBe(true);
    expect(legacyDesktop.trackMicroBump).toBe(true);
    expect(legacyDesktop.dynamicResolution).toBe(true);
  });

  it('clamps explicit presets and per-feature overrides against hardware limits', () => {
    const ultraOnLegacy = resolveHdQualityConfig(
      {
        preset: 'ultra',
        overrides: {
          anisotropy: 16,
          hdr: true,
          alphaToCoverage: true,
          msaa: false,
          renderScale: 0.85,
        },
      },
      LEGACY_DESKTOP_CAPS,
    );
    expect(ultraOnLegacy.profileId).toBe('ultra');
    expect(ultraOnLegacy.anisotropy).toBe(1);
    expect(ultraOnLegacy.hdr).toBe(false);
    expect(ultraOnLegacy.msaaSamples).toBe(0);
    expect(ultraOnLegacy.alphaToCoverage).toBe(false);
    expect(ultraOnLegacy.maxRenderScale).toBe(0.85);

    const lowPreset = resolveHdQualityConfig(
      { preset: 'low', overrides: {} },
      DESKTOP_HIGH_CAPS,
    );
    expect(lowPreset.profileId).toBe('mobile-eco');
    expect(lowPreset.anisotropy).toBe(2);
    expect(lowPreset.msaaSamples).toBe(0);

    const ultraOnDesktop = resolveHdQualityConfig(
      { preset: 'ultra', overrides: {} },
      DESKTOP_HIGH_CAPS,
    );
    expect(ultraOnDesktop.anisotropy).toBe(16);
    expect(ultraOnDesktop.msaaSamples).toBe(4);
    expect(ultraOnDesktop.motionBlur).toBe(true);
  });

  it('probes browser/WebGL2 capabilities cleanly and caches extensions per context until invalidated', () => {
    let getExtCalls = 0;
    const mockGl = {
      MAX_SAMPLES: 0x8d57,
      MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
      getExtension(name: string): unknown {
        getExtCalls += 1;
        if (name === 'EXT_texture_filter_anisotropic') {
          return {
            TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe,
            MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff,
          };
        }
        if (name === 'EXT_color_buffer_float') {
          return {};
        }
        return null;
      },
      getParameter(pname: number): unknown {
        if (pname === 0x84ff) return 16;
        if (pname === 0x8d57) return 4;
        if (pname === 0x88ff) return 512;
        return null;
      },
    };

    const mobileWin = {
      devicePixelRatio: 3,
      matchMedia: (q: string) => ({ matches: q === '(pointer: coarse)' }),
    };
    const mobileNav = { maxTouchPoints: 5 };

    const caps1 = probeHdHardwareCapabilities({
      gl: mockGl,
      targetWindow: mobileWin,
      targetNavigator: mobileNav,
    });
    expect(caps1.isMobile).toBe(true);
    expect(caps1.rawDevicePixelRatio).toBe(3);
    expect(caps1.supportsAnisotropy).toBe(true);
    expect(caps1.maxAnisotropy).toBe(16);
    expect(caps1.supportsColorBufferFloat).toBe(true);
    expect(caps1.maxSamples).toBe(4);
    expect(caps1.maxArrayTextureLayers).toBe(512);
    const callsAfterFirst = getExtCalls;

    // Second probe on the same GL context reuses cached extension probe results (0 extra getExtension calls).
    const caps2 = probeHdHardwareCapabilities({
      gl: mockGl,
      targetWindow: mobileWin,
      targetNavigator: mobileNav,
    });
    expect(caps2).toEqual(caps1);
    expect(getExtCalls).toBe(callsAfterFirst);

    // Invalidating cache (on webglcontextlost/restored) re-queries cleanly.
    invalidateGlCapabilityCache(mockGl);
    probeHdHardwareCapabilities({
      gl: mockGl,
      targetWindow: mobileWin,
      targetNavigator: mobileNav,
    });
    expect(getExtCalls).toBeGreaterThan(callsAfterFirst);
  });

  it('caps canvas backing-store DPR cleanly in GlContext when maxDevicePixelRatio is set', () => {
    const clearGl: WebGL2ClearContext = {
      COLOR_BUFFER_BIT: 0x4000,
      viewport: () => {},
      clearColor: () => {},
      clear: () => {},
      isContextLost: () => false,
    };
    const canvas: GlCanvasTarget = {
      width: 0,
      height: 0,
      clientWidth: 400,
      clientHeight: 800,
      getContext: () => clearGl,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const ctx = new GlContext(canvas, {
      getDevicePixelRatio: () => 3,
      maxDevicePixelRatio: 1.5,
      createResizeObserver: () => ({ observe: () => {}, disconnect: () => {} }),
    });
    expect(ctx.getEffectiveDevicePixelRatio()).toBe(1.5);
    expect(ctx.getSize()).toEqual({ width: 600, height: 1200 });

    ctx.setMaxDevicePixelRatio(2.0);
    expect(ctx.getEffectiveDevicePixelRatio()).toBe(2.0);
    expect(ctx.getSize()).toEqual({ width: 800, height: 1600 });

    ctx.setMaxDevicePixelRatio(null);
    expect(ctx.getEffectiveDevicePixelRatio()).toBe(3);
    expect(ctx.getSize()).toEqual({ width: 1200, height: 2400 });
    ctx.dispose();
  });

  it('deterministically migrates v1 and v2 settings into v3 and sanitizes hdQuality overrides', () => {
    const v1Raw = JSON.stringify({
      schemaVersion: LEGACY_SETTINGS_SCHEMA_VERSION_V1,
      renderMode: 'ps1',
      ps1Width: 512,
      ps1Height: 240,
      ps1Dithering: false,
      crtFilterEnabled: true,
      hdAspectMode: 'classic-4-3',
      audioMasterVolume: 0.6,
      audioSfxVolume: 0.8,
      audioMusicVolume: 0.3,
      audioMuted: true,
      transmissionMode: 'manual',
      absEnabled: false,
      ghostEnabled: false,
      lastSessionMode: 'time-trial',
      lastCarId: 77,
      lastTrackStem: 'SYNTH_TRACK',
      lastPaintIndex: 4,
    });
    const migratedV1 = migrateAndParseSettingsJson(v1Raw);
    expect(migratedV1.migratedFromVersion).toBe(1);
    expect(migratedV1.fellBackToDefaults).toBe(false);
    expect(migratedV1.preferences.schemaVersion).toBe(LOCAL_SETTINGS_SCHEMA_VERSION);
    expect(migratedV1.preferences.renderMode).toBe('ps1');
    expect(migratedV1.preferences.hdQuality).toEqual(DEFAULT_HD_QUALITY_SETTINGS);

    const v2Storage = createMemoryKeyValueStorage();
    v2Storage.setItem(
      LEGACY_SETTINGS_STORAGE_KEY_V2,
      JSON.stringify({
        schemaVersion: LEGACY_SETTINGS_SCHEMA_VERSION_V2,
        renderMode: 'hd',
        ps1Width: 640,
        ps1Height: 480,
        ps1Dithering: true,
        crtFilterEnabled: true,
        hdAspectMode: 'classic-4-3',
        audioMasterVolume: 0.72,
        transmissionMode: 'manual',
        absEnabled: false,
        ghostEnabled: true,
        lastSessionMode: 'race',
        lastCarId: 15,
        lastTrackStem: 'synth_circuit',
        lastPaintIndex: 3,
        touchControlsMode: 'on',
        keyBindings: {
          ...DEFAULT_INPUT_BINDINGS,
          race: {
            ...DEFAULT_INPUT_BINDINGS.race,
            handbrake: ['KeyB'],
          },
        },
      }),
    );
    v2Storage.setItem(LEGACY_SETTINGS_STORAGE_KEY_V1, v1Raw);

    const store = new LocalStore({ storage: v2Storage });
    const migratedV2 = store.loadPreferences();
    expect(migratedV2.schemaVersion).toBe(3);
    expect(migratedV2.touchControlsMode).toBe('on');
    expect(migratedV2.keyBindings.race.handbrake).toEqual(['KeyB']);
    expect(migratedV2.crtFilterEnabled).toBe(true);
    expect(migratedV2.hdAspectMode).toBe('classic-4-3');
    expect(migratedV2.hdQuality).toEqual(DEFAULT_HD_QUALITY_SETTINGS);
    expect(v2Storage.getItem(LOCAL_SETTINGS_STORAGE_KEY)).not.toBeNull();
    expect(v2Storage.getItem(LEGACY_SETTINGS_STORAGE_KEY_V2)).toBeNull();
    expect(v2Storage.getItem(LEGACY_SETTINGS_STORAGE_KEY_V1)).toBeNull();

    // Defensive sanitization of dirty v3 hdQuality payload
    const sanitized = sanitizeHdQualitySettings({
      preset: 'ultra',
      overrides: {
        anisotropy: 32, // invalid -> dropped
        renderScale: 0.1, // clamped to 0.65
        alphaToCoverage: false,
        trackMicroBump: 'yes', // invalid -> dropped
        reflectionMode: 'raytrace', // invalid -> dropped
        shadowMode: 'contact',
        particles: 'low',
        hdr: false,
        unknownFeature: true,
      },
    });
    expect(sanitized.preset).toBe('ultra');
    expect(sanitized.overrides).toEqual({
      renderScale: 0.65,
      alphaToCoverage: false,
      shadowMode: 'contact',
      particles: 'low',
      hdr: false,
    });

    // Future schema v4 falls back cleanly to defaults
    const futureRes = migrateAndParseSettingsJson(
      JSON.stringify({ schemaVersion: 4, renderMode: 'ps1' }),
    );
    expect(futureRes.fellBackToDefaults).toBe(true);
    expect(futureRes.preferences).toEqual(DEFAULT_USER_PREFERENCES);
  });

  it('scales HD resolution down under sustained drops, respects hysteresis/cooldown, recovers smoothly, and reuses scratch objects (0 GC)', () => {
    const profiler = new FrameProfiler(30);
    const scaler = new DynamicQualityScaler({
      enabled: true,
      minScale: 0.65,
      maxScale: 1.0,
      scaleStepDown: 0.1,
      scaleStepUp: 0.05,
      dropThresholdMs: 20.0,
      recoverThresholdMs: 14.5,
      dropWindowSeconds: 0.5,
      recoverWindowSeconds: 1.0,
      cooldownSeconds: 0.5,
      minProfilerSamples: 10,
    });
    const summaryScratch = profiler.getSnapshot();
    const mutableSummary = { ...summaryScratch };
    const baseConfig = resolveHdQualityConfig({ preset: 'ultra', overrides: { dynamicResolution: true } }, DESKTOP_HIGH_CAPS);
    const effectiveScratch = createMutableResolvedHdQualityScratch(baseConfig);

    // 1. Hysteresis deadband (17.5 ms: between 14.5 ms recover and 20.0 ms drop) -> never thrashes
    for (let i = 0; i < 30; i += 1) {
      profiler.recordFrame(17.5, 1.0, 16.5, 24, 5000, 1);
    }
    const deadbandSummary = profiler.fillSummary(mutableSummary);
    const firstStateRef = scaler.update(deadbandSummary, 0.1);
    for (let i = 0; i < 30; i += 1) {
      const ref = scaler.update(deadbandSummary, 0.1);
      expect(ref).toBe(firstStateRef); // Exact same scratch object (0 allocations)
    }
    expect(scaler.getRenderScale()).toBe(1.0);
    expect(scaler.getEffectStepDownLevel()).toBe(0);

    // 2. Sustained frame drop (25 ms avg) -> steps down scale & eventually triggers effect tiers 1 and 2
    for (let i = 0; i < 30; i += 1) {
      profiler.recordFrame(25.0, 1.5, 23.5, 40, 12000, 6);
    }
    const dropSummary = profiler.fillSummary(mutableSummary);
    // Step down once after dropWindowSeconds (0.5 s)
    for (let i = 0; i < 5; i += 1) {
      scaler.update(dropSummary, 0.1);
    }
    expect(scaler.getRenderScale()).toBe(0.9);
    expect(scaler.fillState().inCooldown).toBe(true);

    // During cooldown (0.5 s), further drop ticks do NOT step down again
    scaler.update(dropSummary, 0.2);
    scaler.update(dropSummary, 0.2);
    expect(scaler.getRenderScale()).toBe(0.9);

    // Continue sustained drop through full range -> reaches minScale 0.65 and effectStepDownLevel 2
    for (let i = 0; i < 120; i += 1) {
      scaler.update(dropSummary, 0.1);
    }
    expect(scaler.getRenderScale()).toBe(0.65);
    expect(scaler.getEffectStepDownLevel()).toBe(2);

    const steppedRef = applyDynamicQualityStepDownInto(baseConfig, scaler.fillState(), effectiveScratch);
    expect(steppedRef).toBe(effectiveScratch);
    expect(effectiveScratch.motionBlur).toBe(false);
    expect(effectiveScratch.ssao).toBe(false);
    expect(effectiveScratch.bloom).toBe(false);
    expect(effectiveScratch.trackMicroBump).toBe(false);
    expect(effectiveScratch.reflectionMode).toBe('gradient');

    // 3. Sustained headroom (11 ms avg) -> recovers scale smoothly back to 1.0 and effect tier to 0
    for (let i = 0; i < 30; i += 1) {
      profiler.recordFrame(11.0, 1.0, 10.0, 24, 5000, 1);
    }
    const fastSummary = profiler.fillSummary(mutableSummary);
    for (let i = 0; i < 300; i += 1) {
      const ref = scaler.update(fastSummary, 0.1);
      expect(ref).toBe(firstStateRef);
    }
    expect(scaler.getRenderScale()).toBe(1.0);
    expect(scaler.getEffectStepDownLevel()).toBe(0);
    applyDynamicQualityStepDownInto(baseConfig, scaler.fillState(), effectiveScratch);
    expect(effectiveScratch.bloom).toBe(true);
    expect(effectiveScratch.ssao).toBe(true);
    expect(effectiveScratch.reflectionMode).toBe('cubemap');
    expect(effectiveScratch.trackMicroBump).toBe(true);
  });

  it('scales HD render target dimensions cleanly in computePresentationFramingInto while preserving aspect and PS1 invariance', () => {
    const scratch = createPresentationFramingScratch();

    // HD widescreen at 0.75x scale: cameraAspect remains exact 16:9 while FBO shrinks to 960x540
    const hdScaled = computePresentationFramingInto(
      scratch,
      1280,
      720,
      'hd',
      320,
      240,
      'widescreen',
      4 / 3,
      0.75,
    );
    expect(hdScaled.cameraAspect).toBeCloseTo(1280 / 720, 6);
    expect(hdScaled.renderTargetWidth).toBe(960);
    expect(hdScaled.renderTargetHeight).toBe(540);
    expect(hdScaled.presentRect).toEqual({ x: 0, y: 0, width: 1280, height: 720 });

    // PS1 mode completely ignores hdRenderScale
    const ps1Framed = computePresentationFramingInto(
      scratch,
      1280,
      720,
      'ps1',
      320,
      240,
      'widescreen',
      4 / 3,
      0.65,
    );
    expect(ps1Framed.renderTargetWidth).toBe(320);
    expect(ps1Framed.renderTargetHeight).toBe(240);
  });

  it('detects software WebGL rasterizers via gl.RENDERER and WEBGL_debug_renderer_info and auto-profiles them to mobile-eco', () => {
    expect(
      isSoftwareWebGlRendererString(
        'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
      ),
    ).toBe(true);
    expect(isSoftwareWebGlRendererString('llvmpipe (LLVM 15.0.7, 256 bits)')).toBe(true);
    expect(
      isSoftwareWebGlRendererString(
        'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)',
      ),
    ).toBe(true);
    expect(isSoftwareWebGlRendererString('Apple Software Renderer')).toBe(true);
    expect(isSoftwareWebGlRendererString('ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11)')).toBe(
      false,
    );
    expect(isSoftwareWebGlRendererString(null)).toBe(false);
    expect(isSoftwareWebGlRendererString('')).toBe(false);

    const desktopWin = {
      devicePixelRatio: 2,
      matchMedia: (q: string) => ({ matches: q === '(pointer: fine)' }),
    };
    const desktopNav = { maxTouchPoints: 0 };

    // Case 1: Masked gl.RENDERER ("WebKit WebGL") with SwiftShader exposed via WEBGL_debug_renderer_info
    const swiftShaderGl = {
      RENDERER: GL_RENDERER,
      MAX_SAMPLES: 0x8d57,
      MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
      getExtension(name: string): unknown {
        if (name === 'EXT_texture_filter_anisotropic') {
          return { TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe, MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff };
        }
        if (name === 'EXT_color_buffer_float') return {};
        if (name === 'WEBGL_debug_renderer_info') return { UNMASKED_RENDERER_WEBGL: 0x9246 };
        return null;
      },
      getParameter(pname: number): unknown {
        if (pname === GL_RENDERER) return 'WebKit WebGL';
        if (pname === 0x9246) {
          return 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';
        }
        if (pname === 0x84ff) return 16;
        if (pname === 0x8d57) return 4;
        if (pname === 0x88ff) return 2048;
        return null;
      },
    };

    const swiftCaps = probeHdHardwareCapabilities({
      gl: swiftShaderGl,
      targetWindow: desktopWin,
      targetNavigator: desktopNav,
    });
    expect(swiftCaps.isMobile).toBe(false);
    expect(swiftCaps.isSoftwareRenderer).toBe(true);

    const swiftAuto = resolveHdQualityConfig(DEFAULT_HD_QUALITY_SETTINGS, swiftCaps);
    expect(swiftAuto.profileId).toBe('mobile-eco');
    expect(swiftAuto.msaaSamples).toBe(0);
    expect(swiftAuto.alphaToCoverage).toBe(false);
    expect(swiftAuto.trackMicroBump).toBe(false);
    expect(swiftAuto.anisotropy).toBe(2);
    expect(swiftAuto.reflectionMode).toBe('gradient');
    expect(swiftAuto.ssao).toBe(false);
    expect(swiftAuto.bloom).toBe(false);
    expect(swiftAuto.hdr).toBe(false);
    expect(swiftAuto.dynamicResolution).toBe(true);
    expect(swiftAuto.effectiveDpr).toBe(MOBILE_ECO_MAX_DPR);

    // Explicit user override/preset still respected even on software rasterizer
    const swiftHigh = resolveHdQualityConfig({ preset: 'high', overrides: {} }, swiftCaps);
    expect(swiftHigh.profileId).toBe('high');
    expect(swiftHigh.msaaSamples).toBe(4);
    expect(swiftHigh.trackMicroBump).toBe(true);

    // Case 2: Direct gl.RENDERER software detection when WEBGL_debug_renderer_info is unavailable
    const llvmpipeGl = {
      RENDERER: GL_RENDERER,
      MAX_SAMPLES: 0x8d57,
      MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
      getExtension(name: string): unknown {
        if (name === 'EXT_texture_filter_anisotropic') {
          return { TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe, MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff };
        }
        if (name === 'EXT_color_buffer_float') return {};
        return null;
      },
      getParameter(pname: number): unknown {
        if (pname === GL_RENDERER) return 'llvmpipe (LLVM 15.0.7, 256 bits)';
        if (pname === 0x84ff) return 16;
        if (pname === 0x8d57) return 4;
        if (pname === 0x88ff) return 2048;
        return null;
      },
    };
    const llvmpipeCaps = probeHdHardwareCapabilities({
      gl: llvmpipeGl,
      targetWindow: desktopWin,
      targetNavigator: desktopNav,
    });
    expect(llvmpipeCaps.isSoftwareRenderer).toBe(true);
    expect(resolveHdQualityConfig(DEFAULT_HD_QUALITY_SETTINGS, llvmpipeCaps).profileId).toBe(
      'mobile-eco',
    );

    // Case 3: Hardware desktop GPU remains classified as 'high'
    const hardwareGl = {
      RENDERER: GL_RENDERER,
      MAX_SAMPLES: 0x8d57,
      MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
      getExtension(name: string): unknown {
        if (name === 'EXT_texture_filter_anisotropic') {
          return { TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe, MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff };
        }
        if (name === 'EXT_color_buffer_float') return {};
        if (name === 'WEBGL_debug_renderer_info') return { UNMASKED_RENDERER_WEBGL: 0x9246 };
        return null;
      },
      getParameter(pname: number): unknown {
        if (pname === GL_RENDERER) return 'WebKit WebGL';
        if (pname === 0x9246) return 'ANGLE (AMD, AMD Radeon RX 7800 XT Direct3D11)';
        if (pname === 0x84ff) return 16;
        if (pname === 0x8d57) return 8;
        if (pname === 0x88ff) return 2048;
        return null;
      },
    };
    const hwCaps = probeHdHardwareCapabilities({
      gl: hardwareGl,
      targetWindow: desktopWin,
      targetNavigator: desktopNav,
    });
    expect(hwCaps.isSoftwareRenderer).toBe(false);
    expect(resolveHdQualityConfig(DEFAULT_HD_QUALITY_SETTINGS, hwCaps).profileId).toBe('high');
  });
});
