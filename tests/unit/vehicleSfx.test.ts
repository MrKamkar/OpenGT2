import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VEHICLE_SFX_TONE_MAP,
  VEHICLE_SFX_WALL_IMPACT_COOLDOWN_SECONDS,
  VehicleSfx,
  computeVehicleSfxChannelTargets,
  type AudioBufferLike,
  type AudioNodeLike,
  type AudioParamLike,
  type EngineAudioContextLike,
  type GainNodeLike,
  type PlaybackAudioBufferSourceLike,
} from '../../src/audio';
import type { InstToneRecord, SerializedInstBank, SerializedInstTone } from '../../src/formats/audio';

class MockParam implements AudioParamLike {
  value = 0;
  setTargetAtTime(target: number): void {
    this.value = target;
  }
}

class MockGain implements GainNodeLike {
  readonly gain = new MockParam();
  disconnected = false;
  connect(dest: AudioNodeLike): AudioNodeLike {
    return dest;
  }
  disconnect(): void {
    this.disconnected = true;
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

class MockSource implements PlaybackAudioBufferSourceLike<MockBuffer> {
  buffer: MockBuffer | null = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  readonly playbackRate = new MockParam();
  onended: (() => void) | null = null;
  started = false;
  stopped = false;
  disconnected = false;
  lastDuration: number | undefined;

  connect(dest: AudioNodeLike): AudioNodeLike {
    return dest;
  }
  disconnect(): void {
    this.disconnected = true;
  }
  start(_when?: number, _offset?: number, duration?: number): void {
    this.started = true;
    this.lastDuration = duration;
  }
  stop(): void {
    this.stopped = true;
  }
  triggerEnded(): void {
    this.onended?.();
  }
}

class MockSfxContext implements EngineAudioContextLike<MockBuffer> {
  currentTime = 1.0;
  readonly sources: MockSource[] = [];
  readonly gains: MockGain[] = [];

  createBuffer(numberOfChannels: number, length: number, sampleRate: number): MockBuffer {
    return new MockBuffer(numberOfChannels, length, sampleRate);
  }
  createBufferSource(): MockSource {
    const s = new MockSource();
    this.sources.push(s);
    return s;
  }
  createGain(): MockGain {
    const g = new MockGain();
    this.gains.push(g);
    return g;
  }
}

function buildMockRaceSfxBank(): SerializedInstBank {
  // 18 tones mirroring INST #1 layout: T00..T10 one-shots, T11..T17 loops
  const tones: SerializedInstTone[] = [];
  const toneMeta: InstToneRecord[] = [];
  for (let i = 0; i < 18; i += 1) {
    const isLoop = i >= 11;
    const sampleRate = isLoop ? 11025 : 16000;
    const pcm = new Float32Array(28 * 10).fill(0.25);
    const meta: InstToneRecord = {
      index: i,
      adpcmOffsetDiv8: i * 16,
      adpcmRelOffset: i * 128,
      volumeRaw: 12288,
      volumeGain: 0.75,
      fineTune: 0,
      centerNote: 72,
      oneshotDurationTicks: isLoop ? 0 : 12,
      isLoopingByMetadata: isLoop,
      pad_0x08: 0,
      pan: 64,
      panNormalized: 0,
      reverbFlag: 0,
      pad_0x0b: 0,
      noteMin: 60,
      noteMax: 60,
      pitchBendUp: 2,
      pitchBendDown: 2,
      adsr1: 0x80ff,
      adsr2: 0x5fcf,
      nativeSampleRateHz: sampleRate,
    };
    toneMeta.push(meta);
    tones.push({
      tone: meta,
      pcm,
      sampleRate,
      loop: isLoop
        ? {
            hasLoop: true,
            loopStartBlock: 1,
            loopEndBlock: 10,
            loopStartSample: 28,
            loopEndSample: 280,
          }
        : {
            hasLoop: false,
            loopStartBlock: null,
            loopEndBlock: null,
            loopStartSample: null,
            loopEndSample: null,
          },
    });
  }

  return {
    bank: {
      byteLength: 4096,
      headerSize: 512,
      adpcmSize: 3584,
      adpcmOffset: 512,
      toneCount: 18,
      toneTableOffset: 40,
      programCount: 2,
      programTableOffset: 400,
      tones: toneMeta,
      programs: [
        {
          index: 0,
          byteOffset: 408,
          toneRefCount: 11,
          headerBytes: [64, 0, 64],
          toneIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        },
        {
          index: 1,
          byteOffset: 424,
          toneRefCount: 7,
          headerBytes: [64, 0, 64],
          toneIndices: [11, 12, 13, 14, 15, 16, 17],
        },
      ],
      singleKeyToneCount: 18,
      rangeKeyToneCount: 0,
      kind: 'race-sfx',
      warnings: [],
    },
    tones,
  };
}

describe('M11.5 VehicleSfx authentic INST playback', () => {
  it('computes surface- and slip-dependent channel targets cleanly', () => {
    const calm = computeVehicleSfxChannelTargets({
      speedMps: 12,
      wheels: [
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.02, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.02, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.02, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.02, surfaceType: 'asphalt' },
      ],
    });
    expect(calm.tyreSquealGain).toBe(0);
    expect(calm.gravelGain).toBe(0);
    expect(calm.grassGain).toBe(0);
    expect(calm.kerbGain).toBe(0);
    expect(calm.windGain).toBe(0);

    const sliding = computeVehicleSfxChannelTargets({
      speedMps: 40,
      wheels: [
        { grounded: true, slipRatio: 0.5, slipAngleRad: 0.25, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.1, slipAngleRad: 0.05, surfaceType: 'kerb' },
        { grounded: true, slipRatio: 0.1, slipAngleRad: 0.05, surfaceType: 'gravel' },
        { grounded: true, slipRatio: 0.1, slipAngleRad: 0.05, surfaceType: 'grass' },
      ],
    });
    expect(sliding.tyreSquealGain).toBeGreaterThan(0.4);
    expect(sliding.kerbGain).toBeGreaterThan(0.05);
    expect(sliding.gravelGain).toBeGreaterThan(0.1);
    expect(sliding.grassGain).toBeGreaterThan(0.05);
    expect(sliding.windGain).toBeGreaterThan(0.02);
  });

  it('drives continuous loops, enforces wall impact cooldown, gates turbo blow-off, and disposes cleanly', () => {
    const ctx = new MockSfxContext();
    const dest = new MockGain();
    const sfx = new VehicleSfx(ctx, dest, buildMockRaceSfxBank());

    const snap = sfx.getSnapshot();
    expect(snap.activeLoopChannels).toBe(5);
    expect(snap.toneMap).toEqual(DEFAULT_VEHICLE_SFX_TONE_MAP);
    // 1 output gain + 5 persistent loops * 2 = 11 nodes
    expect(sfx.getActiveNodeCount()).toBe(11);

    sfx.update({
      speedMps: 35,
      wheels: [
        { grounded: true, slipRatio: 0.55, slipAngleRad: 0.22, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.55, slipAngleRad: 0.22, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.55, slipAngleRad: 0.22, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.55, slipAngleRad: 0.22, surfaceType: 'asphalt' },
      ],
    });
    expect(ctx.sources.slice(0, 5).every((s) => s.started && s.loop)).toBe(true);
    // Tyre squeal gain node (index 1 after outputGainNode) is active
    expect(ctx.gains[1]?.gain.value).toBeGreaterThan(0.2);

    // Wall impact below threshold is ignored
    expect(sfx.triggerWallImpact(0.8)).toBe(false);
    // Wall impact above threshold plays and enforces cooldown
    expect(sfx.triggerWallImpact(4.0)).toBe(true);
    expect(sfx.getSnapshot().activeOneShotCount).toBe(1);
    expect(sfx.getActiveNodeCount()).toBe(13);
    // Immediate scrape within cooldown does NOT machine-gun
    ctx.currentTime += VEHICLE_SFX_WALL_IMPACT_COOLDOWN_SECONDS * 0.5;
    expect(sfx.triggerWallImpact(9.0)).toBe(false);
    // After cooldown expires, heavy impact triggers
    ctx.currentTime += VEHICLE_SFX_WALL_IMPACT_COOLDOWN_SECONDS;
    expect(sfx.triggerWallImpact(9.5)).toBe(true);
    expect(sfx.getSnapshot().activeOneShotCount).toBe(2);

    // Turbo blow-off strictly gated on isTurbo && high-RPM upshift
    expect(
      sfx.triggerGearShift({ isTurbo: false, prevGear: 2, nextGear: 3, rpm: 6500, redlineRpm: 7000 }),
    ).toBe(false);
    expect(
      sfx.triggerGearShift({ isTurbo: true, prevGear: 3, nextGear: 2, rpm: 6500, redlineRpm: 7000 }),
    ).toBe(false);
    expect(
      sfx.triggerGearShift({ isTurbo: true, prevGear: 2, nextGear: 3, rpm: 2000, redlineRpm: 7000 }),
    ).toBe(false);
    expect(
      sfx.triggerGearShift({ isTurbo: true, prevGear: 2, nextGear: 3, rpm: 6500, redlineRpm: 7000 }),
    ).toBe(true);
    expect(sfx.getSnapshot().activeOneShotCount).toBe(3);

    // One-shot onended cleans up node count automatically
    const firstOneShot = ctx.sources[5]!;
    firstOneShot.triggerEnded();
    expect(sfx.getSnapshot().activeOneShotCount).toBe(2);
    expect(firstOneShot.disconnected).toBe(true);

    // ?debug=1 audition helper caps looping tones cleanly and rejects OOB indices
    const loopAudition = sfx.auditionTone(11);
    expect(loopAudition.played).toBe(true);
    expect(loopAudition.isLoop).toBe(true);
    expect(ctx.sources[ctx.sources.length - 1]?.lastDuration).toBe(1.2);
    expect(sfx.auditionTone(99).played).toBe(false);

    // Pause silences output cleanly
    sfx.update({ speedMps: 35, wheels: [], paused: true });
    expect(ctx.gains[0]?.gain.value).toBe(0);

    // Dispose stops/disconnects every persistent loop and remaining one-shot
    sfx.dispose();
    sfx.dispose();
    expect(sfx.getActiveNodeCount()).toBe(0);
    expect(ctx.sources.every((s) => s.disconnected)).toBe(true);
    expect(ctx.gains.every((g) => g.disconnected)).toBe(true);
  });
});
