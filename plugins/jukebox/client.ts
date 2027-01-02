import type {
  ClientPluginAudioControls,
  ClientPluginModule,
  ClientPluginMusicStatus,
  ClientPluginMusicTrack,
  ClientPluginPlayerState,
  PluginEventMessage,
  Zone,
} from '@impartation/shared';

type JukeboxPlayMode = 'shuffle' | 'loop';
type JukeboxTrackSource = 'manual' | 'auto' | 'none';

interface JukeboxTrack {
  id: string;
  title: string;
  url: string;
  durationMs: number;
}

interface JukeboxCatalogItem {
  id: string;
  title: string;
  durationMs: number;
}

interface JukeboxCatalogPage {
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
  items: JukeboxCatalogItem[];
}

interface JukeboxPlaybackState {
  collection: string;
  trackCount: number;
  playing: boolean;
  mode: JukeboxPlayMode;
  loop: boolean;
  track: JukeboxTrack | null;
  playbackId: string | null;
  startedAt: number;
  requestedBy: string;
  source: JukeboxTrackSource;
  updatedAt: number;
}

interface JukeboxMapZoneSnapshot {
  zoneId: string;
  resourceId: string;
  revision: number;
  state: JukeboxPlaybackState;
}

interface ResourceAudioStatusEntry {
  status: ClientPluginMusicStatus;
  playbackId: string | null;
}

interface MapHostBridge {
  recompute(): void;
  retryPlayback(): void;
}

interface ActiveWinner {
  zoneId: string;
  resourceId: string;
  playbackId: string;
  url: string;
  startedAt: number;
  durationMs: number;
  loop: boolean;
  weight: number;
}

const DEFAULT_COLLECTION = 'default';
const DEFAULT_RADIUS_TILES = 10;
const DEFAULT_PAGE_SIZE = 20;
const EPSILON = 1e-8;
const SVG_NS = 'http://www.w3.org/2000/svg';

// Module-local per-resource local mute & playback status shared between mountMap and mount panels.
const mutedResources = new Set<string>();
const resourceAudioStatuses = new Map<string, ResourceAudioStatusEntry>();
const activeMapHosts = new Set<MapHostBridge>();
const panelListeners = new Map<string, Set<() => void>>();

function notifyPanelsForResource(resourceId: string): void {
  const listeners = panelListeners.get(resourceId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

function isResourceMuted(resourceId: string): boolean {
  return mutedResources.has(resourceId);
}

function setResourceMuted(resourceId: string, muted: boolean): void {
  if (muted) {
    mutedResources.add(resourceId);
    resourceAudioStatuses.delete(resourceId);
  } else {
    mutedResources.delete(resourceId);
  }
  for (const host of [...activeMapHosts]) {
    host.recompute();
  }
  notifyPanelsForResource(resourceId);
}

function getResourceAudioStatus(resourceId: string, playbackId: string | null): ClientPluginMusicStatus {
  const entry = resourceAudioStatuses.get(resourceId);
  if (!entry) return 'idle';
  if (entry.playbackId && playbackId && entry.playbackId !== playbackId) return 'idle';
  return entry.status;
}

function setResourceAudioStatus(resourceId: string, status: ClientPluginMusicStatus, playbackId: string | null): void {
  const current = resourceAudioStatuses.get(resourceId);
  if (status === 'idle') {
    if (!current) return;
    resourceAudioStatuses.delete(resourceId);
    notifyPanelsForResource(resourceId);
    return;
  }
  if (current && current.status === status && current.playbackId === playbackId) return;
  resourceAudioStatuses.set(resourceId, { status, playbackId });
  notifyPanelsForResource(resourceId);
}

function registerPanelListener(resourceId: string, listener: () => void): () => void {
  let set = panelListeners.get(resourceId);
  if (!set) {
    set = new Set();
    panelListeners.set(resourceId, set);
  }
  set.add(listener);
  return () => {
    const current = panelListeners.get(resourceId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      panelListeners.delete(resourceId);
    }
    pruneSharedStateIfIdle();
  };
}

function pruneSharedStateIfIdle(): void {
  if (activeMapHosts.size === 0 && panelListeners.size === 0) {
    mutedResources.clear();
    resourceAudioStatuses.clear();
  }
}

function retryMapPlayback(panelAudio?: ClientPluginAudioControls): void {
  if (panelAudio?.retryPlayback) {
    panelAudio.retryPlayback();
    return;
  }
  for (const host of [...activeMapHosts]) {
    host.retryPlayback();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTrack(raw: unknown): JukeboxTrack | null {
  if (!isRecord(raw)) return null;
  const { id, title, url, durationMs } = raw;
  if (typeof id !== 'string' || !id.trim()) return null;
  if (typeof title !== 'string' || !title.trim()) return null;
  if (typeof url !== 'string' || !url.trim()) return null;
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  return {
    id: id.trim(),
    title: title.trim(),
    url: url.trim(),
    durationMs: Math.max(1, Math.round(durationMs)),
  };
}

function parsePlaybackState(raw: unknown): JukeboxPlaybackState | undefined {
  if (!isRecord(raw)) return undefined;
  const collection = typeof raw.collection === 'string' && raw.collection.trim()
    ? raw.collection.trim()
    : DEFAULT_COLLECTION;
  const trackCount = typeof raw.trackCount === 'number' && Number.isInteger(raw.trackCount) && raw.trackCount >= 0
    ? raw.trackCount
    : 0;
  const mode: JukeboxPlayMode = raw.mode === 'loop' ? 'loop' : 'shuffle';
  const track = parseTrack(raw.track);
  const playbackId = typeof raw.playbackId === 'string' && raw.playbackId.trim()
    ? raw.playbackId.trim()
    : null;
  const playing = raw.playing === true && track !== null;
  const loop = typeof raw.loop === 'boolean' ? raw.loop : (mode === 'loop' || trackCount <= 1);
  const startedAt = typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt) && raw.startedAt >= 0
    ? raw.startedAt
    : 0;
  const requestedBy = typeof raw.requestedBy === 'string' ? raw.requestedBy : '';
  const source: JukeboxTrackSource = raw.source === 'manual' || raw.source === 'auto' ? raw.source : 'none';
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;

  return {
    collection,
    trackCount,
    playing,
    mode,
    loop,
    track: playing ? track : null,
    playbackId: playing ? playbackId : null,
    startedAt: playing ? startedAt : 0,
    requestedBy: playing ? requestedBy : '',
    source: playing ? source : 'none',
    updatedAt,
  };
}

function parseCatalogPage(raw: unknown): JukeboxCatalogPage | undefined {
  if (!isRecord(raw)) return undefined;
  const offset = typeof raw.offset === 'number' && Number.isInteger(raw.offset) && raw.offset >= 0 ? raw.offset : 0;
  const limit = typeof raw.limit === 'number' && Number.isInteger(raw.limit) && raw.limit >= 1
    ? raw.limit
    : DEFAULT_PAGE_SIZE;
  const total = typeof raw.total === 'number' && Number.isInteger(raw.total) && raw.total >= 0 ? raw.total : 0;
  const items: JukeboxCatalogItem[] = [];
  if (Array.isArray(raw.items)) {
    const seen = new Set<string>();
    for (const entry of raw.items) {
      if (!isRecord(entry)) continue;
      const { id, title, durationMs } = entry;
      if (typeof id !== 'string' || !id.trim() || seen.has(id.trim())) continue;
      if (typeof title !== 'string' || !title.trim()) continue;
      const duration = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
        ? Math.max(1, Math.round(durationMs))
        : 0;
      seen.add(id.trim());
      items.push({ id: id.trim(), title: title.trim(), durationMs: duration });
    }
  }
  const hasMore = typeof raw.hasMore === 'boolean' ? raw.hasMore : (offset + items.length < total);
  return { offset, limit, total, hasMore, items };
}

function parseMapZones(raw: unknown): JukeboxMapZoneSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const result: JukeboxMapZoneSnapshot[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.zoneId !== 'string' || !item.zoneId) continue;
    const state = parsePlaybackState(item.state);
    if (!state) continue;
    const revision = typeof item.revision === 'number' && Number.isInteger(item.revision) && item.revision >= 0
      ? item.revision
      : 0;
    result.push({
      zoneId: item.zoneId,
      resourceId: typeof item.resourceId === 'string' ? item.resourceId : '',
      revision,
      state,
    });
  }
  return result;
}

function nextOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '00:00';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

function computeElapsedMs(state: JukeboxPlaybackState, nowMs: number): number {
  const track = state.track;
  if (!state.playing || !track || track.durationMs <= 0) return 0;
  const raw = nowMs - state.startedAt;
  if (raw <= 0) return 0;
  if (state.loop) {
    return raw % track.durationMs;
  }
  return Math.min(raw, track.durationMs);
}

function createIcon(doc: Document, paths: readonly string[]): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('jukebox-icon');
  for (const d of paths) {
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const ICON_PLAY = ['M6 4l14 8-14 8z'];
const ICON_STOP = ['M6 6h12v12H6z'];
const ICON_NEXT = ['M5 5l10 7-10 7z', 'M19 5v14'];
const ICON_SHUFFLE = ['M16 3h5v5', 'M4 20L21 3', 'M21 16v5h-5', 'M15 15l6 6', 'M4 4l5 5'];
const ICON_REPEAT = ['M17 2l4 4-4 4', 'M3 11V9a4 4 0 0 1 4-4h14', 'M7 22l-4-4 4-4', 'M21 13v2a4 4 0 0 1-4 4H3'];
const ICON_VOLUME_ON = ['M11 5L6 9H2v6h4l5 4z', 'M15.5 8.5a5 5 0 0 1 0 7', 'M19 5a9 9 0 0 1 0 14'];
const ICON_VOLUME_OFF = ['M11 5L6 9H2v6h4l5 4z', 'M22 9l-6 6', 'M16 9l6 6'];

function closestButton(target: EventTarget | null): HTMLButtonElement | null {
  if (!target || typeof target !== 'object' || !('closest' in target)) return null;
  const closest = (target as { closest?: (selector: string) => unknown }).closest;
  if (typeof closest !== 'function') return null;
  const found = closest.call(target, 'button');
  return found && typeof found === 'object' ? (found as HTMLButtonElement) : null;
}

const buttonContentCache = new WeakMap<HTMLButtonElement, { iconKey: string; labelEl: HTMLSpanElement }>();

function setButtonContent(doc: Document, button: HTMLButtonElement, iconPaths: readonly string[], label: string): void {
  const iconKey = iconPaths.join('|');
  const cached = buttonContentCache.get(button);
  if (cached && cached.iconKey === iconKey) {
    if (cached.labelEl.textContent !== label) cached.labelEl.textContent = label;
    return;
  }
  const icon = createIcon(doc, iconPaths);
  const text = doc.createElement('span');
  text.className = 'jukebox-btn-label';
  text.textContent = label;
  button.replaceChildren(icon, text);
  buttonContentCache.set(button, { iconKey, labelEl: text });
}

function pointOnSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): boolean {
  const cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  if (Math.abs(cross) > EPSILON) return false;
  return px >= Math.min(ax, bx) - EPSILON
    && px <= Math.max(ax, bx) + EPSILON
    && py >= Math.min(ay, by) - EPSILON
    && py <= Math.max(ay, by) + EPSILON;
}

function pointInPolygon(px: number, py: number, polygon: readonly { x: number; y: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!;
    const b = polygon[j]!;
    if (pointOnSegment(px, py, a.x, a.y, b.x, b.y)) return true;
    if ((a.y > py) !== (b.y > py) && px < ((b.x - a.x) * (py - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

function distancePointToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= EPSILON) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}

function distanceToZone(zone: Zone, px: number, py: number): number {
  if (zone.polygon && zone.polygon.length >= 3) {
    if (pointInPolygon(px, py, zone.polygon)) return 0;
    let minDistance = Infinity;
    for (let i = 0, j = zone.polygon.length - 1; i < zone.polygon.length; j = i++) {
      const a = zone.polygon[j]!;
      const b = zone.polygon[i]!;
      const d = distancePointToSegment(px, py, a.x, a.y, b.x, b.y);
      if (d < minDistance) minDistance = d;
    }
    return minDistance;
  }
  const dx = Math.max(zone.x - px, 0, px - (zone.x + zone.width));
  const dy = Math.max(zone.y - py, 0, py - (zone.y + zone.height));
  return Math.hypot(dx, dy);
}

function computeZoneWeight(
  zone: Zone,
  player: ClientPluginPlayerState,
  zonePrivateAreaId: string,
  tileSize: number,
): number {
  if (zonePrivateAreaId !== player.privateAreaId) return 0;
  const rawRadius = zone.properties.radiusTiles;
  const radiusTiles = typeof rawRadius === 'number' && Number.isFinite(rawRadius)
    ? rawRadius
    : DEFAULT_RADIUS_TILES;
  const dist = distanceToZone(zone, player.x, player.y);
  if (dist === 0) return 1;
  if (radiusTiles <= 0) return 0;
  const maxDist = radiusTiles * tileSize;
  if (maxDist <= 0 || dist >= maxDist) return 0;
  return 0.5 * (1 + Math.cos((Math.PI * dist) / maxDist));
}

const plugin: ClientPluginModule = {
  entry(zone) {
    const propTitle = typeof zone.properties.title === 'string' && zone.properties.title.trim()
      ? zone.properties.title.trim()
      : '';
    return {
      label: '点唱机',
      icon: 'plugin',
      title: propTitle || '点唱机',
      size: 'sm',
    };
  },

  mountMap(ctx) {
    const { signal } = ctx;
    const audio = ctx.audio;
    let disposed = false;
    let fetchSeq = 0;
    let mutationSeq = 0;
    let latestPlayer: ClientPluginPlayerState | undefined;
    let lastActiveKey = '';
    let activeWinner: ActiveWinner | null = null;

    const zoneStates = new Map<string, JukeboxPlaybackState>();
    const zoneRevisions = new Map<string, number>();
    const zoneMutationSeq = new Map<string, number>();

    const clearWinnerStatusIfChanged = (nextWinner: ActiveWinner | null) => {
      if (!activeWinner) return;
      if (
        !nextWinner
        || activeWinner.resourceId !== nextWinner.resourceId
        || activeWinner.playbackId !== nextWinner.playbackId
      ) {
        setResourceAudioStatus(activeWinner.resourceId, 'idle', null);
      }
    };

    const recomputeAudio = () => {
      if (disposed || signal.aborted || !audio?.setMusicTrack) return;
      if (!latestPlayer) {
        clearWinnerStatusIfChanged(null);
        activeWinner = null;
        if (lastActiveKey !== '') {
          lastActiveKey = '';
          audio.setMusicTrack('jukebox', null);
        }
        return;
      }

      let winner: ActiveWinner | null = null;
      for (const zone of ctx.zones) {
        if (isResourceMuted(zone.resourceId)) continue;
        const state = zoneStates.get(zone.id);
        if (!state || !state.playing || !state.track) continue;
        const weight = computeZoneWeight(zone, latestPlayer, ctx.zonePrivateAreaId(zone.id), ctx.tileSize);
        if (weight <= 0) continue;

        if (!winner || weight > winner.weight || (weight === winner.weight && zone.id < winner.zoneId)) {
          winner = {
            zoneId: zone.id,
            resourceId: zone.resourceId,
            playbackId: state.playbackId ?? `${zone.resourceId}:${state.track.id}:${state.startedAt}`,
            url: state.track.url,
            startedAt: state.startedAt,
            durationMs: state.track.durationMs,
            loop: state.loop,
            weight,
          };
        }
      }

      clearWinnerStatusIfChanged(winner);
      activeWinner = winner;

      if (!winner) {
        if (lastActiveKey !== '') {
          lastActiveKey = '';
          audio.setMusicTrack('jukebox', null);
        }
        return;
      }

      const nextKey = [
        winner.resourceId,
        winner.playbackId,
        winner.url,
        winner.startedAt,
        winner.durationMs,
        winner.loop ? '1' : '0',
        winner.weight,
      ].join('\0');
      if (nextKey === lastActiveKey) return;
      lastActiveKey = nextKey;

      const trackPayload: ClientPluginMusicTrack = {
        url: winner.url,
        loop: winner.loop,
        weight: winner.weight,
        playbackId: winner.playbackId,
        startedAt: winner.startedAt,
        durationMs: winner.durationMs,
      };
      audio.setMusicTrack('jukebox', trackPayload);
    };

    const loadMapState = () => {
      if (disposed || signal.aborted || !ctx.isConnected()) return;
      const seq = ++fetchSeq;
      const startMutation = mutationSeq;
      void ctx.fetchMapState().then(res => {
        if (disposed || signal.aborted || seq !== fetchSeq || !res.ok || !isRecord(res.data)) return;
        const zones = parseMapZones(res.data.zones);
        const presentZoneIds = new Set<string>();
        for (const item of zones) {
          presentZoneIds.add(item.zoneId);
          if ((zoneMutationSeq.get(item.zoneId) ?? 0) > startMutation) continue;
          const prevRev = zoneRevisions.get(item.zoneId) ?? -1;
          if (item.revision < prevRev) continue;
          zoneRevisions.set(item.zoneId, item.revision);
          zoneStates.set(item.zoneId, item.state);
        }
        for (const zone of ctx.zones) {
          if (!presentZoneIds.has(zone.id) && (zoneMutationSeq.get(zone.id) ?? 0) <= startMutation) {
            zoneStates.delete(zone.id);
          }
        }
        recomputeAudio();
      }).catch(() => {});
    };

    const bridge: MapHostBridge = {
      recompute: recomputeAudio,
      retryPlayback() {
        if (disposed || signal.aborted) return;
        audio?.retryPlayback?.();
      },
    };
    activeMapHosts.add(bridge);

    const unsubscribeMusicStatus = audio?.onMusicStatus?.(status => {
      if (disposed || signal.aborted || !activeWinner) return;
      setResourceAudioStatus(activeWinner.resourceId, status, activeWinner.playbackId);
    });

    let initialFetchStarted = false;
    const unsubscribePlayer = ctx.onPlayerState(player => {
      if (disposed || signal.aborted) return;
      const prevAreaId = latestPlayer?.privateAreaId;
      latestPlayer = player;
      recomputeAudio();
      if (!initialFetchStarted) return;
      if (prevAreaId !== undefined ? player.privateAreaId !== prevAreaId : player.privateAreaId !== '') {
        loadMapState();
      }
    });

    const unsubscribeEvent = ctx.onEvent(event => {
      if (disposed || signal.aborted || event.event !== 'jukebox:state') return;
      const rawState = isRecord(event.payload) ? event.payload.state : undefined;
      const state = parsePlaybackState(rawState);
      if (!state) return;

      let updated = false;
      for (const zone of ctx.zones) {
        const matches = zone.id === event.zoneId
          || (Boolean(event.resourceId) && zone.resourceId === event.resourceId);
        if (!matches) continue;
        const prevRev = zoneRevisions.get(zone.id) ?? -1;
        if (event.revision < prevRev) continue;
        const prevState = zoneStates.get(zone.id);
        zoneRevisions.set(zone.id, event.revision);
        zoneMutationSeq.set(zone.id, ++mutationSeq);
        zoneStates.set(zone.id, state);
        if (!state.playing || prevState?.playbackId !== state.playbackId) {
          setResourceAudioStatus(zone.resourceId, 'idle', null);
        }
        updated = true;
      }

      if (updated) {
        recomputeAudio();
      }
    });

    initialFetchStarted = true;
    loadMapState();

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      lastActiveKey = '';
      if (activeWinner) {
        setResourceAudioStatus(activeWinner.resourceId, 'idle', null);
        activeWinner = null;
      }
      activeMapHosts.delete(bridge);
      unsubscribeMusicStatus?.();
      unsubscribeEvent();
      unsubscribePlayer();
      audio?.setMusicTrack?.('jukebox', null);
      pruneSharedStateIfIdle();
    };

    if (signal.aborted) {
      cleanup();
    } else {
      signal.addEventListener('abort', cleanup, { once: true });
    }

    return cleanup;
  },

  mount(body, controls, ctx) {
    const doc = body.ownerDocument ?? document;
    const { signal } = ctx;
    const resourceId = ctx.zone.resourceId;
    const zoneCollection = typeof ctx.zone.properties.collection === 'string' && ctx.zone.properties.collection.trim()
      ? ctx.zone.properties.collection.trim()
      : DEFAULT_COLLECTION;

    let disposed = false;
    let loaded = false;
    let catalogLoaded = false;
    let openError: string | null = null;
    let pending = false;
    let pageLoading = false;
    let resyncInFlight = false;
    let lastRevision = -1;
    let state: JukeboxPlaybackState = {
      collection: zoneCollection,
      trackCount: 0,
      playing: false,
      mode: 'shuffle',
      loop: true,
      track: null,
      playbackId: null,
      startedAt: 0,
      requestedBy: '',
      source: 'none',
      updatedAt: 0,
    };
    let page: JukeboxCatalogPage = {
      offset: 0,
      limit: DEFAULT_PAGE_SIZE,
      total: 0,
      hasMore: false,
      items: [],
    };
    let renderedPageKey = '';
    let panelAudioStatus: ClientPluginMusicStatus = 'idle';
    let progressTimer: ReturnType<typeof setInterval> | null = null;

    const trackRowMap = new Map<string, { row: HTMLDivElement; actionBtn: HTMLButtonElement }>();

    // Persistent DOM skeleton to preserve scroll position and keyboard focus across updates.
    const root = doc.createElement('div');
    root.className = 'jukebox-root';

    const loadingNote = doc.createElement('p');
    loadingNote.className = 'jukebox-loading';
    loadingNote.textContent = '正在加载点唱机…';

    const emptyBox = doc.createElement('div');
    emptyBox.className = 'jukebox-empty';
    emptyBox.hidden = true;
    const emptyHeading = doc.createElement('strong');
    const emptyDetail = doc.createElement('p');
    emptyBox.append(emptyHeading, emptyDetail);

    const mainSection = doc.createElement('div');
    mainSection.className = 'jukebox-main';
    mainSection.hidden = true;

    const header = doc.createElement('div');
    header.className = 'jukebox-header';

    const nowRow = doc.createElement('div');
    nowRow.className = 'jukebox-now-row';

    const statusEl = doc.createElement('p');
    statusEl.className = 'jukebox-status';

    const timeEl = doc.createElement('span');
    timeEl.className = 'jukebox-time';
    timeEl.setAttribute('aria-hidden', 'true');
    timeEl.hidden = true;

    nowRow.append(statusEl, timeEl);

    const metaEl = doc.createElement('p');
    metaEl.className = 'jukebox-meta';

    header.append(nowRow, metaEl);

    const banner = doc.createElement('div');
    banner.className = 'jukebox-banner';
    banner.hidden = true;
    const bannerText = doc.createElement('p');
    bannerText.className = 'jukebox-banner-text';
    const bannerActionBtn = doc.createElement('button');
    bannerActionBtn.type = 'button';
    bannerActionBtn.className = 'jukebox-btn jukebox-btn-primary jukebox-banner-btn';
    bannerActionBtn.dataset.jukeboxAction = 'retryLocal';
    banner.append(bannerText, bannerActionBtn);

    const controlsRow = doc.createElement('div');
    controlsRow.className = 'jukebox-controls';

    const playStopBtn = doc.createElement('button');
    playStopBtn.type = 'button';
    playStopBtn.className = 'jukebox-btn';

    const nextBtn = doc.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'jukebox-btn';
    nextBtn.dataset.jukeboxAction = 'next';
    setButtonContent(doc, nextBtn, ICON_NEXT, '下一首');

    const modeBtn = doc.createElement('button');
    modeBtn.type = 'button';
    modeBtn.className = 'jukebox-btn';
    modeBtn.dataset.jukeboxAction = 'toggleMode';

    controlsRow.append(playStopBtn, nextBtn, modeBtn);

    const localRow = doc.createElement('div');
    localRow.className = 'jukebox-local-bar';
    const localNote = doc.createElement('span');
    localNote.className = 'jukebox-local-note';
    const localMuteBtn = doc.createElement('button');
    localMuteBtn.type = 'button';
    localMuteBtn.className = 'jukebox-btn jukebox-btn-ghost jukebox-local-mute';
    localMuteBtn.dataset.jukeboxAction = 'toggleLocalMute';
    localRow.append(localNote, localMuteBtn);

    const catalogSection = doc.createElement('div');
    catalogSection.className = 'jukebox-catalog';

    const catalogHeader = doc.createElement('div');
    catalogHeader.className = 'jukebox-catalog-header';
    const catalogTitle = doc.createElement('span');
    catalogTitle.className = 'jukebox-catalog-title';
    catalogTitle.textContent = '曲库';
    const catalogCount = doc.createElement('span');
    catalogCount.className = 'jukebox-catalog-count';
    catalogHeader.append(catalogTitle, catalogCount);

    const trackList = doc.createElement('div');
    trackList.className = 'jukebox-tracks';
    trackList.setAttribute('role', 'list');
    trackList.setAttribute('aria-label', '曲库列表');

    const paginationBar = doc.createElement('div');
    paginationBar.className = 'jukebox-pagination';
    paginationBar.hidden = true;
    const prevPageBtn = doc.createElement('button');
    prevPageBtn.type = 'button';
    prevPageBtn.className = 'jukebox-btn jukebox-btn-ghost jukebox-page-btn';
    prevPageBtn.dataset.jukeboxAction = 'prevPage';
    prevPageBtn.textContent = '上一页';
    const pageInfo = doc.createElement('span');
    pageInfo.className = 'jukebox-page-info';
    const nextPageBtn = doc.createElement('button');
    nextPageBtn.type = 'button';
    nextPageBtn.className = 'jukebox-btn jukebox-btn-ghost jukebox-page-btn';
    nextPageBtn.dataset.jukeboxAction = 'nextPage';
    nextPageBtn.textContent = '下一页';
    paginationBar.append(prevPageBtn, pageInfo, nextPageBtn);

    catalogSection.append(catalogHeader, trackList, paginationBar);
    mainSection.append(header, banner, controlsRow, localRow, catalogSection);
    root.append(loadingNote, emptyBox, mainSection);
    body.replaceChildren(root);

    const stopProgressTimer = () => {
      if (progressTimer !== null) {
        clearInterval(progressTimer);
        progressTimer = null;
      }
    };

    const updateProgressText = () => {
      if (disposed || signal.aborted) {
        stopProgressTimer();
        return;
      }
      if (!state.playing || !state.track || state.track.durationMs <= 0) {
        timeEl.hidden = true;
        timeEl.textContent = '';
        stopProgressTimer();
        return;
      }
      const elapsed = computeElapsedMs(state, ctx.serverNow());
      timeEl.hidden = false;
      timeEl.textContent = `${formatDuration(elapsed)} / ${formatDuration(state.track.durationMs)}`;
    };

    const syncProgressTimer = () => {
      updateProgressText();
      if (state.playing && state.track && state.track.durationMs > 0) {
        if (progressTimer === null) {
          progressTimer = setInterval(updateProgressText, 1000);
        }
      } else {
        stopProgressTimer();
      }
    };

    const resolveEffectiveAudioStatus = (): ClientPluginMusicStatus => {
      if (activeMapHosts.size > 0) {
        return getResourceAudioStatus(resourceId, state.playbackId);
      }
      if (panelAudioStatus !== 'idle') return panelAudioStatus;
      return getResourceAudioStatus(resourceId, state.playbackId);
    };

    const syncTrackRowsInPlace = (controlsDisabled: boolean) => {
      const currentTrackId = state.playing ? state.track?.id ?? null : null;
      for (const [trackId, refs] of trackRowMap) {
        const isCurrent = currentTrackId !== null && trackId === currentTrackId;
        refs.row.dataset.current = isCurrent ? 'true' : 'false';
        refs.actionBtn.setAttribute('aria-pressed', String(isCurrent));
        refs.actionBtn.disabled = controlsDisabled || isCurrent;
        refs.actionBtn.textContent = isCurrent ? '播放中' : '立即播放';
      }
    };

    const rebuildTrackRowsIfNeeded = (controlsDisabled: boolean) => {
      const nextKey = `${page.offset}:${page.items.map(item => `${item.id}\0${item.title}\0${item.durationMs}`).join('\n')}`;
      if (nextKey === renderedPageKey) {
        syncTrackRowsInPlace(controlsDisabled);
        return;
      }
      renderedPageKey = nextKey;
      trackRowMap.clear();
      const fragment = doc.createDocumentFragment();

      for (const item of page.items) {
        const row = doc.createElement('div');
        row.className = 'jukebox-track-row';
        row.setAttribute('role', 'listitem');
        row.dataset.trackId = item.id;

        const info = doc.createElement('div');
        info.className = 'jukebox-track-info';
        const titleEl = doc.createElement('span');
        titleEl.className = 'jukebox-track-title';
        titleEl.textContent = item.title;
        info.append(titleEl);
        if (item.durationMs > 0) {
          const durationEl = doc.createElement('span');
          durationEl.className = 'jukebox-track-duration';
          durationEl.textContent = formatDuration(item.durationMs);
          info.append(durationEl);
        }

        const actionBtn = doc.createElement('button');
        actionBtn.type = 'button';
        actionBtn.className = 'jukebox-btn jukebox-track-action';
        actionBtn.dataset.trackId = item.id;
        actionBtn.setAttribute('aria-label', `立即播放 ${item.title}`);

        row.append(info, actionBtn);
        trackRowMap.set(item.id, { row, actionBtn });
        fragment.append(row);
      }

      trackList.replaceChildren(fragment);
      syncTrackRowsInPlace(controlsDisabled);
    };

    const render = () => {
      if (disposed || signal.aborted) return;
      if (!loaded) {
        loadingNote.hidden = false;
        emptyBox.hidden = true;
        mainSection.hidden = true;
        return;
      }

      loadingNote.hidden = true;

      if (openError !== null) {
        controls.setSubtitle('');
        emptyBox.hidden = false;
        mainSection.hidden = true;
        emptyHeading.textContent = '暂时无法打开点唱机';
        emptyDetail.textContent = openError;
        stopProgressTimer();
        return;
      }

      const totalTracks = Math.max(state.trackCount, page.total);
      if (totalTracks === 0) {
        controls.setSubtitle('空曲库');
        emptyBox.hidden = false;
        mainSection.hidden = true;
        emptyHeading.textContent = '曲库里还没有音乐';
        emptyDetail.textContent = `请服主将音频放入世界目录的 audio/jukebox/${state.collection}/ 后重启应用。`;
        stopProgressTimer();
        return;
      }

      emptyBox.hidden = true;
      mainSection.hidden = false;

      const connected = ctx.isConnected();
      const disabled = pending || !connected;
      const isPlaying = Boolean(state.playing && state.track);
      const localMuted = isResourceMuted(resourceId);
      const audioStatus = localMuted ? 'idle' : resolveEffectiveAudioStatus();
      const singleTrack = totalTracks <= 1;

      if (localMuted && isPlaying) {
        controls.setSubtitle('本机已静音');
      } else if (isPlaying) {
        controls.setSubtitle('播放中');
      } else {
        controls.setSubtitle('空闲');
      }

      if (isPlaying && state.track) {
        statusEl.textContent = `正在播放 · ${state.track.title}`;
        if (state.source === 'auto') {
          metaEl.textContent = '随机播放 · 附近的人都能听见';
        } else if (state.requestedBy) {
          metaEl.textContent = `${state.requestedBy}点播 · 附近的人都能听见`;
        } else {
          metaEl.textContent = '附近的人都能听见';
        }
      } else {
        statusEl.textContent = '当前未播放';
        metaEl.textContent = '点选曲目或开始播放，附近的人都能听见';
      }

      syncProgressTimer();

      const showBlockedBanner = isPlaying && !localMuted && audioStatus === 'blocked';
      const showErrorBanner = isPlaying && !localMuted && audioStatus === 'error';
      if (showBlockedBanner) {
        banner.hidden = false;
        banner.dataset.kind = 'blocked';
        bannerText.textContent = '浏览器阻止了自动播放，点击恢复本机收听';
        bannerActionBtn.textContent = '点击收听';
      } else if (showErrorBanner) {
        banner.hidden = false;
        banner.dataset.kind = 'error';
        bannerText.textContent = '当前音频加载失败，已恢复地图背景音乐';
        bannerActionBtn.textContent = '重试收听';
      } else {
        banner.hidden = true;
        delete banner.dataset.kind;
      }

      const bannerPrimary = showBlockedBanner || showErrorBanner;
      if (isPlaying) {
        playStopBtn.dataset.jukeboxAction = 'stop';
        playStopBtn.className = 'jukebox-btn jukebox-btn-danger';
        setButtonContent(doc, playStopBtn, ICON_STOP, '停止播放');
        playStopBtn.setAttribute('aria-label', '停止附近播放');
      } else {
        playStopBtn.dataset.jukeboxAction = 'play';
        playStopBtn.className = bannerPrimary ? 'jukebox-btn' : 'jukebox-btn jukebox-btn-primary';
        setButtonContent(doc, playStopBtn, ICON_PLAY, '开始播放');
        playStopBtn.setAttribute('aria-label', '开始附近播放');
      }
      playStopBtn.disabled = disabled;

      nextBtn.disabled = disabled || singleTrack;
      nextBtn.title = singleTrack ? '曲库只有一首曲目，自动单曲循环' : '';

      const effectiveLoop = singleTrack || state.mode === 'loop';
      modeBtn.dataset.mode = state.mode;
      modeBtn.setAttribute('aria-pressed', String(effectiveLoop));
      modeBtn.disabled = disabled || singleTrack;
      setButtonContent(
        doc,
        modeBtn,
        effectiveLoop ? ICON_REPEAT : ICON_SHUFFLE,
        effectiveLoop ? '单曲循环' : '随机播放',
      );
      modeBtn.setAttribute(
        'aria-label',
        singleTrack
          ? '曲库仅一首，自动单曲循环'
          : (state.mode === 'loop' ? '当前单曲循环，点击切换为随机播放' : '当前随机播放，点击切换为单曲循环'),
      );

      localMuteBtn.setAttribute('aria-pressed', String(localMuted));
      setButtonContent(
        doc,
        localMuteBtn,
        localMuted ? ICON_VOLUME_OFF : ICON_VOLUME_ON,
        localMuted ? '取消本机静音' : '仅自己静音',
      );
      localNote.textContent = localMuted
        ? '已仅对自己静音，不影响附近其他听众'
        : '关闭面板后音乐会继续在附近播放';

      catalogCount.textContent = `${totalTracks} 首`;
      rebuildTrackRowsIfNeeded(disabled);

      const pageSize = Math.max(1, page.limit);
      const totalPages = Math.max(1, Math.ceil(totalTracks / pageSize));
      const currentPage = Math.min(totalPages, Math.floor(page.offset / pageSize) + 1);
      const showPagination = totalTracks > pageSize || page.offset > 0 || page.hasMore;
      paginationBar.hidden = !showPagination;
      if (showPagination) {
        pageInfo.textContent = `第 ${currentPage} / ${totalPages} 页`;
        prevPageBtn.disabled = pageLoading || !connected || page.offset <= 0;
        nextPageBtn.disabled = pageLoading || !connected || !page.hasMore;
      }
    };

    const applySnapshot = (rawData: unknown, revision?: number) => {
      if (!isRecord(rawData)) return;
      const isStaleRevision = typeof revision === 'number' && revision < lastRevision;
      if (!isStaleRevision) {
        const nextState = parsePlaybackState(rawData.state);
        if (nextState) {
          if (!nextState.playing || nextState.playbackId !== state.playbackId) {
            panelAudioStatus = 'idle';
          }
          state = nextState;
        }
        if (typeof revision === 'number') {
          lastRevision = revision;
        }
      }
      if ('page' in rawData && (!isStaleRevision || !catalogLoaded)) {
        const parsedPage = parseCatalogPage(rawData.page);
        if (parsedPage) {
          const keepCurrentPage = catalogLoaded && page.offset > 0 && page.offset < parsedPage.total;
          if (!keepCurrentPage) {
            page = parsedPage;
          } else {
            page = {
              ...page,
              total: parsedPage.total,
              hasMore: page.offset + page.items.length < parsedPage.total,
            };
          }
          catalogLoaded = true;
        }
      }
      if (!isStaleRevision || !loaded) {
        loaded = true;
        openError = null;
        render();
      }
    };

    const triggerResync = async () => {
      if (disposed || signal.aborted || resyncInFlight || !ctx.isConnected()) return;
      resyncInFlight = true;
      try {
        const res = await ctx.resync(lastRevision >= 0 ? lastRevision : undefined);
        if (disposed || signal.aborted) return;
        if (res.ok) {
          applySnapshot(res.data, res.revision);
        }
      } finally {
        resyncInFlight = false;
      }
    };

    const fetchTrackPage = (offset: number) => {
      if (pageLoading || disposed || signal.aborted || !ctx.isConnected()) return;
      const safeOffset = Math.max(0, offset);
      pageLoading = true;
      controls.setStatus('');
      render();
      void ctx.command('listTracks', { offset: safeOffset, limit: page.limit }, nextOperationId()).then(res => {
        if (disposed || signal.aborted) return;
        if (res.ok && isRecord(res.data)) {
          const parsedPage = parseCatalogPage(res.data.page);
          if (parsedPage) {
            page = parsedPage;
            trackList.scrollTop = 0;
          }
          controls.setStatus('');
        } else {
          controls.setStatus(res.message ?? '加载曲库分页失败');
        }
      }).catch(() => {
        if (!disposed && !signal.aborted) {
          controls.setStatus('加载曲库分页失败');
        }
      }).finally(() => {
        pageLoading = false;
        render();
      });
    };

    const sendCommand = (command: string, payload?: unknown) => {
      if (pending || disposed || signal.aborted || !ctx.isConnected()) return;
      pending = true;
      controls.setStatus('');
      render();
      ctx.audio?.playSfx('uiClick');

      void ctx.command(command, payload, nextOperationId()).then(res => {
        if (disposed || signal.aborted) return;
        if (res.ok) {
          applySnapshot(res.data, res.revision);
          controls.setStatus('');
        } else {
          controls.setStatus(res.message ?? '操作失败，请稍后重试');
        }
      }).catch(() => {
        if (!disposed && !signal.aborted) {
          controls.setStatus('操作失败，请稍后重试');
        }
      }).finally(() => {
        pending = false;
        render();
      });
    };

    root.addEventListener('click', event => {
      const button = closestButton(event.target);
      if (!button || button.disabled || disposed || signal.aborted) return;

      const action = button.dataset.jukeboxAction;
      if (action === 'toggleLocalMute') {
        ctx.audio?.playSfx('uiClick');
        setResourceMuted(resourceId, !isResourceMuted(resourceId));
        return;
      }
      if (action === 'retryLocal') {
        ctx.audio?.playSfx('uiClick');
        panelAudioStatus = 'idle';
        setResourceAudioStatus(resourceId, 'idle', null);
        retryMapPlayback(ctx.audio);
        render();
        return;
      }
      if (action === 'prevPage') {
        fetchTrackPage(Math.max(0, page.offset - page.limit));
        return;
      }
      if (action === 'nextPage') {
        fetchTrackPage(page.offset + Math.max(1, page.items.length));
        return;
      }

      if (pending || !ctx.isConnected()) return;

      if (action === 'play' || action === 'stop' || action === 'next') {
        sendCommand(action);
        return;
      }
      if (action === 'toggleMode') {
        const nextMode: JukeboxPlayMode = state.mode === 'loop' ? 'shuffle' : 'loop';
        sendCommand('setMode', { mode: nextMode });
        return;
      }

      const trackId = button.dataset.trackId;
      if (trackId) {
        sendCommand('selectTrack', { trackId });
      }
    }, { signal });

    const unsubscribeLocal = registerPanelListener(resourceId, () => {
      if (!disposed && !signal.aborted) render();
    });

    const unsubscribePanelMusicStatus = ctx.audio?.onMusicStatus?.(status => {
      if (disposed || signal.aborted) return;
      panelAudioStatus = status;
      render();
    });

    const unsubscribeEvent = ctx.onEvent((event: PluginEventMessage) => {
      if (disposed || signal.aborted || event.event !== 'jukebox:state') return;
      if (event.revision < lastRevision) return;
      const previousRevision = lastRevision;
      const rawState = isRecord(event.payload) ? event.payload.state : undefined;
      const nextState = parsePlaybackState(rawState);
      if (!nextState) {
        void triggerResync();
        return;
      }
      if (!nextState.playing || nextState.playbackId !== state.playbackId) {
        panelAudioStatus = 'idle';
      }
      lastRevision = event.revision;
      state = nextState;
      if (loaded) {
        render();
        if (previousRevision >= 0 && event.revision > previousRevision + 1) {
          void triggerResync();
        }
      }
    });

    void ctx.open().then(res => {
      if (disposed || signal.aborted) return;
      if (res.ok) {
        applySnapshot(res.data, res.revision ?? 0);
        controls.setStatus('');
      } else {
        loaded = true;
        openError = res.message ?? '请稍后重试';
        controls.setStatus(res.message ?? '暂时无法打开点唱机');
        render();
      }
    }).catch(() => {
      if (disposed || signal.aborted) return;
      loaded = true;
      openError = '连接似乎断开了，请稍后重试';
      controls.setStatus('加载失败');
      render();
    });

    const cleanup = () => {
      if (disposed) return;
      disposed = true;
      stopProgressTimer();
      unsubscribeLocal();
      unsubscribePanelMusicStatus?.();
      unsubscribeEvent();
    };

    if (signal.aborted) {
      cleanup();
    } else {
      signal.addEventListener('abort', cleanup, { once: true });
    }

    return cleanup;
  },
};

export default plugin;
