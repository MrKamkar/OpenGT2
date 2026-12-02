import { describe, expect, it } from 'vitest';
import {
  ENGINE_AUDIO_DEFAULT_OUTPUT_GAIN,
  EngineAudio,
  computeEngineThrottleBalance,
  type AudioBufferLike,
  type AudioNodeLike,
  type AudioParamLike,
  type EngineAudioContextLike,
  type GainNodeLike,
  type PlaybackAudioBufferSourceLike,
} from '../../src/audio';
import {
  ENGN_HEADER_BYTES,
  ENGN_MAGIC_LE,
  ENGN_MAX_RPM_SENTINEL,
  ENGN_SPU_UNITY_PITCH,
  SPU_ADPCM_FLAG_END,
  SPU_ADPCM_FLAG_LOOP_REPEAT,
  SPU_ADPCM_FLAG_LOOP_START,
  decodeEngnBank,
  decodeEngnBankToFloat32,
} from '../../src/formats/audio';

// Compile-time check: native Web Audio AudioContext satisfies EngineAudioContextLike<AudioBuffer>.
type AssertNativeEngineContextAssignable =
  AudioContext extends EngineAudioContextLike<AudioBuffer> ? true : never;
const _nativeEngineContextCheck: AssertNativeEngineContextAssignable = true;
void _nativeEngineContextCheck;

class MockAudioParam implements AudioParamLike {
  value = 0;
  lastTarget: number | null = null;

  setValueAtTime(value: number): void {
    this.value = value;
  }

  setTargetAtTime(target: number): void {
    this.lastTarget = target;
    this.value = target;
  }
}

class MockGainNode implements GainNodeLike {
  readonly gain = new MockAudioParam();
  connectedTo: AudioNodeLike[] = [];
  disconnected = false;

  connect(destination: AudioNodeLike): AudioNodeLike {
    this.connectedTo.push(destination);
    return destination;
  }

  disconnect(): void {
    this.disconnected = true;
    this.connectedTo = [];
  }
}

class MockBuffer implements AudioBufferLike {
  readonly numberOfChannels: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly channels: Float32Array[];

  constructor(numberOfChannels: number, length: number, sampleRate: number) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }

  getChannelData(channel: number): Float32Array {
    return this.channels[channel]!;
  }
}

class MockSourceNode implements PlaybackAudioBufferSourceLike<MockBuffer> {
  buffer: MockBuffer | null = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  readonly playbackRate = new MockAudioParam();
  started = false;
  startOffset = 0;
  stopped = false;
  disconnected = false;
  connectedTo: AudioNodeLike[] = [];

  connect(destination: AudioNodeLike): AudioNodeLike {
    this.connectedTo.push(destination);
    return destination;
  }

  disconnect(): void {
    this.disconnected = true;
    this.connectedTo = [];
  }

  start(_when?: number, offset?: number): void {
    this.started = true;
    this.startOffset = offset ?? 0;
  }

  stop(): void {
    this.stopped = true;
  }
}

class MockEngineAudioContext implements EngineAudioContextLike<MockBuffer> {
  currentTime = 1.5;
  readonly sources: MockSourceNode[] = [];
  readonly gains: MockGainNode[] = [];

  createBuffer(numberOfChannels: number, length: number, sampleRate: number): MockBuffer {
    return new MockBuffer(numberOfChannels, length, sampleRate);
  }

  createBufferSource(): MockSourceNode {
    const node = new MockSourceNode();
    this.sources.push(node);
    return node;
  }

  createGain(): MockGainNode {
    const node = new MockGainNode();
    this.gains.push(node);
    return node;
  }
}

function buildTestEngnBytes(rpms: readonly number[], volumeRaw = 12000, pitchRaw = 2048): Uint8Array {
  const loopBlocks = 4;
  const streamBytes = (1 + loopBlocks) * 16;
  const tableOffset = ENGN_HEADER_BYTES;
  const adpcmOffset = tableOffset + rpms.length * 16;
  const adpcmSize = streamBytes * rpms.length;
  const out = new Uint8Array(adpcmOffset + adpcmSize);
  const dv = new DataView(out.buffer);

  dv.setUint32(0x00, ENGN_MAGIC_LE, true);
  dv.setUint32(0x08, adpcmOffset, true);
  dv.setUint32(0x10, adpcmSize, true);
  dv.setUint32(0x14, adpcmOffset, true);
  dv.setUint32(0x18, rpms.length, true);
  dv.setUint32(0x1c, tableOffset, true);
  dv.setUint32(0x28, 127, true);
  dv.setUint32(0x2c, 127, true);

  for (let i = 0; i < rpms.length; i += 1) {
    const rpm = rpms[i]!;
    const off = tableOffset + i * 16;
    dv.setUint16(off + 0x00, rpm, true);
    dv.setUint16(off + 0x02, i === 0 ? 0 : rpm, true);
    dv.setUint16(off + 0x04, i === rpms.length - 1 ? ENGN_MAX_RPM_SENTINEL : rpm, true);
    dv.setUint16(off + 0x06, volumeRaw, true);
    dv.setUint16(off + 0x08, pitchRaw, true);
    dv.setUint32(off + 0x0c, i * streamBytes, true);

    const sOff = adpcmOffset + i * streamBytes;
    for (let b = 1; b <= loopBlocks; b += 1) {
      const bOff = sOff + b * 16;
      out[bOff] = 0x02;
      let flags = SPU_ADPCM_FLAG_LOOP_REPEAT;
      if (b === 1) flags |= SPU_ADPCM_FLAG_LOOP_START;
      if (b === loopBlocks) flags |= SPU_ADPCM_FLAG_END;
      out[bOff + 1] = flags;
      out.fill(0x22, bOff + 2, bOff + 16);
    }
  }
  return out;
}

describe('M11.4 EngineAudio multi-layer Web Audio synthesizer', () => {
  it('keeps an audible off-throttle mechanical floor while boosting exhaust on throttle', () => {
    const offBoth = computeEngineThrottleBalance(0, true);
    const fullBoth = computeEngineThrottleBalance(1, true);
    expect(offBoth.baseScale).toBeGreaterThanOrEqual(0.5);
    expect(offBoth.exhaustScale).toBeGreaterThan(0);
    expect(fullBoth.exhaustScale).toBeGreaterThan(offBoth.exhaustScale);
    expect(fullBoth.baseScale).toBeGreaterThan(offBoth.baseScale);
    // M11.8: keep brighter base layer moderated at WOT and default output gain conservative for SFX headroom
    expect(fullBoth.baseScale).toBeLessThan(0.8);
    expect(ENGINE_AUDIO_DEFAULT_OUTPUT_GAIN).toBeLessThanOrEqual(0.45);

    const singleOff = computeEngineThrottleBalance(0, false);
    expect(singleOff.baseScale).toBeGreaterThanOrEqual(0.6);
    expect(singleOff.exhaustScale).toBe(0);
  });

  it('starts settled loops at loopStartSeconds, crossfades across RPM, silences on pause, and disposes cleanly', () => {
    const ctx = new MockEngineAudioContext();
    const dest = new MockGainNode();
    const baseBank = decodeEngnBank(buildTestEngnBytes([1000, 3000, 6000], 8192, 2048));
    const exhaustBank = decodeEngnBankToFloat32(buildTestEngnBytes([1000, 4000], 16384, 2048));

    const engine = new EngineAudio(ctx, dest, baseBank, exhaustBank);
    const snap0 = engine.getSnapshot();
    expect(snap0.hasExhaustLayer).toBe(true);
    expect(snap0.baseVoiceCount).toBe(3);
    expect(snap0.exhaustVoiceCount).toBe(2);
    // 1 output gain + (1 base layer gain + 3*2) + (1 exhaust layer gain + 2*2) = 13 nodes
    expect(engine.getActiveNodeCount()).toBe(13);

    engine.update({ rpm: 2000, throttle: 0.8 });
    expect(ctx.sources.every((s) => s.started && s.loop && s.startOffset > 0)).toBe(true);
    // Output gain active
    expect(ctx.gains[0]?.gain.value).toBeCloseTo(ENGINE_AUDIO_DEFAULT_OUTPUT_GAIN, 6);
    // Base voice #0 (1000 RPM) and #1 (3000 RPM) both active at 2000 RPM, voice #2 silent
    expect(ctx.sources[0]?.playbackRate.value).toBeCloseTo(2.0, 6);
    expect(ctx.sources[1]?.playbackRate.value).toBeCloseTo(2000 / 3000, 6);

    // Off-throttle lifting keeps base layer clearly audible
    engine.update({ rpm: 4000, throttle: 0 });
    expect(ctx.gains[1]?.gain.value).toBeGreaterThanOrEqual(0.5);

    // Invalid/zero RPM stays safely clamped (never 0 or NaN)
    engine.update({ rpm: Number.NaN, throttle: 0 });
    expect(ctx.sources.every((s) => Number.isFinite(s.playbackRate.value) && s.playbackRate.value > 0)).toBe(
      true,
    );

    // Pause silences output cleanly without disposing nodes
    engine.update({ rpm: 3000, throttle: 1, paused: true });
    expect(ctx.gains[0]?.gain.value).toBe(0);
    expect(engine.getActiveNodeCount()).toBe(13);

    // Dispose stops every source, disconnects every node, and is idempotent
    engine.dispose();
    engine.dispose();
    expect(engine.getActiveNodeCount()).toBe(0);
    expect(ctx.sources.every((s) => s.stopped && s.disconnected)).toBe(true);
    expect(ctx.gains.every((g) => g.disconnected)).toBe(true);
  });

  it('ignores 4,080 B stub exhaust banks and falls back cleanly to single-layer base audio', () => {
    const ctx = new MockEngineAudioContext();
    const dest = new MockGainNode();
    const baseBank = decodeEngnBank(buildTestEngnBytes([1000, 5000], 12000, 2048));

    // Build exact 4,080 B stub bank
    const stubOut = new Uint8Array(4080);
    const dv = new DataView(stubOut.buffer);
    dv.setUint32(0x00, ENGN_MAGIC_LE, true);
    dv.setUint32(0x08, 0x50, true);
    dv.setUint32(0x10, 4000, true);
    dv.setUint32(0x14, 0x50, true);
    dv.setUint32(0x18, 2, true);
    dv.setUint32(0x1c, 0x30, true);
    dv.setUint16(0x30, 2800, true);
    dv.setUint16(0x32, 0, true);
    dv.setUint16(0x34, 2800, true);
    dv.setUint16(0x36, 12900, true);
    dv.setUint16(0x38, 2294, true);
    dv.setUint16(0x40, 5000, true);
    dv.setUint16(0x42, 5000, true);
    dv.setUint16(0x44, 32767, true);
    dv.setUint16(0x46, 12900, true);
    dv.setUint16(0x48, ENGN_SPU_UNITY_PITCH, true);
    stubOut[0x50 + 16 + 1] = SPU_ADPCM_FLAG_LOOP_START | SPU_ADPCM_FLAG_LOOP_REPEAT;
    stubOut[4080 - 16 + 1] = SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT;

    const stubBank = decodeEngnBank(stubOut);
    expect(stubBank.bank.isStub).toBe(true);

    const engine = new EngineAudio(ctx, dest, baseBank, stubBank);
    expect(engine.getSnapshot().hasExhaustLayer).toBe(false);
    expect(engine.getSnapshot().baseVoiceCount).toBe(2);
    engine.dispose();
  });
});
