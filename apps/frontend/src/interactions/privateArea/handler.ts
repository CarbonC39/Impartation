import type { Room } from '@colyseus/sdk';
import type { SpaceProtocol } from '@impartation/shared';
import type { ModalControls } from '../../overlay/modalHost';
import type { SurfaceHost } from '../../overlay/surfaceHost';
import { PanelInteraction } from '../panel';

interface MountedPrivateAreaView {
  members: HTMLParagraphElement;
  players: HTMLSelectElement;
  lock: HTMLButtonElement;
  add: HTMLButtonElement;
}

export class PrivateAreaInteraction extends PanelInteraction {
  private view?: MountedPrivateAreaView;

  constructor(room: Room<SpaceProtocol>, surfaceHost: SurfaceHost) {
    super(room, surfaceHost, { id: 'privateAreaControl', panelId: 'private-area-panel', title: '私密房', size: 'sm' });
  }

  private membership() {
    const areaId = this.current?.resourceId;
    const player = this.room.state?.players.get(this.room.sessionId);
    if (!areaId || !player?.connected || player.privateAreaId !== areaId) return;
    const area = this.room.state.privateAreas.get(player.mapId)?.areas.get(areaId);
    if (area?.members.get(this.room.sessionId) === true) return { areaId, area };
  }

  override activate(): boolean {
    return Boolean(this.membership() && super.activate());
  }

  protected mount(body: HTMLElement, _controls: ModalControls): () => void {
    const doc = body.ownerDocument;
    const container = doc.createElement('div');
    container.id = 'private-area-body';
    container.className = 'imp-private-area-body';

    const members = doc.createElement('p');
    members.id = 'private-area-members';
    members.className = 'imp-private-area-members';

    const controls = doc.createElement('div');
    controls.className = 'timer-controls imp-private-area-controls';

    const lock = doc.createElement('button');
    lock.id = 'private-area-lock';
    lock.type = 'button';
    lock.className = 'secondary imp-private-area-lock';

    const invite = doc.createElement('label');
    invite.textContent = '邀请在线玩家';
    const players = doc.createElement('select');
    players.id = 'private-area-player';
    invite.append(players);

    const add = doc.createElement('button');
    add.id = 'private-area-add';
    add.type = 'button';
    add.className = 'secondary';
    add.textContent = '添加成员';

    controls.append(lock, invite, add);
    container.append(members, controls);
    body.append(container);

    const controller = new AbortController();
    const options = { signal: controller.signal };
    lock.addEventListener('click', () => {
      const membership = this.membership();
      if (!membership) return;
      const { areaId, area } = membership;
      void this.run(() => this.room.request('privateArea', { areaId, operation: 'lock', locked: !area.locked }));
    }, options);
    add.addEventListener('click', () => {
      const membership = this.membership();
      const playerId = players.value;
      if (!membership || !playerId) return;
      void this.run(() => this.room.request('privateArea', { areaId: membership.areaId, operation: 'addMember', playerId }));
    }, options);
    this.view = { members, players, lock, add };
    return () => {
      controller.abort();
      this.view = undefined;
    };
  }

  protected render(): void {
    const view = this.view;
    if (!view) return;
    const membership = this.membership();
    if (!membership) {
      this.surfaceHost.close('privateAreaControl');
      return;
    }

    const { area } = membership;
    const players = this.room.state.players;
    const members = `成员：${[...area.members].map(([id, entered]) =>
      `${players.get(id)?.name ?? id}${entered ? '' : '（待入场）'}`).join('、')}`;
    if (view.members.textContent !== members) view.members.textContent = members;

    const eligible = [...players].filter(([id, player]) => player.connected && !area.members.has(id));
    const options = [...view.players.options];
    // State patches must leave an unchanged native select alone while its popup is open.
    if (options.length !== eligible.length || eligible.some(([id, player], i) =>
      options[i]?.value !== id || options[i]?.text !== player.name)) {
      const previous = view.players.value;
      view.players.replaceChildren(...eligible.map(([id, player]) => new Option(player.name, id)));
      if (eligible.some(([id]) => id === previous)) view.players.value = previous;
    }

    const lockLabel = area.locked ? '解锁' : '锁定';
    if (view.lock.textContent !== lockLabel) view.lock.textContent = lockLabel;
    view.lock.disabled = !this.connected || this.pending;
    view.add.disabled = view.lock.disabled || !eligible.length;
    view.players.disabled = view.add.disabled;
  }
}
