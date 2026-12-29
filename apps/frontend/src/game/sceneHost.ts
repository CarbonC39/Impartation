import Phaser from 'phaser';
import type { Room } from '@colyseus/sdk';
import type { RegisteredMap, SpaceProtocol } from '@impartation/shared';
import { z } from 'zod';
import { SpaceScene, type SceneHooks } from '../SpaceScene';
import { getThemeColors } from '../theme';

const MAP_FETCH_TIMEOUT_MS = 12_000;

const renderMapSchema = z.object({
  tilewidth: z.number().positive(),
  tileheight: z.number().positive(),
  tilesets: z.array(z.object({ name: z.string(), image: z.string().optional() }).passthrough()).default([]),
}).passthrough();

export type RenderMapPayload = z.infer<typeof renderMapSchema>;

export type SceneLoadOptions = {
  entry: RegisteredMap;
  room: Room<SpaceProtocol>;
  isCurrentRoom: () => boolean;
  hooks: SceneHooks;
  onMapData?: (tilewidth: number, tileheight: number) => void;
  onMapChanged?: () => void;
  onSceneReady?: (scene: SpaceScene) => void;
};

export class SceneHost {
  private game?: Phaser.Game;
  private scene?: SpaceScene;
  private gameDestruction: Promise<void> = Promise.resolve();
  private renderGeneration = 0;
  private renderedMap = '';
  private renderingMap = '';

  constructor(private readonly parent: string | HTMLElement = 'game') {}

  get currentMapId(): string {
    return this.renderedMap;
  }

  get renderingMapId(): string {
    return this.renderingMap;
  }

  get isRendering(): boolean {
    return Boolean(this.renderingMap);
  }

  get activeScene(): SpaceScene | undefined {
    return this.scene;
  }

  getCamera(): Phaser.Cameras.Scene2D.Camera | undefined {
    return this.scene?.getCamera();
  }

  getCanvas(): HTMLCanvasElement | undefined {
    return this.scene?.getCanvas();
  }

  showBubble(sessionId: string, text: string): void {
    this.scene?.showBubble(sessionId, text);
  }

  clearBubble(sessionId: string): void {
    this.scene?.clearBubble(sessionId);
  }

  refreshCameraZoom(): void {
    this.scene?.refreshCameraZoom();
  }

  stopInput(): void {
    this.scene?.stopInput();
  }

  clear(): Promise<void> {
    this.renderGeneration++;
    this.renderedMap = '';
    this.renderingMap = '';
    return this.destroyScene();
  }

  async loadMap(options: SceneLoadOptions): Promise<boolean> {
    const { entry, room, isCurrentRoom, hooks, onMapData, onMapChanged, onSceneReady } = options;
    const generation = ++this.renderGeneration;
    if (this.renderedMap && this.renderedMap !== entry.id) onMapChanged?.();
    this.renderingMap = entry.id;
    const isCurrent = () => generation === this.renderGeneration && isCurrentRoom();
    try {
      const response = await fetch(entry.url, { signal: AbortSignal.timeout(MAP_FETCH_TIMEOUT_MS) });
      if (!response.ok) throw new Error('地图加载失败');
      const renderMap: RenderMapPayload = renderMapSchema.parse(await response.json());
      if (!isCurrent()) return false;
      onMapData?.(renderMap.tilewidth, renderMap.tileheight);
      await this.destroyScene();
      if (!isCurrent()) return false;
      const guardedHooks: SceneHooks = {
        ...hooks,
        connected: () => isCurrent() && hooks.connected(),
        zoneChanged: id => { if (isCurrent()) hooks.zoneChanged(id); },
        activate: () => { if (isCurrent()) hooks.activate(); },
        onTargetClick: target => { if (isCurrent()) hooks.onTargetClick?.(target); },
        onLoadProgress: progress => { if (isCurrent()) hooks.onLoadProgress?.(progress); },
        onSceneCreated: () => { if (isCurrent()) hooks.onSceneCreated?.(); },
        ...(hooks.onRenderSync ? {
          onRenderSync: (camera, ownAnchor, playerAnchors) => {
            if (isCurrent()) hooks.onRenderSync?.(camera, ownAnchor, playerAnchors);
          },
        } : {}),
      };
      const scene = new SpaceScene(room, entry, renderMap, guardedHooks);
      const game = new Phaser.Game({
        type: Phaser.AUTO,
        parent: this.parent,
        width: entry.world.width,
        height: entry.world.height,
        backgroundColor: getThemeColors().mapBg,
        pixelArt: true,
        scale: { mode: Phaser.Scale.RESIZE },
        scene,
      });
      this.scene = scene;
      this.game = game;
      this.renderedMap = entry.id;
      this.renderingMap = '';
      onSceneReady?.(scene);
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      throw error;
    } finally {
      if (generation === this.renderGeneration) this.renderingMap = '';
    }
  }

  /** Phaser destroys on the next frame; serialize replacement against that lifecycle. */
  private destroyScene(): Promise<void> {
    const previous = this.game;
    this.game = undefined;
    this.scene = undefined;
    if (previous) {
      // Remove the old canvas immediately, including during leave/rejoin on the same page.
      previous.canvas?.remove();
      const destroyed = new Promise<void>(resolve => {
        previous.events.once(Phaser.Core.Events.DESTROY, resolve);
      });
      previous.destroy(true);
      this.gameDestruction = Promise.all([this.gameDestruction, destroyed]).then(() => {});
    }
    return this.gameDestruction;
  }
}
