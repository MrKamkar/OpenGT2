import {
  SPU_ADPCM_SAMPLES_PER_BLOCK,
  decodeSpuAdpcm,
  int16PcmToFloat32,
  type DecodedSpuAdpcm,
  type SpuAdpcmDecodeOptions,
  type SpuAdpcmLoopInfo,
} from '../formats/audio';

export type AudioLoopErrorCode =
  | 'AudioUnavailable'
  | 'InvalidSampleRate'
  | 'EmptyAudioData'
  | 'MisalignedLoopPoint'
  | 'InvalidLoopRange';

export class AudioLoopError extends Error {
  readonly code: AudioLoopErrorCode;

  constructor(code: AudioLoopErrorCode, message: string) {
    super(message);
    this.name = 'AudioLoopError';
    this.code = code;
  }
}

/**
 * Minimal structural subset of Web Audio `AudioBuffer`, enabling deterministic unit tests
 * in headless Node environments without requiring a browser `AudioContext`.
 */
export interface AudioBufferLike {
  readonly length: number;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  getChannelData(channel: number): Float32Array;
}

/**
 * Minimal structural factory compatible with native `BaseAudioContext`
 * (`AudioContext` / `OfflineAudioContext`).
 */
export interface AudioBufferFactory<TBuffer extends AudioBufferLike = AudioBufferLike> {
  createBuffer(numberOfChannels: number, length: number, sampleRate: number): TBuffer;
}

/**
 * Minimal structural subset of Web Audio `AudioBufferSourceNode` used to attach
 * decoded buffers and block-aligned loop points.
 */
export interface AudioBufferSourceLike<TBuffer extends AudioBufferLike = AudioBufferLike> {
  buffer: TBuffer | null;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
}

/** Validated, 28-sample block-aligned loop metadata in both samples and seconds. */
export interface AudioLoopSpec {
  readonly loop: boolean;
  readonly loopStartSample: number;
  readonly loopEndSample: number;
  readonly loopStartSeconds: number;
  readonly loopEndSeconds: number;
}

/** Decoded mono Web Audio buffer paired with validated SPU-ADPCM loop points. */
export interface LoopableAudioBuffer<TBuffer extends AudioBufferLike = AudioBufferLike> {
  readonly buffer: TBuffer;
  readonly sampleRate: number;
  readonly sampleCount: number;
  readonly loopSpec: AudioLoopSpec;
}

export type DecodeSpuAdpcmToAudioBufferOptions = SpuAdpcmDecodeOptions;

function assertValidSampleRate(sampleRate: number): void {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new AudioLoopError(
      'InvalidSampleRate',
      `Sample rate must be a positive finite number, received ${String(sampleRate)}`,
    );
  }
}

/**
 * Returns `true` when the runtime exposes Web Audio (`AudioContext` or `OfflineAudioContext`).
 * Safe to call in Node/Vitest or Web Workers without throwing.
 */
export function isWebAudioAvailable(): boolean {
  return (
    typeof globalThis.AudioContext === 'function' ||
    typeof globalThis.OfflineAudioContext === 'function'
  );
}

/**
 * Validates SPU-ADPCM loop points against strict 28-sample block alignment and buffer bounds,
 * converting sample offsets into exact Web Audio seconds (`sampleIndex / sampleRate`).
 */
export function buildAudioLoopSpec(
  loopInfo: SpuAdpcmLoopInfo,
  sampleCount: number,
  sampleRate: number,
): AudioLoopSpec {
  assertValidSampleRate(sampleRate);
  if (!Number.isInteger(sampleCount) || sampleCount <= 0) {
    throw new AudioLoopError(
      'EmptyAudioData',
      `Sample count must be a positive integer, received ${String(sampleCount)}`,
    );
  }

  if (!loopInfo.hasLoop) {
    return {
      loop: false,
      loopStartSample: 0,
      loopEndSample: 0,
      loopStartSeconds: 0,
      loopEndSeconds: 0,
    };
  }

  const start = loopInfo.loopStartSample;
  const end = loopInfo.loopEndSample;

  if (
    start === null ||
    end === null ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end <= start ||
    end > sampleCount
  ) {
    throw new AudioLoopError(
      'InvalidLoopRange',
      `Invalid loop range [${String(start)}, ${String(end)}) for buffer of ${String(sampleCount)} samples`,
    );
  }

  if (
    start % SPU_ADPCM_SAMPLES_PER_BLOCK !== 0 ||
    end % SPU_ADPCM_SAMPLES_PER_BLOCK !== 0
  ) {
    throw new AudioLoopError(
      'MisalignedLoopPoint',
      `SPU-ADPCM loop points [${String(start)}, ${String(end)}) must align to ${String(SPU_ADPCM_SAMPLES_PER_BLOCK)}-sample block boundaries`,
    );
  }

  return {
    loop: true,
    loopStartSample: start,
    loopEndSample: end,
    loopStartSeconds: start / sampleRate,
    loopEndSeconds: end / sampleRate,
  };
}

/**
 * Builds a mono Web Audio `AudioBuffer` and validated 28-sample-aligned loop spec from an
 * already-decoded `DecodedSpuAdpcm` result.
 *
 * `sampleRate` MUST be provided explicitly by the caller (no unverified E1 header reads).
 */
export function createAudioBufferFromDecodedAdpcm<
  TBuffer extends AudioBufferLike = AudioBufferLike,
>(
  factory: AudioBufferFactory<TBuffer> | null | undefined,
  decoded: DecodedSpuAdpcm,
  sampleRate: number,
): LoopableAudioBuffer<TBuffer> {
  if (factory === null || factory === undefined) {
    throw new AudioLoopError(
      'AudioUnavailable',
      'Web Audio context/factory is unavailable; cannot allocate an AudioBuffer',
    );
  }

  assertValidSampleRate(sampleRate);
  if (decoded.samples.length === 0) {
    throw new AudioLoopError('EmptyAudioData', 'Cannot create AudioBuffer from empty PCM stream');
  }

  const loopSpec = buildAudioLoopSpec(decoded.loop, decoded.samples.length, sampleRate);
  const floatSamples = int16PcmToFloat32(decoded.samples);
  const buffer = factory.createBuffer(1, floatSamples.length, sampleRate);
  buffer.getChannelData(0).set(floatSamples);

  return {
    buffer,
    sampleRate,
    sampleCount: floatSamples.length,
    loopSpec,
  };
}

/**
 * Decodes raw PS1 SPU-ADPCM blocks directly into a mono `AudioBuffer` with validated
 * 28-sample-aligned loop points.
 *
 * Defaults `settleLoopState: true` so looping streams undergo a steady-state second-pass IIR
 * settle across `[loopStartBlock .. loopEndBlock - 1]` for click-free loop wrap-around.
 */
export function decodeSpuAdpcmToAudioBuffer<
  TBuffer extends AudioBufferLike = AudioBufferLike,
>(
  factory: AudioBufferFactory<TBuffer> | null | undefined,
  bytes: Uint8Array,
  sampleRate: number,
  options: DecodeSpuAdpcmToAudioBufferOptions = {},
): LoopableAudioBuffer<TBuffer> {
  if (factory === null || factory === undefined) {
    throw new AudioLoopError(
      'AudioUnavailable',
      'Web Audio context/factory is unavailable; cannot allocate an AudioBuffer',
    );
  }

  assertValidSampleRate(sampleRate);
  const decoded = decodeSpuAdpcm(bytes, {
    ...options,
    stopOnEndFlag: options.stopOnEndFlag ?? true,
    settleLoopState: options.settleLoopState ?? true,
  });

  return createAudioBufferFromDecodedAdpcm(factory, decoded, sampleRate);
}

/**
 * Binds a `LoopableAudioBuffer` and its block-aligned loop points to a Web Audio
 * `AudioBufferSourceNode` (or structural mock).
 */
export function applyLoopPoints<TBuffer extends AudioBufferLike>(
  source: AudioBufferSourceLike<TBuffer>,
  asset: LoopableAudioBuffer<TBuffer>,
): void {
  source.buffer = asset.buffer;
  source.loop = asset.loopSpec.loop;
  source.loopStart = asset.loopSpec.loopStartSeconds;
  source.loopEnd = asset.loopSpec.loopEndSeconds;
}
