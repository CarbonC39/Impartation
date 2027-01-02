import type {
  ActivateActionInput, SelectVariantInput, PrivateAreaOperationInput,
  BoardDeleteInput,
  BoardPostInput,
  ChatMessage,
  InteractionResult,
  TakeAttachmentInput,
  SpaceJoinOptions,
  QuickTravelInput,
  MovementInput,
  Facing,
  PluginEventMessage,
  PluginRequest,
  PluginResponse,
  TimerActionInput,
  TimerSyncInput,
  TimerSyncMessage,
  TimerSyncResponse,
  PlayerStatusInput,
  PresenceEvent,
  SpaceState,
  VoiceAnswer, VoiceEnd, VoiceIceCandidate, VoiceOffer, VoiceSignal,
} from './index.js';

/** Client-facing structural contract for the space room. */
export type SpaceProtocol = {
  '~state': SpaceState;
  state: SpaceState;
  onJoin?: (client: unknown, options?: SpaceJoinOptions) => unknown;
  '~client': {
    '~messages': {
      chat: ChatMessage;
      presence: PresenceEvent;
      voiceOffer: VoiceSignal<VoiceOffer>;
      voiceAnswer: VoiceSignal<VoiceAnswer>;
      voiceIceCandidate: VoiceSignal<VoiceIceCandidate>;
      voiceEnd: VoiceSignal<VoiceEnd>;
      'plugin:event': PluginEventMessage;
      'timer:sync': TimerSyncMessage;
    };
  };
  messages: {
    input: (client: unknown, input: MovementInput) => void;
    face: (client: unknown, facing: Facing) => void;
    chat: (client: unknown, input: { text: string }) => InteractionResult;
    typing: (client: unknown, input: { typing: boolean }) => void;
    status: (client: unknown, input: PlayerStatusInput) => void;
    boardPost: (client: unknown, input: BoardPostInput) => InteractionResult;
    boardDelete: (client: unknown, input: BoardDeleteInput) => InteractionResult;
    timer: (client: unknown, input: TimerActionInput) => InteractionResult;
    timerSync: (client: unknown, input: TimerSyncInput) => TimerSyncResponse;
    portal: (client: unknown, input: { zoneId: string }) => InteractionResult;
    quickTravel: (client: unknown, input: QuickTravelInput) => InteractionResult;
    selectVariant: (client: unknown, input: SelectVariantInput) => InteractionResult;
    privateArea: (client: unknown, input: PrivateAreaOperationInput) => InteractionResult;
    cancelAction: (client: unknown, input: Record<string, never>) => InteractionResult;
    activateAction: (client: unknown, input: ActivateActionInput) => InteractionResult;
    takeAttachment: (client: unknown, input: TakeAttachmentInput) => InteractionResult;
    clearAttachment: (client: unknown, input: Record<string, never>) => InteractionResult;
    voiceEnabled: (client: unknown, input: { enabled: boolean }) => boolean;
    voiceOffer: (client: unknown, input: VoiceOffer) => boolean;
    voiceAnswer: (client: unknown, input: VoiceAnswer) => boolean;
    voiceIceCandidate: (client: unknown, input: VoiceIceCandidate) => void;
    voiceEnd: (client: unknown, input: VoiceEnd) => void;
    'plugin:request': (client: unknown, input: PluginRequest) => PluginResponse;
  };
};
