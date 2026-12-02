import { describe, expect, it, vi } from 'vitest';
import {
  AUDIO_MIXER_DEFAULT_MASTER_VOLUME,
  AUDIO_MIXER_DEFAULT_MUSIC_VOLUME,
  AUDIO_MIXER_DEFAULT_SFX_VOLUME,
  AudioMixer,
  EngineAudio,
  VehicleSfx,
  type AudioBufferLike,
  type AudioNodeLike,
  type AudioParamLike,
  type GainNodeLike,
  type GestureEventTargetLike,
  type MixerAudioContextLike,
  type PlaybackAudioBufferSourceLike,
  type VisibilityDocumentLike,
} from '../../src/audio';
import {
  ENGN_HEADER_BYTES,
  ENGN_MAGIC_LE,
  ENGN_MAX_RPM_SENTINEL,
  SPU_ADPCM_FLAG_END,
  SPU_ADPCM_FLAG_LOOP_REPEAT,
  SPU_ADPCM_FLAG_LOOP_START,
  decodeEngnBankToFloat32,
} from '../../src/formats/audio';
import { InputManager } from '../../src/core/input';

// Compile-time check: native Web Audio AudioContext satisfies MixerAudioContextLike<AudioBuffer>.
type AssertNativeMixerContextAssignable =
  AudioContext extends MixerAudioContextLike<AudioBuffer> ? true : never;
const _nativeMixerContextCheck: AssertNativeMixerContextAssignable = true;
void _nativeMixerContextCheck;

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
  started = false;
  stopped = false;
  disconnected = false;
  connect(dest: AudioNodeLike): AudioNodeLike {
    return dest;
  }
  disconnect(): void {
    this.disconnected = true;
  }
  start(): void {
    this.started = true;
  }
  stop(): void {
    this.stopped = true;
  }
}

class MockMixerContext implements MixerAudioContextLike<MockBuffer> {
  state: 'suspended' | 'running' | 'closed' = 'suspended';
  currentTime = 0;
  readonly destination: AudioNodeLike = new MockGain();
  readonly gains: MockGain[] = [];
  readonly sources: MockSource[] = [];
  resumeCalls = 0;
  suspendCalls = 0;
  closeCalls = 0;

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
  async resume(): Promise<void> {
    this.resumeCalls += 1;
    this.state = 'running';
  }
  async suspend(): Promise<void> {
    this.suspendCalls += 1;
    this.state = 'suspended';
  }
  async close(): Promise<void> {
    this.closeCalls += 1;
    this.state = 'closed';
  }
}

class MockGestureTarget implements GestureEventTargetLike {
  readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  fire(type: string): void {
    for (const cb of [...(this.listeners.get(type) ?? [])]) {
      cb();
    }
  }
}

class MockVisibilityDoc implements VisibilityDocumentLike {
  hidden = false;
  readonly listeners = new Set<() => void>();

  addEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.add(listener);
  }
  removeEventListener(_type: 'visibilitychange', listener: () => void): void {
    this.listeners.delete(listener);
  }
  setHidden(next: boolean): void {
    this.hidden = next;
    for (const cb of [...this.listeners]) {
      cb();
    }
  }
}

function buildMinimalEngnBytes(): Uint8Array {
  const adpcmOffset = ENGN_HEADER_BYTES + 16;
  const out = new Uint8Array(adpcmOffset + 48);
  const dv = new DataView(out.buffer);
  dv.setUint32(0x00, ENGN_MAGIC_LE, true);
  dv.setUint32(0x08, adpcmOffset, true);
  dv.setUint32(0x10, 48, true);
  dv.setUint32(0x14, adpcmOffset, true);
  dv.setUint32(0x18, 1, true);
  dv.setUint32(0x1c, ENGN_HEADER_BYTES, true);
  dv.setUint16(0x30, 2000, true);
  dv.setUint16(0x32, 0, true);
  dv.setUint16(0x34, ENGN_MAX_RPM_SENTINEL, true);
  dv.setUint16(0x36, 12000, true);
  dv.setUint16(0x38, 2048, true);
  out[adpcmOffset + 16] = 0x02;
  out[adpcmOffset + 17] = SPU_ADPCM_FLAG_LOOP_START | SPU_ADPCM_FLAG_LOOP_REPEAT;
  out[adpcmOffset + 32] = 0x02;
  out[adpcmOffset + 33] = SPU_ADPCM_FLAG_END | SPU_ADPCM_FLAG_LOOP_REPEAT;
  return out;
}

describe('M11.7 AudioMixer buses, lazy user-gesture unlock, visibility silence & node lifecycle', () => {
  it('defers AudioContext creation until first user gesture and wires master/sfx/music buses', async () => {
    const mockCtx = new MockMixerContext();
    const factory = vi.fn(() => mockCtx);
    const mixer = new AudioMixer({ createContext: factory });

    // Never allocates AudioContext before user interaction
    expect(factory).not.toHaveBeenCalled();
    expect(mixer.getContext()).toBeNull();
    expect(mixer.getSnapshot().contextState).toBe('uninitialized');
    expect(mixer.getActiveNodeCount()).toBe(0);

    const unlockedCb = vi.fn();
    mixer.onUnlocked(unlockedCb);

    const gestureTarget = new MockGestureTarget();
    mixer.attachUserGestureUnlock(gestureTarget);
    gestureTarget.fire('pointerdown');

    expect(factory).toHaveBeenCalledTimes(1);
    expect(unlockedCb).toHaveBeenCalledTimes(1);
    expect(mockCtx.resumeCalls).toBe(1);
    expect(mixer.getActiveNodeCount()).toBe(3);

    const snap = mixer.getSnapshot();
    expect(snap.masterVolume).toBe(AUDIO_MIXER_DEFAULT_MASTER_VOLUME);
    expect(snap.sfxVolume).toBe(AUDIO_MIXER_DEFAULT_SFX_VOLUME);
    expect(snap.musicVolume).toBe(AUDIO_MIXER_DEFAULT_MUSIC_VOLUME);
    expect(mockCtx.gains[0]?.gain.value).toBeCloseTo(AUDIO_MIXER_DEFAULT_MASTER_VOLUME, 6);
    expect(mockCtx.gains[1]?.gain.value).toBeCloseTo(AUDIO_MIXER_DEFAULT_SFX_VOLUME, 6);
    expect(mockCtx.gains[2]?.gain.value).toBeCloseTo(AUDIO_MIXER_DEFAULT_MUSIC_VOLUME, 6);

    // Volume adjustments & mute toggle
    mixer.setMasterVolume(0.5);
    mixer.setSfxVolume(0.7);
    mixer.setMusicVolume(0.4);
    expect(mockCtx.gains[0]?.gain.value).toBeCloseTo(0.5, 6);
    expect(mockCtx.gains[1]?.gain.value).toBeCloseTo(0.7, 6);
    expect(mockCtx.gains[2]?.gain.value).toBeCloseTo(0.4, 6);

    mixer.toggleMuted();
    expect(mixer.isMuted()).toBe(true);
    expect(mockCtx.gains[0]?.gain.value).toBe(0);

    mixer.toggleMuted();
    expect(mixer.isMuted()).toBe(false);
    expect(mockCtx.gains[0]?.gain.value).toBeCloseTo(0.5, 6);

    // Visibility hide silences & suspends cleanly; visible resumes cleanly
    const visDoc = new MockVisibilityDoc();
    mixer.attachVisibilityHandler(visDoc);
    await Promise.resolve(); // settle resume
    expect(mockCtx.state).toBe('running');

    visDoc.setHidden(true);
    expect(mockCtx.gains[0]?.gain.value).toBe(0);
    expect(mockCtx.suspendCalls).toBe(1);
    expect(mixer.getSnapshot().suspendedByVisibility).toBe(true);

    visDoc.setHidden(false);
    expect(mockCtx.gains[0]?.gain.value).toBeCloseTo(0.5, 6);
    expect(mockCtx.resumeCalls).toBe(2);

    // Clean idempotent disposal releases all nodes, closes context, and detaches listeners
    mixer.dispose();
    mixer.dispose();
    expect(mixer.getActiveNodeCount()).toBe(0);
    expect(mockCtx.closeCalls).toBe(1);
    expect(mockCtx.gains.every((g) => g.disconnected)).toBe(true);
    expect(visDoc.listeners.size).toBe(0);
  });

  it('toggles mute across all four InputManager contexts via KeyM action', () => {
    const mixer = new AudioMixer({ createContext: () => new MockMixerContext() });
    const input = new InputManager({ initialContext: 'menu' });

    for (const ctx of ['menu', 'viewer', 'freecam', 'race'] as const) {
      input.setContext(ctx);
      const before = mixer.isMuted();
      input.handleKeyEvent({ type: 'keydown', code: 'KeyM', repeat: false });
      expect(input.isActionActive('mute')).toBe(true);
      mixer.toggleMuted();
      expect(mixer.isMuted()).toBe(!before);
      input.handleKeyEvent({ type: 'keyup', code: 'KeyM', repeat: false });
      expect(input.isActionActive('mute')).toBe(false);
    }

    mixer.dispose();
  });

  it('leaks zero audio nodes across 50 simulated car switches and final teardown', () => {
    const mockCtx = new MockMixerContext();
    const mixer = new AudioMixer({ createContext: () => mockCtx });
    mixer.unlockFromUserGesture();

    const sfxBus = mixer.getSfxBus()!;
    const bank = decodeEngnBankToFloat32(buildMinimalEngnBytes());

    let activeEngine: EngineAudio<MockBuffer> | null = null;
    for (let i = 0; i < 50; i += 1) {
      activeEngine?.dispose();
      activeEngine = new EngineAudio(mockCtx, sfxBus, bank);
      activeEngine.update({ rpm: 2000 + i * 50, throttle: 0.6 });
    }
    expect(activeEngine?.getActiveNodeCount()).toBe(4);
    activeEngine?.dispose();
    expect(activeEngine?.getActiveNodeCount()).toBe(0);

    // Verify all 50 created engine sources were stopped & disconnected cleanly
    expect(mockCtx.sources.length).toBe(50);
    expect(mockCtx.sources.every((s) => s.stopped && s.disconnected)).toBe(true);

    // Ensure VehicleSfx also compiles against MixerAudioContextLike and disposes cleanly
    const sfx = new VehicleSfx(mockCtx, sfxBus, {
      bank: {
        byteLength: 64,
        headerSize: 40,
        adpcmSize: 16,
        adpcmOffset: 40,
        toneCount: 0,
        toneTableOffset: 40,
        programCount: 0,
        programTableOffset: 40,
        tones: [],
        programs: [],
        singleKeyToneCount: 0,
        rangeKeyToneCount: 0,
        kind: 'unknown',
        warnings: [],
      },
      tones: [],
    });
    sfx.dispose();
    expect(sfx.getActiveNodeCount()).toBe(0);

    mixer.dispose();
    expect(mixer.getActiveNodeCount()).toBe(0);
  });
});
