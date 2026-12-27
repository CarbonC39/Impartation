import type {
  ClientPluginModule,
  ClientPluginToolWindowHandle,
  PluginEventMessage,
  PluginStageParticipant,
  WebTool,
} from '@impartation/shared';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseTool(value: unknown): WebTool | null {
  if (!isRecord(value)) return null;
  if (typeof value.resourceId !== 'string' || typeof value.url !== 'string') return null;
  const mode = value.mode === 'embed' || value.mode === 'external' ? value.mode : undefined;
  const allowSameOrigin = typeof value.allowSameOrigin === 'boolean' ? value.allowSameOrigin : undefined;
  const manualExternalOpen = typeof value.manualExternalOpen === 'boolean' ? value.manualExternalOpen : undefined;
  const fallback = value.fallback === 'external' ? 'external' : undefined;
  return {
    resourceId: value.resourceId,
    url: value.url,
    ...(mode ? { mode } : {}),
    ...(allowSameOrigin !== undefined ? { allowSameOrigin } : {}),
    ...(manualExternalOpen !== undefined ? { manualExternalOpen } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

function parseParticipants(value: unknown): PluginStageParticipant[] {
  if (!Array.isArray(value)) return [];
  const participants: PluginStageParticipant[] = [];
  for (const item of value) {
    if (
      isRecord(item)
      && typeof item.sessionId === 'string'
      && typeof item.joinedAt === 'number'
      && Number.isFinite(item.joinedAt)
    ) {
      participants.push({ sessionId: item.sessionId, joinedAt: item.joinedAt });
    }
  }
  return participants;
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

const STYLE_CSS = `
.web-plugin-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--ink);
}
.web-plugin-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.web-plugin-target {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  background: var(--cell, var(--soft));
  box-shadow: var(--px-flat);
}
.web-plugin-host {
  font-family: var(--pixel);
  font-size: 13px;
  font-weight: 700;
  color: var(--ink);
}
.web-plugin-url {
  font-size: 12px;
  line-height: 1.5;
  color: var(--ink2);
  overflow-wrap: anywhere;
}
.web-plugin-note {
  font-size: 12px;
  line-height: 1.55;
  color: var(--ink2);
}
.web-plugin-open-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  align-self: flex-start;
  min-height: 40px;
  padding: 8px 18px;
  text-decoration: none;
  font-weight: 700;
  font-size: 14px;
  background: var(--accent);
  color: var(--accent-ink, var(--ink));
  box-shadow: var(--px-sm);
  transition: transform .08s ease;
}
.web-plugin-open-link:hover {
  transform: translateY(-2px);
}
.web-plugin-open-link:active {
  transform: translateY(2px);
}
.web-plugin-notice {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  background: var(--soft);
  box-shadow: var(--px-flat);
}
.web-plugin-notice strong {
  font-size: 14px;
  color: var(--ink);
}
.web-plugin-notice code {
  font-family: var(--pixel);
  font-size: 12px;
  padding: 1px 5px;
  background: var(--field);
  color: var(--ink);
}
`;

export default {
  entry() {
    return {
      label: '网页工具',
      icon: 'web',
      title: '网页工具',
      size: 'sm',
    };
  },

  mount(body, controls, ctx) {
    const doc = body.ownerDocument ?? document;
    const style = doc.createElement('style');
    style.textContent = STYLE_CSS;

    const root = doc.createElement('div');
    root.className = 'web-plugin-root';

    const loading = doc.createElement('p');
    loading.className = 'web-plugin-note';
    loading.textContent = '正在读取工具入口…';
    root.append(loading);

    body.replaceChildren(style, root);

    let disposed = false;
    let unsubscribeEvent: (() => void) | undefined;
    let toolWindowHandle: ClientPluginToolWindowHandle | undefined;
    let frameEl: HTMLIFrameElement | undefined;
    let manualLinkEl: HTMLAnchorElement | undefined;
    let lastRevision = -1;

    const renderNotice = (heading: string, detail?: string) => {
      const box = doc.createElement('div');
      box.className = 'web-plugin-notice';
      const title = doc.createElement('strong');
      title.textContent = heading;
      box.append(title);
      if (detail) {
        const text = doc.createElement('p');
        text.className = 'web-plugin-note';
        text.textContent = detail;
        box.append(text);
      }
      root.replaceChildren(box);
    };

    const renderUnconfigured = () => {
      const box = doc.createElement('div');
      box.className = 'web-plugin-notice';

      const title = doc.createElement('strong');
      title.textContent = '此区域尚未配置工具地址';

      const hint = doc.createElement('p');
      hint.className = 'web-plugin-note';
      const pathCode = doc.createElement('code');
      pathCode.textContent = '<WORLD_DIR>/plugins/web/config.json';
      const envCode = doc.createElement('code');
      envCode.textContent = 'EXTERNAL_TOOLS';
      const resourceCode = doc.createElement('code');
      resourceCode.textContent = ctx.zone.resourceId;
      hint.append(
        '管理员可在 ',
        pathCode,
        '（或兼容环境变量 ',
        envCode,
        '）中为资源 ',
        resourceCode,
        ' 配置目标链接。',
      );

      box.append(title, hint);
      root.replaceChildren(box);
    };

    const renderLinkCard = (parsedUrl: URL) => {
      const card = doc.createElement('div');
      card.className = 'web-plugin-card';

      const target = doc.createElement('div');
      target.className = 'web-plugin-target';

      const host = doc.createElement('strong');
      host.className = 'web-plugin-host';
      host.textContent = parsedUrl.host;

      const preview = doc.createElement('p');
      preview.className = 'web-plugin-url';
      preview.textContent = parsedUrl.href;

      target.append(host, preview);

      const note = doc.createElement('p');
      note.className = 'web-plugin-note';
      note.textContent = '外部服务独立管理账号与内容，不会传递 Impartation 凭据';

      const openLink = doc.createElement('a');
      openLink.className = 'primary web-plugin-open-link';
      openLink.href = parsedUrl.href;
      openLink.target = '_blank';
      openLink.rel = 'noopener noreferrer';
      openLink.textContent = '在新标签页打开';

      card.append(target, note, openLink);
      root.replaceChildren(card);
    };

    void ctx.open().then(response => {
      if (disposed) return;
      if (!response.ok) {
        const message = response.message ?? '工具入口加载失败，请稍后重试';
        renderNotice('工具入口不可用', message);
        controls.setStatus(message);
        return;
      }

      if (typeof response.revision === 'number' && Number.isFinite(response.revision)) {
        lastRevision = response.revision;
      }

      const data = isRecord(response.data) ? response.data : {};
      const tool = parseTool(data.tool);
      const participants = parseParticipants(data.participants);

      if (!tool) {
        renderUnconfigured();
        return;
      }

      const parsedUrl = parseHttpUrl(tool.url);
      if (!parsedUrl) {
        renderNotice('工具地址无效', '仅支持不含内嵌凭据的 http/https 链接。');
        controls.setStatus('工具地址无效');
        return;
      }

      const mode = tool.mode ?? 'external';
      if (mode === 'embed' && ctx.openToolWindow) {
        toolWindowHandle = ctx.openToolWindow({
          title: '网页工具',
          onClose: () => controls.close(),
        });

        const frame = doc.createElement('iframe');
        frame.title = tool.resourceId;
        frame.src = parsedUrl.href;
        frame.referrerPolicy = 'no-referrer';
        const isCrossOrigin = parsedUrl.origin !== window.location.origin;
        const sandbox = `allow-scripts allow-forms allow-popups${tool.allowSameOrigin && isCrossOrigin ? ' allow-same-origin' : ''}`;
        frame.setAttribute('sandbox', sandbox);
        frameEl = frame;
        toolWindowHandle.screen.append(frame);

        const manualExternalOpen = tool.manualExternalOpen ?? (tool.fallback === 'external');
        if (manualExternalOpen) {
          const link = doc.createElement('a');
          link.className = 'tv-link';
          link.href = parsedUrl.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = '手动在新标签页打开';
          manualLinkEl = link;
          toolWindowHandle.links.append(link);
        }

        ctx.stage?.show(participants);
        unsubscribeEvent = ctx.onEvent((event: PluginEventMessage) => {
          if (disposed || event.event !== 'participants') return;
          if (event.revision <= lastRevision) return;
          lastRevision = event.revision;
          const payload = isRecord(event.payload) ? event.payload : undefined;
          ctx.stage?.update(parseParticipants(payload?.participants));
        });
        return;
      }

      renderLinkCard(parsedUrl);
    }).catch(() => {
      if (disposed) return;
      renderNotice('工具入口加载失败', '请检查连接后重试。');
      controls.setStatus('工具入口加载失败');
    });

    return () => {
      if (disposed) return;
      disposed = true;
      unsubscribeEvent?.();
      unsubscribeEvent = undefined;
      frameEl?.remove();
      frameEl = undefined;
      manualLinkEl?.remove();
      manualLinkEl = undefined;
      ctx.stage?.hide();
      const handle = toolWindowHandle;
      toolWindowHandle = undefined;
      handle?.close();
    };
  },
} satisfies ClientPluginModule;
