/**
 * Web Audio mixer with `master`, `sfx`, and `music` gain buses, lazy user-gesture `AudioContext`
 * unlock/resume, smooth mute/visibility silencing, and leak-free `dispose()` (`M11.7`).
 *
 * Uses structural Web Audio interfaces so unit tests run deterministically in headless Node while
 * remaining 100% assignable to native browser `AudioContext`.
 */

import type { AudioBufferLike } from './audioBuffer';
import {
  setAudioParamSmooth,
  type AudioNodeLike,
  type EngineAudioContextLike,
  type GainNodeLike,
} from './engineAudio';

/** Default gain levels (`0..1`) for the three mixer buses. */
export const AUDIO_MIXER_DEFAULT_MASTER_VOLUME = 0.85;
export const AUDIO_MIXER_DEFAULT_SFX_VOLUME = 1.0;
export const AUDIO_MIXER_DEFAULT_MUSIC_VOLUME = 0.75;

/** Exponential smoothing time constant (seconds) for mixer gain & mute ramps. */
export const AUDIO_MIXER_SMOOTH_TAU_SECONDS = 0.015;

export type AudioMixerContextState =
  | 'uninitialized'
  | 'suspended'
  | 'running'
  | 'closed'
  | 'interrupted';

/** Minimal structural subset of native `AudioContext` required by `AudioMixer`. */
export interface MixerAudioContextLike<TBuffer extends AudioBufferLike = AudioBufferLike>
  extends EngineAudioContextLike<TBuffer> {
  readonly state: 'suspended' | 'running' | 'closed' | 'interrupted';
  readonly destination: AudioNodeLike;
  resume(): Promise<void>;
  suspend?(): Promise<void>;
  close?(): Promise<void>;
}

/** Structural subset of `EventTarget` for attaching user-gesture unlock listeners. */
export interface GestureEventTargetLike {
  addEventListener(type: string, listener: () => void, options?: { capture?: boolean; passive?: boolean }): void;
  removeEventListener(type: string, listener: () => void, options?: { capture?: boolean }): void;
}

/** Structural subset of `Document` for `visibilitychange` background tab silencing. */
export interface VisibilityDocumentLike {
  readonly hidden: boolean;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface AudioMixerOptions<TBuffer extends AudioBufferLike = AudioBufferLike> {
  readonly initialMasterVolume?: number;
  readonly initialSfxVolume?: number;
  readonly initialMusicVolume?: number;
  readonly initialMuted?: boolean;
  readonly smoothTimeConstantSeconds?: number;
  /** Optional `AudioContext` factory override (defaults to `new globalThis.AudioContext()`). */
  readonly createContext?: () => MixerAudioContextLike<TBuffer> | null;
}

export interface AudioMixerSnapshot {
  readonly masterVolume: number;
  readonly sfxVolume: number;
  readonly musicVolume: number;
  readonly muted: boolean;
  readonly suspendedByVisibility: boolean;
  readonly unlocked: boolean;
  readonly contextState: AudioMixerContextState;
  readonly activeNodeCount: number;
  readonly disposed: boolean;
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

function defaultCreateNativeAudioContext(): MixerAudioContextLike<AudioBuffer> | null {
  if (typeof globalThis.AudioContext !== 'function') {
    return null;
  }
  try {
    return new globalThis.AudioContext();
  } catch {
    return null;
  }
}

/**
 * Application-wide Web Audio mixer (`master`, `sfx`, `music`) with strict user-gesture unlock,
 * background-tab `visibilitychange` suspension, global mute support, and clean teardown (`M11.7`).
 */
export class AudioMixer<TBuffer extends AudioBufferLike = AudioBufferLike> {
  private readonly createContext: () => MixerAudioContextLike<TBuffer> | null;
  private readonly smoothTau: number;
  private readonly listeners = new Set<(snapshot: AudioMixerSnapshot) => void>();
  private readonly unlockCallbacks = new Set<() => void>();

  private context: MixerAudioContextLike<TBuffer> | null = null;
  private masterGain: GainNodeLike | null = null;
  private sfxGain: GainNodeLike | null = null;
  private musicGain: GainNodeLike | null = null;

  private masterVolume: number;
  private sfxVolume: number;
  private musicVolume: number;
  private muted: boolean;
  private suspendedByVisibility = false;
  private disposed = false;

  private detachGestureTarget: (() => void) | null = null;
  private detachVisibilityDoc: (() => void) | null = null;

  public constructor(options: AudioMixerOptions<TBuffer> = {}) {
    this.masterVolume = clamp01(options.initialMasterVolume ?? AUDIO_MIXER_DEFAULT_MASTER_VOLUME);
    this.sfxVolume = clamp01(options.initialSfxVolume ?? AUDIO_MIXER_DEFAULT_SFX_VOLUME);
    this.musicVolume = clamp01(options.initialMusicVolume ?? AUDIO_MIXER_DEFAULT_MUSIC_VOLUME);
    this.muted = options.initialMuted === true;
    this.smoothTau = options.smoothTimeConstantSeconds ?? AUDIO_MIXER_SMOOTH_TAU_SECONDS;
    this.createContext =
      options.createContext ??
      (defaultCreateNativeAudioContext as unknown as () => MixerAudioContextLike<TBuffer> | null);
  }

  /**
   * Lazily initializes (or resumes) the `AudioContext` strictly in response to a user gesture.
   * Safe when Web Audio is unavailable or already unlocked; emits zero console warnings.
   */
  public unlockFromUserGesture(): boolean {
    if (this.disposed) {
      return false;
    }

    let newlyCreated = false;
    if (this.context === null) {
      const ctx = this.createContext();
      if (ctx === null) {
        return false;
      }
      this.context = ctx;
      this.masterGain = ctx.createGain();
      this.sfxGain = ctx.createGain();
      this.musicGain = ctx.createGain();

      this.sfxGain.connect(this.masterGain);
      this.musicGain.connect(this.masterGain);
      this.masterGain.connect(ctx.destination);

      this.applyBusGains(true);
      newlyCreated = true;
    }

    if (!this.suspendedByVisibility && this.context.state === 'suspended') {
      void Promise.resolve(this.context.resume())
        .then(() => {
          if (!this.disposed) {
            this.emitChange();
          }
        })
        .catch(() => {
          // Ignore autoplay-policy rejections silently until the next user gesture.
        });
    }

    if (newlyCreated) {
      for (const cb of [...this.unlockCallbacks]) {
        cb();
      }
      this.emitChange();
    }

    return true;
  }

  /**
   * Attaches `pointerdown` and `keydown` listeners on `target` to lazily unlock/resume Web Audio
   * on the first user interaction. Detaches cleanly on `dispose()`.
   */
  public attachUserGestureUnlock(target: GestureEventTargetLike): void {
    if (this.disposed) {
      return;
    }
    this.detachGestureTarget?.();
    const onGesture = (): void => {
      if (this.disposed) {
        return;
      }
      const ok = this.unlockFromUserGesture();
      if (ok && this.context !== null && this.context.state === 'running') {
        this.detachGestureTarget?.();
        this.detachGestureTarget = null;
      }
    };
    target.addEventListener('pointerdown', onGesture, { capture: true, passive: true });
    target.addEventListener('keydown', onGesture, { capture: true, passive: true });
    this.detachGestureTarget = () => {
      target.removeEventListener('pointerdown', onGesture, { capture: true });
      target.removeEventListener('keydown', onGesture, { capture: true });
    };
  }

  /**
   * Attaches a `visibilitychange` listener so hiding the browser tab smoothly silences and suspends
   * Web Audio (no background droning) and restores playback cleanly when returning.
   */
  public attachVisibilityHandler(doc: VisibilityDocumentLike): void {
    if (this.disposed) {
      return;
    }
    this.detachVisibilityDoc?.();
    const onVisibility = (): void => {
      if (this.disposed) {
        return;
      }
      this.setVisibilityHidden(doc.hidden);
    };
    doc.addEventListener('visibilitychange', onVisibility);
    this.detachVisibilityDoc = () => {
      doc.removeEventListener('visibilitychange', onVisibility);
    };
    if (doc.hidden) {
      this.setVisibilityHidden(true);
    }
  }

  public setVisibilityHidden(hidden: boolean): void {
    if (this.disposed || this.suspendedByVisibility === hidden) {
      return;
    }
    this.suspendedByVisibility = hidden;
    this.applyBusGains(false);

    if (this.context !== null) {
      if (hidden && typeof this.context.suspend === 'function' && this.context.state === 'running') {
        void Promise.resolve(this.context.suspend())
          .then(() => {
            if (!this.disposed) {
              this.emitChange();
            }
          })
          .catch(() => {
            // Ignore browser suspend errors.
          });
      } else if (!hidden && this.context.state === 'suspended') {
        void Promise.resolve(this.context.resume())
          .then(() => {
            if (!this.disposed) {
              this.emitChange();
            }
          })
          .catch(() => {
            // Ignore autoplay resume errors until next user gesture.
          });
      }
    }

    this.emitChange();
  }

  public getContext(): MixerAudioContextLike<TBuffer> | null {
    return this.disposed ? null : this.context;
  }

  public getMasterBus(): GainNodeLike | null {
    return this.disposed ? null : this.masterGain;
  }

  public getSfxBus(): GainNodeLike | null {
    return this.disposed ? null : this.sfxGain;
  }

  public getMusicBus(): GainNodeLike | null {
    return this.disposed ? null : this.musicGain;
  }

  public setMasterVolume(volume: number): void {
    if (this.disposed) {
      return;
    }
    const clamped = clamp01(volume);
    if (clamped === this.masterVolume) {
      return;
    }
    this.masterVolume = clamped;
    this.applyBusGains(false);
    this.emitChange();
  }

  public setSfxVolume(volume: number): void {
    if (this.disposed) {
      return;
    }
    const clamped = clamp01(volume);
    if (clamped === this.sfxVolume) {
      return;
    }
    this.sfxVolume = clamped;
    this.applyBusGains(false);
    this.emitChange();
  }

  public setMusicVolume(volume: number): void {
    if (this.disposed) {
      return;
    }
    const clamped = clamp01(volume);
    if (clamped === this.musicVolume) {
      return;
    }
    this.musicVolume = clamped;
    this.applyBusGains(false);
    this.emitChange();
  }

  public setMuted(muted: boolean): void {
    if (this.disposed || this.muted === muted) {
      return;
    }
    this.muted = muted;
    this.applyBusGains(false);
    this.emitChange();
  }

  public toggleMuted(): boolean {
    if (this.disposed) {
      return this.muted;
    }
    this.setMuted(!this.muted);
    return this.muted;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public onUnlocked(callback: () => void): () => void {
    if (this.disposed) {
      return () => {};
    }
    if (this.context !== null) {
      callback();
      return () => {};
    }
    this.unlockCallbacks.add(callback);
    return () => {
      this.unlockCallbacks.delete(callback);
    };
  }

  public subscribe(listener: (snapshot: AudioMixerSnapshot) => void): () => void {
    if (this.disposed) {
      return () => {};
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getActiveNodeCount(): number {
    if (this.disposed || this.context === null) {
      return 0;
    }
    return 3; // masterGain + sfxGain + musicGain
  }

  public getSnapshot(): AudioMixerSnapshot {
    return {
      masterVolume: this.masterVolume,
      sfxVolume: this.sfxVolume,
      musicVolume: this.musicVolume,
      muted: this.muted,
      suspendedByVisibility: this.suspendedByVisibility,
      unlocked: !this.disposed && this.context !== null,
      contextState: this.disposed
        ? 'closed'
        : this.context === null
          ? 'uninitialized'
          : this.context.state,
      activeNodeCount: this.getActiveNodeCount(),
      disposed: this.disposed,
    };
  }

  /**
   * Disconnects all bus nodes, closes the `AudioContext`, and detaches all listeners. Idempotent.
   */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.detachGestureTarget?.();
    this.detachGestureTarget = null;
    this.detachVisibilityDoc?.();
    this.detachVisibilityDoc = null;
    this.unlockCallbacks.clear();
    this.listeners.clear();

    for (const node of [this.sfxGain, this.musicGain, this.masterGain]) {
      if (node !== null) {
        try {
          node.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
      }
    }
    this.sfxGain = null;
    this.musicGain = null;
    this.masterGain = null;

    if (this.context !== null && typeof this.context.close === 'function') {
      void Promise.resolve(this.context.close()).catch(() => {
        // Ignore close errors.
      });
    }
    this.context = null;
  }

  private applyBusGains(immediate: boolean): void {
    if (this.context === null || this.masterGain === null || this.sfxGain === null || this.musicGain === null) {
      return;
    }
    const effectiveMaster = this.muted || this.suspendedByVisibility ? 0 : this.masterVolume;
    const now = this.context.currentTime;
    if (immediate) {
      this.masterGain.gain.value = effectiveMaster;
      this.sfxGain.gain.value = this.sfxVolume;
      this.musicGain.gain.value = this.musicVolume;
    } else {
      setAudioParamSmooth(this.masterGain.gain, effectiveMaster, now, this.smoothTau);
      setAudioParamSmooth(this.sfxGain.gain, this.sfxVolume, now, this.smoothTau);
      setAudioParamSmooth(this.musicGain.gain, this.musicVolume, now, this.smoothTau);
    }
  }

  private emitChange(): void {
    const snapshot = this.getSnapshot();
    for (const listener of [...this.listeners]) {
      listener(snapshot);
    }
  }
}
