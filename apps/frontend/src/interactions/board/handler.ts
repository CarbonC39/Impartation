import type { Room } from '@colyseus/sdk';
import { boardPostSchema, type SpaceProtocol, type Zone } from '@impartation/shared';
import type { InteractionSurfaces } from '../surfaces';
import type { ModalControls, ModalHost } from '../../overlay/modalHost';
import { ModalInteraction } from '../panel';

// Trash icon: pixelarticons (MIT, © 2019 Gerrit Halfmann), https://github.com/halfmage/pixelarticons
const TRASH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16 2v4h6v2h-2v14H4V8H2V6h6V2h8zm-2 2h-4v2h4V4zm0 4H6v12h12V8h-4zm-5 2h2v8H9v-8zm6 0h-2v8h2v-8z"/></svg>';

interface MountedBoardView {
  notes: HTMLOListElement;
  text: HTMLTextAreaElement;
  post: HTMLButtonElement;
  controls: ModalControls;
}

export class BoardInteraction extends ModalInteraction {
  private mountedView?: MountedBoardView;
  private notesKey = '';

  constructor(room: Room<SpaceProtocol>, modalHost: ModalHost | InteractionSurfaces) {
    super(room, modalHost, {
      id: 'board',
      label: '留言板',
      icon: 'board',
      title: '留言板',
      panelId: 'board-panel',
      modernPlacement: () => ({ mode: 'drawer' }),
      size: 'md',
    });
  }

  override setZone(zone: Zone | undefined) {
    if (this.mountedView && this.current !== zone) {
      this.mountedView.text.value = '';
      this.notesKey = '';
    }
    super.setZone(zone);
  }

  protected mount(body: HTMLElement, controls: ModalControls): () => void {
    const doc = body.ownerDocument ?? document;
    const container = doc.createElement('div');
    container.id = 'board-body';

    const notes = doc.createElement('ol');
    notes.id = 'board-notes';
    notes.setAttribute('aria-label', '已发布留言');

    const form = doc.createElement('form');
    form.id = 'board-form';

    const label = doc.createElement('label');
    label.htmlFor = 'board-text';
    label.textContent = '留言';

    const text = doc.createElement('textarea');
    text.id = 'board-text';
    text.maxLength = 500;
    text.rows = 3;
    text.required = true;

    const post = doc.createElement('button');
    post.id = 'board-post';
    post.className = 'primary';
    post.type = 'submit';
    post.textContent = '发布';

    form.append(label, text, post);
    container.append(notes, form);
    body.append(container);

    const controller = new AbortController();
    const options = { signal: controller.signal };

    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!this.current || !this.connected || this.pending) return;
      const payload = boardPostSchema.safeParse({ resourceId: this.current.resourceId, text: text.value });
      if (!payload.success) {
        controls.setStatus('请输入 1–500 字留言');
        return;
      }
      void this.run(() => this.room.request('boardPost', payload.data), () => {
        text.value = '';
      });
    }, options);

    notes.addEventListener('click', event => {
      const target = event.target;
      const button = target instanceof Element ? target.closest<HTMLButtonElement>('button[data-note-id]') : null;
      if (!button?.dataset.noteId || !this.current) return;
      const payload = { resourceId: this.current.resourceId, id: button.dataset.noteId };
      void this.run(() => this.room.request('boardDelete', payload));
    }, options);

    this.notesKey = '';
    this.mountedView = { notes, text, post, controls };

    return () => {
      controller.abort();
      this.mountedView = undefined;
      this.notesKey = '';
    };
  }

  protected render() {
    const view = this.mountedView;
    if (!view) return;
    view.text.disabled = !this.connected || this.pending;
    view.post.disabled = !this.connected || this.pending;
    if (this.current?.kind !== 'board' || !this.room.state?.notes) return;
    const notes = [...this.room.state.notes.entries()]
      .filter(([, note]) => note.resourceId === this.current?.resourceId)
      .sort(([a, x], [b, y]) => x.createdAt - y.createdAt || a.localeCompare(b));
    const player = this.room.state.players.get(this.room.sessionId);
    const key = JSON.stringify([this.current.resourceId, this.connected, this.pending, player?.userId, player?.role, notes.map(([id]) => id)]);
    if (key === this.notesKey) return;
    this.notesKey = key;

    const doc = view.notes.ownerDocument ?? document;
    const children = notes.map(([id, note]) => {
      const item = doc.createElement('li');
      const meta = doc.createElement('small');
      meta.textContent = `${note.name} · ${new Date(note.createdAt).toLocaleString()}`;
      const body = doc.createElement('p');
      body.textContent = note.text;
      const row = doc.createElement('div');
      row.className = 'note-row';
      const content = doc.createElement('div');
      content.append(meta, body);
      row.append(content);
      item.append(row);
      if (player && (note.authorUserId === player.userId || player.role === 'admin')) {
        const button = doc.createElement('button');
        const label = note.authorUserId === player.userId ? '删除我的留言' : '管理员删除';
        button.type = 'button';
        button.className = 'note-delete';
        button.innerHTML = TRASH_SVG;
        button.setAttribute('aria-label', label);
        button.title = label;
        button.dataset.noteId = id;
        button.disabled = !this.connected || this.pending;
        row.append(button);
      }
      return item;
    });
    if (!children.length) {
      const empty = doc.createElement('li');
      empty.textContent = '还没有留言，写下第一条吧。';
      children.push(empty);
    }
    view.notes.replaceChildren(...children);
    view.controls.setSubtitle(`${notes.length} / 100 条`);
  }
}
