import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { BuiltinSfxName, PresenceEvent, PresenceEventKind } from '@impartation/shared';
import {
  AudioMixer,
  type AudioMixerDocument,
  type AudioMixerState,
  type AudioMixerStorage,
} from '../../frontend/src/audio/mixer.js';
import { playBuiltinSfx } from '../../frontend/src/audio/sfx.js';
import { PresenceFeed, formatPresenceBatch } from '../../frontend/src/presenceFeed.js';
import {
  StatusController,
  type PlayerStatusSnapshot,
  type StatusControllerDocument,
} from '../../frontend/src/statusController.js';

class MemoryStorage implements AudioMixerStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

class FakeAudioDocument extends EventTarget implements AudioMixerDocument {
  hidden = false;
}

interface RecordedTone {
  type: OscillatorType;
  frequency: number;
  startedAt: number;
  stoppedAt: number;
}

interface FakeGainNodeLike {
  gain: {
    value: number;
    setValueAtTime(value: number, time: number): void;
    exponentialRampToValueAtTime(value: number, time: number): void;
  };
  connectedTo: unknown[];
  connect(target: unknown): unknown;
}

class FakeAudioContext {
  state: AudioContextState = 'running';
  currentTime = 1.5;
  readonly destination = { kind: 'destination' };
  readonly gains: FakeGainNodeLike[] = [];
  readonly tones: RecordedTone[] = [];
  resumeCalls = 0;
  closed = false;

  createGain(): GainNode {
    const node: FakeGainNodeLike = {
      gain: {
        value: 1,
        setValueAtTime: (value: number) => {
          node.gain.value = value;
        },
        exponentialRampToValueAtTime: (value: number) => {
          node.gain.value = value;
        },
      },
      connectedTo: [],
      connect(target: unknown) {
        this.connectedTo.push(target);
        return target;
      },
    };
    this.gains.push(node);
    return node as unknown as GainNode;
  }

  createOscillator(): OscillatorNode {
    const tone: RecordedTone = { type: 'sine', frequency: 0, startedAt: -1, stoppedAt: -1 };
    const osc = {
      get type() { return tone.type; },
      set type(value: OscillatorType) { tone.type = value; },
      frequency: {
        get value() { return tone.frequency; },
        set value(value: number) { tone.frequency = value; },
      },
      connect: () => undefined,
      start: (when = 0) => {
        tone.startedAt = when;
        this.tones.push(tone);
      },
      stop: (when = 0) => {
        tone.stoppedAt = when;
      },
    };
    return osc as unknown as OscillatorNode;
  }

  async resume(): Promise<void> {
    this.resumeCalls++;
    this.state = 'running';
  }

  async close(): Promise<void> {
    this.closed = true;
    this.state = 'closed';
  }
}

class FakeTimers {
  private nextId = 1;
  private readonly entries = new Map<number, { fn: () => void; ms: number; dueAt: number }>();
  now = 0;

  readonly setTimeout = (fn: () => void, ms: number): ReturnType<typeof globalThis.setTimeout> => {
    const id = this.nextId++;
    this.entries.set(id, { fn, ms, dueAt: this.now + ms });
    return id as unknown as ReturnType<typeof globalThis.setTimeout>;
  };

  readonly clearTimeout = (handle: ReturnType<typeof globalThis.setTimeout>): void => {
    this.entries.delete(handle as unknown as number);
  };

  get pendingCount(): number {
    return this.entries.size;
  }

  advance(ms: number): void {
    const target = this.now + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestDue = Infinity;
      for (const [id, entry] of this.entries) {
        if (entry.dueAt <= target && entry.dueAt < earliestDue) {
          earliestDue = entry.dueAt;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const entry = this.entries.get(earliestId)!;
      this.entries.delete(earliestId);
      this.now = entry.dueAt;
      entry.fn();
    }
    this.now = target;
  }
}

describe('AudioMixer & procedural SFX', () => {
  test('computes 3-track effective gains, clamps/persists values, and preserves sliders across mute', () => {
    const storage = new MemoryStorage();
    const doc = new FakeAudioDocument();
    const states: AudioMixerState[] = [];
    const mixer = new AudioMixer({ targetDocument: doc, storage, createAudioContext: () => undefined });
    const unsubscribe = mixer.subscribe(state => states.push(state));

    assert.deepEqual(mixer.getState(), {
      master: 1,
      voice: 1,
      music: 0.7,
      sfx: 0.7,
      muted: false,
      focusDnd: false,
    });
    assert.equal(mixer.effectiveVoiceGain(), 1);
    assert.equal(mixer.effectiveMusicGain(), 0.7);
    assert.equal(mixer.effectiveSfxGain(), 0.7);

    mixer.setMasterVolume(0.5);
    mixer.setVoiceVolume(0.8);
    mixer.setMusicVolume(0.6);
    mixer.setSfxVolume(1.5); // clamped to 1
    assert.equal(mixer.effectiveVoiceGain(), 0.4);
    assert.equal(mixer.effectiveMusicGain(), 0.3);
    assert.equal(mixer.effectiveSfxGain(), 0.5);

    // Muting zeroes all effective gains while preserving individual slider percentages.
    assert.equal(mixer.toggleMuted(), true);
    assert.equal(mixer.isMuted(), true);
    assert.equal(mixer.effectiveVoiceGain(), 0);
    assert.equal(mixer.effectiveMusicGain(), 0);
    assert.equal(mixer.effectiveSfxGain(), 0);
    assert.equal(mixer.getState().master, 0.5);
    assert.equal(mixer.getState().voice, 0.8);
    assert.equal(mixer.getState().music, 0.6);
    assert.equal(mixer.getState().sfx, 1);

    assert.equal(mixer.toggleMuted(), false);
    assert.equal(mixer.effectiveVoiceGain(), 0.4);
    assert.equal(mixer.effectiveMusicGain(), 0.3);
    assert.equal(mixer.effectiveSfxGain(), 0.5);
    assert.equal(states.length, 6);

    // Persisted values reload into a new instance cleanly.
    const reloaded = new AudioMixer({ targetDocument: doc, storage, createAudioContext: () => undefined });
    assert.deepEqual(reloaded.getState(), {
      master: 0.5,
      voice: 0.8,
      music: 0.6,
      sfx: 1,
      muted: false,
      focusDnd: false,
    });

    unsubscribe();
    mixer.dispose();
    reloaded.dispose();
  });

  test('Focus DND suppresses social chimes without affecting UI clicks, voice gain, or music gain', () => {
    const doc = new FakeAudioDocument();
    const fakeCtx = new FakeAudioContext();
    const played: BuiltinSfxName[] = [];
    let clock = 10_000;
    const mixer = new AudioMixer({
      targetDocument: doc,
      storage: null,
      now: () => clock,
      createAudioContext: () => fakeCtx as unknown as AudioContext,
      playSfxImpl: (_ctx, _dest, name) => { played.push(name); },
    });

    // Unlock via pointer gesture.
    doc.dispatchEvent(new Event('pointerdown'));
    mixer.setFocusDnd(true);
    assert.equal(mixer.isFocusDnd(), true);
    assert.equal(mixer.effectiveVoiceGain(), 1);
    assert.equal(mixer.effectiveMusicGain(), 0.7);

    assert.equal(mixer.playSfx('notify', { social: true, allowBackground: true }), false);
    assert.equal(mixer.playSfx('presenceJoin', { social: true }), false);
    assert.equal(mixer.playSfx('presenceLeave'), false);
    assert.equal(mixer.playSfx('uiClick', { social: true }), false);

    // Non-social UI SFX still play cleanly while in Focus/DND.
    assert.equal(mixer.playSfx('uiClick'), true);
    assert.equal(mixer.playSfx('modalOpen'), true);
    assert.equal(mixer.playSfx('modalClose'), true);
    assert.deepEqual(played, ['uiClick', 'modalOpen', 'modalClose']);

    mixer.setFocusDnd(false);
    clock += 5000;
    assert.equal(mixer.playSfx('notify', { social: true }), true);
    assert.equal(mixer.playSfx('presenceJoin', { social: true }), true);
    assert.deepEqual(played, ['uiClick', 'modalOpen', 'modalClose', 'notify', 'presenceJoin']);
    mixer.dispose();
  });

  test('drops SFX while locked or hidden without queueing and enforces anti-burst cooldowns', () => {
    const doc = new FakeAudioDocument();
    const fakeCtx = new FakeAudioContext();
    fakeCtx.state = 'suspended';
    const played: BuiltinSfxName[] = [];
    let clock = 1000;
    let createCalls = 0;

    const mixer = new AudioMixer({
      targetDocument: doc,
      storage: null,
      now: () => clock,
      presenceCooldownMs: 2500,
      notifyCooldownMs: 600,
      createAudioContext: () => {
        createCalls++;
        return fakeCtx as unknown as AudioContext;
      },
      playSfxImpl: (_ctx, _dest, name) => { played.push(name); },
    });

    // Before first gesture: no AudioContext created and SFX dropped cleanly (never queued).
    assert.equal(mixer.playSfx('presenceJoin'), false);
    assert.equal(mixer.playSfx('notify', { allowBackground: true }), false);
    assert.equal(createCalls, 0);
    assert.deepEqual(played, []);

    // First gesture creates context and resumes it; earlier dropped chimes never replay.
    doc.dispatchEvent(new Event('keydown'));
    assert.equal(createCalls, 1);
    assert.equal(fakeCtx.resumeCalls, 1);
    assert.equal(fakeCtx.state, 'running');
    assert.deepEqual(played, []);

    // Hidden tab drops non-background SFX cleanly without queueing.
    doc.hidden = true;
    assert.equal(mixer.playSfx('presenceJoin'), false);
    assert.equal(mixer.playSfx('uiClick'), false);
    assert.equal(mixer.playSfx('notify', { social: true, allowBackground: true }), true);
    assert.deepEqual(played, ['notify']);

    // Tabbing back does not replay earlier hidden-tab chimes.
    doc.hidden = false;
    assert.deepEqual(played, ['notify']);

    // Cooldown prevents rapid bursts per event kind.
    clock += 300;
    assert.equal(mixer.playSfx('notify', { social: true }), false);
    clock += 300;
    assert.equal(mixer.playSfx('notify', { social: true }), true);

    assert.equal(mixer.playSfx('presenceJoin'), true);
    clock += 1000;
    assert.equal(mixer.playSfx('presenceJoin'), false);
    // Distinct presence kind (leave) is tracked independently from join.
    assert.equal(mixer.playSfx('presenceLeave'), true);
    clock += 1500;
    assert.equal(mixer.playSfx('presenceJoin'), true);

    // Plugin controls and music destination share the same audio graph.
    const pluginAudio = mixer.pluginControls();
    assert.equal(pluginAudio.isSfxAudible(), true);
    pluginAudio.playSfx('uiClick');
    assert.equal(played.at(-1), 'uiClick');
    assert.equal(mixer.getMusicDestination(), fakeCtx.gains[1] as unknown as GainNode);

    mixer.dispose();
    assert.equal(fakeCtx.closed, true);
    assert.equal(pluginAudio.isSfxAudible(), false);
  });

  test('dispose removes unlock listeners and playBuiltinSfx synthesizes all built-in sounds', () => {
    const doc = new FakeAudioDocument();
    let createCalls = 0;
    const mixer = new AudioMixer({
      targetDocument: doc,
      storage: null,
      createAudioContext: () => {
        createCalls++;
        return new FakeAudioContext() as unknown as AudioContext;
      },
    });

    mixer.dispose();
    mixer.dispose();
    doc.dispatchEvent(new Event('pointerdown'));
    doc.dispatchEvent(new Event('keydown'));
    assert.equal(createCalls, 0);

    const ctx = new FakeAudioContext();
    const destination = ctx.createGain();
    const names: BuiltinSfxName[] = ['uiClick', 'modalOpen', 'modalClose', 'notify', 'presenceJoin', 'presenceLeave'];
    for (const name of names) {
      const before = ctx.tones.length;
      playBuiltinSfx(ctx as unknown as AudioContext, destination, name);
      assert.ok(ctx.tones.length > before, `Expected oscillators for ${name}`);
    }
  });
});

describe('PresenceFeed', () => {
  const makeEvent = (kind: PresenceEventKind, userId: string, name: string, index = 1): PresenceEvent => ({
    id: `evt-${index}`,
    kind,
    userId,
    name,
    sentAt: 1000 + index,
  });

  test('sound and visibility can be toggled independently and hiding cancels the pending batch', () => {
    const timers = new FakeTimers();
    const lines: string[] = [];
    const chimes: string[] = [];
    const feed = new PresenceFeed({
      soundEnabled: false,
      visible: false,
      onLine: text => lines.push(text),
      audioMixer: { playSfx: name => { chimes.push(name); return true; } },
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    feed.push(makeEvent('join', 'u1', 'Hidden'));
    assert.equal(timers.pendingCount, 0);
    assert.deepEqual(chimes, []);
    feed.setVisible(true);
    feed.push(makeEvent('join', 'u2', 'Silent'));
    timers.advance(1200);
    assert.deepEqual(lines, ['Silent 加入了空间']);
    assert.deepEqual(chimes, []);

    feed.setSoundEnabled(true);
    feed.push(makeEvent('join', 'u3', 'Pending'));
    assert.equal(timers.pendingCount, 1);
    feed.setVisible(false);
    assert.equal(timers.pendingCount, 0);
    feed.push(makeEvent('leave', 'u4', 'Sound only'));
    feed.setVisible(true);
    timers.advance(1200);
    assert.deepEqual(lines, ['Silent 加入了空间']);
    assert.deepEqual(chimes, ['presenceLeave']);

    feed.push(makeEvent('join', 'u5', 'Visible'));
    feed.setSoundEnabled(false);
    timers.advance(1200);
    assert.deepEqual(lines, ['Silent 加入了空间', 'Visible 加入了空间']);
    assert.deepEqual(chimes, ['presenceLeave']);
    feed.dispose();
  });

  test('formats single join/leave and coalesces 2-person and 3+-person bursts within the batch window', () => {
    assert.equal(formatPresenceBatch('join', ['小明']), '小明 加入了空间');
    assert.equal(formatPresenceBatch('leave', ['小明']), '小明 离开了空间');
    assert.equal(formatPresenceBatch('join', ['小明', '小红']), '小明、小红 加入了空间');
    assert.equal(formatPresenceBatch('join', ['小明', '小红', '小李']), '小明、小红 等 3 人加入了空间');
    assert.equal(formatPresenceBatch('leave', ['小明', '小红', '小李', '小周']), '小明、小红 等 4 人离开了空间');

    const timers = new FakeTimers();
    const lines: { text: string; kind: PresenceEventKind }[] = [];
    const chimes: { name: BuiltinSfxName; social?: boolean }[] = [];
    const feed = new PresenceFeed({
      batchWindowMs: 1200,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      onLine: (text, kind) => lines.push({ text, kind }),
      audioMixer: {
        playSfx: (name, options) => {
          chimes.push({ name, social: options?.social });
          return true;
        },
      },
    });

    // Single join
    feed.push(makeEvent('join', 'u1', '小明', 1));
    assert.equal(lines.length, 0);
    timers.advance(1199);
    assert.equal(lines.length, 0);
    timers.advance(1);
    assert.deepEqual(lines, [{ text: '小明 加入了空间', kind: 'join' }]);
    assert.deepEqual(chimes, [{ name: 'presenceJoin', social: true }]);

    // Two-person join burst
    feed.push(makeEvent('join', 'u1', '小明', 2));
    timers.advance(400);
    feed.push(makeEvent('join', 'u2', '小红', 3));
    timers.advance(800);
    assert.equal(lines.at(-1)?.text, '小明、小红 加入了空间');
    assert.equal(chimes.length, 2);

    // 3+-person leave burst (with duplicate userId deduplicated)
    feed.push(makeEvent('leave', 'u1', '小明', 4));
    feed.push(makeEvent('leave', 'u2', '小红', 5));
    feed.push(makeEvent('leave', 'u2', '小红', 6));
    feed.push(makeEvent('leave', 'u3', '小李', 7));
    timers.advance(1200);
    assert.deepEqual(lines.at(-1), { text: '小明、小红 等 3 人离开了空间', kind: 'leave' });
    assert.deepEqual(chimes.at(-1), { name: 'presenceLeave', social: true });

    feed.dispose();
  });

  test('preserves join vs leave ordering when kinds interleave and clears timers on dispose', () => {
    const timers = new FakeTimers();
    const lines: string[] = [];
    const feed = new PresenceFeed({
      batchWindowMs: 1200,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      onLine: text => lines.push(text),
    });

    feed.push(makeEvent('join', 'u1', '小明', 1));
    timers.advance(300);
    // Different kind flushes the pending join immediately before batching the leave.
    feed.push(makeEvent('leave', 'u2', '小红', 2));
    assert.deepEqual(lines, ['小明 加入了空间']);
    assert.equal(timers.pendingCount, 1);

    timers.advance(1200);
    assert.deepEqual(lines, ['小明 加入了空间', '小红 离开了空间']);

    // Pending batch is cancelled silently on dispose.
    feed.push(makeEvent('join', 'u3', '小李', 3));
    assert.equal(timers.pendingCount, 1);
    feed.dispose();
    assert.equal(timers.pendingCount, 0);
    timers.advance(5000);
    assert.deepEqual(lines, ['小明 加入了空间', '小红 离开了空间']);
  });
});

class FakeStatusDocument extends EventTarget implements StatusControllerDocument {
  hidden = false;
  focused = true;
  hasFocus(): boolean {
    return this.focused;
  }
}

describe('StatusController', () => {
  test('disabled blur and zero idle schedule no timers, and settings changes replace pending timers', () => {
    const timers = new FakeTimers();
    const win = new EventTarget();
    const doc = new FakeStatusDocument();
    const changes: boolean[] = [];
    const controller = new StatusController({
      blurEnabled: false, blurDelayMs: 100, idleMs: 0, targetWindow: win, targetDocument: doc,
      setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
      onChange: status => changes.push(status.away),
    });
    doc.focused = false;
    win.dispatchEvent(new Event('blur'));
    assert.equal(timers.pendingCount, 0);
    timers.advance(100);
    assert.equal(controller.isAway(), false);

    controller.updateConfig({ blurEnabled: true });
    timers.advance(50);
    controller.updateConfig({ blurDelayMs: 200 });
    timers.advance(199);
    assert.equal(controller.isAway(), false);
    timers.advance(1);
    assert.equal(controller.isAway(), true);
    controller.updateConfig({ blurEnabled: false, idleMs: 400 });
    assert.equal(controller.isAway(), false);

    timers.advance(100);
    controller.updateConfig({ idleMs: 50 });
    timers.advance(49);
    assert.equal(controller.isAway(), false);
    timers.advance(1);
    assert.equal(controller.isAway(), true);
    controller.updateConfig({ idleMs: -1 });
    win.dispatchEvent(new Event('pointerdown'));
    assert.deepEqual(changes, [true, false, true, false]);
    assert.equal(timers.pendingCount, 0);
    controller.dispose();
  });

  test('debounces window blur/hidden, clears away immediately on focus, and handles idle timeout/activity', () => {
    const timers = new FakeTimers();
    const win = new EventTarget();
    const doc = new FakeStatusDocument();
    const changes: PlayerStatusSnapshot[] = [];
    const sent: PlayerStatusSnapshot[] = [];
    let connected = true;

    const controller = new StatusController({
      blurDelayMs: 1500,
      idleMs: 180_000,
      isConnected: () => connected,
      sendStatus: status => sent.push(status),
      onChange: status => changes.push(status),
      targetWindow: win,
      targetDocument: doc,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    assert.equal(controller.isAway(), false);
    assert.equal(controller.isFocus(), false);

    // Brief blur shorter than debounce does not flip away.
    doc.focused = false;
    win.dispatchEvent(new Event('blur'));
    timers.advance(1000);
    assert.equal(controller.isAway(), false);
    doc.focused = true;
    win.dispatchEvent(new Event('focus'));
    timers.advance(2000);
    assert.equal(controller.isAway(), false);
    assert.deepEqual(sent, []);

    // Sustained blur flips away after 1500ms, then clears immediately on focus.
    doc.focused = false;
    win.dispatchEvent(new Event('blur'));
    timers.advance(1499);
    assert.equal(controller.isAway(), false);
    timers.advance(1);
    assert.equal(controller.isAway(), true);
    assert.deepEqual(sent, [{ away: true, focus: false }]);

    doc.focused = true;
    win.dispatchEvent(new Event('focus'));
    assert.equal(controller.isAway(), false);
    assert.deepEqual(sent, [
      { away: true, focus: false },
      { away: false, focus: false },
    ]);

    // Inactivity timeout sets away after idleMs; activity clears immediately.
    timers.advance(179_999);
    assert.equal(controller.isAway(), false);
    timers.advance(1);
    assert.equal(controller.isAway(), true);
    assert.deepEqual(sent.at(-1), { away: true, focus: false });

    win.dispatchEvent(new Event('pointerdown'));
    assert.equal(controller.isAway(), false);
    assert.deepEqual(sent.at(-1), { away: false, focus: false });

    // Focus toggle is independent of away and sync() re-pushes after reconnect.
    assert.equal(controller.toggleFocus(), true);
    assert.equal(controller.isFocus(), true);
    assert.deepEqual(sent.at(-1), { away: false, focus: true });

    connected = false;
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    timers.advance(1500);
    assert.equal(controller.isAway(), true);
    assert.equal(controller.isFocus(), true);
    // Disconnected change triggers local onChange without sending while offline.
    assert.deepEqual(changes.at(-1), { away: true, focus: true });
    const sentCountBeforeReconnect = sent.length;

    // Reconnect recovery re-syncs authoritative status immediately.
    connected = true;
    controller.sync();
    assert.equal(sent.length, sentCountBeforeReconnect + 1);
    assert.deepEqual(sent.at(-1), { away: true, focus: true });

    // Dispose cleans up all timers and listeners.
    controller.dispose();
    controller.dispose();
    assert.equal(timers.pendingCount, 0);
    const changesAfterDispose = changes.length;
    controller.toggleFocus();
    doc.hidden = false;
    doc.focused = true;
    win.dispatchEvent(new Event('focus'));
    win.dispatchEvent(new Event('keydown'));
    timers.advance(300_000);
    assert.equal(changes.length, changesAfterDispose);
  });

  test('registers activity listeners in capture phase so typing inside ToolWindow still resets idle timer', () => {
    const timers = new FakeTimers();
    const doc = new FakeStatusDocument();
    const recordedOptions = new Map<string, AddEventListenerOptions | undefined>();
    const captureListeners = new Map<string, Set<(event: Event) => void>>();
    const bubbleListeners = new Map<string, Set<(event: Event) => void>>();

    const win = {
      addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions) {
        recordedOptions.set(type, options);
        const bucket = options?.capture ? captureListeners : bubbleListeners;
        let set = bucket.get(type);
        if (!set) {
          set = new Set();
          bucket.set(type, set);
        }
        set.add(listener);
        options?.signal?.addEventListener('abort', () => set.delete(listener), { once: true });
      },
      // Simulate a ToolWindow shadow host stopping bubble propagation after the capture phase.
      dispatchThroughToolHost(type: string) {
        const event = new Event(type, { bubbles: true });
        for (const listener of [...(captureListeners.get(type) ?? [])]) listener(event);
        event.stopPropagation();
        if (!event.cancelBubble) {
          for (const listener of [...(bubbleListeners.get(type) ?? [])]) listener(event);
        }
      },
    };

    const controller = new StatusController({
      idleMs: 1000,
      targetWindow: win,
      targetDocument: doc,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });

    for (const type of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) {
      assert.equal(recordedOptions.get(type)?.capture, true, `${type} listener must use capture phase`);
      assert.equal(recordedOptions.get(type)?.passive, true, `${type} listener must be passive`);
    }

    timers.advance(800);
    assert.equal(controller.isAway(), false);
    // Keydown inside ToolWindow stops propagation on the bubble phase, but capture listener resets idle timer.
    win.dispatchThroughToolHost('keydown');
    timers.advance(800);
    assert.equal(controller.isAway(), false);
    timers.advance(200);
    assert.equal(controller.isAway(), true);

    // Subsequent keydown in ToolWindow clears idle away immediately.
    win.dispatchThroughToolHost('keydown');
    assert.equal(controller.isAway(), false);

    controller.dispose();
  });
});
