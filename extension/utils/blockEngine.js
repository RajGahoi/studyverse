// utils/blockEngine.js
// Pure decision logic for whether a URL should be blocked right now.
// No chrome.* calls in here — background.js does the actual redirecting so
// this file stays trivially unit-testable and reusable from the dashboard
// (e.g. to preview "would this be blocked?" while editing rules).

import { CATEGORY_SITES, STUDY_MODE_ALLOW_SITES, STUDY_MODE_BLOCK_CATEGORIES } from './constants.js';

/** Strips protocol/www/path, lower-cases. Mirrors classifier.js's getDomain but kept local to avoid a circular import. */
export function getBareDomain(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

/** True if `domain` matches `rule` — exact host match or subdomain of rule. */
function domainMatches(domain, rule) {
  if (!domain || !rule) return false;
  const bareRule = rule.replace(/^www\./, '').toLowerCase();
  return domain === bareRule || domain.endsWith(`.${bareRule}`);
}

function matchesAnySite(domain, sites) {
  return sites.some((rule) => domainMatches(domain, rule));
}

function matchesAnyCategory(domain, categoryKeys) {
  return categoryKeys.some((catKey) => {
    const sites = CATEGORY_SITES[catKey] || [];
    return matchesAnySite(domain, sites);
  });
}

/** Minutes-since-midnight for `date` in local time. */
function minutesOfDay(date) {
  return date.getHours() * 60 + date.getMinutes();
}

/** True if `now` falls inside the blocking schedule window (handles overnight windows like 22:00 -> 06:00). */
export function isWithinSchedule(schedule, now = new Date()) {
  if (!schedule || !schedule.enabled) return true; // no schedule configured -> "always on" for whatever else applies
  const day = now.getDay();
  if (!schedule.days.includes(day)) return false;
  const mins = minutesOfDay(now);
  const { startMinutes, endMinutes } = schedule;
  if (startMinutes === endMinutes) return true; // 24h
  if (startMinutes < endMinutes) return mins >= startMinutes && mins < endMinutes;
  // Overnight window, e.g. 22:00 -> 06:00
  return mins >= startMinutes || mins < endMinutes;
}

/**
 * Decides whether `url` should currently be blocked.
 * @returns {{blocked: boolean, domain: string, reason: string|null}}
 */
export function shouldBlockUrl(url, blocking, now = new Date()) {
  const domain = getBareDomain(url);
  if (!domain) return { blocked: false, domain, reason: null };
  if (!blocking || !blocking.enabled) return { blocked: false, domain, reason: null };

  let protocol = '';
  try { protocol = new URL(url).protocol; } catch { return { blocked: false, domain, reason: null }; }
  if (!/^https?:$/.test(protocol)) return { blocked: false, domain, reason: null };

  // An active, unexpired override for this exact domain always wins.
  const overrideUntil = blocking.overrides?.[domain];
  if (overrideUntil && overrideUntil > now.getTime()) {
    return { blocked: false, domain, reason: null };
  }

  const scheduleActive = isWithinSchedule(blocking.schedule, now);
  if (!scheduleActive) return { blocked: false, domain, reason: null };

  if (blocking.mode === 'allowlist') {
    const allowed = matchesAnySite(domain, blocking.sites || []);
    if (allowed) return { blocked: false, domain, reason: null };
    return { blocked: true, domain, reason: 'not-on-allowlist' };
  }

  // blocklist mode
  if (matchesAnySite(domain, blocking.sites || [])) {
    return { blocked: true, domain, reason: 'blocked-site' };
  }
  if (matchesAnyCategory(domain, blocking.categories || [])) {
    return { blocked: true, domain, reason: 'blocked-category' };
  }
  return { blocked: false, domain, reason: null };
}

/**
 * Study Mode is a lightweight overlay, independent of the main blocking config:
 * an explicit allow list (LeetCode, GitHub, docs sites, ...) always wins, and a
 * fixed set of distraction categories (social/games/video/shopping/messaging)
 * gets blocked while it's on — regardless of whether general blocking is enabled.
 * @returns {{blocked: boolean, domain: string, reason: string|null}}
 */
export function shouldBlockForStudyMode(url, student, now = new Date()) {
  const domain = getBareDomain(url);
  if (!domain || !student?.studyModeEnabled) return { blocked: false, domain, reason: null };

  let protocol = '';
  try { protocol = new URL(url).protocol; } catch { return { blocked: false, domain, reason: null }; }
  if (!/^https?:$/.test(protocol)) return { blocked: false, domain, reason: null };

  if (matchesAnySite(domain, STUDY_MODE_ALLOW_SITES)) return { blocked: false, domain, reason: null };
  if (matchesAnyCategory(domain, STUDY_MODE_BLOCK_CATEGORIES)) return { blocked: true, domain, reason: 'study-mode' };
  return { blocked: false, domain, reason: null };
}

/**
 * Mission-focus enforcement: when a mission is active and the person has
 * opted into `autoBlockDuringMissions`, the same distraction categories as
 * Study Mode get blocked automatically — no need to separately remember to
 * turn on the Blocking tab every time a mission starts.
 */
export function shouldBlockForMissionFocus(url, missionFocusActive, now = new Date()) {
  const domain = getBareDomain(url);
  if (!domain || !missionFocusActive) return { blocked: false, domain, reason: null };

  let protocol = '';
  try { protocol = new URL(url).protocol; } catch { return { blocked: false, domain, reason: null }; }
  if (!/^https?:$/.test(protocol)) return { blocked: false, domain, reason: null };

  if (matchesAnySite(domain, STUDY_MODE_ALLOW_SITES)) return { blocked: false, domain, reason: null };
  if (matchesAnyCategory(domain, STUDY_MODE_BLOCK_CATEGORIES)) return { blocked: true, domain, reason: 'mission-focus' };
  return { blocked: false, domain, reason: null };
}

/**
 * The single source of truth background.js calls: combines regular
 * blocking, Study Mode, and mission-focus enforcement. Allow lists always
 * win over everything else — the point of an allow list is that it's never
 * accidentally blocked by an overlapping rule.
 */
export function shouldBlockUrlFull(url, { blocking, student, missionFocusActive }, now = new Date()) {
  const domain = getBareDomain(url);
  if (student?.studyModeEnabled && matchesAnySite(domain, STUDY_MODE_ALLOW_SITES)) {
    return { blocked: false, domain, reason: null };
  }
  if (missionFocusActive && matchesAnySite(domain, STUDY_MODE_ALLOW_SITES)) {
    return { blocked: false, domain, reason: null };
  }
  const overrideUntil = blocking?.overrides?.[domain];
  if (overrideUntil && overrideUntil > now.getTime()) {
    return { blocked: false, domain, reason: null };
  }
  const primary = shouldBlockUrl(url, blocking, now);
  if (primary.blocked) return primary;
  const studyResult = shouldBlockForStudyMode(url, student, now);
  if (studyResult.blocked) return studyResult;
  return shouldBlockForMissionFocus(url, missionFocusActive, now);
}
