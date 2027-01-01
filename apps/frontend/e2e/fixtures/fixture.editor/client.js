export default {
  mount(body, controls, ctx) {
    const { signal } = ctx;
    const doc = body.ownerDocument;
    const data = doc.body.dataset;
    data.fixtureEditorMounts = String(Number(data.fixtureEditorMounts ?? 0) + 1);
    signal.addEventListener('abort', () => { data.fixtureEditorAborted = 'true'; }, { once: true });
    void ctx.open().then(result => { if (!signal.aborted) data.fixtureEditorServerCode = result.code; });

    const button = doc.createElement('button');
    button.textContent = '打开测试编辑器';
    body.append(button);
    button.addEventListener('click', () => {
      const handle = ctx.openToolWindow({ title: '测试编辑器', layout: 'maximized', input: 'tool' });
      const { screen, signal: windowSignal } = handle;
      windowSignal.addEventListener('abort', () => { data.fixtureWindowAborted = 'true'; }, { once: true });
      ctx.audio.duckMusic(0.5);

      const panel = doc.createElement('div');
      panel.className = 'fixture-ui';
      const editor = doc.createElement('textarea');
      editor.setAttribute('aria-label', '测试文本');
      const shortcuts = doc.createElement('button');
      shortcuts.textContent = '工具内快捷键';
      const layout = doc.createElement('button');
      layout.textContent = '还原尺寸';
      layout.addEventListener('click', () => handle.setMaximized(false), { signal: windowSignal });
      const menu = doc.createElement('div');
      menu.className = 'fixture-menu';
      menu.setAttribute('role', 'menu');
      menu.hidden = true;
      menu.textContent = '工具内菜单';
      shortcuts.addEventListener('click', () => { menu.hidden = false; }, { signal: windowSignal });
      panel.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.isComposing || menu.hidden) return;
        menu.hidden = true;
        event.preventDefault();
      }, { signal: windowSignal });
      panel.append(editor, shortcuts, layout, menu);
      screen.append(panel);

      const face = new FontFace('"fixture.editor-UI"', `url(${ctx.assetUrl('nested/ui.woff2')})`);
      void face.load().then(() => {
        if (!windowSignal.aborted) {
          doc.fonts.add(face);
          data.fixtureFontLoaded = 'true';
        }
      });
      windowSignal.addEventListener('abort', () => { doc.fonts.delete(face); }, { once: true });
    }, { signal });

    return () => { data.fixtureEditorCleanup = String(signal.aborted); };
  },
};
