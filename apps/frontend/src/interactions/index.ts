import type { Room } from '@colyseus/sdk';
import { InteractionRegistry, type SpaceProtocol, type WorldMap } from '@impartation/shared';
import type { ModalHost } from '../overlay/modalHost';
import { InteractionDispatcher, type InteractionHandler } from './dispatcher';
import { BoardInteraction } from './board/handler';
import { PomodoroInteraction } from './pomodoro/handler';
import { WebToolInteraction } from './web/handler';
import { PortalInteraction } from './portal/handler';
import { VariantSelectorInteraction } from './variantSelector/handler';
import { PrivateAreaInteraction } from './privateArea/handler';
import { WardrobeInteraction } from './wardrobe/handler';
import { AttachmentInteraction } from './attachment/handler';
import type { PresentationRegistry } from './web/presentations';

export interface InteractionHostDeps {
  modalHost: ModalHost;
  entriesContainer: HTMLElement;
  world(): WorldMap | undefined;
  openWardrobe(): void;
  speaking?(sessionId: string): boolean;
}

/** Composition root: register concrete interactions with the generic dispatcher. */
export function createInteractions(
  room: Room<SpaceProtocol>,
  presentations?: PresentationRegistry,
  deps?: InteractionHostDeps,
): InteractionDispatcher {
  const registry = new InteractionRegistry<InteractionHandler>();
  if (deps) {
    registry
      .register('board', new BoardInteraction(room, deps.modalHost))
      .register('pomodoro', new PomodoroInteraction(room, deps.modalHost))
      .register('Portal', new PortalInteraction(room))
      .register('web', new WebToolInteraction(presentations, room, deps.speaking, deps.modalHost))
      .register('attachment', new AttachmentInteraction(room, deps.modalHost))
      .register('privateArea', new PrivateAreaInteraction(room, deps.modalHost))
      .register('wardrobe', new WardrobeInteraction(deps.openWardrobe, deps.modalHost))
      .register('variantSelector', new VariantSelectorInteraction(room, deps.world, deps.modalHost));
  } else {
    registry.register('Portal', new PortalInteraction(room));
  }
  return new InteractionDispatcher(registry, deps?.entriesContainer);
}
