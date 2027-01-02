import type { Room } from '@colyseus/sdk';
import { InteractionRegistry, type ClientPluginAudioControls, type SpaceProtocol, type WorldMap, type timerConfigsByResource } from '@impartation/shared';
import type { SurfaceHost } from '../overlay/surfaceHost';
import type { ToolStage } from '../overlay/toolStage';
import type { ToolWindow } from '../overlay/toolWindow';
import type { ClientPlugin } from '../plugins/loader';
import { InteractionDispatcher, type InteractionHandler } from './dispatcher';
import { BoardInteraction } from './board/handler';
import { TimerInteraction, type TimerAudioBridge } from './timer/handler';
import { PortalInteraction } from './portal/handler';
import { VariantSelectorInteraction } from './variantSelector/handler';
import { PrivateAreaInteraction } from './privateArea/handler';
import { WardrobeInteraction } from './wardrobe/handler';
import { AttachmentInteraction, type AttachmentFeedback } from './attachment/handler';
import { ExternalPluginInteraction } from './plugin/handler';

export interface InteractionHostDeps {
  surfaceHost: SurfaceHost;
  attachmentClear: HTMLButtonElement;
  attachmentFeedback?: AttachmentFeedback;
  timerHud?: HTMLElement;
  timerAudio?: TimerAudioBridge;
  pulsePlaced?: (targetId: string, variant: string) => void;
  audio?: ClientPluginAudioControls;
  pluginAudio?: (pluginId: string) => ClientPluginAudioControls;
  toolStage?: ToolStage;
  toolWindow?: ToolWindow;
  world(): WorldMap | undefined;
  timerConfigs?: ReturnType<typeof timerConfigsByResource>;
  openWardrobe(): void;
  plugins?: readonly ClientPlugin[];
  retryPluginMapMount?: (pluginId: string) => void;
}

/** Composition root: register concrete interactions with the generic dispatcher. */
export function createInteractions(
  room: Room<SpaceProtocol>,
  deps?: InteractionHostDeps,
): InteractionDispatcher {
  const registry = new InteractionRegistry<InteractionHandler>();
  if (deps) {
    registry
      .register('board', new BoardInteraction(room, deps.surfaceHost))
      .register('timer', new TimerInteraction(room, deps.surfaceHost, {
        configsByResource: deps.timerConfigs,
        hud: deps.timerHud,
        world: deps.world,
        audio: deps.timerAudio,
      }))
      .register('Portal', new PortalInteraction(room))
      .register('attachment', new AttachmentInteraction(room, deps.attachmentClear, deps.attachmentFeedback))
      .register('privateAreaControl', new PrivateAreaInteraction(room, deps.surfaceHost))
      .register('wardrobe', new WardrobeInteraction(deps.openWardrobe))
      .register('variantSelector', new VariantSelectorInteraction(room, deps.world, deps.surfaceHost, deps.pulsePlaced, deps.toolWindow));
    for (const plugin of deps.plugins ?? []) {
      const handler = new ExternalPluginInteraction(room, deps.surfaceHost, plugin, {
        audio: deps.pluginAudio?.(plugin.descriptor.id) ?? deps.audio,
        toolStage: deps.toolStage,
        toolWindow: deps.toolWindow,
        retryMapMount: () => deps.retryPluginMapMount?.(plugin.descriptor.id),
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
  return new InteractionDispatcher(registry);
}
