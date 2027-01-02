import { createBoardInteraction } from './board/handler.js';
import { createTimerInteraction } from './timer/handler.js';
import { createPortalInteraction } from './portal/handler.js';
import { registerServerInteractions } from './registry.js';
import { createPrivateAreaInteraction } from './privateArea/handler.js';
import { createVariantSelectorInteraction } from './variantSelector/handler.js';
import { createActionInteraction, type ActionContext } from './action/handler.js';
import type { PlayfulInteraction, SpaceClient } from './context.js';
import { createAttachmentInteraction } from './attachment/handler.js';

export function createInteractions(context: ActionContext & {
  privateAreaIdleMs?: number;
  getClient(sessionId: string): SpaceClient | undefined;
  throttlePlayful(client: SpaceClient, interaction: PlayfulInteraction): string | undefined;
}) {
  const access = createPrivateAreaInteraction(context, context.privateAreaIdleMs);
  const timer = createTimerInteraction(context);
  const composed = { ...context, access };
  return { ...registerServerInteractions({
    board: createBoardInteraction(context),
    timer,
    Portal: createPortalInteraction(composed),
    action: createActionInteraction({ ...composed, throttle: client => context.throttlePlayful(client, 'activateAction') }),
    variantSelector: createVariantSelectorInteraction({ ...context, throttle: client => context.throttlePlayful(client, 'selectVariant') }),
    privateArea: access,
    attachment: createAttachmentInteraction({ ...context, throttle: client => context.throttlePlayful(client, 'takeAttachment') }),
  }), access, timer };
}
