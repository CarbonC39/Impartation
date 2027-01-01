import type { ClientPluginModule, PluginEventMessage, Zone } from '@impartation/shared';
import { parseRandomProperties } from '../../packages/shared/src/official-plugins.js';
import {
  createRandomTimeline,
  formatActionLabel,
  formatActorLine,
  formatCoinSide,
  formatDefaultTitle,
  formatModeBadge,
  formatReadyHint,
  formatResultAnnouncement,
  formatResultSummary,
  parseRandomRollPayload,
  parseRandomSnapshot,
  RANDOM_COMMAND_ROLL,
  RANDOM_DEFAULT_CONFIG,
  RANDOM_EVENT_ROLLED,
  type RandomConfig,
  type RandomResult,
} from './shared.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

// Standard D6 pip coordinates on a 24x24 viewBox.
const D6_PIPS: Readonly<Record<number, readonly (readonly [number, number])[]>> = {
  1: [[12, 12]],
  2: [[7, 7], [17, 17]],
  3: [[7, 7], [12, 12], [17, 17]],
  4: [[7, 7], [17, 7], [7, 17], [17, 17]],
  5: [[7, 7], [17, 7], [12, 12], [7, 17], [17, 17]],
  6: [[7, 6.5], [17, 6.5], [7, 12], [17, 12], [7, 17.5], [17, 17.5]],
};

const ICON_PATHS = {
  dice: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1" fill="currentColor"/><circle cx="15.5" cy="8.5" r="1" fill="currentColor"/><circle cx="8.5" cy="15.5" r="1" fill="currentColor"/><circle cx="15.5" cy="15.5" r="1" fill="currentColor"/><circle cx="12" cy="12" r="1" fill="currentColor"/>',
  coin: '<circle cx="12" cy="12" r="9"/><path d="M12 7v10"/><path d="M9.5 9.5h5"/><path d="M9.5 14.5h5"/>',
  integer: '<line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
} as const;

function createSvgIcon(doc: Document, name: keyof typeof ICON_PATHS, className?: string): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', className ? `random-plugin-icon ${className}` : 'random-plugin-icon');
  svg.innerHTML = ICON_PATHS[name];
  return svg;
}

function createDieFaceSvg(doc: Document, value: number): SVGSVGElement | null {
  const pips = D6_PIPS[value];
  if (!pips) return null;
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', 'random-plugin-die-svg');
  for (const [cx, cy] of pips) {
    const dot = doc.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('cx', String(cx));
    dot.setAttribute('cy', String(cy));
    dot.setAttribute('r', '2.1');
    dot.setAttribute('fill', 'currentColor');
    svg.append(dot);
  }
  return svg;
}

function readZoneConfigSafe(zone: Zone): RandomConfig {
  try {
    return parseRandomProperties(zone.properties);
  } catch {
    return { ...RANDOM_DEFAULT_CONFIG };
  }
}

function createOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `rnd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function readZoneTitle(zone: Zone, config: RandomConfig): string {
  const custom = typeof zone.properties.title === 'string' ? zone.properties.title.trim() : '';
  return custom || formatDefaultTitle(config);
}

export default {
  entry(zone) {
    const config = readZoneConfigSafe(zone);
    const label = formatDefaultTitle(config);
    return {
      label,
      icon: config.mode === 'dice' ? 'dice' : config.mode === 'coin' ? 'coin' : 'integer',
      title: readZoneTitle(zone, config),
      size: 'sm',
    };
  },

  mount(body, controls, ctx) {
    const doc = body.ownerDocument ?? document;
    const { signal } = ctx;
    const timeline = createRandomTimeline();

    let config: RandomConfig = readZoneConfigSafe(ctx.zone);
    let disposed = false;
    let loading = true;
    let pendingRoll = false;
    let historyExpanded = false;
    let resyncPromise: Promise<void> | undefined;
    let resyncQueued = false;
    let lastRenderedRevision = 0;
    let unsubscribeEvent: (() => void) | undefined;

    const applyHeader = () => {
      controls.setTitle(readZoneTitle(ctx.zone, config));
      controls.setSubtitle(formatModeBadge(config));
    };
    applyHeader();

    // Root container
    const root = doc.createElement('div');
    root.className = 'random-plugin-root';

    // Result stage (flat tinted card, no nested border)
    const stage = doc.createElement('div');
    stage.className = 'random-plugin-stage';

    const stageContent = doc.createElement('div');
    stageContent.className = 'random-plugin-stage-content';

    const actorLine = doc.createElement('p');
    actorLine.className = 'random-plugin-actor';

    const srAnnounce = doc.createElement('span');
    srAnnounce.className = 'random-plugin-sr-only';
    srAnnounce.setAttribute('aria-live', 'polite');
    srAnnounce.setAttribute('aria-atomic', 'true');

    stage.append(stageContent, actorLine, srAnnounce);

    // Primary action row (keeps primary CTA in one fixed position)
    const actionBtn = doc.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'random-plugin-primary';
    actionBtn.disabled = true;

    const actionIconSlot = doc.createElement('span');
    actionIconSlot.className = 'random-plugin-btn-icon';
    const actionLabel = doc.createElement('span');
    actionBtn.append(actionIconSlot, actionLabel);

    // Error / retry notice (shown only when initial open fails)
    const errorBox = doc.createElement('div');
    errorBox.className = 'random-plugin-error';
    errorBox.hidden = true;
    const errorText = doc.createElement('p');
    const retryBtn = doc.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'random-plugin-secondary';
    retryBtn.textContent = '重新加载';
    errorBox.append(errorText, retryBtn);

    // Collapsible history section
    const historySection = doc.createElement('section');
    historySection.className = 'random-plugin-history';
    historySection.setAttribute('aria-label', '最近记录');

    const historyToggle = doc.createElement('button');
    historyToggle.type = 'button';
    historyToggle.className = 'random-plugin-history-toggle';
    historyToggle.setAttribute('aria-expanded', 'false');

    const historyToggleLeft = doc.createElement('span');
    historyToggleLeft.className = 'random-plugin-history-title';
    const historyTitleText = doc.createElement('span');
    historyTitleText.textContent = '最近记录';
    const historyCount = doc.createElement('span');
    historyCount.className = 'random-plugin-history-count';
    historyCount.textContent = '0';
    historyToggleLeft.append(historyTitleText, historyCount);

    const historyToggleRight = doc.createElement('span');
    historyToggleRight.className = 'random-plugin-history-state';
    const historyToggleText = doc.createElement('span');
    historyToggleText.textContent = '展开';
    const historyChevron = createSvgIcon(doc, 'chevronDown', 'random-plugin-chevron');
    historyToggleRight.append(historyToggleText, historyChevron);
    historyToggle.append(historyToggleLeft, historyToggleRight);

    const historyPanel = doc.createElement('div');
    historyPanel.className = 'random-plugin-history-panel';
    historyPanel.hidden = true;

    const historyEmpty = doc.createElement('p');
    historyEmpty.className = 'random-plugin-history-empty';
    historyEmpty.textContent = '暂无记录';

    const historyList = doc.createElement('ol');
    historyList.className = 'random-plugin-history-list';
    historyPanel.append(historyEmpty, historyList);
    historySection.append(historyToggle, historyPanel);

    root.append(stage, errorBox, actionBtn, historySection);
    body.replaceChildren(root);

    const updateActionButton = () => {
      const modeIcon = config.mode === 'coin' ? 'coin' : config.mode === 'integer' ? 'integer' : 'dice';
      actionIconSlot.replaceChildren(createSvgIcon(doc, modeIcon));
      const hasResult = timeline.getLatest() !== undefined;
      actionLabel.textContent = pendingRoll ? '投掷中…' : formatActionLabel(config, hasResult);
      actionBtn.disabled = loading || pendingRoll || !ctx.isConnected();
      actionBtn.setAttribute('aria-busy', pendingRoll ? 'true' : 'false');
    };

    const renderEmptyStage = () => {
      const wrap = doc.createElement('div');
      wrap.className = 'random-plugin-empty';
      const iconName = config.mode === 'coin' ? 'coin' : config.mode === 'integer' ? 'integer' : 'dice';
      wrap.append(createSvgIcon(doc, iconName, 'random-plugin-empty-icon'));
      const hint = doc.createElement('p');
      hint.className = 'random-plugin-hint';
      hint.textContent = loading ? '正在同步状态…' : formatReadyHint(config);
      wrap.append(hint);
      stageContent.replaceChildren(wrap);
      actorLine.textContent = '';
    };

    const renderDiceStage = (result: RandomResult) => {
      const usePips = config.mode === 'dice' && config.sides === 6 && result.values.length <= 6;
      const isSingle = result.values.length === 1;
      const row = doc.createElement('div');
      row.className = isSingle ? 'random-plugin-dice-row is-single' : 'random-plugin-dice-row';

      result.values.forEach((value, idx) => {
        if (idx > 0 && !usePips) {
          const plus = doc.createElement('span');
          plus.className = 'random-plugin-plus';
          plus.setAttribute('aria-hidden', 'true');
          plus.textContent = '+';
          row.append(plus);
        }
        const chip = doc.createElement('span');
        chip.className = usePips ? 'random-plugin-die is-pips' : 'random-plugin-die';
        const pipSvg = usePips ? createDieFaceSvg(doc, value) : null;
        if (pipSvg) {
          chip.append(pipSvg);
          const srVal = doc.createElement('span');
          srVal.className = 'random-plugin-sr-only';
          srVal.textContent = String(value);
          chip.append(srVal);
        } else {
          chip.textContent = String(value);
        }
        row.append(chip);
      });

      const parts: Node[] = [row];
      if (!isSingle) {
        const equation = doc.createElement('p');
        equation.className = 'random-plugin-equation';
        equation.textContent = result.values.join(' + ');

        const total = doc.createElement('strong');
        total.className = 'random-plugin-total';
        total.textContent = String(result.total ?? result.values.reduce((sum, n) => sum + n, 0));
        parts.push(equation, total);
      } else {
        const singleLabel = doc.createElement('strong');
        singleLabel.className = 'random-plugin-total';
        singleLabel.textContent = `${result.values[0]} 点`;
        parts.push(singleLabel);
      }

      stageContent.replaceChildren(...parts);
    };

    const renderCoinStage = (result: RandomResult) => {
      const isHeads = result.values[0] === 1;
      const coin = doc.createElement('div');
      coin.className = isHeads ? 'random-plugin-coin is-heads' : 'random-plugin-coin is-tails';
      coin.textContent = formatCoinSide(result.values[0] ?? 0);
      stageContent.replaceChildren(coin);
    };

    const renderIntegerStage = (result: RandomResult) => {
      const num = doc.createElement('strong');
      num.className = 'random-plugin-integer';
      num.textContent = String(result.values[0] ?? 0);
      const caption = doc.createElement('span');
      caption.className = 'random-plugin-range-caption';
      caption.textContent = `区间 ${config.min}–${config.max}`;
      stageContent.replaceChildren(num, caption);
    };

    const triggerPopAnimation = () => {
      if (prefersReducedMotion()) return;
      stageContent.classList.remove('is-pop');
      // Force reflow so consecutive rolls replay the brief pop cleanly.
      void stageContent.offsetWidth;
      stageContent.classList.add('is-pop');
    };

    const renderLatest = (animate: boolean) => {
      const latest = timeline.getLatest();
      if (!latest) {
        lastRenderedRevision = 0;
        renderEmptyStage();
        return;
      }

      if (latest.revision !== lastRenderedRevision) {
        lastRenderedRevision = latest.revision;
        if (latest.mode === 'coin') renderCoinStage(latest);
        else if (latest.mode === 'integer') renderIntegerStage(latest);
        else renderDiceStage(latest);

        actorLine.textContent = formatActorLine(latest.actorName, latest.mode);
        if (animate) {
          srAnnounce.textContent = formatResultAnnouncement(latest);
          triggerPopAnimation();
        }
      }
    };

    const renderHistory = () => {
      const history = timeline.getHistory();
      historyCount.textContent = String(history.length);
      historyEmpty.hidden = history.length > 0;
      historyList.hidden = history.length === 0;

      // Preserve scroll position when other players append new records.
      const prevScrollTop = historyList.scrollTop;
      const items = history.map(entry => {
        const li = doc.createElement('li');
        li.className = 'random-plugin-history-item';

        const summary = doc.createElement('span');
        summary.className = 'random-plugin-history-result';
        summary.textContent = formatResultSummary(entry);

        const meta = doc.createElement('span');
        meta.className = 'random-plugin-history-meta';
        meta.textContent = `${entry.actorName} · ${formatTime(entry.createdAt)}`;

        li.append(summary, meta);
        return li;
      });
      historyList.replaceChildren(...items);
      if (prevScrollTop > 0) {
        historyList.scrollTop = prevScrollTop;
      }
    };

    const applySnapshotResponse = (revision: number, data: unknown) => {
      const parsed = parseRandomSnapshot(data);
      if (!parsed) {
        errorBox.hidden = false;
        errorText.textContent = '返回的数据格式无法识别';
        controls.setStatus('同步失败');
        return false;
      }
      config = parsed.config;
      applyHeader();
      errorBox.hidden = true;
      controls.setStatus('');
      timeline.applySnapshot(revision, parsed.history);
      renderLatest(false);
      renderHistory();
      updateActionButton();
      return true;
    };

    const scheduleResync = () => {
      if (disposed || signal.aborted || !ctx.isConnected()) return;
      if (resyncPromise) {
        resyncQueued = true;
        return;
      }
      resyncPromise = ctx.resync(timeline.getContiguousRevision()).then(response => {
        if (disposed || signal.aborted) return;
        if (!response.ok) return;
        const rev = typeof response.revision === 'number' && Number.isInteger(response.revision) && response.revision >= 0
          ? response.revision
          : 0;
        applySnapshotResponse(rev, response.data);
      }).catch(() => {
        // Silent best-effort resync; next roll or reopen will refresh.
      }).finally(() => {
        resyncPromise = undefined;
        if (resyncQueued && !disposed && !signal.aborted) {
          resyncQueued = false;
          scheduleResync();
        }
      });
    };

    const handleRollPayload = (raw: unknown) => {
      const payload = parseRandomRollPayload(raw);
      if (!payload) return;
      if (payload.config) {
        config = payload.config;
        applyHeader();
      }
      const update = timeline.applyRoll(payload.result, payload.prevRevision);
      if (update.inserted) {
        renderLatest(update.isNewLatest);
        renderHistory();
        updateActionButton();
      }
      if (update.needsResync) {
        scheduleResync();
      }
    };

    const loadInitial = () => {
      if (disposed || signal.aborted) return;
      loading = true;
      errorBox.hidden = true;
      controls.setStatus('');
      renderEmptyStage();
      updateActionButton();

      void ctx.open().then(response => {
        if (disposed || signal.aborted) return;
        loading = false;
        if (!response.ok) {
          errorBox.hidden = false;
          errorText.textContent = response.message ?? '暂时无法连接到互动区';
          controls.setStatus(response.message ?? '加载失败');
          renderEmptyStage();
          updateActionButton();
          return;
        }
        const rev = typeof response.revision === 'number' && Number.isInteger(response.revision) && response.revision >= 0
          ? response.revision
          : 0;
        applySnapshotResponse(rev, response.data);
      }).catch(() => {
        if (disposed || signal.aborted) return;
        loading = false;
        errorBox.hidden = false;
        errorText.textContent = '连接似乎断开了，请稍后重试';
        controls.setStatus('加载失败');
        renderEmptyStage();
        updateActionButton();
      });
    };

    actionBtn.addEventListener('click', () => {
      if (disposed || signal.aborted || loading || pendingRoll || !ctx.isConnected()) return;
      pendingRoll = true;
      controls.setStatus('');
      updateActionButton();
      if (ctx.audio?.isSfxAudible()) {
        ctx.audio.playSfx('uiClick');
      }

      const opId = createOperationId();
      void ctx.command(RANDOM_COMMAND_ROLL, undefined, opId).then(response => {
        if (disposed || signal.aborted) return;
        if (!response.ok) {
          controls.setStatus(response.message ?? '投掷失败，请重试');
          return;
        }
        handleRollPayload(response.data);
      }).catch(() => {
        if (disposed || signal.aborted) return;
        controls.setStatus('网络异常，请稍后重试');
      }).finally(() => {
        if (disposed || signal.aborted) return;
        pendingRoll = false;
        updateActionButton();
      });
    });

    retryBtn.addEventListener('click', () => {
      loadInitial();
    });

    historyToggle.addEventListener('click', () => {
      historyExpanded = !historyExpanded;
      historyToggle.setAttribute('aria-expanded', historyExpanded ? 'true' : 'false');
      historyPanel.hidden = !historyExpanded;
      historyToggleText.textContent = historyExpanded ? '收起' : '展开';
      historyChevron.classList.toggle('is-open', historyExpanded);
    });

    unsubscribeEvent = ctx.onEvent((event: PluginEventMessage) => {
      if (disposed || signal.aborted || event.event !== RANDOM_EVENT_ROLLED) return;
      handleRollPayload(event.payload);
    });

    loadInitial();

    return () => {
      if (disposed) return;
      disposed = true;
      unsubscribeEvent?.();
      unsubscribeEvent = undefined;
      resyncQueued = false;
      stageContent.classList.remove('is-pop');
    };
  },
} satisfies ClientPluginModule;
