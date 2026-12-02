/**
 * Multi-layer Web Audio engine synthesizer driven by decoded GT2 `ENGN` (`engine/*.es`) banks.
 *
 * Plays up to two synchronized layers:
 * - **Base layer** (`engine/<5-digit>.es`): brighter mechanical / intake / off-throttle sound.
 * - **Exhaust layer** (`engine/<5-digit>_{n|t}{0..3}.es`, optional): deeper on-throttle exhaust.
 *
 * Uses structural Web Audio interfaces so unit tests run deterministically in headless Node while
 * remaining 100% assignable to native `AudioContext`, `GainNode`, and `AudioBufferSourceNode`.
 */

import {
  ENGN_DEFAULT_MAX_PLAYBACK_RATE,
  ENGN_DEFAULT_MIN_PLAYBACK_RATE,
  ENGN_DEFAULT_MIN_RPM_FLOOR,
  computeEngnLayerMix,
  int16PcmToFloat32,
  type DecodedEngnBank,
  type EngnSampleEntry,
  type SerializedEngnBank,
  type SerializedEngnSample,
} from '../formats/audio';
import {
  applyLoopPoints,
  buildAudioLoopSpec,
  type AudioBufferFactory,
  type AudioBufferLike,
  type AudioBufferSourceLike,
  type LoopableAudioBuffer,
} from './audioBuffer';

/** Default exponential smoothing time constant (seconds) for engine pitch & gain updates. */
export const ENGINE_AUDIO_SMOOTH_TAU_SECONDS = 0.02;

/** Default master output gain applied to the combined engine layers to leave clean headroom for vehicle SFX. */
export const ENGINE_AUDIO_DEFAULT_OUTPUT_GAIN = 0.42;

/** Minimal structural subset of Web Audio `AudioParam`. */
export interface AudioParamLike {
  value: number;
  setValueAtTime?(value: number, startTime: number): unknown;
  setTargetAtTime?(target: number, startTime: number, timeConstant: number): unknown;
  cancelScheduledValues?(cancelTime: number): unknown;
}

/** Minimal structural subset of Web Audio `AudioNode`. */
export interface AudioNodeLike {
  connect(destination: AudioNodeLike): unknown;
  disconnect(): void;
}

/** Minimal structural subset of Web Audio `GainNode`. */
export interface GainNodeLike extends AudioNodeLike {
  readonly gain: AudioParamLike;
}

/** Minimal structural subset of Web Audio `AudioBufferSourceNode` with playback control. */
export interface PlaybackAudioBufferSourceLike<TBuffer extends AudioBufferLike = AudioBufferLike>
  extends AudioBufferSourceLike<TBuffer>,
    AudioNodeLike {
  readonly playbackRate: AudioParamLike;
  start(when?: number, offset?: number, duration?: number): void;
  stop(when?: number): void;
}

/** Minimal structural subset of `AudioContext` required to instantiate looping engine voices. */
export interface EngineAudioContextLike<TBuffer extends AudioBufferLike = AudioBufferLike>
  extends AudioBufferFactory<TBuffer> {
  readonly currentTime: number;
  createBufferSource(): PlaybackAudioBufferSourceLike<TBuffer>;
  createGain(): GainNodeLike;
}

export interface EngineAudioUpdateParams {
  readonly rpm: number;
  /** Normalized throttle pedal position in `[0, 1]`. */
  readonly throttle: number;
  /** When `true`, smoothly silences the engine output without tearing down nodes. */
  readonly paused?: boolean;
}

export interface EngineAudioOptions {
  readonly minRpmFloor?: number;
  readonly minPlaybackRate?: number;
  readonly maxPlaybackRate?: number;
  readonly outputGain?: number;
  readonly smoothTimeConstantSeconds?: number;
}

export interface EngineThrottleBalance {
  readonly baseScale: number;
  readonly exhaustScale: number;
}

export interface EngineAudioSnapshot {
  readonly started: boolean;
  readonly paused: boolean;
  readonly disposed: boolean;
  readonly hasExhaustLayer: boolean;
  readonly baseVoiceCount: number;
  readonly exhaustVoiceCount: number;
  readonly activeNodeCount: number;
  readonly lastRpm: number;
  readonly lastThrottle: number;
}

interface VoiceSlot<TBuffer extends AudioBufferLike> {
  readonly entryIndex: number;
  readonly asset: LoopableAudioBuffer<TBuffer>;
  readonly source: PlaybackAudioBufferSourceLike<TBuffer>;
  readonly gainNode: GainNodeLike;
}

interface BankLayerRuntime<TBuffer extends AudioBufferLike> {
  readonly entries: readonly EngnSampleEntry[];
  readonly layerGain: GainNodeLike;
  readonly voices: readonly VoiceSlot<TBuffer>[];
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

/**
 * Sets an `AudioParam` smoothly via `setTargetAtTime` when supported (preventing clicks/zipper noise),
 * falling back to direct assignment on minimal mocks.
 */
export function setAudioParamSmooth(
  param: AudioParamLike,
  target: number,
  now: number,
  timeConstant: number,
): void {
  const safeTarget = Number.isFinite(target) ? target : 0;
  if (typeof param.setTargetAtTime === 'function' && timeConstant > 0) {
    param.setTargetAtTime(safeTarget, now, timeConstant);
  } else {
    param.value = safeTarget;
  }
}

/**
 * Computes throttle-driven balance between GT2's mechanical/intake `base` layer and deep
 * `exhaust` layer (`_{n|t}{0..3}`).
 *
 * Keeps an audible mechanical floor when lifting off the throttle (`throttle === 0`) so coasting
 * and engine braking sound natural rather than dropping silent.
 */
export function computeEngineThrottleBalance(
  throttle: number,
  hasExhaustLayer: boolean,
): EngineThrottleBalance {
  const t = clamp01(throttle);
  if (!hasExhaustLayer) {
    return {
      baseScale: 0.62 + 0.3 * t,
      exhaustScale: 0,
    };
  }
  return {
    baseScale: 0.52 + 0.22 * t,
    exhaustScale: 0.25 + 0.75 * t,
  };
}

/**
 * Converts a `DecodedEngnBank` (Int16 PCM) into a `SerializedEngnBank` (Float32 PCM) so callers
 * can construct `EngineAudio` uniformly from either main-thread or worker-decoded banks.
 */
export function serializeDecodedEngnBank(decoded: DecodedEngnBank): SerializedEngnBank {
  const samples: SerializedEngnSample[] = decoded.samples.map((s) => ({
    entry: s.entry,
    pcm: int16PcmToFloat32(s.decoded.samples),
    sampleRate: s.entry.baseSampleRateHz > 0 ? s.entry.baseSampleRateHz : 44100,
    loop: s.decoded.loop,
  }));
  return {
    bank: decoded.bank,
    samples,
  };
}

function isSerializedEngnBank(
  bank: DecodedEngnBank | SerializedEngnBank,
): bank is SerializedEngnBank {
  const first = bank.samples[0];
  if (first === undefined) {
    return true;
  }
  return 'pcm' in first;
}

function buildBankLayer<TBuffer extends AudioBufferLike>(
  context: EngineAudioContextLike<TBuffer>,
  inputBank: DecodedEngnBank | SerializedEngnBank,
  destination: GainNodeLike,
): BankLayerRuntime<TBuffer> | null {
  const serialized = isSerializedEngnBank(inputBank)
    ? inputBank
    : serializeDecodedEngnBank(inputBank);

  if (!serialized.bank.hasValidEntries) {
    return null;
  }

  const layerGain = context.createGain();
  layerGain.gain.value = 0;
  layerGain.connect(destination);

  const voices: VoiceSlot<TBuffer>[] = [];
  const bufferByRelOffAndRate = new Map<string, LoopableAudioBuffer<TBuffer>>();

  for (const sample of serialized.samples) {
    if (!sample.entry.valid || sample.pcm.length === 0) {
      continue;
    }

    const rate = sample.entry.baseSampleRateHz;
    if (!Number.isFinite(rate) || rate <= 0) {
      continue;
    }

    const cacheKey = `${String(sample.entry.adpcmRelOffset)}:${String(sample.entry.pitchRaw)}`;
    let asset = bufferByRelOffAndRate.get(cacheKey);
    if (asset === undefined) {
      const loopSpec = buildAudioLoopSpec(sample.loop, sample.pcm.length, rate);
      const buffer = context.createBuffer(1, sample.pcm.length, rate);
      buffer.getChannelData(0).set(sample.pcm);
      asset = {
        buffer,
        sampleRate: rate,
        sampleCount: sample.pcm.length,
        loopSpec,
      };
      bufferByRelOffAndRate.set(cacheKey, asset);
    }

    const source = context.createBufferSource();
    applyLoopPoints(source, asset);
    source.playbackRate.value = 1;

    const gainNode = context.createGain();
    gainNode.gain.value = 0;

    source.connect(gainNode);
    gainNode.connect(layerGain);

    voices.push({
      entryIndex: sample.entry.index,
      asset,
      source,
      gainNode,
    });
  }

  if (voices.length === 0) {
    layerGain.disconnect();
    return null;
  }

  return {
    entries: serialized.bank.entries,
    layerGain,
    voices,
  };
}

/**
 * Real-time RPM-driven multi-layer Web Audio engine synthesizer (`M11.4`).
 *
 * Manages continuous looping `AudioBufferSourceNode` voices with settled SPU-ADPCM loop points,
 * equal-power RPM crossfading, throttle-weighted base/exhaust mixing, safe idle `playbackRate`
 * clamping, pause silencing, and leak-free `dispose()`.
 */
export class EngineAudio<TBuffer extends AudioBufferLike = AudioBufferLike> {
  private readonly context: EngineAudioContextLike<TBuffer>;
  private readonly outputGainNode: GainNodeLike;
  private readonly baseLayer: BankLayerRuntime<TBuffer> | null;
  private readonly exhaustLayer: BankLayerRuntime<TBuffer> | null;
  private readonly minRpmFloor: number;
  private readonly minPlaybackRate: number;
  private readonly maxPlaybackRate: number;
  private readonly outputGain: number;
  private readonly smoothTau: number;

  private started = false;
  private paused = false;
  private disposed = false;
  private lastRpm = ENGN_DEFAULT_MIN_RPM_FLOOR;
  private lastThrottle = 0;

  public constructor(
    context: EngineAudioContextLike<TBuffer>,
    destination: AudioNodeLike,
    baseBank: DecodedEngnBank | SerializedEngnBank,
    exhaustBank?: DecodedEngnBank | SerializedEngnBank | null,
    options: EngineAudioOptions = {},
  ) {
    this.context = context;
    this.minRpmFloor = options.minRpmFloor ?? ENGN_DEFAULT_MIN_RPM_FLOOR;
    this.minPlaybackRate = options.minPlaybackRate ?? ENGN_DEFAULT_MIN_PLAYBACK_RATE;
    this.maxPlaybackRate = options.maxPlaybackRate ?? ENGN_DEFAULT_MAX_PLAYBACK_RATE;
    this.outputGain = options.outputGain ?? ENGINE_AUDIO_DEFAULT_OUTPUT_GAIN;
    this.smoothTau = options.smoothTimeConstantSeconds ?? ENGINE_AUDIO_SMOOTH_TAU_SECONDS;

    this.outputGainNode = context.createGain();
    this.outputGainNode.gain.value = 0;
    this.outputGainNode.connect(destination);

    this.baseLayer = buildBankLayer(context, baseBank, this.outputGainNode);

    const usableExhaust =
      exhaustBank !== null &&
      exhaustBank !== undefined &&
      !exhaustBank.bank.isStub &&
      exhaustBank.bank.hasValidEntries
        ? exhaustBank
        : null;
    this.exhaustLayer =
      usableExhaust !== null ? buildBankLayer(context, usableExhaust, this.outputGainNode) : null;
  }

  /**
   * Starts all voice loop sources cleanly at each loop's settled `loopStartSeconds` offset
   * (skipping the initial 28-sample zero lead-in block). Idempotent.
   */
  public start(): void {
    if (this.disposed || this.started) {
      return;
    }
    this.started = true;
    this.startLayer(this.baseLayer);
    this.startLayer(this.exhaustLayer);
  }

  /**
   * Updates engine RPM, throttle load balance, and pause silencing with click-free smoothing.
   */
  public update(params: EngineAudioUpdateParams): void {
    if (this.disposed) {
      return;
    }
    if (!this.started) {
      this.start();
    }

    const now = this.context.currentTime;
    const safeRpm =
      Number.isFinite(params.rpm) && params.rpm > this.minRpmFloor
        ? params.rpm
        : this.minRpmFloor;
    const safeThrottle = clamp01(params.throttle);
    const isPaused = params.paused === true;

    this.lastRpm = safeRpm;
    this.lastThrottle = safeThrottle;
    this.paused = isPaused;

    const hasActiveAudio = this.baseLayer !== null || this.exhaustLayer !== null;
    const targetOutput = isPaused || !hasActiveAudio ? 0 : this.outputGain;
    setAudioParamSmooth(this.outputGainNode.gain, targetOutput, now, this.smoothTau);

    const balance = computeEngineThrottleBalance(safeThrottle, this.exhaustLayer !== null);
    this.updateLayer(this.baseLayer, safeRpm, balance.baseScale, now);
    this.updateLayer(this.exhaustLayer, safeRpm, balance.exhaustScale, now);
  }

  /**
   * Immediately ramps output gain to `0` (used on pause, tab switch, or visibility hide).
   */
  public silence(): void {
    if (this.disposed) {
      return;
    }
    this.paused = true;
    setAudioParamSmooth(this.outputGainNode.gain, 0, this.context.currentTime, 0.015);
  }

  /**
   * Returns the total number of live Web Audio nodes currently owned by this instance
   * (drops to `0` after `dispose()`).
   */
  public getActiveNodeCount(): number {
    if (this.disposed) {
      return 0;
    }
    let count = 1; // outputGainNode
    if (this.baseLayer !== null) {
      count += 1 + this.baseLayer.voices.length * 2;
    }
    if (this.exhaustLayer !== null) {
      count += 1 + this.exhaustLayer.voices.length * 2;
    }
    return count;
  }

  public getSnapshot(): EngineAudioSnapshot {
    return {
      started: this.started,
      paused: this.paused,
      disposed: this.disposed,
      hasExhaustLayer: this.exhaustLayer !== null,
      baseVoiceCount: this.baseLayer?.voices.length ?? 0,
      exhaustVoiceCount: this.exhaustLayer?.voices.length ?? 0,
      activeNodeCount: this.getActiveNodeCount(),
      lastRpm: this.lastRpm,
      lastThrottle: this.lastThrottle,
    };
  }

  /**
   * Stops all source nodes and disconnects every owned Web Audio node. Idempotent.
   */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.disposeLayer(this.baseLayer);
    this.disposeLayer(this.exhaustLayer);
    try {
      this.outputGainNode.disconnect();
    } catch {
      // Ignore already-disconnected node errors during teardown.
    }
  }

  private startLayer(layer: BankLayerRuntime<TBuffer> | null): void {
    if (layer === null) {
      return;
    }
    for (const voice of layer.voices) {
      const startOffset = voice.asset.loopSpec.loop ? voice.asset.loopSpec.loopStartSeconds : 0;
      voice.source.start(0, startOffset);
    }
  }

  private updateLayer(
    layer: BankLayerRuntime<TBuffer> | null,
    rpm: number,
    layerScale: number,
    now: number,
  ): void {
    if (layer === null) {
      return;
    }
    setAudioParamSmooth(layer.layerGain.gain, layerScale, now, this.smoothTau);

    const weights = computeEngnLayerMix(layer.entries, rpm, {
      minRpmFloor: this.minRpmFloor,
      minPlaybackRate: this.minPlaybackRate,
      maxPlaybackRate: this.maxPlaybackRate,
      equalPower: true,
    });

    for (const voice of layer.voices) {
      const mix = weights[voice.entryIndex];
      if (mix === undefined) {
        setAudioParamSmooth(voice.gainNode.gain, 0, now, this.smoothTau);
        continue;
      }
      setAudioParamSmooth(voice.gainNode.gain, mix.gain, now, this.smoothTau);
      setAudioParamSmooth(voice.source.playbackRate, mix.playbackRate, now, this.smoothTau);
    }
  }

  private disposeLayer(layer: BankLayerRuntime<TBuffer> | null): void {
    if (layer === null) {
      return;
    }
    for (const voice of layer.voices) {
      if (this.started) {
        try {
          voice.source.stop();
        } catch {
          // Ignore stop errors if source was already stopped or never started.
        }
      }
      try {
        voice.source.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      try {
        voice.gainNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }
    try {
      layer.layerGain.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
  }
}
