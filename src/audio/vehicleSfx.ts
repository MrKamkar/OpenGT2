/**
 * Authentic vehicle SFX playback powered exclusively by decoded GT2 `INST` SPU-ADPCM banks
 * (zero Web Audio oscillators or procedural noise substitutes per ROADMAP §1.1).
 *
 * Continuous loops (`P1` in the 2-program race SFX bank):
 * - Asphalt tyre squeal, off-track gravel/grass rolling, kerb rumble, aerodynamic wind hiss.
 *
 * Cooldown-limited / gated one-shots (`P0` in the 2-program race SFX bank):
 * - Wall collision impacts (light / heavy with cooldown preventing scrape machine-gunning).
 * - Turbo blow-off / shift air burst (strictly gated on `isTurbo === true` and high-RPM upshifts).
 *
 * Individual tone-index assignments are isolated in `DEFAULT_VEHICLE_SFX_TONE_MAP` (@evidence E1)
 * and exposed via `auditionTone()` for live `?debug=1` ear verification.
 */

import {
  int16PcmToFloat32,
  type DecodedInstBank,
  type SerializedInstBank,
  type SerializedInstTone,
} from '../formats/audio';
import type { PhysicsSurfaceType } from '../physics';
import {
  applyLoopPoints,
  buildAudioLoopSpec,
  type AudioBufferLike,
  type LoopableAudioBuffer,
} from './audioBuffer';
import {
  setAudioParamSmooth,
  type AudioNodeLike,
  type EngineAudioContextLike,
  type GainNodeLike,
  type PlaybackAudioBufferSourceLike,
} from './engineAudio';

/** Default smoothing time constant (seconds) for continuous vehicle SFX gains and pitch. */
export const VEHICLE_SFX_SMOOTH_TAU_SECONDS = 0.03;

/** Asymmetric tyre-squeal gain smoothing (seconds) for organic cornering onset and release. */
export const VEHICLE_SFX_TYRE_SQUEAL_ATTACK_TAU_SECONDS = 0.065;
export const VEHICLE_SFX_TYRE_SQUEAL_RELEASE_TAU_SECONDS = 0.11;

/** Snappy kerb attack / moderate release smoothing (seconds) so brief apex touches stay audible. */
export const VEHICLE_SFX_KERB_ATTACK_TAU_SECONDS = 0.012;
export const VEHICLE_SFX_KERB_RELEASE_TAU_SECONDS = 0.04;

/** Subtly detuned playback-rate ratio for the secondary phase-staggered authentic tyre-squeal voice. */
export const VEHICLE_SFX_TYRE_SQUEAL_SECONDARY_PITCH_RATIO = 0.955;

/** Equal-power per-voice gain normalization (`1 / sqrt(2)`) for dual-voice tyre squeal playback. */
export const VEHICLE_SFX_TYRE_SQUEAL_DUAL_VOICE_GAIN_SCALE = Math.SQRT1_2;

/** Default master output gain for vehicle SFX relative to the SFX bus. */
export const VEHICLE_SFX_DEFAULT_OUTPUT_GAIN = 0.92;

/** Minimum wall impact speed delta (m/s) required to trigger a wall impact one-shot. */
export const VEHICLE_SFX_WALL_IMPACT_MIN_SPEED_MPS = 1.5;

/** Wall impact speed delta (m/s) above which the heavier crunch sample is chosen. */
export const VEHICLE_SFX_WALL_IMPACT_HEAVY_SPEED_MPS = 7.0;

/** Minimum interval (seconds) between wall impact one-shots to avoid scrape machine-gunning. */
export const VEHICLE_SFX_WALL_IMPACT_COOLDOWN_SECONDS = 0.18;

/** Minimum interval (seconds) between turbo blow-off one-shots. */
export const VEHICLE_SFX_BLOWOFF_COOLDOWN_SECONDS = 0.3;

/** Maximum concurrent one-shot voices allowed simultaneously to cap audio graph load. */
export const VEHICLE_SFX_MAX_CONCURRENT_ONESHOTS = 8;

/**
 * Configurable tone-index assignment for GT2's 2-program race SFX `INST` bank (@evidence E1).
 * Out-of-range or `null` indices are skipped cleanly without throwing or falling back to synthesis.
 */
export interface VehicleSfxToneMap {
  /** Looping asphalt tyre squeal tone index (default `11`, `P1:T11`). */
  readonly tyreSquealTone: number | null;
  /** Looping crisp gravel / dirt off-track rolling tone index (default `12`, `P1:T12`). */
  readonly gravelRollTone: number | null;
  /** Looping grass / medium off-track rolling tone index (default `16`, `P1:T16`). */
  readonly grassRollTone: number | null;
  /** Looping low-frequency kerb / rumble strip tone index (default `13`, `P1:T13`). */
  readonly kerbRumbleTone: number | null;
  /** Looping high-frequency aerodynamic wind hiss tone index (default `17`, `P1:T17`). */
  readonly windHissTone: number | null;
  /** One-shot light/moderate wall thud tone index (default `5`, `P0:T05`). */
  readonly impactLightTone: number | null;
  /** One-shot heavy wall crunch impact tone index (default `7`, `P0:T07`). */
  readonly impactHeavyTone: number | null;
  /** One-shot turbo blow-off valve air burst tone index (default `4`, `P0:T04`). */
  readonly turboBlowOffTone: number | null;
}

/** Default tone map derived from spectral & structural analysis of GT2's 2-program race SFX bank (@evidence E1). */
export const DEFAULT_VEHICLE_SFX_TONE_MAP: Readonly<VehicleSfxToneMap> = Object.freeze({
  tyreSquealTone: 11,
  gravelRollTone: 12,
  grassRollTone: 16,
  kerbRumbleTone: 13,
  windHissTone: 17,
  impactLightTone: 5,
  impactHeavyTone: 7,
  turboBlowOffTone: 4,
});

export interface VehicleSfxWheelInput {
  readonly grounded: boolean;
  readonly slipRatio: number;
  readonly slipAngleRad: number;
  readonly surfaceType: PhysicsSurfaceType;
  /** Optional vertical contact load (N) used to attenuate unloaded single-wheel squeal spikes. */
  readonly normalForce?: number;
}

export interface VehicleSfxUpdateParams {
  readonly speedMps: number;
  readonly wheels: readonly VehicleSfxWheelInput[];
  readonly paused?: boolean;
}

export interface VehicleSfxShiftParams {
  readonly isTurbo: boolean;
  readonly prevGear: number;
  readonly nextGear: number;
  readonly rpm: number;
  readonly redlineRpm: number;
}

export interface VehicleSfxOptions {
  readonly toneMap?: Partial<VehicleSfxToneMap>;
  readonly outputGain?: number;
  readonly smoothTimeConstantSeconds?: number;
  readonly wallImpactCooldownSeconds?: number;
  readonly blowOffCooldownSeconds?: number;
}

export interface VehicleSfxToneAuditionResult {
  readonly played: boolean;
  readonly toneIndex: number;
  readonly sampleRateHz: number;
  readonly isLoop: boolean;
}

export interface VehicleSfxSnapshot {
  readonly started: boolean;
  readonly paused: boolean;
  readonly disposed: boolean;
  readonly toneCount: number;
  readonly activeLoopChannels: number;
  readonly activeLoopVoices: number;
  readonly activeOneShotCount: number;
  readonly activeNodeCount: number;
  readonly toneMap: VehicleSfxToneMap;
}

interface OneShotSourceLike<TBuffer extends AudioBufferLike>
  extends PlaybackAudioBufferSourceLike<TBuffer> {
  onended?: (() => void) | null;
}

interface PersistentLoopVoice<TBuffer extends AudioBufferLike> {
  readonly toneIndex: number;
  readonly baseVolumeGain: number;
  readonly asset: LoopableAudioBuffer<TBuffer>;
  readonly source: PlaybackAudioBufferSourceLike<TBuffer>;
  readonly gainNode: GainNodeLike;
  readonly startOffsetSeconds: number;
  readonly pitchScale: number;
  readonly gainScale: number;
  readonly attackTauSeconds: number;
  readonly releaseTauSeconds: number;
  lastTargetGain: number;
}

interface ActiveOneShotVoice<TBuffer extends AudioBufferLike> {
  readonly source: OneShotSourceLike<TBuffer>;
  readonly gainNode: GainNodeLike;
}

interface CachedToneAsset<TBuffer extends AudioBufferLike> {
  readonly toneIndex: number;
  readonly volumeGain: number;
  readonly isLoop: boolean;
  readonly pcm: Float32Array;
  readonly asset: LoopableAudioBuffer<TBuffer>;
}

/**
 * Equal-power crossfaded seamless loop extracted purely from an authentic decoded PCM buffer
 * when a short PS1 hardware ADPCM sustain tail (`< 0.45 s`) is preceded by a long continuous
 * recording body (e.g. `INST #1:T11` has `1,270 ms` total screech with only a `272 ms` ADPCM tail).
 *
 * Strictly uses only authentic decoded PCM samples (zero procedural waveforms or noise per §1.1).
 * Returns `null` when the source buffer is already long enough or lacks a long pre-loop body.
 */
export function buildSeamlessSustainLoopPcm(
  pcm: Float32Array,
  sampleRate: number,
  loopStartSample: number,
  loopEndSample: number,
): Float32Array | null {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    return null;
  }
  const currentLoopSamples = loopEndSample - loopStartSample;
  const currentLoopDurationSec = currentLoopSamples / sampleRate;
  if (currentLoopDurationSec >= 0.45 || pcm.length < 4096 || loopStartSample < 2048) {
    return null;
  }

  const bodyEnd = Math.min(pcm.length, loopEndSample);
  // Skip the initial screech onset ramp (~185 ms) and align to 28-sample ADPCM blocks.
  const rawBodyStart = Math.min(Math.floor(sampleRate * 0.185), Math.floor(loopStartSample * 0.35));
  const bodyStart = Math.floor(rawBodyStart / 28) * 28;
  const bodyLen = bodyEnd - bodyStart;
  if (bodyLen <= currentLoopSamples * 2) {
    return null;
  }

  // Fold ~120 ms of authentic pre-sustain body into the tail via equal-power cosine/sine crossfade
  // so the end of the loop flows sample-continuously back into sample 0 with zero click.
  const xfade = Math.min(Math.floor(sampleRate * 0.12), Math.floor(bodyLen * 0.25));
  const outLen = bodyLen - xfade;
  if (xfade < 64 || outLen <= currentLoopSamples) {
    return null;
  }

  const out = new Float32Array(outLen);
  out.set(pcm.subarray(bodyStart + xfade, bodyEnd));
  const tailStart = outLen - xfade;
  for (let i = 0; i < xfade; i += 1) {
    const t = (i + 1) / (xfade + 1);
    const wOut = Math.cos(t * Math.PI * 0.5);
    const wIn = Math.sin(t * Math.PI * 0.5);
    out[tailStart + i] = (out[tailStart + i] ?? 0) * wOut + (pcm[bodyStart + i] ?? 0) * wIn;
  }
  return out;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

function isSerializedInstBank(
  bank: DecodedInstBank | SerializedInstBank,
): bank is SerializedInstBank {
  const first = bank.tones[0];
  if (first === undefined) {
    return true;
  }
  return 'pcm' in first;
}

export function serializeDecodedInstBank(decoded: DecodedInstBank): SerializedInstBank {
  const tones: SerializedInstTone[] = decoded.tones.map((t) => ({
    tone: t.tone,
    pcm: int16PcmToFloat32(t.decoded.samples),
    sampleRate: t.tone.nativeSampleRateHz,
    loop: t.decoded.loop,
  }));
  return {
    bank: decoded.bank,
    tones,
  };
}

function computeSubLinearSurfaceWeight(activeWheels: number, wheelCount: number): number {
  if (activeWheels <= 0) {
    return 0;
  }
  const frac = clamp01(activeWheels / Math.max(1, wheelCount));
  // Sub-linear wheel count curve so 1-2 wheel apex kerb touches or 2-wheel off-track drops are
  // immediately audible (`1w -> 0.68`, `2w -> 0.81`, `3w -> 0.91`, `4w -> 1.00`).
  return 0.36 + 0.64 * Math.sqrt(frac);
}

/**
 * Pure helper computing continuous vehicle SFX channel targets (`0..1` gain + playbackRate)
 * from grounded wheel slip, surface codes, and vehicle speed.
 */
export function computeVehicleSfxChannelTargets(params: VehicleSfxUpdateParams): {
  readonly tyreSquealGain: number;
  readonly tyreSquealPitch: number;
  readonly gravelGain: number;
  readonly gravelPitch: number;
  readonly grassGain: number;
  readonly grassPitch: number;
  readonly kerbGain: number;
  readonly kerbPitch: number;
  readonly windGain: number;
  readonly windPitch: number;
} {
  const speedMps = Number.isFinite(params.speedMps) ? Math.abs(params.speedMps) : 0;
  const speedNorm = clamp01(speedMps / 25);
  const surfaceSpeedNorm = clamp01(speedMps / 22);

  let asphaltSlipPeak = 0;
  let gravelWheels = 0;
  let gravelSlipPeak = 0;
  let grassWheels = 0;
  let grassSlipPeak = 0;
  let kerbWheels = 0;
  const wheelCount = Math.max(1, params.wheels.length);

  let normalForceSum = 0;
  let normalForceCount = 0;
  for (const w of params.wheels) {
    if (w.grounded && w.normalForce !== undefined && Number.isFinite(w.normalForce) && w.normalForce > 0) {
      normalForceSum += w.normalForce;
      normalForceCount += 1;
    }
  }
  const avgGroundedNormalForce =
    normalForceCount > 0 ? Math.max(1200, normalForceSum / normalForceCount) : 0;

  for (const w of params.wheels) {
    if (!w.grounded) {
      continue;
    }
    const slipRatioMag = Number.isFinite(w.slipRatio) ? Math.abs(w.slipRatio) : 0;
    const slipAngleDeg = Number.isFinite(w.slipAngleRad)
      ? Math.abs(w.slipAngleRad) * (180 / Math.PI)
      : 0;
    // Gate squeal past normal peak traction (longitudinal > 0.28, lateral > 7.8 deg) so straight
    // acceleration and mild steering stay silent while limit cornering and drifts sound expressive.
    const longIntensity = clamp01((slipRatioMag - 0.28) / 0.32);
    const latIntensity = clamp01((slipAngleDeg - 7.8) / 8.2);
    const loadWeight =
      w.normalForce !== undefined && Number.isFinite(w.normalForce) && avgGroundedNormalForce > 0
        ? clamp01(w.normalForce / (avgGroundedNormalForce * 0.75))
        : 1.0;
    const combinedSlip = Math.max(longIntensity, latIntensity) * loadWeight;

    if (w.surfaceType === 'asphalt') {
      asphaltSlipPeak = Math.max(asphaltSlipPeak, combinedSlip);
    } else if (w.surfaceType === 'gravel') {
      gravelWheels += 1;
      gravelSlipPeak = Math.max(gravelSlipPeak, combinedSlip);
    } else if (w.surfaceType === 'grass') {
      grassWheels += 1;
      grassSlipPeak = Math.max(grassSlipPeak, combinedSlip);
    } else if (w.surfaceType === 'kerb') {
      kerbWheels += 1;
      asphaltSlipPeak = Math.max(asphaltSlipPeak, combinedSlip * 0.7);
    }
  }

  const speedGate = clamp01((speedMps - 1.5) / 3.5);
  const shapedSlip = asphaltSlipPeak > 0 ? Math.pow(asphaltSlipPeak, 1.25) : 0;
  const tyreSquealGain = clamp01(shapedSlip * speedGate) * 0.6;
  // Couple pitch to both road speed and slip intensity so cornering squeal breathes organically.
  const tyreSquealPitch = 0.86 + speedNorm * 0.14 + asphaltSlipPeak * 0.22;

  const offTrackSpeedFactor = speedGate * (0.35 + 0.65 * surfaceSpeedNorm);
  const gravelBaseWeight = computeSubLinearSurfaceWeight(gravelWheels, wheelCount);
  const gravelGain =
    clamp01(gravelBaseWeight * (1 + gravelSlipPeak * 0.25) * offTrackSpeedFactor) * 0.58;
  const gravelPitch = 0.82 + surfaceSpeedNorm * 0.42;

  const grassBaseWeight = computeSubLinearSurfaceWeight(grassWheels, wheelCount);
  const grassGain =
    clamp01(grassBaseWeight * (1 + grassSlipPeak * 0.2) * offTrackSpeedFactor) * 0.58;
  const grassPitch = 0.84 + surfaceSpeedNorm * 0.34;

  const kerbBaseWeight = computeSubLinearSurfaceWeight(kerbWheels, wheelCount);
  const kerbSpeedFactor = speedGate * (0.45 + 0.55 * surfaceSpeedNorm);
  const kerbGain = clamp01(kerbBaseWeight * kerbSpeedFactor) * 0.78;
  const kerbPitch = 0.8 + clamp01(speedMps / 45) * 0.7;

  // Aerodynamic wind becomes audible above ~80 km/h (22 m/s) up to ~270 km/h (75 m/s).
  const windNorm = clamp01((speedMps - 22) / 53);
  const windGain = windNorm * windNorm * 0.3;
  const windPitch = 0.85 + windNorm * 0.3;

  return {
    tyreSquealGain,
    tyreSquealPitch,
    gravelGain,
    gravelPitch,
    grassGain,
    grassPitch,
    kerbGain,
    kerbPitch,
    windGain,
    windPitch,
  };
}

/**
 * Web Audio playback engine for authentic `GT2.VOL` vehicle SFX (`M11.5`).
 */
export class VehicleSfx<TBuffer extends AudioBufferLike = AudioBufferLike> {
  private readonly context: EngineAudioContextLike<TBuffer>;
  private readonly outputGainNode: GainNodeLike;
  private readonly toneAssets: readonly (CachedToneAsset<TBuffer> | null)[];
  private readonly toneMap: VehicleSfxToneMap;
  private readonly outputGain: number;
  private readonly smoothTau: number;
  private readonly wallImpactCooldown: number;
  private readonly blowOffCooldown: number;

  private readonly tyreSquealVoices: readonly PersistentLoopVoice<TBuffer>[];
  private readonly gravelLoop: PersistentLoopVoice<TBuffer> | null;
  private readonly grassLoop: PersistentLoopVoice<TBuffer> | null;
  private readonly kerbLoop: PersistentLoopVoice<TBuffer> | null;
  private readonly windLoop: PersistentLoopVoice<TBuffer> | null;
  private readonly persistentLoops: readonly PersistentLoopVoice<TBuffer>[];
  private readonly activeLoopChannelCount: number;
  private readonly activeOneShots = new Set<ActiveOneShotVoice<TBuffer>>();

  private started = false;
  private paused = false;
  private disposed = false;
  private lastWallImpactTime = -Infinity;
  private lastBlowOffTime = -Infinity;

  public constructor(
    context: EngineAudioContextLike<TBuffer>,
    destination: AudioNodeLike,
    instBank: DecodedInstBank | SerializedInstBank,
    options: VehicleSfxOptions = {},
  ) {
    this.context = context;
    this.toneMap = {
      ...DEFAULT_VEHICLE_SFX_TONE_MAP,
      ...options.toneMap,
    };
    this.outputGain = options.outputGain ?? VEHICLE_SFX_DEFAULT_OUTPUT_GAIN;
    this.smoothTau = options.smoothTimeConstantSeconds ?? VEHICLE_SFX_SMOOTH_TAU_SECONDS;
    this.wallImpactCooldown =
      options.wallImpactCooldownSeconds ?? VEHICLE_SFX_WALL_IMPACT_COOLDOWN_SECONDS;
    this.blowOffCooldown =
      options.blowOffCooldownSeconds ?? VEHICLE_SFX_BLOWOFF_COOLDOWN_SECONDS;

    this.outputGainNode = context.createGain();
    this.outputGainNode.gain.value = this.outputGain;
    this.outputGainNode.connect(destination);

    const serialized = isSerializedInstBank(instBank)
      ? instBank
      : serializeDecodedInstBank(instBank);

    const assets: (CachedToneAsset<TBuffer> | null)[] = [];
    for (const item of serialized.tones) {
      if (item.pcm.length === 0 || !Number.isFinite(item.sampleRate) || item.sampleRate <= 0) {
        assets.push(null);
        continue;
      }
      const loopSpec = buildAudioLoopSpec(item.loop, item.pcm.length, item.sampleRate);
      const buffer = context.createBuffer(1, item.pcm.length, item.sampleRate);
      buffer.getChannelData(0).set(item.pcm);
      assets.push({
        toneIndex: item.tone.index,
        volumeGain: item.tone.volumeGain,
        isLoop: loopSpec.loop,
        pcm: item.pcm,
        asset: {
          buffer,
          sampleRate: item.sampleRate,
          sampleCount: item.pcm.length,
          loopSpec,
        },
      });
    }
    this.toneAssets = assets;

    this.tyreSquealVoices = this.createTyreSquealDualVoices(this.toneMap.tyreSquealTone);
    this.gravelLoop = this.createPersistentLoop(this.toneMap.gravelRollTone);
    this.grassLoop = this.createPersistentLoop(this.toneMap.grassRollTone);
    this.kerbLoop = this.createPersistentLoop(this.toneMap.kerbRumbleTone, {
      attackTauSeconds: VEHICLE_SFX_KERB_ATTACK_TAU_SECONDS,
      releaseTauSeconds: VEHICLE_SFX_KERB_RELEASE_TAU_SECONDS,
    });
    this.windLoop = this.createPersistentLoop(this.toneMap.windHissTone);

    const loops: PersistentLoopVoice<TBuffer>[] = [...this.tyreSquealVoices];
    let channels = this.tyreSquealVoices.length > 0 ? 1 : 0;
    for (const candidate of [
      this.gravelLoop,
      this.grassLoop,
      this.kerbLoop,
      this.windLoop,
    ]) {
      if (candidate !== null) {
        loops.push(candidate);
        channels += 1;
      }
    }
    this.persistentLoops = loops;
    this.activeLoopChannelCount = channels;
  }

  /**
   * Starts all persistent vehicle SFX loops cleanly at their settled/staggered loop start offsets. Idempotent.
   */
  public start(): void {
    if (this.disposed || this.started) {
      return;
    }
    this.started = true;
    for (const loopVoice of this.persistentLoops) {
      loopVoice.source.start(0, loopVoice.startOffsetSeconds);
    }
  }

  /**
   * Updates continuous vehicle SFX channels (tyre squeal, off-track gravel/grass, kerb rumble,
   * and aerodynamic wind) from live physics telemetry.
   */
  public update(params: VehicleSfxUpdateParams): void {
    if (this.disposed) {
      return;
    }
    if (!this.started) {
      this.start();
    }

    const now = this.context.currentTime;
    const isPaused = params.paused === true;
    this.paused = isPaused;

    setAudioParamSmooth(
      this.outputGainNode.gain,
      isPaused ? 0 : this.outputGain,
      now,
      this.smoothTau,
    );

    if (isPaused) {
      return;
    }

    const targets = computeVehicleSfxChannelTargets(params);
    for (const squealVoice of this.tyreSquealVoices) {
      this.applyLoopTarget(squealVoice, targets.tyreSquealGain, targets.tyreSquealPitch, now);
    }
    this.applyLoopTarget(this.gravelLoop, targets.gravelGain, targets.gravelPitch, now);
    this.applyLoopTarget(this.grassLoop, targets.grassGain, targets.grassPitch, now);
    this.applyLoopTarget(this.kerbLoop, targets.kerbGain, targets.kerbPitch, now);
    this.applyLoopTarget(this.windLoop, targets.windGain, targets.windPitch, now);
  }

  /**
   * Triggers a cooldown-limited authentic wall impact one-shot scaled by collision delta-v (m/s).
   * Returns `true` when an impact sound was actually triggered.
   */
  public triggerWallImpact(impactSpeedMps: number): boolean {
    if (this.disposed || this.paused) {
      return false;
    }
    const speed = Number.isFinite(impactSpeedMps) ? Math.abs(impactSpeedMps) : 0;
    if (speed < VEHICLE_SFX_WALL_IMPACT_MIN_SPEED_MPS) {
      return false;
    }
    const now = this.context.currentTime;
    if (now - this.lastWallImpactTime < this.wallImpactCooldown) {
      return false;
    }

    const toneIndex =
      speed >= VEHICLE_SFX_WALL_IMPACT_HEAVY_SPEED_MPS
        ? (this.toneMap.impactHeavyTone ?? this.toneMap.impactLightTone)
        : (this.toneMap.impactLightTone ?? this.toneMap.impactHeavyTone);
    if (toneIndex === null) {
      return false;
    }

    const intensity = clamp01((speed - VEHICLE_SFX_WALL_IMPACT_MIN_SPEED_MPS) / 14.0);
    const gain = 0.22 + intensity * 0.65;
    const rate = 0.92 + intensity * 0.16;

    const played = this.playOneShotTone(toneIndex, gain, rate);
    if (played) {
      this.lastWallImpactTime = now;
    }
    return played;
  }

  /**
   * Triggers a turbo blow-off valve air burst on high-RPM upshifts strictly for turbocharged cars.
   * Returns `true` when a blow-off sample was triggered.
   */
  public triggerGearShift(params: VehicleSfxShiftParams): boolean {
    if (this.disposed || this.paused) {
      return false;
    }
    if (!params.isTurbo || params.prevGear < 1 || params.nextGear <= params.prevGear) {
      return false;
    }
    const redline = Number.isFinite(params.redlineRpm) && params.redlineRpm > 0 ? params.redlineRpm : 7000;
    const rpmFraction = Number.isFinite(params.rpm) ? params.rpm / redline : 0;
    if (rpmFraction < 0.55) {
      return false;
    }

    const now = this.context.currentTime;
    if (now - this.lastBlowOffTime < this.blowOffCooldown) {
      return false;
    }

    const toneIndex = this.toneMap.turboBlowOffTone;
    if (toneIndex === null) {
      return false;
    }

    const intensity = clamp01((rpmFraction - 0.55) / 0.45);
    const gain = 0.22 + intensity * 0.33;
    const rate = 0.95 + intensity * 0.15;

    const played = this.playOneShotTone(toneIndex, gain, rate);
    if (played) {
      this.lastBlowOffTime = now;
    }
    return played;
  }

  /**
   * `?debug=1` ear-verification helper: triggers any tone index `0..toneCount-1` from the loaded
   * `INST` bank once (capping looping tones at `maxDurationSeconds` so they never leak).
   */
  public auditionTone(
    toneIndex: number,
    options: { readonly gain?: number; readonly playbackRate?: number; readonly maxDurationSeconds?: number } = {},
  ): VehicleSfxToneAuditionResult {
    const cached = this.getCachedTone(toneIndex);
    if (this.disposed || cached === null) {
      return { played: false, toneIndex, sampleRateHz: 0, isLoop: false };
    }
    const maxDur = cached.isLoop ? (options.maxDurationSeconds ?? 1.2) : undefined;
    const played = this.playOneShotTone(
      toneIndex,
      options.gain ?? 0.65,
      options.playbackRate ?? 1.0,
      maxDur,
    );
    return {
      played,
      toneIndex,
      sampleRateHz: cached.asset.sampleRate,
      isLoop: cached.isLoop,
    };
  }

  /**
   * Smoothly silences all continuous SFX channels (used on pause or hidden tab).
   */
  public silence(): void {
    if (this.disposed) {
      return;
    }
    this.paused = true;
    setAudioParamSmooth(this.outputGainNode.gain, 0, this.context.currentTime, 0.015);
  }

  /**
   * Returns total live Web Audio nodes currently owned by this instance (`0` after `dispose()`).
   */
  public getActiveNodeCount(): number {
    if (this.disposed) {
      return 0;
    }
    return 1 + this.persistentLoops.length * 2 + this.activeOneShots.size * 2;
  }

  public getSnapshot(): VehicleSfxSnapshot {
    return {
      started: this.started,
      paused: this.paused,
      disposed: this.disposed,
      toneCount: this.toneAssets.length,
      activeLoopChannels: this.activeLoopChannelCount,
      activeLoopVoices: this.persistentLoops.length,
      activeOneShotCount: this.activeOneShots.size,
      activeNodeCount: this.getActiveNodeCount(),
      toneMap: { ...this.toneMap },
    };
  }

  /**
   * Stops and disconnects all persistent loops and active one-shot voices. Idempotent.
   */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    for (const loopVoice of this.persistentLoops) {
      if (this.started) {
        try {
          loopVoice.source.stop();
        } catch {
          // Ignore stop errors on already-stopped sources.
        }
      }
      try {
        loopVoice.source.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      try {
        loopVoice.gainNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }

    for (const oneShot of [...this.activeOneShots]) {
      this.releaseOneShot(oneShot, true);
    }

    try {
      this.outputGainNode.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
  }

  private getCachedTone(toneIndex: number | null): CachedToneAsset<TBuffer> | null {
    if (toneIndex === null || !Number.isInteger(toneIndex) || toneIndex < 0) {
      return null;
    }
    return this.toneAssets[toneIndex] ?? null;
  }

  private createPersistentLoop(
    toneIndex: number | null,
    options: {
      readonly assetOverride?: LoopableAudioBuffer<TBuffer>;
      readonly startOffsetSeconds?: number;
      readonly pitchScale?: number;
      readonly gainScale?: number;
      readonly attackTauSeconds?: number;
      readonly releaseTauSeconds?: number;
    } = {},
  ): PersistentLoopVoice<TBuffer> | null {
    const cached = this.getCachedTone(toneIndex);
    if (cached === null || !cached.isLoop) {
      return null;
    }
    const asset = options.assetOverride ?? cached.asset;
    const source = this.context.createBufferSource();
    applyLoopPoints(source, asset);
    source.playbackRate.value = options.pitchScale ?? 1;

    const gainNode = this.context.createGain();
    gainNode.gain.value = 0;

    source.connect(gainNode);
    gainNode.connect(this.outputGainNode);

    const defaultStart = asset.loopSpec.loop ? asset.loopSpec.loopStartSeconds : 0;

    return {
      toneIndex: cached.toneIndex,
      baseVolumeGain: cached.volumeGain,
      asset,
      source,
      gainNode,
      startOffsetSeconds: options.startOffsetSeconds ?? defaultStart,
      pitchScale: options.pitchScale ?? 1,
      gainScale: options.gainScale ?? 1,
      attackTauSeconds: options.attackTauSeconds ?? this.smoothTau,
      releaseTauSeconds: options.releaseTauSeconds ?? this.smoothTau,
      lastTargetGain: 0,
    };
  }

  /**
   * Creates two equal-power, phase-staggered (`50%` offset), subtly detuned voices of the same
   * authentic `T11` ADPCM tyre-squeal buffer (extended seamlessly across `T11`'s full continuous
   * screech body when available) to eliminate PS1 short-loop cyclic buzzing with zero synthesis (§1.1).
   */
  private createTyreSquealDualVoices(toneIndex: number | null): readonly PersistentLoopVoice<TBuffer>[] {
    const cached = this.getCachedTone(toneIndex);
    if (cached === null || !cached.isLoop) {
      return [];
    }

    let loopAsset: LoopableAudioBuffer<TBuffer> = cached.asset;
    const extendedPcm = buildSeamlessSustainLoopPcm(
      cached.pcm,
      cached.asset.sampleRate,
      cached.asset.loopSpec.loopStartSample,
      cached.asset.loopSpec.loopEndSample,
    );
    if (extendedPcm !== null) {
      const rate = cached.asset.sampleRate;
      const extBuffer = this.context.createBuffer(1, extendedPcm.length, rate);
      extBuffer.getChannelData(0).set(extendedPcm);
      loopAsset = {
        buffer: extBuffer,
        sampleRate: rate,
        sampleCount: extendedPcm.length,
        loopSpec: {
          loop: true,
          loopStartSample: 0,
          loopEndSample: extendedPcm.length,
          loopStartSeconds: 0,
          loopEndSeconds: extendedPcm.length / rate,
        },
      };
    }

    const loopStartSec = loopAsset.loopSpec.loopStartSeconds;
    const loopDurationSec = Math.max(0, loopAsset.loopSpec.loopEndSeconds - loopStartSec);
    const halfOffsetSec = loopStartSec + loopDurationSec * 0.5;

    const primary = this.createPersistentLoop(toneIndex, {
      assetOverride: loopAsset,
      startOffsetSeconds: loopStartSec,
      pitchScale: 1.0,
      gainScale: VEHICLE_SFX_TYRE_SQUEAL_DUAL_VOICE_GAIN_SCALE,
      attackTauSeconds: VEHICLE_SFX_TYRE_SQUEAL_ATTACK_TAU_SECONDS,
      releaseTauSeconds: VEHICLE_SFX_TYRE_SQUEAL_RELEASE_TAU_SECONDS,
    });
    const secondary = this.createPersistentLoop(toneIndex, {
      assetOverride: loopAsset,
      startOffsetSeconds: halfOffsetSec,
      pitchScale: VEHICLE_SFX_TYRE_SQUEAL_SECONDARY_PITCH_RATIO,
      gainScale: VEHICLE_SFX_TYRE_SQUEAL_DUAL_VOICE_GAIN_SCALE,
      attackTauSeconds: VEHICLE_SFX_TYRE_SQUEAL_ATTACK_TAU_SECONDS,
      releaseTauSeconds: VEHICLE_SFX_TYRE_SQUEAL_RELEASE_TAU_SECONDS,
    });

    const out: PersistentLoopVoice<TBuffer>[] = [];
    if (primary !== null) {
      out.push(primary);
    }
    if (secondary !== null) {
      out.push(secondary);
    }
    return out;
  }

  private applyLoopTarget(
    loopVoice: PersistentLoopVoice<TBuffer> | null,
    gain: number,
    playbackRate: number,
    now: number,
  ): void {
    if (loopVoice === null) {
      return;
    }
    const scaledGain = clamp01(gain) * Math.max(0.25, loopVoice.baseVolumeGain) * loopVoice.gainScale;
    const gainTau =
      scaledGain >= loopVoice.lastTargetGain
        ? loopVoice.attackTauSeconds
        : loopVoice.releaseTauSeconds;
    loopVoice.lastTargetGain = scaledGain;
    const rawRate = Number.isFinite(playbackRate) ? playbackRate * loopVoice.pitchScale : loopVoice.pitchScale;
    const safeRate = Math.min(2.5, Math.max(0.35, rawRate));
    setAudioParamSmooth(loopVoice.gainNode.gain, scaledGain, now, gainTau);
    setAudioParamSmooth(loopVoice.source.playbackRate, safeRate, now, this.smoothTau);
  }

  private playOneShotTone(
    toneIndex: number,
    gain: number,
    playbackRate: number,
    maxDurationSeconds?: number,
  ): boolean {
    const cached = this.getCachedTone(toneIndex);
    if (cached === null) {
      return false;
    }

    // Evict oldest active one-shot if voice cap is reached.
    if (this.activeOneShots.size >= VEHICLE_SFX_MAX_CONCURRENT_ONESHOTS) {
      const oldest = this.activeOneShots.values().next().value;
      if (oldest !== undefined) {
        this.releaseOneShot(oldest, true);
      }
    }

    const source = this.context.createBufferSource() as OneShotSourceLike<TBuffer>;
    source.buffer = cached.asset.buffer;
    source.loop = cached.isLoop && maxDurationSeconds !== undefined;
    if (source.loop) {
      source.loopStart = cached.asset.loopSpec.loopStartSeconds;
      source.loopEnd = cached.asset.loopSpec.loopEndSeconds;
    }
    const safeRate = Number.isFinite(playbackRate) ? Math.min(2.5, Math.max(0.4, playbackRate)) : 1;
    source.playbackRate.value = safeRate;

    const gainNode = this.context.createGain();
    gainNode.gain.value = clamp01(gain) * Math.max(0.25, cached.volumeGain);

    source.connect(gainNode);
    gainNode.connect(this.outputGainNode);

    const record: ActiveOneShotVoice<TBuffer> = { source, gainNode };
    this.activeOneShots.add(record);
    source.onended = () => {
      this.releaseOneShot(record, false);
    };

    const startOffset = cached.isLoop ? cached.asset.loopSpec.loopStartSeconds : 0;
    if (maxDurationSeconds !== undefined) {
      source.start(0, startOffset, maxDurationSeconds);
    } else {
      source.start(0, startOffset);
    }
    return true;
  }

  private releaseOneShot(record: ActiveOneShotVoice<TBuffer>, stopSource: boolean): void {
    if (!this.activeOneShots.delete(record)) {
      return;
    }
    record.source.onended = null;
    if (stopSource) {
      try {
        record.source.stop();
      } catch {
        // Ignore stop errors if already ended.
      }
    }
    try {
      record.source.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    try {
      record.gainNode.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
  }
}
