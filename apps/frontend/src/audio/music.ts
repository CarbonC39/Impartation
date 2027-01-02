import type {
  ClientPluginAudioControls,
  ClientPluginMusicStatus,
  ClientPluginMusicTrack,
} from '@impartation/shared';
import type { AudioMixer } from './mixer.js';

const DEFAULT_RAMP_MS = 180;
const RESYNC_DRIFT_SECONDS = 0.5;

export interface MusicAudioElementLike {
  src: string;
  loop: boolean;
  volume: number;
  paused: boolean;
  preload?: string;
  currentTime?: number;
  readonly duration?: number;
  readonly readyState?: number;
  play(): Promise<void> | void;
  pause(): void;
  load?(): void;
  removeAttribute?(name: string): void;
  addEventListener?(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void;
  removeEventListener?(type: string, listener: (event: Event) => void, options?: EventListenerOptions): void;
}

export interface MusicControllerDocument {
  readonly hidden?: boolean;
  readonly visibilityState?: string;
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
  serverNow?: () => number;
}

interface NormalizedMusicTrack {
  readonly pluginId: string;
  readonly sourceId: string;
  readonly url: string;
  readonly playbackId?: string;
  readonly startedAt?: number;
  readonly durationMs?: number;
  readonly loop: boolean;
  readonly weight: number;
}

function clampUnit(value: number, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(1, value));
}

function playbackKey(track: NormalizedMusicTrack): string {
  return JSON.stringify([
    track.pluginId,
    track.url,
    track.playbackId ?? null,
    track.playbackId ? null : (track.startedAt ?? null),
  ]);
}

function classifyPlayError(error: unknown): 'ignore' | 'blocked' | 'error' {
  const name = error && typeof error === 'object' && 'name' in error && typeof error.name === 'string'
    ? error.name
    : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (name === 'AbortError') return 'ignore';
  if (name === 'NotSupportedError' || /NotSupportedError|MEDIA_ERR/i.test(message)) return 'error';
  return 'blocked';
}

function isSeekable(element: MusicAudioElementLike): boolean {
  return element.readyState === undefined || element.readyState >= 1;
}

function effectiveMediaDurationSec(
  track: Pick<ClientPluginMusicTrack, 'durationMs'>,
  mediaDurationSec?: number,
): number | undefined {
  if (typeof mediaDurationSec === 'number' && Number.isFinite(mediaDurationSec) && mediaDurationSec > 0) {
    return mediaDurationSec;
  }
  if (typeof track.durationMs === 'number' && Number.isFinite(track.durationMs) && track.durationMs > 0) {
    return track.durationMs / 1000;
  }
  return undefined;
}

/**
 * Pure seek calculation for timeline-synced tracks using server milliseconds.
 * Returns `undefined` when the track has no `startedAt` timestamp.
 */
export function computeTrackSeekSeconds(
  track: Pick<ClientPluginMusicTrack, 'startedAt' | 'durationMs' | 'loop'>,
  serverNowMs: number,
  mediaDurationSec?: number,
): number | undefined {
  if (
    typeof track.startedAt !== 'number'
    || !Number.isFinite(track.startedAt)
    || !Number.isFinite(serverNowMs)
  ) {
    return undefined;
  }
  const elapsedMs = Math.max(0, serverNowMs - track.startedAt);
  const hasMediaDuration = typeof mediaDurationSec === 'number' && Number.isFinite(mediaDurationSec) && mediaDurationSec > 0;
  const hasTrackDuration = typeof track.durationMs === 'number' && Number.isFinite(track.durationMs) && track.durationMs > 0;

  if (track.loop) {
    const cycleMs = hasTrackDuration
      ? track.durationMs!
      : (hasMediaDuration ? mediaDurationSec! * 1000 : undefined);
    const offsetSec = cycleMs !== undefined ? (elapsedMs % cycleMs) / 1000 : elapsedMs / 1000;
    if (hasMediaDuration) {
      return offsetSec >= mediaDurationSec! ? offsetSec % mediaDurationSec! : offsetSec;
    }
    return offsetSec;
  }

  const offsetSec = elapsedMs / 1000;
  if (hasMediaDuration) {
    return Math.min(offsetSec, mediaDurationSec!);
  }
  if (hasTrackDuration) {
    return Math.min(offsetSec, track.durationMs! / 1000);
  }
  return offsetSec;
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
    currentTime: 0,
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

function writeCurrentTime(element: MusicAudioElementLike | undefined, seconds: number): void {
  if (!element || !Number.isFinite(seconds)) return;
  try {
    element.currentTime = Math.max(0, seconds);
  } catch {
    // Ignore seek failures on unseekable streams or mocks.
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
  private readonly configuredServerNow?: () => number;
  private readonly rampMs: number;
  private readonly abortController = new AbortController();
  private readonly unsubscribeMixer: () => void;
  private readonly pluginTracks = new Map<string, Map<string, NormalizedMusicTrack>>();
  private readonly musicDucks = new Map<symbol, number>();
  private readonly statusListeners = new Map<string, Set<(status: ClientPluginMusicStatus) => void>>();
  private readonly lastPluginStatus = new Map<string, ClientPluginMusicStatus>();

  private clockOverride?: { token: symbol; serverNow: () => number };

  private bgmEl?: MusicAudioElementLike;
  private fgEl?: MusicAudioElementLike;
  private bgmUrl: string | null = null;
  private bgmVolumeScale = 1;
  private foregroundTrack?: NormalizedMusicTrack;
  private foregroundUrl: string | null = null;
  private foregroundPlaybackKey: string | null = null;
  private foregroundWeight = 0;

  private fgGeneration = 0;
  private fgPlaybackAbort?: AbortController;
  private fgStatus: ClientPluginMusicStatus = 'idle';
  private fgFailed = false;
  private fgSeekPending = false;
  private fgResetSeekIfUnscheduled = false;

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
    this.configuredServerNow = options.serverNow;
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
      this.doc.addEventListener('visibilitychange', () => {
        this.handleVisibilityChange();
      }, { signal: this.abortController.signal });
    }
  }

  /**
   * Attaches a room server clock source for timeline-synced foreground tracks.
   * Returns a detach callback scoped to this attachment.
   */
  attachServerClock(serverNow: () => number): () => void {
    const token = Symbol();
    this.clockOverride = { token, serverNow };
    return () => {
      if (this.clockOverride?.token === token) {
        this.clockOverride = undefined;
      }
    };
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
    const playbackId = typeof track.playbackId === 'string' && track.playbackId.trim()
      ? track.playbackId.trim()
      : undefined;
    const startedAt = typeof track.startedAt === 'number' && Number.isFinite(track.startedAt)
      ? track.startedAt
      : undefined;
    const durationMs = typeof track.durationMs === 'number' && Number.isFinite(track.durationMs) && track.durationMs > 0
      ? track.durationMs
      : undefined;

    sources.set(sourceId, {
      pluginId,
      sourceId,
      url: normalizedUrl,
      playbackId,
      startedAt,
      durationMs,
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

  onPluginMusicStatus(
    pluginId: string,
    listener: (status: ClientPluginMusicStatus) => void,
  ): () => void {
    if (this.disposed) return () => {};
    let listeners = this.statusListeners.get(pluginId);
    if (!listeners) {
      listeners = new Set();
      this.statusListeners.set(pluginId, listeners);
    }
    listeners.add(listener);
    const current = this.statusForPlugin(pluginId);
    this.lastPluginStatus.set(pluginId, current);
    this.safeInvokeStatus(listener, current);
    return () => {
      const currentListeners = this.statusListeners.get(pluginId);
      if (!currentListeners) return;
      currentListeners.delete(listener);
      if (currentListeners.size === 0) {
        this.statusListeners.delete(pluginId);
        this.lastPluginStatus.delete(pluginId);
      }
    };
  }

  retryPluginPlayback(pluginId: string): void {
    if (this.disposed) return;
    if (this.bgmPendingRetry && this.bgmEl && this.bgmUrl) {
      this.tryPlay('bgm');
    }
    const track = this.foregroundTrack;
    if (!track || track.pluginId !== pluginId || !this.fgEl) return;

    if (this.fgFailed || this.fgStatus === 'error') {
      this.startForegroundPlayback(track, true, true);
      return;
    }

    if (this.fgStatus === 'blocked' || this.fgPendingRetry || this.fgEl.paused) {
      this.lastPluginStatus.delete(pluginId);
      this.armOrApplySeek(this.fgEl, track, this.fgGeneration, false);
      this.tryPlay('fg', this.fgGeneration);
      return;
    }

    this.resyncForegroundIfDrifted(this.fgEl, track);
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
      onMusicStatus: listener => this.onPluginMusicStatus(pluginId, listener),
      retryPlayback: () => this.retryPluginPlayback(pluginId),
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
    this.fgGeneration++;
    this.fgPlaybackAbort?.abort();
    this.fgPlaybackAbort = undefined;
    this.cancelRamp();
    this.abortController.abort();
    this.unsubscribeMixer();
    this.pluginTracks.clear();
    this.musicDucks.clear();
    this.statusListeners.clear();
    this.lastPluginStatus.clear();
    this.clockOverride = undefined;
    this.bgmPendingRetry = false;
    this.fgPendingRetry = false;
    this.fgFailed = false;
    this.fgStatus = 'idle';
    this.fgSeekPending = false;
    stopAudioElement(this.bgmEl);
    stopAudioElement(this.fgEl);
    this.bgmEl = undefined;
    this.fgEl = undefined;
    this.bgmUrl = null;
    this.foregroundTrack = undefined;
    this.foregroundUrl = null;
    this.foregroundPlaybackKey = null;
    this.foregroundWeight = 0;
    this.bgmCurrentGain = 0;
    this.fgCurrentGain = 0;
    this.bgmTargetGain = 0;
    this.fgTargetGain = 0;
  }

  private currentServerNow(): number {
    return this.clockOverride?.serverNow() ?? this.configuredServerNow?.() ?? Date.now();
  }

  private statusForPlugin(pluginId: string): ClientPluginMusicStatus {
    if (this.disposed || this.foregroundTrack?.pluginId !== pluginId) return 'idle';
    return this.fgStatus;
  }

  private safeInvokeStatus(listener: (status: ClientPluginMusicStatus) => void, status: ClientPluginMusicStatus): void {
    try {
      listener(status);
    } catch {
      // Isolate plugin callback errors from audio controller state.
    }
  }

  private notifyPluginStatus(pluginId: string): void {
    const listeners = this.statusListeners.get(pluginId);
    if (!listeners) return;
    const next = this.statusForPlugin(pluginId);
    if (this.lastPluginStatus.get(pluginId) === next) return;
    this.lastPluginStatus.set(pluginId, next);
    for (const listener of [...listeners]) {
      this.safeInvokeStatus(listener, next);
    }
  }

  private notifyPluginStatuses(): void {
    for (const pluginId of [...this.statusListeners.keys()]) {
      this.notifyPluginStatus(pluginId);
    }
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
      this.fgGeneration++;
      this.fgPlaybackAbort?.abort();
      this.fgPlaybackAbort = undefined;
      this.foregroundTrack = undefined;
      this.foregroundUrl = null;
      this.foregroundPlaybackKey = null;
      this.foregroundWeight = 0;
      this.fgPendingRetry = false;
      this.fgFailed = false;
      this.fgStatus = 'idle';
      this.fgSeekPending = false;
      stopAudioElement(this.fgEl);
      this.fgEl = undefined;
      this.fgCurrentGain = 0;
      this.applyMix(false);
      this.notifyPluginStatuses();
      return;
    }

    const previousPluginId = this.foregroundTrack?.pluginId;
    const nextKey = playbackKey(winner);
    const sameElement = Boolean(this.fgEl);
    const isSameUrl = sameElement && winner.url === this.foregroundUrl;
    const playbackChanged = !sameElement || nextKey !== this.foregroundPlaybackKey;

    this.foregroundTrack = winner;
    this.foregroundWeight = winner.weight;

    if (!this.fgEl) {
      this.fgEl = this.createAudioElement();
      this.fgEl.preload = 'auto';
      this.fgCurrentGain = 0;
    }
    this.fgEl.loop = winner.loop;

    if (playbackChanged) {
      this.foregroundUrl = winner.url;
      this.foregroundPlaybackKey = nextKey;
      this.startForegroundPlayback(winner, isSameUrl, false);
      if (previousPluginId && previousPluginId !== winner.pluginId) {
        this.notifyPluginStatus(previousPluginId);
      }
    } else {
      this.applyMix(false);
      this.notifyPluginStatuses();
    }
  }

  private startForegroundPlayback(
    track: NormalizedMusicTrack,
    isSameUrl: boolean,
    forceReload: boolean,
  ): void {
    const el = this.fgEl;
    if (!el) return;

    const gen = ++this.fgGeneration;
    this.fgPlaybackAbort?.abort();
    const playbackAbort = new AbortController();
    this.fgPlaybackAbort = playbackAbort;

    const wasFailed = this.fgFailed || this.fgStatus === 'error';
    this.fgPendingRetry = false;
    this.fgFailed = false;
    this.fgStatus = 'idle';
    this.lastPluginStatus.delete(track.pluginId);
    this.fgSeekPending = true;
    this.fgResetSeekIfUnscheduled = isSameUrl;

    const listenerOpts: AddEventListenerOptions = { signal: playbackAbort.signal };
    const onSeekReady = () => {
      if (this.disposed || this.fgEl !== el || this.fgGeneration !== gen) return;
      if (!this.fgSeekPending || !isSeekable(el)) return;
      this.applyForegroundSeek(el, track, this.fgResetSeekIfUnscheduled);
    };
    const onError = () => {
      if (this.disposed || this.fgEl !== el || this.fgGeneration !== gen) return;
      this.markForegroundError(el);
    };
    const onPlaying = () => {
      if (this.disposed || this.fgEl !== el || this.fgGeneration !== gen) return;
      if (this.fgFailed) return;
      this.fgPendingRetry = false;
      this.fgStatus = 'playing';
      if (this.fgSeekPending && isSeekable(el)) {
        this.applyForegroundSeek(el, track, this.fgResetSeekIfUnscheduled);
      }
      this.applyMix(false);
      this.notifyPluginStatuses();
    };

    el.addEventListener?.('loadedmetadata', onSeekReady, listenerOpts);
    el.addEventListener?.('canplay', onSeekReady, listenerOpts);
    el.addEventListener?.('error', onError, listenerOpts);
    el.addEventListener?.('playing', onPlaying, listenerOpts);

    const needsLoad = !isSameUrl || forceReload || wasFailed || el.readyState === 0;
    if (needsLoad) {
      el.src = track.url;
      if (forceReload || (isSameUrl && (wasFailed || el.readyState === 0))) {
        try {
          el.load?.();
        } catch {
          // Ignore load errors on minimal mocks.
        }
      }
    }

    if (isSeekable(el)) {
      this.applyForegroundSeek(el, track, isSameUrl);
    }

    this.applyMix(false);
    writeVolume(el, this.fgCurrentGain);
    this.tryPlay('fg', gen);
  }

  private armOrApplySeek(
    el: MusicAudioElementLike,
    track: NormalizedMusicTrack,
    gen: number,
    resetIfUnscheduled: boolean,
  ): void {
    if (this.fgGeneration !== gen) return;
    this.fgSeekPending = true;
    this.fgResetSeekIfUnscheduled = resetIfUnscheduled;
    if (isSeekable(el)) {
      this.applyForegroundSeek(el, track, resetIfUnscheduled);
    }
  }

  private applyForegroundSeek(
    el: MusicAudioElementLike,
    track: NormalizedMusicTrack,
    resetIfUnscheduled: boolean,
  ): void {
    this.fgSeekPending = false;
    const target = computeTrackSeekSeconds(track, this.currentServerNow(), el.duration);
    const nextSeconds = target ?? (resetIfUnscheduled ? 0 : undefined);
    if (nextSeconds !== undefined) {
      writeCurrentTime(el, nextSeconds);
    }
  }

  private markForegroundError(el: MusicAudioElementLike): void {
    try {
      el.pause();
    } catch {
      // Ignore pause errors on failed audio elements.
    }
    this.fgPendingRetry = false;
    this.fgFailed = true;
    this.fgStatus = 'error';
    this.applyMix(false);
    this.notifyPluginStatuses();
  }

  private handleVisibilityChange(): void {
    if (this.disposed || !this.doc) return;
    if (this.doc.hidden === true || this.doc.visibilityState === 'hidden') return;
    const track = this.foregroundTrack;
    const el = this.fgEl;
    if (!track || !el) return;
    if (this.fgFailed || this.fgStatus === 'error' || this.fgStatus === 'blocked' || this.fgPendingRetry) return;

    const target = this.resyncForegroundIfDrifted(el, track);
    if (el.paused) {
      const duration = effectiveMediaDurationSec(track, el.duration);
      const alreadyEnded = !track.loop && target !== undefined && duration !== undefined && target >= duration;
      if (!alreadyEnded) {
        this.tryPlay('fg', this.fgGeneration);
      }
    }
  }

  private resyncForegroundIfDrifted(el: MusicAudioElementLike, track: NormalizedMusicTrack): number | undefined {
    const target = computeTrackSeekSeconds(track, this.currentServerNow(), el.duration);
    if (target === undefined) return undefined;
    if (!isSeekable(el)) {
      this.fgSeekPending = true;
      return target;
    }
    const current = typeof el.currentTime === 'number' && Number.isFinite(el.currentTime) ? el.currentTime : 0;
    if (el.paused || Math.abs(current - target) >= RESYNC_DRIFT_SECONDS) {
      writeCurrentTime(el, target);
    }
    return target;
  }

  private applyMix(immediate: boolean): void {
    const effectiveMusic = this.audioMixer.effectiveMusicGain();
    const duckWeight = Math.min(1, ...this.musicDucks.values());
    const bgmScale = this.bgmUrl ? this.bgmVolumeScale : 0;
    const fgWeight = this.foregroundUrl && !this.fgFailed ? this.foregroundWeight : 0;
    const { bgmGain, foregroundGain } = computeMusicMix(effectiveMusic * duckWeight, bgmScale, fgWeight);

    this.bgmTargetGain = this.bgmUrl ? bgmGain : 0;
    this.fgTargetGain = this.foregroundUrl && !this.fgFailed ? foregroundGain : 0;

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

  private tryPlay(channel: 'bgm' | 'fg', fgGen?: number): void {
    if (this.disposed) return;
    const element = channel === 'bgm' ? this.bgmEl : this.fgEl;
    const expectedUrl = channel === 'bgm' ? this.bgmUrl : this.foregroundUrl;
    const expectedGen = channel === 'fg' ? (fgGen ?? this.fgGeneration) : 0;
    if (!element || !expectedUrl) return;

    const onSuccess = () => {
      if (this.disposed) return;
      if (channel === 'bgm') {
        if (this.bgmEl === element && this.bgmUrl === expectedUrl) {
          this.bgmPendingRetry = false;
        }
        return;
      }
      if (this.fgEl !== element || this.fgGeneration !== expectedGen || this.fgFailed) return;
      this.fgPendingRetry = false;
      this.fgStatus = 'playing';
      if (this.fgSeekPending && this.foregroundTrack && isSeekable(element)) {
        this.applyForegroundSeek(element, this.foregroundTrack, this.fgResetSeekIfUnscheduled);
      }
      this.applyMix(false);
      this.notifyPluginStatuses();
    };

    const onFailure = (error: unknown) => {
      if (this.disposed) return;
      if (channel === 'bgm') {
        if (this.bgmEl === element && this.bgmUrl === expectedUrl) {
          this.bgmPendingRetry = true;
        }
        return;
      }
      if (this.fgEl !== element || this.fgGeneration !== expectedGen || this.fgFailed) return;
      const kind = classifyPlayError(error);
      if (kind === 'ignore') return;
      if (kind === 'error') {
        this.markForegroundError(element);
        return;
      }
      this.fgPendingRetry = true;
      this.fgStatus = 'blocked';
      this.notifyPluginStatuses();
    };

    try {
      const result = element.play();
      if (result && typeof (result as Promise<void>).then === 'function') {
        void (result as Promise<void>).then(onSuccess, onFailure);
      } else {
        onSuccess();
      }
    } catch (error) {
      onFailure(error);
    }
  }

  private retryPendingPlayback(): void {
    if (this.disposed) return;
    if (this.bgmPendingRetry && this.bgmEl && this.bgmUrl) {
      this.tryPlay('bgm');
    }
    if (this.fgPendingRetry && this.fgEl && this.foregroundUrl && this.foregroundTrack && !this.fgFailed) {
      this.armOrApplySeek(this.fgEl, this.foregroundTrack, this.fgGeneration, false);
      this.tryPlay('fg', this.fgGeneration);
    }
  }
}
