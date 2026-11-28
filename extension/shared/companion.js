// shared/companion.js
// A lightweight study companion — purely cosmetic, no art assets, just an
// emoji + CSS animation whose mood reflects what's actually happening in
// the current mission. Deliberately simple (2D, not 3D/Pixar-quality —
// that would need a real art/animation pipeline this project doesn't
// have) but genuinely reactive rather than decorative.

import { el } from './dom.js';

export const COMPANION_CHARACTERS = [
  { id: 'cat', label: 'Cat', emoji: '\uD83D\uDC31' },
  { id: 'dog', label: 'Dog', emoji: '\uD83D\uDC36' },
  { id: 'panda', label: 'Panda', emoji: '\uD83D\uDC3C' },
  { id: 'fox', label: 'Fox', emoji: '\uD83E\uDD8A' },
  { id: 'owl', label: 'Owl', emoji: '\uD83E\uDD89' },
  { id: 'rabbit', label: 'Rabbit', emoji: '\uD83D\uDC30' },
  { id: 'penguin', label: 'Penguin', emoji: '\uD83D\uDC27' },
  { id: 'robot', label: 'Robot', emoji: '\uD83E\uDD16' },
  { id: 'dragon', label: 'Dragon', emoji: '\uD83D\uDC09' },
  { id: 'boy', label: 'Boy', emoji: '\uD83E\uDDD2' },
  { id: 'girl', label: 'Girl', emoji: '\uD83E\uDDD1\u200D\uD83C\uDF93' }
];

export function getCompanionEmoji(characterId) {
  const found = COMPANION_CHARACTERS.find((c) => c.id === characterId);
  return (found || COMPANION_CHARACTERS[0]).emoji;
}

/**
 * Derives the companion's current mood from real mission state — not
 * decorative randomness. `mission` is the current mission object (or
 * null/undefined). Moods: 'sleeping' (no mission), 'paused', 'studying'
 * (on a productive/neutral site), 'distracted' (on a distracting site),
 * 'celebrating' (pass justCompleted = true right after a mission finishes).
 */
export function getCompanionMood(mission, { justCompleted = false } = {}) {
  if (justCompleted) return 'celebrating';
  if (!mission) return 'sleeping';
  if (mission.status === 'paused') return 'paused';
  if (mission.activeSegment && mission.activeSegment.category === 'distracting') return 'distracted';
  return 'studying';
}

export const MOOD_META = {
  sleeping: { label: 'Sleeping', overlay: '\uD83D\uDCA4', className: 'mood-sleeping' },
  paused: { label: 'Resting', overlay: '\u2615', className: 'mood-paused' },
  studying: { label: 'Focused', overlay: '\u2728', className: 'mood-studying' },
  distracted: { label: 'Distracted', overlay: '\uD83D\uDCAD', className: 'mood-distracted' },
  celebrating: { label: 'Celebrating!', overlay: '\uD83C\uDF89', className: 'mood-celebrating' },
  // Momentary moods — not derived from mission state like the ones above,
  // but triggered explicitly for a few seconds (see triggerMomentaryMood below).
  happy: { label: 'Happy!', overlay: '\uD83D\uDC96', className: 'mood-happy' },
  reminder: { label: 'Hey!', overlay: '\uD83D\uDC4B', className: 'mood-reminder' },
  stretch: { label: 'Stretching', overlay: '\uD83D\uDE2E\u200D\uD83D\uDCA8', className: 'mood-stretch' }
};

/**
 * Plays a momentary mood (happy / reminder / stretch) on top of the widget
 * for `ms`, then re-renders whatever the real mission-derived mood should
 * be. `rerender` is a zero-arg callback that redraws the widget normally
 * (e.g. the caller's own refresh function) — this just delays it briefly.
 */
export function triggerMomentaryMood(widgetEl, characterId, mood, rerender, ms = 1800) {
  if (!widgetEl || !widgetEl.parentElement) return;
  const parent = widgetEl.parentElement;
  const next = buildCompanionWidget(characterId, mood, { showLabel: widgetEl.querySelector('.companion-label') != null });
  parent.replaceChild(next, widgetEl);
  setTimeout(() => { if (typeof rerender === 'function') rerender(); }, ms);
  return next;
}

/** Builds the companion's DOM: emoji + mood overlay + label. Shared by popup and dashboard so both look/animate identically. */
export function buildCompanionWidget(characterId, mood, { showLabel = true } = {}) {
  const meta = MOOD_META[mood] || MOOD_META.sleeping;
  const emoji = getCompanionEmoji(characterId);
  const children = [
    el('div', { class: 'companion-emoji-wrap' }, [
      el('span', { class: `companion-emoji ${meta.className}` }, [emoji]),
      el('span', { class: `companion-overlay ${meta.className}` }, [meta.overlay])
    ])
  ];
  if (showLabel) children.push(el('div', { class: 'companion-label' }, [meta.label]));
  return el('div', { class: 'companion-widget' }, children);
}
