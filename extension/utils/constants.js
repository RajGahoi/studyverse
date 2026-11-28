// utils/constants.js
// Single source of truth for storage keys, defaults, and lookup tables.
// Every other module imports from here so the "rules of the universe"
// (rank cutoffs, default site lists, alarm timing) only ever live in one place.

export const STORAGE_KEYS = {
  CURRENT_MISSION: 'currentMission',
  HISTORY: 'missionHistory',
  CLASSIFICATION: 'classification',
  SETTINGS: 'settings',
  BLOCKING: 'blocking',
  GAMIFICATION: 'gamification',
  STUDENT: 'student',
  HABITS: 'habits',
  TIMETABLE: 'timetable',
  POMODORO: 'pomodoro',
  GOALS: 'goals',
  ROOM: 'room',
  FOCUS_LAB: 'focusLab',
  FOCUS_SESSIONS: 'focusSessions'
};

// Mission lifecycle states
export const MISSION_STATUS = {
  ACTIVE: 'active',
  PAUSED: 'paused',
  COMPLETED: 'completed',
  ABANDONED: 'abandoned'
};

// Segment / timeline categories
export const CATEGORY = {
  PRODUCTIVE: 'productive',
  DISTRACTING: 'distracting',
  NEUTRAL: 'neutral'
};

// Out-of-the-box site lists, exactly as specified in the product brief.
// Entries may be a bare domain ("github.com") or a domain + path prefix
// ("youtube.com/shorts") for rules that only apply to part of a site.
export const DEFAULT_CLASSIFICATION = {
  productive: [
    'leetcode.com',
    'github.com',
    'geeksforgeeks.org',
    'codeforces.com',
    'stackoverflow.com',
    'developer.mozilla.org'
  ],
  distracting: [
    'instagram.com',
    'facebook.com',
    'youtube.com/shorts',
    'netflix.com',
    'reddit.com'
  ]
};

export const DEFAULT_SETTINGS = {
  notificationsEnabled: true,
  overtimeAlertsEnabled: true,
  bossAlertThresholdMinutes: 5,
  // When true, starting a mission automatically blocks distraction categories
  // for its duration, regardless of the Blocking tab's own enable switch.
  autoBlockDuringMissions: false,
  // Habit reminders: on by default, bookkeeping field prevents re-notifying
  // more than once per day once the reminder hour has passed.
  habitRemindersEnabled: true,
  lastHabitReminderDate: null,
  // Daily focus-minutes goal shown as a ring/bar on Home, plus an optional
  // once-a-day evening reminder if it hasn't been met yet.
  dailyFocusGoalMinutes: 0, // 0 = disabled, no goal card shown
  goalReminderEnabled: true,
  goalReminderHour: 20,
  lastGoalReminderDate: null,
  // Accent color preset applied app-wide: 'blue' (default) | 'indigo' | 'purple' | 'sky' | 'coral' | 'violet'
  accentTheme: 'blue',
  // Color mode: 'light' (default) | 'dark' | 'system'
  themeMode: 'light',
  // Full theme preset, layered on top of accent/mode: 'default' | 'midnight' | 'cyberpunk' | 'forest' | 'ocean' | 'amoled' | 'material-you' | 'minimal'
  themePreset: 'default',
  // History list is capped so local storage never grows unbounded.
  maxHistoryEntries: 200,

  // --- Premium focus-session experience ------------------------------------
  // Sound played on mission completion: 'none' | 'chime' (default) | 'bell' | 'custom'
  notificationSound: 'chime',
  customSoundName: null,       // display name of the uploaded custom sound, if any
  customSoundDataUrl: null,    // base64 data: URL for the custom sound clip
  // Nudge if a mission is left paused this long without being resumed or ended.
  pausedReminderMinutes: 15,
  // Suggest a short break after this many focused minutes in one mission (0 = off).
  breakSuggestionEnabled: true,
  breakSuggestionMinutes: 90,
  // Small draggable widget that shows the live mission timer while browsing any page.
  floatingTimerEnabled: true,
  // Widget appearance: 0.3–1 opacity, independent dark-mode tint (so it can stay
  // dark on a light page or vice versa), and a smaller "compact mode" footprint.
  floatingTimerOpacity: 1,
  floatingTimerDarkMode: false,
  floatingTimerCompact: false,
  // Seconds of no hover before the widget fades to a small peek nub (0 = disabled, always full opacity).
  floatingTimerAutoHideSeconds: 0,
  // 'card' (default draggable corner widget) | 'pill' (mobile-style top-center pill, not draggable)
  floatingTimerStyle: 'card',
  // Ambient sound mixer — each 0 (off) to 1 (full volume), several can layer at once.
  // Auto-plays while a mission is active, muted while paused, stopped when it ends.
  ambientMix: {
    rain: 0, ocean: 0, fireplace: 0, cafe: 0, wind: 0, brownNoise: 0, whiteNoise: 0, lofi: 0
  },
  // Study companion — purely cosmetic, reacts to whether the current segment is productive/distracting.
  // First-run onboarding (spec sections 96-97) — shown once until
  // completed or explicitly skipped. focusArea is purely informational
  // (shown back to the user on the welcome step of later visits isn't
  // implemented; it's just captured in case a future feature wants it).
  hasCompletedOnboarding: false,
  focusArea: null,
  companionCharacter: 'cat',
  companionEnabled: true,
  // Where the StudyVerse backend (Study Together + Study Board) lives.
  // Defaults to a local dev server since there's no hosted instance yet —
  // see shared/api.js. Change this in Settings once the backend is deployed.
  backendApiUrl: 'https://studyverse-backend-d0f4.onrender.com',
  // 'desk' = 2D SVG companion sitting at a desk (content/companionDesk.js,
  // the default look). '3d' = the original procedural WebGL rig
  // (content/companionPet.js), kept as an option rather than removed.
  companionStyle: 'desk',
  // Speak the companion's replies/reminders aloud via SpeechSynthesis. Off
  // by default — audio-by-default in a browser extension is intrusive.
  companionVoiceEnabled: false,
  // 'sm' | 'md' (default) | 'lg'
  companionSize: 'md',
  // Floating emoji sticker bursts on celebratory moments (mission complete, streaks, goals hit).
  stickersEnabled: true,
  // one of shared/stickers.js STICKER_STYLE_IDS: 'sparkles' | 'hearts' | 'nature' | 'celebration' | 'cute'
  stickerStyle: 'sparkles',
  // Custom theme colors, only used while themePreset === 'custom'. See shared/accentTheme.js.
  customTheme: { void: '#F0EEE9', panel: '#FFFFFF', accent: '#4F7CFF', text: '#0F172A', mode: 'light' }
};

// Friendly display names for common domains / domain+path rules.
// Anything not listed here falls back to a title-cased domain.
export const DISPLAY_NAMES = {
  'leetcode.com': 'LeetCode',
  'github.com': 'GitHub',
  'geeksforgeeks.org': 'GeeksforGeeks',
  'codeforces.com': 'Codeforces',
  'stackoverflow.com': 'Stack Overflow',
  'developer.mozilla.org': 'MDN Web Docs',
  'instagram.com': 'Instagram',
  'facebook.com': 'Facebook',
  'netflix.com': 'Netflix',
  'reddit.com': 'Reddit',
  'youtube.com': 'YouTube',
  'youtube.com/shorts': 'YouTube Shorts',
  'twitter.com': 'Twitter / X',
  'x.com': 'Twitter / X',
  'tiktok.com': 'TikTok',
  'newtab': 'New Tab',
  'chrome-internal': 'Browser UI',
  'extension': 'StudyVerse',
  'unknown': 'Unknown'
};

// Small flavor icons for the Boss leaderboard. Anything missing uses the
// generic alien invader.
export const BOSS_EMOJI = {
  'instagram.com': '📸',
  'facebook.com': '📘',
  'netflix.com': '🎬',
  'reddit.com': '👽',
  'youtube.com/shorts': '📱',
  'youtube.com': '▶️',
  'twitter.com': '🐦',
  'x.com': '🐦',
  'tiktok.com': '🎵'
};
export const DEFAULT_BOSS_EMOJI = '👾';

// Rank cutoffs, evaluated highest-first.
export const RANK_THRESHOLDS = [
  { min: 90, letter: 'S', label: 'Locked In', colorVar: '--rank-s' },
  { min: 80, letter: 'A', label: 'Sharp Focus', colorVar: '--rank-a' },
  { min: 70, letter: 'B', label: 'Steady', colorVar: '--rank-b' },
  { min: 60, letter: 'C', label: 'Wandering', colorVar: '--rank-c' },
  { min: 0, letter: 'D', label: 'Off Course', colorVar: '--rank-d' }
];

// Boss "power level" tiers, based on cumulative minutes lost to one domain
// within a single mission. Purely cosmetic, purely fun.
export const BOSS_TIERS = [
  { min: 25, tier: 'World Boss' },
  { min: 10, tier: 'Raid Boss' },
  { min: 2, tier: 'Elite' },
  { min: 0, tier: 'Minion' }
];

// Plain-language productivity label for the Mission Summary screen (distinct
// wording from the rank letters, which are more game-flavored).
export const PRODUCTIVITY_LEVELS = [
  { min: 90, label: 'Excellent' },
  { min: 75, label: 'Great' },
  { min: 60, label: 'Good' },
  { min: 40, label: 'Fair' },
  { min: 0, label: 'Needs Improvement' }
];

export const ALARM_NAME = 'missionControlHeartbeat';
export const HEARTBEAT_PERIOD_MINUTES = 1;
export const BLOCKING_ALARM_NAME = 'missionControlBlockingSweep';
export const BLOCKING_SWEEP_PERIOD_MINUTES = 1;
export const HABIT_REMINDER_ALARM_NAME = 'missionControlHabitReminder';
export const HABIT_REMINDER_HOUR = 20; // 8 PM local time — checked once a minute for the exact hour, cheap and DST-safe

export const DASHBOARD_PATH = 'dashboard/dashboard.html';
export const REPLAY_PATH = 'replay/replay.html';
export const BLOCKED_PATH = 'blocked/blocked.html';

// ---------------------------------------------------------------------------
// Blocking & Security
// ---------------------------------------------------------------------------

// Built-in category -> site list, used by "Block categories" toggles.
export const CATEGORY_SITES = {
  social: ['facebook.com', 'instagram.com', 'twitter.com', 'x.com', 'snapchat.com', 'tiktok.com', 'linkedin.com', 'pinterest.com', 'threads.net'],
  games: ['store.steampowered.com', 'poki.com', 'crazygames.com', 'roblox.com', 'miniclip.com', 'ign.com'],
  video: ['youtube.com', 'netflix.com', 'primevideo.com', 'hotstar.com', 'twitch.tv', 'hbomax.com'],
  shopping: ['amazon.com', 'amazon.in', 'flipkart.com', 'myntra.com', 'ebay.com', 'meesho.com'],
  news: ['reddit.com', 'news.google.com', 'cnn.com', 'bbc.com', 'ndtv.com'],
  messaging: ['web.whatsapp.com', 'discord.com', 'telegram.org', 'messenger.com']
};

export const CATEGORY_LABELS = {
  social: '📱 Social Media',
  games: '🎮 Games',
  video: '🎬 Video / Streaming',
  shopping: '🛍️ Shopping',
  news: '📰 News / Forums',
  messaging: '💬 Messaging'
};

export const CHALLENGE_TYPE = {
  NONE: 'none',
  PASSWORD: 'password',
  TYPING: 'typing',
  MATH: 'math',
  CAPTCHA: 'captcha'
};

export const DEFAULT_BLOCKING = {
  enabled: false,
  mode: 'blocklist', // 'blocklist' | 'allowlist'
  strictMode: false, // when true, unlock challenge can't grant an override at all — only schedule end lifts the block
  sites: [], // manually added domains (blocklist mode) or allowed domains (allowlist mode)
  categories: [], // keys from CATEGORY_SITES, only meaningful in blocklist mode
  schedule: {
    enabled: false,
    days: [1, 2, 3, 4, 5], // 0=Sun..6=Sat
    startMinutes: 9 * 60, // minutes after midnight, local time
    endMinutes: 18 * 60
  },
  challenge: {
    type: CHALLENGE_TYPE.TYPING,
    password: '',
    typingPhrase: 'I choose productivity.',
    typingCount: 20,
    overrideMinutes: 5 // how long a successful unlock stays open before re-locking
  },
  overrides: {} // { [domain]: unlockUntilTimestamp }
};

export const DEFAULT_GAMIFICATION = {
  xp: 0,
  level: 1,
  coins: 0,
  unlockedThemes: ['default'],
  badges: [], // [{ id, unlockedAt }]
  challenges: [], // [{ id, startedAt, targetDays, kind }]
  focusStreakDays: 0,
  bestFocusStreakDays: 0, // all-time longest focusStreakDays has ever reached, kept even after the current streak breaks
  lastFocusDate: null, // 'YYYY-MM-DD' of the last day a mission was completed with focus >= 60%
  noDistractionStreaks: {} // { [domain]: { days, lastCleanDate } }
};

export const XP_RULES = {
  MISSION_COMPLETED: 20,
  RANK_S_BONUS: 30,
  RANK_A_BONUS: 20,
  RANK_B_BONUS: 10,
  GOAL_MET: 15,
  STREAK_DAY: 5
};

// XP required to go from level N to level N+1.
export function xpForLevel(level) {
  return 150 * level;
}

export const BADGES = [
  { id: 'first_focus', label: 'First Focus Session', emoji: '🏅', desc: 'Complete your first mission.' },
  { id: 'hundred_hours', label: '100 Productive Hours', emoji: '🏆', desc: 'Log 100 focused hours across all missions.' },
  { id: 'streak_7', label: '7 Day Focus Streak', emoji: '🔥', desc: 'Complete a focused mission 7 days in a row.' },
  { id: 'streak_30', label: '30 Day Streak', emoji: '🔥', desc: 'Complete a focused mission 30 days in a row.' },
  { id: 'deep_work_100', label: 'Deep Work Legend', emoji: '💎', desc: 'Log a single mission with 100+ focused minutes.' },
  { id: 'rank_s', label: 'Locked In', emoji: '⭐', desc: 'Earn an S-rank mission.' },
  { id: 'leetcode_10', label: 'LeetCode Grinder', emoji: '🧩', desc: 'Spend 10+ hours on LeetCode/Codeforces across missions.' },
  { id: 'goal_crusher', label: 'Goal Crusher', emoji: '🎯', desc: 'Meet your daily screen-time goal 5 times.' },
  { id: 'habit_builder', label: 'Habit Builder', emoji: '🔁', desc: 'Keep any single habit going for 7 days straight.' },
  { id: 'habit_master', label: 'Habit Master', emoji: '🧬', desc: 'Keep any single habit going for 30 days straight.' }
];

// Study Mode preset: sites explicitly allowed regardless of other rules, and
// category keys (from CATEGORY_SITES) blocked while Study Mode is active.
export const STUDY_MODE_ALLOW_SITES = [
  'leetcode.com', 'codeforces.com', 'geeksforgeeks.org', 'github.com',
  'stackoverflow.com', 'developer.mozilla.org', 'wikipedia.org', 'chat.openai.com', 'claude.ai'
];
export const STUDY_MODE_BLOCK_CATEGORIES = ['social', 'games', 'video', 'shopping', 'messaging'];

export const DEFAULT_STUDENT = {
  studyModeEnabled: false, // when true, applies a preset allow/block list on top of normal blocking
  subjects: [], // [{ id, name, targetHoursPerWeek, loggedMinutes }]
  cgpaGoal: null,
  currentCgpa: null,
  assignments: [], // [{ id, title, subject, dueDate, done }]
  examMode: { enabled: false, examDate: null, subject: null }
};

// ---------------------------------------------------------------------------
// Habit tracking (separate from mission-based focus streaks and from the
// time-boxed "avoid X" Challenges in gamification.js — these are recurring
// routines the person is trying to *build*, framed around the classic
// cue -> routine -> reward habit loop.)
// ---------------------------------------------------------------------------

// Default habits array is empty — nothing to migrate, so no versioned default object needed.
export const DEFAULT_HABITS = [];

export const HABIT_FREQUENCY = {
  DAILY: 'daily',
  WEEKDAYS: 'weekdays',
  CUSTOM: 'custom' // uses habit.days (0=Sun..6=Sat)
};

export const XP_PER_HABIT_CHECKIN = 8;

// ---------------------------------------------------------------------------
// Weekly Timetable (recurring subjects + schedule blocks, editable via the
// Home view's "Manage Timetable" panel — add/remove subjects and blocks
// rather than a hardcoded plan) + Pomodoro timer + exam/goal countdown.
// ---------------------------------------------------------------------------

export const DAY_ORDER = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const DAY_SHORT = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };

/**
 * timetable.subjects[key] = { name, credits, hard, color, cycles: ['Mon', ...] }
 * timetable.schedule[dayKey] = [[time, activity, note, subjectKey], ...]
 * timetable.examDate = 'YYYY-MM-DD' | null
 * timetable.checklistDone = { 'YYYY-MM-DD': { [scheduleRowIndex]: true } }
 * Starts empty — this is a blank planner the person builds out themselves
 * via the Manage Timetable panel, not a hardcoded schedule.
 */
export const DEFAULT_TIMETABLE = {
  subjects: {},
  schedule: { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] },
  examDate: null,
  checklistDone: {}
};

export const POMODORO_PRESETS = [25, 45, 60, 120];

export const DEFAULT_POMODORO = {
  missionId: null,
  presetMinutes: 25,
  running: false,
  endsAt: null,
  pausedRemainingMs: null
};

// ---------------------------------------------------------------------------
// Monthly Goals planner (a wall-calendar-style board — write a goal against
// any day of any month, strike it through when done, or pin it to the
// Backlog when it isn't finished so it stays visible until it is.)
// ---------------------------------------------------------------------------

export const GOAL_STATUS = {
  OPEN: 'open',
  DONE: 'done',
  BACKLOG: 'backlog'
};

// Flat array of goal records — see utils/goals.js for the record shape and
// all the pure logic (creating, completing, backlogging, month-grid building).
export const DEFAULT_GOALS = [];

// ---------------------------------------------------------------------------
// Virtual Study Room — a small room that furnishes itself as you actually
// study. Every item has a real unlock condition tied to gamification/history
// (level, focused hours, streaks, missions, or a specific badge) — nothing
// is just handed out, and nothing is randomized. Placement is per-slot: each
// item belongs to exactly one slot, and placing a new item in an occupied
// slot swaps out whatever was there.
// ---------------------------------------------------------------------------

export const ROOM_SLOTS = [
  { id: 'desk', label: 'Desk' },
  { id: 'chair', label: 'Chair' },
  { id: 'lamp', label: 'Lamp' },
  { id: 'window', label: 'Window' },
  { id: 'shelf', label: 'Shelf' },
  { id: 'rug', label: 'Rug' },
  { id: 'plantA', label: 'Plant' },
  { id: 'plantB', label: 'Plant' },
  { id: 'poster1', label: 'Wall Art' },
  { id: 'poster2', label: 'Wall Art' },
  { id: 'clock', label: 'Clock' },
  { id: 'pet', label: 'Desk Pet' }
];

// unlock.type: 'level' | 'hours' (lifetime focused hours) | 'streak' (current
// day streak) | 'bestStreak' (all-time longest) | 'missions' (completed
// count) | 'badge' (a specific BADGES id) | null (unlocked by default).
export const ROOM_ITEMS = [
  { id: 'desk_wood', slot: 'desk', emoji: '\uD83E\uDEB5', label: 'Wooden Desk', unlock: null },
  { id: 'desk_modern', slot: 'desk', emoji: '\uD83D\uDDA5\uFE0F', label: 'Modern Setup', unlock: { type: 'level', value: 5 } },
  { id: 'chair_basic', slot: 'chair', emoji: '\uD83E\uDE91', label: 'Study Chair', unlock: null },
  { id: 'chair_gaming', slot: 'chair', emoji: '\uD83C\uDFAE', label: 'Gaming Chair', unlock: { type: 'streak', value: 7 } },
  { id: 'lamp_basic', slot: 'lamp', emoji: '\uD83D\uDCA1', label: 'Desk Lamp', unlock: null },
  { id: 'lamp_neon', slot: 'lamp', emoji: '\uD83E\uDE85', label: 'Neon Lamp', unlock: { type: 'hours', value: 25 } },
  { id: 'window_sunny', slot: 'window', emoji: '\uD83C\uDF24\uFE0F', label: 'Sunny View', unlock: null },
  { id: 'window_night', slot: 'window', emoji: '\uD83C\uDF03', label: 'City Night View', unlock: { type: 'bestStreak', value: 14 } },
  { id: 'shelf_empty', slot: 'shelf', emoji: '\uD83D\uDDC4\uFE0F', label: 'Empty Shelf', unlock: null },
  { id: 'shelf_books', slot: 'shelf', emoji: '\uD83D\uDCDA', label: 'Bookshelf', unlock: { type: 'hours', value: 10 } },
  { id: 'rug_none', slot: 'rug', emoji: '\u2B1C', label: 'Bare Floor', unlock: null },
  { id: 'rug_cozy', slot: 'rug', emoji: '\uD83D\uDFEB', label: 'Cozy Rug', unlock: { type: 'level', value: 3 } },
  { id: 'plant_cactus', slot: 'plantA', emoji: '\uD83C\uDF35', label: 'Cactus', unlock: { type: 'hours', value: 5 } },
  { id: 'plant_bonsai', slot: 'plantA', emoji: '\uD83C\uDF8B', label: 'Bonsai', unlock: { type: 'hours', value: 50 } },
  { id: 'plant_flower', slot: 'plantB', emoji: '\uD83C\uDF37', label: 'Flower Pot', unlock: { type: 'streak', value: 3 } },
  { id: 'plant_bamboo', slot: 'plantB', emoji: '\uD83C\uDF8D', label: 'Bamboo', unlock: { type: 'missions', value: 20 } },
  { id: 'poster_space', slot: 'poster1', emoji: '\uD83C\uDF0C', label: 'Galaxy Poster', unlock: { type: 'badge', value: 'rank_s' } },
  { id: 'poster_mountain', slot: 'poster2', emoji: '\uD83C\uDFD4\uFE0F', label: 'Mountain Poster', unlock: { type: 'missions', value: 10 } },
  { id: 'clock_wall', slot: 'clock', emoji: '\uD83D\uDD70\uFE0F', label: 'Wall Clock', unlock: { type: 'missions', value: 5 } },
  { id: 'pet_cat', slot: 'pet', emoji: '\uD83D\uDC08', label: 'Study Cat', unlock: { type: 'badge', value: 'first_focus' } },
  { id: 'pet_dog', slot: 'pet', emoji: '\uD83D\uDC15', label: 'Study Dog', unlock: { type: 'badge', value: 'streak_7' } }
];

// placed[slotId] = itemId | undefined (empty). Starts with the default
// (always-unlocked) item in the slots that have one, so the room never
// looks broken/empty on a fresh install.
export const DEFAULT_ROOM = {
  placed: {
    desk: 'desk_wood',
    chair: 'chair_basic',
    lamp: 'lamp_basic',
    window: 'window_sunny',
    shelf: 'shelf_empty',
    rug: 'rug_none'
  }
};
