import Phaser from 'phaser';
import { getThemeColors, onThemeChange, type ThemeColors } from './theme';

/**
 * Canvas-drawn text and status around a character: the nickname and optional away/focus vector
 * badge under the feet, and above the head a rounded speech bubble, typing dots and the speaking
 * microphone. Drawn in the same frame as the character so they never trail behind while walking.
 *
 * The status groups are scaled by 1/zoom, so their children are laid out in screen pixels.
 */
export const MIC_TEXTURE = 'speaking-mic';
export const FOCUS_BADGE_TEXTURE = 'status-focus-badge';
export const AWAY_BADGE_TEXTURE = 'status-away-badge';

// Lucide monochrome vector icons (MIT License, https://lucide.dev), rasterized white so Phaser
// can tint them cleanly to live theme colors.
const MIC_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" fill="#ffffff" fill-opacity="0.28"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>';

const FOCUS_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5"/><path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/><path d="m2 2 20 20"/></svg>';

const AWAY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#ffffff" fill-opacity="0.24" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';

const PAD_X = 8;
const PAD_Y = 4;
const BUBBLE_RADIUS = 7;
const OUTLINE = 2;
const TAIL = 5;
const ROW_HEIGHT = 22;
const MIC_SIZE = 18;
const BADGE_SIZE = 13;
const BADGE_GAP = 4;
const TYPING_WIDTH = 36;
const TYPING_HEIGHT = 17;
const GAP = 4;

function hexNumber(hex: string): number {
  return Number.parseInt(hex.slice(1, 7), 16);
}

export function preloadStatusTextures(scene: Phaser.Scene) {
  // Rasterised large and filtered smoothly, so vector icons stay crisp when scaled down.
  scene.load.svg(MIC_TEXTURE, `data:image/svg+xml;base64,${btoa(MIC_SVG)}`, { width: 64, height: 64 });
  scene.load.svg(FOCUS_BADGE_TEXTURE, `data:image/svg+xml;base64,${btoa(FOCUS_SVG)}`, { width: 48, height: 48 });
  scene.load.svg(AWAY_BADGE_TEXTURE, `data:image/svg+xml;base64,${btoa(AWAY_SVG)}`, { width: 48, height: 48 });
}

export function prepareStatusTextures(scene: Phaser.Scene) {
  for (const key of [MIC_TEXTURE, FOCUS_BADGE_TEXTURE, AWAY_BADGE_TEXTURE]) {
    if (scene.textures.exists(key)) {
      scene.textures.get(key).setFilter(Phaser.Textures.FilterMode.LINEAR);
    }
  }
}

export type StatusState = {
  name: string;
  nameVisible: boolean;
  connected: boolean;
  bubble?: string;
  typing: boolean;
  speaking: boolean;
  away?: boolean;
  focus?: boolean;
};

export class CharacterStatus {
  private readonly own: boolean;
  private readonly unsubscribeTheme: () => void;
  private theme: ThemeColors = getThemeColors();
  private label: Phaser.GameObjects.Text;
  private badgePlate: Phaser.GameObjects.Graphics;
  private badgeIcon: Phaser.GameObjects.Image;
  private group: Phaser.GameObjects.Container;
  private bubbleShape: Phaser.GameObjects.Graphics;
  private bubbleText: Phaser.GameObjects.Text;
  private micPlate: Phaser.GameObjects.Graphics;
  private mic: Phaser.GameObjects.Image;
  private typing: Phaser.GameObjects.Graphics;
  private shownBubble = '';
  private lastTip = -2;
  private lastBadgeKind: 'none' | 'focus' | 'away' = 'none';
  private zoom: number;

  constructor(scene: Phaser.Scene, id: string, own: boolean, zoom: number) {
    this.own = own;
    this.zoom = zoom;

    // Name sits under the feet as outlined text, so it never covers the character or speech bubble.
    this.label = scene.add.text(0, 0, '', {
      fontSize: '12px',
      fontStyle: 'bold',
      color: own ? this.theme.ownName : this.theme.hudText,
      stroke: this.theme.hudStroke,
      strokeThickness: 3,
    }).setOrigin(0.5, 0).setScale(1 / zoom).setName(`name:${id}`);

    this.badgePlate = scene.add.graphics().setScale(1 / zoom).setVisible(false).setName(`badge-plate:${id}`);
    this.badgeIcon = scene.add.image(0, 0, FOCUS_BADGE_TEXTURE)
      .setDisplaySize(BADGE_SIZE / zoom, BADGE_SIZE / zoom)
      .setOrigin(0.5, 0.5)
      .setVisible(false)
      .setName(`badge:${id}`);

    this.bubbleShape = scene.add.graphics().setName('bubble-shape');
    this.bubbleText = scene.add.text(0, 0, '', {
      fontSize: '12px',
      color: this.theme.ink,
      align: 'center',
      wordWrap: { width: 180, useAdvancedWrap: true },
    }).setOrigin(0.5, 0).setName('bubble-text');

    this.micPlate = scene.add.graphics().setName('mic-plate');
    this.mic = scene.add.image(0, 0, MIC_TEXTURE)
      .setDisplaySize(MIC_SIZE - 4, MIC_SIZE - 4)
      .setOrigin(0.5, 0.5)
      .setName('mic');
    this.typing = scene.add.graphics().setName('typing');

    this.group = scene.add.container(0, 0, [
      this.bubbleShape,
      this.bubbleText,
      this.micPlate,
      this.mic,
      this.typing,
    ]).setScale(1 / zoom).setName(`status:${id}`);

    this.applyTheme();
    this.unsubscribeTheme = onThemeChange(() => this.applyTheme());
  }

  private applyTheme() {
    this.theme = getThemeColors();
    this.label.setStyle({
      fontSize: '12px',
      fontStyle: 'bold',
      color: this.own ? this.theme.ownName : this.theme.hudText,
      stroke: this.theme.hudStroke,
      strokeThickness: 3,
    });
    this.bubbleText.setColor(this.theme.ink);
    this.mic.setTint(hexNumber(this.theme.tertiaryInk));
    if (this.shownBubble) this.drawBubble(this.lastTip);
    if (this.lastBadgeKind !== 'none') {
      this.badgeIcon.setTint(hexNumber(this.lastBadgeKind === 'focus' ? this.theme.secondaryInk : this.theme.primaryInk));
      this.drawBadgePlate(this.lastBadgeKind);
    }
  }

  setZoom(zoom: number) {
    this.zoom = zoom;
    this.label.setScale(1 / zoom);
    this.badgePlate.setScale(1 / zoom);
    this.badgeIcon.setDisplaySize(BADGE_SIZE / zoom, BADGE_SIZE / zoom);
    this.group.setScale(1 / zoom);
  }

  /** `x`/`footY`/`headY` are world coordinates; `time` drives the small animations. */
  update(x: number, footY: number, headY: number, state: StatusState, time: number, depth: number) {
    const badgeKind: 'none' | 'focus' | 'away' = state.connected
      ? (state.focus ? 'focus' : state.away ? 'away' : 'none')
      : 'none';

    if (this.label.text !== state.name) this.label.setText(state.name);
    const alpha = state.connected ? 1 : 0.5;
    const showBadge = state.nameVisible && badgeKind !== 'none';

    if (showBadge) {
      if (badgeKind !== this.lastBadgeKind) {
        this.lastBadgeKind = badgeKind;
        this.badgeIcon.setTexture(badgeKind === 'focus' ? FOCUS_BADGE_TEXTURE : AWAY_BADGE_TEXTURE);
        this.badgeIcon.setDisplaySize(BADGE_SIZE / this.zoom, BADGE_SIZE / this.zoom);
        this.badgeIcon.setTint(hexNumber(badgeKind === 'focus' ? this.theme.secondaryInk : this.theme.primaryInk));
        this.drawBadgePlate(badgeKind);
      }
      const badgeTotal = (BADGE_SIZE + 4 + BADGE_GAP) / this.zoom;
      const labelWorldWidth = this.label.width / this.zoom;
      const combinedLeft = x - (badgeTotal + labelWorldWidth) / 2;
      const badgeCenterX = combinedLeft + (BADGE_SIZE + 4) / (2 * this.zoom);
      const badgeCenterY = footY + (this.label.height * 0.52) / this.zoom;

      this.badgePlate.setVisible(true).setAlpha(alpha).setPosition(badgeCenterX, badgeCenterY).setDepth(depth);
      this.badgeIcon.setVisible(true).setAlpha(alpha).setPosition(badgeCenterX, badgeCenterY).setDepth(depth + 0.1);
      this.label
        .setVisible(true)
        .setAlpha(alpha)
        .setPosition(combinedLeft + badgeTotal + labelWorldWidth / 2, footY)
        .setDepth(depth);
    } else {
      this.lastBadgeKind = 'none';
      this.badgePlate.setVisible(false);
      this.badgeIcon.setVisible(false);
      this.label.setVisible(state.nameVisible).setAlpha(alpha).setPosition(x, footY).setDepth(depth);
    }

    const bubble = state.bubble ?? '';
    const anything = Boolean(bubble) || state.typing || state.speaking;
    this.group.setVisible(anything);
    if (!anything) return;
    this.group.setPosition(x, headY).setDepth(depth + 1);

    // Status row (mic, typing dots) sits on the head; the bubble's tail points down at it.
    const rowWidth = (state.speaking ? MIC_SIZE + 4 : 0)
      + (state.typing ? TYPING_WIDTH : 0)
      + (state.speaking && state.typing ? GAP : 0);
    let left = -rowWidth / 2;
    const rowBottom = -2;

    this.mic.setVisible(state.speaking);
    this.micPlate.setVisible(state.speaking);
    if (state.speaking) {
      const micCenterX = left + (MIC_SIZE + 4) / 2;
      const bob = (Math.floor(time / 250) % 2) * 2;
      const micCenterY = rowBottom - (MIC_SIZE + 4) / 2 - bob;
      this.drawMicPlate(micCenterX, micCenterY);
      this.mic.setPosition(micCenterX, micCenterY);
      left += MIC_SIZE + 4 + GAP;
    }

    this.typing.setVisible(state.typing);
    if (state.typing) {
      this.drawTyping(
        left + TYPING_WIDTH / 2,
        rowBottom - (ROW_HEIGHT - TYPING_HEIGHT) / 2 - TYPING_HEIGHT / 2,
        time,
      );
    }

    this.bubbleShape.setVisible(Boolean(bubble));
    this.bubbleText.setVisible(Boolean(bubble));
    if (!bubble) {
      this.shownBubble = '';
      return;
    }
    const tip = rowWidth ? rowBottom - ROW_HEIGHT - GAP : rowBottom;
    this.lastTip = tip;
    if (bubble !== this.shownBubble) {
      this.shownBubble = bubble;
      this.bubbleText.setText(bubble);
    }
    this.drawBubble(tip);
  }

  destroy() {
    this.unsubscribeTheme();
    this.label.destroy();
    this.badgePlate.destroy();
    this.badgeIcon.destroy();
    this.group.destroy();
  }

  private drawBadgePlate(kind: 'focus' | 'away') {
    const r = (BADGE_SIZE + 4) / 2;
    const fill = hexNumber(kind === 'focus' ? this.theme.secondary : this.theme.primary);
    const stroke = hexNumber(this.theme.hudStroke);
    this.badgePlate.clear()
      .fillStyle(fill, 1)
      .fillCircle(0, 0, r)
      .lineStyle(1.5, stroke, 1)
      .strokeCircle(0, 0, r);
  }

  private drawMicPlate(cx: number, cy: number) {
    const r = (MIC_SIZE + 4) / 2;
    this.micPlate.clear()
      .fillStyle(hexNumber(this.theme.tertiary), 0.96)
      .fillCircle(cx, cy, r)
      .lineStyle(OUTLINE, hexNumber(this.theme.line), 1)
      .strokeCircle(cx, cy, r);
  }

  /**
   * Single closed rounded speech bubble with downward tail: filled then stroked so there is no
   * seam between body and tail.
   */
  private drawBubble(tip: number) {
    const width = Math.ceil(this.bubbleText.width) + PAD_X * 2;
    const height = Math.ceil(this.bubbleText.height) + PAD_Y * 2;
    const bottom = Math.round(tip - TAIL);
    const top = bottom - height;
    const left = -Math.round(width / 2);
    const right = left + width;
    const r = Math.min(BUBBLE_RADIUS, Math.floor(height / 2), Math.floor(width / 2));

    this.bubbleText.setPosition(0, top + PAD_Y);

    const g = this.bubbleShape.clear();
    g.fillStyle(hexNumber(this.theme.surface), 1);
    g.lineStyle(OUTLINE, hexNumber(this.theme.line), 1);

    g.beginPath();
    g.moveTo(left + r, top);
    g.lineTo(right - r, top);
    g.arc(right - r, top + r, r, -Math.PI / 2, 0, false);
    g.lineTo(right, bottom - r);
    g.arc(right - r, bottom - r, r, 0, Math.PI / 2, false);
    g.lineTo(TAIL, bottom);
    g.lineTo(0, bottom + TAIL);
    g.lineTo(-TAIL, bottom);
    g.lineTo(left + r, bottom);
    g.arc(left + r, bottom - r, r, Math.PI / 2, Math.PI, false);
    g.lineTo(left, top + r);
    g.arc(left + r, top + r, r, Math.PI, Math.PI * 1.5, false);
    g.closePath();
    g.fillPath();
    g.strokePath();
  }

  /** Three dots in a soft rounded pill, rising in turn like a chat app's "typing" hint. */
  private drawTyping(centerX: number, centerY: number, time: number) {
    const graphics = this.typing.clear();
    const x = centerX - TYPING_WIDTH / 2;
    const y = centerY - TYPING_HEIGHT / 2;
    graphics
      .fillStyle(hexNumber(this.theme.surface), 0.96)
      .fillRoundedRect(x, y, TYPING_WIDTH, TYPING_HEIGHT, TYPING_HEIGHT / 2)
      .lineStyle(OUTLINE, hexNumber(this.theme.line), 1)
      .strokeRoundedRect(x, y, TYPING_WIDTH, TYPING_HEIGHT, TYPING_HEIGHT / 2);

    const activeDot = hexNumber(this.theme.secondary);
    const restDot = hexNumber(this.theme.line);
    for (let index = 0; index < 3; index++) {
      const phase = ((time / 1200) - index * 0.125 + 1) % 1;
      const lift = phase < 0.5 ? Math.sin(phase * 2 * Math.PI) * 3 : 0;
      graphics
        .fillStyle(lift > 0.6 ? activeDot : restDot, lift > 0.6 ? 1 : 0.62)
        .fillCircle(centerX + (index - 1) * 8, centerY - Math.max(0, lift), 2.5);
    }
  }
}
