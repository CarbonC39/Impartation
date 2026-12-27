import type { Room } from '@colyseus/sdk';
import type { PrivateAreaOperationInput, SpaceProtocol, Zone } from '@impartation/shared';
import type { ModalControls, ModalHost, ModalOpenOptions } from '../../overlay/modalHost';
import type { InteractionHandler, ZoneEntry } from '../dispatcher';

/**
 * State patches arrive many times a second. Rebuilding an open <select> on every patch fights the
 * user's pointer and can hang the native popup, so options change only when their content does.
 */
function setOptions(select: HTMLSelectElement, options: [value: string, label: string][]) {
  const current = [...select.options];
  if (current.length === options.length && current.every((option, index) =>
    option.value === options[index]![0] && option.text === options[index]![1])) return;
  const doc = select.ownerDocument ?? document;
  const selected = select.value;
  select.replaceChildren(...options.map(([value, label]) => {
    const option = doc.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }));
  if (options.some(([value]) => value === selected)) select.value = selected;
}

interface MountedPrivateAreaView {
  areas: HTMLSelectElement;
  members: HTMLParagraphElement;
  players: HTMLSelectElement;
  lock: HTMLButtonElement;
  add: HTMLButtonElement;
  controls: ModalControls;
}

export class PrivateAreaInteraction implements InteractionHandler {
  private mountedView?: MountedPrivateAreaView;
  private connected = true;
  private pending = false;
  private disposed = false;
  private open = false;
  private selected = '';
  private lastEntrySignature = '';
  private entriesChanged = () => {};
  private readonly ui = new AbortController();
  private closePopover?: () => void;
  private popoverContext?: string;
  private readonly renderState = () => this.render();

  constructor(private room: Room<SpaceProtocol>, private modalHost: ModalHost,
    private hud?: { pill: HTMLButtonElement; popover: HTMLElement }) {
    hud?.pill.addEventListener('click', () => {
      if (this.closePopover) this.closeDropdown();
      else this.openModal();
      hud.pill.blur();
    }, { signal: this.ui.signal });
    room.onStateChange(this.renderState);
    this.render();
  }

  private getMemberships() {
    const player = this.room.state?.players.get(this.room.sessionId);
    const areas = player && this.room.state.privateAreas.get(player.mapId)?.areas;
    const memberships = [...(areas?.entries() ?? [])].filter(([id, area]) =>
      area.members.get(this.room.sessionId) === true && (!this.hud || id === player?.privateAreaId));
    return { player, areas, memberships };
  }

  private notifyEntriesIfChanged(hasMembership: boolean) {
    const signature = `${hasMembership}:${this.open}:${this.connected}`;
    if (signature !== this.lastEntrySignature) {
      this.lastEntrySignature = signature;
      this.entriesChanged();
    }
  }

  private openModal() {
    if (this.disposed || !this.connected) return;
    const { memberships } = this.getMemberships();
    if (!memberships.length) return;
    const options: ModalOpenOptions = {
      id: 'privateArea',
      panelId: 'private-area-panel',
      title: '私密区域',
      size: 'sm',
      mount: (body, controls) => {
        this.open = true;
        const doc = body.ownerDocument ?? document;
        const container = doc.createElement('div');
        container.id = 'private-area-body';

        const sessionLabel = doc.createElement('label');
        sessionLabel.textContent = '当前会话';
        const areasSelect = doc.createElement('select');
        areasSelect.id = 'private-area-select';
        sessionLabel.append(areasSelect);

        const members = doc.createElement('p');
        members.id = 'private-area-members';

        const controlsRow = doc.createElement('div');
        controlsRow.className = 'timer-controls';

        const lock = doc.createElement('button');
        lock.id = 'private-area-lock';
        lock.type = 'button';
        lock.className = 'secondary';
        lock.textContent = '锁定';

        const inviteLabel = doc.createElement('label');
        inviteLabel.textContent = '邀请在线玩家';
        const playersSelect = doc.createElement('select');
        playersSelect.id = 'private-area-player';
        inviteLabel.append(playersSelect);

        const add = doc.createElement('button');
        add.id = 'private-area-add';
        add.type = 'button';
        add.className = 'secondary';
        add.textContent = '添加成员';

        controlsRow.append(lock, inviteLabel, add);
        if (!this.hud) container.append(sessionLabel);
        container.append(members, controlsRow);
        body.append(container);

        const controller = new AbortController();
        const options = { signal: controller.signal };

        areasSelect.addEventListener('change', () => {
          this.selected = areasSelect.value;
          this.render();
        }, options);

        lock.addEventListener('click', () => {
          const player = this.room.state?.players.get(this.room.sessionId);
          const area = player && this.room.state.privateAreas.get(player.mapId)?.areas.get(this.selected);
          if (area) void this.run({ areaId: this.selected, operation: 'lock', locked: !area.locked });
        }, options);

        add.addEventListener('click', () => {
          if (!playersSelect.value) return;
          void this.run({ areaId: this.selected, operation: 'addMember', playerId: playersSelect.value });
        }, options);

        this.mountedView = { areas: areasSelect, members, players: playersSelect, lock, add, controls };
        this.render();

        return () => {
          controller.abort();
          this.mountedView = undefined;
        };
      },
      onClose: () => {
        this.open = false;
        this.mountedView = undefined;
        const { memberships: currentMemberships } = this.getMemberships();
        this.notifyEntriesIfChanged(currentMemberships.length > 0);
      },
    };
    if (!this.hud) {
      this.modalHost.open(options);
    } else {
      const { pill, popover } = this.hud;
      const { player } = this.getMemberships();
      this.popoverContext = player && JSON.stringify([player.mapId, player.privateAreaId]);
      const status = popover.ownerDocument.createElement('p');
      status.setAttribute('role', 'status');
      status.hidden = true;
      popover.hidden = false;
      pill.setAttribute('aria-expanded', 'true');
      const cleanup = options.mount(popover, {
        setTitle() {},
        setSubtitle() {},
        setStatus: text => { status.textContent = text; status.hidden = !text; },
        close: () => this.closeDropdown(),
      });
      popover.append(status);
      this.closePopover = () => {
        cleanup?.();
        popover.replaceChildren();
        popover.hidden = true;
        pill.setAttribute('aria-expanded', 'false');
        options.onClose?.();
      };
    }
    this.notifyEntriesIfChanged(true);
  }

  closeDropdown(): boolean {
    const close = this.closePopover;
    if (!close) return false;
    this.closePopover = undefined;
    this.popoverContext = undefined;
    close();
    return true;
  }

  private render() {
    if (this.disposed) return;
    const { player, areas, memberships } = this.getMemberships();
    if (this.hud) {
      const area = memberships[0]?.[1];
      const { pill } = this.hud;
      pill.hidden = !area || !this.connected || !player?.connected;
      if (pill.hidden || this.popoverContext !== JSON.stringify([player?.mapId, player?.privateAreaId])) this.closeDropdown();
      if (area) {
        const entered = [...area.members.values()].filter(Boolean).length;
        const label = `${area.locked ? '🔒 已锁定' : '🔓 私密房'} · ${entered}人`;
        if (pill.textContent !== label) pill.textContent = label;
      }
    }
    if (!memberships.length) {
      this.selected = '';
      if (this.open || this.modalHost.isOpen('privateArea')) {
        this.open = false;
        this.modalHost.close('privateArea');
      }
      this.notifyEntriesIfChanged(false);
      return;
    }

    if (!memberships.some(([id]) => id === this.selected)) {
      this.selected = player?.privateAreaId || memberships[0]![0];
    }

    const view = this.mountedView;
    if (view && areas) {
      setOptions(view.areas, memberships.map(([id, area]) => [id, `区域 ${id}${area.locked ? ' · 已锁定' : ' · 开放'}`]));
      if (view.areas.value !== this.selected) view.areas.value = this.selected;
      const state = areas.get(this.selected);
      if (state) {
        const membersText = `成员：${[...state.members].map(([id, entered]) =>
          `${this.room.state.players.get(id)?.name ?? id}${entered ? '' : '（待入场）'}`).join('、')}`;
        if (view.members.textContent !== membersText) view.members.textContent = membersText;
        setOptions(view.players, [...this.room.state.players.entries()]
          .filter(([id, other]) => other.connected && !state.members.has(id))
          .map(([id, other]) => [id, other.name]));
        const lockText = state.locked ? '解锁' : '锁定';
        if (view.lock.textContent !== lockText) view.lock.textContent = lockText;
        view.lock.disabled = !this.connected || !player?.connected || this.pending;
        view.add.disabled = view.lock.disabled || !view.players.options.length;
        view.areas.disabled = this.pending;
      }
    }

    this.notifyEntriesIfChanged(true);
  }

  private async run(input: PrivateAreaOperationInput) {
    if (!this.connected || this.pending || this.disposed) return;
    this.pending = true;
    this.mountedView?.controls.setStatus('');
    this.render();
    try {
      const result = await this.room.request('privateArea', input);
      if (!this.disposed) this.mountedView?.controls.setStatus(result.message);
    } catch {
      if (!this.disposed) this.mountedView?.controls.setStatus('操作失败，请检查连接后重试');
    } finally {
      this.pending = false;
      if (!this.disposed) this.render();
    }
  }

  setZone(zone: Zone | undefined) {
    if (!zone) {
      this.open = false;
      this.modalHost.close('privateArea');
    }
    this.render();
  }

  zoneEntries(): ZoneEntry[] {
    if (this.disposed || this.hud) return [];
    const { memberships } = this.getMemberships();
    return memberships.length > 0
      ? [{
          id: 'privateArea',
          label: '私密区域',
          icon: 'privateArea',
          panelId: 'private-area-panel',
          pressed: this.open,
          disabled: !this.connected,
        }]
      : [];
  }

  activateZoneEntry(id: string) {
    if (id !== 'privateArea' || !this.connected || this.disposed) return;
    if (this.open || this.modalHost.isOpen('privateArea')) {
      this.modalHost.close('privateArea');
    } else {
      this.openModal();
    }
  }

  onZoneEntriesChanged(listener: () => void) {
    if (!this.disposed) this.entriesChanged = listener;
  }

  setConnected(value: boolean) {
    this.connected = value;
    if (!value) {
      this.open = false;
      this.modalHost.close('privateArea');
    }
    this.render();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.ui.abort();
    this.closeDropdown();
    if (this.hud) this.hud.pill.hidden = true;
    this.entriesChanged = () => {};
    this.room.onStateChange.remove(this.renderState);
    this.open = false;
    this.modalHost.close('privateArea');
  }
}
