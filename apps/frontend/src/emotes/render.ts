import type { ChatMessage, ParsedChatEmotes } from '@impartation/shared';
import type { ResolvedEmote } from './catalog.js';
import { createEmoteMedia } from './media.js';

export interface RenderChatMessageOptions {
  reducedMotion?: boolean;
}

export function renderChatMessageNode(
  doc: Document,
  message: ChatMessage,
  parsed: ParsedChatEmotes<ResolvedEmote>,
  options?: RenderChatMessageOptions,
): HTMLLIElement {
  const li = doc.createElement('li');
  const classes: string[] = [];
  if (message.privateAreaId) classes.push('chat-private');
  if (parsed.kind === 'single-emote') classes.push('chat-single-emote');
  if (classes.length > 0) li.className = classes.join(' ');

  const prefix = `${message.privateAreaId ? '［房间］' : ''}${message.name}：`;
  const reducedMotion = options?.reducedMotion ?? false;

  if (parsed.kind === 'text-only') {
    li.textContent = `${prefix}${message.text}`;
    return li;
  }

  const sender = doc.createElement('span');
  sender.className = 'chat-sender';
  sender.textContent = prefix;
  li.append(sender);

  if (parsed.kind === 'single-emote') {
    const emoteSegment = parsed.segments.find(segment => segment.type === 'emote');
    if (!emoteSegment) {
      li.textContent = `${prefix}${message.text}`;
      return li;
    }
    const { emote } = emoteSegment;
    const title = `${emote.item.label} (:${emote.item.shortcode}:)`;
    const sticker = doc.createElement('span');
    sticker.className = 'chat-emote-sticker';
    sticker.title = title;
    const media = createEmoteMedia(doc, emote, {
      reducedMotion,
      lazy: false,
      decorative: false,
    });
    media.title = title;
    sticker.append(media);
    li.append(sticker);
    return li;
  }

  for (const segment of parsed.segments) {
    if (segment.type === 'text') {
      li.append(doc.createTextNode(segment.text));
      continue;
    }
    const { emote } = segment;
    const title = `${emote.item.label} (:${emote.item.shortcode}:)`;
    const inline = doc.createElement('span');
    inline.className = 'chat-emote-inline';
    inline.title = title;
    const media = createEmoteMedia(doc, emote, {
      reducedMotion,
      lazy: false,
      decorative: false,
    });
    media.title = title;
    inline.append(media);
    li.append(inline);
  }

  return li;
}
