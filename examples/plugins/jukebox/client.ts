import type {
  ClientPluginModule,
  ClientPluginPlayerState,
  PluginEventMessage,
  Zone,
} from '@impartation/shared';

interface JukeboxTrack {
  id: string;
  title: string;
  file: string;
}

interface JukeboxState {
  trackId: string | null;
  playing: boolean;
  loop: boolean;
  updatedBy: string;
  updatedAt: number;
}

interface JukeboxMapZoneSnapshot {
  zoneId: string;
  resourceId: string;
  state: JukeboxState;
}

const DEFAULT_RADIUS_TILES = 10;
const EPSILON = 1e-8;

const JUKEBOX_STYLE_CSS = `
.jukebox-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--ink);
}
.jukebox-header {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  background: var(--soft);
  box-shadow: var(--px-flat);
}
.jukebox-status {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  line-height: 1.4;
  color: var(--ink);
  overflow-wrap: anywhere;
}
.jukebox-meta {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--ink2);
}
.jukebox-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.jukebox-controls button {
  flex: 1 1 0;
  min-height: 38px;
  padding: 6px 12px;
  font-size: 13px;
  font-weight: 700;
  background: var(--field);
  color: var(--ink);
  box-shadow: var(--px-sm);
}
.jukebox-controls button[aria-pressed="true"] {
  background: var(--sel);
  color: var(--sel-ink);
}
.jukebox-tracks {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.jukebox-track {
  width: 100%;
  min-height: 40px;
  padding: 8px 12px;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  text-align: left;
  white-space: normal;
  font-size: 14px;
  font-weight: 700;
  background: var(--field);
  color: var(--ink);
  box-shadow: var(--px-sm);
  overflow-wrap: anywhere;
}
.jukebox-track[aria-pressed="true"] {
  background: var(--sel);
  color: var(--sel-ink);
}
.jukebox-empty {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 14px 12px;
  background: var(--soft);
  box-shadow: var(--px-flat);
}
.jukebox-empty strong {
  font-size: 15px;
  color: var(--ink);
}
.jukebox-empty p {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--ink2);
}
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTracks(raw: unknown): JukeboxTrack[] {
  if (!Array.isArray(raw)) return [];
  const tracks: JukeboxTrack[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const { id, title, file } = item;
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    if (typeof title !== 'string' || !title.trim()) continue;
    if (typeof file !== 'string' || !file.trim()) continue;
    seen.add(id);
    tracks.push({ id, title: title.trim(), file: file.trim() });
  }
  return tracks;
}

function parseJukeboxState(raw: unknown): JukeboxState | undefined {
  if (!isRecord(raw)) return undefined;
  const trackId = typeof raw.trackId === 'string' && raw.trackId ? raw.trackId : null;
  return {
    trackId,
    playing: raw.playing === true && trackId !== null,
    loop: raw.loop === true,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : '',
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  };
}

function parseMapZones(raw: unknown): JukeboxMapZoneSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const result: JukeboxMapZoneSnapshot[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.zoneId !== 'string' || !item.zoneId) continue;
    const state = parseJukeboxState(item.state);
    if (!state) continue;
    result.push({
      zoneId: item.zoneId,
      resourceId: typeof item.resourceId === 'string' ? item.resourceId : '',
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
    const customLabel = typeof zone.properties.label === 'string' ? zone.properties.label.trim() : '';
    return {
      label: customLabel || '点唱机',
      icon: 'plugin',
      title: '活动室点唱机',
      size: 'sm',
    };
  },

  mountMap(ctx) {
    let disposed = false;
    let fetchSeq = 0;
    let mutationSeq = 0;
    let latestPlayer: ClientPluginPlayerState | undefined;
    let lastActiveKey = '';

    const tracksById = new Map<string, JukeboxTrack>();
    const zoneStates = new Map<string, JukeboxState>();
    const zoneRevisions = new Map<string, number>();
    const zoneMutationSeq = new Map<string, number>();

    const recomputeAudio = () => {
      if (disposed || !ctx.audio?.setMusicTrack) return;
      if (!latestPlayer) {
        if (lastActiveKey !== '') {
          lastActiveKey = '';
          ctx.audio.setMusicTrack('jukebox', null);
        }
        return;
      }

      let winner: { zoneId: string; url: string; loop: boolean; weight: number } | undefined;
      for (const zone of ctx.zones) {
        const state = zoneStates.get(zone.id);
        if (!state || !state.playing || !state.trackId) continue;
        const track = tracksById.get(state.trackId);
        if (!track) continue;
        const weight = computeZoneWeight(zone, latestPlayer, ctx.zonePrivateAreaId(zone.id), ctx.tileSize);
        if (weight <= 0) continue;

        let url: string;
        try {
          url = ctx.assetUrl(track.file);
        } catch {
          continue;
        }

        if (!winner || weight > winner.weight || (weight === winner.weight && zone.id < winner.zoneId)) {
          winner = { zoneId: zone.id, url, loop: state.loop, weight };
        }
      }

      if (!winner) {
        if (lastActiveKey !== '') {
          lastActiveKey = '';
          ctx.audio.setMusicTrack('jukebox', null);
        }
        return;
      }

      const nextKey = `${winner.url}\0${winner.loop ? '1' : '0'}\0${winner.weight}`;
      if (nextKey === lastActiveKey) return;
      lastActiveKey = nextKey;
      ctx.audio.setMusicTrack('jukebox', {
        url: winner.url,
        loop: winner.loop,
        weight: winner.weight,
      });
    };

    const loadMapState = () => {
      if (disposed || !ctx.isConnected()) return;
      const seq = ++fetchSeq;
      const startMutation = mutationSeq;
      void ctx.fetchMapState().then(res => {
        if (disposed || seq !== fetchSeq || !res.ok || !isRecord(res.data)) return;
        const parsedTracks = parseTracks(res.data.tracks);
        tracksById.clear();
        for (const track of parsedTracks) {
          tracksById.set(track.id, track);
        }
        const zones = parseMapZones(res.data.zones);
        for (const item of zones) {
          if ((zoneMutationSeq.get(item.zoneId) ?? 0) > startMutation) continue;
          zoneStates.set(item.zoneId, item.state);
        }
        recomputeAudio();
      }).catch(() => {});
    };

    let initialFetchStarted = false;
    const unsubscribePlayer = ctx.onPlayerState(player => {
      if (disposed) return;
      const prevAreaId = latestPlayer?.privateAreaId;
      latestPlayer = player;
      recomputeAudio();
      if (!initialFetchStarted) return;
      if (prevAreaId !== undefined ? player.privateAreaId !== prevAreaId : player.privateAreaId !== '') {
        loadMapState();
      }
    });

    const unsubscribeEvent = ctx.onEvent(event => {
      if (disposed || event.event !== 'jukebox:state') return;
      const rawState = isRecord(event.payload) ? event.payload.state : undefined;
      const state = parseJukeboxState(rawState);
      if (!state) return;

      let updated = false;
      for (const zone of ctx.zones) {
        const matches = zone.id === event.zoneId
          || (Boolean(event.resourceId) && zone.resourceId === event.resourceId);
        if (!matches) continue;
        const prevRev = zoneRevisions.get(zone.id) ?? -1;
        if (event.revision < prevRev) continue;
        zoneRevisions.set(zone.id, event.revision);
        zoneMutationSeq.set(zone.id, ++mutationSeq);
        zoneStates.set(zone.id, state);
        updated = true;
      }

      if (updated) {
        if (state.trackId && !tracksById.has(state.trackId)) {
          loadMapState();
        }
        recomputeAudio();
      }
    });

    initialFetchStarted = true;
    loadMapState();

    return () => {
      if (disposed) return;
      disposed = true;
      lastActiveKey = '';
      unsubscribeEvent();
      unsubscribePlayer();
      ctx.audio?.setMusicTrack?.('jukebox', null);
    };
  },

  mount(body, controls, ctx) {
    const doc = body.ownerDocument ?? document;
    const controller = new AbortController();
    const signal = controller.signal;

    let disposed = false;
    let pending = false;
    let resyncInFlight = false;
    let loaded = false;
    let lastRevision = -1;
    let tracks: JukeboxTrack[] = [];
    let state: JukeboxState | undefined;

    const styleEl = doc.createElement('style');
    styleEl.textContent = JUKEBOX_STYLE_CSS;

    const root = doc.createElement('div');
    root.className = 'jukebox-root';

    const loadingNote = doc.createElement('p');
    loadingNote.className = 'jukebox-meta';
    loadingNote.textContent = '正在加载点唱机…';
    root.append(loadingNote);

    body.replaceChildren(styleEl, root);

    const render = () => {
      if (disposed || !loaded) return;
      const disabled = pending || !ctx.isConnected();

      if (tracks.length === 0) {
        controls.setSubtitle('');
        const empty = doc.createElement('div');
        empty.className = 'jukebox-empty';
        const heading = doc.createElement('strong');
        heading.textContent = '还没有放音乐';
        const detail = doc.createElement('p');
        detail.textContent = '房主放入音频后就可以在这里点歌了';
        empty.append(heading, detail);
        root.replaceChildren(empty);
        return;
      }

      const currentTrack = state?.trackId
        ? tracks.find(track => track.id === state?.trackId)
        : undefined;
      const isPlaying = Boolean(state?.playing && currentTrack);
      const isLooping = Boolean(state?.loop);

      controls.setSubtitle(isPlaying ? '播放中' : '已暂停');

      const header = doc.createElement('div');
      header.className = 'jukebox-header';

      const statusEl = doc.createElement('p');
      statusEl.className = 'jukebox-status';
      if (isPlaying && currentTrack) {
        statusEl.textContent = `正在播放 · ${currentTrack.title}`;
      } else if (currentTrack) {
        statusEl.textContent = `已暂停 · ${currentTrack.title}`;
      } else {
        statusEl.textContent = '还没有放音乐';
      }

      const metaEl = doc.createElement('p');
      metaEl.className = 'jukebox-meta';
      metaEl.textContent = state?.updatedBy
        ? `由 ${state.updatedBy} 切换`
        : '点一首歌，附近的小伙伴都能一起听';

      header.append(statusEl, metaEl);

      const controlsRow = doc.createElement('div');
      controlsRow.className = 'jukebox-controls';

      const playPauseBtn = doc.createElement('button');
      playPauseBtn.type = 'button';
      playPauseBtn.dataset.jukeboxAction = isPlaying ? 'pause' : 'play';
      playPauseBtn.textContent = isPlaying ? '暂停' : '播放';
      playPauseBtn.disabled = disabled || (!isPlaying && !state?.trackId);

      const loopBtn = doc.createElement('button');
      loopBtn.type = 'button';
      loopBtn.dataset.jukeboxAction = 'toggleLoop';
      loopBtn.setAttribute('aria-pressed', String(isLooping));
      loopBtn.textContent = '单曲循环';
      loopBtn.disabled = disabled;

      controlsRow.append(playPauseBtn, loopBtn);

      const trackList = doc.createElement('div');
      trackList.className = 'jukebox-tracks';
      trackList.setAttribute('role', 'group');
      trackList.setAttribute('aria-label', '曲目列表');

      for (const track of tracks) {
        const isCurrent = state?.trackId === track.id;
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = 'jukebox-track';
        button.dataset.trackId = track.id;
        button.setAttribute('aria-pressed', String(isCurrent));
        button.disabled = disabled;
        button.textContent = isCurrent && isPlaying ? `▶ ${track.title}` : `♪ ${track.title}`;
        trackList.append(button);
      }

      root.replaceChildren(header, controlsRow, trackList);
    };

    const applySnapshot = (rawData: unknown, revision?: number) => {
      if (!isRecord(rawData)) return;
      if (typeof revision === 'number' && revision < lastRevision) return;
      if ('tracks' in rawData) {
        tracks = parseTracks(rawData.tracks);
      }
      const nextState = parseJukeboxState(rawData.state);
      if (nextState) {
        state = nextState;
      }
      if (typeof revision === 'number') {
        lastRevision = revision;
      }
      loaded = true;
      render();
    };

    const triggerResync = async () => {
      if (disposed || resyncInFlight || !ctx.isConnected()) return;
      resyncInFlight = true;
      try {
        const res = await ctx.resync(lastRevision >= 0 ? lastRevision : undefined);
        if (disposed) return;
        if (res.ok) {
          applySnapshot(res.data, res.revision);
        }
      } finally {
        resyncInFlight = false;
      }
    };

    const sendCommand = (command: string, payload?: unknown) => {
      if (pending || disposed || !ctx.isConnected()) return;
      pending = true;
      controls.setStatus('');
      render();
      ctx.audio?.playSfx('uiClick');

      void ctx.command(command, payload, nextOperationId()).then(res => {
        if (disposed) return;
        if (res.ok) {
          applySnapshot(res.data, res.revision);
          controls.setStatus('');
        } else {
          controls.setStatus(res.message ?? '操作失败，请稍后重试');
        }
      }).finally(() => {
        pending = false;
        render();
      });
    };

    root.addEventListener('click', event => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest<HTMLButtonElement>('button');
      if (!button || pending || disposed || !ctx.isConnected()) return;

      const action = button.dataset.jukeboxAction;
      if (action === 'play' || action === 'pause' || action === 'toggleLoop') {
        sendCommand(action);
        return;
      }

      const trackId = button.dataset.trackId;
      if (trackId) {
        sendCommand('selectTrack', { trackId });
      }
    }, { signal });

    const unsubscribe = ctx.onEvent((event: PluginEventMessage) => {
      if (disposed || event.event !== 'jukebox:state') return;
      if (event.revision < lastRevision) return;
      const previousRevision = lastRevision;
      const rawState = isRecord(event.payload) ? event.payload.state : undefined;
      const nextState = parseJukeboxState(rawState);
      if (!nextState) {
        void triggerResync();
        return;
      }
      lastRevision = event.revision;
      state = nextState;
      loaded = true;
      render();
      if (previousRevision >= 0 && event.revision > previousRevision + 1) {
        void triggerResync();
      }
    });

    void ctx.open().then(res => {
      if (disposed) return;
      if (res.ok) {
        applySnapshot(res.data, res.revision ?? 0);
        controls.setStatus('');
      } else {
        loaded = true;
        controls.setStatus(res.message ?? '暂时无法打开点唱机');
        const notice = doc.createElement('div');
        notice.className = 'jukebox-empty';
        const heading = doc.createElement('strong');
        heading.textContent = '暂时无法打开点唱机';
        const detail = doc.createElement('p');
        detail.textContent = res.message ?? '请稍后重试';
        notice.append(heading, detail);
        root.replaceChildren(notice);
      }
    }).catch(() => {
      if (disposed) return;
      loaded = true;
      controls.setStatus('加载失败');
      const notice = doc.createElement('div');
      notice.className = 'jukebox-empty';
      const heading = doc.createElement('strong');
      heading.textContent = '暂时无法打开点唱机';
      const detail = doc.createElement('p');
      detail.textContent = '连接似乎断开了，请稍后重试';
      notice.append(heading, detail);
      root.replaceChildren(notice);
    });

    return () => {
      disposed = true;
      controller.abort();
      unsubscribe();
    };
  },
};

export default plugin;
