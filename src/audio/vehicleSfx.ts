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

/** Default master output gain for vehicle SFX relative to the SFX bus. */
export const VEHICLE_SFX_DEFAULT_OUTPUT_GAIN = 0.7;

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
  /** Looping coarse gravel / dirt off-track rolling tone index (default `14`, `P1:T14`). */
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
  gravelRollTone: 14,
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
}

interface ActiveOneShotVoice<TBuffer extends AudioBufferLike> {
  readonly source: OneShotSourceLike<TBuffer>;
  readonly gainNode: GainNodeLike;
}

interface CachedToneAsset<TBuffer extends AudioBufferLike> {
  readonly toneIndex: number;
  readonly volumeGain: number;
  readonly isLoop: boolean;
  readonly asset: LoopableAudioBuffer<TBuffer>;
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

  let asphaltSlipPeak = 0;
  let gravelWeight = 0;
  let grassWeight = 0;
  let kerbWeight = 0;
  const wheelCount = Math.max(1, params.wheels.length);

  for (const w of params.wheels) {
    if (!w.grounded) {
      continue;
    }
    const slipRatioMag = Number.isFinite(w.slipRatio) ? Math.abs(w.slipRatio) : 0;
    const slipAngleDeg = Number.isFinite(w.slipAngleRad)
      ? Math.abs(w.slipAngleRad) * (180 / Math.PI)
      : 0;
    // Normalize longitudinal slip (starts squealing > 0.14) and lateral slip angle (> 6.5 deg).
    const longIntensity = clamp01((slipRatioMag - 0.14) / 0.45);
    const latIntensity = clamp01((slipAngleDeg - 6.5) / 14.0);
    const combinedSlip = Math.max(longIntensity, latIntensity);

    if (w.surfaceType === 'asphalt') {
      asphaltSlipPeak = Math.max(asphaltSlipPeak, combinedSlip);
    } else if (w.surfaceType === 'gravel') {
      gravelWeight += (1 + combinedSlip * 0.6) / wheelCount;
    } else if (w.surfaceType === 'grass') {
      grassWeight += (1 + combinedSlip * 0.5) / wheelCount;
    } else if (w.surfaceType === 'kerb') {
      kerbWeight += 1 / wheelCount;
      asphaltSlipPeak = Math.max(asphaltSlipPeak, combinedSlip * 0.7);
    }
  }

  const speedGate = clamp01((speedMps - 1.5) / 3.5);
  const tyreSquealGain = clamp01(asphaltSlipPeak * speedGate) * 0.65;
  const tyreSquealPitch = 0.92 + asphaltSlipPeak * 0.24;

  const gravelGain = clamp01(gravelWeight * speedNorm) * 0.6;
  const gravelPitch = 0.8 + speedNorm * 0.45;

  const grassGain = clamp01(grassWeight * speedNorm) * 0.5;
  const grassPitch = 0.82 + speedNorm * 0.35;

  const kerbGain = clamp01(kerbWeight * speedGate * (0.35 + 0.65 * speedNorm)) * 0.55;
  const kerbPitch = 0.75 + clamp01(speedMps / 45) * 0.65;

  // Aerodynamic wind becomes audible above ~80 km/h (22 m/s) up to ~270 km/h (75 m/s).
  const windNorm = clamp01((speedMps - 22) / 53);
  const windGain = windNorm * windNorm * 0.32;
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

  private readonly tyreSquealLoop: PersistentLoopVoice<TBuffer> | null;
  private readonly gravelLoop: PersistentLoopVoice<TBuffer> | null;
  private readonly grassLoop: PersistentLoopVoice<TBuffer> | null;
  private readonly kerbLoop: PersistentLoopVoice<TBuffer> | null;
  private readonly windLoop: PersistentLoopVoice<TBuffer> | null;
  private readonly persistentLoops: readonly PersistentLoopVoice<TBuffer>[];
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
        asset: {
          buffer,
          sampleRate: item.sampleRate,
          sampleCount: item.pcm.length,
          loopSpec,
        },
      });
    }
    this.toneAssets = assets;

    this.tyreSquealLoop = this.createPersistentLoop(this.toneMap.tyreSquealTone);
    this.gravelLoop = this.createPersistentLoop(this.toneMap.gravelRollTone);
    this.grassLoop = this.createPersistentLoop(this.toneMap.grassRollTone);
    this.kerbLoop = this.createPersistentLoop(this.toneMap.kerbRumbleTone);
    this.windLoop = this.createPersistentLoop(this.toneMap.windHissTone);

    const loops: PersistentLoopVoice<TBuffer>[] = [];
    for (const candidate of [
      this.tyreSquealLoop,
      this.gravelLoop,
      this.grassLoop,
      this.kerbLoop,
      this.windLoop,
    ]) {
      if (candidate !== null) {
        loops.push(candidate);
      }
    }
    this.persistentLoops = loops;
  }

  /**
   * Starts all persistent vehicle SFX loops cleanly at their settled loop start offsets. Idempotent.
   */
  public start(): void {
    if (this.disposed || this.started) {
      return;
    }
    this.started = true;
    for (const loopVoice of this.persistentLoops) {
      const startOffset = loopVoice.asset.loopSpec.loop
        ? loopVoice.asset.loopSpec.loopStartSeconds
        : 0;
      loopVoice.source.start(0, startOffset);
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
    this.applyLoopTarget(this.tyreSquealLoop, targets.tyreSquealGain, targets.tyreSquealPitch, now);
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
      activeLoopChannels: this.persistentLoops.length,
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

  private createPersistentLoop(toneIndex: number | null): PersistentLoopVoice<TBuffer> | null {
    const cached = this.getCachedTone(toneIndex);
    if (cached === null || !cached.isLoop) {
      return null;
    }
    const source = this.context.createBufferSource();
    applyLoopPoints(source, cached.asset);
    source.playbackRate.value = 1;

    const gainNode = this.context.createGain();
    gainNode.gain.value = 0;

    source.connect(gainNode);
    gainNode.connect(this.outputGainNode);

    return {
      toneIndex: cached.toneIndex,
      baseVolumeGain: cached.volumeGain,
      asset: cached.asset,
      source,
      gainNode,
    };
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
    const scaledGain = clamp01(gain) * Math.max(0.25, loopVoice.baseVolumeGain);
    const safeRate = Number.isFinite(playbackRate) ? Math.min(2.5, Math.max(0.35, playbackRate)) : 1;
    setAudioParamSmooth(loopVoice.gainNode.gain, scaledGain, now, this.smoothTau);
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
