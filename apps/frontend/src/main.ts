import { currentZones, type RegisteredMap, type Player } from '@impartation/shared';
import { Client, CloseCode, type Room } from '@colyseus/sdk';
import { ROOM_NAME, TILE_SIZE, SPACE_ACCOUNT_CLOSED_CLOSE_CODE, SPACE_REPLACED_CLOSE_CODE, SPACE_IDENTITY_EXPIRED_CLOSE_CODE, SPACE_NO_SPAWN_CLOSE_CODE, DEFAULT_APPEARANCE, APPEARANCE_LAYERS, DEFAULT_CLIENT_CONFIG, appearanceSchema, joinSchema, chatSchema, clientConfigSchema, parseChatEmotes, timerConfigsByResource, worldRegistryResponseSchema, validateWorldRegistry, spaceJoinSchema, type WorldRegistry, type MapCollection, type SpaceProtocol, type JoinOptions, type Occupancy, type InteractionResult } from '@impartation/shared';
import '@fontsource/pixelify-sans/500.css';
import '@fontsource/pixelify-sans/700.css';
import { drawAppearancePreview } from './appearancePreview';
import { createInteractions } from './interactions';
import { FocusTracker, claimedSelector, distanceToArea, isTargetReachable, isZoneEligible, LEAVE_PADDING_TILES, zoneVisualKey, type TargetCandidate } from './interactions/targeting';
import { WorldPrompts } from './interactions/worldPrompts';
import type { InteractionDispatcher } from './interactions/dispatcher';
import { loadProfile, saveProfile, type Profile } from './identity';
import { mountAccounts } from './accounts';
import './styles/index.css';
import { createCharacterActions, type CharacterActions } from './interactions/actions';
import { readPreference, writePreference } from './preferences';
import { ChatAlerts } from './chatAlerts';
import { AudioMixer, type AudioMixerState } from './audio/mixer';
import { MusicController } from './audio/music';
import { PluginMapHost } from './interactions/plugin/mapHost';
import { StatusController } from './statusController';
import { PresenceFeed } from './presenceFeed';
import { SpaceQueueClient } from './spaceQueue';
import { Wardrobe } from './wardrobe';
import { mountOutfitSlots } from './outfitSlots';
import { ProximityVoice } from './voice';
import { TouchPad } from './touchPad';
import { LayoutEditor } from './layoutEditor';
import { ChatLayout } from './chatLayout';
import { fillMicrophoneSelect, preferredMicrophone, setPreferredMicrophone } from './microphone';
import { createIcon } from './ui/icons';
import { createMapLoader, hideBootLoader, renderSpaceSkeletons } from './ui/loadingOverlay';
import { mountSettingsModal } from './ui/settingsModal';
import { mountLobbyVoice, type VoicePlan } from './ui/lobbyVoice';
import { mountQuickOutfits } from './ui/quickOutfits';
import { mountVoiceQuickMenus } from './ui/voiceQuickMenu';
import { automaticCameraZoom, CAMERA_ZOOM_STEP, cameraZoomPreference, formatCameraZoom, MAX_CAMERA_ZOOM, MIN_CAMERA_ZOOM, setCameraZoomPreference } from './cameraZoom';
import { setRangeFill } from './range';
import { leaveConnection, watchConnection, type ConnectionState } from './connection';
import { OccupancyPoller } from './occupancy';
import { SceneHost } from './game/sceneHost';
import { WorldOverlayHost, projectWorldToViewport } from './overlay/worldOverlayHost';
import { SurfaceHost } from './overlay/surfaceHost';
import { InputRouter } from './overlay/inputRouter';
import { ToolStage } from './overlay/toolStage';
import { ToolWindow } from './overlay/toolWindow';
import { loadClientPlugins, type ClientPlugin } from './plugins/loader';
import { EmoteCatalog, fetchEmoteCatalog, insertIntoChatInput } from './emotes/catalog';
import { EmoteBubbleManager } from './emotes/bubbles';
import { EmotePickerController } from './emotes/picker';
import { ChatEmoteAutocomplete } from './emotes/autocomplete';
import { renderChatMessageNode } from './emotes/render';
import { isReducedMotionPreferred } from './emotes/media';

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}
const status = element('status');
const hudConnectionDot = element('hud-connection-dot');
const mapCurrentLabel = element('map-current-label');
const join = element<HTMLButtonElement>('join');
const joinFeedback = element('join-feedback');
const leave = element<HTMLButtonElement>('leave');
const send = element<HTMLButtonElement>('send');
const messageInput = element<HTMLInputElement>('message');
const messages = element<HTMLOListElement>('messages');
const mapLoader = createMapLoader(element('map-loader'));
const sceneHost = new SceneHost('game');
const worldOverlayHost = new WorldOverlayHost(element('world-overlay'));
const focusTracker = new FocusTracker();
const worldPrompts = new WorldPrompts(
  worldOverlayHost, element<HTMLButtonElement>('world-caption'), element<HTMLButtonElement>('world-caption-cycle'),
  zone => interactions?.label(zone), activateTarget, cycleTarget,
);
let primaryTarget: TargetCandidate | undefined;
let surfaceAudience: { mapId: string; areaId: string; role: Player['role'] } | undefined;
const client = new Client(import.meta.env.VITE_SERVER_URL || window.location.origin);
let room: Room<SpaceProtocol> | undefined;
let connected = false;
let connectionState: ConnectionState = 'disconnected';
let stopConnectionWatch: (() => void) | undefined;
const connectionNotice = element('connection-notice');
const connectionMessage = element('connection-message');
const reconnectButton = element<HTMLButtonElement>('reconnect');
let interactions: InteractionDispatcher | undefined;
let pluginMapHost: PluginMapHost | undefined;
let actions: CharacterActions | undefined;
let voice: ProximityVoice | undefined;
let statusController: StatusController | undefined;
let presenceFeed: PresenceFeed | undefined;
const audioMixer = new AudioMixer();
const musicController = new MusicController(audioMixer);
const voiceMic = element<HTMLButtonElement>('voice-mic');
const voiceDisconnect = element<HTMLButtonElement>('voice-disconnect');
voiceMic.addEventListener('click', () => { void voice?.toggleMic(); voiceMic.blur(); });
voiceDisconnect.addEventListener('click', () => { voice?.disable(); voiceDisconnect.blur(); });
// Speaker button and 3-track volume sliders backed by the unified AudioMixer.
const soundToggle = element<HTMLButtonElement>('sound-toggle');
const volumeMasterInput = element<HTMLInputElement>('volume-master');
const volumeVoiceInput = element<HTMLInputElement>('volume-voice');
const volumeMusicInput = element<HTMLInputElement>('volume-music');
const volumeSfxInput = element<HTMLInputElement>('volume-sfx');
const volumeMasterValue = element<HTMLOutputElement>('volume-master-value');
const volumeVoiceValue = element<HTMLOutputElement>('volume-voice-value');
const volumeMusicValue = element<HTMLOutputElement>('volume-music-value');
const volumeSfxValue = element<HTMLOutputElement>('volume-sfx-value');

function syncVolumeSlider(input: HTMLInputElement, output: HTMLOutputElement, gain: number) {
  const percent = Math.round(gain * 100);
  input.value = String(percent);
  setRangeFill(input);
  output.value = `${percent}%`;
}
function renderAudioControls(state: AudioMixerState) {
  const on = !state.muted;
  const label = on ? '关闭声音' : '开启声音';
  soundToggle.setAttribute('aria-pressed', String(on));
  soundToggle.setAttribute('aria-label', label);
  soundToggle.title = `${label}（右键或长按调音量）`;
  syncVolumeSlider(volumeMasterInput, volumeMasterValue, state.master);
  syncVolumeSlider(volumeVoiceInput, volumeVoiceValue, state.voice);
  syncVolumeSlider(volumeMusicInput, volumeMusicValue, state.music);
  syncVolumeSlider(volumeSfxInput, volumeSfxValue, state.sfx);
  voice?.setVoiceGain(audioMixer.effectiveVoiceGain());
}
audioMixer.subscribe(renderAudioControls);
renderAudioControls(audioMixer.getState());
soundToggle.addEventListener('click', () => { audioMixer.toggleMuted(); soundToggle.blur(); });
for (const [input, apply] of [
  [volumeMasterInput, (value: number) => audioMixer.setMasterVolume(value)],
  [volumeVoiceInput, (value: number) => audioMixer.setVoiceVolume(value)],
  [volumeMusicInput, (value: number) => audioMixer.setMusicVolume(value)],
  [volumeSfxInput, (value: number) => audioMixer.setSfxVolume(value)],
] as const) {
  input.addEventListener('input', () => apply(Number(input.value) / 100));
  input.addEventListener('change', () => input.blur());
}

const focusToggle = element<HTMLButtonElement>('focus-toggle');
let focusMode = false;
function renderFocusToggle(enabled: boolean) {
  focusMode = enabled;
  focusToggle.setAttribute('aria-pressed', String(enabled));
  focusToggle.title = enabled ? '关闭专注免打扰' : '专注免打扰';
  audioMixer.setFocusDnd(enabled);
}
renderFocusToggle(false);
focusToggle.addEventListener('click', () => {
  if (statusController) {
    statusController.toggleFocus();
  } else {
    renderFocusToggle(!focusMode);
  }
  audioMixer.playSfx('uiClick');
  focusToggle.blur();
});

const ZEN_MODE_KEY = 'virtual-workspace-zen-mode';
const zenToggle = element<HTMLButtonElement>('zen-toggle');
const zenExit = element<HTMLButtonElement>('zen-exit');
let zenMode = readPreference(ZEN_MODE_KEY) === 'true';
function setZenMode(enabled: boolean) {
  zenMode = enabled;
  writePreference(ZEN_MODE_KEY, String(enabled));
  document.body.classList.toggle('zen-mode', enabled);
  zenToggle.setAttribute('aria-pressed', String(enabled));
  if (enabled) {
    closeInteractionSurfaces();
    resetTargeting();
    emotePicker.close();
    emoteAutocomplete.close();
    voiceQuickMenus.close();
    settingsModal.close();
    mapNavigationPanel.hidden = true;
    mapNavigationToggle.setAttribute('aria-expanded', 'false');
    if (document.activeElement === messageInput) messageInput.blur();
  }
}
zenToggle.addEventListener('click', () => {
  setZenMode(!zenMode);
  audioMixer.playSfx('uiClick');
  zenToggle.blur();
});
zenExit.addEventListener('click', () => {
  setZenMode(false);
  audioMixer.playSfx('uiClick');
  zenExit.blur();
  sceneHost.getCanvas()?.focus();
});
const voiceDevice = element<HTMLSelectElement>('voice-device');
const lobbyVoice = mountLobbyVoice({
  root: element('lobby-voice'),
  micSwitch: element<HTMLButtonElement>('prejoin-mic'),
  options: element('prejoin-mic-options'),
  device: element<HTMLSelectElement>('prejoin-device'),
  level: element('prejoin-level'),
  muted: element<HTMLInputElement>('prejoin-muted'),
  status: element('prejoin-status'),
  summary: element('lobby-voice-summary'),
});
function refreshVoiceDevices() {
  void fillMicrophoneSelect(voiceDevice, voice?.deviceId || preferredMicrophone());
  voiceQuickMenus.refresh();
  if (!isMapOpen() && !spaceEnterPending && connectionState !== 'connecting' && !pendingJoinStream) lobbyVoice.sync();
}
navigator.mediaDevices?.addEventListener?.('devicechange', refreshVoiceDevices);
let worldRegistry: MapCollection | undefined;
let spaceDirectory: WorldRegistry | undefined;
let occupancy: Occupancy | undefined;
let occupancyLoaded = false;
let selectedSpaceId = '';
let joinGeneration = 0;
let queueAttempt: SpaceQueueClient | undefined;
let pendingJoinStream: MediaStream | undefined;
let travelPending = false;
const occupancyPoller = new OccupancyPoller(value => { occupancy = value; occupancyLoaded = true; renderWorldTiles(); }, () => !pageLeaving && !element('login-screen').hidden);
const queuePanel = element<HTMLDialogElement>('space-queue-panel');
const queueStatus = element('space-queue-status');
function closeQueueAndReturn() {
  joinGeneration++;
  queueAttempt?.cancel();
  cleanup();
  setConnectionState('disconnected', '已取消排队，可以重新进入');
  showScreen('login-screen');
}
element<HTMLButtonElement>('space-queue-cancel').addEventListener('click', closeQueueAndReturn);
element<HTMLButtonElement>('space-queue-close').addEventListener('click', closeQueueAndReturn);
queuePanel.addEventListener('cancel', event => { event.preventDefault(); closeQueueAndReturn(); });
let pageLeaving = false;
let selectedWorld = '阳光大厅';
let leavingIntentionally = false;
let currentProfile: Profile | undefined;
let clientPluginsPromise: Promise<ClientPlugin[]> | undefined;
let emoteCatalogPromise: Promise<EmoteCatalog> | undefined;
let emoteCatalog = new EmoteCatalog({ packs: [] });

function getClientPlugins(): Promise<ClientPlugin[]> {
  if (!clientPluginsPromise) {
    const pending = loadClientPlugins(import.meta.env.VITE_SERVER_URL || '').catch(error => {
      console.warn('[plugins] Unexpected error loading client plugins:', error);
      if (clientPluginsPromise === pending) clientPluginsPromise = undefined;
      return [];
    });
    clientPluginsPromise = pending;
  }
  return clientPluginsPromise;
}

function getEmoteCatalog(): Promise<EmoteCatalog> {
  if (!emoteCatalogPromise) {
    const pending = fetchEmoteCatalog(import.meta.env.VITE_SERVER_URL || '').catch(error => {
      console.warn('[emotes] Unexpected error loading emote catalog:', error);
      if (emoteCatalogPromise === pending) emoteCatalogPromise = undefined;
      return new EmoteCatalog({ packs: [] });
    });
    emoteCatalogPromise = pending;
  }
  return emoteCatalogPromise;
}

function setLoginRoute(enabled: boolean, push = false) {
  if (push) history.pushState(null, '', enabled ? '/login' : '/');
  document.body.classList.toggle('login-route', enabled);
  window.dispatchEvent(new Event('login-route-change'));
}
setLoginRoute(location.pathname === '/login' || location.pathname === '/');
window.addEventListener('popstate', () => {
  if (location.pathname === '/login' && currentProfile && !document.body.dataset.resetActive) {
    setLoginRoute(false, true);
    return;
  }
  setLoginRoute(location.pathname === '/login' || !currentProfile);
});

function mergeAppearanceDraft(draft: JoinOptions['appearance'], previous: Profile, latest: Profile): JoinOptions['appearance'] {
  if (previous.id !== latest.id) return latest.currentAppearance ?? latest.appearance;
  const before = previous.currentAppearance ?? previous.appearance;
  const merged: Record<string, unknown> = structuredClone(latest.currentAppearance ?? latest.appearance);
  for (const layer of APPEARANCE_LAYERS) {
    if (JSON.stringify(draft[layer]) !== JSON.stringify(before[layer])) merged[layer] = draft[layer];
  }
  return appearanceSchema.parse(merged);
}

const mapScreen = element('map-screen');
const chatCard = element('chat-card');
const chatAlerts = new ChatAlerts(element<HTMLButtonElement>('chat-sound-alert-switch'),
  element<HTMLButtonElement>('chat-notification-switch'), element('chat-alert-status'), audioMixer);
const chatToggle = element<HTMLButtonElement>('chat-toggle');
const chatUnread = element('chat-unread');
let unread = 0;
function setChatCollapsed(collapsed: boolean) {
  chatCard.classList.toggle('collapsed', collapsed);
  element('chat-body').hidden = collapsed;
  chatToggle.setAttribute('aria-expanded', String(!collapsed));
  const label = collapsed ? '展开聊天' : '折叠聊天';
  chatToggle.setAttribute('aria-label', label);
  chatToggle.title = label;
  chatToggle.replaceChildren(createIcon(collapsed ? 'chevronUp' : 'chevronDown', 'imp-icon-sm'));
  if (!collapsed) setUnread(0);
  writePreference('virtual-workspace-chat-collapsed', String(collapsed));
}
function setUnread(count: number) {
  unread = count;
  chatUnread.hidden = count === 0;
  chatUnread.textContent = count > 99 ? '99+' : String(count);
}
setChatCollapsed(readPreference('virtual-workspace-chat-collapsed') === 'true');
const chatLayout = new ChatLayout(mapScreen, chatCard, element('chat-drag'), element('chat-resize'),
  element('messages'), messageInput, element('positional-controls'));
element<HTMLButtonElement>('chat-reset').addEventListener('click', event => {
  chatLayout.reset();
  (event.currentTarget as HTMLButtonElement).blur();
});
chatToggle.addEventListener('click', () => {
  const nextCollapsed = !chatCard.classList.contains('collapsed');
  if (nextCollapsed) {
    emotePicker.close();
    emoteAutocomplete.close();
  }
  setChatCollapsed(nextCollapsed);
  chatLayout.refresh();
  chatToggle.blur(); // Return keyboard movement to the map.
});

// Per-browser map display preferences.
// Zoom is a stepped slider; "自动" follows the map's tile size until the slider is moved.
const cameraZoomInput = element<HTMLInputElement>('camera-zoom');
const cameraZoomAuto = element<HTMLButtonElement>('camera-zoom-auto');
const cameraZoomValue = element<HTMLOutputElement>('camera-zoom-value');
let automaticZoom = automaticCameraZoom(TILE_SIZE, TILE_SIZE);
cameraZoomInput.min = String(MIN_CAMERA_ZOOM);
cameraZoomInput.max = String(MAX_CAMERA_ZOOM);
cameraZoomInput.step = String(CAMERA_ZOOM_STEP);
const cameraZoomTicks = [0.5, 1, 2, 3, 4, 5, 6];
element('camera-zoom-ticks').replaceChildren(...cameraZoomTicks.map(value => {
  const tick = document.createElement('span');
  tick.textContent = formatCameraZoom(value);
  tick.style.setProperty('--t', String((value - MIN_CAMERA_ZOOM) / (MAX_CAMERA_ZOOM - MIN_CAMERA_ZOOM)));
  return tick;
}));
function renderCameraZoom() {
  const preference = cameraZoomPreference();
  const value = preference ?? automaticZoom;
  cameraZoomInput.value = String(value);
  setRangeFill(cameraZoomInput);
  cameraZoomAuto.setAttribute('aria-pressed', String(preference === null));
  const label = formatCameraZoom(value);
  cameraZoomValue.value = preference === null ? `自动 · ${label}` : label;
  cameraZoomInput.setAttribute('aria-valuetext', cameraZoomValue.value);
}
function setCameraZoom(value: number | null) {
  setCameraZoomPreference(value);
  renderCameraZoom();
  sceneHost.refreshCameraZoom();
}
cameraZoomInput.addEventListener('input', () => setCameraZoom(Number(cameraZoomInput.value)));
cameraZoomAuto.addEventListener('click', () => setCameraZoom(cameraZoomPreference() === null ? automaticZoom : null));
renderCameraZoom();
// Chat background opacity, 0-100. The slider snaps to its 0/50/100 marks when released near them.
const CHAT_OPACITY_KEY = 'virtual-workspace-chat-opacity';
const chatOpacityInput = element<HTMLInputElement>('chat-opacity');
let namesVisible = readPreference('virtual-workspace-show-names') !== 'false';
function setNamesVisible(visible: boolean) {
  namesVisible = visible;
  writePreference('virtual-workspace-show-names', String(visible));
  element('names-switch').setAttribute('aria-checked', String(visible));
}
function setChatOpacity(value: number) {
  const opacity = Math.round(Math.min(100, Math.max(0, value)));
  chatCard.dataset.mode = opacity === 0 ? 'clear' : opacity === 100 ? 'solid' : 'half';
  chatCard.style.setProperty('--chat-opacity', String(opacity));
  chatOpacityInput.value = String(opacity);
  setRangeFill(chatOpacityInput);
  element('chat-opacity-value').textContent = `${opacity}%`;
  writePreference(CHAT_OPACITY_KEY, String(opacity));
}
function savedChatOpacity() {
  const saved = Number(readPreference(CHAT_OPACITY_KEY) ?? Number.NaN);
  return Number.isFinite(saved) ? saved : 50;
}
setNamesVisible(namesVisible);
setChatOpacity(savedChatOpacity());
element<HTMLButtonElement>('names-switch').addEventListener('click', event => {
  setNamesVisible(!namesVisible);
  (event.currentTarget as HTMLButtonElement).blur();
});
chatOpacityInput.addEventListener('input', () => setChatOpacity(Number(chatOpacityInput.value)));
chatOpacityInput.addEventListener('change', () => {
  const value = Number(chatOpacityInput.value);
  const mark = [0, 50, 100].find(point => Math.abs(point - value) <= 4);
  if (mark !== undefined) setChatOpacity(mark);
  chatOpacityInput.blur(); // Return keyboard movement to the map.
});
const settingsToggle = element<HTMLButtonElement>('settings-toggle');
const lobbySettingsButton = element<HTMLButtonElement>('lobby-settings');
const mapNavigationToggle = element<HTMLButtonElement>('map-navigation-toggle');
const mapNavigationPanel = element('map-navigation-panel');
const settingsModal = mountSettingsModal({
  dialog: element<HTMLDialogElement>('settings-panel'),
  title: element('settings-title'),
  channelTag: element('settings-channel-tag'),
  closeButton: element<HTMLButtonElement>('settings-close'),
  tabs: [...document.querySelectorAll<HTMLButtonElement>('[data-settings-tab]')],
  panels: [...document.querySelectorAll<HTMLElement>('[data-settings-panel]')],
  themeHost: element('settings-theme-host'),
  deviceSelect: voiceDevice,
  micTestToggle: element<HTMLButtonElement>('settings-mic-test'),
  micTestMeter: element('settings-mic-level'),
  micTestStatus: element('settings-mic-status'),
}, {
  onOpen: () => {
    emotePicker.close();
    emoteAutocomplete.close();
    voiceQuickMenus.close();
    mapNavigationPanel.hidden = true;
    mapNavigationToggle.setAttribute('aria-expanded', 'false');
    lobbyVoice.stopPreview();
    settingsToggle.setAttribute('aria-expanded', 'true');
    lobbySettingsButton.setAttribute('aria-expanded', 'true');
  },
  onClose: () => {
    settingsToggle.setAttribute('aria-expanded', 'false');
    lobbySettingsButton.setAttribute('aria-expanded', 'false');
    if (isMapOpen()) {
      sceneHost.getCanvas()?.focus();
    } else if (currentProfile) {
      lobbyVoice.sync();
    }
  },
  onMicrophoneChange: deviceId => {
    if (voice) void voice.setDevice(deviceId);
  },
  refreshVoiceDevices: () => fillMicrophoneSelect(voiceDevice, voice?.deviceId || preferredMicrophone()),
});
settingsToggle.addEventListener('click', () => {
  if (settingsModal.isOpen()) settingsModal.close();
  else settingsModal.open();
  settingsToggle.blur();
});
lobbySettingsButton.addEventListener('click', () => {
  settingsModal.open();
  lobbySettingsButton.blur();
});

function showScreen(id: string) {
  document.querySelectorAll<HTMLElement>('.flow-screen').forEach(screen => {
    const active = screen.id === id;
    screen.classList.toggle('active', active);
    screen.hidden = !active;
  });
  document.body.classList.toggle('map-open', id === 'map-screen');
  document.body.classList.toggle('avatar-open', id === 'avatar-screen');
  if (id === 'map-screen') {
    touchPad.refresh();
    layoutEditor.refresh();
    chatLayout.refresh();
    if (connected && room && sceneHost.currentMapId) {
      const entry = worldRegistry?.maps.find(map => map.id === sceneHost.currentMapId);
      if (entry && pluginMapHost && pluginMapHost.currentMapId !== entry.id) {
        musicController.setMapBgm(entry.bgmUrl ?? null, entry.bgmVolume ?? 1);
        pluginMapHost.enterMap(entry);
        const own = room.state.players.get(room.sessionId);
        if (own && own.connected && own.mapId === entry.id) {
          pluginMapHost.syncPlayerState(own.x, own.y, own.privateAreaId);
        }
      }
    }
  } else {
    resetTargeting();
    closeInteractionSurfaces();
    emotePicker.close();
    emoteAutocomplete.close();
    voiceQuickMenus.close();
    emoteBubbles.clearAll();
    toolWindow.close();
    toolStage.hide();
    musicController.setMapBgm(null);
    pluginMapHost?.leaveMap();
  }
  syncWorldPromptVisibility();
  if (id === 'login-screen') {
    renderWelcome();
    if (currentProfile && !document.body.dataset.resetActive) {
      loadLobbyData();
      lobbyVoice.sync();
      void quickOutfits.refresh();
    }
  }
  if (id === 'avatar-screen') {
    lobbyVoice.stopPreview();
    labelSaveAppearance();
  }
  if (currentProfile && !document.body.dataset.resetActive) occupancyPoller.start();
}
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(value => { window.clearTimeout(timer); resolve(value); }, error => { window.clearTimeout(timer); reject(error); });
  });
}
let spaceEnterPending = false;
async function chooseWorld(spaceId: string) {
  if (spaceEnterPending || connectionState === 'connecting') return;
  const space = spaceDirectory?.spaces.find(entry => entry.id === spaceId);
  if (!space) return;
  if (!currentProfile) {
    setLoginRoute(true, true);
    element('account-feedback').textContent = '请先登录或注册账号，再进入空间。';
    element('sign-in-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
  spaceEnterPending = true;
  element('account-feedback').textContent = '';
  const previousProfile = currentProfile;
  try {
    const latest = await loadProfile();
    if (!latest) {
      syncAccountProfile(undefined);
      clearIdentity();
      element('account-feedback').textContent = '登录已失效，请重新登录后进入空间。';
      return;
    }
    showIdentity(latest);
    if (latest.id !== previousProfile.id) {
      element('account-feedback').textContent = '当前登录账号已切换，请确认新账号资料后再次点击进入空间。';
      return;
    }
  } catch (error) {
    element('account-feedback').textContent = `读取账号失败：${error instanceof Error ? error.message : String(error)}`;
    return;
  } finally {
    spaceEnterPending = false;
  }
  selectedSpaceId = space.id;
  selectedWorld = space.name;
  element('map-world-name').textContent = space.name;
  const plan = lobbyVoice.consumePlan();
  void enterWorld(plan);
}
element<HTMLDivElement>('world-list').addEventListener('click', event => {
  const tile = (event.target as HTMLElement).closest<HTMLButtonElement>('.world-tile[data-world]');
  if (tile?.dataset.world) void chooseWorld(tile.dataset.world);
});
async function loadSpaces() {
  const list = element('world-list');
  delete list.dataset.count;
  renderSpaceSkeletons(list, 2);
  try {
    const response = await fetch('/api/world', { signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error('空间目录加载失败');
    spaceDirectory = validateWorldRegistry(worldRegistryResponseSchema.parse(await response.json()));
    list.removeAttribute('aria-busy');
    list.dataset.count = String(spaceDirectory.spaces.length);
    list.replaceChildren(...spaceDirectory.spaces.map(space => {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'world-tile imp-space-card';
      tile.dataset.world = space.id;

      const cover = document.createElement('img');
      cover.className = 'world-art';
      cover.src = space.cover;
      cover.alt = '';

      const body = document.createElement('div');
      body.className = 'imp-space-body';

      const name = document.createElement('span');
      name.className = 'world-title';
      name.textContent = space.name;

      const online = document.createElement('span');
      online.className = 'world-online';
      online.dataset.spaceOnline = space.id;

      body.append(name, online);
      if (space.description) {
        const description = document.createElement('span');
        description.className = 'world-description';
        description.textContent = space.description;
        body.append(description);
      }

      const action = document.createElement('span');
      action.className = 'world-join';
      const actionLabel = document.createElement('span');
      actionLabel.className = 'imp-space-join-label';
      actionLabel.textContent = '进入空间';
      action.append(actionLabel, createIcon('arrowRight', 'imp-icon-sm'));
      body.append(action);

      tile.append(cover, body);
      return tile;
    }));
    renderWorldTiles();
  } catch (error) {
    list.removeAttribute('aria-busy');
    delete list.dataset.count;
    list.textContent = `空间目录加载失败：${String(error)}`;
  }
}
function renderWorldTiles() {
  const singleSpace = (spaceDirectory?.spaces.length ?? 0) <= 1;
  element('world-title').textContent = singleSpace ? '进入空间' : '选择空间';
  const totalBadge = element('lobby-online-total');
  if (occupancy && occupancy.spaces.length > 0) {
    const totalOnline = occupancy.spaces.reduce((sum, item) => sum + item.online, 0);
    totalBadge.hidden = false;
    const dot = document.createElement('span');
    dot.className = 'imp-status-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.textContent = `当前 ${totalOnline} 人在线`;
    totalBadge.replaceChildren(dot, text);
  } else {
    totalBadge.hidden = true;
  }
  for (const action of document.querySelectorAll('#world-list .imp-space-join-label')) {
    action.textContent = currentProfile ? '进入空间' : '登录后进入';
  }
  for (const count of document.querySelectorAll<HTMLElement>('#world-list .world-online')) {
    const item = occupancy?.spaces.find(space => space.id === count.dataset.spaceOnline);
    if (item) {
      const dot = document.createElement('span');
      dot.className = 'imp-status-dot';
      dot.setAttribute('aria-hidden', 'true');
      count.replaceChildren(dot, document.createTextNode(`在线人数 ${item.online} / ${item.capacity}`));
    } else {
      count.textContent = occupancyLoaded ? '人数暂不可用' : '正在读取人数…';
    }
  }
}
let lobbyDataStarted = false;
function loadLobbyData() {
  if (lobbyDataStarted || !currentProfile) return;
  lobbyDataStarted = true;
  void loadSpaces();
  occupancyPoller.start();
}
document.querySelectorAll<HTMLButtonElement>('[data-back]').forEach(button => {
  button.addEventListener('click', () => {
    const target = button.dataset.back ?? 'login-screen';
    if (worldWardrobe && target === 'map-screen') {
      const own = room?.state.players.get(room.sessionId);
      if (own) wardrobe.replace(appearanceSchema.parse(JSON.parse(own.appearance)), false);
      restoreWardrobeNavigation();
    } else if (target === 'login-screen' && currentProfile) {
      nameInput.value = currentProfile.displayName ?? currentProfile.name;
      wardrobe.replace(appearanceSchema.parse(currentProfile.currentAppearance ?? currentProfile.appearance), false);
      renderWelcome();
    }
    showScreen(target);
  });
});

let currentAvatar: JoinOptions['avatar'] = 'mint';
let worldWardrobe = false;
const nameInput = element<HTMLInputElement>('name');
const wardrobe = new Wardrobe({
  preview: element<HTMLCanvasElement>('avatar-canvas'), facingLabel: element('facing-label'), nameTag: element('avatar-name-tag'), nameInput,
  turnLeft: element<HTMLButtonElement>('turn-left'), turnRight: element<HTMLButtonElement>('turn-right'), sit: element<HTMLButtonElement>('preview-sit'),
  undo: element<HTMLButtonElement>('undo-appearance'), randomize: element<HTMLButtonElement>('randomize-appearance'),
  tabs: [...document.querySelectorAll<HTMLButtonElement>('[data-appearance-category]')],
  items: element('appearance-choices'), swatches: element('appearance-swatches'), swatchTitle: element('swatch-title'),
  picker: element('appearance-picker'), colorTitle: element('color-title'),
  onError: message => { joinFeedback.textContent = message; },
});
function restoreWardrobeNavigation() {
  worldWardrobe = false;
  join.textContent = '保存并返回大厅';
  const back = document.querySelector<HTMLButtonElement>('#avatar-screen [data-back]')!;
  back.dataset.back = 'login-screen';
  back.textContent = '返回大厅';
}
let wardrobeOpenPending = false;
async function openLobbyWardrobe() {
  if (!currentProfile || wardrobeOpenPending) return;
  wardrobeOpenPending = true;
  element('account-feedback').textContent = '';
  const previousProfile = currentProfile;
  try {
    const latest = await loadProfile();
    if (!latest) {
      syncAccountProfile(undefined);
      clearIdentity();
      element('account-feedback').textContent = '登录已失效，请重新登录。';
      return;
    }
    showIdentity(latest);
    joinFeedback.textContent = latest.id === previousProfile.id
      ? ''
      : '当前登录账号已切换；已清除原账号未保存的造型草稿，请确认新账号资料。';
  } catch (error) {
    element('account-feedback').textContent = `读取账号失败：${error instanceof Error ? error.message : String(error)}`;
    return;
  } finally {
    wardrobeOpenPending = false;
  }
  lobbyVoice.stopPreview();
  restoreWardrobeNavigation();
  showScreen('avatar-screen');
}
element<HTMLButtonElement>('open-wardrobe').addEventListener('click', () => {
  void openLobbyWardrobe();
});
function renderWelcome() {
  element('welcome-name').textContent = nameInput.value.trim() || '小访客';
  void drawAppearancePreview(element<HTMLCanvasElement>('welcome-canvas'), wardrobe.value).catch(() => {});
}
async function persistProfile() {
  await identityReady;
  const previousProfile = currentProfile;
  if (!previousProfile) throw new Error('请先登录账号');
  const wardrobeDraft = wardrobe.value;
  const displayNameDraft = nameInput.value;
  const latest = await loadProfile();
  if (!latest) {
    syncAccountProfile(undefined);
    clearIdentity();
    throw new Error('登录已失效，请重新登录');
  }
  if (latest.id !== previousProfile.id) {
    showIdentity(latest);
    throw new Error('登录账号已切换，原账号的未保存资料没有提交；请确认新账号资料后重试');
  }
  showIdentity(latest);
  wardrobe.replace(mergeAppearanceDraft(wardrobeDraft, previousProfile, latest), false);
  if (displayNameDraft.trim() !== (previousProfile.displayName ?? previousProfile.name)) {
    nameInput.value = displayNameDraft;
    wardrobe.renderName();
    renderWelcome();
  }
  const options = joinSchema.parse({ name: nameInput.value, avatar: currentAvatar, appearance: wardrobe.value });
  showIdentity(await saveProfile(options));
}
let loadedQuickOutfitsForUser: string | undefined;
const quickOutfits = mountQuickOutfits(element('quick-outfits'), {
  current: () => wardrobe.value,
  onSelect: async appearance => {
    element('account-feedback').textContent = '';
    wardrobe.replace(appearance, false);
    renderWelcome();
    try {
      await persistProfile();
    } catch (error) {
      element('account-feedback').textContent = `切换造型失败：${error instanceof Error ? error.message : String(error)}`;
      if (currentProfile) {
        wardrobe.replace(appearanceSchema.parse(currentProfile.currentAppearance ?? currentProfile.appearance), false);
        renderWelcome();
      }
      throw error;
    }
  },
});
const outfits = mountOutfitSlots(element<HTMLDialogElement>('outfit-dialog'), element('outfit-slots'), element('outfit-status'), {
  current: () => wardrobe.value,
  wear: appearance => wardrobe.replace(appearance),
  saved: async () => {
    try {
      await persistProfile();
      void quickOutfits.refresh();
      return '也已设为当前身份的造型';
    } catch (error) {
      return `但同步到身份失败：${error instanceof Error ? error.message : String(error)}`;
    }
  },
});
/** The button reads 保存造型 only until it is first used (or an outfit already exists); after that it opens 我的造型. */
const saveAppearance = element<HTMLButtonElement>('save-appearance');
const saveAppearanceLabel = element('save-appearance-label');
const OUTFITS_OPENED_KEY = 'virtual-workspace-outfits-opened';
function labelSaveAppearance() {
  const opened = readPreference(OUTFITS_OPENED_KEY) === '1';
  saveAppearanceLabel.textContent = opened ? '我的造型' : '保存造型';
  if (!opened) void outfits.hasSaved().then(saved => { if (saved) saveAppearanceLabel.textContent = '我的造型'; });
}
saveAppearance.addEventListener('click', () => {
  outfits.open();
  writePreference(OUTFITS_OPENED_KEY, '1');
  labelSaveAppearance();
});
renderWelcome();
const touchPad = new TouchPad(element('touch-controls'), element('touch-grip'), element('touch-hint'), mapScreen);
window.addEventListener('blur', () => touchPad.clear());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) touchPad.clear();
  emoteBubbles.onVisibilityChange(document.hidden);
});
const layoutEditor = new LayoutEditor({
  panel: element('layout-panel'), scale: element<HTMLInputElement>('pad-scale'), scaleValue: element<HTMLOutputElement>('pad-scale-value'),
  reset: element<HTMLButtonElement>('layout-reset'), done: element<HTMLButtonElement>('layout-done'),
  actionBar: element('positional-controls'),
}, touchPad, mapScreen);
touchPad.onEditRequest = () => layoutEditor.open();
element<HTMLButtonElement>('layout-close').addEventListener('click', () => layoutEditor.close());
element<HTMLButtonElement>('layout-edit').addEventListener('click', () => {
  settingsModal.close();
  layoutEditor.open();
});

let syncAccountProfile: (value: Profile | undefined) => void = () => {};
function showIdentity(value: Profile) {
  currentProfile = value;
  if (document.body.classList.contains('login-route') && !document.body.dataset.resetActive)
    setLoginRoute(false, location.pathname !== '/');
  if (!document.body.dataset.resetActive) loadLobbyData();
  nameInput.value = value.displayName ?? value.name;
  currentAvatar = value.avatar;
  wardrobe.replace(appearanceSchema.parse(value.currentAppearance ?? value.appearance), false);
  element('account-status').textContent = `已登录：${value.displayName ?? value.name}（@${value.username ?? '匿名'} · ${value.role === 'admin' ? '管理员' : '成员'}）`;
  element('welcome-handle').textContent = `@${value.username ?? '匿名'} · ${value.role === 'admin' ? '管理员' : '成员'}`;
  syncAccountProfile(value);
  renderWelcome();
  if (loadedQuickOutfitsForUser !== value.id) {
    loadedQuickOutfitsForUser = value.id;
    void quickOutfits.refresh();
  } else {
    quickOutfits.syncActive();
  }
  if (!isMapOpen() && !spaceEnterPending && connectionState !== 'connecting' && !pendingJoinStream) lobbyVoice.sync();
}
function clearIdentity() {
  currentProfile = undefined;
  loadedQuickOutfitsForUser = undefined;
  occupancyPoller.stop();
  lobbyVoice.stopPreview();
  quickOutfits.clear();
  setLoginRoute(true, location.pathname !== '/login');
  showScreen('login-screen');
  nameInput.value = '小访客';
  currentAvatar = 'mint';
  wardrobe.replace(appearanceSchema.parse(DEFAULT_APPEARANCE), false);
  element('welcome-handle').textContent = '';
  syncAccountProfile(undefined);
  renderWelcome();
}
const accounts = mountAccounts(value => {
  currentProfile = value;
  if (value) showIdentity(value);
  else clearIdentity();
  renderWorldTiles();
});
syncAccountProfile = accounts.syncProfile;
const identityReady = accounts.ready
  .then(value => {
    if (value && (!currentProfile || currentProfile.id !== value.id)) showIdentity(value);
    renderWorldTiles();
  })
  .catch(error => { status.textContent = error instanceof Error ? error.message : String(error); })
  .finally(() => { hideBootLoader(); });

function setConnected(value: boolean) {
  connected = value;
  if (!value) {
    touchPad.clear();
    resetTyping();
    resetTargeting();
    closeInteractionSurfaces();
  }
  voice?.setConnected(value);
  send.disabled = !value;
  messageInput.disabled = !value;
  interactions?.setConnected(value);
  pluginMapHost?.setConnected(value);
  actions?.setConnected(value);
  emotePicker.setConnected(value);
  renderMapNavigation();
}
function renderMapNavigation() {
  const list = element('map-navigation-list');
  const activeRoom = room;
  const own = activeRoom?.state.players.get(activeRoom.sessionId);
  const mapId = own?.mapId ?? '';
  const current = worldRegistry?.maps.find(map => map.id === mapId);
  mapCurrentLabel.textContent = current ? current.id : '';
  element('map-navigation-position').textContent = current ? `当前位置：${current.id}` : '当前位置：等待地图数据…';
  const counts = new Map<string, number>();
  if (activeRoom) for (const player of activeRoom.state.players.values()) {
    if (player.connected) counts.set(player.mapId, (counts.get(player.mapId) ?? 0) + 1);
  }
  const maps = worldRegistry?.maps ?? [];
  const buttons = new Map(Array.from(list.querySelectorAll<HTMLButtonElement>('button[data-quick-travel]'))
    .map(button => [button.dataset.quickTravel!, button] as const));
  for (const [index, map] of maps.entries()) {
    const button = buttons.get(map.id) ?? document.createElement('button');
    button.type = 'button'; button.dataset.quickTravel = map.id;
    button.textContent = `${map.id} · ${counts.get(map.id) ?? 0} 人在线`;
    button.disabled = !connected || !activeRoom || travelPending || map.id === mapId;
    if (!buttons.has(map.id)) button.addEventListener('click', () => { const destination = button.dataset.quickTravel; if (destination) void quickTravel(destination); });
    if (list.children[index] !== button) list.insertBefore(button, list.children[index] ?? null);
  }
  for (const [id, button] of buttons) if (!maps.some(map => map.id === id)) button.remove();
}
async function quickTravel(mapId: string) {
  const activeRoom = room;
  if (!connected || !activeRoom || !worldRegistry?.maps.some(map => map.id === mapId) || travelPending) return;
  travelPending = true;
  element('map-navigation-feedback').textContent = `正在前往 ${mapId}…`;
  activeRoom.send('input', { x: 0, y: 0 });
  touchPad.clear();
  sceneHost.stopInput();
  renderMapNavigation();
  try {
    const result: InteractionResult = await activeRoom.request('quickTravel', { mapId });
    if (room !== activeRoom) return;
    element('map-navigation-feedback').textContent = result.ok ? result.message : `前往失败：${result.message}`;
    if (result.ok) {
      mapNavigationPanel.hidden = true;
      mapNavigationToggle.setAttribute('aria-expanded', 'false');
    }
  } catch (error) {
    if (room === activeRoom) element('map-navigation-feedback').textContent = `前往失败：${error instanceof Error ? error.message : String(error)}`;
  } finally {
    if (room === activeRoom) {
      travelPending = false;
      renderMapNavigation();
    }
  }
}
const awayBlurDelay = element<HTMLSelectElement>('away-blur-delay');
const awayIdleTimeout = element<HTMLSelectElement>('away-idle-timeout');
let clientConfig = DEFAULT_CLIENT_CONFIG;
let clientConfigRequest: Promise<void> | undefined;

function bindSwitch(id: string, key: string, onChange: (enabled: boolean) => void) {
  const button = element<HTMLButtonElement>(id);
  const enabled = () => button.getAttribute('aria-checked') === 'true';
  button.setAttribute('aria-checked', String(readPreference(key) !== 'false'));
  button.addEventListener('click', () => {
    const next = !enabled();
    button.setAttribute('aria-checked', String(next));
    writePreference(key, String(next));
    onChange(next);
    button.blur();
  });
  return enabled;
}

function bindTimeoutPreference(select: HTMLSelectElement, key: string) {
  const saved = readPreference(key);
  select.value = saved !== null && [...select.options].some(option => option.value === saved) ? saved : 'default';
  select.addEventListener('change', () => {
    writePreference(key, select.value);
    updateAwaySettings();
    select.blur();
  });
}

const awayBlurEnabled = bindSwitch('away-blur-switch', 'virtual-workspace-away-on-blur', updateAwaySettings);
const presenceSoundEnabled = bindSwitch('presence-sound-switch', 'virtual-workspace-presence-sound',
  enabled => presenceFeed?.setSoundEnabled(enabled));
const presenceFeedVisible = bindSwitch('presence-feed-switch', 'virtual-workspace-presence-feed',
  visible => presenceFeed?.setVisible(visible));
bindTimeoutPreference(awayBlurDelay, 'virtual-workspace-away-blur-delay-ms');
bindTimeoutPreference(awayIdleTimeout, 'virtual-workspace-away-idle-seconds');
updateAwaySettings();

function awaySettings() {
  return {
    blurEnabled: awayBlurEnabled(),
    blurDelayMs: awayBlurDelay.value === 'default' ? clientConfig.away.blurDelayMs : Number(awayBlurDelay.value),
    idleMs: awayIdleTimeout.value === 'default' ? clientConfig.away.idleMs : Number(awayIdleTimeout.value) * 1000,
  };
}

function updateAwaySettings() {
  const { blurDelayMs, idleMs } = clientConfig.away;
  const blurDefault = awayBlurDelay.querySelector('option[value="default"]');
  const idleDefault = awayIdleTimeout.querySelector('option[value="default"]');
  if (blurDefault) {
    blurDefault.textContent = `默认（${blurDelayMs === 0 ? '立即' : `${blurDelayMs / 1000} 秒`}）`;
  }
  if (idleDefault) {
    const duration = idleMs % 60_000 === 0 ? `${idleMs / 60_000} 分钟` : `${idleMs / 1000} 秒`;
    idleDefault.textContent = `默认（${idleMs === 0 ? '关闭' : duration}）`;
  }
  awayBlurDelay.disabled = !awayBlurEnabled();
  statusController?.updateConfig(awaySettings());
}

function loadClientConfig() {
  clientConfigRequest ??= fetch('/api/client-config', { signal: AbortSignal.timeout(5000) })
    .then(async response => {
      if (!response.ok) throw new Error('Client config unavailable');
      clientConfig = clientConfigSchema.parse(await response.json());
      updateAwaySettings();
    })
    .catch(() => { clientConfigRequest = undefined; });
}

loadClientConfig();

function isMapOpen(): boolean {
  return document.body.classList.contains('map-open');
}

function syncWorldPromptVisibility(): void {
  const show = !zenMode && isMapOpen() && connected && !travelPending && !toolWindow.isOpen();
  const openZone = surfaceHost.activeZone();
  const target = primaryTarget?.kind === 'zone' && primaryTarget.zone === openZone ? undefined : primaryTarget;
  worldPrompts.render(show ? target : undefined, focusTracker.index, show ? focusTracker.count : 0);
  worldOverlayHost.sync();
}

function resetTargeting(): void {
  focusTracker.reset();
  primaryTarget = undefined;
  worldPrompts.clear();
}

function closeInteractionSurfaces(): void {
  surfaceAudience = undefined;
  surfaceHost.close();
}

function isSurfaceAudienceCurrent(player: Player | undefined): boolean {
  return connected && Boolean(player?.connected && surfaceAudience?.mapId === player.mapId &&
    surfaceAudience.areaId === player.privateAreaId && surfaceAudience.role === player.role);
}

function syncInteractionTargets(entry: RegisteredMap, player: Player | undefined): void {
  const scene = sceneHost.activeScene;
  if (!scene || !player || player.mapId !== entry.id || sceneHost.currentMapId !== entry.id || !isMapOpen()) {
    interactions?.setZones([]);
    return;
  }
  const zones = currentZones(entry.world, player).filter(zone =>
    zone.kind === 'Portal' || zone.kind === 'privateArea' || scene.isZoneAvailable(zone));
  if (zenMode) {
    interactions?.setZones(zones.filter(zone => zone.kind === 'Portal'));
    return;
  }
  let surfaceZones = zones;
  if (surfaceHost.isOpen()) {
    const activeZone = surfaceHost.activeZone();
    const outsideZone = activeZone && !zones.includes(activeZone);
    if (!isSurfaceAudienceCurrent(player) || (outsideZone && (interactions?.closeOnExit(activeZone) || toolWindow.isOpen() ||
        distanceToArea(activeZone, player) > LEAVE_PADDING_TILES * entry.world.tileSize))) {
      closeInteractionSurfaces();
    } else if (outsideZone) {
      // Keep the bubble open through the leave buffer while exact geometry gates activation.
      surfaceZones = [...zones, activeZone];
    }
  }
  interactions?.setZones(surfaceZones, zones);

  if (!connected || !player.connected || travelPending) return;
  const targets = scene.availableTargets();
  worldPrompts.retainWhisper(targets);
  const focus = focusTracker.update(targets, player, entry.world.tileSize, performance.now());
  primaryTarget = focus.primaryTarget;
  const approached = focus.shouldBounceTarget;
  if (approached && !toolWindow.isOpen()) {
    if (approached.kind === 'zone') scene.pulseTarget(approached.key, 'hop');
    else scene.triggerPingDot(approached.center);
  }
}

function cycleTarget(): boolean {
  const player = room?.state?.players.get(room.sessionId);
  const entry = worldRegistry?.maps.find(map => map.id === sceneHost.currentMapId);
  if (zenMode || travelPending || !connected || !player?.connected || !entry || player.mapId !== entry.id ||
      !inputRouter.canInteractWithMap()) return false;
  syncInteractionTargets(entry, player);
  if (!focusTracker.cycle()) return false;
  syncInteractionTargets(entry, player);
  syncWorldPromptVisibility();
  return true;
}

function activateTarget(target: TargetCandidate, whisperIfDistant = true): boolean {
  const activeRoom = room;
  const player = activeRoom?.state?.players.get(activeRoom.sessionId);
  const entry = worldRegistry?.maps.find(map => map.id === sceneHost.currentMapId);
  const scene = sceneHost.activeScene;
  if (zenMode || !connected || travelPending || !activeRoom?.connection.isOpen || !player?.connected || !entry ||
      player.mapId !== entry.id || !inputRouter.canInteractWithMap() || !scene?.availableTargets().includes(target)) return false;
  if (target.kind === 'zone' && !isZoneEligible(target.zone, player.privateAreaId)) return false;
  if (target.kind === 'seat' && target.desk &&
      claimedSelector(entry.world, player, activeRoom.state.worldObjects.get(player.mapId), activeRoom.sessionId)?.id === target.seat.id) {
    return interactions?.activateContext('variantSelector') ?? false;
  }
  if (!isTargetReachable(target, player, entry.world.tileSize)) {
    if (whisperIfDistant) worldPrompts.showWhisper(target, '再走近一点', 1400);
    return false;
  }
  if (target.kind === 'seat') {
    void actions?.activateAction({ action: 'sit', anchorId: target.seat.id });
    return true;
  }
  return interactions?.activateZone(target.zone) ?? false;
}
const toolStage = new ToolStage();
const toolWindow = new ToolWindow({
  onInputFocus: () => {
    sceneHost.stopInput();
    touchPad.clear();
    if (room?.connection.isOpen) room.send('input', { x: 0, y: 0 });
  },
  onOpen: () => {
    emotePicker.close();
    emoteAutocomplete.close();
    voiceQuickMenus.close();
    worldPrompts.clearWhisper();
    syncWorldPromptVisibility();
  },
  onClose: () => {
    syncWorldPromptVisibility();
  },
});
const mapHeader = mapScreen.querySelector('.map-header')!;
const mapTopbar = mapScreen.querySelector('.map-topbar')!;
const hudBottom = () => Math.max(mapHeader.getBoundingClientRect().bottom, mapTopbar.getBoundingClientRect().bottom);
const surfaceHost = new SurfaceHost(element('interaction-window-host'), hudBottom, () => {
  closeInteractionPanels();
  voiceQuickMenus.close();
  const player = room?.state?.players.get(room.sessionId);
  surfaceAudience = player && { mapId: player.mapId, areaId: player.privateAreaId, role: player.role };
});
const emoteBubbles = new EmoteBubbleManager({
  overlayHost: worldOverlayHost,
  isPlayerOnCurrentMap: sessionId => {
    const player = room?.state?.players?.get(sessionId);
    return Boolean(player && player.mapId === sceneHost.currentMapId);
  },
});
const emoteAutocomplete = new ChatEmoteAutocomplete({
  input: messageInput,
  popup: element('emote-autocomplete'),
  getCatalog: () => emoteCatalog,
  onOpen: () => {
    emotePicker.close();
  },
  onInserted: recent => {
    emotePicker.recordRecent(recent);
    audioMixer.playSfx('uiClick');
  },
});
const emotePicker = new EmotePickerController({
  toggleButton: element<HTMLButtonElement>('emote-toggle'),
  pickerElement: element('emote-picker'),
  anchorElement: element('chat-form'),
  catalog: emoteCatalog,
  onInsert: snippet => {
    if (chatCard.classList.contains('collapsed')) setChatCollapsed(false);
    insertIntoChatInput(messageInput, snippet);
    messageInput.focus();
  },
  onOpen: () => {
    emoteAutocomplete.close();
    voiceQuickMenus.close();
    mapNavigationPanel.hidden = true;
    mapNavigationToggle.setAttribute('aria-expanded', 'false');
  },
  onPlayClick: () => {
    audioMixer.playSfx('uiClick');
  },
  focusInput: () => {
    if (!messageInput.disabled) messageInput.focus();
    else sceneHost.getCanvas()?.focus();
  },
});
const voiceQuickMenus = mountVoiceQuickMenus({
  soundToggle,
  voiceMic,
  volumePopover: element('voice-volume-popover'),
  micPopover: element('voice-mic-popover'),
  audioMixer,
  getCurrentDeviceId: () => voice?.deviceId || preferredMicrophone(),
  isVoiceActive: () => Boolean(voice && !voiceDisconnect.hidden),
  onSelectDevice: async deviceId => {
    if (voice) await voice.setDevice(deviceId);
    else setPreferredMicrophone(deviceId);
    refreshVoiceDevices();
  },
  onDisconnect: () => {
    voice?.disable();
  },
  onOpenAudioSettings: () => {
    settingsModal.open('audio');
  },
  onOpen: () => {
    emotePicker.close();
    emoteAutocomplete.close();
    mapNavigationPanel.hidden = true;
    mapNavigationToggle.setAttribute('aria-expanded', 'false');
  },
});
setZenMode(zenMode);
const inputRouter = new InputRouter({
  isMapOpen,
  isModalOpen: () => surfaceHost.isBlockingMapInput() || settingsModal.isOpen(),
  isMapInteractionBlocked: () => toolWindow.isOpen(),
  isToolInputActive: () => toolWindow.hasToolInputFocus(),
  closeToolWindow: () => toolWindow.close(),
  closeModal: () => {
    if (!settingsModal.isOpen()) return false;
    settingsModal.close();
    return true;
  },
  closeSurface: () => surfaceHost.close(),
  closeAuxiliaryLayers: () => {
    if (emoteAutocomplete.close()) return true;
    if (emotePicker.close()) return true;
    if (voiceQuickMenus.close()) return true;
    let closed = closeInteractionPanels();
    if (!closed && zenMode) {
      setZenMode(false);
      closed = true;
    }
    return closed;
  },
  activatePrimaryEntry: () => !zenMode && Boolean(primaryTarget && activateTarget(primaryTarget, false)),
  activateFallbackAction: () => {},
  focusMapCanvas: () => { sceneHost.getCanvas()?.focus(); },
});
function closeInteractionPanels(): boolean {
  const closed = !mapNavigationPanel.hidden;
  mapNavigationPanel.hidden = true;
  mapNavigationToggle.setAttribute('aria-expanded', 'false');
  return closed;
}

mapNavigationToggle.addEventListener('click', () => {
  mapNavigationPanel.hidden = !mapNavigationPanel.hidden;
  mapNavigationToggle.setAttribute('aria-expanded', String(!mapNavigationPanel.hidden));
  if (!mapNavigationPanel.hidden) {
    emotePicker.close();
    voiceQuickMenus.close();
    renderMapNavigation();
  }
  mapNavigationToggle.blur();
});
document.addEventListener('pointerdown', event => {
  if (mapNavigationPanel.hidden) return;
  const target = event.target;
  if (target instanceof Node && (mapNavigationPanel.contains(target) || mapNavigationToggle.contains(target))) return;
  mapNavigationPanel.hidden = true;
  mapNavigationToggle.setAttribute('aria-expanded', 'false');
});
function setConnectionState(value: ConnectionState, message: string, notify = false) {
  connectionState = value;
  document.body.dataset.connectionState = value;
  status.dataset.connectionState = value;
  status.textContent = message;
  hudConnectionDot.dataset.tone = value === 'connected' ? 'online' : value === 'disconnected' ? 'offline' : 'warn';
  setConnected(value === 'connected');
  connectionNotice.hidden = !notify;
  if (notify || value === 'disconnected') {
    mapLoader.hide();
    emotePicker.close();
    emoteAutocomplete.close();
    voiceQuickMenus.close();
    toolWindow.close();
    toolStage.hide();
  }
  if (value === 'disconnected') {
    musicController.setMapBgm(null);
    musicController.clearAllPluginTracks();
    pluginMapHost?.leaveMap();
    emoteBubbles.clearAll();
    toolStage.detachRoom();
    worldOverlayHost.detachCamera();
    void sceneHost.clear();
  }
  if (notify) for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) dialog.close();
  connectionMessage.textContent = message;
  reconnectButton.hidden = value === 'reconnecting';
  reconnectButton.disabled = value === 'connecting';
  for (const id of ['map-screen', 'avatar-screen']) element(id).inert = notify;
}
function cleanup() {
  delete status.dataset.sessionId;
  mapLoader.hide();
  settingsModal.close();
  stopConnectionWatch?.();
  stopConnectionWatch = undefined;
  queueAttempt?.cancel();
  queueAttempt = undefined;
  if (queuePanel.open) queuePanel.close();
  pendingJoinStream?.getTracks().forEach(track => track.stop());
  pendingJoinStream = undefined;
  if (worldWardrobe) { restoreWardrobeNavigation(); showScreen('login-screen'); }
  touchPad.clear();
  layoutEditor.close();
  resetTyping();
  worldRegistry = undefined;
  travelPending = false;
  mapNavigationPanel.hidden = true;
  mapNavigationToggle.setAttribute('aria-expanded', 'false');
  mapCurrentLabel.textContent = '';
  element('map-navigation-feedback').textContent = '';
  renderMapNavigation();
  resetTargeting();
  closeInteractionSurfaces();
  interactions?.dispose();
  musicController.setMapBgm(null);
  musicController.clearAllPluginTracks();
  pluginMapHost?.dispose();
  pluginMapHost = undefined;
  voice?.dispose();
  voice = undefined;
  const voiceStatusEl = element('voice-status');
  voiceStatusEl.dataset.voiceState = 'off';
  voiceStatusEl.textContent = '语音已关闭';
  interactions = undefined;
  actions?.dispose();
  actions = undefined;
  statusController?.dispose();
  statusController = undefined;
  renderFocusToggle(false);
  presenceFeed?.dispose();
  presenceFeed = undefined;
  emotePicker.close();
  emoteAutocomplete.close();
  voiceQuickMenus.close();
  emoteBubbles.clearAll();
  toolWindow.close();
  toolStage.detachRoom();
  worldOverlayHost.detachCamera();
  element('object-feedback').textContent = '';
  void sceneHost.clear();
  room = undefined;
  setUnread(0);
  setConnected(false);
  join.disabled = false;
  leave.disabled = true;
}
element<HTMLFormElement>('join-form').addEventListener('submit', event => {
  event.preventDefault();
  if (join.disabled) return;
  joinFeedback.textContent = '';
  join.disabled = true;
  if (worldWardrobe && room) {
    const wardrobeRoom = room;
    void persistProfile().then(() => {
      if (room !== wardrobeRoom || !worldWardrobe) return;
      void quickOutfits.refresh();
      restoreWardrobeNavigation();
      showScreen('map-screen');
    }).catch(error => {
      joinFeedback.textContent = `保存失败：${error instanceof Error ? error.message : String(error)}`;
    }).finally(() => {
      join.disabled = false;
    });
    return;
  }
  void persistProfile().then(() => {
    void quickOutfits.refresh();
    renderWelcome();
    showScreen('login-screen');
  }).catch(error => {
    joinFeedback.textContent = `保存失败：${error instanceof Error ? error.message : String(error)}`;
  }).finally(() => {
    join.disabled = false;
  });
});
async function enterWorld(plan: VoicePlan, retry = false) {
  if (!currentProfile) {
    setConnectionState('disconnected', '请先登录账号');
    element('account-feedback').textContent = '请先登录或注册账号，再进入空间。';
    showScreen('login-screen');
    plan.stream?.getTracks().forEach(track => track.stop());
    return;
  }
  pendingJoinStream = plan.stream;
  join.disabled = true;
  joinFeedback.textContent = '';
  element('account-feedback').textContent = '';
  leavingIntentionally = false;
  setConnectionState('connecting', retry ? '正在重新连接空间…' : '连接中…', retry);
  const generation = ++joinGeneration;
  const isCurrentJoin = () => generation === joinGeneration && !pageLeaving;
  const stopPlannedStream = () => {
    if (pendingJoinStream === plan.stream) pendingJoinStream = undefined;
    plan.stream?.getTracks().forEach(track => track.stop());
    plan.stream = undefined;
  };
  try {
    loadClientConfig();
    await identityReady;
    if (!isCurrentJoin()) { stopPlannedStream(); return; }
    if (!currentProfile) throw new Error('登录已失效，请重新登录');
    await persistProfile();
    if (!isCurrentJoin()) { stopPlannedStream(); return; }
    const options = joinSchema.parse({ name: nameInput.value, avatar: currentAvatar, appearance: wardrobe.value });
    const space = spaceDirectory?.spaces.find(entry => entry.id === selectedSpaceId);
    if (!space || !spaceDirectory) throw new Error('请先选择空间');
    worldRegistry = { initialMap: space.initialMap, maps: space.maps.map(id => spaceDirectory!.maps.find(map => map.id === id)!) };
    const roomOptions = spaceJoinSchema.parse({ ...options, spaceId: space.id });
    const attempt = new SpaceQueueClient(space.id, ahead => {
      if (!isCurrentJoin()) return;
      if (!queuePanel.open) queuePanel.showModal();
      queueStatus.textContent = ahead === 0 ? '前面没有其他人，等待空位…' : `前面还有 ${ahead} 人`;
    });
    queueAttempt = attempt;
    const queueTicket = await attempt.wait();
    if (!isCurrentJoin()) { stopPlannedStream(); attempt.cancel(); return; }
    if (queuePanel.open) queuePanel.close();
    showScreen('map-screen');
    mapLoader.show(`正在进入 ${selectedWorld}…`, wardrobe.value);
    mapLoader.setProgress(0.15);
    status.textContent = '轮到你了，正在连接…';
    const pluginsReady = getClientPlugins();
    const emoteCatalogReady = getEmoteCatalog();
    const pendingRoom = client.joinOrCreate<SpaceProtocol>(ROOM_NAME, { ...roomOptions, ...(queueTicket ? { queueTicket } : {}) });
    let joinedRoom: Room<SpaceProtocol>;
    try { joinedRoom = await withTimeout(pendingRoom, 15_000, '连接空间超时，请检查服务是否启动后重试'); }
    catch (error) { void pendingRoom.then(leaveConnection).catch(() => {}); throw error; }
    if (!isCurrentJoin()) { stopPlannedStream(); leaveConnection(joinedRoom); return; }
    room = joinedRoom;
    attempt.cancel();
    queueAttempt = undefined;
    joinedRoom.reconnection.minUptime = 0;
    joinedRoom.reconnection.maxEnqueuedMessages = 0;
    let reconnectSyncToken = 0;
    let reconnectSyncTimer: number | undefined;
    let pendingReconnectStateListener: (() => void) | undefined;
    const clearPendingReconnectSync = () => {
      reconnectSyncToken++;
      if (reconnectSyncTimer !== undefined) {
        window.clearTimeout(reconnectSyncTimer);
        reconnectSyncTimer = undefined;
      }
      if (pendingReconnectStateListener) {
        joinedRoom.onStateChange.remove(pendingReconnectStateListener);
        pendingReconnectStateListener = undefined;
      }
    };
    const syncAuthoritativeZones = () => {
      const player = joinedRoom.state?.players?.get(joinedRoom.sessionId);
      const mapEntry = player?.mapId
        ? worldRegistry?.maps.find(map => map.id === player.mapId)
        : undefined;
      if (mapEntry) syncInteractionTargets(mapEntry, player);
      else interactions?.setZones([]);
    };
    // These callbacks must exist before waiting for state or loading map assets.
    const stopWatch = watchConnection(joinedRoom, {
      dropped: () => {
        if (room !== joinedRoom) return;
        clearPendingReconnectSync();
        stopPlannedStream(); plan.enabled = false;
        setConnectionState('reconnecting', '连接中断，正在自动重连…', true);
      },
      recovered: () => {
        if (room !== joinedRoom) return;
        clearPendingReconnectSync();
        const token = ++reconnectSyncToken;
        const finishRecover = () => {
          if (token !== reconnectSyncToken) return;
          clearPendingReconnectSync();
          if (room !== joinedRoom || joinedRoom.reconnection.isReconnecting || !joinedRoom.connection.isOpen) return;
          syncAuthoritativeZones();
          setConnectionState('connected', '连接已恢复');
          statusController?.sync();
        };
        pendingReconnectStateListener = finishRecover;
        joinedRoom.onStateChange.once(finishRecover);
        // Fallback in case the authoritative state patch already arrived before `recovered` fired.
        reconnectSyncTimer = window.setTimeout(finishRecover, 300);
      },
      left: code => {
        clearPendingReconnectSync();
        if (room !== joinedRoom) return;
        joinedRoom.reconnection.enabled = false;
        joinGeneration++;
        const intentional = leavingIntentionally || pageLeaving;
        cleanup();
        if (intentional) {
          setConnectionState('disconnected', '已离开，可以重新进入');
          return;
        }
        let message: string;
        switch (code) {
          case SPACE_ACCOUNT_CLOSED_CLOSE_CODE:
            message = '账号连接已被管理员关闭，当前连接已下线。';
            break;
          case SPACE_REPLACED_CLOSE_CODE:
            message = '账号已在其他设备进入此空间，当前连接已下线';
            break;
          case SPACE_IDENTITY_EXPIRED_CLOSE_CODE:
            message = '登录状态已失效，请重新登录后再进入空间。';
            break;
          case SPACE_NO_SPAWN_CLOSE_CODE:
            message = '重连时没有可用的出生点，当前连接已断开。请稍后重新进入。';
            break;
          case CloseCode.SERVER_SHUTDOWN:
            message = '与服务器的连接已断开：服务正在停止或重启。请稍后重新连接。';
            break;
          case CloseCode.FAILED_TO_RECONNECT:
            message = '自动重连失败，与服务器的连接已断开。请检查网络或等待服务恢复后重新连接。';
            break;
          default:
            message = '与服务器的连接已断开，可能是网络异常、服务重启或连接被关闭。请重新连接。';
            break;
        }
        showScreen('map-screen');
        setConnectionState('disconnected', message, true);
      },
    });
    stopConnectionWatch = () => {
      clearPendingReconnectSync();
      stopWatch();
    };
    if (!joinedRoom.state?.players) await withTimeout(new Promise<void>(resolve => joinedRoom.onStateChange.once(() => resolve())),
      10_000, '空间已连接，但没有收到地图角色数据');
    if (!isCurrentJoin() || room !== joinedRoom) { stopPlannedStream(); leaveConnection(joinedRoom); return; }
    const [clientPlugins, loadedEmoteCatalog] = await Promise.all([pluginsReady, emoteCatalogReady]);
    if (!isCurrentJoin() || room !== joinedRoom) { stopPlannedStream(); leaveConnection(joinedRoom); return; }
    emoteCatalog = loadedEmoteCatalog;
    emotePicker.setCatalog(loadedEmoteCatalog);
    const nativeRoom = room;
    toolStage.attachRoom(room, id => voice?.isSpeaking(id) ?? false);
    interactions = createInteractions(room, {
      surfaceHost,
      attachmentClear: element<HTMLButtonElement>('attachment-clear'),
      timerHud: element('timer-pinned-hud'),
      timerAudio: {
        notify: () => { audioMixer.playSfx('notify', { social: true, allowBackground: true }); },
        unlock: () => { audioMixer.unlock(); },
      },
      pulsePlaced: (id, variant) => sceneHost.activeScene?.pulsePlacedItem(id, variant),
      attachmentFeedback: {
        confirm: zone => {
          audioMixer.playSfx('uiClick');
          sceneHost.activeScene?.pulseTarget(zoneVisualKey(zone.id), 'tap');
        },
        whisper: (zone, message) => {
          const target = sceneHost.activeScene?.availableTargets().find(target => target.kind === 'zone' && target.zone === zone);
          if (target && !toolWindow.isOpen()) worldPrompts.showWhisper(target, message, 1600);
        },
      },
      pluginAudio: pluginId => musicController.pluginControls(pluginId, 'interaction'),
      retryPluginMapMount: pluginId => pluginMapHost?.retryPlugin(pluginId),
      toolStage,
      toolWindow,
      world: () => {
        const mapId = nativeRoom.state.players.get(nativeRoom.sessionId)?.mapId;
        return !zenMode && isMapOpen() && sceneHost.currentMapId === mapId ? worldRegistry?.maps.find(map => map.id === mapId)?.world : undefined;
      },
      timerConfigs: timerConfigsByResource(worldRegistry.maps.map(map => map.world)),
      openWardrobe: () => {
        toolWindow.close();
        toolStage.hide();
        sceneHost.stopInput();
        nativeRoom.send('input', { x: 0, y: 0 });
        touchPad.clear();
        worldWardrobe = true; join.disabled = false;
        join.textContent = '保存并返回地图';
        const back = document.querySelector<HTMLButtonElement>('#avatar-screen [data-back]')!;
        back.dataset.back = 'map-screen'; back.textContent = '返回地图';
        showScreen('avatar-screen');
      },
      plugins: clientPlugins,
    });
    pluginMapHost?.dispose();
    pluginMapHost = new PluginMapHost({
      room,
      plugins: clientPlugins,
      musicController,
    });
    voice = new ProximityVoice(room, voiceMic, voiceDisconnect, element('voice-status'),
      mapId => worldRegistry?.maps.find(map => map.id === mapId)?.world.tileSize ?? TILE_SIZE);
    voice.setVoiceGain(audioMixer.effectiveVoiceGain());
    voice.onDeviceChange = refreshVoiceDevices;
    const actionRoom = room;
    actions = createCharacterActions(room, () => {
      const mapId = actionRoom.state.players.get(actionRoom.sessionId)?.mapId;
      return worldRegistry?.maps.find(map => map.id === mapId)?.world;
    });
    setConnected(connectionState === 'connected');
    messages.replaceChildren();
    const appendChatNode = (li: HTMLLIElement) => {
      messages.append(li);
      if (messages.children.length > 100) messages.firstElementChild?.remove();
      messages.scrollTop = messages.scrollHeight;
    };
    const appendChat = (text: string, className?: string) => {
      const li = document.createElement('li');
      li.textContent = text;
      if (className) li.className = className;
      appendChatNode(li);
    };
    room.onMessage('chat', message => {
      if (room !== nativeRoom) return;
      chatAlerts.notify(message.sessionId, room.sessionId, message.name, message.text);
      const parsed = parseChatEmotes(message.text, code => emoteCatalog.getByShortcode(code));
      appendChatNode(renderChatMessageNode(document, message, parsed, {
        reducedMotion: isReducedMotionPreferred(),
      }));
      if (chatCard.classList.contains('collapsed')) setUnread(unread + 1);
      if (parsed.kind === 'single-emote') {
        const emoteSegment = parsed.segments.find(segment => segment.type === 'emote');
        sceneHost.clearBubble(message.sessionId);
        if (emoteSegment) {
          emoteBubbles.showSingleEmote(message.sessionId, emoteSegment.emote, message.sentAt);
        }
      } else if (parsed.kind === 'mixed') {
        sceneHost.clearBubble(message.sessionId);
        emoteBubbles.showMixedBubble(message.sessionId, parsed.segments, message.sentAt);
      } else {
        emoteBubbles.clearPlayer(message.sessionId);
        sceneHost.showBubble(message.sessionId, message.text);
      }
    });
    presenceFeed?.dispose();
    presenceFeed = new PresenceFeed({
      onLine: text => appendChat(text, 'chat-system chat-presence'),
      audioMixer,
      soundEnabled: presenceSoundEnabled(),
      visible: presenceFeedVisible(),
    });
    room.onMessage('presence', event => {
      if (room !== nativeRoom) return;
      presenceFeed?.push(event);
    });
    statusController?.dispose();
    statusController = new StatusController({
      ...awaySettings(),
      initialFocus: focusMode,
      isConnected: () => connected && room === nativeRoom && nativeRoom.connection.isOpen,
      sendStatus: next => {
        if (room === nativeRoom && nativeRoom.connection.isOpen) nativeRoom.send('status', next);
      },
      onChange: next => {
        renderFocusToggle(next.focus);
      },
    });
    // The server routes chat and voice by private area; tell the player when their audience changes.
    let audience = '';
    const chatRoom = room;
    room.onStateChange(() => {
      if (room !== nativeRoom) return;
      const own = chatRoom.state.players.get(chatRoom.sessionId);
      if (!own?.connected) return; // Disconnects clear privateAreaId; that is not a move to public.
      const next = own.privateAreaId ? `${own.mapId}/${own.privateAreaId}` : '';
      if (next === audience) return;
      audience = next;
      appendChat(next ? '已进入私密房间' : '已回到公共区域', 'chat-system');
    });
    room.onError((_code, message) => {
      if (room === nativeRoom && connectionState === 'connected') status.textContent = `房间错误：${message}`;
    });
    const activeRoom = room;
    room.onStateChange(() => {
      if (room !== activeRoom) return;
      renderMapNavigation();
      const own = activeRoom.state.players.get(activeRoom.sessionId);
      const mapId = own?.mapId;
      if (surfaceHost.isOpen() && !isSurfaceAudienceCurrent(own)) closeInteractionSurfaces();
      if (own && own.connected && mapId && sceneHost.currentMapId === mapId && pluginMapHost?.currentMapId === mapId) {
        pluginMapHost.syncPlayerState(own.x, own.y, own.privateAreaId);
      }
      if (mapId && sceneHost.currentMapId !== mapId && sceneHost.renderingMapId !== mapId) {
        void renderWorld(mapId, activeRoom).catch(error => { status.textContent = `地图加载失败：${String(error)}`; });
      }
    });
    await renderWorld(room.state?.players?.get(room.sessionId)?.mapId ?? worldRegistry.initialMap, room);
    if (!isCurrentJoin() || room !== nativeRoom) { stopPlannedStream(); return; }
    leave.disabled = false;
    status.dataset.sessionId = room.sessionId;
    if (!nativeRoom.reconnection.isReconnecting && nativeRoom.connection.isOpen) {
      setConnectionState('connected', '');
      statusController.sync();
    }
    join.blur();
    if (plan.enabled && connected) {
      const stream = plan.stream;
      plan.stream = undefined;
      pendingJoinStream = undefined;
      void voice.enable({ ...(stream ? { stream } : {}), muted: plan.muted });
    } else stopPlannedStream();
  } catch (error) {
    stopPlannedStream();
    if (!isCurrentJoin()) return;
    const failedRoom = room;
    cleanup();
    if (failedRoom) leaveConnection(failedRoom);
    if (retry) {
      showScreen('map-screen');
      setConnectionState('disconnected', `重新连接失败：${error instanceof Error ? error.message : String(error)}`, true);
      return;
    }
    setConnectionState('disconnected', '连接未建立');
    showScreen('login-screen');
    element('account-feedback').textContent = `进入失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

window.addEventListener('pagehide', () => {
  pageLeaving = true;
  occupancyPoller.stop();
  lobbyVoice.stopPreview();
  joinGeneration++;
  const departingRoom = room;
  room = undefined;
  cleanup();
  setConnectionState('disconnected', '已离开，可以重新进入');
  if (departingRoom) leaveConnection(departingRoom);
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  pageLeaving = false;
  joinGeneration++;
  cleanup();
  setConnectionState('disconnected', '已离开，可以重新进入');
  showScreen('login-screen');
});
async function renderWorld(mapId: string, activeRoom: Room<SpaceProtocol>) {
  const entry = worldRegistry?.maps.find(map => map.id === mapId);
  if (!entry) throw new Error(`Unknown map: ${mapId}`);
  closeInteractionSurfaces();
  resetTargeting();
  interactions?.setZone(undefined);
  emoteBubbles.clearAll();
  worldOverlayHost.detachCamera();
  mapLoader.show(`正在加载 ${entry.id}…`, wardrobe.value);
  try {
    const loaded = await sceneHost.loadMap({
      entry,
      room: activeRoom,
      isCurrentRoom: () => room === activeRoom,
      hooks: {
        canReceiveKeyboardInput: () => inputRouter.canReceiveMapInput(),
        virtualInput: () => toolWindow.hasToolInputFocus() ? { x: 0, y: 0 } : touchPad.read(),
        activate: () => inputRouter.handlePrimaryInteract(),
        canInteract: () => !zenMode && inputRouter.canInteractWithMap(),
        canTarget: target => target.kind === 'seat' || Boolean(interactions?.supportsZone(target.zone)),
        selectedTargetKey: () => focusTracker.selectionKey,
        onTargetClick: target => { activateTarget(target); },
        connected: () => connected && !travelPending && !sceneHost.isRendering && sceneHost.currentMapId === activeRoom.state.players.get(activeRoom.sessionId)?.mapId,
        zoneChanged: () => {
          const player = activeRoom.state.players.get(activeRoom.sessionId);
          syncInteractionTargets(entry, player);
        },
        namesVisible: () => namesVisible,
        speaking: id => voice?.isSpeaking(id) ?? false,
        onLoadProgress: progress => mapLoader.setProgress(progress),
        onSceneCreated: () => mapLoader.hide(),
        onRenderSync: (camera, _ownAnchor, playerAnchors) => {
          surfaceHost.syncPosition(box => {
            const rect = sceneHost.getCanvas()?.getBoundingClientRect();
            if (!rect?.width || !rect.height) return;
            const { x: left, y: top } = projectWorldToViewport(box.x, box.y, camera, rect);
            const { x: right, y: bottom } = projectWorldToViewport(box.x + box.width, box.y + box.height, camera, rect);
            return { left, right, top, bottom, centerX: (left + right) / 2, centerY: (top + bottom) / 2 };
          });
          emoteBubbles.syncAnchors(playerAnchors);
          const own = activeRoom.state.players.get(activeRoom.sessionId);
          if (own && own.connected && own.mapId === entry.id && pluginMapHost?.currentMapId === entry.id) {
            pluginMapHost.syncPlayerState(own.x, own.y, own.privateAreaId);
          }
          syncWorldPromptVisibility();
        },
      },
      onMapData: (tilewidth, tileheight) => {
        automaticZoom = automaticCameraZoom(tilewidth, tileheight);
        renderCameraZoom();
      },
      onMapChanged: () => {
        musicController.setMapBgm(null);
        pluginMapHost?.leaveMap();
        emotePicker.close();
        emoteAutocomplete.close();
        emoteBubbles.clearAll();
        toolWindow.close();
        toolStage.hide();
        voice?.mapChanged();
      },
      onSceneReady: () => {
        interactions?.refreshContext();
        if (document.body.classList.contains('map-open')) {
          musicController.setMapBgm(entry.bgmUrl ?? null, entry.bgmVolume ?? 1);
          pluginMapHost?.enterMap(entry);
          const own = activeRoom.state.players.get(activeRoom.sessionId);
          if (own && own.connected && own.mapId === entry.id) {
            pluginMapHost?.syncPlayerState(own.x, own.y, own.privateAreaId);
          }
        }
        worldOverlayHost.attachCamera({
          getCamera: () => sceneHost.getCamera(),
          getCanvas: () => sceneHost.getCanvas(),
        });
        worldOverlayHost.sync();
      },
    });
    if (!loaded && !sceneHost.isRendering) mapLoader.hide();
  } catch (error) {
    mapLoader.hide();
    throw error;
  }
}

function leaveWorld() {
  leavingIntentionally = true;
  joinGeneration++;
  const departingRoom = room;
  cleanup();
  setConnectionState('disconnected', '已离开，可以重新进入');
  if (departingRoom) leaveConnection(departingRoom);
  showScreen('login-screen');
}
leave.addEventListener('click', leaveWorld);
element('connection-back').addEventListener('click', leaveWorld);
reconnectButton.addEventListener('click', () => {
  if (connectionState !== 'disconnected') return;
  void enterWorld({ enabled: false, muted: true }, true);
});
element('connection-refresh').addEventListener('click', () => window.location.reload());
// Enter on the map opens chat. Empty Enter, Escape and Tab return to movement.
function focusMap() {
  messageInput.blur();
  sceneHost.getCanvas()?.focus();
}
let chatComposing = false;
let chatCompositionEndedAt = -Infinity;
messageInput.addEventListener('compositionstart', () => { chatComposing = true; });
messageInput.addEventListener('compositionend', () => {
  chatComposing = false;
  chatCompositionEndedAt = performance.now();
});
function isChatComposition(event: Event) {
  return chatComposing || ('isComposing' in event && event.isComposing === true)
    || ('keyCode' in event && event.keyCode === 229) || performance.now() - chatCompositionEndedAt < 30;
}
messageInput.addEventListener('keydown', event => {
  if (isChatComposition(event)) {
    event.stopPropagation();
    return;
  }
  if (emoteAutocomplete.handleKeyDown(event)) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (emotePicker.close()) return;
    focusMap();
    return;
  }
  if (event.key === 'Tab' || (event.key === 'Enter' && !messageInput.value.trim())) {
    event.preventDefault();
    emotePicker.close();
    focusMap();
  }
});
window.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.repeat || !connected || zenMode || settingsModal.isOpen()) return;
  if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey &&
      (event.target === document.body || event.target === sceneHost.getCanvas())) {
    if (cycleTarget()) event.preventDefault();
    return;
  }
  if (event.key !== 'Enter' || messageInput.disabled) return;
  if (!document.body.classList.contains('map-open') || surfaceHost.isBlockingMapInput()) return;
  const target = event.target;
  if (target instanceof HTMLElement && target !== document.body && !(target instanceof HTMLCanvasElement)) return;
  event.preventDefault();
  if (chatCard.classList.contains('collapsed')) setChatCollapsed(false);
  messageInput.focus();
});
// "Typing…" hint: sent while the chat box has text and focus, refreshed while keys keep coming,
// and dropped after a pause. The server expires it too, so a lost "false" never sticks.
const TYPING_REFRESH_MS = 3000;
const TYPING_IDLE_MS = 5000;
let shareTyping = readPreference('virtual-workspace-share-typing') !== 'false';
let typingSent = false;
let typingSentAt = 0;
let typingIdle: number | undefined;
const chatFeedback = element<HTMLParagraphElement>('chat-feedback');
let chatFeedbackTimer: number | undefined;
let chatDraftRevision = 0;
let chatSending: Room<SpaceProtocol> | undefined;
function setChatFeedback(message = '') {
  window.clearTimeout(chatFeedbackTimer);
  chatFeedbackTimer = undefined;
  chatFeedback.textContent = message;
  chatFeedback.hidden = !message;
  if (message) chatFeedbackTimer = window.setTimeout(() => setChatFeedback(), 2500);
}
function sendTyping(typing: boolean) {
  if (typing === typingSent && (!typing || performance.now() - typingSentAt < TYPING_REFRESH_MS)) return;
  typingSent = typing;
  typingSentAt = performance.now();
  if (connected && room?.connection.isOpen) room.send('typing', { typing });
}
function resetTyping() {
  window.clearTimeout(typingIdle);
  typingIdle = undefined;
  typingSent = false;
}
function stopTyping() {
  window.clearTimeout(typingIdle);
  typingIdle = undefined;
  sendTyping(false);
}
messageInput.addEventListener('input', () => {
  chatDraftRevision++;
  setChatFeedback();
  if (!shareTyping || !messageInput.value.trim()) { stopTyping(); return; }
  sendTyping(true);
  window.clearTimeout(typingIdle);
  typingIdle = window.setTimeout(stopTyping, TYPING_IDLE_MS);
});
messageInput.addEventListener('blur', stopTyping);
function setShareTyping(value: boolean) {
  shareTyping = value;
  writePreference('virtual-workspace-share-typing', String(value));
  element('typing-switch').setAttribute('aria-checked', String(value));
  if (!value) stopTyping();
}
setShareTyping(shareTyping);
element<HTMLButtonElement>('typing-switch').addEventListener('click', event => {
  setShareTyping(!shareTyping);
  (event.currentTarget as HTMLButtonElement).blur();
});
send.addEventListener('pointerdown', event => event.preventDefault());
send.addEventListener('mousedown', event => event.preventDefault());
element<HTMLFormElement>('chat-form').addEventListener('submit', async event => {
  event.preventDefault();
  const activeRoom = room;
  if (isChatComposition(event) || !connected || !activeRoom || chatSending === activeRoom) return;
  const draft = messageInput.value;
  const payload = chatSchema.safeParse({ text: draft });
  if (!payload.success) return;
  chatSending = activeRoom;
  const revision = chatDraftRevision;
  const focusedAtSubmit = document.activeElement;
  emoteAutocomplete.close();
  emotePicker.close();
  try {
    const result = await activeRoom.request('chat', payload.data);
    if (room !== activeRoom) return;
    if (result.ok) {
      if (chatDraftRevision === revision && messageInput.value === draft) {
        messageInput.value = '';
        resetTyping();
      } else if (typingSent) {
        // The server cleared the earlier hint when it accepted the sent draft.
        typingSent = false;
        sendTyping(true);
      }
      setChatFeedback();
    } else {
      setChatFeedback(result.message);
    }
  } catch {
    if (room === activeRoom) setChatFeedback('发送失败，请检查连接后重试');
  } finally {
    if (chatSending === activeRoom) chatSending = undefined;
    if (room === activeRoom && connected
      && (document.activeElement === focusedAtSubmit || document.activeElement === messageInput)) messageInput.focus();
  }
});
