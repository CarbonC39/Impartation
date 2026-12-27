import type { BuiltinSfxName } from '@impartation/shared';

interface ToneSpec {
  readonly type: OscillatorType;
  readonly frequency: number;
  readonly startOffset: number;
  readonly duration: number;
  readonly attack: number;
  readonly peakGain: number;
}

const SFX_PATTERNS: Record<BuiltinSfxName, readonly ToneSpec[]> = {
  // Subtle crisp soft tap for UI interactions.
  uiClick: [
    { type: 'triangle', frequency: 660, startOffset: 0, duration: 0.045, attack: 0.004, peakGain: 0.06 },
  ],
  // Gentle rising two-note chime (C5 -> E5).
  modalOpen: [
    { type: 'sine', frequency: 523.25, startOffset: 0, duration: 0.11, attack: 0.01, peakGain: 0.065 },
    { type: 'sine', frequency: 659.25, startOffset: 0.065, duration: 0.15, attack: 0.012, peakGain: 0.075 },
  ],
  // Gentle falling two-note chime (E5 -> C5).
  modalClose: [
    { type: 'sine', frequency: 659.25, startOffset: 0, duration: 0.09, attack: 0.01, peakGain: 0.06 },
    { type: 'sine', frequency: 523.25, startOffset: 0.055, duration: 0.13, attack: 0.012, peakGain: 0.055 },
  ],
  // Soft warm single-note chat ping (A5).
  notify: [
    { type: 'sine', frequency: 880, startOffset: 0, duration: 0.16, attack: 0.015, peakGain: 0.11 },
  ],
  // Airy warm rising chime (G5 -> B5), very quiet.
  presenceJoin: [
    { type: 'sine', frequency: 783.99, startOffset: 0, duration: 0.13, attack: 0.014, peakGain: 0.045 },
    { type: 'sine', frequency: 987.77, startOffset: 0.075, duration: 0.18, attack: 0.016, peakGain: 0.05 },
  ],
  // Soft muted falling tone (G5 -> D5), very quiet.
  presenceLeave: [
    { type: 'triangle', frequency: 783.99, startOffset: 0, duration: 0.11, attack: 0.014, peakGain: 0.04 },
    { type: 'sine', frequency: 587.33, startOffset: 0.07, duration: 0.17, attack: 0.016, peakGain: 0.038 },
  ],
};

function scheduleTone(context: AudioContext, destination: AudioNode, spec: ToneSpec): void {
  const oscillator = context.createOscillator();
  const gain = context.createGain();
  const start = context.currentTime + spec.startOffset;
  const peak = start + spec.attack;
  const end = start + spec.duration;

  oscillator.type = spec.type;
  oscillator.frequency.value = spec.frequency;

  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, spec.peakGain), peak);
  gain.gain.exponentialRampToValueAtTime(0.0001, end);

  oscillator.connect(gain);
  gain.connect(destination);
  oscillator.start(start);
  oscillator.stop(end + 0.01);
}

/** Synthesizes a subtle procedural Web Audio SFX directly into `destination` without external files. */
export function playBuiltinSfx(context: AudioContext, destination: AudioNode, name: BuiltinSfxName): void {
  const pattern = SFX_PATTERNS[name];
  for (const tone of pattern) {
    scheduleTone(context, destination, tone);
  }
}
