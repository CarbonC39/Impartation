import type { BuiltinSfxName, ClientPluginAudioControls } from '@impartation/shared';
import { playBuiltinSfx } from './sfx.js';

const STORAGE_KEY = 'virtual-workspace-audio-mixer';

const DEFAULT_MASTER = 1;
const DEFAULT_VOICE = 1;
const DEFAULT_MUSIC = 0.7;
const DEFAULT_SFX = 0.7;
const DEFAULT_PRESENCE_COOLDOWN_MS = 2500;
const DEFAULT_NOTIFY_COOLDOWN_MS = 600;

const SOCIAL_SFX = new Set<BuiltinSfxName>(['notify', 'presenceJoin', 'presenceLeave']);

export interface AudioMixerStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface AudioMixerDocument {
  readonly hidden: boolean;
  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void;
}

export interface AudioMixerState {
  readonly master: number;
  readonly voice: number;
  readonly music: number;
  readonly sfx: number;
  readonly muted: boolean;
  readonly focusDnd: boolean;
}

export interface PlaySfxOptions {
  /** Marks social/notification chimes that should be muted while Focus/DND is active. */
  social?: boolean;
  /** Allows playback while the document tab is hidden (e.g. background chat alert). */
  allowBackground?: boolean;
}

export interface AudioMixerOptions {
  targetDocument?: AudioMixerDocument | null;
  createAudioContext?: () => AudioContext | undefined;
  now?: () => number;
  storage?: AudioMixerStorage | null;
  presenceCooldownMs?: number;
  notifyCooldownMs?: number;
  playSfxImpl?: (context: AudioContext, destination: AudioNode, name: BuiltinSfxName) => void;
}

interface PersistedAudioPrefs {
  master?: unknown;
  voice?: unknown;
  music?: unknown;
  sfx?: unknown;
  muted?: unknown;
}

function clampGain(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const clamped = Math.max(0, Math.min(1, value));
  return Math.round(clamped * 100) / 100;
}

function defaultStorage(): AudioMixerStorage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

function defaultCreateAudioContext(): AudioContext | undefined {
  if (typeof AudioContext !== 'function') return undefined;
  return new AudioContext();
}

function setNodeGain(node: GainNode | undefined, value: number, currentTime: number): void {
  if (!node) return;
  if (typeof node.gain.setValueAtTime === 'function') {
    node.gain.setValueAtTime(value, currentTime);
  }
  try {
    node.gain.value = value;
  } catch {
    // Some Web Audio mocks omit a writable `.value` property.
  }
}

/**
 * Single 3-track audio mixer (`Master -> Voice / Music&Ambience / SFX`) with
 * persisted track volumes, Focus/DND social chime muting, autoplay unlock, and anti-burst cooldowns.
 */
export class AudioMixer {
  private readonly doc?: AudioMixerDocument;
  private readonly storage?: AudioMixerStorage;
  private readonly createAudioContext: () => AudioContext | undefined;
  private readonly now: () => number;
  private readonly presenceCooldownMs: number;
  private readonly notifyCooldownMs: number;
  private readonly playSfxImpl: (context: AudioContext, destination: AudioNode, name: BuiltinSfxName) => void;
  private readonly abortController = new AbortController();
  private readonly listeners = new Set<(state: AudioMixerState) => void>();
  private readonly lastPlayedAt = new Map<BuiltinSfxName, number>();

  private master = DEFAULT_MASTER;
  private voice = DEFAULT_VOICE;
  private music = DEFAULT_MUSIC;
  private sfx = DEFAULT_SFX;
  private muted = false;
  private focusDnd = false;

  private context?: AudioContext;
  private masterGain?: GainNode;
  private musicGain?: GainNode;
  private sfxGain?: GainNode;
  private disposed = false;

  constructor(options: AudioMixerOptions = {}) {
    this.doc = options.targetDocument === null
      ? undefined
      : options.targetDocument ?? (typeof document !== 'undefined' ? document : undefined);
    this.storage = options.storage === null
      ? undefined
      : options.storage ?? defaultStorage();
    this.createAudioContext = options.createAudioContext ?? defaultCreateAudioContext;
    this.now = options.now ?? (() => Date.now());
    this.presenceCooldownMs = Math.max(0, options.presenceCooldownMs ?? DEFAULT_PRESENCE_COOLDOWN_MS);
    this.notifyCooldownMs = Math.max(0, options.notifyCooldownMs ?? DEFAULT_NOTIFY_COOLDOWN_MS);
    this.playSfxImpl = options.playSfxImpl ?? playBuiltinSfx;

    this.loadPreferences();

    if (this.doc) {
      const listenerOptions: AddEventListenerOptions = {
        signal: this.abortController.signal,
        capture: true,
      };
      const onGesture = () => {
        this.unlock();
      };
      this.doc.addEventListener('pointerdown', onGesture, listenerOptions);
      this.doc.addEventListener('keydown', onGesture, listenerOptions);
    }
  }

  getState(): AudioMixerState {
    return {
      master: this.master,
      voice: this.voice,
      music: this.music,
      sfx: this.sfx,
      muted: this.muted,
      focusDnd: this.focusDnd,
    };
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean): void {
    const next = Boolean(muted);
    if (this.muted === next) return;
    this.muted = next;
    this.persistAndNotify();
  }

  toggleMuted(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  setMasterVolume(value: number): void {
    const next = clampGain(value, this.master);
    if (this.master === next) return;
    this.master = next;
    this.persistAndNotify();
  }

  setVoiceVolume(value: number): void {
    const next = clampGain(value, this.voice);
    if (this.voice === next) return;
    this.voice = next;
    this.persistAndNotify();
  }

  setMusicVolume(value: number): void {
    const next = clampGain(value, this.music);
    if (this.music === next) return;
    this.music = next;
    this.persistAndNotify();
  }

  setSfxVolume(value: number): void {
    const next = clampGain(value, this.sfx);
    if (this.sfx === next) return;
    this.sfx = next;
    this.persistAndNotify();
  }

  effectiveVoiceGain(): number {
    return this.muted ? 0 : Math.max(0, Math.min(1, this.master * this.voice));
  }

  effectiveMusicGain(): number {
    return this.muted ? 0 : Math.max(0, Math.min(1, this.master * this.music));
  }

  effectiveSfxGain(): number {
    return this.muted ? 0 : Math.max(0, Math.min(1, this.master * this.sfx));
  }

  setFocusDnd(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.focusDnd === next) return;
    this.focusDnd = next;
    this.notify();
  }

  isFocusDnd(): boolean {
    return this.focusDnd;
  }

  isSfxAudible(options?: PlaySfxOptions): boolean {
    if (this.disposed) return false;
    if (this.effectiveSfxGain() <= 0) return false;
    if (this.focusDnd && options?.social) return false;
    if (this.doc?.hidden && !options?.allowBackground) return false;
    return this.context?.state === 'running';
  }

  /** Lazily creates and resumes the shared Web Audio graph on user gesture. */
  unlock(): void {
    if (this.disposed) return;
    const context = this.ensureContext();
    if (!context) return;
    if (context.state === 'suspended' && typeof context.resume === 'function') {
      void context.resume().catch(() => {});
    }
  }

  /** Plays a synthesized built-in SFX if unlocked, audible, not hidden (unless allowed), and off cooldown. */
  playSfx(name: BuiltinSfxName, options?: PlaySfxOptions): boolean {
    if (this.disposed) return false;
    if (this.effectiveSfxGain() <= 0) return false;
    if (this.focusDnd && (options?.social || SOCIAL_SFX.has(name))) return false;
    if (this.doc?.hidden && !options?.allowBackground) return false;

    const context = this.context;
    const destination = this.sfxGain;
    if (!context || !destination || context.state !== 'running') return false;

    const cooldownMs = this.cooldownFor(name);
    const now = this.now();
    if (cooldownMs > 0) {
      const last = this.lastPlayedAt.get(name);
      if (last !== undefined && now - last < cooldownMs) return false;
    }

    this.lastPlayedAt.set(name, now);
    this.syncGains();
    try {
      this.playSfxImpl(context, destination, name);
      return true;
    } catch {
      return false;
    }
  }

  /** Shared music/ambience gain node routed into Master (for Phase 5 music/ambience plugins). */
  getMusicDestination(): GainNode | undefined {
    if (this.disposed) return undefined;
    if (!this.ensureContext()) return undefined;
    this.syncGains();
    return this.musicGain;
  }

  pluginControls(): Pick<ClientPluginAudioControls, 'playSfx' | 'isSfxAudible'> {
    return {
      playSfx: (name: BuiltinSfxName) => {
        this.playSfx(name);
      },
      isSfxAudible: () => this.isSfxAudible(),
    };
  }

  subscribe(listener: (state: AudioMixerState) => void): () => void {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abortController.abort();
    this.listeners.clear();
    this.lastPlayedAt.clear();
    const context = this.context;
    this.context = undefined;
    this.masterGain = undefined;
    this.musicGain = undefined;
    this.sfxGain = undefined;
    if (context && typeof context.close === 'function') {
      void context.close().catch(() => {});
    }
  }

  private cooldownFor(name: BuiltinSfxName): number {
    if (name === 'presenceJoin' || name === 'presenceLeave') return this.presenceCooldownMs;
    if (name === 'notify') return this.notifyCooldownMs;
    return 0;
  }

  private ensureContext(): AudioContext | undefined {
    if (this.disposed) return undefined;
    if (this.context) return this.context;
    let context: AudioContext | undefined;
    try {
      context = this.createAudioContext();
    } catch {
      return undefined;
    }
    if (!context) return undefined;
    try {
      const masterGain = context.createGain();
      const musicGain = context.createGain();
      const sfxGain = context.createGain();
      musicGain.connect(masterGain);
      sfxGain.connect(masterGain);
      masterGain.connect(context.destination);
      this.context = context;
      this.masterGain = masterGain;
      this.musicGain = musicGain;
      this.sfxGain = sfxGain;
      this.syncGains();
      return context;
    } catch {
      return undefined;
    }
  }

  private syncGains(): void {
    if (!this.context) return;
    const currentTime = this.context.currentTime;
    setNodeGain(this.masterGain, this.muted ? 0 : this.master, currentTime);
    setNodeGain(this.musicGain, this.music, currentTime);
    setNodeGain(this.sfxGain, this.sfx, currentTime);
  }

  private loadPreferences(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(STORAGE_KEY);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as PersistedAudioPrefs;
        if (parsed && typeof parsed === 'object') {
          this.master = clampGain(parsed.master, DEFAULT_MASTER);
          this.voice = clampGain(parsed.voice, DEFAULT_VOICE);
          this.music = clampGain(parsed.music, DEFAULT_MUSIC);
          this.sfx = clampGain(parsed.sfx, DEFAULT_SFX);
          if (typeof parsed.muted === 'boolean') this.muted = parsed.muted;
        }
      }
    } catch {
      // Storage may be unavailable or malformed; keep clean defaults.
    }
  }

  private persistPreferences(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify({
        master: this.master,
        voice: this.voice,
        music: this.music,
        sfx: this.sfx,
        muted: this.muted,
      }));
    } catch {
      // Preferences are optional.
    }
  }

  private persistAndNotify(): void {
    this.syncGains();
    this.persistPreferences();
    this.notify();
  }

  private notify(): void {
    if (this.disposed) return;
    const snapshot = this.getState();
    for (const listener of [...this.listeners]) {
      listener(snapshot);
    }
  }
}
