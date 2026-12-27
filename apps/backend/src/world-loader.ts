import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import {
  attachmentSource,
  mapRegistrySchema,
  parseWorldMap,
  validateWorldRegistry,
  type InteractionDefinition,
  type InteractionRegistry,
  type WorldRegistry,
} from '@impartation/shared';
import { normalizeTiledMap, normalizeTiledTileset, resolveTiledProject } from './tiled-normalizer.js';
import {
  WORLD_AUDIO_EXTENSIONS,
  WORLD_IMAGE_EXTENSIONS,
  WORLD_TILED_DATA_EXTENSIONS,
  assertSafeWorldFile,
  resolveSafeWorldPath,
  resolveWorldRoot,
} from './world-assets.js';

export const MAX_WORLD_ASSETS = 2000;
export const MAX_MAP_PIXEL_SIZE = 8192;

export interface LoadWorldRegistryOptions {
  worldRoot?: string;
}

const jsonObject = z.record(z.string(), z.unknown());
const tilesetReference = z.object({ firstgid: z.number().int().positive(), source: z.string().optional() }).passthrough();
const tilesetImages = z.object({
  image: z.string().optional(), tiles: z.array(z.object({ image: z.string().optional() }).passthrough()).optional(),
}).passthrough();

/** Resolve render assets independently of authoritative geometry validation. */
export function loadWorldRegistry(
  path: string,
  definitions?: InteractionRegistry<InteractionDefinition>,
  options?: LoadWorldRegistryOptions,
) {
  const resolvedPath = resolve(path);
  const worldRoot = resolveWorldRoot(options?.worldRoot ?? dirname(resolvedPath));
  const registryFile = assertSafeWorldFile(worldRoot, resolvedPath, {
    kind: 'world registry',
    allowedExtensions: WORLD_TILED_DATA_EXTENSIONS,
  });
  const input = mapRegistrySchema.parse(JSON.parse(readFileSync(registryFile, 'utf8')));
  const projectPath = resolveTiledProject(registryFile, input.project, worldRoot);
  const renderMaps = new Map<string, Record<string, unknown>>();
  const assets = new Map<string, string>();
  const covers = new Map<string, string>();
  const bgms = new Map<string, string>();
  let totalAssets = 0;

  const spaces = input.spaces.map(space => {
    if (space.cover.startsWith('/') || /^https?:\/\//i.test(space.cover)) {
      return space;
    }
    if (totalAssets >= MAX_WORLD_ASSETS) {
      throw new Error(`World exceeds maximum asset limit of ${MAX_WORLD_ASSETS}`);
    }
    const coverPath = resolveSafeWorldPath(worldRoot, worldRoot, space.cover, {
      kind: `space cover for "${space.id}"`,
      allowedExtensions: WORLD_IMAGE_EXTENSIONS,
    });
    covers.set(space.id, coverPath);
    totalAssets += 1;
    return { ...space, cover: `/api/world/covers/${encodeURIComponent(space.id)}` };
  });

  const registry: WorldRegistry = { spaces, maps: input.maps.map(entry => {
    const file = resolveSafeWorldPath(worldRoot, dirname(registryFile), entry.file, {
      kind: `map "${entry.id}"`,
      allowedExtensions: WORLD_TILED_DATA_EXTENSIONS,
    });
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const render = normalizeTiledMap(raw, file, projectPath, worldRoot);
    const base = `/api/maps/${encodeURIComponent(entry.id)}`;
    let assetIndex = 0;
    const asset = (value: string, directory: string, kind: string) => {
      if (totalAssets >= MAX_WORLD_ASSETS) {
        throw new Error(`World exceeds maximum asset limit of ${MAX_WORLD_ASSETS}`);
      }
      const resolvedAsset = resolveSafeWorldPath(worldRoot, directory, value, {
        kind,
        allowedExtensions: WORLD_IMAGE_EXTENSIONS,
      });
      const key = `${entry.id}/${assetIndex++}`;
      assets.set(key, resolvedAsset);
      totalAssets += 1;
      return `${base}/assets/${key.slice(key.lastIndexOf('/') + 1)}`;
    };
    const references = z.array(tilesetReference).parse(render.tilesets ?? []);
    render.tilesets = references.map(reference => {
      const sourceFile = reference.source
        ? resolveSafeWorldPath(worldRoot, dirname(file), reference.source, {
            kind: `Tiled tileset`,
            allowedExtensions: WORLD_TILED_DATA_EXTENSIONS,
          })
        : file;
      const rawTileset: unknown = reference.source ? JSON.parse(readFileSync(sourceFile, 'utf8')) : reference;
      const data = tilesetImages.parse(normalizeTiledTileset(rawTileset, sourceFile, projectPath, worldRoot));
      delete data.source;
      if (data.image !== undefined) data.image = asset(data.image, dirname(sourceFile), `tileset image in map "${entry.id}"`);
      if (data.tiles) data.tiles = data.tiles.map(tile => tile.image !== undefined
        ? { ...tile, image: asset(tile.image, dirname(sourceFile), `tile image in map "${entry.id}"`) }
        : tile);
      return { ...data, firstgid: reference.firstgid };
    });
    // External JSON tilesets must be expanded before resolving authored local variant tile IDs.
    const world = parseWorldMap(render, definitions);
    if (world.width > MAX_MAP_PIXEL_SIZE || world.height > MAX_MAP_PIXEL_SIZE) {
      throw new Error(
        `Map "${entry.id}" pixel dimensions (${world.width}x${world.height}px) exceed maximum allowed size of ${MAX_MAP_PIXEL_SIZE}px`,
      );
    }
    if (world.variantTargets.length || world.zones.some(zone => zone.kind === 'attachment' && attachmentSource(zone).visualGid !== undefined)) {
      const atlases = z.array(z.object({
        firstgid: z.number().int().positive(), tilecount: z.number().int().positive().optional(),
        tilewidth: z.number().int().positive().optional(), tileheight: z.number().int().positive().optional(),
        image: z.string().optional(), objectalignment: z.string().optional(),
      })).parse(render.tilesets);
      for (const target of world.variantTargets) for (const gid of [target.gid, ...Object.values(target.variants)]) {
        if (gid === 0) continue;
        const atlas = atlases.filter(set => set.firstgid <= gid).sort((a, b) => b.firstgid - a.firstgid)[0];
        if (!atlas?.image || !atlas.tilecount || !atlas.tilewidth || !atlas.tileheight || gid >= atlas.firstgid + atlas.tilecount ||
          (atlas.objectalignment !== undefined && !['unspecified', 'bottomleft'].includes(atlas.objectalignment)))
          throw new Error(`Variant target ${target.id} requires an atlas tile GID with bottom-left alignment: ${gid}`);
      }
      for (const zone of world.zones.filter(zone => zone.kind === 'attachment')) {
        const source = attachmentSource(zone);
        const gid = source.visualGid;
        if (gid === undefined) continue;
        const atlas = atlases.filter(set => set.firstgid <= gid).sort((a, b) => b.firstgid - a.firstgid)[0];
        if (!atlas?.image || !atlas.tilecount || !atlas.tilewidth || !atlas.tileheight || gid >= atlas.firstgid + atlas.tilecount ||
          (source.visualObjectId !== undefined &&
            atlas.objectalignment !== undefined && !['unspecified', 'bottomleft'].includes(atlas.objectalignment)))
          throw new Error(`Attachment source ${zone.id} requires an atlas tile GID: ${gid}`);
      }
    }
    // Image layers can appear anywhere, including groups. Other Tiled metadata is retained.
    const rewriteLayers = (layers: unknown[]): unknown[] => layers.map(value => {
      const layer = jsonObject.parse(value);
      if (typeof layer.image === 'string') layer.image = asset(layer.image, dirname(file), `image layer in map "${entry.id}"`);
      if (Array.isArray(layer.layers)) layer.layers = rewriteLayers(layer.layers);
      return layer;
    });
    if (Array.isArray(render.layers)) render.layers = rewriteLayers(render.layers);
    renderMaps.set(entry.id, render);
    const map = { id: entry.id, defaultSpawn: entry.defaultSpawn, url: `${base}/map.json`, world };
    if (entry.bgm === undefined) return map;

    if (totalAssets >= MAX_WORLD_ASSETS) {
      throw new Error(`World exceeds maximum asset limit of ${MAX_WORLD_ASSETS}`);
    }
    const bgm = resolveSafeWorldPath(worldRoot, worldRoot, entry.bgm, {
      kind: `map BGM for "${entry.id}"`,
      allowedExtensions: WORLD_AUDIO_EXTENSIONS,
    });
    bgms.set(entry.id, bgm);
    totalAssets += 1;
    return { ...map, bgmUrl: `${base}/bgm`, ...(entry.bgmVolume === undefined ? {} : { bgmVolume: entry.bgmVolume }) };
  }) };
  return {
    registry: validateWorldRegistry(registry), renderMaps, assets, covers, bgms, worldRoot,
    includeDefaultEmotes: input.emotes?.includeDefault ?? true,
  };
}
