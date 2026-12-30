import type { Room } from '@colyseus/sdk';
import { ATTACHMENTS, type AttachmentId, type SpaceProtocol, type Zone } from '@impartation/shared';
import { createIcon, type IconName } from '../../ui/icons';
import type { InteractionHandler } from '../dispatcher';
import { animateIconIn, animateIconOut, animateEntryLayout } from '../entryMotion';

const ATTACHMENT_ICONS: Record<AttachmentId, IconName> = {
  punch: 'cupSoda',
  cookie: 'cookie',
  grape: 'grape',
  guava: 'citrus',
  cheese: 'cakeSlice',
  ham: 'ham',
  'party-crown': 'crown',
};

export interface AttachmentFeedback {
  confirm(zone: Zone): void;
  whisper(zone: Zone, message: string): void;
}

export class AttachmentInteraction implements InteractionHandler {
  private zone?: Zone;
  private connected = true;
  private pending = false;
  private generation = 0;
  private disposed = false;
  private currentAsset = '';
  private exit?: Animation;
  private controller = new AbortController();
  private readonly renderState = () => this.render();

  constructor(private room: Room<SpaceProtocol>, private clear: HTMLButtonElement, private feedback?: AttachmentFeedback) {
    room.onStateChange(this.renderState);
    this.clear.addEventListener('click', () => { void this.run('clear'); }, { signal: this.controller.signal });
    this.render();
  }

  private render() {
    const player = this.room.state?.players.get(this.room.sessionId);
    const asset = ATTACHMENTS[player?.attachmentId as AttachmentId];
    const returning = Boolean(asset && this.exit);
    if (asset || this.disposed) { this.exit?.cancel(); this.exit = undefined; }
    if (this.disposed) {
      this.clear.getAnimations().forEach(animation => animation.cancel());
      this.clear.parentElement?.getAnimations().forEach(animation => animation.cancel());
      this.clear.hidden = true;
    } else if (asset && (this.clear.hidden || returning)) {
      animateEntryLayout(this.clear, () => { this.clear.hidden = false; });
      this.clear.removeAttribute('aria-hidden');
      animateIconIn(this.clear);
    } else if (!asset && !this.clear.hidden && !this.exit) {
      this.clear.setAttribute('aria-hidden', 'true');
      this.exit = animateIconOut(this.clear);
      const exit = this.exit;
      const hide = () => {
        if (this.exit !== exit) return;
        animateEntryLayout(this.clear, () => { this.clear.hidden = true; });
        this.exit?.cancel(); this.exit = undefined;
      };
      if (this.exit) this.exit.onfinish = hide; else hide();
    }
    if (asset && this.currentAsset !== player?.attachmentId) {
      const iconName: IconName = ATTACHMENT_ICONS[player?.attachmentId as AttachmentId] ?? 'sparkle';
      const icon = createIcon(iconName, 'imp-icon-sm imp-attachment-icon');
      const label = document.createElement('span');
      label.className = 'imp-attachment-label';
      label.textContent = asset.name;
      const close = createIcon('x', 'imp-icon-xs imp-attachment-close');
      this.clear.replaceChildren(icon, label, close);
      this.clear.title = `当前附着：${asset.name}；清除`;
      this.clear.setAttribute('aria-label', `当前附着：${asset.name}；清除`);
      this.currentAsset = player?.attachmentId ?? '';
    }
    this.clear.disabled = !this.connected || this.pending || !player?.connected || !asset;

  }

  private async run(action: 'take' | 'clear') {
    if (!this.connected || this.pending || this.disposed || (action === 'take' && !this.zone)) return;
    const generation = this.generation;
    const isCurrent = () => this.connected && !this.disposed && generation === this.generation;
    const source = action === 'take' ? this.zone : undefined;
    if (source) this.feedback?.confirm(source);
    this.pending = true;
    this.render();
    try {
      const result = source
        ? await this.room.request('takeAttachment', { sourceId: source.id })
        : await this.room.request('clearAttachment', {});
      if (isCurrent() && source && !result.ok) {
        this.feedback?.whisper(source, result.message === '附件已被取走' ? '已被他人取走' : result.message);
      }
    } catch {
      if (isCurrent() && source) {
        this.feedback?.whisper(source, '操作失败，请检查连接后重试');
      }
    } finally {
      if (isCurrent()) {
        this.pending = false;
        this.render();
      }
    }
  }

  private invalidateOperation(): void {
    this.generation++;
    this.pending = false;
  }

  setZone(zone: Zone | undefined): void {
    if (this.zone !== zone) this.invalidateOperation();
    this.zone = zone;
  }

  activate(): boolean {
    if (!this.zone || !this.connected || this.disposed) return false;
    void this.run('take');
    return true;
  }

  setConnected(value: boolean): void {
    if (!value) this.invalidateOperation();
    this.connected = value;
    this.render();
  }

  dispose(): void {
    if (this.disposed) return;
    this.invalidateOperation();
    this.disposed = true;
    this.controller.abort();
    this.room.onStateChange.remove(this.renderState);
    this.zone = undefined;
    this.render();
  }
}
