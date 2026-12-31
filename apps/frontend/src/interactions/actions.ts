import type { Room } from '@colyseus/sdk';
import { activateActionSchema, CHARACTER_ACTIONS, CHARACTER_ACTION_NAMES, isCharacterAction, findActionAnchor, actionFacingMatches,
  type ActivateActionInput, type CharacterActionName, type InteractionResult, type SpaceProtocol, type WorldMap } from '@impartation/shared';
import { characterAppearance, characterFacing, characterFrame, jumpSample, JUMP_PREVIEW_SCALE } from '../characters';
import { drawAppearancePreview } from '../appearancePreview';
import { createIcon, type IconName } from '../ui/icons.js';
import { element } from './panel';

const compactActions = matchMedia([
  '(max-width: 360px)',
  '(orientation: landscape) and (max-height: 420px) and (max-width: 700px)',
  '(orientation: landscape) and (max-height: 420px) and (pointer: coarse)',
].join(', '));
const expandedByLayout = new Map<boolean, boolean>();

/** Character abilities from the shared catalog. The server resolves anchors and validates the request. */
export class CharacterActions {
  private connected = true;
  private pending = false;
  private disposed = false;
  private selected: CharacterActionName = CHARACTER_ACTION_NAMES[0];
  private selectedAnimated = !CHARACTER_ACTIONS[CHARACTER_ACTION_NAMES[0]].selectableAnimation;
  private readonly buttons = new Map<string, HTMLButtonElement>();
  private readonly drawnFrames = new Map<string, string>();
  private frame = 0;
  private readonly renderState = () => this.refresh();
  private readonly click = (event: MouseEvent) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]');
    const action = button?.dataset.action;
    if (!button || !action || !isCharacterAction(action)) return;
    button.blur();
    this.selected = action;
    this.selectedAnimated = button.dataset.animated === 'true';
    void this.activateAction({ action, animated: this.selectedAnimated });
  };
  private readonly faceClick = (event: MouseEvent) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-facing]');
    const facing = button?.dataset.facing;
    if (!button || (facing !== 'up' && facing !== 'down' && facing !== 'left' && facing !== 'right')) return;
    button.blur();
    const player = this.room.state?.players.get(this.room.sessionId);
    if (this.connected && player?.connected && this.room.connection.isOpen) this.room.send('face', facing);
  };
  private setExpanded(expanded: boolean) {
    this.body.hidden = !expanded;
    this.bar.classList.toggle('collapsed', !expanded);
    this.toggle.setAttribute('aria-expanded', String(expanded));
    const label = expanded ? '收起动作栏' : '展开动作栏';
    this.toggle.setAttribute('aria-label', label);
    this.toggle.title = label;
    this.toggle.replaceChildren(createIcon(expanded ? 'chevronRight' : 'chevronLeft', 'imp-icon-sm'));
    if (expanded) this.startPreview(); else this.stopPreview();
  }

  private readonly toggleClick = () => {
    const expanded = this.body.hidden;
    expandedByLayout.set(compactActions.matches, expanded);
    this.setExpanded(expanded);
    this.toggle.blur();
  };

  private readonly syncLayout = () => this.setExpanded(expandedByLayout.get(compactActions.matches) ?? !compactActions.matches);
  private readonly bar = element('positional-controls');
  private readonly body = element('action-panel-body');
  private readonly toggle = element<HTMLButtonElement>('action-panel-toggle');
  private readonly facing = element('facing-controls');

  constructor(
    private readonly room: Room<SpaceProtocol>,
    private readonly world: () => WorldMap | undefined,
    private readonly list: HTMLElement,
    private readonly feedback: HTMLElement,
  ) {
    for (const action of CHARACTER_ACTION_NAMES) {
      const animationModes = CHARACTER_ACTIONS[action].selectableAnimation ? [false, true] : [CHARACTER_ACTIONS[action].animated];
      for (const animated of animationModes) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'action-option secondary';
        button.dataset.action = action; button.dataset.animated = String(animated);
        const canvas = document.createElement('canvas');
        canvas.width = 16; canvas.height = 24; canvas.className = 'action-preview'; canvas.dataset.action = action; canvas.setAttribute('aria-hidden', 'true');
        const modeLabel = CHARACTER_ACTIONS[action].selectableAnimation && animated ? '（动画）' : '';
        button.setAttribute('aria-label', `${CHARACTER_ACTIONS[action].label}${modeLabel}`);
        const label = document.createElement('span'); label.textContent = `${CHARACTER_ACTIONS[action].label}${modeLabel}`;
        button.append(canvas, label);
        this.buttons.set(`${action}:${animated}`, button);
      }
    }
    const facingIcons: Record<string, IconName> = {
      up: 'chevronUp',
      left: 'chevronLeft',
      down: 'chevronDown',
      right: 'chevronRight',
    };
    for (const button of this.facing.querySelectorAll<HTMLButtonElement>('button[data-facing]')) {
      const iconName = button.dataset.facing ? facingIcons[button.dataset.facing] : undefined;
      if (iconName && !button.querySelector('svg')) {
        button.replaceChildren(createIcon(iconName, 'imp-icon-sm'));
      }
    }
    this.list.replaceChildren(...this.buttons.values());
    compactActions.addEventListener('change', this.syncLayout);
    this.syncLayout();
    this.room.onStateChange(this.renderState);
    this.list.addEventListener('click', this.click);
    this.facing.addEventListener('click', this.faceClick);
    this.toggle.addEventListener('click', this.toggleClick);
    this.refresh();
  }

  private keyAction(): CharacterActionName {
    const player = this.room.state?.players.get(this.room.sessionId);
    if (player && isCharacterAction(player.action) && !CHARACTER_ACTIONS[player.action].anchored) return player.action;
    const world = this.world();
    const anchor = player && world && findActionAnchor(world, player);
    return anchor && isCharacterAction(anchor.action) ? anchor.action : this.selected;
  }
  private drawPreviews() {
    if (this.disposed || this.body.hidden) return;
    const player = this.room.state?.players.get(this.room.sessionId);
    if (!player) return;
    const appearance = characterAppearance(player.appearance);
    const elapsed = performance.now();
    for (const [key, button] of this.buttons) {
      const [action, mode] = key.split(':');
      const canvas = button.querySelector('canvas');
      if (!canvas || !action) continue;
      const animated = mode === 'true';
      const frame = characterFrame(player.avatar, characterFacing(player.facing), 'idle', action, animated, elapsed);
      if (action === 'jump') canvas.style.setProperty('--jump-preview-offset', `${-jumpSample(elapsed).offsetY * JUMP_PREVIEW_SCALE}px`);
      const signature = `${player.avatar}:${player.appearance}:${player.facing}:${frame}`;
      if (this.drawnFrames.get(key) === signature) continue;
      this.drawnFrames.set(key, signature);
      void drawAppearancePreview(canvas, appearance, frame);
    }
  }
  private startPreview() {
    if (this.disposed || this.body.hidden || this.frame) return;
    const tick = () => { this.frame = 0; if (this.disposed || this.body.hidden) return; this.drawPreviews(); this.frame = requestAnimationFrame(tick); };
    this.drawPreviews(); this.frame = requestAnimationFrame(tick);
  }
  private stopPreview() { if (this.frame) cancelAnimationFrame(this.frame); this.frame = 0; }
  refresh() {
    const player = this.room.state?.players.get(this.room.sessionId);
    const connected = Boolean(this.connected && player?.connected && this.room.connection.isOpen);
    const world = this.world();
    for (const [key, button] of this.buttons) {
      const [action, mode] = key.split(':');
      if (!action || !isCharacterAction(action)) continue;
      const definition = CHARACTER_ACTIONS[action]; const animated = mode === 'true';
      const active = player?.action === action;
      const same = active && player.actionAnimated === animated;
      button.disabled = this.disposed || this.pending || !connected || same;
      const anchor = definition.anchored && player && world ? findActionAnchor(world, player, action) : undefined;
      const labels = { up: '上', down: '下', left: '左', right: '右' } as const;
      const required = anchor?.facing && player && !actionFacingMatches(anchor, player.facing) ? `（朝${labels[anchor.facing]}可对齐）` : '';
      const modeLabel = definition.selectableAnimation && animated ? '（动画）' : '';
      button.title = `${definition.label}${modeLabel}${anchor ? `；目标：${'name' in anchor ? anchor.name : anchor.id}${required}` : ''}`;
      button.setAttribute('aria-pressed', String(active && player.actionAnimated === animated));
    }
    for (const button of this.facing.querySelectorAll<HTMLButtonElement>('button[data-facing]')) {
      button.disabled = !connected;
      button.setAttribute('aria-pressed', String(button.dataset.facing === player?.facing));
    }
  }
  async activate() {
    const action = this.keyAction();
    return this.activateAction({ action, animated: action === this.selected ? this.selectedAnimated : !CHARACTER_ACTIONS[action].selectableAnimation });
  }
  async activateAction(input: ActivateActionInput): Promise<InteractionResult> {
    const player = this.room.state?.players.get(this.room.sessionId);
    if (!this.connected || this.disposed || this.pending || !player?.connected || !this.room.connection.isOpen) return { ok: false, message: '角色尚未连接或已有动作请求等待中' };
    const parsed = activateActionSchema.safeParse(input);
    if (!parsed.success) return { ok: false, message: '动作参数无效' };
    this.pending = true; this.feedback.textContent = ''; this.refresh();
    try {
      const result = await this.room.request('activateAction', parsed.data);
      if (!this.disposed) this.feedback.textContent = result.message;
      return result;
    } catch {
      const result = { ok: false, message: '动作操作失败，请检查连接后重试' };
      if (!this.disposed) this.feedback.textContent = result.message;
      return result;
    } finally { this.pending = false; if (!this.disposed) this.refresh(); }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.stopPreview(); this.room.onStateChange.remove(this.renderState);
    this.list.removeEventListener('click', this.click); this.facing.removeEventListener('click', this.faceClick); this.toggle.removeEventListener('click', this.toggleClick);
    for (const button of this.buttons.values()) button.disabled = true;
  }
  setConnected(value: boolean) { this.connected = value; this.refresh(); }
}

export function createCharacterActions(room: Room<SpaceProtocol>, world: () => WorldMap | undefined) {
  return new CharacterActions(room, world, element('action-list'), element('object-feedback'));
}
