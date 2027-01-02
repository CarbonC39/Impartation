import type Database from 'better-sqlite3';
import {
  areaCovers, canReceive, currentZones, PLUGIN_MAX_EVENT_BYTES, PLUGIN_MAX_REQUEST_BYTES, pluginRequestSchema,
  type Player, type PluginEventMessage, type PluginRequest, type PluginRequestContext, type PluginResponse,
  type PluginStageParticipant, type PluginTimerHandle, type RegisteredMap, type ServerPluginInstance, type SpaceState,
} from '@impartation/shared';
import type { activeProfile } from '../identity.js';
import type { SpaceClient } from '../interactions/context.js';
import { createPluginKvStore, PluginKvError } from './kv.js';
import type { LoadedPluginRegistry } from './loader.js';
import { pluginZonePrivateArea } from './world-validation.js';

type RoomHostOptions = {
  spaceId: string;
  maps: Map<string, RegisteredMap>;
  state: SpaceState;
  clock: {
    setTimeout(fn: () => void, ms: number): PluginTimerHandle;
    setInterval(fn: () => void, ms: number): PluginTimerHandle;
  };
  database: Database.Database;
  plugins: LoadedPluginRegistry;
  authorize: (client: SpaceClient) => ReturnType<typeof activeProfile>;
  getClient: (sessionId: string) => SpaceClient | undefined;
  getConnectionGeneration: (sessionId: string) => number;
};

type CloseContext = Omit<PluginRequestContext, 'assertStillValid'>;
type Subscription = {
  pluginId: string;
  mapId: string;
  zoneId: string;
  resourceId: string;
  privateAreaId: string;
  role: Player['role'];
  connectionGen: number;
  subscribedAt: number;
  controller: AbortController;
  closeContext?: CloseContext;
};
type AudienceScope = Pick<Subscription, 'pluginId' | 'mapId' | 'resourceId' | 'privateAreaId'>;
type CachedCommand = { response: Promise<PluginResponse>; expiresAt: number };
type RevisionScope = { spaceId: string; pluginId: string; resourceId: string };

const COMMAND_TTL_MS = 60_000;
const MAX_CACHED_COMMANDS = 64;
const REQUESTS_PER_SECOND = 10;
const MAX_IN_FLIGHT_REQUESTS = 4;
const COMMANDS_PER_SECOND = 5;
const MAX_PLUGIN_RESPONSE_BYTES = 65_536;
const MAX_TIMERS_PER_PLUGIN = 32;
const MIN_INTERVAL_MS = 100;
const fail = (code: string, message: string): PluginResponse => ({ ok: false, code, message });
const staleContext = () => fail('STALE_CONTEXT', '状态已变更，请重试');
const rateLimited = () => fail('RATE_LIMITED', '操作过快，请稍后重试');
const responseTooLarge = () => fail('PAYLOAD_TOO_LARGE', '响应体积超过 64 KiB 限制');
const staleWrite = () => new PluginKvError('STALE_WRITE', '操作已过期：角色已离开区域或连接状态已变化');
const wrongResource = () => new PluginKvError('INVALID_KEY', '资源不在当前操作范围内');

function jsonWithinLimit(value: unknown, maxBytes: number): boolean {
  try {
    const json = JSON.stringify(value);
    return json !== undefined && Buffer.byteLength(json, 'utf8') <= maxBytes;
  } catch {
    return false;
  }
}

function enforceResponseSize(response: PluginResponse): PluginResponse {
  return jsonWithinLimit(response, MAX_PLUGIN_RESPONSE_BYTES) ? response : responseTooLarge();
}

function safelyRun(callback: () => void | Promise<void>) {
  try {
    void Promise.resolve(callback()).catch(() => {});
  } catch {
    // Plugin lifecycle callbacks must leave the rest of the room running.
  }
}

export class PluginRoomHost {
  private readonly instances = new Map<string, ServerPluginInstance>();
  private readonly instanceControllers = new Map<string, AbortController>();
  private readonly timers = new Map<string, Set<PluginTimerHandle>>();
  private readonly subscriptions = new Map<string, Map<string, Subscription>>();
  private readonly revisions = new Map<string, number>();
  private readonly commands = new Map<string, Map<string, CachedCommand>>();
  private readonly commandTimes = new Map<string, number[]>();
  private readonly requestTimes = new Map<string, number[]>();
  private readonly inFlightRequests = new Map<string, Set<symbol>>();
  private readonly readRevision;
  private readonly saveRevision;
  private readonly readRole;
  private disposed = false;

  constructor(private readonly options: RoomHostOptions) {
    this.readRole = options.database.prepare<[string], { role: Player['role'] }>('SELECT role FROM profiles WHERE user_id = ?');
    this.readRevision = options.database.prepare<RevisionScope, { revision: number }>(`
      SELECT max(
        coalesce((SELECT max(revision) FROM plugin_kv
          WHERE space_id = @spaceId AND plugin_id = @pluginId AND resource_id = @resourceId), 0),
        coalesce((SELECT revision FROM plugin_resource_revisions
          WHERE space_id = @spaceId AND plugin_id = @pluginId AND resource_id = @resourceId), 0)
      ) AS revision
    `);
    this.saveRevision = options.database.prepare<RevisionScope & { revision: number }>(`
      INSERT INTO plugin_resource_revisions (space_id, plugin_id, resource_id, revision)
      VALUES (@spaceId, @pluginId, @resourceId, @revision)
      ON CONFLICT (space_id, plugin_id, resource_id) DO UPDATE SET revision = excluded.revision
    `);
  }

  initialize() {
    const { spaceId, plugins, database } = this.options;
    const allowedInSpace = plugins.spacePlugins?.get(spaceId);
    try {
      for (const [pluginId, plugin] of plugins.plugins) {
        if (!plugin.server) continue;
        if (plugins.spacePlugins && !allowedInSpace?.has(pluginId)) continue;
        const controller = new AbortController();
        this.instanceControllers.set(pluginId, controller);
        const kv = createPluginKvStore(database, { spaceId, pluginId, beforeWrite: () => {
          if (controller.signal.aborted || this.disposed) throw staleWrite();
        } });
        this.instances.set(pluginId, plugin.server.create({
          spaceId, pluginId, kv, config: plugin.config, signal: controller.signal,
          setTimeout: (fn, ms) => this.addTimer(pluginId, 'setTimeout', fn, ms),
          setInterval: (fn, ms) => this.addTimer(pluginId, 'setInterval', fn, ms),
          publishResource: (resourceId, event, payload) => this.publishResource(pluginId, resourceId, event, payload),
        }));
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  private addTimer(pluginId: string, kind: 'setTimeout' | 'setInterval', callback: () => void, ms: number): PluginTimerHandle {
    if (this.disposed || this.instanceControllers.get(pluginId)?.signal.aborted) return { clear() {} };
    if (kind === 'setInterval' && (!Number.isFinite(ms) || ms < MIN_INTERVAL_MS)) {
      throw new Error(`Plugin "${pluginId}" setInterval period must be at least ${MIN_INTERVAL_MS}ms`);
    }
    let pluginTimers = this.timers.get(pluginId);
    if (!pluginTimers) {
      pluginTimers = new Set<PluginTimerHandle>();
      this.timers.set(pluginId, pluginTimers);
    }
    if (pluginTimers.size >= MAX_TIMERS_PER_PLUGIN) {
      throw new Error(`Plugin "${pluginId}" exceeded active timer limit (${MAX_TIMERS_PER_PLUGIN})`);
    }
    let cleared = false;
    let fired = false;
    let timer: PluginTimerHandle | undefined;
    const handle: PluginTimerHandle = {
      clear: () => {
        if (cleared) return;
        cleared = true;
        pluginTimers.delete(handle);
        timer?.clear();
      },
    };
    pluginTimers.add(handle);
    try {
      timer = this.options.clock[kind](() => {
        if (this.disposed || cleared) return;
        if (kind === 'setTimeout') {
          fired = true;
          pluginTimers.delete(handle);
        }
        safelyRun(callback);
      }, ms);
    } catch (error) {
      pluginTimers.delete(handle);
      throw error;
    }
    if (fired) pluginTimers.delete(handle);
    return handle;
  }

  private revision(pluginId: string, resourceId: string, advance = false): number {
    const id = resourceId.trim();
    if (!id || id.length > 128) throw new PluginKvError('INVALID_KEY', 'Resource ID must have 1 to 128 characters after trimming');
    const key = JSON.stringify([pluginId, id]);
    const scope = { spaceId: this.options.spaceId, pluginId, resourceId: id };
    const revision = this.revisions.get(key) ?? this.readRevision.get(scope)!.revision;
    if (advance) this.saveRevision.run({ ...scope, revision: revision + 1 });
    const current = advance ? revision + 1 : revision;
    this.revisions.set(key, current);
    return current;
  }

  private isSubscriptionActive(sessionId: string, sub: Subscription, player: Player | undefined): player is Player {
    const { getConnectionGeneration, maps, plugins } = this.options;
    if (!player?.connected || sub.controller.signal.aborted || getConnectionGeneration(sessionId) !== sub.connectionGen ||
        player.role !== sub.role || this.readRole.get(player.userId)?.role !== sub.role ||
        player.mapId !== sub.mapId || player.privateAreaId !== sub.privateAreaId) return false;
    const map = maps.get(sub.mapId);
    return map !== undefined && currentZones(map.world, player).some(zone =>
      zone.id === sub.zoneId && zone.resourceId === sub.resourceId &&
      plugins.zoneKindToPlugin.get(zone.kind)?.manifest.id === sub.pluginId);
  }

  syncPlayerSubscriptions(sessionId: string) {
    const subscriptions = this.subscriptions.get(sessionId);
    if (!subscriptions) return;
    const player = this.options.state.players.get(sessionId);
    for (const [key, sub] of subscriptions) {
      if (!this.isSubscriptionActive(sessionId, sub, player)) this.closeSubscription(sessionId, key);
    }
  }

  private closeSubscription(sessionId: string, key: string) {
    const subscriptions = this.subscriptions.get(sessionId);
    const sub = subscriptions?.get(key);
    if (!sub || !subscriptions) return;
    subscriptions.delete(key);
    if (!subscriptions.size) this.subscriptions.delete(sessionId);
    sub.controller.abort();
    const context = sub.closeContext;
    if (context) safelyRun(() => this.instances.get(sub.pluginId)?.onClose?.(context));
  }

  releasePlayer(sessionId: string) {
    for (const key of this.subscriptions.get(sessionId)?.keys() ?? []) this.closeSubscription(sessionId, key);
    this.commands.delete(sessionId);
    this.commandTimes.delete(sessionId);
    this.requestTimes.delete(sessionId);
    this.inFlightRequests.delete(sessionId);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const sessionId of this.subscriptions.keys()) this.releasePlayer(sessionId);
    for (const controller of this.instanceControllers.values()) controller.abort();
    for (const pluginTimers of this.timers.values()) {
      for (const timer of [...pluginTimers]) safelyRun(() => timer.clear());
    }
    this.timers.clear();
    for (const instance of this.instances.values()) safelyRun(() => instance.dispose?.());
    this.instances.clear();
    this.instanceControllers.clear();
    this.commands.clear();
    this.commandTimes.clear();
    this.requestTimes.clear();
    this.inFlightRequests.clear();
    this.revisions.clear();
  }

  private *audience(scope: AudienceScope) {
    for (const [sessionId, subscriptions] of this.subscriptions) {
      const listener = this.options.state.players.get(sessionId);
      if (!listener || !canReceive(scope, listener)) continue;
      const client = this.options.getClient(sessionId);
      if (!client) continue;
      for (const sub of subscriptions.values()) {
        if (sub.pluginId !== scope.pluginId || sub.mapId !== scope.mapId || sub.resourceId !== scope.resourceId ||
            sub.privateAreaId !== scope.privateAreaId ||
            !this.isSubscriptionActive(sessionId, sub, listener)) continue;
        yield { sessionId, client, sub };
      }
    }
  }

  private participants(scope: AudienceScope): PluginStageParticipant[] {
    const joined = new Map<string, number>();
    for (const { sessionId, sub } of this.audience(scope)) {
      joined.set(sessionId, Math.min(joined.get(sessionId) ?? sub.subscribedAt, sub.subscribedAt));
    }
    return [...joined].map(([sessionId, joinedAt]) => ({ sessionId, joinedAt }))
      .sort((a, b) => a.joinedAt - b.joinedAt || a.sessionId.localeCompare(b.sessionId));
  }

  private broadcast(scope: AudienceScope, event: string, payload: unknown, revision: number) {
    if (this.disposed) return;
    for (const { client, sub } of this.audience(scope)) {
      const message: PluginEventMessage = {
        pluginId: sub.pluginId, mapId: sub.mapId, resourceId: sub.resourceId, zoneId: sub.zoneId, event, payload, revision,
      };
      if (jsonWithinLimit(message, PLUGIN_MAX_EVENT_BYTES)) client.send('plugin:event', message);
    }
  }

  private broadcastMap(privateAreaId: string, message: PluginEventMessage) {
    if (!jsonWithinLimit(message, PLUGIN_MAX_EVENT_BYTES)) return;
    const { mapId } = message;
    for (const [sessionId, listener] of this.options.state.players) {
      if (listener.connected && listener.mapId === mapId && canReceive({ mapId, privateAreaId }, listener)) {
        this.options.getClient(sessionId)?.send('plugin:event', message);
      }
    }
  }

  private resourceTargets(pluginId: string, resourceId: string): Array<{ mapId: string; zoneId: string; privateAreaId: string }> {
    const plugin = this.options.plugins.plugins.get(pluginId);
    if (!plugin) return [];
    const targetsByMap = new Map<string, { mapId: string; zoneId: string; privateAreaId: string }>();
    let domain: { mapId: string; privateAreaId: string } | undefined;
    for (const [mapId, map] of this.options.maps) {
      for (const zone of map.world.zones) {
        if (zone.resourceId !== resourceId || !plugin.manifest.zoneKinds.includes(zone.kind)) continue;
        const area = pluginZonePrivateArea(map.world, zone);
        if (area && !areaCovers(area, zone)) {
          throw new PluginKvError('INVALID_KEY', '资源区域跨越了私密区边界');
        }
        const privateAreaId = area?.id ?? '';
        if (domain && (domain.privateAreaId !== privateAreaId || (privateAreaId && domain.mapId !== mapId))) {
          throw new PluginKvError('INVALID_KEY', '资源跨越了多个私密域');
        }
        domain ??= { mapId, privateAreaId };
        if (!targetsByMap.has(mapId)) {
          targetsByMap.set(mapId, { mapId, zoneId: zone.id, privateAreaId });
        }
      }
    }
    return [...targetsByMap.values()];
  }

  private publishResource(pluginId: string, resourceId: string, event: string, payload: unknown): number {
    if (this.disposed || this.instanceControllers.get(pluginId)?.signal.aborted) return 0;
    const id = typeof resourceId === 'string' ? resourceId.trim() : '';
    if (!id || id.length > 128) throw new PluginKvError('INVALID_KEY', 'Resource ID must have 1 to 128 characters after trimming');
    const eventName = typeof event === 'string' ? event.trim() : '';
    if (!eventName) throw new PluginKvError('INVALID_KEY', 'Event name is required');
    const targets = this.resourceTargets(pluginId, id);
    if (targets.length === 0) throw wrongResource();
    const nextRevision = this.revision(pluginId, id, false) + 1;
    const messages: Array<{ privateAreaId: string; message: PluginEventMessage }> = [];
    for (const target of targets) {
      const message: PluginEventMessage = {
        pluginId,
        mapId: target.mapId,
        zoneId: target.zoneId,
        resourceId: id,
        revision: nextRevision,
        event: eventName,
        payload,
      };
      if (!jsonWithinLimit(message, PLUGIN_MAX_EVENT_BYTES)) {
        throw new PluginKvError('INVALID_VALUE', `Plugin event payload must be JSON-serializable and within ${PLUGIN_MAX_EVENT_BYTES} bytes`);
      }
      messages.push({ privateAreaId: target.privateAreaId, message });
    }
    const revision = this.revision(pluginId, id, true);
    for (const entry of messages) {
      entry.message.revision = revision;
      this.broadcastMap(entry.privateAreaId, entry.message);
    }
    return revision;
  }

  async handleRequest(client: SpaceClient, raw: unknown): Promise<PluginResponse> {
    if (!jsonWithinLimit(raw, PLUGIN_MAX_REQUEST_BYTES)) return fail('PAYLOAD_TOO_LARGE', '请求体积超过 2 KiB 限制');
    const parsed = pluginRequestSchema.safeParse(raw);
    if (!parsed.success) return fail('BAD_REQUEST', '插件请求参数无效');

    const req = parsed.data;
    const { sessionId } = client;
    const { plugins } = this.options;
    const plugin = plugins.plugins.get(req.pluginId);
    const instance = this.instances.get(req.pluginId);
    if (!plugin?.server || !instance) return fail('UNKNOWN_PLUGIN', '插件未启用或不支持服务端请求');

    if (req.op === 'close') {
      return this.executeRequest(client, req, plugin, instance);
    }

    let inFlight = this.inFlightRequests.get(sessionId);
    if (inFlight && inFlight.size >= MAX_IN_FLIGHT_REQUESTS) return rateLimited();
    const now = performance.now();
    const recent = (this.requestTimes.get(sessionId) ?? []).filter(time => now - time < 1000);
    if (recent.length >= REQUESTS_PER_SECOND) return rateLimited();
    this.requestTimes.set(sessionId, [...recent, now]);
    if (!inFlight) {
      inFlight = new Set<symbol>();
      this.inFlightRequests.set(sessionId, inFlight);
    }
    const token = Symbol();
    inFlight.add(token);
    try {
      return await this.executeRequest(client, req, plugin, instance);
    } finally {
      inFlight.delete(token);
      if (inFlight.size === 0 && this.inFlightRequests.get(sessionId) === inFlight) {
        this.inFlightRequests.delete(sessionId);
      }
    }
  }

  private async executeRequest(
    client: SpaceClient,
    req: PluginRequest,
    plugin: NonNullable<ReturnType<LoadedPluginRegistry['plugins']['get']>>,
    instance: ServerPluginInstance,
  ): Promise<PluginResponse> {
    const { sessionId } = client;
    const { authorize, getConnectionGeneration, maps, state } = this.options;

    const expectedGen = getConnectionGeneration(sessionId);
    const profile = await authorize(client).catch(() => undefined);
    if (!profile || this.disposed || getConnectionGeneration(sessionId) !== expectedGen) {
      return fail('UNAUTHORIZED', '登录状态已失效');
    }

    const player = state.players.get(sessionId);
    const map = player && maps.get(player.mapId);
    const isOriginalConnection = () => !this.disposed &&
      getConnectionGeneration(sessionId) === expectedGen && state.players.get(sessionId) === player;
    if (req.op === 'mapState') {
      if (!player?.connected || !map) return staleContext();
      const { id: mapId, world } = map;
      const { privateAreaId } = player;
      const { role } = profile;
      const isStillValid = () => isOriginalConnection() && player.connected && player.mapId === mapId &&
        player.privateAreaId === privateAreaId && player.role === role && this.readRole.get(player.userId)?.role === role;
      const zones = world.zones.filter(zone => plugin.manifest.zoneKinds.includes(zone.kind) &&
        canReceive({ mapId, privateAreaId: pluginZonePrivateArea(world, zone)?.id ?? '' }, player));
      const allowedResources = new Set(zones.map(zone => zone.resourceId));
      const kv = createPluginKvStore(this.options.database, {
        spaceId: this.options.spaceId, pluginId: req.pluginId,
        beforeRead(resourceId) {
          if (!isStillValid()) throw staleWrite();
          if (!allowedResources.has(resourceId)) throw wrongResource();
        },
        beforeWrite: () => { throw new PluginKvError('READ_ONLY', '地图状态请求只能读取数据'); },
      });
      try {
        const data = await instance.onMapState?.({
          spaceId: this.options.spaceId, pluginId: req.pluginId, mapId, zones, kv,
          actor: { sessionId, userId: profile.id, name: profile.name, role, mapId, privateAreaId },
        });
        if (!isStillValid()) return staleContext();
        return enforceResponseSize({ ok: true, mapId, data });
      } catch (error) {
        return error instanceof PluginKvError
          ? fail(error.code, error.message)
          : fail('PLUGIN_ERROR', '插件执行失败');
      }
    }

    const subKey = (mapId: string) => `${req.pluginId}\0${mapId}\0${req.zoneId}`;
    if (req.op === 'close') {
      const subscriptions = this.subscriptions.get(sessionId);
      const currentKey = player && subKey(player.mapId);
      const key = currentKey && subscriptions?.has(currentKey) ? currentKey :
        [...(subscriptions?.entries() ?? [])].find(([, sub]) => sub.pluginId === req.pluginId && sub.zoneId === req.zoneId)?.[0];
      if (key) this.closeSubscription(sessionId, key);
      return { ok: true };
    }

    const zone = map && currentZones(map.world, player).find(zone =>
      zone.id === req.zoneId && plugin.manifest.zoneKinds.includes(zone.kind));
    if (!player?.connected || !map || !zone) return fail('OUT_OF_ZONE', '请先走进对应功能区');

    this.syncPlayerSubscriptions(sessionId);
    const metadata = { mapId: map.id, zoneId: zone.id, resourceId: zone.resourceId };
    if (req.op === 'command' && !instance.onCommand) {
      return { ...fail('UNSUPPORTED_COMMAND', '插件不支持此操作'), ...metadata };
    }
    const key = subKey(map.id);
    const scope = { pluginId: req.pluginId, mapId: map.id, resourceId: zone.resourceId };
    const zoneAreaId = pluginZonePrivateArea(map.world, zone)?.id ?? '';
    const initialPrivateAreaId = player.privateAreaId;
    if (zoneAreaId !== initialPrivateAreaId) return fail('OUT_OF_ZONE', '请先走进对应功能区');
    const audience = { ...scope, privateAreaId: initialPrivateAreaId };
    const dispatch = async (): Promise<PluginResponse> => {
      if (!isOriginalConnection()) return staleContext();
      const subscriptions = this.subscriptions.get(sessionId) ?? new Map<string, Subscription>();
      const sub = subscriptions.get(key) ?? {
        ...audience, zoneId: zone.id, role: profile.role, controller: new AbortController(),
        connectionGen: expectedGen, subscribedAt: Date.now(),
      };
      subscriptions.set(key, sub);
      this.subscriptions.set(sessionId, subscriptions);

      const initialRole = profile.role;
      let authorizationInvalidated = false;
      const isStillValidSync = () => isOriginalConnection() && !authorizationInvalidated &&
        this.subscriptions.get(sessionId)?.get(key) === sub &&
        sub.role === initialRole && this.isSubscriptionActive(sessionId, sub, player);
      const validateAccess = (resourceId: string) => {
        if (!isStillValidSync()) throw staleWrite();
        if (resourceId.trim() !== zone.resourceId) throw wrongResource();
      };
      const kv = createPluginKvStore(this.options.database, {
        spaceId: this.options.spaceId, pluginId: req.pluginId,
        beforeRead: validateAccess, beforeWrite: validateAccess,
      });
      const closeContext: CloseContext = {
        ...scope, spaceId: this.options.spaceId, signal: sub.controller.signal, zone, kv,
        actor: { sessionId, userId: profile.id, name: profile.name, role: initialRole, mapId: map.id, privateAreaId: sub.privateAreaId },
        participants: () => this.participants(audience),
        broadcast: (event, payload, revision) => this.broadcast(audience, event, payload, revision),
        nextRevision: resourceId => { validateAccess(resourceId); return this.revision(req.pluginId, resourceId, true); },
      };
      sub.closeContext = closeContext;
      const closeCurrentSubscription = () => {
        if (sub.closeContext === closeContext && this.subscriptions.get(sessionId)?.get(key) === sub) {
          this.closeSubscription(sessionId, key);
        }
      };
      const context: PluginRequestContext = {
        ...closeContext,
        broadcast: (event, payload, revision) => {
          if (isStillValidSync()) closeContext.broadcast(event, payload, revision);
        },
        broadcastMap: (event, payload, revision) => {
          if (isStillValidSync()) this.broadcastMap(zoneAreaId, { ...scope, zoneId: zone.id, event, payload, revision });
        },
        assertStillValid: async () => {
          if (!isStillValidSync()) {
            authorizationInvalidated = true;
            if (this.subscriptions.get(sessionId)?.get(key) === sub) this.closeSubscription(sessionId, key);
            return false;
          }
          const latest = await authorize(client).catch(() => undefined);
          const valid = latest?.role === initialRole && isStillValidSync();
          if (!valid) {
            authorizationInvalidated = true;
            if (this.subscriptions.get(sessionId)?.get(key) === sub) this.closeSubscription(sessionId, key);
          }
          return valid;
        },
      };

      try {
        if (!isStillValidSync()) {
          closeCurrentSubscription();
          return staleContext();
        }
        if (req.op === 'command') {
          const result = await instance.onCommand?.(context, req.command!, req.payload, req.operationId);
          if (!isStillValidSync()) return staleContext();
          return enforceResponseSize({ ...(result ?? fail('UNSUPPORTED_COMMAND', '插件不支持此操作')), ...metadata });
        }
        const snapshot = req.op === 'resync'
          ? await (instance.onResync ?? instance.onOpen)?.call(instance, context, req.sinceRevision)
          : await instance.onOpen?.(context);
        if (!isStillValidSync()) {
          closeCurrentSubscription();
          return staleContext();
        }
        const { revision, data } = snapshot ?? { revision: this.revision(req.pluginId, zone.resourceId), data: null };
        const response = enforceResponseSize({ ok: true, ...metadata, revision, data });
        if (!response.ok) closeCurrentSubscription();
        return response;
      } catch (error) {
        if (req.op !== 'command') closeCurrentSubscription();
        return error instanceof PluginKvError
          ? fail(error.code, error.message)
          : fail('PLUGIN_ERROR', '插件执行失败');
      }
    };

    if (req.op !== 'command') return dispatch();
    const result = await this.runCommand(sessionId, req, audience, profile.role, dispatch);
    if (result.ok && (!isOriginalConnection() || !player.connected || player.mapId !== map.id ||
        player.privateAreaId !== initialPrivateAreaId || player.role !== profile.role ||
        this.readRole.get(player.userId)?.role !== profile.role || !currentZones(map.world, player).includes(zone))) return staleContext();
    return result;
  }

  private runCommand(sessionId: string, req: PluginRequest, scope: AudienceScope, role: Player['role'], dispatch: () => Promise<PluginResponse>) {
    const now = performance.now();
    const key = req.operationId && JSON.stringify([scope.pluginId, scope.mapId, scope.resourceId, scope.privateAreaId, role, req.operationId]);
    const cache = this.commands.get(sessionId) ?? new Map<string, CachedCommand>();
    if (key) {
      for (const [id, entry] of cache) if (entry.expiresAt <= now) cache.delete(id);
      const cached = cache.get(key);
      if (cached) return cached.response;
    }
    const recent = (this.commandTimes.get(sessionId) ?? []).filter(time => now - time < 1000);
    if (recent.length >= COMMANDS_PER_SECOND) return rateLimited();
    if (key && cache.size >= MAX_CACHED_COMMANDS) {
      const completed = [...cache].find(([, entry]) => Number.isFinite(entry.expiresAt));
      if (!completed) return rateLimited();
      cache.delete(completed[0]);
    }
    this.commandTimes.set(sessionId, [...recent, now]);
    if (!key) return dispatch();

    // Share the same in-flight response as well as its completed result.
    const entry: CachedCommand = { response: Promise.resolve().then(dispatch), expiresAt: Infinity };
    cache.set(key, entry);
    this.commands.set(sessionId, cache);
    const completed = () => { entry.expiresAt = performance.now() + COMMAND_TTL_MS; };
    void entry.response.then(completed, completed);
    return entry.response;
  }
}
