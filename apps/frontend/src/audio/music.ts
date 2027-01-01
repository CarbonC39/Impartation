import type { ClientPluginAudioControls, ClientPluginMusicTrack } from '@impartation/shared';
import type { AudioMixer } from './mixer.js';

const DEFAULT_RAMP_MS = 180;

export interface MusicAudioElementLike {
  src: string;
  loop: boolean;
  volume: number;
  paused: boolean;
  preload?: string;
  play(): Promise<void> | void;
  pause(): void;
  load?(): void;
  removeAttribute?(name: string): void;
}

export interface MusicControllerDocument {
  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void;
}

export interface MusicControllerSnapshot {
  readonly bgmUrl: string | null;
  readonly bgmGain: number;
  readonly foregroundUrl: string | null;
  readonly foregroundGain: number;
  readonly foregroundWeight: number;
}

export interface MusicControllerOptions {
  createAudioElement?: () => MusicAudioElementLike;
  targetDocument?: MusicControllerDocument | null;
  rampMs?: number;
  requestAnimationFrame?: (callback: (timestamp: number) => void) => number;
  cancelAnimationFrame?: (handle: number) => void;
  now?: () => number;
}

interface NormalizedMusicTrack {
  readonly url: string;
  readonly loop: boolean;
  readonly weight: number;
}

function clampUnit(value: number, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

/**
 * Pure music crossfade calculation between Map BGM and a foreground spatial track.
 * Clamps all inputs to `[0, 1]`.
 */
export function computeMusicMix(
  effectiveMusicGain: number,
  bgmVolumeScale: number,
  foregroundWeight: number,
): { bgmGain: number; foregroundGain: number } {
  const music = clampUnit(effectiveMusicGain, 0);
  const bgmScale = clampUnit(bgmVolumeScale, 0);
  const weight = clampUnit(foregroundWeight, 0);
  return {
    bgmGain: music * bgmScale * (1 - weight),
    foregroundGain: music * weight,
  };
}

function defaultCreateAudioElement(): MusicAudioElementLike {
  if (typeof Audio === 'function') {
    return new Audio();
  }
  let volume = 1;
  let paused = true;
  return {
    src: '',
    loop: false,
    preload: 'auto',
    get volume() { return volume; },
    set volume(next: number) { volume = clampUnit(next, 0); },
    get paused() { return paused; },
    play() {
      paused = false;
    },
    pause() {
      paused = true;
    },
  };
}

function stopAudioElement(element: MusicAudioElementLike | undefined): void {
  if (!element) return;
  try {
    element.pause();
  } catch {
    // Ignore pause failures during teardown or mock playback.
  }
  try {
    element.volume = 0;
  } catch {
    // Ignore volume write errors on disposed mocks.
  }
  try {
    if (typeof element.removeAttribute === 'function') {
      element.removeAttribute('src');
    } else {
      element.src = '';
    }
    element.load?.();
  } catch {
    // Ignore unload failures.
  }
}

function writeVolume(element: MusicAudioElementLike | undefined, gain: number): void {
  if (!element) return;
  try {
    element.volume = clampUnit(gain, 0);
  } catch {
    // Ignore volume write errors on mocks.
  }
}

/**
 * Arbitrates Map BGM and plugin foreground spatial music (e.g. jukebox), ensuring at most
 * one foreground track plays at a time and smoothly crossfading Map BGM as foreground weight changes.
 */
export class MusicController {
  private readonly audioMixer: AudioMixer;
  private readonly createAudioElement: () => MusicAudioElementLike;
  private readonly doc?: MusicControllerDocument;
  private readonly raf?: (callback: (timestamp: number) => void) => number;
  private readonly caf?: (handle: number) => void;
  private readonly now: () => number;
  private readonly rampMs: number;
  private readonly abortController = new AbortController();
  private readonly unsubscribeMixer: () => void;
  private readonly pluginTracks = new Map<string, Map<string, NormalizedMusicTrack>>();
  private readonly musicDucks = new Map<symbol, number>();

  private bgmEl?: MusicAudioElementLike;
  private fgEl?: MusicAudioElementLike;
  private bgmUrl: string | null = null;
  private bgmVolumeScale = 1;
  private foregroundUrl: string | null = null;
  private foregroundWeight = 0;

  private bgmCurrentGain = 0;
  private fgCurrentGain = 0;
  private bgmTargetGain = 0;
  private fgTargetGain = 0;

  private bgmPendingRetry = false;
  private fgPendingRetry = false;

  private rampFrame?: number;
  private rampStartTime = 0;
  private rampFromBgm = 0;
  private rampFromFg = 0;

  private disposed = false;

  constructor(audioMixer: AudioMixer, options: MusicControllerOptions = {}) {
    this.audioMixer = audioMixer;
    this.createAudioElement = options.createAudioElement ?? defaultCreateAudioElement;
    this.doc = options.targetDocument === null
      ? undefined
      : options.targetDocument ?? (typeof document !== 'undefined' ? document : undefined);
    this.raf = options.requestAnimationFrame
      ?? (typeof requestAnimationFrame === 'function' ? cb => requestAnimationFrame(cb) : undefined);
    this.caf = options.cancelAnimationFrame
      ?? (typeof cancelAnimationFrame === 'function' ? id => cancelAnimationFrame(id) : undefined);
    this.now = options.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.rampMs = options.rampMs !== undefined
      ? Math.max(0, options.rampMs)
      : (this.raf ? DEFAULT_RAMP_MS : 0);

    this.unsubscribeMixer = this.audioMixer.subscribe(() => {
      if (this.disposed) return;
      this.applyMix(true);
    });

    if (this.doc) {
      const listenerOptions: AddEventListenerOptions = {
        signal: this.abortController.signal,
        capture: true,
      };
      const onGesture = () => {
        this.retryPendingPlayback();
      };
      this.doc.addEventListener('pointerdown', onGesture, listenerOptions);
      this.doc.addEventListener('keydown', onGesture, listenerOptions);
    }
  }

  setMapBgm(url: string | null, volumeScale = 1): void {
    if (this.disposed) return;
    const nextUrl = typeof url === 'string' && url.trim() ? url.trim() : null;
    this.bgmVolumeScale = clampUnit(volumeScale, 1);

    if (nextUrl === null) {
      this.bgmUrl = null;
      this.bgmPendingRetry = false;
      stopAudioElement(this.bgmEl);
      this.bgmEl = undefined;
      this.bgmCurrentGain = 0;
      this.applyMix(true);
      return;
    }

    const urlChanged = nextUrl !== this.bgmUrl || !this.bgmEl;
    this.bgmUrl = nextUrl;

    if (urlChanged) {
      this.bgmPendingRetry = false;
      if (!this.bgmEl) {
        this.bgmEl = this.createAudioElement();
      }
      this.bgmEl.loop = true;
      this.bgmEl.preload = 'auto';
      this.bgmEl.src = nextUrl;
      this.applyMix(true);
      this.tryPlay('bgm');
    } else {
      this.applyMix(true);
    }
  }

  setPluginTrack(pluginId: string, sourceId: string, track: ClientPluginMusicTrack | null): void {
    if (this.disposed) return;
    const normalizedUrl = track && typeof track.url === 'string' ? track.url.trim() : '';
    const weight = track ? clampUnit(track.weight, 0) : 0;

    if (!track || !normalizedUrl || weight <= 0) {
      const sources = this.pluginTracks.get(pluginId);
      if (!sources || !sources.delete(sourceId)) return;
      if (sources.size === 0) this.pluginTracks.delete(pluginId);
      this.reconcileForeground();
      return;
    }

    let sources = this.pluginTracks.get(pluginId);
    if (!sources) {
      sources = new Map<string, NormalizedMusicTrack>();
      this.pluginTracks.set(pluginId, sources);
    }
    sources.set(sourceId, {
      url: normalizedUrl,
      loop: Boolean(track.loop),
      weight,
    });
    this.reconcileForeground();
  }

  clearPluginTracks(pluginId: string): void {
    if (this.disposed) return;
    if (!this.pluginTracks.delete(pluginId)) return;
    this.reconcileForeground();
  }

  clearAllPluginTracks(): void {
    if (this.disposed) return;
    if (this.pluginTracks.size === 0 && !this.fgEl && this.foregroundUrl === null && this.foregroundWeight === 0) {
      return;
    }
    this.pluginTracks.clear();
    this.reconcileForeground();
  }

  getSnapshot(): MusicControllerSnapshot {
    return {
      bgmUrl: this.bgmUrl,
      bgmGain: this.bgmCurrentGain,
      foregroundUrl: this.foregroundUrl,
      foregroundGain: this.fgCurrentGain,
      foregroundWeight: this.foregroundWeight,
    };
  }

  pluginControls(pluginId: string, scope: 'map' | 'interaction'): ClientPluginAudioControls {
    const base = this.audioMixer.pluginControls();
    return {
      playSfx: base.playSfx,
      isSfxAudible: base.isSfxAudible,
      duckMusic: weight => this.duckMusic(weight),
      setMusicTrack: (sourceId, track) => {
        this.setPluginTrack(pluginId, `${scope}:${sourceId}`, track);
      },
    };
  }

  duckMusic(weight: number): () => void {
    if (this.disposed) return () => {};
    const token = Symbol();
    this.musicDucks.set(token, clampUnit(weight, 1));
    this.applyMix(false);
    return () => {
      if (this.musicDucks.delete(token)) this.applyMix(false);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelRamp();
    this.abortController.abort();
    this.unsubscribeMixer();
    this.pluginTracks.clear();
    this.musicDucks.clear();
    this.bgmPendingRetry = false;
    this.fgPendingRetry = false;
    stopAudioElement(this.bgmEl);
    stopAudioElement(this.fgEl);
    this.bgmEl = undefined;
    this.fgEl = undefined;
    this.bgmUrl = null;
    this.foregroundUrl = null;
    this.foregroundWeight = 0;
    this.bgmCurrentGain = 0;
    this.fgCurrentGain = 0;
    this.bgmTargetGain = 0;
    this.fgTargetGain = 0;
  }

  private pickForegroundTrack(): NormalizedMusicTrack | undefined {
    let best: NormalizedMusicTrack | undefined;
    let bestKey = '';
    for (const [pluginId, sources] of this.pluginTracks) {
      for (const [sourceId, track] of sources) {
        if (track.weight <= 0) continue;
        const key = `${pluginId}\0${sourceId}`;
        if (!best || track.weight > best.weight || (track.weight === best.weight && key < bestKey)) {
          best = track;
          bestKey = key;
        }
      }
    }
    return best;
  }

  private reconcileForeground(): void {
    const winner = this.pickForegroundTrack();
    if (!winner) {
      this.foregroundUrl = null;
      this.foregroundWeight = 0;
      this.fgPendingRetry = false;
      stopAudioElement(this.fgEl);
      this.fgEl = undefined;
      this.fgCurrentGain = 0;
      this.applyMix(false);
      return;
    }

    const urlChanged = winner.url !== this.foregroundUrl || !this.fgEl;
    this.foregroundUrl = winner.url;
    this.foregroundWeight = winner.weight;

    if (!this.fgEl) {
      this.fgEl = this.createAudioElement();
      this.fgEl.preload = 'auto';
      this.fgCurrentGain = 0;
    }
    this.fgEl.loop = winner.loop;

    if (urlChanged) {
      this.fgPendingRetry = false;
      this.fgEl.src = winner.url;
      this.applyMix(false);
      writeVolume(this.fgEl, this.fgCurrentGain);
      this.tryPlay('fg');
    } else {
      this.applyMix(false);
    }
  }

  private applyMix(immediate: boolean): void {
    const effectiveMusic = this.audioMixer.effectiveMusicGain();
    const bgmScale = this.bgmUrl ? this.bgmVolumeScale : 0;
    const fgWeight = this.foregroundUrl ? this.foregroundWeight : 0;
    const { bgmGain, foregroundGain } = computeMusicMix(effectiveMusic, bgmScale, fgWeight);

    const duckWeight = Math.min(1, ...this.musicDucks.values());
    this.bgmTargetGain = this.bgmUrl ? bgmGain * duckWeight : 0;
    this.fgTargetGain = this.foregroundUrl ? foregroundGain : 0;

    if (immediate || this.rampMs <= 0 || !this.raf) {
      this.cancelRamp();
      this.bgmCurrentGain = this.bgmTargetGain;
      this.fgCurrentGain = this.fgTargetGain;
      writeVolume(this.bgmEl, this.bgmCurrentGain);
      writeVolume(this.fgEl, this.fgCurrentGain);
      return;
    }

    if (
      Math.abs(this.bgmCurrentGain - this.bgmTargetGain) < 1e-4
      && Math.abs(this.fgCurrentGain - this.fgTargetGain) < 1e-4
    ) {
      this.cancelRamp();
      this.bgmCurrentGain = this.bgmTargetGain;
      this.fgCurrentGain = this.fgTargetGain;
      writeVolume(this.bgmEl, this.bgmCurrentGain);
      writeVolume(this.fgEl, this.fgCurrentGain);
      return;
    }

    this.cancelRamp();
    this.rampStartTime = this.now();
    this.rampFromBgm = this.bgmCurrentGain;
    this.rampFromFg = this.fgCurrentGain;

    const step = () => {
      this.rampFrame = undefined;
      if (this.disposed) return;
      const elapsed = Math.max(0, this.now() - this.rampStartTime);
      const t = Math.min(1, elapsed / this.rampMs);
      this.bgmCurrentGain = this.rampFromBgm + (this.bgmTargetGain - this.rampFromBgm) * t;
      this.fgCurrentGain = this.rampFromFg + (this.fgTargetGain - this.rampFromFg) * t;
      writeVolume(this.bgmEl, this.bgmCurrentGain);
      writeVolume(this.fgEl, this.fgCurrentGain);
      if (t < 1 && this.raf) {
        this.rampFrame = this.raf(step);
      }
    };

    this.rampFrame = this.raf(step);
  }

  private cancelRamp(): void {
    if (this.rampFrame !== undefined) {
      this.caf?.(this.rampFrame);
      this.rampFrame = undefined;
    }
  }

  private tryPlay(channel: 'bgm' | 'fg'): void {
    if (this.disposed) return;
    const element = channel === 'bgm' ? this.bgmEl : this.fgEl;
    const expectedUrl = channel === 'bgm' ? this.bgmUrl : this.foregroundUrl;
    if (!element || !expectedUrl) return;

    const markRetry = (pending: boolean) => {
      if (this.disposed) return;
      if (channel === 'bgm') {
        if (this.bgmEl === element && this.bgmUrl === expectedUrl) {
          this.bgmPendingRetry = pending;
        }
      } else if (this.fgEl === element && this.foregroundUrl === expectedUrl) {
        this.fgPendingRetry = pending;
      }
    };

    try {
      const result = element.play();
      if (result && typeof (result as Promise<void>).then === 'function') {
        void (result as Promise<void>).then(
          () => markRetry(false),
          () => markRetry(true),
        );
      } else {
        markRetry(false);
      }
    } catch {
      markRetry(true);
    }
  }

  private retryPendingPlayback(): void {
    if (this.disposed) return;
    if (this.bgmPendingRetry && this.bgmEl && this.bgmUrl) {
      this.tryPlay('bgm');
    }
    if (this.fgPendingRetry && this.fgEl && this.foregroundUrl) {
      this.tryPlay('fg');
    }
  }
}
