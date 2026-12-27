import type { Room } from '@colyseus/sdk';
import { ATTACHMENTS, attachmentSource, attachmentSourceKey, type AttachmentId, type SpaceProtocol, type Zone } from '@impartation/shared';
import type { ModalControls, ModalHost } from '../../overlay/modalHost';
import type { InteractionHandler, ZoneEntry } from '../dispatcher';
import { element } from '../panel';
import { animateIconIn, animateIconOut, animateEntryLayout } from '../entryMotion';

export interface AttachmentFeedback {
  isModern(): boolean;
  confirm(zone: Zone): void;
  whisper(zone: Zone, message: string): void;
}

interface MountedAttachmentView {
  availability: HTMLParagraphElement;
  take: HTMLButtonElement;
  controls: ModalControls;
}

export class AttachmentInteraction implements InteractionHandler {
  private clear = element<HTMLButtonElement>('attachment-clear');
  private mountedView?: MountedAttachmentView;
  private zone?: Zone;
  private connected = true;
  private pending = false;
  private disposed = false;
  private open = false;
  private currentAsset = '';
  private exit?: Animation;
  private controller = new AbortController();
  private entriesChangedListener = () => {};
  private readonly renderState = () => this.render();

  constructor(private room: Room<SpaceProtocol>, private modalHost: ModalHost, private feedback?: AttachmentFeedback) {
    room.onStateChange(this.renderState);
    this.clear.addEventListener('click', () => { void this.run('clear'); }, { signal: this.controller.signal });
    this.render();
  }

  private openModal() {
    if (this.disposed || !this.connected || !this.zone) return;
    this.modalHost.open({
      id: 'attachment',
      panelId: 'attachment-panel',
      title: '取用附件',
      size: 'sm',
      mount: (body, controls) => {
        this.open = true;
        const doc = body.ownerDocument ?? document;
        const container = doc.createElement('div');
        container.id = 'attachment-body';

        const availability = doc.createElement('p');
        availability.id = 'attachment-availability';
        availability.setAttribute('role', 'status');

        const take = doc.createElement('button');
        take.id = 'attachment-take';
        take.type = 'button';
        take.className = 'secondary';
        take.textContent = '取用';

        container.append(availability, take);
        body.append(container);

        const controller = new AbortController();
        take.addEventListener('click', () => { void this.run('take'); }, { signal: controller.signal });

        this.mountedView = { availability, take, controls };
        this.render();

        return () => {
          controller.abort();
          this.mountedView = undefined;
        };
      },
      onClose: () => {
        this.open = false;
        this.mountedView = undefined;
        this.entriesChanged();
      },
    });
    this.entriesChanged();
  }

  private entriesChanged() {
    if (!this.disposed) this.entriesChangedListener();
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
      const icon = document.createElement('img');
      icon.src = asset.path;
      icon.alt = '';
      this.clear.replaceChildren(icon);
      this.clear.title = `当前附着：${asset.name}；清除`;
      this.clear.setAttribute('aria-label', `当前附着：${asset.name}；清除`);
      this.currentAsset = player?.attachmentId ?? '';
    }
    this.clear.disabled = !this.connected || this.pending || !player?.connected || !asset;

    const view = this.mountedView;
    if (!view || !this.zone || !player) return;
    const source = attachmentSource(this.zone);
    const holder = this.room.state.attachmentSources.get(attachmentSourceKey(player.mapId, this.zone.id))?.holder;
    const available = source.mode !== 'single-unique' || !holder || holder === this.room.sessionId;
    view.availability.textContent = available ? '可取用' : '已被取走，等待持有者清除';
    view.take.textContent = source.mode === 'multiple-unlimited-random'
      ? '随机取一件'
      : `取用${ATTACHMENTS[source.attachmentIds[0]!].name}`;
    view.take.disabled = !this.connected || this.pending || !player.connected || !available;
  }

  private async run(action: 'take' | 'clear') {
    if (!this.connected || this.pending || this.disposed || (action === 'take' && !this.zone)) return;
    const zone = this.zone;
    const direct = action === 'take' && zone && this.feedback?.isModern();
    if (direct) this.feedback?.confirm(zone);
    this.pending = true;
    this.mountedView?.controls.setStatus('');
    this.render();
    try {
      const result = action === 'take'
        ? await this.room.request('takeAttachment', { sourceId: this.zone!.id })
        : await this.room.request('clearAttachment', {});
      if (!this.disposed && (action === 'clear' || this.zone === zone)) {
        this.mountedView?.controls.setStatus(result.message);
        if (direct && !result.ok) this.feedback?.whisper(zone, result.message === '附件已被取走' ? '已被他人取走' : result.message);
      }
    } catch {
      if (!this.disposed && this.zone === zone) {
        const message = '操作失败，请检查连接后重试';
        this.mountedView?.controls.setStatus(message);
        if (direct) this.feedback?.whisper(zone, message);
      }
    } finally {
      this.pending = false;
      if (!this.disposed) this.render();
    }
  }

  setZone(zone: Zone | undefined) {
    const changed = this.zone !== zone;
    this.zone = zone;
    if (!zone) {
      this.open = false;
      this.modalHost.close('attachment');
    } else if (changed) {
      this.mountedView?.controls.setStatus('');
    }
    this.render();
    this.entriesChanged();
  }

  zoneEntries(): ZoneEntry[] {
    return !this.disposed && this.zone
      ? [{
          id: 'attachment',
          label: '取用附件',
          icon: 'attachment',
          panelId: 'attachment-panel',
          pressed: this.open,
          disabled: !this.connected,
        }]
      : [];
  }

  activateZoneEntry(id: string) {
    if (id !== 'attachment' || !this.zone || !this.connected || this.disposed) return;
    if (this.feedback?.isModern()) {
      void this.run('take');
    } else if (this.open || this.modalHost.isOpen('attachment')) {
      this.modalHost.close('attachment');
    } else {
      this.openModal();
    }
  }

  onZoneEntriesChanged(listener: () => void) {
    if (!this.disposed) this.entriesChangedListener = listener;
  }

  setConnected(value: boolean) {
    this.connected = value;
    if (!value) {
      this.open = false;
      this.modalHost.close('attachment');
    }
    this.render();
    this.entriesChanged();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.entriesChangedListener = () => {};
    this.controller.abort();
    this.room.onStateChange.remove(this.renderState);
    this.zone = undefined;
    this.open = false;
    this.modalHost.close('attachment');
    this.render();
  }
}
