// shared/accentTheme.js
// Reads settings.accentTheme and applies it as a [data-accent] attribute on
// <html> so shared/theme.css's preset overrides take effect. Call
// applyAccentTheme() once on every page's load (before or after other
// setup — it's cheap and idempotent) so a color picked in one place
// (e.g. the Classification/Settings view) shows up everywhere else too.

import * as storage from '../utils/storage.js';

export const ACCENT_PRESETS = [
  { id: 'blue', label: 'Blue', swatch: '#4F7CFF' },
  { id: 'indigo', label: 'Indigo', swatch: '#6366F1' },
  { id: 'purple', label: 'Purple', swatch: '#8B5CF6' },
  { id: 'sky', label: 'Sky', swatch: '#0EA5E9' },
  { id: 'coral', label: 'Coral', swatch: '#FB7185' },
  { id: 'violet', label: 'Violet', swatch: '#A855F7' }
];

// ---------------------------------------------------------------------------
// Theme presets — full palette swaps (surfaces + text + accent all at once),
// layered on TOP of accent color / light-dark mode via [data-theme-preset] on
// <html>. Picking 'default' just uses the accent color + light/dark mode as
// normal; picking anything else takes over the whole look, since these are
// self-contained aesthetics rather than another accent tint.
// ---------------------------------------------------------------------------
export const THEME_PRESETS = [
  { id: 'default', label: 'Default', emoji: '\u2699\uFE0F', swatch: '#4F7CFF' },
  { id: 'midnight', label: 'Midnight', emoji: '\uD83C\uDF03', swatch: '#0B1026' },
  { id: 'cyberpunk', label: 'Cyberpunk', emoji: '\uD83C\uDFAE', swatch: '#FF2E88' },
  { id: 'forest', label: 'Forest', emoji: '\uD83C\uDF32', swatch: '#2F6B4F' },
  { id: 'ocean', label: 'Ocean', emoji: '\uD83C\uDF0A', swatch: '#0E7C9E' },
  { id: 'amoled', label: 'AMOLED', emoji: '\u26AB', swatch: '#000000' },
  { id: 'material-you', label: 'Material You', emoji: '\uD83C\uDFA8', swatch: '#7C5CBF' },
  { id: 'minimal', label: 'Minimal', emoji: '\u25FB\uFE0F', swatch: '#2B2B2B' },
  { id: 'sakura', label: 'Sakura Pink', emoji: '\uD83C\uDF38', swatch: '#F7A8C4' },
  { id: 'aurora', label: 'Aurora', emoji: '\uD83C\uDF0C', swatch: '#5EE7C9' },
  { id: 'lavender', label: 'Lavender Dream', emoji: '\uD83D\uDC9C', swatch: '#B39DDB' },
  { id: 'sunset', label: 'Sunset Orange', emoji: '\uD83C\uDF05', swatch: '#FF8A5B' },
  { id: 'coffee', label: 'Coffee Brown', emoji: '\u2615', swatch: '#8D6748' },
  { id: 'cozy-library', label: 'Cozy Library', emoji: '\uD83D\uDCD6', swatch: '#A9744F' },
  { id: 'autumn', label: 'Autumn', emoji: '\uD83C\uDF42', swatch: '#D9793F' },
  { id: 'cyber-neon', label: 'Cyber Neon', emoji: '\uD83D\uDC7E', swatch: '#00FFC2' },
  { id: 'anime', label: 'Anime', emoji: '\uD83C\uDF80', swatch: '#FF6FA5' },
  { id: 'rainy-window', label: 'Rainy Window', emoji: '\uD83C\uDF27\uFE0F', swatch: '#5C7A96' },
  { id: 'galaxy', label: 'Galaxy', emoji: '\uD83C\uDF0C', swatch: '#8B5FE6' },
  { id: 'pixel', label: 'Pixel', emoji: '\uD83D\uDC7E', swatch: '#4ADE80' },
  { id: 'lofi', label: 'Lo-fi', emoji: '\uD83C\uDFA7', swatch: '#C9A98C' },
  { id: 'cream-minimal', label: 'Cream Minimal', emoji: '\uD83E\uDD5B', swatch: '#D6C7AE' },
  { id: 'custom', label: 'Custom', emoji: '\uD83C\uDFA8', swatch: '#4F7CFF' }
];

/** Applies the currently-saved accent theme, color mode, *and* theme preset to <html>. Safe to call on every page load. */
export async function applyAccentTheme() {
  const settings = await storage.getSettings();
  setAccentAttr(settings.accentTheme || 'blue');
  setThemeModeAttr(settings.themeMode || 'light');
  setThemePresetAttr(settings.themePreset || 'default');
  applyCustomThemeVars(settings.themePreset === 'custom' ? settings.customTheme : null);
}

// ---------------------------------------------------------------------------
// Custom theme — user-picked colors layered on top of [data-theme-preset='custom'].
// The 'custom' preset in theme.css only sets color-scheme; the actual palette
// is written here as inline CSS custom properties on <html>, so no rebuild/
// CSS block is needed per user. Shape: { void, panel, accent, text, mode }.
// ---------------------------------------------------------------------------

export const DEFAULT_CUSTOM_THEME = {
  void: '#F0EEE9',
  panel: '#FFFFFF',
  accent: '#4F7CFF',
  text: '#0F172A',
  mode: 'light' // 'light' | 'dark' — only affects color-scheme + auto-derived elevated/border shades
};

function shade(hex, amt) {
  // amt in [-1,1]; negative darkens, positive lightens. Simple linear blend toward black/white.
  const c = hex.replace('#', '');
  const num = parseInt(c.length === 3 ? c.split('').map((x) => x + x).join('') : c, 16);
  let r = (num >> 16) & 255, g = (num >> 8) & 255, b = num & 255;
  const mix = (v) => amt >= 0 ? Math.round(v + (255 - v) * amt) : Math.round(v * (1 + amt));
  r = Math.min(255, Math.max(0, mix(r)));
  g = Math.min(255, Math.max(0, mix(g)));
  b = Math.min(255, Math.max(0, mix(b)));
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
function hexToRgb(hex) {
  const c = hex.replace('#', '');
  const num = parseInt(c.length === 3 ? c.split('').map((x) => x + x).join('') : c, 16);
  return `${(num >> 16) & 255}, ${(num >> 8) & 255}, ${num & 255}`;
}

function applyCustomThemeVars(custom) {
  const html = document.documentElement;
  if (!custom) {
    ['--void', '--void-deep', '--panel', '--panel-elevated', '--panel-border', '--panel-border-soft',
      '--text-primary', '--text-secondary', '--text-dim', '--glass-rgb', '--accent-cyan', '--accent-cyan-dim']
      .forEach((v) => html.style.removeProperty(v));
    return;
  }
  const t = { ...DEFAULT_CUSTOM_THEME, ...custom };
  const dark = t.mode === 'dark';
  html.style.setProperty('--void', t.void);
  html.style.setProperty('--void-deep', shade(t.void, dark ? -0.25 : -0.06));
  html.style.setProperty('--panel', t.panel);
  html.style.setProperty('--panel-elevated', shade(t.panel, dark ? 0.06 : -0.03));
  html.style.setProperty('--panel-border', shade(t.panel, dark ? 0.18 : -0.12));
  html.style.setProperty('--panel-border-soft', shade(t.panel, dark ? 0.1 : -0.06));
  html.style.setProperty('--text-primary', t.text);
  html.style.setProperty('--text-secondary', shade(t.text, dark ? -0.35 : 0.35));
  html.style.setProperty('--text-dim', shade(t.text, dark ? -0.5 : 0.55));
  html.style.setProperty('--glass-rgb', hexToRgb(t.panel));
  html.style.setProperty('--accent-cyan', t.accent);
  html.style.setProperty('--accent-cyan-dim', shade(t.accent, dark ? -0.45 : 0.65));
}

/** Saves the person's custom color picks and applies them immediately (also switches themePreset to 'custom'). */
export async function setCustomTheme(customTheme) {
  const settings = await storage.getSettings();
  settings.customTheme = { ...DEFAULT_CUSTOM_THEME, ...settings.customTheme, ...customTheme };
  settings.themePreset = 'custom';
  await storage.setSettings(settings);
  setThemePresetAttr('custom');
  applyCustomThemeVars(settings.customTheme);
  return settings;
}

function setAccentAttr(accentId) {
  if (accentId === 'blue') document.documentElement.removeAttribute('data-accent');
  else document.documentElement.setAttribute('data-accent', accentId);
}

/** Saves a new accent choice and applies it immediately (no reload needed). */
export async function setAccentTheme(accentId) {
  const settings = await storage.getSettings();
  settings.accentTheme = accentId;
  await storage.setSettings(settings);
  setAccentAttr(accentId);
  return settings;
}

function setThemePresetAttr(presetId) {
  if (!presetId || presetId === 'default') document.documentElement.removeAttribute('data-theme-preset');
  else document.documentElement.setAttribute('data-theme-preset', presetId);
}

/** Saves a new theme preset choice and applies it immediately (no reload needed). */
export async function setThemePreset(presetId) {
  const settings = await storage.getSettings();
  settings.themePreset = presetId;
  await storage.setSettings(settings);
  setThemePresetAttr(presetId);
  // Inline custom-theme vars (set by setCustomTheme) beat any stylesheet block by
  // specificity, so clear them whenever we're NOT on 'custom' or they'd stick around.
  applyCustomThemeVars(presetId === 'custom' ? settings.customTheme : null);
  return settings;
}

// ---------------------------------------------------------------------------
// Color mode — Light / Dark / System
// ---------------------------------------------------------------------------

let systemModeQuery = null;

function resolveMode(mode) {
  if (mode === 'system') {
    return (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
  }
  return mode === 'dark' ? 'dark' : 'light';
}

function setThemeModeAttr(mode) {
  const resolved = resolveMode(mode);
  if (resolved === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  else document.documentElement.removeAttribute('data-theme');

  // In 'system' mode, keep watching the OS preference live rather than
  // requiring a reload if the person flips their system theme mid-session.
  if (mode === 'system' && window.matchMedia) {
    if (!systemModeQuery) {
      systemModeQuery = window.matchMedia('(prefers-color-scheme: dark)');
      systemModeQuery.addEventListener('change', () => setThemeModeAttr('system'));
    }
  }
}

/** Saves a new color-mode choice ('light' | 'dark' | 'system') and applies it immediately. */
export async function setThemeMode(mode) {
  const settings = await storage.getSettings();
  settings.themeMode = mode;
  await storage.setSettings(settings);
  setThemeModeAttr(mode);
  return settings;
}
