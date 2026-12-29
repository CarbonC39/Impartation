import Phaser from 'phaser';
import type { MapObjectState, WorldMap } from '@impartation/shared';

/** Object sprites are keyed by authored IDs. No interaction depends on tile indices. */
export class WorldObjectVisuals {
  private sprites = new Map<string, Phaser.GameObjects.Image>();
  constructor(private scene: Phaser.Scene, private world: WorldMap, private tilesets: Phaser.Tilemaps.Tileset[]) {}

  sprite(id: string): Phaser.GameObjects.Image | undefined { return this.sprites.get(id); }

  update(state: MapObjectState | undefined, elapsed = 0) {
    for (const target of this.world.variantTargets) {
      const object = state?.objects.get(target.id);
      const variant = object?.variant;
      const baseGid = object?.variantCleared ? 0 : variant ? target.variants[variant] ?? target.gid : target.gid;
      const existing = this.sprites.get(target.id);
      if (baseGid === 0) {
        existing?.setVisible(false);
        continue;
      }
      const tileset = this.tilesets.find(set => baseGid >= set.firstgid && baseGid < set.firstgid + set.total);
      const gid = tileset?.getAnimatedTileId(baseGid, elapsed) ?? baseGid;
      const coordinates = tileset?.getTileTextureCoordinates(gid);
      if (!tileset?.image || !coordinates || !('x' in coordinates) || !('y' in coordinates) ||
        typeof coordinates.x !== 'number' || typeof coordinates.y !== 'number') {
        existing?.setVisible(false);
        continue;
      }
      const texture = this.scene.textures.get(tileset.image.key);
      const frame = `world-variant-${gid}`;
      if (!texture.has(frame)) texture.add(frame, 0, coordinates.x, coordinates.y, tileset.tileWidth, tileset.tileHeight);
      let sprite = existing;
      if (!sprite) {
        sprite = this.scene.add.image(target.x + target.width / 2, target.y + target.height, texture.key, frame)
          .setOrigin(0.5, 1).setDisplaySize(target.width, target.height).setDepth(target.y + target.height + 0.5);
        this.sprites.set(target.id, sprite);
      }
      if (sprite.texture.key !== texture.key || sprite.frame.name !== frame) {
        sprite.setTexture(texture.key, frame);
        sprite.setDisplaySize(target.width, target.height);
      }
      sprite.setVisible(true);
    }
  }

  destroy() {
    for (const sprite of this.sprites.values()) sprite.destroy();
    this.sprites.clear();
  }
}
