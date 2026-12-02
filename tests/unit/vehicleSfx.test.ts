import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VEHICLE_SFX_TONE_MAP,
  VEHICLE_SFX_KERB_ATTACK_TAU_SECONDS,
  VEHICLE_SFX_TYRE_SQUEAL_ATTACK_TAU_SECONDS,
  VEHICLE_SFX_TYRE_SQUEAL_DUAL_VOICE_GAIN_SCALE,
  VEHICLE_SFX_TYRE_SQUEAL_RELEASE_TAU_SECONDS,
  VEHICLE_SFX_TYRE_SQUEAL_SECONDARY_PITCH_RATIO,
  VEHICLE_SFX_WALL_IMPACT_COOLDOWN_SECONDS,
  VehicleSfx,
  buildSeamlessSustainLoopPcm,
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
  lastTimeConstant = 0;
  setTargetAtTime(target: number, _startTime: number, timeConstant: number): void {
    this.value = target;
    this.lastTimeConstant = timeConstant;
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
  startOffset = 0;
  stopped = false;
  disconnected = false;
  lastDuration: number | undefined;

  connect(dest: AudioNodeLike): AudioNodeLike {
    return dest;
  }
  disconnect(): void {
    this.disconnected = true;
  }
  start(_when?: number, offset?: number, duration?: number): void {
    this.started = true;
    this.startOffset = offset ?? 0;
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
    expect(snap.activeLoopVoices).toBe(6);
    expect(snap.toneMap).toEqual(DEFAULT_VEHICLE_SFX_TONE_MAP);
    expect(snap.toneMap.gravelRollTone).toBe(12);
    // 1 output gain + 6 persistent loop voices (2 equal-power tyre squeal + 4 surface/wind) * 2 = 13 nodes
    expect(sfx.getActiveNodeCount()).toBe(13);

    sfx.update({
      speedMps: 35,
      wheels: [
        { grounded: true, slipRatio: 0.55, slipAngleRad: 0.22, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.55, slipAngleRad: 0.22, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.55, slipAngleRad: 0.22, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.55, slipAngleRad: 0.22, surfaceType: 'asphalt' },
      ],
    });
    expect(ctx.sources.slice(0, 6).every((s) => s.started && s.loop)).toBe(true);
    // Dual tyre-squeal voices start 50% phase-staggered, detuned, and equal-power normalized
    expect(ctx.sources[1]!.startOffset).toBeGreaterThan(ctx.sources[0]!.startOffset);
    expect(ctx.sources[1]!.playbackRate.value).toBeCloseTo(
      ctx.sources[0]!.playbackRate.value * VEHICLE_SFX_TYRE_SQUEAL_SECONDARY_PITCH_RATIO,
      5,
    );
    expect(ctx.gains[1]?.gain.value).toBeGreaterThan(0.18);
    expect(ctx.gains[2]?.gain.value).toBeCloseTo(ctx.gains[1]!.gain.value, 6);
    expect(ctx.gains[1]!.gain.lastTimeConstant).toBeCloseTo(
      VEHICLE_SFX_TYRE_SQUEAL_ATTACK_TAU_SECONDS,
      6,
    );

    // Releasing slip uses smoother release time constant on both squeal voices
    sfx.update({
      speedMps: 35,
      wheels: [
        { grounded: true, slipRatio: 0.01, slipAngleRad: 0.01, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.01, slipAngleRad: 0.01, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.01, slipAngleRad: 0.01, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.01, slipAngleRad: 0.01, surfaceType: 'asphalt' },
      ],
    });
    expect(ctx.gains[1]!.gain.lastTimeConstant).toBeCloseTo(
      VEHICLE_SFX_TYRE_SQUEAL_RELEASE_TAU_SECONDS,
      6,
    );

    // Wall impact below threshold is ignored
    expect(sfx.triggerWallImpact(0.8)).toBe(false);
    // Wall impact above threshold plays and enforces cooldown
    expect(sfx.triggerWallImpact(4.0)).toBe(true);
    expect(sfx.getSnapshot().activeOneShotCount).toBe(1);
    expect(sfx.getActiveNodeCount()).toBe(15);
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
    const firstOneShot = ctx.sources[6]!;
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

    // Dispose stops/disconnects every persistent loop (including both squeal voices) and disconnects all one-shots
    sfx.dispose();
    sfx.dispose();
    expect(sfx.getActiveNodeCount()).toBe(0);
    expect(ctx.sources.slice(0, 6).every((s) => s.stopped && s.disconnected)).toBe(true);
    expect(ctx.sources.every((s) => s.disconnected)).toBe(true);
    expect(ctx.gains.every((g) => g.disconnected)).toBe(true);
  });

  it('builds a seamless extended sustain loop from long-body/short-tail PCM and balances kerb/grass/gravel mix (M11.8)', () => {
    // Realistic T11-like geometry: 14,000 samples @ 11,025 Hz with only [11004..14000] (272 ms) ADPCM loop
    const sampleRate = 11025;
    const pcm = new Float32Array(14000);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = 0.25 * Math.sin((2 * Math.PI * 750 * i) / sampleRate);
    }
    const extended = buildSeamlessSustainLoopPcm(pcm, sampleRate, 11004, 14000);
    expect(extended).not.toBeNull();
    expect(extended!.length / sampleRate).toBeGreaterThan(0.9);
    expect(extended!.every((s) => Number.isFinite(s))).toBe(true);

    // Already-long or tiny loops return null and keep native ADPCM loop points untouched
    expect(buildSeamlessSustainLoopPcm(pcm, sampleRate, 56, 14000)).toBeNull();
    expect(buildSeamlessSustainLoopPcm(new Float32Array(280), sampleRate, 28, 280)).toBeNull();

    // Sub-linear wheel weighting keeps 1-wheel kerb and 2-wheel off-track clearly audible at 100 km/h
    const kerb1w = computeVehicleSfxChannelTargets({
      speedMps: 100 / 3.6,
      wheels: [
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.03, surfaceType: 'kerb' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.03, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.03, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.03, surfaceType: 'asphalt' },
      ],
    });
    expect(kerb1w.kerbGain).toBeGreaterThan(0.45);

    const offTrack2w = computeVehicleSfxChannelTargets({
      speedMps: 100 / 3.6,
      wheels: [
        { grounded: true, slipRatio: 0.04, slipAngleRad: 0.03, surfaceType: 'grass' },
        { grounded: true, slipRatio: 0.04, slipAngleRad: 0.03, surfaceType: 'grass' },
        { grounded: true, slipRatio: 0.04, slipAngleRad: 0.03, surfaceType: 'gravel' },
        { grounded: true, slipRatio: 0.04, slipAngleRad: 0.03, surfaceType: 'gravel' },
      ],
    });
    expect(offTrack2w.grassGain).toBeGreaterThan(0.4);
    expect(offTrack2w.gravelGain).toBeGreaterThan(0.4);

    // Verify snappy kerb attack tau and equal-power gain normalization factor
    expect(VEHICLE_SFX_TYRE_SQUEAL_DUAL_VOICE_GAIN_SCALE).toBeCloseTo(Math.SQRT1_2, 6);
    const ctx = new MockSfxContext();
    const dest = new MockGain();
    const sfx = new VehicleSfx(ctx, dest, buildMockRaceSfxBank());
    sfx.update({
      speedMps: 100 / 3.6,
      wheels: [
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.03, surfaceType: 'kerb' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.03, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.03, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.03, surfaceType: 'asphalt' },
      ],
    });
    // Gain indices: 0=output, 1=squealA, 2=squealB, 3=gravel, 4=grass, 5=kerb, 6=wind
    expect(ctx.gains[5]!.gain.value).toBeGreaterThan(0.3);
    expect(ctx.gains[5]!.gain.lastTimeConstant).toBeCloseTo(VEHICLE_SFX_KERB_ATTACK_TAU_SECONDS, 6);
    sfx.dispose();
  });

  it('silences tyre squeal during normal traction and mild steering, attenuates unloaded wheels, and sounds clearly at limit/drift (M11.9)', () => {
    const degToRad = Math.PI / 180;

    // 1. Normal straight-line acceleration (slipRatio <= 0.28) and mild steering (slipAngle <= 7.8 deg) stay silent
    const straightAccel = computeVehicleSfxChannelTargets({
      speedMps: 28,
      wheels: [
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.5 * degToRad, normalForce: 3000, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 0.5 * degToRad, normalForce: 3000, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.25, slipAngleRad: 0.5 * degToRad, normalForce: 3400, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.25, slipAngleRad: 0.5 * degToRad, normalForce: 3400, surfaceType: 'asphalt' },
      ],
    });
    expect(straightAccel.tyreSquealGain).toBe(0);

    const mildSteer = computeVehicleSfxChannelTargets({
      speedMps: 30,
      wheels: [
        { grounded: true, slipRatio: 0.03, slipAngleRad: 6.5 * degToRad, normalForce: 2800, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.03, slipAngleRad: 6.5 * degToRad, normalForce: 3400, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.05, slipAngleRad: 4.5 * degToRad, normalForce: 2600, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.05, slipAngleRad: 4.5 * degToRad, normalForce: 3200, surfaceType: 'asphalt' },
      ],
    });
    expect(mildSteer.tyreSquealGain).toBe(0);

    // 2. Unloaded single wheel (low normalForce) is heavily attenuated compared to a loaded tyre at equal slip
    const unloadedWheel = computeVehicleSfxChannelTargets({
      speedMps: 28,
      wheels: [
        { grounded: true, slipRatio: 0.02, slipAngleRad: 2 * degToRad, normalForce: 3200, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 2 * degToRad, normalForce: 3200, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.65, slipAngleRad: 2 * degToRad, normalForce: 120, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.05, slipAngleRad: 2 * degToRad, normalForce: 3500, surfaceType: 'asphalt' },
      ],
    });
    const loadedWheel = computeVehicleSfxChannelTargets({
      speedMps: 28,
      wheels: [
        { grounded: true, slipRatio: 0.02, slipAngleRad: 2 * degToRad, normalForce: 3200, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.02, slipAngleRad: 2 * degToRad, normalForce: 3200, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.65, slipAngleRad: 2 * degToRad, normalForce: 3500, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.05, slipAngleRad: 2 * degToRad, normalForce: 3500, surfaceType: 'asphalt' },
      ],
    });
    expect(loadedWheel.tyreSquealGain).toBeGreaterThan(0.45);
    expect(unloadedWheel.tyreSquealGain).toBeLessThan(loadedWheel.tyreSquealGain * 0.15);

    // 3. Limit cornering (14 deg slip) and handbrake drift remain clearly audible
    const limitCorner = computeVehicleSfxChannelTargets({
      speedMps: 30,
      wheels: [
        { grounded: true, slipRatio: 0.05, slipAngleRad: 14 * degToRad, normalForce: 4200, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.05, slipAngleRad: 11 * degToRad, normalForce: 2200, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.08, slipAngleRad: 10 * degToRad, normalForce: 3800, surfaceType: 'asphalt' },
        { grounded: true, slipRatio: 0.08, slipAngleRad: 9 * degToRad, normalForce: 2100, surfaceType: 'asphalt' },
      ],
    });
    expect(limitCorner.tyreSquealGain).toBeGreaterThan(0.35);
  });
});
