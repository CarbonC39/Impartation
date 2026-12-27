import type { Room } from '@colyseus/sdk';
import { InteractionRegistry, type ClientPluginAudioControls, type SpaceProtocol, type WorldMap, type pomodoroDurationsByResource } from '@impartation/shared';
import type { ModalHost } from '../overlay/modalHost';
import type { ToolStage } from '../overlay/toolStage';
import type { ToolWindow } from '../overlay/toolWindow';
import type { LoadedClientPlugin } from '../plugins/loader';
import { InteractionDispatcher, type InteractionHandler } from './dispatcher';
import { BoardInteraction } from './board/handler';
import { PomodoroInteraction } from './pomodoro/handler';
import { PortalInteraction } from './portal/handler';
import { VariantSelectorInteraction } from './variantSelector/handler';
import { PrivateAreaInteraction } from './privateArea/handler';
import { WardrobeInteraction } from './wardrobe/handler';
import type { InteractionSurfaces } from './surfaces';
import { AttachmentInteraction, type AttachmentFeedback } from './attachment/handler';
import { ExternalPluginInteraction } from './plugin/handler';

export interface InteractionHostDeps {
  modalHost: ModalHost;
  surfaces?: InteractionSurfaces;
  attachmentFeedback?: AttachmentFeedback;
  privateRoomHud?: { pill: HTMLButtonElement; popover: HTMLElement };
  pomodoroHud?: HTMLElement;
  pulsePlaced?: (targetId: string, variant: string) => void;
  audio?: ClientPluginAudioControls;
  pluginAudio?: (pluginId: string) => ClientPluginAudioControls;
  toolStage?: ToolStage;
  toolWindow?: ToolWindow;
  entriesContainer: HTMLElement;
  world(): WorldMap | undefined;
  pomodoroDurations?: ReturnType<typeof pomodoroDurationsByResource>;
  openWardrobe(): void;
  plugins?: readonly LoadedClientPlugin[];
}

/** Composition root: register concrete interactions with the generic dispatcher. */
export function createInteractions(
  room: Room<SpaceProtocol>,
  deps?: InteractionHostDeps,
): InteractionDispatcher {
  const registry = new InteractionRegistry<InteractionHandler>();
  if (deps) {
    registry
      .register('board', new BoardInteraction(room, deps.surfaces ?? deps.modalHost))
      .register('pomodoro', new PomodoroInteraction(room, deps.modalHost, deps.pomodoroDurations, deps.surfaces, deps.pomodoroHud))
      .register('Portal', new PortalInteraction(room))
      .register('attachment', new AttachmentInteraction(room, deps.modalHost, deps.attachmentFeedback))
      .register('privateArea', new PrivateAreaInteraction(room, deps.modalHost, deps.privateRoomHud))
      .register('wardrobe', new WardrobeInteraction(deps.openWardrobe, deps.modalHost))
      .register('variantSelector', new VariantSelectorInteraction(room, deps.world, deps.modalHost, deps.surfaces, deps.pulsePlaced));
    for (const plugin of deps.plugins ?? []) {
      const handler = new ExternalPluginInteraction(room, deps.modalHost, plugin, {
        surfaces: deps.surfaces,
        audio: deps.pluginAudio?.(plugin.descriptor.id) ?? deps.audio,
        toolStage: deps.toolStage,
        toolWindow: deps.toolWindow,
      });
      let registered = false;
      for (const kind of plugin.descriptor.zoneKinds) {
        if (registry.get(kind)) {
          console.warn(`[plugins] Skipping duplicate zone kind "${kind}" from plugin "${plugin.descriptor.id}"`);
          continue;
        }
        registry.register(kind, handler);
        registered = true;
      }
      if (!registered) {
        handler.dispose();
      }
    }
  } else {
    registry.register('Portal', new PortalInteraction(room));
  }
  return new InteractionDispatcher(registry, deps?.entriesContainer);
}
