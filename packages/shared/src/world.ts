import { z } from 'zod';
import { InteractionRegistry } from './interactions.js';
import type { MovementInput } from './index.js';
import { actionNameSchema, characterActionSchema, facingSchema, isCharacterAction, type Facing } from './character.js';
import { attachmentSourcePropertiesSchema } from './attachments.js';
import { contains, polygonArea, overlapArea, areasOverlap, type Point, type Rect, type Area } from './geometry.js';
export { contains, polygonArea, overlapArea, areasOverlap } from './geometry.js';
export type { Point, Rect, Area } from './geometry.js';

export const TILE_SIZE = 16;
export const MIN_TILE_SIZE = 8;
export const MAX_TILE_SIZE = 64;
export const PLAYER_SPEED_TILES = 150 / TILE_SIZE;
export const PLAYER_FOOTPRINT_TILES = { width: 0.75, height: 0.5 } as const;
/** Scale physics parameters linearly with tileSize so movement and footprint keep constant tile proportions. */
export function physicsFor(tileSize: number) {
  return {
    speed: tileSize * PLAYER_SPEED_TILES,
    footprint: {
      width: tileSize * PLAYER_FOOTPRINT_TILES.width,
      height: tileSize * PLAYER_FOOTPRINT_TILES.height,
    },
    alignmentStep: tileSize * 0.25,
  };
}
// Ground footprint ends at the foot anchor; sprite dimensions never affect physics.
export const PLAYER_FOOTPRINT = physicsFor(TILE_SIZE).footprint;
export const PLAYER_SPEED = physicsFor(TILE_SIZE).speed;
export const TICK_MS = 50;
export type TypedProperty = { type: string; propertytype?: string; value: unknown };
export type ZoneVisual = Rect & { gid: number };
export type Zone = Area & {
  id: string; kind: string; resourceId: string;
  properties: Record<string, unknown>;
  typedProperties?: Record<string, TypedProperty>;
  visual?: ZoneVisual;
};
export type ActionObject = Point & {
  id: string; kind: 'action'; action: string; facing?: Facing;
  offsetX: number; offsetY: number; linkedObjectId?: string;
};
export const variantNameSchema = z.string().trim().min(1).max(32).regex(/^[a-z][a-z0-9_-]*$/);
const tiledIdSchema = z.number().int().positive();
const gidSchema = z.number().int().nonnegative().max(0x0fffffff);
export const variantSelectorPropertiesSchema = z.object({
  action: characterActionSchema, facing: facingSchema.optional(),
  offsetX: z.number().finite().default(0), offsetY: z.number().finite().default(0),
  targetObjectId: tiledIdSchema,
  variants: z.string().transform(value => value.split(',').map(part => part.trim()))
    .pipe(z.array(variantNameSchema).min(1).max(16).refine(values => new Set(values).size === values.length, 'Variants must be unique')),
});
export type VariantSelector = Point & {
  id: string; kind: 'variantSelector'; name: string; action: string; facing?: Facing;
  offsetX: number; offsetY: number; targetObjectId: string; variants: string[];
};
export type VariantTarget = Rect & { id: string; gid: number; variants: Record<string, number> };
export type ActionAnchor = ActionObject | VariantSelector;
export type WorldMap = {
  width: number; height: number; tileSize: number;
  spawns: Record<string, Point>;
  collisions: Area[]; zones: Zone[];
  actions: ActionObject[]; selectors: VariantSelector[]; variantTargets: VariantTarget[];
};

// Only project semantic objects are constrained. Decorative objects stay opaque.
const objectSchema = z.object({
  id: z.number().int().positive().optional(), name: z.string().default(''), x: z.number().finite(), y: z.number().finite(),
  width: z.number().finite().nonnegative().default(0), height: z.number().finite().nonnegative().default(0),
  type: z.string().default(''), class: z.string().optional(), rotation: z.literal(0).default(0),
  point: z.boolean().optional(),
  polygon: z.array(z.object({ x: z.number().finite(), y: z.number().finite() })).min(3).max(1024).optional(),
  properties: z.array(z.object({ name: z.string(), value: z.unknown() })).default([]),
  typedProperties: z.record(z.string(), z.object({ type: z.string(), propertytype: z.string().optional(), value: z.unknown() })).optional(),
}).passthrough().superRefine((obj, ctx) => {
  for (const key of ['ellipse', 'polyline', 'gid', 'template', 'capsule', 'text']) {
    if (obj[key] !== undefined && obj[key] !== false) ctx.addIssue({ code: 'custom', message: `Project semantic object requires a point, axis-aligned rectangle or simple polygon: ${key}` });
  }
});
const layerSchema = z.object({
  name: z.string().default(''), type: z.string(),
  offsetx: z.number().finite().default(0), offsety: z.number().finite().default(0),
  x: z.number().finite().default(0), y: z.number().finite().default(0),
  layers: z.array(z.unknown()).optional(), objects: z.array(z.unknown()).optional(),
}).passthrough();
const tiledSemanticsSchema = z.object({
  orientation: z.literal('orthogonal'), infinite: z.literal(false),
  width: z.number().int().positive(), height: z.number().int().positive(),
  tilewidth: z.number().int().min(MIN_TILE_SIZE).max(MAX_TILE_SIZE),
  tileheight: z.number().int().min(MIN_TILE_SIZE).max(MAX_TILE_SIZE),
  layers: z.array(z.unknown()),
}).passthrough().refine(m => m.tilewidth === m.tileheight, 'Map tiles must be square (tilewidth === tileheight)');
const identifier = z.string().trim().min(1).max(128);
const actionPropertiesSchema = z.object({
  action: actionNameSchema, facing: facingSchema.optional(),
  offsetX: z.number().finite().default(0), offsetY: z.number().finite().default(0),
  linkedObjectId: z.union([identifier, z.number().int().nonnegative().transform(value => value === 0 ? undefined : String(value))]).optional(),
});
export type InteractionDefinition = { validate(zone: Zone): void };
export const portalPropertiesSchema = z.object({ targetMap: identifier, targetSpawn: identifier });
export const POMODORO_DURATIONS = { focus: 25 * 60_000, break: 5 * 60_000 } as const;
export const pomodoroPropertiesSchema = z.strictObject({
  visualObjectId: tiledIdSchema.optional(),
  resourceId: identifier.optional(),
  focusMinutes: z.number().int().min(1).max(180).optional(),
  breakMinutes: z.number().int().min(1).max(180).optional(),
});
export function pomodoroDurationsFor(zone?: Pick<Zone, 'properties'>): { focus: number; break: number } {
  const { focusMinutes, breakMinutes } = pomodoroPropertiesSchema.parse(zone?.properties ?? {});
  return {
    focus: focusMinutes === undefined ? POMODORO_DURATIONS.focus : focusMinutes * 60_000,
    break: breakMinutes === undefined ? POMODORO_DURATIONS.break : breakMinutes * 60_000,
  };
}

/** The first authored value per mode wins in Space map order, then Tiled object order. */
export function pomodoroDurationsByResource(worlds: readonly WorldMap[]) {
  const properties = new Map<string, z.infer<typeof pomodoroPropertiesSchema>>();
  for (const world of worlds) for (const zone of world.zones) {
    if (zone.kind !== 'pomodoro') continue;
    const authored = pomodoroPropertiesSchema.parse(zone.properties);
    const existing = properties.get(zone.resourceId);
    properties.set(zone.resourceId, {
      focusMinutes: existing?.focusMinutes ?? authored.focusMinutes,
      breakMinutes: existing?.breakMinutes ?? authored.breakMinutes,
    });
  }
  return new Map([...properties].map(([id, values]) => [id, pomodoroDurationsFor({ properties: values })]));
}

export function createBaseInteractionDefinitions(): InteractionRegistry<InteractionDefinition> {
  const definitions = new InteractionRegistry<InteractionDefinition>();
  definitions.register('board', { validate: zone => { identifier.parse(zone.resourceId); } });
  definitions.register('pomodoro', { validate: zone => {
    identifier.parse(zone.resourceId);
    pomodoroPropertiesSchema.parse(zone.properties);
  } });
  definitions.register('wardrobe', { validate: zone => { z.object({}).parse(zone.properties); } });
  definitions.register('privateArea', { validate: zone => { z.object({}).parse(zone.properties); } });
  definitions.register('privateAreaControl', { validate: zone => {
    tiledIdSchema.optional().parse(zone.properties.areaObjectId);
  } });
  definitions.register('Portal', { validate: zone => { portalPropertiesSchema.parse(zone.properties); } });
  definitions.register('attachment', { validate: zone => { attachmentSourcePropertiesSchema.parse(zone.properties); } });
  return definitions;
}
export const interactionDefinitions = createBaseInteractionDefinitions();
interactionDefinitions.register('web', { validate: zone => { identifier.parse(zone.resourceId); } });

/** Extract authoritative semantics without imposing renderer-specific Tiled restrictions. */
export function parseWorldMap(raw: unknown, definitions = interactionDefinitions): WorldMap {
  const map = tiledSemanticsSchema.parse(raw);
  const tileSize = map.tilewidth;
  const authoredObjects = new Map<number, Record<string, unknown>>();
  const duplicateObjectIds = new Set<number>();
  const interactionObjectIds = new Set<number>();
  const semanticLayers = new Map<string, { objects: unknown[]; x: number; y: number }>();
  const visit = (rawLayers: unknown[], parent: Point) => {
    for (const rawLayer of rawLayers) {
      const layer = layerSchema.parse(rawLayer);
      const position = { x: parent.x + layer.offsetx + layer.x * (layer.type === 'tilelayer' ? tileSize : 1),
        y: parent.y + layer.offsety + layer.y * (layer.type === 'tilelayer' ? tileSize : 1) };
      if (layer.type === 'objectgroup') for (const value of layer.objects ?? []) {
        const parsedObject = z.record(z.string(), z.unknown()).safeParse(value);
        if (!parsedObject.success) continue;
        const object = parsedObject.data;
        if (typeof object.id === 'number') {
          if (layer.name === 'interactions') interactionObjectIds.add(object.id);
          if (authoredObjects.has(object.id)) duplicateObjectIds.add(object.id);
          if (typeof object.x !== 'number' || !Number.isFinite(object.x) ||
              typeof object.y !== 'number' || !Number.isFinite(object.y)) {
            throw new Error(`Tiled object ${object.id} requires finite numeric x and y coordinates`);
          }
          authoredObjects.set(object.id, { ...object, x: object.x + position.x, y: object.y + position.y });
        }
      }
      if (layer.type === 'group') visit(layer.layers ?? [], position);
      if (['spawns', 'collisions', 'interactions'].includes(layer.name)) {
        if (layer.type !== 'objectgroup' || semanticLayers.has(layer.name)) throw new Error(`Expected one semantic object layer: ${layer.name}`);
        semanticLayers.set(layer.name, { objects: layer.objects ?? [], ...position });
      }
    }
  };
  visit(map.layers, { x: 0, y: 0 });
  const objects = (name: string) => {
    const layer = semanticLayers.get(name);
    if (!layer) throw new Error(`Missing Tiled object layer: ${name}`);
    return layer.objects.map(rawObject => {
      const obj = objectSchema.parse(rawObject);
      return { ...obj, x: obj.x + layer.x, y: obj.y + layer.y };
    });
  };
  const spawns: Record<string, Point> = Object.create(null) as Record<string, Point>;
  for (const obj of objects('spawns')) {
    const name = identifier.parse(obj.name);
    if (!obj.point || obj.polygon || obj.width || obj.height || Object.hasOwn(spawns, name)) throw new Error('Spawns must be uniquely named points');
    spawns[name] = { x: obj.x, y: obj.y };
  }
  if (!Object.keys(spawns).length) throw new Error('At least one named spawn is required');
  const geometry = (obj: ReturnType<typeof objectSchema.parse>): Area => obj.polygon
    ? polygonArea(obj.polygon.map(p => ({ x: obj.x + p.x, y: obj.y + p.y })))
    : { x: obj.x, y: obj.y, width: obj.width, height: obj.height };
  const collisions = objects('collisions').map(obj => {
    if (obj.point) throw new Error('Collision must be a rectangle or polygon');
    return geometry(obj);
  });
  const ids = new Set<string>();
  const zones: Zone[] = [];
  const actions: ActionObject[] = [];
  const selectors: VariantSelector[] = [];
  const variantTargets: VariantTarget[] = [];
  for (const obj of objects('interactions')) {
    let id = identifier.parse(obj.name);
    const kind = identifier.parse(obj.class || obj.type);
    if (['variantSelector', 'privateArea', 'wardrobe'].includes(kind)) {
      id = String(tiledIdSchema.parse(obj.id));
      if (duplicateObjectIds.has(Number(id))) throw new Error('Duplicate Tiled object ID');
    }
    if (ids.has(id)) throw new Error('Interactions must have unique authored IDs');
    ids.add(id);
    const properties = Object.fromEntries(obj.properties.map(prop => [prop.name, prop.value]));
    if (new Set(obj.properties.map(prop => prop.name)).size !== obj.properties.length) throw new Error('Duplicate semantic property');
    if (kind === 'variantSelector') {
      if (!obj.point || obj.polygon || obj.width || obj.height) throw new Error('Variant selectors must be points');
      const config = variantSelectorPropertiesSchema.parse(properties);
      selectors.push({ id, kind, name: obj.name, x: obj.x, y: obj.y, ...config, targetObjectId: String(config.targetObjectId) });
      continue;
    }
    if (kind === 'action') {
      if (!obj.point || obj.polygon || obj.width || obj.height) throw new Error('Action anchors must be named points');
      const actionProperties = actionPropertiesSchema.parse(properties);
      actions.push({ id, kind: 'action', x: obj.x, y: obj.y, ...actionProperties });
      continue;
    }
    if (obj.point) throw new Error('Zone interactions must be rectangles or polygons');
    const zone: Zone = { id, kind, resourceId: typeof properties.resourceId === 'string' ? properties.resourceId.trim() : '',
      properties, ...geometry(obj), ...(obj.typedProperties ? { typedProperties: obj.typedProperties } : {}) };
    definitions.get(kind)?.validate(zone);
    zones.push(zone);
  }
  // One selector owns one target: independent seats need independent target objects.
  if (new Set(selectors.map(selector => selector.targetObjectId)).size !== selectors.length) throw new Error('Variant targets must have one selector');
  for (const selector of selectors) {
    const rawTarget = authoredObjects.get(Number(selector.targetObjectId));
    if (duplicateObjectIds.has(Number(selector.targetObjectId))) throw new Error('Duplicate variant target Tiled ID');
    if (ids.has(selector.targetObjectId)) throw new Error('Variant target ID conflicts with an interaction ID');
    const target = z.object({ id: tiledIdSchema, x: z.number().finite(), y: z.number().finite(),
      width: z.number().positive(), height: z.number().positive(), gid: gidSchema.optional(),
      rotation: z.literal(0).default(0), properties: z.array(z.object({ name: z.string(), value: z.unknown() })).default([]),
    }).passthrough().parse(rawTarget);
    for (const shape of ['point', 'ellipse', 'polygon', 'polyline', 'template', 'capsule', 'text']) {
      if (target[shape] !== undefined && target[shape] !== false) throw new Error('Variant targets must be upright rectangles or tile objects');
    }
    const properties = Object.fromEntries(target.properties.map(prop => [prop.name, prop.value]));
    if (new Set(target.properties.map(prop => prop.name)).size !== target.properties.length) throw new Error('Duplicate target property');
    const tilesets = z.array(z.object({ name: z.string().optional(), firstgid: tiledIdSchema,
      tilecount: z.number().int().positive().optional() }).passthrough()).parse(map.tilesets ?? []);
    const name = properties.variantTileset === undefined ? undefined : identifier.parse(properties.variantTileset);
    const matches = name === undefined ? tilesets : tilesets.filter(tileset => tileset.name === name);
    const variantTileset = matches.length === 1 ? matches[0] : undefined;
    if (!variantTileset?.tilecount) throw new Error('Variant targets require one resolved tileset; specify variantTileset by name for multiple tilesets');
    const variants: Record<string, number> = {};
    for (const name of selector.variants) {
      const tileId = z.number().int().min(-1).max(variantTileset.tilecount - 1).parse(properties[`variant.${name}`]);
      variants[name] = gidSchema.parse(tileId === -1 ? 0 : variantTileset.firstgid + tileId);
    }
    variantTargets.push({ id: String(target.id), x: target.x, y: target.gid === undefined ? target.y : target.y - target.height,
      width: target.width, height: target.height, gid: target.gid ?? 0, variants });
  }
  const visualOwners = new Set(selectors.map(selector => selector.targetObjectId));
  for (const zone of zones) {
    const source = zone.kind === 'attachment' ? attachmentSourcePropertiesSchema.parse(zone.properties) : undefined;
    const objectId = tiledIdSchema.optional().parse(zone.properties.visualObjectId);
    if (objectId === undefined) {
      if (source?.visualGid !== undefined && source.visualX !== undefined && source.visualY !== undefined) {
        if (source.visualX % tileSize !== 0 || source.visualY % tileSize !== 0)
          throw new Error('Source visual positions must align to the tile grid');
        const width = source.visualWidth ?? tileSize;
        const height = source.visualHeight ?? tileSize;
        zone.visual = { gid: gidSchema.positive().parse(source.visualGid), x: source.visualX, y: source.visualY, width, height };
        zone.properties = { ...zone.properties, visualWidth: width, visualHeight: height };
      }
      continue;
    }
    if (source && (source.visualGid !== undefined || source.visualX !== undefined || source.visualY !== undefined ||
      source.visualWidth !== undefined || source.visualHeight !== undefined))
      throw new Error('Attachment visualObjectId cannot be combined with manual visual coordinates');
    const id = String(objectId);
    if (visualOwners.has(id) || ids.has(id) || interactionObjectIds.has(objectId) || duplicateObjectIds.has(objectId))
      throw new Error('Zone visual must reference its own decorative tile object');
    visualOwners.add(id);
    const target = z.object({ id: tiledIdSchema, gid: gidSchema.positive(),
      x: z.number().finite(), y: z.number().finite(), width: z.number().finite().positive(), height: z.number().finite().positive(),
      rotation: z.literal(0).default(0),
    }).passthrough().parse(authoredObjects.get(objectId));
    for (const shape of ['point', 'ellipse', 'polygon', 'polyline', 'template', 'capsule', 'text']) {
      if (target[shape] !== undefined && target[shape] !== false) throw new Error('Zone visual must be an upright tile object');
    }
    const { gid, x, width, height } = target;
    const y = target.y - height;
    zone.visual = { gid, x, y, width, height };
    if (source) {
      zone.properties = { ...zone.properties, visualGid: gid, visualX: x, visualY: y, visualWidth: width, visualHeight: height };
      attachmentSourcePropertiesSchema.parse(zone.properties);
    }
  }
  const privateAreas = zones.filter(zone => zone.kind === 'privateArea');
  for (const [index, area] of privateAreas.entries()) for (const other of privateAreas.slice(index + 1)) {
    if (areasOverlap(area, other))
      throw new Error('Private areas must not overlap');
  }
  for (const zone of zones) {
    if (zone.kind !== 'privateAreaControl') continue;
    const areaObjectId = zone.properties.areaObjectId;
    const matches = areaObjectId === undefined
      ? privateAreas.filter(area => areasOverlap(area, zone))
      : privateAreas.filter(area => area.id === String(areaObjectId));
    const [area] = matches;
    if (!area || matches.length !== 1) {
      throw new Error(`Private area control "${zone.id}" must reference a privateArea by areaObjectId or overlap exactly one privateArea`);
    }
    if (!areasOverlap(area, zone)) {
      throw new Error(`Private area control "${zone.id}" must overlap its privateArea "${area.id}"`);
    }
    zone.resourceId = area.id;
  }
  const world: WorldMap = {
    width: map.width * tileSize, height: map.height * tileSize, tileSize,
    spawns, collisions, zones, actions, selectors, variantTargets,
  };
  for (const { visual } of zones) {
    if (visual && (visual.x < 0 || visual.y < 0 || visual.x + visual.width > world.width || visual.y + visual.height > world.height))
      throw new Error('Zone visual must stay inside map bounds');
  }
  for (const obj of [...collisions, ...zones, ...variantTargets]) {
    if (obj.width <= 0 || obj.height <= 0 || obj.x < 0 || obj.y < 0 ||
      obj.x + obj.width > world.width || obj.y + obj.height > world.height) throw new Error('Semantic area must have positive size and stay inside map bounds');
  }
  for (const spawn of Object.values(spawns)) if (!canStand(world, spawn.x, spawn.y)) throw new Error('Spawn is outside walkable area');
  const actionTiles = new Set<string>();
  for (const object of [...actions, ...selectors]) {
    if (!canStand(world, object.x, object.y) || !canStand(world, object.x + object.offsetX, object.y + object.offsetY)) {
      throw new Error('Action anchor and its offset must stay inside walkable area');
    }
    const tile = `${object.action}:${Math.floor(object.x / tileSize)},${Math.floor(object.y / tileSize)}`;
    if (actionTiles.has(tile)) throw new Error('Only one anchor per action and grid tile is supported');
    actionTiles.add(tile);
  }
  return world;
}

export const spaceIdSchema = z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9_-]*$/);
export const spaceDefinitionSchema = z.object({
  id: spaceIdSchema, name: z.string().trim().min(1).max(128), description: z.string().optional(),
  cover: z.string().min(1), initialMap: identifier, maps: z.array(identifier).min(1),
  maxClients: z.number().int().min(1).max(65535).optional(),
}).strict();
export type SpaceDefinition = z.infer<typeof spaceDefinitionSchema>;

export const mapRegistrySchema = z.object({
  project: z.string().min(1).optional(),
  emotes: z.object({ includeDefault: z.boolean().default(true) }).strict().optional(),
  spaces: z.array(spaceDefinitionSchema).min(1),
  maps: z.array(z.object({
    id: identifier, file: z.string().min(1), defaultSpawn: identifier,
    bgm: z.string().min(1).optional(), bgmVolume: z.number().min(0).max(1).optional(),
  })).min(1),
});
export type MapRegistryConfig = z.infer<typeof mapRegistrySchema>;
export type RegisteredMap = {
  id: string; url: string; defaultSpawn: string; world: WorldMap; bgmUrl?: string; bgmVolume?: number;
};
export type MapCollection = { initialMap: string; maps: RegisteredMap[] };
export type WorldRegistry = { spaces: SpaceDefinition[]; maps: RegisteredMap[] };

export function validateMapRegistry(registry: MapCollection): MapCollection {
  const maps = new Map(registry.maps.map(map => [map.id, map]));
  if (maps.size !== registry.maps.length || !maps.has(registry.initialMap)) throw new Error('Map IDs must be unique and initialMap must exist');
  for (const map of maps.values()) {
    if (!Object.hasOwn(map.world.spawns, map.defaultSpawn)) throw new Error(`Unknown default spawn in ${map.id}: ${map.defaultSpawn}`);
    for (const zone of map.world.zones) if (zone.kind === 'Portal') {
      const target = portalPropertiesSchema.parse(zone.properties);
      const destination = maps.get(target.targetMap);
      if (!destination || !Object.hasOwn(destination.world.spawns, target.targetSpawn)) throw new Error(`Invalid Portal destination: ${map.id}/${zone.id}`);
    }
  }
  return registry;
}

/** Validate every Space independently, including Portal destinations within its map set. */
export function validateWorldRegistry(registry: WorldRegistry): WorldRegistry {
  const maps = new Map(registry.maps.map(map => [map.id, map]));
  if (maps.size !== registry.maps.length) throw new Error('Map IDs must be unique');
  if (!registry.spaces.length || new Set(registry.spaces.map(space => space.id)).size !== registry.spaces.length)
    throw new Error('Space IDs must be unique and at least one Space is required');
  for (const space of registry.spaces) {
    spaceDefinitionSchema.parse(space);
    if (new Set(space.maps).size !== space.maps.length) throw new Error(`Duplicate map in Space: ${space.id}`);
    const selected = space.maps.map(id => {
      const map = maps.get(id);
      if (!map) throw new Error(`Unknown map in Space ${space.id}: ${id}`);
      return map;
    });
    validateMapRegistry({ initialMap: space.initialMap, maps: selected });
  }
  return registry;
}

/** Activation requires positive-area overlap of the ground footprint and the anchor's tile. */
export function standsOnAction(object: ActionAnchor, position: Point, tileSize = TILE_SIZE): boolean {
  const { footprint } = physicsFor(tileSize);
  const x = Math.floor(object.x / tileSize) * tileSize;
  const y = Math.floor(object.y / tileSize) * tileSize;
  return position.x + footprint.width / 2 > x && position.x - footprint.width / 2 < x + tileSize &&
    position.y > y && position.y - footprint.height < y + tileSize;
}
/** Resolve the nearest overlapping anchor before checking facing or occupancy; ties use stable IDs. */
export function findActionAnchor(map: WorldMap, position: Point & { actionTargetId?: string; action?: string }, action?: string): ActionAnchor | undefined {
  let nearest: ActionAnchor | undefined;
  let distance = Infinity;
  const anchors = actionAnchors(map);
  // Animation changes retain the current action after its authored offset moved the feet outside the tile.
  const active = anchors.find(anchor => anchor.id === position.actionTargetId && anchor.action === position.action &&
    (action === undefined ? isCharacterAction(anchor.action) : anchor.action === action) &&
    position.x === anchor.x + anchor.offsetX && position.y === anchor.y + anchor.offsetY);
  if (active) return active;
  for (const anchor of anchors) {
    if ((action === undefined ? !isCharacterAction(anchor.action) : anchor.action !== action) || !standsOnAction(anchor, position, map.tileSize)) continue;
    const next = (anchor.x - position.x) ** 2 + (anchor.y - position.y) ** 2;
    if (next < distance || (next === distance && nearest && anchor.id < nearest.id)) { nearest = anchor; distance = next; }
  }
  return nearest;
}
export function actionFacingMatches(anchor: ActionAnchor, facing: string): boolean {
  return anchor.facing === undefined || anchor.facing === facing;
}
/** A short alignment must obey the same walls and admission checks along its entire segment. */
export function canAlignAction(map: WorldMap, from: Point, to: Point, permitted: (position: Point) => boolean = () => true): boolean {
  const { alignmentStep } = physicsFor(map.tileSize);
  const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / alignmentStep));
  for (let step = 1; step <= steps; step++) {
    const position = { x: from.x + (to.x - from.x) * step / steps, y: from.y + (to.y - from.y) * step / steps };
    if (!canStand(map, position.x, position.y) || !permitted(position)) return false;
  }
  return true;
}
export function canStand(map: WorldMap, x: number, y: number): boolean {
  const { footprint } = physicsFor(map.tileSize);
  const halfWidth = footprint.width / 2;
  const top = y - footprint.height;
  return x >= halfWidth && top >= 0 && x <= map.width - halfWidth && y <= map.height &&
    !map.collisions.some(area => overlapArea(area, { x: x - halfWidth, y: top, width: footprint.width, height: footprint.height }) > 1e-8);
}
export function stepMovement(map: WorldMap, position: Point, input: MovementInput, deltaMs: number, permitted: (position: Point) => boolean = () => true): Point {
  const { speed } = physicsFor(map.tileSize);
  const length = Math.hypot(input.x, input.y) || 1;
  const distance = speed * Math.min(Math.max(deltaMs, 0), TICK_MS) / 1000;
  const next = { x: position.x, y: position.y };
  const x = next.x + input.x / length * distance;
  if (canStand(map, x, next.y) && permitted({ x, y: next.y })) next.x = x;
  const y = next.y + input.y / length * distance;
  if (canStand(map, next.x, y) && permitted({ x: next.x, y })) next.y = y;
  return next;
}

const pointSchema = z.object({ x: z.number().finite(), y: z.number().finite() });
const rectSchema = pointSchema.extend({ width: z.number().positive(), height: z.number().positive() });
const areaSchema = rectSchema.extend({ polygon: z.array(pointSchema).min(3).max(1024).optional() });
export const worldRegistryResponseSchema = z.object({
  spaces: z.array(spaceDefinitionSchema).min(1),
  maps: z.array(z.object({
    id: identifier, url: z.string().min(1), defaultSpawn: identifier,
    bgmUrl: z.string().min(1).optional(), bgmVolume: z.number().min(0).max(1).optional(),
    world: z.object({
      width: z.number().positive(), height: z.number().positive(),
      tileSize: z.number().int().min(MIN_TILE_SIZE).max(MAX_TILE_SIZE),
      spawns: z.record(identifier, pointSchema),
      collisions: z.array(areaSchema),
      zones: z.array(areaSchema.extend({ id: identifier, kind: identifier, resourceId: z.string(), properties: z.record(z.string(), z.unknown()),
        typedProperties: z.record(z.string(), z.object({ type: z.string(), propertytype: z.string().optional(), value: z.unknown() })).optional(),
        visual: rectSchema.extend({ gid: gidSchema.positive() }).optional() })),
      selectors: z.array(pointSchema.extend({ id: identifier, kind: z.literal('variantSelector'), name: identifier,
        action: characterActionSchema, facing: facingSchema.optional(), offsetX: z.number().finite(), offsetY: z.number().finite(),
        targetObjectId: identifier, variants: z.array(variantNameSchema).min(1), })),
      variantTargets: z.array(rectSchema.extend({ id: identifier, gid: z.number().int().nonnegative().max(0x0fffffff), variants: z.record(variantNameSchema, z.number().int().nonnegative().max(0x0fffffff)) })),
      actions: z.array(pointSchema.extend({ id: identifier, kind: z.literal('action'),
        ...actionPropertiesSchema.shape })),
    }),
  })).min(1),
});

/** All containing areas remain independently available, including overlapping interactions. */
export function currentZones(map: WorldMap, position: Point): Zone[] {
  return map.zones.filter(zone => contains(zone, position.x, position.y));
}

/** Legacy primary context; authorization must check the requested interaction among currentZones. */
export function currentZone(map: WorldMap, position: Point): Zone | undefined {
  return map.zones.find(zone => zone.kind !== 'privateArea' && contains(zone, position.x, position.y)) ??
    map.zones.find(zone => zone.kind === 'privateArea' && contains(zone, position.x, position.y));
}
export function actionAnchors(map: WorldMap): ActionAnchor[] { return [...map.actions, ...map.selectors]; }
