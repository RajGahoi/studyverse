// shared/focusLabClient.js
// UI-side access to Focus Lab. Reads storage directly (read-only) and sends every
// change to background.js as a FOCUS_LAB_ACT message, so there is a single writer.

import { STORAGE_KEYS } from '../utils/constants.js';
import { normalizeLab } from '../utils/focusLab.js';

const KEYS = [STORAGE_KEYS.FOCUS_LAB, STORAGE_KEYS.FOCUS_SESSIONS];

/** act('start', {...}) -> { ok, result?, error? }. Never throws. */
export async function act(name, payload = {}) {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'FOCUS_LAB_ACT', name, payload });
    return res || { ok: false, error: 'The background worker did not answer — try again.' };
  } catch (err) {
    return { ok: false, error: err?.message || 'Could not reach the background worker.' };
  }
}

export const store = {
  async readAll() {
    const r = await chrome.storage.local.get(KEYS);
    return { lab: normalizeLab(r[STORAGE_KEYS.FOCUS_LAB]), sessions: Array.isArray(r[STORAGE_KEYS.FOCUS_SESSIONS]) ? r[STORAGE_KEYS.FOCUS_SESSIONS] : [] };
  },
  /** Calls fn whenever Focus Lab data changes; returns an unsubscribe function. */
  subscribe(fn) {
    const handler = (changes, area) => { if (area === 'local' && KEYS.some((k) => k in changes)) fn(); };
    chrome.storage.onChanged.addListener(handler);
    return () => chrome.storage.onChanged.removeListener(handler);
  }
};
