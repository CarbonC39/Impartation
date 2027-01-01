import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  WorldOverlayHost,
  clampOverlayPosition,
  projectWorldToViewport,
  type CameraProjection,
  type CanvasRect,
} from '../../frontend/src/overlay/worldOverlayHost.js';
import { ModalHost, type ModalControls } from '../../frontend/src/overlay/modalHost.js';
import {
  InputRouter,
  isEditableTarget,
  type InputRouterDocument,
} from '../../frontend/src/overlay/inputRouter.js';
import { mountPluginStyle } from '../../frontend/src/plugins/styles.js';

class FakeClassList {
  private readonly tokens = new Set<string>();

  add(...names: string[]): void {
    for (const name of names) this.tokens.add(name);
  }

  remove(...names: string[]): void {
    for (const name of names) this.tokens.delete(name);
  }

  contains(name: string): boolean {
    return this.tokens.has(name);
  }
}

class FakeElement {
  readonly tagName: string;
  readonly style: Record<string, string> = {};
  readonly classList = new FakeClassList();
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  hidden = false;
  textContent = '';
  type = '';
  isContentEditable = false;
  offsetWidth = 0;
  offsetHeight = 0;

  constructor(tag: string, readonly ownerDocument: FakeDocument) {
    this.tagName = tag.toUpperCase();
  }

  get id(): string {
    return this.attributes.get('id') ?? '';
  }

  set id(value: string) {
    this.attributes.set('id', value);
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(value: string) {
    this.attributes.set('class', value);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of [...this.children]) {
      child.parentElement = null;
    }
    this.children.length = 0;
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  click(): void {
    const event = new Event('click');
    for (const listener of [...(this.listeners.get('click') ?? [])]) {
      listener(event);
    }
  }

  findByClass(className: string): FakeElement | undefined {
    const classes = this.className.split(/\s+/).filter(Boolean);
    if (classes.includes(className)) return this;
    for (const child of this.children) {
      const found = child.findByClass(className);
      if (found) return found;
    }
    return undefined;
  }
}

class FakeDocument {
  readonly body: FakeElement;

  constructor() {
    this.body = new FakeElement('body', this);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
}

function asHtmlElement(element: FakeElement): HTMLElement {
  return element as unknown as HTMLElement;
}

function createKeydownEvent(
  key: string,
  options: { isComposing?: boolean; defaultPrevented?: boolean } = {},
): Event & { key: string; isComposing: boolean } {
  const event = new Event('keydown', { cancelable: true }) as Event & {
    key: string;
    isComposing: boolean;
  };
  event.key = key;
  event.isComposing = options.isComposing ?? false;
  if (options.defaultPrevented) {
    event.preventDefault();
  }
  return event;
}

test('projectWorldToViewport matches Phaser 4 Camera.preRender across zoom, scroll, and canvas scaling', () => {
  const baseRect: CanvasRect = { left: 0, top: 0, width: 800, height: 600 };

  // zoom = 1, zero scroll
  const cam1: CameraProjection = {
    scrollX: 0,
    scrollY: 0,
    zoomX: 1,
    zoomY: 1,
    width: 800,
    height: 600,
    originX: 0.5,
    originY: 0.5,
  };
  assert.deepEqual(projectWorldToViewport(120, 240, cam1, baseRect), {
    x: 120,
    y: 240,
    visible: true,
  });

  // zoom = 3, non-zero scroll: camera center (scroll + origin) maps to canvas center,
  // and +16 world px maps to +48 screen px.
  const cam3: CameraProjection = {
    scrollX: 100,
    scrollY: 50,
    zoomX: 3,
    zoomY: 3,
    width: 800,
    height: 600,
    originX: 0.5,
    originY: 0.5,
  };
  assert.deepEqual(projectWorldToViewport(500, 350, cam3, baseRect), {
    x: 400,
    y: 300,
    visible: true,
  });
  assert.deepEqual(projectWorldToViewport(516, 334, cam3, baseRect), {
    x: 448,
    y: 252,
    visible: true,
  });

  // zoom = 0.75, non-zero scroll
  const cam075: CameraProjection = {
    scrollX: 200,
    scrollY: 100,
    zoomX: 0.75,
    zoomY: 0.75,
    width: 800,
    height: 600,
    originX: 0.5,
    originY: 0.5,
  };
  assert.deepEqual(projectWorldToViewport(680, 440, cam075, baseRect), {
    x: 460,
    y: 330,
    visible: true,
  });

  // DPR / CSS canvas scaling with non-zero canvas viewport offset
  const scaledCamera: CameraProjection = {
    scrollX: 40,
    scrollY: 20,
    zoomX: 2,
    zoomY: 2,
    width: 1600,
    height: 1200,
    originX: 0.5,
    originY: 0.5,
  };
  const scaledRect: CanvasRect = { left: 24, top: 48, width: 800, height: 600 };
  // Camera center (40 + 800 = 840, 20 + 600 = 620) -> sx = 800, sy = 600 -> CSS (24 + 400, 48 + 300)
  assert.deepEqual(projectWorldToViewport(840, 620, scaledCamera, scaledRect), {
    x: 424,
    y: 348,
    visible: true,
  });
  // +50 world px at zoom 2 => +100 camera px => +50 CSS px at 0.5 DPR scale
  assert.deepEqual(projectWorldToViewport(890, 570, scaledCamera, scaledRect), {
    x: 474,
    y: 298,
    visible: true,
  });

  // Visibility boundaries with default 64px margin
  assert.equal(projectWorldToViewport(-64, 300, cam1, baseRect).visible, true);
  assert.equal(projectWorldToViewport(-64.5, 300, cam1, baseRect).visible, false);
  assert.equal(projectWorldToViewport(864, 300, cam1, baseRect).visible, true);
  assert.equal(projectWorldToViewport(864.5, 300, cam1, baseRect).visible, false);
  assert.equal(projectWorldToViewport(400, -65, cam1, baseRect).visible, false);
  assert.equal(projectWorldToViewport(400, 665, cam1, baseRect).visible, false);
  assert.equal(projectWorldToViewport(-10, 300, cam1, baseRect, 0).visible, false);
});

test('clampOverlayPosition anchors horizontally centered and bottom-aligned within viewport bounds', () => {
  // Unclamped center
  assert.deepEqual(clampOverlayPosition(400, 300, 120, 40, 800, 600), {
    x: 340,
    y: 260,
  });

  // Left and top edge clamping (default padding = 8)
  assert.deepEqual(clampOverlayPosition(10, 20, 120, 40, 800, 600), {
    x: 8,
    y: 8,
  });

  // Right and bottom edge clamping (default padding = 8)
  assert.deepEqual(clampOverlayPosition(795, 620, 120, 40, 800, 600), {
    x: 672,
    y: 552,
  });

  // Custom padding
  assert.deepEqual(clampOverlayPosition(0, 600, 100, 50, 800, 600, 16), {
    x: 16,
    y: 534,
  });

  // Oversized element stays safely pinned at padding
  assert.deepEqual(clampOverlayPosition(400, 300, 1000, 800, 800, 600, 12), {
    x: 12,
    y: 12,
  });
});

test('WorldOverlayHost syncs anchors with a single rect read per sync and handles visibility & cleanup', () => {
  const doc = new FakeDocument();
  const container = doc.createElement('div');
  const host = new WorldOverlayHost(asHtmlElement(container));
  assert.equal(container.style.pointerEvents, 'none');

  const promptEl = doc.createElement('button');
  promptEl.offsetWidth = 100;
  promptEl.offsetHeight = 32;
  const offscreenEl = doc.createElement('div');
  offscreenEl.offsetWidth = 80;
  offscreenEl.offsetHeight = 24;
  const clampedEl = doc.createElement('div');
  clampedEl.offsetWidth = 100;
  clampedEl.offsetHeight = 40;

  host.setAnchor('prompt', {
    element: asHtmlElement(promptEl),
    worldX: 400,
    worldY: 300,
    offsetY: -10,
    interactive: true,
  });
  host.setAnchor('offscreen', {
    element: asHtmlElement(offscreenEl),
    worldX: -500,
    worldY: 300,
    clampToViewport: false,
  });
  host.setAnchor('clamped', {
    element: asHtmlElement(clampedEl),
    worldX: -500,
    worldY: 10,
    clampToViewport: true,
  });

  assert.equal(promptEl.style.pointerEvents, 'auto');
  assert.equal(offscreenEl.style.pointerEvents, 'none');
  assert.equal(promptEl.style.position, 'fixed');
  assert.equal(promptEl.style.willChange, 'transform');
  assert.equal(promptEl.hidden, true);

  // Sync without camera keeps anchors hidden
  host.sync();
  assert.equal(promptEl.hidden, true);

  let rectReads = 0;
  const fakeCanvas = {
    getBoundingClientRect(): DOMRect {
      rectReads++;
      return { left: 0, top: 0, width: 800, height: 600 } as DOMRect;
    },
  } as unknown as HTMLCanvasElement;
  const camera: CameraProjection = {
    scrollX: 0,
    scrollY: 0,
    zoomX: 1,
    zoomY: 1,
    width: 800,
    height: 600,
    originX: 0.5,
    originY: 0.5,
  };
  host.attachCamera({
    getCamera: () => camera,
    getCanvas: () => fakeCanvas,
  });

  host.sync();
  assert.equal(rectReads, 1);
  assert.equal(promptEl.hidden, false);
  // Anchor (400, 290), size 100x32 => left 350, top 258
  assert.equal(promptEl.style.transform, 'translate3d(350px, 258px, 0)');
  assert.equal(offscreenEl.hidden, true);
  assert.equal(clampedEl.hidden, false);
  assert.equal(clampedEl.style.transform, 'translate3d(8px, 8px, 0)');

  // Explicit hidden update hides anchor immediately and survives sync
  host.updateAnchor('prompt', { hidden: true });
  assert.equal(promptEl.hidden, true);
  host.sync();
  assert.equal(rectReads, 2);
  assert.equal(promptEl.hidden, true);

  // Detach camera hides visible anchors
  host.detachCamera();
  assert.equal(clampedEl.hidden, true);

  // Dispose removes all anchors and is idempotent
  host.dispose();
  host.dispose();
  assert.equal(container.children.length, 0);
});

test('ModalHost manages modal lifecycle, re-entrant cleanup, stale controls, and hooks', () => {
  const doc = new FakeDocument();
  const root = doc.createElement('div');
  root.id = 'game-modal-root';

  const events: string[] = [];
  const stateChanges: Array<string | undefined> = [];
  const host = new ModalHost(asHtmlElement(root), {
    onOpen: id => events.push(`hook:open:${id}`),
    onClose: id => events.push(`hook:close:${id}`),
  });
  const unsubscribe = host.onStateChange(id => stateChanges.push(id));

  assert.equal(root.hidden, true);
  assert.equal(host.isOpen(), false);
  assert.equal(host.activeId(), undefined);

  const backdrop = root.findByClass('game-modal-backdrop')!;
  const dialog = root.findByClass('game-modal')!;
  const titleEl = root.findByClass('game-modal-title')!;
  const subtitleEl = root.findByClass('game-modal-subtitle')!;
  const closeButton = root.findByClass('game-modal-close')!;
  const bodyEl = root.findByClass('game-modal-body')!;
  const statusEl = root.findByClass('game-modal-status')!;

  assert.equal(dialog.getAttribute('role'), 'dialog');
  assert.equal(dialog.getAttribute('aria-modal'), 'true');
  assert.equal(closeButton.getAttribute('aria-label'), '关闭');
  assert.equal(statusEl.getAttribute('role'), 'status');
  assert.equal(statusEl.getAttribute('aria-live'), 'polite');
  assert.equal(statusEl.hidden, true);

  let firstControls: ModalControls | undefined;
  let firstCleanups = 0;
  let firstOnCloses = 0;

  host.open({
    id: 'board',
    title: '留言板',
    subtitle: '0 / 100 条',
    size: 'lg',
    panelId: 'board-panel',
    mount: (body, controls) => {
      firstControls = controls;
      const content = doc.createElement('p');
      content.textContent = 'board-content';
      body.append(asHtmlElement(content));
      return () => {
        firstCleanups++;
        events.push('cleanup:board');
      };
    },
    onClose: () => {
      firstOnCloses++;
      events.push('onClose:board');
    },
  });

  assert.equal(root.hidden, false);
  assert.equal(doc.body.classList.contains('modal-open'), true);
  assert.equal(host.isOpen(), true);
  assert.equal(host.isOpen('board'), true);
  assert.equal(host.isOpen('other'), false);
  assert.equal(host.activeId(), 'board');
  assert.equal(dialog.id, 'board-panel');
  assert.equal(dialog.getAttribute('data-modal-size'), 'lg');
  assert.equal(titleEl.textContent, '留言板');
  assert.equal(subtitleEl.textContent, '0 / 100 条');
  assert.equal(subtitleEl.hidden, false);
  assert.equal(bodyEl.children.length, 1);

  // Update controls
  firstControls!.setTitle('留言板（更新）');
  firstControls!.setSubtitle('3 / 100 条');
  firstControls!.setStatus('已发布');
  assert.equal(titleEl.textContent, '留言板（更新）');
  assert.equal(subtitleEl.textContent, '3 / 100 条');
  assert.equal(statusEl.textContent, '已发布');
  assert.equal(statusEl.hidden, false);

  firstControls!.setSubtitle(undefined);
  firstControls!.setStatus('');
  assert.equal(subtitleEl.hidden, true);
  assert.equal(statusEl.hidden, true);

  // close(wrongId) is a no-op
  assert.equal(host.close('wrong-id'), false);
  assert.equal(host.activeId(), 'board');
  assert.equal(firstCleanups, 0);

  // Opening a second modal cleans up the first exactly once
  let secondCleanups = 0;
  let secondOnCloses = 0;
  host.open({
    id: 'pomodoro',
    title: '共享计时',
    size: 'sm',
    mount: (body, controls) => {
      const content = doc.createElement('div');
      body.append(asHtmlElement(content));
      return () => {
        secondCleanups++;
        events.push('cleanup:pomodoro');
        // Re-entrant close inside cleanup must remain idempotent
        controls.close();
        host.close('pomodoro');
      };
    },
    onClose: () => {
      secondOnCloses++;
      events.push('onClose:pomodoro');
    },
  });

  assert.equal(firstCleanups, 1);
  assert.equal(firstOnCloses, 1);
  assert.equal(host.activeId(), 'pomodoro');
  assert.equal(dialog.id, '');
  assert.equal(dialog.getAttribute('data-modal-size'), 'sm');
  assert.equal(titleEl.textContent, '共享计时');
  assert.equal(bodyEl.children.length, 1);

  // Stale controls from first modal are ignored
  firstControls!.setTitle('stale');
  firstControls!.setStatus('stale');
  firstControls!.close();
  assert.equal(titleEl.textContent, '共享计时');
  assert.equal(statusEl.hidden, true);
  assert.equal(host.activeId(), 'pomodoro');

  // Closing active modal runs cleanup + onClose once even with re-entrant close()
  assert.equal(host.close('pomodoro'), true);
  assert.equal(host.close('pomodoro'), false);
  assert.equal(secondCleanups, 1);
  assert.equal(secondOnCloses, 1);
  assert.equal(root.hidden, true);
  assert.equal(bodyEl.children.length, 0);
  assert.equal(doc.body.classList.contains('modal-open'), false);
  assert.equal(host.isOpen(), false);

  assert.deepEqual(events, [
    'hook:open:board',
    'cleanup:board',
    'onClose:board',
    'hook:close:board',
    'hook:open:pomodoro',
    'cleanup:pomodoro',
    'onClose:pomodoro',
    'hook:close:pomodoro',
  ]);
  assert.deepEqual(stateChanges, ['board', undefined, 'pomodoro', undefined]);

  // Backdrop click and close button click close active modals
  host.open({ id: 'via-backdrop', title: 'Backdrop', mount: () => {} });
  backdrop.click();
  assert.equal(host.isOpen(), false);

  host.open({ id: 'via-button', title: 'Button', mount: () => {} });
  closeButton.click();
  assert.equal(host.isOpen(), false);

  // Failing mount cleans up cleanly and rethrows
  assert.throws(() => {
    host.open({
      id: 'broken',
      title: 'Broken',
      mount: body => {
        body.append(asHtmlElement(doc.createElement('span')));
        throw new Error('mount-failed');
      },
    });
  }, /mount-failed/);
  assert.equal(host.isOpen(), false);
  assert.equal(root.hidden, true);
  assert.equal(bodyEl.children.length, 0);
  assert.equal(doc.body.classList.contains('modal-open'), false);

  // Dispose closes active modal, clears DOM, and is idempotent
  let disposedCleanup = 0;
  host.open({
    id: 'final',
    title: 'Final',
    mount: () => () => { disposedCleanup++; },
  });

  // setSuppressed hides modal visually and unblocks map input while keeping session mounted
  assert.equal(host.isBlockingMapInput(), true);
  host.setSuppressed(true);
  assert.equal(host.isOpen('final'), true);
  assert.equal(host.isBlockingMapInput(), false);
  assert.equal(root.hidden, true);
  assert.equal(doc.body.classList.contains('modal-open'), false);
  assert.equal(disposedCleanup, 0);

  host.setSuppressed(false);
  assert.equal(host.isBlockingMapInput(), true);
  assert.equal(root.hidden, false);
  assert.equal(doc.body.classList.contains('modal-open'), true);

  host.setSuppressed(true);
  unsubscribe();
  host.dispose();
  host.dispose();
  assert.equal(disposedCleanup, 1);
  assert.equal(host.isOpen(), false);
  assert.equal(host.isBlockingMapInput(), false);
  assert.equal(root.hidden, true);
  assert.equal(root.children.length, 0);
  assert.equal(doc.body.classList.contains('modal-open'), false);
});

test('isEditableTarget distinguishes text controls from non-text controls', () => {
  const doc = new FakeDocument();
  const makeTarget = (tag: string, props: { type?: string; isContentEditable?: boolean } = {}) => {
    const el = doc.createElement(tag);
    if (props.type !== undefined) el.type = props.type;
    if (props.isContentEditable !== undefined) el.isContentEditable = props.isContentEditable;
    return el as unknown as EventTarget;
  };

  assert.equal(isEditableTarget(null), false);
  assert.equal(isEditableTarget(makeTarget('canvas')), false);
  assert.equal(isEditableTarget(makeTarget('div')), false);
  assert.equal(isEditableTarget(makeTarget('button')), false);

  assert.equal(isEditableTarget(makeTarget('textarea')), true);
  assert.equal(isEditableTarget(makeTarget('select')), true);
  assert.equal(isEditableTarget(makeTarget('iframe')), true);
  assert.equal(isEditableTarget(makeTarget('div', { isContentEditable: true })), true);

  assert.equal(isEditableTarget(makeTarget('input')), true);
  assert.equal(isEditableTarget(makeTarget('input', { type: 'text' })), true);
  assert.equal(isEditableTarget(makeTarget('input', { type: 'password' })), true);
  assert.equal(isEditableTarget(makeTarget('input', { type: 'search' })), true);
  assert.equal(isEditableTarget(makeTarget('input', { type: 'checkbox' })), false);
  assert.equal(isEditableTarget(makeTarget('input', { type: 'radio' })), false);
  assert.equal(isEditableTarget(makeTarget('input', { type: 'button' })), false);
  assert.equal(isEditableTarget(makeTarget('input', { type: 'submit' })), false);
  assert.equal(isEditableTarget(makeTarget('input', { type: 'reset' })), false);
  assert.equal(isEditableTarget(makeTarget('input', { type: 'range' })), false);
});

test('InputRouter enforces focus/IME/modal priority, interact precedence, and Escape order', () => {
  const doc = new FakeDocument();
  const win = new EventTarget();
  let mapOpen = true;
  let modalOpen = false;
  let toolWindowOpen = false;
  let auxOpen = false;
  let hasPrimaryEntry = false;
  let hidden = false;
  let focused = true;
  let activeElement: EventTarget | null = doc.createElement('canvas') as unknown as EventTarget;

  const events: string[] = [];
  const targetDocument: InputRouterDocument = {
    get hidden() { return hidden; },
    get activeElement() { return activeElement; },
    hasFocus: () => focused,
  };

  const router = new InputRouter({
    isMapOpen: () => mapOpen,
    isModalOpen: () => modalOpen,
    closeToolWindow: () => {
      if (!toolWindowOpen) return false;
      toolWindowOpen = false;
      events.push('closeToolWindow');
      return true;
    },
    closeModal: () => {
      if (!modalOpen) return false;
      modalOpen = false;
      events.push('closeModal');
      return true;
    },
    closeAuxiliaryLayers: () => {
      if (!auxOpen) return false;
      auxOpen = false;
      events.push('closeAux');
      return true;
    },
    activatePrimaryEntry: () => {
      if (!hasPrimaryEntry) return false;
      events.push('primary');
      return true;
    },
    activateFallbackAction: () => {
      events.push('fallback');
    },
    focusMapCanvas: () => {
      events.push('focusCanvas');
    },
    targetWindow: win,
    targetDocument,
  });

  // Baseline map input allowed
  assert.equal(router.canReceiveMapInput(), true);

  // Blocked while modal is open
  modalOpen = true;
  assert.equal(router.canReceiveMapInput(), false);
  router.handlePrimaryInteract();
  assert.deepEqual(events, []);
  modalOpen = false;

  // Blocked while editable target is focused
  const input = doc.createElement('input');
  input.type = 'text';
  activeElement = input as unknown as EventTarget;
  assert.equal(router.canReceiveMapInput(), false);

  const checkbox = doc.createElement('input');
  checkbox.type = 'checkbox';
  activeElement = checkbox as unknown as EventTarget;
  assert.equal(router.canReceiveMapInput(), true);

  // Blocked while IME composing
  win.dispatchEvent(new Event('compositionstart'));
  assert.equal(router.canReceiveMapInput(), false);
  win.dispatchEvent(new Event('compositionend'));
  assert.equal(router.canReceiveMapInput(), true);

  // Blocked when map closed, document hidden, or unfocused
  mapOpen = false;
  assert.equal(router.canReceiveMapInput(), false);
  mapOpen = true;
  hidden = true;
  assert.equal(router.canReceiveMapInput(), false);
  hidden = false;
  focused = false;
  assert.equal(router.canReceiveMapInput(), false);
  focused = true;

  // handlePrimaryInteract prefers primary world entry over fallback action
  hasPrimaryEntry = true;
  router.handlePrimaryInteract();
  assert.deepEqual(events, ['primary']);

  // Falls back cleanly when no world entry is active
  hasPrimaryEntry = false;
  router.handlePrimaryInteract();
  assert.deepEqual(events, ['primary', 'fallback']);

  // Escape closes toolWindow BEFORE modal and auxiliary layers
  events.length = 0;
  toolWindowOpen = true;
  modalOpen = true;
  auxOpen = true;
  const escTool = createKeydownEvent('Escape');
  win.dispatchEvent(escTool);
  assert.equal(escTool.defaultPrevented, true);
  assert.equal(toolWindowOpen, false);
  assert.equal(modalOpen, true);
  assert.equal(auxOpen, true);
  assert.deepEqual(events, ['closeToolWindow', 'focusCanvas']);

  // Escape closes open modal BEFORE auxiliary layers
  events.length = 0;
  modalOpen = true;
  auxOpen = true;
  const esc1 = createKeydownEvent('Escape');
  win.dispatchEvent(esc1);
  assert.equal(esc1.defaultPrevented, true);
  assert.equal(modalOpen, false);
  assert.equal(auxOpen, true);
  assert.deepEqual(events, ['closeModal', 'focusCanvas']);

  // Next Escape closes auxiliary layers
  events.length = 0;
  const esc2 = createKeydownEvent('Escape');
  win.dispatchEvent(esc2);
  assert.equal(esc2.defaultPrevented, true);
  assert.equal(auxOpen, false);
  assert.deepEqual(events, ['closeAux', 'focusCanvas']);

  // Escape does nothing when neither modal nor auxiliary layers are open
  events.length = 0;
  const esc3 = createKeydownEvent('Escape');
  win.dispatchEvent(esc3);
  assert.equal(esc3.defaultPrevented, false);
  assert.deepEqual(events, []);

  // Escape ignored during IME composition
  modalOpen = true;
  win.dispatchEvent(new Event('compositionstart'));
  const escComposing = createKeydownEvent('Escape');
  win.dispatchEvent(escComposing);
  assert.equal(escComposing.defaultPrevented, false);
  assert.equal(modalOpen, true);
  win.dispatchEvent(new Event('compositionend'));

  const escEventComposing = createKeydownEvent('Escape', { isComposing: true });
  win.dispatchEvent(escEventComposing);
  assert.equal(escEventComposing.defaultPrevented, false);
  assert.equal(modalOpen, true);

  // Dispose removes listeners idempotently
  router.dispose();
  router.dispose();
  assert.equal(router.canReceiveMapInput(), false);
  const escAfterDispose = createKeydownEvent('Escape');
  win.dispatchEvent(escAfterDispose);
  assert.equal(escAfterDispose.defaultPrevented, false);
  assert.equal(modalOpen, true);
});

test('mountPluginStyle inserts after direct host <style> elements and prepends when none exist', async () => {
  type FakeNode = {
    tagName: string;
    rel?: string;
    href?: string;
    listeners: Map<string, Set<() => void>>;
    addEventListener(type: string, fn: () => void): void;
    remove(): void;
    after(node: FakeNode): void;
  };

  function makeShadowRoot(initialTags: string[]) {
    const children: FakeNode[] = [];
    const makeNode = (tagName: string): FakeNode => {
      const node: FakeNode = {
        tagName,
        listeners: new Map(),
        addEventListener(type, fn) {
          let set = this.listeners.get(type);
          if (!set) {
            set = new Set();
            this.listeners.set(type, set);
          }
          set.add(fn);
        },
        remove() {
          const idx = children.indexOf(node);
          if (idx >= 0) children.splice(idx, 1);
        },
        after(other) {
          const idx = children.indexOf(node);
          if (idx >= 0) children.splice(idx + 1, 0, other);
        },
      };
      return node;
    };
    for (const tag of initialTags) children.push(makeNode(tag));
    const root = {
      ownerDocument: {
        createElement(tag: string) {
          return makeNode(tag.toUpperCase());
        },
      },
      children,
      prepend(node: FakeNode) {
        children.unshift(node);
      },
    };
    return { root: root as unknown as ShadowRoot, children };
  }

  // ToolWindow ShadowRoot: host <style> elements stay before plugin <link> so @layer reset/layout precede @layer components.
  const withHostStyle = makeShadowRoot(['STYLE', 'STYLE', 'DIV', 'DIV']);
  const controller1 = new AbortController();
  const loading1 = mountPluginStyle(withHostStyle.root, '/api/plugins/p/style.css?v=1', controller1.signal);
  assert.deepEqual(withHostStyle.children.map(n => n.tagName), ['STYLE', 'STYLE', 'LINK', 'DIV', 'DIV']);
  const link1 = withHostStyle.children[2]!;
  for (const fn of link1.listeners.get('load') ?? []) fn();
  await loading1;
  controller1.abort();
  assert.deepEqual(withHostStyle.children.map(n => n.tagName), ['STYLE', 'STYLE', 'DIV', 'DIV']);

  // Standard plugin panel ShadowRoot without host <style>: prepends <link> before content.
  const withoutHostStyle = makeShadowRoot(['DIV']);
  const controller2 = new AbortController();
  const loading2 = mountPluginStyle(withoutHostStyle.root, '/api/plugins/p/style.css?v=1', controller2.signal);
  assert.deepEqual(withoutHostStyle.children.map(n => n.tagName), ['LINK', 'DIV']);
  const link2 = withoutHostStyle.children[0]!;
  for (const fn of link2.listeners.get('load') ?? []) fn();
  await loading2;
  controller2.abort();
  assert.deepEqual(withoutHostStyle.children.map(n => n.tagName), ['DIV']);
});
