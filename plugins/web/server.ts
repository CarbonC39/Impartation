import type { PluginRequestContext, PluginStageParticipant, ServerPluginModule, WebTool } from '@impartation/shared';

export default {
  create({ config }) {
    const tools = (config.tools as readonly WebTool[] | undefined) ?? [];
    const toolsByResource = new Map(tools.map(tool => [tool.resourceId, tool]));
    const revisions = new Map<string, number>();
    const audiences = new Map<string, PluginStageParticipant[]>();

    function updatePresence(ctx: Omit<PluginRequestContext, 'assertStillValid'>, notify: boolean) {
      const { resourceId, mapId, actor } = ctx;
      const key = JSON.stringify([mapId, resourceId, actor.privateAreaId]);
      const participants = ctx.participants();
      const previous = audiences.get(key) ?? [];
      let revision = revisions.get(resourceId) ?? 0;
      if (participants.length !== previous.length || participants.some((participant, index) =>
        participant.sessionId !== previous[index].sessionId || participant.joinedAt !== previous[index].joinedAt)) {
        if (participants.length) audiences.set(key, participants);
        else audiences.delete(key);
        revisions.set(resourceId, ++revision);
        if (notify) ctx.broadcast('participants', { participants }, revision);
      }
      return { revision, participants };
    }

    function snapshot(ctx: PluginRequestContext) {
      const tool = toolsByResource.get(ctx.resourceId) ?? null;
      const { revision, participants } = updatePresence(ctx, tool?.mode === 'embed');
      return { revision, data: { tool, participants } };
    }

    return {
      onOpen: snapshot,
      // A resync can restore a subscription after a reconnect. Publish only roster changes.
      onResync: snapshot,
      onClose(ctx) { updatePresence(ctx, true); },
    };
  },
} satisfies ServerPluginModule;
