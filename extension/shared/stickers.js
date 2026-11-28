// shared/stickers.js
// A small floating-emoji particle system used for celebratory and ambient
// moments (mission complete, streak milestone, goal hit, companion happy
// reaction). Purely cosmetic and fully respects settings.stickersEnabled +
// prefers-reduced-motion — never blocks or delays the real UI it sits on top
// of. No canvas/WebGL: plain absolutely-positioned DOM nodes + CSS keyframes
// (see the "Sticker particles" block in shared/theme.css), consistent with
// the rest of this codebase's no-build-step, no-dependency approach.

import { el } from './dom.js';
import * as storage from '../utils/storage.js';

export const STICKER_SETS = {
  sparkles: { label: 'Sparkles', emojis: ['\u2728', '\uD83D\uDCAB', '\u2B50'] },
  hearts: { label: 'Hearts', emojis: ['\u2764\uFE0F', '\uD83D\uDC96', '\uD83D\uDC95'] },
  nature: { label: 'Nature', emojis: ['\uD83C\uDF38', '\u2601\uFE0F', '\uD83C\uDF40'] },
  celebration: { label: 'Celebration', emojis: ['\uD83C\uDF89', '\uD83C\uDF88', '\uD83C\uDF80'] },
  cute: { label: 'Cute', emojis: ['\uD83D\uDC3E', '\uD83C\uDF80', '\u2728'] }
};

export const STICKER_STYLE_IDS = Object.keys(STICKER_SETS);

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Spawns a short burst of floating emoji particles inside `container`
 * (must be a positioned element — position: relative/absolute/fixed —
 * so the particles' `position: absolute` anchors to it). Auto-removes
 * itself; does not return anything the caller needs to clean up.
 */
export function spawnStickerBurst(container, styleId = 'sparkles', { count = 14, durationMs = 1600 } = {}) {
  if (!container) return;
  if (prefersReducedMotion()) return; // skip the animation entirely rather than a jarring instant version
  const set = STICKER_SETS[styleId] || STICKER_SETS.sparkles;
  const layer = el('div', { class: 'sticker-burst-layer', 'aria-hidden': 'true' }, []);
  for (let i = 0; i < count; i++) {
    const emoji = set.emojis[i % set.emojis.length];
    const left = Math.random() * 100;
    const drift = (Math.random() * 60 - 30).toFixed(0);
    const size = 14 + Math.round(Math.random() * 14);
    const dur = (durationMs / 1000) * (0.75 + Math.random() * 0.6);
    const delay = Math.random() * 0.35;
    const piece = el('span', {
      class: 'sticker-particle',
      style: `left:${left}%; font-size:${size}px; --drift:${drift}px; animation-duration:${dur}s; animation-delay:${delay}s;`
    }, [emoji]);
    layer.appendChild(piece);
  }
  container.appendChild(layer);
  setTimeout(() => layer.remove(), durationMs + 700);
}

/**
 * Settings-aware wrapper: only fires if the person has stickers enabled,
 * and defaults to their chosen style. Use this from feature code instead
 * of spawnStickerBurst directly, unless you have a specific reason to
 * override the person's style choice (e.g. a live style preview).
 */
export async function celebrateWithStickers(container, { count, durationMs } = {}) {
  const settings = await storage.getSettings();
  if (settings.stickersEnabled === false) return;
  spawnStickerBurst(container, settings.stickerStyle || 'sparkles', { count, durationMs });
}
