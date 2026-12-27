import type { Client } from '@colyseus/core';
import type { ChatMessage, PluginEventMessage, PresenceEvent, SpaceState, WorldMap, Zone, VoiceAnswer, VoiceEnd, VoiceIceCandidate, VoiceOffer, VoiceSignal } from '@impartation/shared';
import type { activeProfile } from '../identity.js';

export type SpaceClient = Client<{ messages: {
  chat: ChatMessage;
  presence: PresenceEvent;
  voiceOffer: VoiceSignal<VoiceOffer>;
  voiceAnswer: VoiceSignal<VoiceAnswer>;
  voiceIceCandidate: VoiceSignal<VoiceIceCandidate>;
  voiceEnd: VoiceSignal<VoiceEnd>;
  'plugin:event': PluginEventMessage;
} }>;
export type InteractionContext = {
  state: SpaceState;
  worlds: WorldMap[];
  authorize(client: SpaceClient): ReturnType<typeof activeProfile>;
  check(client: SpaceClient, kind: Zone['kind'], resourceId: string): string | undefined;
};
export type ServerInteraction = { messages?: object; initialize?(): void; tick?(): void; dispose?(): void };
