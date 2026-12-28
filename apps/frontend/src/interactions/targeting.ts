import {
  actionAnchors, contains, overlapArea, physicsFor, standsOnAction,
  type ActionAnchor, type Area, type Rect, type Point, type WorldMap, type Zone,
} from '@impartation/shared';

export const LEAVE_PADDING_TILES = 1.5;
const REBOUNCE_MS = 650;

export function distanceToArea(area: Area, point: Point): number {
  if (contains(area, point.x, point.y)) return 0;
  if (!area.polygon) {
    return Math.hypot(
      Math.max(area.x - point.x, 0, point.x - area.x - area.width),
      Math.max(area.y - point.y, 0, point.y - area.y - area.height),
    );
  }
  let distance = Infinity;
  for (const [index, a] of area.polygon.entries()) {
    const b = area.polygon[(index + 1) % area.polygon.length]!;
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    distance = Math.min(distance, Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy)));
  }
  return distance;
}

export function zoneAnchorBox(zone: Zone): Rect {
  const { x, y, width, height } = zone.visual ?? zone;
  return { x, y, width, height };
}

function centerOf(box: Rect): Point {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

export const zoneVisualKey = (id: string) => `zone:${id}`;
export const variantVisualKey = (id: string) => `variant:${id}`;

type TargetBase = {
  key: string;
  tier: 0 | 1;
  area: Area;
  anchorBox: Rect;
  center: Point;
  visualKey?: string;
};
export type TargetCandidate = TargetBase & (
  { kind: 'zone'; zone: Zone } |
  { kind: 'seat'; seat: ActionAnchor; tile: Area }
);
export type TargetPlayer = Point & { facing: string; action: string };

export function createTargets(world: WorldMap): TargetCandidate[] {
  const size = world.tileSize;
  const { footprint } = physicsFor(size);
  const zones: TargetCandidate[] = world.zones
    .filter(zone => zone.kind !== 'privateArea' && zone.kind !== 'Portal')
    .map(zone => {
      const anchorBox = zoneAnchorBox(zone);
      return {
        kind: 'zone', key: zoneVisualKey(zone.id), zone, area: zone, anchorBox, center: centerOf(anchorBox),
        visualKey: zone.visual && zoneVisualKey(zone.id),
        tier: zone.visual || zone.kind === 'attachment' || zone.kind === 'privateAreaControl' ||
          overlapArea(zone, zone) <= 16 * size * size ? 0 : 1,
      };
    });
  const seats: TargetCandidate[] = actionAnchors(world).filter(seat => seat.action === 'sit').map(seat => {
    const x = Math.floor(seat.x / size) * size;
    const y = Math.floor(seat.y / size) * size;
    const desk = seat.kind === 'variantSelector' ? world.variantTargets.find(target => target.id === seat.targetObjectId) : undefined;
    const tile = { x, y, width: size, height: size };
    const anchorBox = desk ? { x: desk.x, y: desk.y, width: desk.width, height: desk.height } : tile;
    return {
      kind: 'seat', key: `seat:${seat.id}`, seat, tier: 0,
      tile,
      area: { x: x - footprint.width / 2, y, width: size + footprint.width, height: size + footprint.height },
      anchorBox, center: centerOf(anchorBox),
      visualKey: desk && variantVisualKey(desk.id),
    };
  });
  return [...zones, ...seats];
}

export function isTargetReachable(target: TargetCandidate, player: TargetPlayer, tileSize: number): boolean {
  return target.kind === 'zone'
    ? contains(target.zone, player.x, player.y)
    : player.action !== 'sit' && standsOnAction(target.seat, player, tileSize);
}

export function primaryCandidate(candidates: readonly TargetCandidate[], player: TargetPlayer, tileSize: number): TargetCandidate | undefined {
  const offset = 0.4 * tileSize;
  const point = {
    x: player.x + (Number(player.facing === 'right') - Number(player.facing === 'left')) * offset,
    y: player.y + (Number(player.facing === 'down') - Number(player.facing === 'up')) * offset,
  };
  let best: TargetCandidate | undefined;
  let bestDistance = Infinity;
  for (const target of candidates) {
    if (!isTargetReachable(target, player, tileSize) || (best && target.tier > best.tier)) continue;
    const distance = target.kind === 'seat'
      ? Math.hypot(point.x - target.seat.x, point.y - target.seat.y)
      : distanceToArea(target.zone.visual ?? target.zone, point);
    if (!best || target.tier < best.tier || distance < bestDistance ||
        (distance === bestDistance && target.key < best.key)) {
      best = target;
      bestDistance = distance;
    }
  }
  return best;
}

export class FocusTracker {
  private bounced = new Map<string, { target: TargetCandidate; outsideSince?: number }>();

  update(candidates: readonly TargetCandidate[], player: TargetPlayer, tileSize: number, now: number) {
    for (const [key, state] of this.bounced) {
      const distance = distanceToArea(state.target.area, player);
      if (distance === 0) {
        state.outsideSince = undefined;
      } else {
        state.outsideSince ??= now;
        if (distance > LEAVE_PADDING_TILES * tileSize || now - state.outsideSince >= REBOUNCE_MS) this.bounced.delete(key);
      }
    }

    const primaryTarget = primaryCandidate(candidates, player, tileSize);
    const shouldBounceTarget = primaryTarget && !this.bounced.has(primaryTarget.key) ? primaryTarget : undefined;
    if (shouldBounceTarget) this.bounced.set(shouldBounceTarget.key, { target: shouldBounceTarget });
    return { primaryTarget, shouldBounceTarget };
  }

  reset(): void {
    this.bounced.clear();
  }
}
