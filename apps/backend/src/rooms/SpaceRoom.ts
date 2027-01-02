import { randomUUID } from 'node:crypto';
import { Room, validate, ClientState, CloseCode, ServerError, type AuthContext } from '@colyseus/core';
import { WebSocketClient } from '@colyseus/ws-transport';
import { SpaceState, Player, spaceJoinSchema, spaceIdSchema, inputSchema, chatSchema, typingSchema, playerStatusSchema, TYPING_TIMEOUT_MS, stepMovement, currentZone, currentZones,
  CHAT_COOLDOWN_MS, TILE_SIZE, TICK_MS, SPACE_ACCOUNT_CLOSED_CLOSE_CODE, SPACE_REPLACED_CLOSE_CODE, SPACE_IDENTITY_EXPIRED_CLOSE_CODE, SPACE_NO_SPAWN_CLOSE_CODE, canReceive, movementFacing, facingSchema, voiceEnabledSchema, voiceOfferSchema, voiceAnswerSchema,
  voiceIceCandidateSchema, voiceEndSchema, type VoiceOffer, type VoiceAnswer, type VoiceIceCandidate, type VoiceEnd,
  type Occupancy, type SpaceJoinOptions, type WorldMap, type RegisteredMap, type MovementInput, type ChatMessage, type Zone,
  type PlayerStatusInput, type PluginRequest, type PluginResponse, type InteractionResult, type TimerSyncResponse } from '@impartation/shared';
import { worldRegistry, worlds as allMaps } from '../world.js';
import { createInteractions } from '../interactions/index.js';
import type { PlayfulInteraction, SpaceClient } from '../interactions/context.js';
import { activeProfile, ensureProfile, identityFromHeaders, identityEvents, type Identity } from '../identity.js';
import { db } from '../db.js';
import { config, voiceConfig } from '../config.js';
import { cancelAction } from '../interactions/action/handler.js';
import { VoiceSignaling } from './VoiceSignaling.js';
import { PresenceTracker } from './PresenceTracker.js';
import { clearPlayerAttachment } from '../interactions/attachment/handler.js';
import { spaceQueue } from '../space-queue.js';
import { loadedPlugins } from '../plugins/index.js';
import { PluginRoomHost } from '../plugins/room-host.js';

const STATUS_BURST = 10;
const STATUS_REFILL_MS = 100;
const INGRESS_BURST = 12;
const INGRESS_REFILL_MS = 100;
const PLAYFUL_BURST = 4;
const PLAYFUL_REFILL_MS = 250;
const INTERACTION_COOLDOWN_MS = 500;
const INTERACTION_RATE_MESSAGE = '操作过快，请稍后重试';

type TokenBuckets = Map<string, { tokens: number; updatedAt: number }>;

export class SpaceRoom extends Room<{ state: SpaceState; client: SpaceClient; metadata: { spaceId: string } }> {
  state = new SpaceState();
  // The supported deployment is one backend process. Claim before the first await in onCreate.
  private static instances = new Map<string, SpaceRoom>();
  private maps = new Map<string, RegisteredMap>();
  private worldMaps: WorldMap[] = [];
  private initialMap = '';
  reconnectionSeconds = config.RECONNECTION_SECONDS;
  private identities = new Map<string, Identity>();
  // A connection slot is claimed on admission and held through reconnect attempts.
  // Each Space has one live room, so this map enforces userId + this Space ID.
  private connectedUsers = new Map<string, string>();
  private pendingAdmissions = new Map<string, string>();
  private takeoverHolds = 0;
  private takeoverAutoDispose = true;
  private joinedAt = new Map<string, number>();
  private connectionGenerations = new Map<string, number>();
  private connectionGeneration = 0;
  private pluginHost?: PluginRoomHost;
  private pendingReconnections = new Map<string, ReturnType<SpaceRoom['allowReconnection']>>();
  private commandCursor = 0;
  private movementInputs = new Map<string, MovementInput & { receivedAt: number }>();
  private lastChat = new Map<string, number>();
  private statusRates: TokenBuckets = new Map();
  private typingUntil = new Map<string, number>();
  private lastInteraction = new Map<string, number>();
  private ingressRates: TokenBuckets = new Map();
  private playfulRates: Record<PlayfulInteraction, TokenBuckets> = {
    takeAttachment: new Map(),
    activateAction: new Map(),
    selectVariant: new Map(),
  };
  private readonly presenceTracker = new PresenceTracker({
    emit: (event, excludeSessionId) => {
      for (const client of this.clients) {
        if (client.sessionId !== excludeSessionId && this.state.players.get(client.sessionId)?.connected) {
          client.send('presence', event);
        }
      }
    },
    setTimeout: (fn, ms) => this.clock.setTimeout(fn, ms),
  });
  private voice = new VoiceSignaling(
    this.state,
    voiceConfig,
    id => this.clients.find(client => client.sessionId === id),
    mapId => this.maps.get(mapId)?.world.tileSize ?? TILE_SIZE,
  );
  private interactions = createInteractions({
    state: this.state, maps: this.maps, worlds: this.worldMaps,
    privateAreaIdleMs: config.PRIVATE_AREA_IDLE_SECONDS * 1000,
    getClient: sessionId => this.clients.find(client => client.sessionId === sessionId),
    authorize: client => this.authorize(client), check: (client, kind, resource) => this.checkInteraction(client, kind, resource),
    resetMovement: client => this.movementInputs.delete(client.sessionId),
    onMapChanged: client => {
      this.setTyping(client.sessionId, false);
      this.interactions.timer.syncPlayer(client.sessionId);
      this.pluginHost?.syncPlayerSubscriptions(client.sessionId);
      this.voice.tick();
    },
    onPositionChanged: sessionId => {
      this.interactions.timer.syncPlayer(sessionId);
      this.pluginHost?.syncPlayerSubscriptions(sessionId);
    },
    throttle: client => this.throttleInteraction(client),
    throttlePlayful: (client, interaction) =>
      this.takeRateToken(this.playfulRates[interaction], client.sessionId, PLAYFUL_BURST, PLAYFUL_REFILL_MS)
        ? undefined : INTERACTION_RATE_MESSAGE,
  });

  // Matchmaking normally skips full rooms before instance onAuth can run. Free the
  // verified account's existing seat first; returning true keeps instance auth enabled.
  static async onAuth(_token: string | undefined, options: SpaceJoinOptions, context: AuthContext) {
    const request: unknown = context.req;
    if (!(request instanceof Request) || new URL(request.url).pathname !== '/matchmake/joinOrCreate/space') return true;
    const parsed = spaceJoinSchema.parse(options);
    const room = SpaceRoom.instances.get(parsed.spaceId);
    if (!room?.hasReachedMaxClients() && !spaceQueue.hasEntries(parsed.spaceId)) return true;
    SpaceRoom.checkOrigin(context);
    const identity = await identityFromHeaders(context.headers);
    if (!identity) throw new ServerError(401, 'A valid account session is required');
    const previous = room?.connectedUsers.get(identity.userId);
    if (!spaceQueue.mayJoin(parsed.spaceId, parsed.queueTicket, identity.userId, identity.sessionId,
      Boolean(previous), SpaceRoom.isAvailable(parsed.spaceId))) throw new ServerError(409, 'Wait for your queue turn');
    if (!room?.hasReachedMaxClients() || !previous) return true;
    const { name } = ensureProfile(identity.userId, parsed);
    const releaseDisposal = room.holdDisposal();
    let replacementToken: number | undefined;
    try {
      replacementToken = room.beginPresenceReplacement(identity.userId, previous, name);
      room.replaceConnection(previous);
      const deadline = Date.now() + 3000;
      while (room.hasReachedMaxClients() || room.locked) {
        if (Date.now() >= deadline) throw new ServerError(409, 'Previous connection is still closing; retry joining');
        await new Promise<void>(resolve => { room.clock.setTimeout(resolve, 10); });
      }
    } catch (error) {
      room.cancelPresenceReplacement(identity.userId, replacementToken);
      throw error;
    } finally {
      releaseDisposal();
    }
    return true;
  }

  private static checkOrigin(context: AuthContext) {
    const origin = context.headers.get('origin');
    if (origin && !config.IDENTITY_TRUSTED_ORIGINS.split(',').map(value => value.trim()).includes(origin)) {
      throw new Error('Untrusted connection origin');
    }
  }

  static isAvailable(spaceId: string) {
    const room = SpaceRoom.instances.get(spaceId);
    return !room || !room.hasReachedMaxClients();
  }

  static occupancy(): Occupancy {
    return { spaces: worldRegistry.spaces.map(space => {
      const room = SpaceRoom.instances.get(space.id);
      const counts = new Map(space.maps.map(id => [id, 0]));
      let online = 0;
      for (const player of room?.state.players.values() ?? []) {
        if (!player.connected || !counts.has(player.mapId)) continue;
        online++;
        counts.set(player.mapId, counts.get(player.mapId)! + 1);
      }
      return { id: space.id, online, capacity: room?.maxClients ?? space.maxClients ?? config.SPACE_MAX_CLIENTS,
        maps: space.maps.map(id => ({ id, online: counts.get(id)! })) };
    }) };
  }

  static ownsSeat(spaceId: string, userId: string) {
    return SpaceRoom.instances.get(spaceId)?.connectedUsers.has(userId) ?? false;
  }

  private holdDisposal() {
    if (this.takeoverHolds++ === 0) {
      this.takeoverAutoDispose = this.autoDispose;
      this.autoDispose = false;
    }
    return () => {
      if (--this.takeoverHolds === 0) this.autoDispose = this.takeoverAutoDispose;
    };
  }

  private replaceConnection(sessionId: string) {
    this.releasePluginConnection(sessionId);
    this.pendingReconnections.get(sessionId)?.reject(new Error('Account connected from another device'));
    const client = this.clients.find(client => client.sessionId === sessionId);
    client?.leave(SPACE_REPLACED_CLOSE_CODE, 'Account connected from another device');
    if (client instanceof WebSocketClient) {
      // Give healthy peers time to receive the terminal code, then release even
      // a blackholed socket without waiting for the transport's 30s close timeout.
      const socket = client.ref;
      this.clock.setTimeout(() => socket.terminate(), 500);
    }
    this.removeConnection(sessionId);
  }

  private beginPresenceReplacement(userId: string, sessionId: string, name: string) {
    return this.presenceTracker.beginReplacement(userId, sessionId, name);
  }

  private cancelPresenceReplacement(userId: string, token: number | undefined) {
    if (token !== undefined) this.presenceTracker.cancelReplacement(userId, token);
  }

  static disconnectUser(userId: string, cutoff = Date.now()) {
    for (const room of SpaceRoom.instances.values()) room.disconnectUser(userId, cutoff);
  }

  private disconnectUser(userId: string, cutoff: number) {
    for (const [sessionId, identity] of [...this.identities]) {
      if (identity.userId !== userId || (this.joinedAt.get(sessionId) ?? 0) > cutoff) continue;
      this.releasePluginConnection(sessionId);
      this.movementInputs.delete(sessionId);
      const player = this.state.players.get(sessionId);
      if (player) player.connected = false;
      this.voice.clear(sessionId);
      this.identities.delete(sessionId);
      this.pendingReconnections.get(sessionId)?.reject(new Error('Disconnected by administrator'));
      this.clients.find(client => client.sessionId === sessionId)?.leave(SPACE_ACCOUNT_CLOSED_CLOSE_CODE, 'Account connection closed');
    }
  }

  private pollModeration() {
    const commands = db.prepare('SELECT id, user_id AS userId, created_at AS cutoff FROM moderation_commands WHERE id > ? ORDER BY id')
      .all(this.commandCursor) as { id: number; userId: string; cutoff: number }[];
    for (const command of commands) {
      this.commandCursor = command.id;
      this.disconnectUser(command.userId, command.cutoff);
    }
  }

  messages = {
    input: validate(inputSchema, async (client: SpaceClient, input: MovementInput) => {
      if (!await this.authorize(client)) return;
      const player = this.state.players.get(client.sessionId);
      if (!player) return;
      if (input.x || input.y) {
        cancelAction({ state: this.state, maps: this.maps }, player, client.sessionId);
        this.pluginHost?.syncPlayerSubscriptions(client.sessionId);
        player.facing = movementFacing(input, facingSchema.parse(player.facing));
      }
      if (!input.x && !input.y) player.motion = 'idle';
      this.movementInputs.set(client.sessionId, { ...input, receivedAt: Date.now() });
    }),
    face: validate(facingSchema, async (client: SpaceClient, facing) => {
      if (!await this.authorize(client)) return;
      const player = this.state.players.get(client.sessionId);
      if (player?.connected) player.facing = facing;
    }),
    chat: { format: chatSchema, handler: async (client: SpaceClient, { text }: { text: string }): Promise<InteractionResult> => {
      if (!await this.authorize(client)) return { ok: false, message: '身份已失效，请重新连接' };
      const player = this.state.players.get(client.sessionId);
      if (!player?.connected) return { ok: false, message: '身份已失效，请重新连接' };
      const now = Date.now();
      if (now - (this.lastChat.get(client.sessionId) ?? -Infinity) < CHAT_COOLDOWN_MS) {
        return { ok: false, message: '发送太快了，请稍后再试' };
      }
      this.lastChat.set(client.sessionId, now);
      this.setTyping(client.sessionId, false);
      const message: ChatMessage = { id: randomUUID(), sessionId: client.sessionId, name: player.name, text, sentAt: now,
        privateAreaId: player.privateAreaId };
      for (const target of this.clients) {
        const listener = this.state.players.get(target.sessionId);
        if (listener?.connected && canReceive(player, listener)) target.send('chat', message);
      }
      return { ok: true, message: '' };
    } },
    typing: validate(typingSchema, async (client: SpaceClient, { typing }: { typing: boolean }) => {
      if (!await this.authorize(client)) return;
      this.setTyping(client.sessionId, typing);
    }),
    status: validate(playerStatusSchema, async (client: SpaceClient, input: PlayerStatusInput) => {
      if (!this.allowStatusUpdate(client.sessionId) || !await this.authorize(client)) return;
      const player = this.state.players.get(client.sessionId);
      if (!player?.connected) return;
      if (input.away !== undefined) player.away = input.away;
      if (input.focus !== undefined) player.focus = input.focus;
    }),
    voiceEnabled: validate(voiceEnabledSchema, async (client: SpaceClient, input: { enabled: boolean }) => {
      if (!await this.authorize(client)) return false;
      this.voice.setEnabled(client.sessionId, input.enabled);
      return true;
    }),
    voiceOffer: validate(voiceOfferSchema, async (client: SpaceClient, input: VoiceOffer) => {
      return await this.authorize(client) ? this.voice.offer(client.sessionId, input) : false;
    }),
    voiceAnswer: validate(voiceAnswerSchema, async (client: SpaceClient, input: VoiceAnswer) => {
      return await this.authorize(client) ? this.voice.answer(client.sessionId, input) : false;
    }),
    voiceIceCandidate: validate(voiceIceCandidateSchema, async (client: SpaceClient, input: VoiceIceCandidate) => {
      if (await this.authorize(client)) this.voice.candidate(client.sessionId, input);
    }),
    voiceEnd: validate(voiceEndSchema, async (client: SpaceClient, input: VoiceEnd) => {
      if (await this.authorize(client)) this.voice.end(client.sessionId, input);
    }),
    'plugin:request': async (client: SpaceClient, raw: PluginRequest): Promise<PluginResponse> =>
      this.pluginHost ? this.pluginHost.handleRequest(client, raw) : { ok: false, code: 'ROOM_NOT_READY', message: '房间尚未就绪' },
    ...this.interactions.messages,
    timer: this.guardIngress(this.interactions.messages.timer),
    timerSync: this.guardTimerSync(this.interactions.messages.timerSync),
    activateAction: this.guardIngress(this.interactions.messages.activateAction),
    takeAttachment: this.guardIngress(this.interactions.messages.takeAttachment),
    selectVariant: this.guardIngress(this.interactions.messages.selectVariant),
  };

  // Charge even invalid attempts before profile lookup or spatial checks. Only valid
  // interactions reach the separate, per-action gameplay buckets.
  private guardIngress<Format, Input>(message: {
    format: Format;
    handler(client: SpaceClient, input: Input): Promise<InteractionResult>;
  }) {
    return {
      format: message.format,
      handler: async (client: SpaceClient, input: Input): Promise<InteractionResult> => {
        if (!this.takeRateToken(this.ingressRates, client.sessionId, INGRESS_BURST, INGRESS_REFILL_MS)) {
          return { ok: false, message: INTERACTION_RATE_MESSAGE };
        }
        return message.handler(client, input);
      },
    };
  }

  private guardTimerSync<Format, Input>(message: {
    format: Format;
    handler(client: SpaceClient, input: Input): Promise<TimerSyncResponse>;
  }) {
    return {
      format: message.format,
      handler: async (client: SpaceClient, input: Input): Promise<TimerSyncResponse> => {
        if (!this.takeRateToken(this.ingressRates, client.sessionId, INGRESS_BURST, INGRESS_REFILL_MS)) {
          return { timers: [], serverTime: Date.now() };
        }
        return message.handler(client, input);
      },
    };
  }

  private async authorize(client: SpaceClient) {
    const identity = this.identities.get(client.sessionId);
    const value = identity && await activeProfile(identity);
    const player = this.state.players.get(client.sessionId);
    if (!value || !identity || !player?.connected || this.identities.get(client.sessionId) !== identity
      || this.connectedUsers.get(identity.userId) !== client.sessionId) return;
    player.name = value.name; player.avatar = value.avatar; player.appearance = JSON.stringify(value.appearance); player.role = value.role;
    this.presenceTracker.updateName(identity.userId, value.name);
    return value;
  }

  private allowStatusUpdate(sessionId: string) {
    return this.takeRateToken(this.statusRates, sessionId, STATUS_BURST, STATUS_REFILL_MS);
  }

  private takeRateToken(buckets: TokenBuckets, sessionId: string, burst: number, refillMs: number): boolean {
    const now = performance.now();
    if (!Number.isFinite(now)) return false;
    const rate = buckets.get(sessionId);
    const tokens = rate ? Math.min(burst, rate.tokens + Math.max(0, now - rate.updatedAt) / refillMs) : burst;
    if (tokens < 1) return false;
    buckets.set(sessionId, { tokens: tokens - 1, updatedAt: Math.max(now, rate?.updatedAt ?? now) });
    return true;
  }

  /** Typing is only an expiring hint: chat, disconnect, leave or silence clears it. */
  private setTyping(sessionId: string, typing: boolean) {
    const player = this.state.players.get(sessionId);
    const active = typing && Boolean(player?.connected);
    if (active) this.typingUntil.set(sessionId, Date.now() + TYPING_TIMEOUT_MS); else this.typingUntil.delete(sessionId);
    if (player && player.typing !== active) player.typing = active;
  }

  private checkInteraction(client: SpaceClient, kind: Zone['kind'], resourceId: string): string | undefined {
    const player = this.state.players.get(client.sessionId);
    const map = player && this.maps.get(player.mapId);
    const current = player && map && currentZones(map.world, player).find(zone => zone.kind === kind && zone.resourceId === resourceId);
    if (!player?.connected || !current) return '请先走进对应功能区';
    return this.throttleInteraction(client);
  }

  private throttleInteraction(client: SpaceClient): string | undefined {
    const now = performance.now();
    const last = this.lastInteraction.get(client.sessionId);
    if (!Number.isFinite(now) || (last !== undefined && Math.max(0, now - last) < INTERACTION_COOLDOWN_MS)) {
      return INTERACTION_RATE_MESSAGE;
    }
    this.lastInteraction.set(client.sessionId, now);
  }

  onCreate(options: { spaceId: string }) {
    const spaceId = spaceIdSchema.parse(options.spaceId);
    const space = worldRegistry.spaces.find(entry => entry.id === spaceId);
    if (!space) throw new ServerError(404, 'Unknown Space');
    const existing = SpaceRoom.instances.get(space.id);
    if (existing) throw new ServerError(409, existing.locked ? 'Space is full' : 'Space already active; join the existing Space');
    this.commandCursor = (db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM moderation_commands').get() as { id: number }).id;
    this.state.spaceId = space.id;
    this.metadata = { spaceId: space.id };
    this.maxClients = space.maxClients ?? config.SPACE_MAX_CLIENTS;
    this.initialMap = space.initialMap;
    for (const id of space.maps) {
      const map = allMaps.get(id)!;
      this.maps.set(id, map);
      this.worldMaps.push(map.world);
    }
    this.patchRate = TICK_MS;
    for (const handler of this.interactions.registry.values()) handler.initialize?.();
    this.pluginHost = new PluginRoomHost({
      spaceId: space.id, maps: this.maps, state: this.state, clock: this.clock, database: db, plugins: loadedPlugins,
      authorize: client => this.authorize(client),
      getClient: sessionId => this.clients.find(client => client.sessionId === sessionId),
      getConnectionGeneration: sessionId => this.connectionGenerations.get(sessionId) ?? 0,
    });
    this.pluginHost.initialize();
    SpaceRoom.instances.set(space.id, this);
    this.clock.setInterval(() => {
      this.pollModeration();
      this.voice.tick();
      const now = Date.now();
      for (const [id, until] of this.typingUntil) if (until <= now) this.setTyping(id, false);
      for (const handler of this.interactions.registry.values()) handler.tick?.();
      for (const sessionId of this.state.players.keys()) this.pluginHost?.syncPlayerSubscriptions(sessionId);
      for (const client of this.clients) void this.authorize(client).then(value => {
        if (!value) { this.movementInputs.delete(client.sessionId); client.leave(SPACE_IDENTITY_EXPIRED_CLOSE_CODE, 'Identity expired'); }
      });
    }, 1000);
    this.setTimestep(delta => {
      for (const [id, player] of this.state.players) {
        if (player.action !== 'none') { player.motion = 'idle'; continue; }
        const input = this.movementInputs.get(id);
        if (!input || !player.connected || Date.now() - input.receivedAt > 250) { player.motion = 'idle'; continue; }
        const world = this.maps.get(player.mapId)!.world;
        const next = stepMovement(world, player, input, delta, point => this.interactions.access.canMove(player.mapId, id, player, point));
        const moved = next.x !== player.x || next.y !== player.y;
        player.motion = moved ? 'walk' : 'idle';
        player.x = next.x;
        player.y = next.y;
        const previousZoneId = player.zoneId;
        player.zoneId = currentZone(world, player)?.id ?? '';
        const privateAreaId = player.privateAreaId;
        this.interactions.access.syncPlayer(id, player);
        if (moved || player.zoneId !== previousZoneId) this.pluginHost?.syncPlayerSubscriptions(id);
        // Crossing a private-area border ends voice pairs now instead of on the next 1 s tick.
        if (player.privateAreaId !== privateAreaId) this.voice.tick();
      }
    }, TICK_MS);
  }
  async onAuth(client: SpaceClient, options: SpaceJoinOptions, context: AuthContext) {
    SpaceRoom.checkOrigin(context);
    const parsed = spaceJoinSchema.parse(options);
    if (parsed.spaceId !== this.state.spaceId) throw new ServerError(403, 'Space does not match this room');
    const identity = await identityFromHeaders(context.headers);
    if (!identity) throw new Error('A valid account session is required');
    if (!spaceQueue.mayJoin(parsed.spaceId, parsed.queueTicket, identity.userId, identity.sessionId,
      this.connectedUsers.has(identity.userId), SpaceRoom.isAvailable(parsed.spaceId))) {
      throw new ServerError(409, 'Wait for your queue turn');
    }
    ensureProfile(identity.userId, parsed);
    return identity;
  }
  async onJoin(client: SpaceClient, options: SpaceJoinOptions, auth: Identity) {
    this.pendingAdmissions.set(auth.userId, client.sessionId);
    try {
      if (!await activeProfile(auth)) throw new ServerError(401, 'Account session expired');
      if (client.state === ClientState.LEAVING) throw new ServerError(CloseCode.WITH_ERROR, 'Already disconnected');
      if (this.pendingAdmissions.get(auth.userId) !== client.sessionId) {
        throw new ServerError(409, 'Account connection was superseded');
      }
    } finally {
      if (this.pendingAdmissions.get(auth.userId) === client.sessionId) this.pendingAdmissions.delete(auth.userId);
    }
    for (const handler of this.interactions.registry.values()) handler.tick?.();
    const { name, avatar, appearance, role } = ensureProfile(auth.userId);
    const map = this.maps.get(this.initialMap)!;
    const world = map.world;
    const preferred = world.spawns[map.defaultSpawn];
    const spawn = [preferred, ...Object.values(world.spawns)].find(point => this.interactions.access.canEnter(map.id, client.sessionId, point));
    if (!spawn) throw new Error('All map spawns are inside locked private areas');
    const player = new Player({ name, avatar, appearance: JSON.stringify(appearance), role, userId: auth.userId, mapId: map.id, x: spawn.x, y: spawn.y });
    player.zoneId = currentZone(world, player)?.id ?? '';
    // No await between transferring ownership and publishing the player. Late
    // callbacks from the old socket cannot reclaim or delete the new seat.
    const previous = this.connectedUsers.get(auth.userId);
    this.connectedUsers.set(auth.userId, client.sessionId);
    this.presenceTracker.onJoin(auth.userId, client.sessionId, name);
    if (previous && previous !== client.sessionId) this.replaceConnection(previous);
    this.identities.set(client.sessionId, auth);
    this.joinedAt.set(client.sessionId, Date.now());
    this.connectionGenerations.set(client.sessionId, ++this.connectionGeneration);
    this.state.players.set(client.sessionId, player);
    this.interactions.access.syncPlayer(client.sessionId, player);
    this.interactions.timer.syncPlayer(client.sessionId, true);
    spaceQueue.joined(this.state.spaceId, options.queueTicket, auth.userId, SpaceRoom.isAvailable(this.state.spaceId));
  }
  onDrop(client: SpaceClient, code: number) {
    this.releasePluginConnection(client.sessionId);
    this.voice.clear(client.sessionId);
    this.setTyping(client.sessionId, false);
    const player = this.state.players.get(client.sessionId);
    if (player) {
      player.connected = false; player.motion = 'idle'; player.away = false;
      // Legacy action seats retain their reconnect behavior; selectors release immediately.
      if (this.maps.get(player.mapId)?.world.selectors.some(selector => selector.id === player.actionTargetId))
        cancelAction({ state: this.state, maps: this.maps }, player, client.sessionId);
    }
    this.interactions.access.release(client.sessionId);
    this.interactions.timer.releasePlayer(client.sessionId);
    this.movementInputs.delete(client.sessionId);
    this.statusRates.delete(client.sessionId);
    // Match SDK retryable close codes. Validation failures must release their seats.
    const identity = this.identities.get(client.sessionId);
    const willReconnect = identity !== undefined && this.connectedUsers.get(identity.userId) === client.sessionId
      && [CloseCode.NO_STATUS_RECEIVED, CloseCode.ABNORMAL_CLOSURE,
        CloseCode.GOING_AWAY, CloseCode.MAY_TRY_RECONNECT].some(retryCode => retryCode === code);
    if (identity) this.presenceTracker.onDrop(identity.userId, client.sessionId, willReconnect);
    if (willReconnect) {
      const pending = this.allowReconnection(client, this.reconnectionSeconds);
      this.pendingReconnections.set(client.sessionId, pending);
      pending.catch(() => {}).finally(() => {
        if (this.pendingReconnections.get(client.sessionId) === pending) this.pendingReconnections.delete(client.sessionId);
      });
    }
  }
  async onReconnect(client: SpaceClient) {
    this.connectionGenerations.set(client.sessionId, ++this.connectionGeneration);
    const identity = this.identities.get(client.sessionId);
    if (!identity || !await activeProfile(identity)) { client.leave(SPACE_IDENTITY_EXPIRED_CLOSE_CODE, 'Identity expired'); return; }
    if (this.identities.get(client.sessionId) !== identity || this.connectedUsers.get(identity.userId) !== client.sessionId) {
      client.leave(SPACE_REPLACED_CLOSE_CODE, 'Account connected from another device'); return;
    }
    const player = this.state.players.get(client.sessionId);
    if (player) {
      if (!this.interactions.access.canEnter(player.mapId, client.sessionId, player)) {
        const map = this.maps.get(player.mapId)!;
        const spawn = [map.world.spawns[map.defaultSpawn], ...Object.values(map.world.spawns)]
          .find(point => this.interactions.access.canEnter(player.mapId, client.sessionId, point));
        if (!spawn) { client.leave(SPACE_NO_SPAWN_CLOSE_CODE, 'No accessible spawn'); return; }
        cancelAction({ state: this.state, maps: this.maps }, player, client.sessionId);
        player.x = spawn.x; player.y = spawn.y;
      }
      player.connected = true;
      player.zoneId = currentZone(this.maps.get(player.mapId)!.world, player)?.id ?? '';
      this.interactions.access.syncPlayer(client.sessionId, player);
      this.interactions.timer.syncPlayer(client.sessionId, true);
      this.pluginHost?.syncPlayerSubscriptions(client.sessionId);
    }
    this.presenceTracker.onReconnect(identity.userId, client.sessionId, player?.name);
  }
  onLeave(client: SpaceClient) {
    this.removeConnection(client.sessionId);
  }
  private releasePluginConnection(sessionId: string) {
    this.connectionGenerations.set(sessionId, ++this.connectionGeneration);
    this.pluginHost?.releasePlayer(sessionId);
  }

  private removeConnection(sessionId: string) {
    this.releasePluginConnection(sessionId);
    this.interactions.access.release(sessionId);
    this.interactions.timer.releasePlayer(sessionId);
    this.voice.clear(sessionId);
    const player = this.state.players.get(sessionId);
    const userId = this.identities.get(sessionId)?.userId ?? player?.userId;
    if (userId) this.presenceTracker.onLeave(userId, sessionId, player?.name);
    if (player) cancelAction({ state: this.state, maps: this.maps }, player, sessionId);
    if (player) clearPlayerAttachment({ state: this.state }, player, sessionId);
    this.identities.delete(sessionId);
    const reservation = [...this.connectedUsers].find(([, current]) => current === sessionId);
    if (reservation) this.connectedUsers.delete(reservation[0]);
    this.joinedAt.delete(sessionId);
    this.pendingReconnections.delete(sessionId);
    this.state.players.delete(sessionId);
    this.movementInputs.delete(sessionId);
    this.lastChat.delete(sessionId);
    this.statusRates.delete(sessionId);
    this.typingUntil.delete(sessionId);
    this.lastInteraction.delete(sessionId);
    this.ingressRates.delete(sessionId);
    for (const buckets of Object.values(this.playfulRates)) buckets.delete(sessionId);
    this.connectionGenerations.delete(sessionId);
    spaceQueue.seatChanged(this.state.spaceId, SpaceRoom.isAvailable(this.state.spaceId));
  }
  onDispose() {
    if (SpaceRoom.instances.get(this.state.spaceId) === this) SpaceRoom.instances.delete(this.state.spaceId);
    this.presenceTracker.dispose();
    this.pluginHost?.dispose();
    this.voice.dispose();
    for (const handler of this.interactions.registry.values()) handler.dispose?.();
  }
}

identityEvents.on('disconnect', (userId: string, cutoff?: number) => SpaceRoom.disconnectUser(userId, cutoff));
