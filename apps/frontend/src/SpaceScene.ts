import Phaser from 'phaser';
import type { Room } from '@colyseus/sdk';
import { APPEARANCE_ASSETS, APPEARANCE_LAYERS, ATTACHMENTS, TICK_MS, TILE_SIZE, attachmentSource, attachmentSourceKey, contains, type Point, type AttachmentId, type SpaceProtocol, type RegisteredMap, type MovementInput, type Zone } from '@impartation/shared';
import { avatarDefinition, characterAppearance, characterFacing, characterFrame, jumpSample, layerAssetIds, layerAssets, tintNumber } from './characters';
import { WorldObjectVisuals } from './worldObjectVisuals';
import { CharacterStatus, preloadStatusTextures, prepareStatusTextures } from './characterStatus';
import { cameraZoom } from './cameraZoom';
import { tiledLayerLayout } from './tiledLayerLayout';
import { YSortedTiles } from './ySortedTiles';
import { createTargets, variantVisualKey, zoneVisualKey, type TargetCandidate } from './interactions/targeting';
import { isEditableTarget } from './overlay/inputRouter';

type PlayerVisual = { sprite: Phaser.GameObjects.Sprite; cameraAnchor: Phaser.GameObjects.Zone; layers: Phaser.GameObjects.Sprite[]; attachment: Phaser.GameObjects.Sprite; status: CharacterStatus;
  groundX: number; groundY: number; animation: string; elapsed: number };
type ZoneSprite = {
  image: Phaser.GameObjects.Image; tileset: Phaser.Tilemaps.Tileset;
  baseGid: number; displayedGid: number; animated: boolean; hidesWhenHeld: boolean;
};
type PulseStyle = 'hop' | 'tap';
type VisualPulse = {
  image: Phaser.GameObjects.Image; start: number; y: number;
  style: PulseStyle; flash: boolean;
};
type PingDot = { x: number; y: number; start: number; still: boolean };
type ChatBubble = { text: string; expiresAt: number };
export type PlayerOverlayAnchor = { x: number; y: number; hasStatusRow: boolean };
export type SceneHooks = {
  connected(): boolean;
  zoneChanged(id: string): void;
  activate(): void;
  onTargetHover?(target: TargetCandidate | undefined): void;
  onTargetClick?(target: TargetCandidate): void;
  canUsePointer?(): boolean;
  canTarget?(target: TargetCandidate): boolean;
  virtualInput(): MovementInput;
  /** Local display preference; read every frame so toggling needs no scene restart. */
  namesVisible(): boolean;
  /** Whether this browser currently hears the player talking (or is itself talking, unmuted). */
  speaking(sessionId: string): boolean;
  /** Optional external keyboard input gate; falls back to inline DOM focus/map-open check when omitted. */
  canReceiveKeyboardInput?(): boolean;
  /** Invoked after camera/player visual positions sync so DOM overlays can track world anchors with zero lag. */
  onRenderSync?(
    camera: Phaser.Cameras.Scene2D.Camera,
    ownAnchor: { x: number; y: number } | undefined,
    playerAnchors: ReadonlyMap<string, PlayerOverlayAnchor>,
  ): void;
};
const BUBBLE_MS = 5000;
const BUBBLE_CHARS = 60;
const ZERO_INPUT = '{"x":0,"y":0}';
let privateAreaMaskSequence = 0;

export class SpaceScene extends Phaser.Scene {
  private sprites = new Map<string, PlayerVisual>();
  private objectVisuals?: WorldObjectVisuals;
  private sortedTiles?: YSortedTiles;
  private zoneVisuals = new Map<string, ZoneSprite>();
  readonly targets: TargetCandidate[];
  private hover?: TargetCandidate;
  private pointer?: Point;
  private pulses = new Map<string, VisualPulse>();
  private placedPulse?: { id: string; variant: string; expires: number };
  private highlightKey?: string;
  private halo?: Phaser.GameObjects.Graphics;
  private pingGraphics?: Phaser.GameObjects.Graphics;
  private pingDots: PingDot[] = [];
  private motionPreference?: MediaQueryList;
  private keys!: Record<string, Phaser.Input.Keyboard.Key>;
  private inputElapsed = 0;
  private lastInput = '';
  private bubbles = new Map<string, ChatBubble>();
  private tileWidth = TILE_SIZE;
  private tileHeight = TILE_SIZE;
  private characterScale = 1;
  private privateAreaMask?: Phaser.GameObjects.Image;
  private privateAreaMaskCanvas?: Phaser.Textures.CanvasTexture;
  private privateAreaMaskTexture = '';
  private displayedPrivateArea = '';
  private activePrivateArea?: Zone;
  private privateAreaMaskTarget = 0;
  private privateAreaMaskKey = '';
  private animationElapsed = 0;
  private canvasTiles: { tile: Phaser.Tilemaps.Tile; gid: number; tileset: Phaser.Tilemaps.Tileset }[] = [];
  private ownAnchor?: { x: number; y: number };
  private playerAnchors = new Map<string, PlayerOverlayAnchor>();
  private pendingActivate = false;
  private tornDown = false;

  constructor(private room: Room<SpaceProtocol>, private mapEntry: RegisteredMap,
    private renderMap: { tilesets: { name: string; image?: string }[]; layers?: unknown }, private hooks: SceneHooks) {
    super('space');
    this.targets = createTargets(mapEntry.world);
  }
  /** Show a short-lived speech bubble; plain text only, so markup is never interpreted. */
  showBubble(sessionId: string, text: string) {
    const chars = [...text.replace(/\s+/g, ' ')];
    const clipped = chars.length > BUBBLE_CHARS ? `${chars.slice(0, BUBBLE_CHARS).join('')}…` : chars.join('');
    this.bubbles.set(sessionId, { text: clipped, expiresAt: performance.now() + BUBBLE_MS });
  }
  clearBubble(sessionId: string): void {
    this.bubbles.delete(sessionId);
  }
  preload() {
    this.cache.tilemap.add('world', { format: Phaser.Tilemaps.Formats.TILED_JSON, data: this.renderMap });
    for (const [index, tileset] of this.renderMap.tilesets.entries()) {
      if (tileset.image) this.load.image(`tiles-${index}`, tileset.image);
    }
    const avatar = avatarDefinition('mint');
    for (const id of layerAssetIds) {
      this.load.spritesheet(id, layerAssets[id], { frameWidth: avatar.frameWidth, frameHeight: avatar.frameHeight });
    }
    for (const [id, asset] of Object.entries(ATTACHMENTS))
      this.load.spritesheet(`attachment:${id}`, asset.path, { frameWidth: avatar.frameWidth, frameHeight: avatar.frameHeight });
    preloadStatusTextures(this);
  }
  create() {
    this.tornDown = false;
    prepareStatusTextures(this);
    const map = this.make.tilemap({ key: 'world' });
    const layouts = tiledLayerLayout(this.renderMap.layers, map.tileWidth, map.tileHeight);
    this.tileWidth = map.tileWidth;
    this.tileHeight = map.tileHeight;
    this.characterScale = this.tileHeight / TILE_SIZE;
    const zoom = cameraZoom(this.tileWidth, this.tileHeight);
    this.cameras.main.setZoom(zoom);
    const tiles = this.renderMap.tilesets.flatMap((tileset, index) => {
      if (!tileset.image) return [];
      const result = map.addTilesetImage(tileset.name, `tiles-${index}`);
      return result ? [result] : [];
    });
    // Phaser 4 animates WebGL tile layers natively; its Canvas renderer needs frame indices.
    const trackCanvasAnimations = (rendered: Phaser.Tilemaps.TilemapLayer | Phaser.Tilemaps.TilemapGPULayer) => {
      if (this.game.renderer.type !== Phaser.CANVAS) return;
      rendered.forEachTile(tile => {
        const tileset = tiles.find(set => set.containsTileIndex(tile.index));
        const data: unknown = tileset?.getTileData(tile.index);
        if (tileset && data && typeof data === 'object' && 'animation' in data) this.canvasTiles.push({ tile, gid: tile.index, tileset });
      });
    };
    this.sortedTiles = new YSortedTiles(this, map.tileHeight);
    for (const [index, layer] of [...map.layers].entries()) {
      const layout = layouts.get(layer.name);
      if (!layout) throw new Error(`Missing Tiled layer layout: ${layer.name}`);
      // Tiled tile-layer x/y use tile units; Phaser's finite-map parser treats them as pixels.
      layer.x = layout.x;
      layer.y = layout.y;
      const enabled = (name: string) => layer.properties.some(property =>
        'name' in property && property.name === name && 'value' in property && property.value === true);
      if (enabled('ySort')) {
        const sortOffset = layer.properties.find(property => 'name' in property && property.name === 'sortOffsetY');
        const sortOffsetY: unknown = sortOffset && 'value' in sortOffset ? sortOffset.value : 0;
        if (typeof sortOffsetY !== 'number' || !Number.isFinite(sortOffsetY))
          throw new Error(`Invalid sortOffsetY on Tiled layer: ${layer.name}; expected a finite number`);
        this.sortedTiles.add(layer, tiles, index, sortOffsetY);
        continue;
      }
      const rendered = map.createLayer(layer.name, tiles);
      if (!rendered) throw new Error(`Unable to render Tiled layer: ${layer.name}`);
      trackCanvasAnimations(rendered);
      // Tiled custom properties survive Phaser's tile layer parser, including grouped layers.
      if (enabled('abovePlayers')) {
        rendered.setDepth(this.mapEntry.world.height + 3 + index);
      }
    }
    for (const zone of this.mapEntry.world.zones) {
      const visual = zone.visual;
      if (!visual) continue;
      const { gid, x, y, width, height } = visual;
      const tileset = tiles.find(set => set.containsTileIndex(gid));
      if (!tileset) throw new Error(`Unable to render zone visual: ${zone.id}`);
      const frame = this.zoneVisualFrame(tileset, gid);
      const image = this.add.image(x + width / 2, y + height, frame.texture, frame.name)
        .setName(zone.kind === 'attachment' ? `__attachment_${zone.id}` : zoneVisualKey(zone.id))
        .setOrigin(0.5, 1)
        .setDisplaySize(width, height)
        .setDepth(y + height + 0.5);
      const data: unknown = tileset.getTileData(gid);
      const animated = Boolean(data && typeof data === 'object' && 'animation' in data);
      const hidesWhenHeld = zone.kind === 'attachment' && attachmentSource(zone).mode === 'single-unique';
      this.zoneVisuals.set(zone.id, { image, tileset, baseGid: gid, displayedGid: gid, animated, hidesWhenHeld });
    }
    this.motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
    this.halo = this.add.graphics().setVisible(false);
    this.pingGraphics = this.add.graphics().setDepth(this.mapEntry.world.height + 2).setVisible(false);
    this.privateAreaMaskTexture = `private-area-mask:${this.mapEntry.id}:${++privateAreaMaskSequence}`;
    this.objectVisuals = new WorldObjectVisuals(this, this.mapEntry.world, tiles);
    this.cameras.main.setBounds(0, 0, this.mapEntry.world.width, this.mapEntry.world.height);
    const syncViewport = () => {
      if (this.tornDown || !this.cameras?.main) return;
      this.syncPrivateAreaMask(this.cameras.main);
      this.hooks.onRenderSync?.(this.cameras.main, this.ownAnchor, this.playerAnchors);
    };
    this.cameras.main.on(Phaser.Cameras.Scene2D.Events.FOLLOW_UPDATE, syncViewport);
    this.scale.on(Phaser.Scale.Events.RESIZE, syncViewport);
    this.keys = this.input.keyboard!.addKeys('W,A,S,D,UP,LEFT,DOWN,RIGHT,E', false) as Record<string, Phaser.Input.Keyboard.Key>;
    const onActivateKeyDown = (_key: Phaser.Input.Keyboard.Key, event: KeyboardEvent) => {
      if (this.tornDown || event.repeat || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
          isEditableTarget(event.target)) return;
      if (this.readKeyboardGate()) this.pendingActivate = true;
    };
    this.keys.E!.on(Phaser.Input.Keyboard.Events.DOWN, onActivateKeyDown);
    const canvas = this.game.canvas;
    canvas.tabIndex = 0;
    canvas.dataset.mapId = this.mapEntry.id;
    const pointerListeners = new AbortController();
    const pointerOptions = { signal: pointerListeners.signal };
    let press: { id: number; point: Point } | undefined;
    const updatePointer = (event: PointerEvent) => {
      this.pointer = { x: event.clientX, y: event.clientY };
      if (press && Math.hypot(press.point.x - event.clientX, press.point.y - event.clientY) > 5) press = undefined;
      this.syncPointerHover();
    };
    canvas.addEventListener('pointermove', updatePointer, pointerOptions);
    canvas.addEventListener('pointerdown', event => {
      updatePointer(event);
      if (event.button === 0 && this.canUsePointer() && this.pointer) press = { id: event.pointerId, point: this.pointer };
      canvas.focus();
    }, pointerOptions);
    canvas.addEventListener('pointerup', event => {
      updatePointer(event);
      const clicked = event.button === 0 && press?.id === event.pointerId ? this.hover : undefined;
      press = undefined;
      if (clicked && this.canUsePointer()) this.hooks.onTargetClick?.(clicked);
    }, pointerOptions);
    const clearPointer = () => {
      press = undefined;
      this.pointer = undefined;
      this.syncPointerHover();
    };
    canvas.addEventListener('pointerleave', clearPointer, pointerOptions);
    canvas.addEventListener('pointercancel', clearPointer, pointerOptions);
    const stop = () => {
      this.pendingActivate = false;
      if (this.hooks.connected() && this.room.connection.isOpen) {
        this.room.send('input', { x: 0, y: 0 });
        this.lastInput = ZERO_INPUT;
        this.inputElapsed = 0;
      }
    };
    window.addEventListener('blur', stop);
    const visibility = () => { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', visibility);
    const teardown = () => {
      if (this.tornDown) return;
      this.tornDown = true;
      this.pendingActivate = false;
      this.ownAnchor = undefined;
      this.playerAnchors.clear();
      this.keys?.E?.off(Phaser.Input.Keyboard.Events.DOWN, onActivateKeyDown);
      this.events.off('shutdown', teardown);
      this.events.off('destroy', teardown);
      this.cameras?.main?.off(Phaser.Cameras.Scene2D.Events.FOLLOW_UPDATE, syncViewport);
      this.scale?.off(Phaser.Scale.Events.RESIZE, syncViewport);
      this.objectVisuals?.destroy();
      this.objectVisuals = undefined;
      this.sortedTiles?.destroy();
      this.sortedTiles = undefined;
      this.pulses.clear();
      this.placedPulse = undefined;
      this.halo?.destroy();
      this.halo = undefined;
      this.pingGraphics?.destroy();
      this.pingGraphics = undefined;
      this.pingDots = [];
      for (const visual of this.zoneVisuals.values()) visual.image.destroy();
      this.zoneVisuals.clear();
      for (const sprite of this.sprites.values()) {
        for (const layer of sprite.layers) layer.destroy();
        sprite.cameraAnchor.destroy();
        sprite.attachment.destroy();
        sprite.status.destroy();
      }
      this.sprites.clear();
      this.bubbles.clear();
      this.privateAreaMask?.destroy();
      this.privateAreaMask = undefined;
      this.privateAreaMaskCanvas = undefined;
      this.activePrivateArea = undefined;
      this.displayedPrivateArea = '';
      this.privateAreaMaskTarget = 0;
      this.privateAreaMaskKey = '';
      if (this.privateAreaMaskTexture && this.textures?.exists(this.privateAreaMaskTexture)) this.textures.remove(this.privateAreaMaskTexture);
      this.canvasTiles = [];
      pointerListeners.abort();
      canvas.style.cursor = '';
      window.removeEventListener('blur', stop);
      document.removeEventListener('visibilitychange', visibility);
    };
    this.events.once('shutdown', teardown);
    this.events.once('destroy', teardown);
  }
  getCamera(): Phaser.Cameras.Scene2D.Camera | undefined {
    if (this.tornDown) return undefined;
    return this.cameras?.main;
  }
  getCanvas(): HTMLCanvasElement | undefined {
    if (this.tornDown) return undefined;
    return this.game?.canvas;
  }
  refreshCameraZoom() {
    if (this.tornDown || !this.cameras?.main) return;
    const zoom = cameraZoom(this.tileWidth, this.tileHeight);
    this.cameras.main.setZoom(zoom);
    for (const sprite of this.sprites.values()) sprite.status.setZoom(zoom);
    this.syncPrivateAreaMask(this.cameras.main);
    this.hooks.onRenderSync?.(this.cameras.main, this.ownAnchor, this.playerAnchors);
  }
  stopInput() {
    this.pendingActivate = false;
    this.input?.keyboard?.resetKeys();
    this.lastInput = '';
    this.inputElapsed = 0;
  }
  update(time: number, delta: number) {
    // The gated keydown event is the only activation source. Drain Phaser's raw edge every frame.
    Phaser.Input.Keyboard.JustDown(this.keys.E);
    const activatePressed = this.pendingActivate;
    this.pendingActivate = false;
    this.animationElapsed += delta;
    this.updatePingDots();
    this.sortedTiles?.update(this.animationElapsed);
    for (const { tile, gid, tileset } of this.canvasTiles) tile.index = tileset.getAnimatedTileId(gid, this.animationElapsed) ?? gid;
    const players = this.room.state?.players;
    if (!players) {
      this.ownAnchor = undefined;
      this.playerAnchors.clear();
      this.hooks.onRenderSync?.(this.cameras.main, this.ownAnchor, this.playerAnchors);
      return;
    }
    const objectState = this.room.state.worldObjects.get(this.mapEntry.id);
    this.objectVisuals?.update(objectState, this.animationElapsed);
    const placed = this.placedPulse;
    if (placed && objectState?.objects.get(placed.id)?.variant === placed.variant && this.objectVisuals?.sprite(placed.id)?.visible) {
      this.pulseTarget(variantVisualKey(placed.id), 'tap');
      this.placedPulse = undefined;
    } else if (placed && this.animationElapsed >= placed.expires) {
      this.placedPulse = undefined;
    }
    for (const [sourceId, visual] of this.zoneVisuals) {
      const visible = !visual.hidesWhenHeld || !this.room.state.attachmentSources.get(attachmentSourceKey(this.mapEntry.id, sourceId))?.holder;
      visual.image.setVisible(visible);
      if (!visible || !visual.animated) continue;
      const gid = visual.tileset.getAnimatedTileId(visual.baseGid, this.animationElapsed) ?? visual.baseGid;
      if (gid === visual.displayedGid) continue;
      const frame = this.zoneVisualFrame(visual.tileset, gid);
      visual.image.setTexture(frame.texture, frame.name);
      visual.displayedGid = gid;
    }
    this.updatePulses();
    this.syncPointerHover();
    const namesVisible = this.hooks.namesVisible();
    const characterScale = this.characterScale;
    let nextOwnAnchor: { x: number; y: number } | undefined;
    const nextPlayerAnchors = new Map<string, PlayerOverlayAnchor>();
    for (const [id, player] of players) {
      if (player.mapId !== this.mapEntry.id) continue;
      let sprite = this.sprites.get(id);
      if (!sprite) {
        const avatar = avatarDefinition(player.avatar);
        const layers = APPEARANCE_LAYERS.map(() => this.add.sprite(player.x, player.y, APPEARANCE_ASSETS.body[0])
          .setOrigin(avatar.groundAnchor.x / avatar.frameWidth, avatar.groundAnchor.y / avatar.frameHeight)
          .setScale(characterScale));
        const character = layers[0]!.setName(id);
        const attachment = this.add.sprite(player.x, player.y, APPEARANCE_ASSETS.body[0])
          .setOrigin(avatar.groundAnchor.x / avatar.frameWidth, avatar.groundAnchor.y / avatar.frameHeight)
          .setScale(characterScale)
          .setVisible(false);
        const cameraAnchor = this.add.zone(player.x, player.y, 1, 1);
        if (id === this.room.sessionId) this.cameras.main.startFollow(cameraAnchor, true);
        const status = new CharacterStatus(this, id, id === this.room.sessionId, this.cameras.main.zoom);
        sprite = { sprite: character, cameraAnchor, layers, attachment, status, groundX: player.x, groundY: player.y, animation: '', elapsed: 0 };
        this.sprites.set(id, sprite);
      }
      const blend = Math.min(1, delta / TICK_MS);
      // Actions start at their authoritative ground position, so movement interpolation cannot drift into a jump.
      const acting = player.action !== 'none';
      sprite.groundX = acting ? player.x : Phaser.Math.Linear(sprite.groundX, player.x, blend);
      sprite.groundY = acting ? player.y : Phaser.Math.Linear(sprite.groundY, player.y, blend);
      const avatar = avatarDefinition(player.avatar);
      const facing = characterFacing(player.facing);
      const motion = player.motion === 'walk' ? 'walk' : 'idle';
      const action = player.action;
      const animation = `${player.avatar}:${facing}:${motion}:${action}:${player.actionAnimated}`;
      sprite.elapsed = animation === sprite.animation ? sprite.elapsed + delta : 0;
      sprite.animation = animation;
      const visualOffsetY = player.action === 'jump' ? jumpSample(sprite.elapsed).offsetY * characterScale : 0;
      const visualY = sprite.groundY - visualOffsetY;
      sprite.cameraAnchor.setPosition(sprite.groundX, sprite.groundY);
      sprite.sprite.setPosition(sprite.groundX, visualY);
      const frame = characterFrame(player.avatar, facing, motion, action, player.actionAnimated, sprite.elapsed);
      const renderedFrame = this.textures.get(APPEARANCE_ASSETS.body[0]).has(String(frame)) ? frame : avatar.idle[facing];
      const appearance = characterAppearance(player.appearance);
      // Keep the character indivisible relative to map tiles; stable display order stacks its parts.
      for (const [index, layer] of APPEARANCE_LAYERS.entries()) {
        const part = appearance[layer];
        const layerSprite = sprite.layers[index]!.setDepth(sprite.groundY);
        if (part.assetId === 'none') { layerSprite.setVisible(false); continue; }
        layerSprite.setVisible(true).setTexture(part.assetId, renderedFrame).setTint(tintNumber(part.color))
          .setPosition(sprite.groundX, visualY).setAlpha(player.connected ? 1 : 0.35);
      }
      const attachmentId = player.attachmentId as AttachmentId;
      const asset = ATTACHMENTS[attachmentId];
      sprite.attachment.setVisible(Boolean(asset)).setDepth(sprite.groundY);
      if (asset) sprite.attachment.setTexture(`attachment:${attachmentId}`, renderedFrame)
        .setPosition(sprite.groundX, visualY).setAlpha(player.connected ? 1 : 0.35);
      const footY = sprite.groundY + characterScale;
      const headY = sprite.groundY - avatar.groundAnchor.y * characterScale - characterScale - visualOffsetY;
      const typing = player.connected && player.typing && id !== this.room.sessionId;
      const speaking = player.connected && this.hooks.speaking(id);
      if (player.connected) {
        nextPlayerAnchors.set(id, { x: sprite.groundX, y: headY, hasStatusRow: Boolean(speaking || typing) });
        if (id === this.room.sessionId) {
          nextOwnAnchor = { x: sprite.groundX, y: headY };
        }
      }
      sprite.status.update(sprite.groundX, footY, headY, {
        name: player.name, nameVisible: namesVisible, connected: player.connected,
        bubble: this.bubbles.get(id)?.text,
        typing,
        speaking,
        away: player.connected && player.away,
        focus: player.connected && player.focus,
      }, time, this.mapEntry.world.height + 1);
    }
    this.ownAnchor = nextOwnAnchor;
    this.playerAnchors = nextPlayerAnchors;
    const now = performance.now();
    for (const [id, bubble] of this.bubbles) {
      const visible = players.get(id)?.mapId === this.mapEntry.id;
      if (bubble.expiresAt <= now || !visible) this.bubbles.delete(id);
    }
    for (const [id, sprite] of this.sprites) {
      if (!players.has(id) || players.get(id)?.mapId !== this.mapEntry.id) {
        for (const layer of sprite.layers) layer.destroy();
        sprite.cameraAnchor.destroy();
        sprite.attachment.destroy();
        sprite.status.destroy();
        this.sprites.delete(id);
        this.bubbles.delete(id);
      }
    }
    const ownPlayer = players.get(this.room.sessionId);
    const zoneId = ownPlayer?.mapId === this.mapEntry.id ? ownPlayer.zoneId : '';
    this.hooks.zoneChanged(zoneId);
    this.updatePrivateAreaMask(ownPlayer?.mapId === this.mapEntry.id ? ownPlayer.privateAreaId : '', delta);
    // Never queue movement during automatic reconnection.
    if (!this.hooks.connected() || !ownPlayer?.connected || ownPlayer.mapId !== this.mapEntry.id || !this.room.connection.isOpen) {
      this.lastInput = '';
      this.inputElapsed = 0;
      this.input.keyboard?.resetKeys();
    } else {
      let keyboard = this.readKeyboardGate();
      if (keyboard && activatePressed) {
        this.hooks.activate();
        keyboard = this.readKeyboardGate();
      }
      const touchInput = document.hidden ? { x: 0, y: 0 } : this.hooks.virtualInput();
      const canMove = keyboard || (!document.hidden && (touchInput.x !== 0 || touchInput.y !== 0));
      if (!canMove) {
        if (this.lastInput && this.lastInput !== ZERO_INPUT) {
          this.room.send('input', { x: 0, y: 0 });
          this.lastInput = ZERO_INPUT;
          this.inputElapsed = 0;
        }
      } else {
        const key = (letter: string, arrow: string) => keyboard && (this.keys[letter]!.isDown || this.keys[arrow]!.isDown);
        const input: MovementInput = {
          x: Phaser.Math.Clamp(Number(key('D', 'RIGHT')) - Number(key('A', 'LEFT')) + touchInput.x, -1, 1),
          y: Phaser.Math.Clamp(Number(key('S', 'DOWN')) - Number(key('W', 'UP')) + touchInput.y, -1, 1),
        };
        this.inputElapsed += delta;
        const serialized = JSON.stringify(input);
        if (serialized !== this.lastInput || this.inputElapsed >= 100) {
          this.room.send('input', input);
          this.lastInput = serialized;
          this.inputElapsed = 0;
        }
      }
    }
    if (!this.tornDown && this.cameras?.main) {
      this.hooks.onRenderSync?.(this.cameras.main, this.ownAnchor, this.playerAnchors);
    }
  }
  pulsePlacedItem(id: string, variant: string): void {
    // A successful request can arrive before the authoritative variant patch.
    this.placedPulse = { id, variant, expires: this.animationElapsed + 1500 };
  }

  pulseTarget(key: string, style: PulseStyle): void {
    const image = this.targetImage(key);
    if (!image?.visible) return;
    const previous = this.pulses.get(key);
    if (previous) this.restorePulse(previous);
    this.pulses.set(key, {
      image, style, start: this.animationElapsed, y: image.y,
      flash: this.motionPreference?.matches ?? false,
    });
  }

  triggerPingDot(anchor: Point): void {
    this.pingDots.push({
      x: Math.round(anchor.x), y: Math.round(anchor.y) - 3,
      start: this.animationElapsed, still: this.motionPreference?.matches ?? false,
    });
    this.updatePingDots();
  }

  setHighlightedTarget(key: string | undefined, showGlow: boolean): void {
    const next = showGlow ? key : undefined;
    if (next === this.highlightKey) return;
    this.highlightKey = next;
    this.drawHighlight();
  }

  private targetImage(key: string): Phaser.GameObjects.Image | undefined {
    if (key.startsWith('zone:')) return this.zoneVisuals.get(key.slice(5))?.image;
    return this.objectVisuals?.sprite(key.slice('variant:'.length));
  }

  private restorePulse(pulse: VisualPulse): void {
    pulse.image.setY(pulse.y);
  }

  private updatePulses(): void {
    for (const [key, pulse] of this.pulses) {
      const { image, flash, style, y } = pulse;
      const duration = flash || style === 'tap' ? 120 : 170;
      const t = (this.animationElapsed - pulse.start) / duration;
      if (t >= 1 || !image.visible) {
        this.restorePulse(pulse);
        this.pulses.delete(key);
      } else if (!flash) {
        image.setY(Math.round(y - Math.sin(t * Math.PI) * (style === 'hop' ? 3 : 2)));
      }
    }
    this.drawHighlight();
  }

  private updatePingDots(): void {
    const graphics = this.pingGraphics;
    if (!graphics || (!this.pingDots.length && !graphics.visible)) return;
    graphics.clear();
    this.pingDots = this.pingDots.filter(dot => {
      const t = (this.animationElapsed - dot.start) / (dot.still ? 140 : 320);
      if (t >= 1) return false;
      const lift = dot.still ? 0 : Math.round(4 * Math.sin(t * Math.PI / 2));
      const alpha = dot.still ? 1 : Math.min(1, (1 - t) * 2);
      const { x } = dot;
      const y = dot.y - lift;
      graphics.fillStyle(0x504457, alpha).fillRect(x - 1, y, 3, 1).fillRect(x, y - 1, 1, 3);
      graphics.fillStyle(0xfff8d2, alpha).fillRect(x, y, 1, 1);
      return true;
    });
    graphics.setVisible(this.pingDots.length > 0);
  }

  private drawHighlight(): void {
    const halo = this.halo;
    if (!halo) return;
    const flash = [...this.pulses.values()].find(pulse => pulse.flash && pulse.image.visible);
    const image = flash?.image ?? (this.highlightKey && this.targetImage(this.highlightKey));
    if (!image || !image.visible) {
      halo.setVisible(false);
      return;
    }
    const x = Math.round(image.x - image.displayWidth / 2) - 1;
    const y = Math.round(image.y - image.displayHeight) - 1;
    const w = Math.round(image.displayWidth) + 2;
    const h = Math.round(image.displayHeight) + 2;
    const strength = flash ? 1 - (this.animationElapsed - flash.start) / 120 : 1;
    halo.clear().setDepth(image.depth - 0.01).setVisible(true);
    halo.lineStyle(1, 0xfff8d2, 0.85 * strength).strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  }

  private canUsePointer(): boolean {
    return this.hooks.connected() && this.room.connection.isOpen && (this.hooks.canUsePointer?.() ?? this.readKeyboardGate());
  }

  private syncPointerHover(): void {
    const canvas = this.game.canvas;
    const rect = this.pointer && canvas.getBoundingClientRect();
    let hit: TargetCandidate | undefined;
    if (this.pointer && rect && rect.width > 0 && rect.height > 0 && this.canUsePointer()) {
      const camera = this.cameras.main;
      const point = camera.getWorldPoint(
        (this.pointer.x - rect.left) * camera.width / rect.width,
        (this.pointer.y - rect.top) * camera.height / rect.height,
      );
      hit = this.hitTarget(point);
    }
    if (hit === this.hover) return;
    this.hover = hit;
    canvas.style.cursor = hit ? 'pointer' : '';
    this.hooks.onTargetHover?.(hit);
  }

  private hitTarget(point: Point): TargetCandidate | undefined {
    let zoneHit: TargetCandidate | undefined;
    let variantHit: TargetCandidate | undefined;
    let areaHit: TargetCandidate | undefined;
    let seatHit: TargetCandidate | undefined;
    let zoneDepth = -Infinity;
    let variantDepth = -Infinity;
    for (const target of this.targets) {
      if (this.hooks.canTarget && !this.hooks.canTarget(target)) continue;
      if (target.kind === 'seat' && !seatHit && contains(target.tile, point.x, point.y)) seatHit = target;
      if (target.kind === 'zone' && contains(target.zone, point.x, point.y) &&
          (!areaHit || target.tier < areaHit.tier || (target.tier === areaHit.tier && target.key < areaHit.key))) areaHit = target;
      const image = target.visualKey && this.targetImage(target.visualKey);
      if (!image || !image.visible || !image.getBounds().contains(point.x, point.y)) continue;
      if (target.kind === 'zone' && image.depth > zoneDepth) {
        zoneHit = target;
        zoneDepth = image.depth;
      } else if (target.kind === 'seat' && image.depth > variantDepth) {
        variantHit = target;
        variantDepth = image.depth;
      }
    }
    return zoneHit ?? variantHit ?? seatHit ?? areaHit;
  }

  private readKeyboardGate(): boolean {
    return this.hooks.canReceiveKeyboardInput
      ? this.hooks.canReceiveKeyboardInput()
      : this.defaultCanReceiveKeyboardInput();
  }
  private defaultCanReceiveKeyboardInput(): boolean {
    const focused = document.activeElement;
    const typing = focused instanceof HTMLElement &&
      (['INPUT', 'TEXTAREA', 'SELECT'].includes(focused.tagName) || focused.isContentEditable) &&
      !(focused instanceof HTMLInputElement && focused.type === 'checkbox');
    return document.body.classList.contains('map-open') && !document.hidden && document.hasFocus() && !typing;
  }
  private zoneVisualFrame(tileset: Phaser.Tilemaps.Tileset, gid: number) {
    const coordinates = tileset.getTileTextureCoordinates(gid);
    if (!tileset.image || !coordinates || !('x' in coordinates) || !('y' in coordinates)
      || typeof coordinates.x !== 'number' || typeof coordinates.y !== 'number')
      throw new Error(`Unable to render zone visual tile: ${gid}`);
    const texture = this.textures.get(tileset.image.key);
    const name = `zone-visual:${tileset.firstgid}:${gid}`;
    if (!texture.has(name)) texture.add(name, 0, coordinates.x, coordinates.y, tileset.tileWidth, tileset.tileHeight);
    return { texture: texture.key, name };
  }
  private syncPrivateAreaMask(camera: Phaser.Cameras.Scene2D.Camera = this.cameras.main) {
    const area = this.activePrivateArea;
    if (!area) return;
    if (this.privateAreaMask && !this.privateAreaMask.visible && this.privateAreaMaskTarget === 0) return;
    const vw = Math.max(1, Math.ceil(camera.width));
    const vh = Math.max(1, Math.ceil(camera.height));
    if (!this.privateAreaMaskCanvas) {
      this.privateAreaMaskCanvas = this.textures.createCanvas(this.privateAreaMaskTexture, vw, vh) ?? undefined;
    } else if (this.privateAreaMaskCanvas.width !== vw || this.privateAreaMaskCanvas.height !== vh) {
      this.privateAreaMaskCanvas.setSize(vw, vh);
      this.privateAreaMask?.setSizeToFrame();
    }
    const texture = this.privateAreaMaskCanvas;
    if (!texture) {
      this.privateAreaMaskTarget = 0;
      this.activePrivateArea = undefined;
      return;
    }
    const mask = this.privateAreaMask ??= this.add.image(0, 0, this.privateAreaMaskTexture)
      .setName('private-area-mask')
      .setScrollFactor(0)
      .setDepth(Number.MAX_SAFE_INTEGER)
      .setAlpha(0);
    // Align mask image to integer position so Canvas roundPixels never drifts, and set displayOrigin so
    // texture (0, 0) maps to viewport (0, 0) under scrollFactor(0) + scale(1 / zoom) in WebGL & Canvas.
    const originX = camera.width * camera.originX;
    const originY = camera.height * camera.originY;
    const posX = Math.floor(originX);
    const posY = Math.floor(originY);
    const screenOriginX = originX - camera.zoomX * (originX - posX);
    const screenOriginY = originY - camera.zoomY * (originY - posY);
    mask.setPosition(posX, posY)
      .setDisplayOrigin(Math.round(screenOriginX), Math.round(screenOriginY))
      .setScale(1 / camera.zoomX, 1 / camera.zoomY);

    const key = `${area.id}:${vw}:${vh}:${camera.scrollX}:${camera.scrollY}:${camera.zoomX}:${camera.zoomY}:${camera.originX}:${camera.originY}`;
    if (key === this.privateAreaMaskKey) return;
    this.privateAreaMaskKey = key;

    const context = texture.getContext();
    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, vw, vh);
    context.fillStyle = 'rgba(0, 0, 0, 0.48)';
    context.beginPath();
    context.rect(0, 0, vw, vh);
    // Exact Camera.preRender() world-to-viewport transform: applyITRS(originX, originY, 0, zoom) * translate(-scroll - origin).
    context.translate(originX, originY);
    context.scale(camera.zoomX, camera.zoomY);
    context.translate(-camera.scrollX - originX, -camera.scrollY - originY);
    if (area.polygon) {
      context.moveTo(area.polygon[0]!.x, area.polygon[0]!.y);
      for (const point of area.polygon.slice(1)) context.lineTo(point.x, point.y);
      context.closePath();
    } else {
      context.rect(area.x, area.y, area.width, area.height);
    }
    context.fill('evenodd');
    context.restore();
    texture.refresh();
  }
  private updatePrivateAreaMask(privateAreaId: string, delta: number) {
    if (privateAreaId !== this.displayedPrivateArea) {
      this.displayedPrivateArea = privateAreaId;
      const area = privateAreaId ? this.mapEntry.world.zones.find(zone => zone.kind === 'privateArea' && zone.id === privateAreaId) : undefined;
      if (!area) {
        this.privateAreaMaskTarget = 0;
      } else {
        this.activePrivateArea = area;
        this.privateAreaMaskTarget = 1;
        this.privateAreaMaskKey = '';
        this.syncPrivateAreaMask(this.cameras.main);
        this.privateAreaMask?.setVisible(true);
      }
    }
    const mask = this.privateAreaMask;
    if (!mask) return;
    if (mask.visible || this.privateAreaMaskTarget > 0) this.syncPrivateAreaMask(this.cameras.main);
    if (mask.alpha === this.privateAreaMaskTarget) {
      if (mask.alpha === 0 && mask.visible) {
        mask.setVisible(false);
        this.activePrivateArea = undefined;
        this.privateAreaMaskKey = '';
      }
      return;
    }
    const distance = this.privateAreaMaskTarget - mask.alpha;
    const step = delta / 240;
    const alpha = Math.abs(distance) <= step ? this.privateAreaMaskTarget : mask.alpha + Math.sign(distance) * step;
    mask.setAlpha(alpha);
    if (alpha === 0) {
      mask.setVisible(false);
      this.activePrivateArea = undefined;
      this.privateAreaMaskKey = '';
    }
  }
}
