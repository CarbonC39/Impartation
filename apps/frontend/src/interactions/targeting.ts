import {
  actionAnchors, contains, overlapArea, physicsFor, standsOnAction,
  type ActionAnchor, type Area, type Point, type WorldMap, type Zone,
} from '@impartation/shared';
import type { FeelLabConfig } from './feelLab.js';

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

export function zoneAnchorPoint(zone: Zone): { x: number; y: number; topY: number } {
  const bounds = zone.visual ?? zone;
  return { x: bounds.x + bounds.width / 2, y: bounds.y, topY: bounds.y };
}

export const zoneVisualKey = (id: string) => `zone:${id}`;
export const variantVisualKey = (id: string) => `variant:${id}`;

type TargetBase = {
  key: string;
  tier: 0 | 1;
  area: Area;
  anchor: Point;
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
    .map(zone => ({
      kind: 'zone', key: zoneVisualKey(zone.id), zone, area: zone, anchor: zoneAnchorPoint(zone),
      visualKey: zone.visual && zoneVisualKey(zone.id),
      tier: zone.visual || zone.kind === 'attachment' || overlapArea(zone, zone) <= 16 * size * size ? 0 : 1,
    }));
  const seats: TargetCandidate[] = actionAnchors(world).filter(seat => seat.action === 'sit').map(seat => {
    const x = Math.floor(seat.x / size) * size;
    const y = Math.floor(seat.y / size) * size;
    const desk = seat.kind === 'variantSelector' ? world.variantTargets.find(target => target.id === seat.targetObjectId) : undefined;
    return {
      kind: 'seat', key: `seat:${seat.id}`, seat, tier: 0,
      tile: { x, y, width: size, height: size },
      area: { x: x - footprint.width / 2, y, width: size + footprint.width, height: size + footprint.height },
      anchor: desk ? { x: desk.x + desk.width / 2, y: desk.y } : { x: seat.x, y },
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

type Timing = Pick<FeelLabConfig, 'dwellMs' | 'leavePaddingTiles'>;

export class FocusTracker {
  private focused?: TargetCandidate;
  private pending?: TargetCandidate;
  private pendingSince = 0;
  private bounced = new Map<string, { target: TargetCandidate; outsideSince?: number }>();

  update(candidates: readonly TargetCandidate[], player: TargetPlayer, tileSize: number, now: number, config: Timing) {
    for (const [key, state] of this.bounced) {
      const distance = distanceToArea(state.target.area, player);
      if (distance === 0) {
        state.outsideSince = undefined;
      } else {
        state.outsideSince ??= now;
        if (distance > config.leavePaddingTiles * tileSize || now - state.outsideSince >= 650) this.bounced.delete(key);
      }
    }

    const next = primaryCandidate(candidates, player, tileSize);
    if (this.pending?.key !== next?.key) {
      this.pending = next;
      this.pendingSince = now;
    }
    if (this.focused && (!isTargetReachable(this.focused, player, tileSize) || !candidates.some(target => target.key === this.focused?.key))) this.focused = undefined;
    if (next && now - this.pendingSince >= config.dwellMs) this.focused = next;
    const primaryTarget = this.focused;
    const shouldBounceTarget = primaryTarget && !this.bounced.has(primaryTarget.key) ? primaryTarget : undefined;
    if (shouldBounceTarget) this.bounced.set(shouldBounceTarget.key, { target: shouldBounceTarget });
    return { primaryTarget, shouldBounceTarget };
  }

  reset(): void {
    this.focused = undefined;
    this.pending = undefined;
    this.bounced.clear();
  }
}
