// shared/companionChat.js
// A local, rule-based conversational layer for the Study Companion —
// same honest pattern as utils/aiInsights.js: template-driven matching
// over real mission/history data, no network calls, no API key. This is
// what "Talk to your companion" actually runs on. Swapping in a real LLM
// later is a matter of replacing generateReply's body; callers already
// only depend on the { reply, mood } shape it returns.

import { computeTodayFocus, formatDuration } from '../utils/analytics.js';

const MOTIVATION_LINES = [
  "You don't have to feel ready to start \u2014 starting is what makes you ready.",
  'Small steps count. Fifteen focused minutes beats zero.',
  "Future you is going to thank you for the next 25 minutes.",
  'One task. Just the next one. Everything else can wait.'
];

const BREAK_SUGGESTIONS = [
  'Stand up, stretch, and look at something 20 feet away for 20 seconds.',
  'Grab some water. Your brain runs on it more than you think.',
  'Five slow breaths, then decide if you want to keep going.'
];

const GREETINGS = ['hi', 'hello', 'hey', 'yo', 'sup'];
const TIRED_WORDS = ['tired', 'exhausted', 'sleepy', 'burnt out', 'burned out', 'drained', 'done today'];
const MOTIVATE_WORDS = ['motivate', 'motivation', 'pep talk', 'encourage', 'inspire', "can't focus", 'cant focus', 'procrastinat'];
const PROGRESS_WORDS = ['how am i doing', 'my progress', 'my stats', 'how much have i studied', 'today', 'focused today'];
const START_WORDS = ['start studying', "let's study", 'lets study', 'ready to study', 'begin', 'focus now', "let's focus", 'lets focus'];
const DISTRACTED_WORDS = ['got distracted', 'was on instagram', 'was on youtube', 'scrolling', 'i wandered', 'lost focus'];
const THANKS_WORDS = ['thanks', 'thank you', 'thx', 'appreciate'];
const BYE_WORDS = ['bye', 'goodnight', 'good night', 'see you', 'later'];

function includesAny(text, words) {
  return words.some((w) => text.includes(w));
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * `context` = { history, currentMission, goalMinutes } — the same shapes
 * already used elsewhere in the dashboard, so replies about "today" are
 * real numbers, not filler.
 */
export function generateReply(userText, context = {}) {
  const text = (userText || '').trim().toLowerCase();
  if (!text) return { reply: "I'm listening \u2014 go ahead.", mood: null };

  if (includesAny(text, PROGRESS_WORDS)) {
    const { history = [], currentMission = null, goalMinutes = 0 } = context;
    const { focusedMs, goalMs, progressPct } = computeTodayFocus(history, currentMission, goalMinutes, Date.now());
    const focusedLabel = formatDuration(focusedMs, { short: true });
    if (goalMs > 0) {
      const pct = Math.round(progressPct);
      return {
        reply: `You've focused ${focusedLabel} today \u2014 that's ${pct}% of your goal. ${pct >= 100 ? "Goal's already hit, nice work!" : "Keep going, you're close."}`,
        mood: pct >= 100 ? 'celebrating' : 'happy'
      };
    }
    return { reply: `You've focused ${focusedLabel} today so far.`, mood: 'happy' };
  }

  if (includesAny(text, TIRED_WORDS)) {
    return { reply: `That's real \u2014 ${pick(BREAK_SUGGESTIONS)} Then decide if you want to keep going or call it for today.`, mood: 'paused' };
  }

  if (includesAny(text, DISTRACTED_WORDS)) {
    return { reply: "Happens to everyone. No guilt needed \u2014 just come back to the mission whenever you're ready.", mood: 'reminder' };
  }

  if (includesAny(text, START_WORDS)) {
    return { reply: "Let's go. Start a mission and I'll study right alongside you.", mood: 'studying' };
  }

  if (includesAny(text, MOTIVATE_WORDS)) {
    return { reply: pick(MOTIVATION_LINES), mood: 'happy' };
  }

  if (includesAny(text, THANKS_WORDS)) {
    return { reply: "Anytime. That's what I'm here for.", mood: 'happy' };
  }

  if (includesAny(text, BYE_WORDS)) {
    return { reply: 'Rest well \u2014 see you next session.', mood: 'sleeping' };
  }

  if (includesAny(text, GREETINGS)) {
    return { reply: 'Hey! Ready to get something done today?', mood: 'happy' };
  }

  return {
    reply: "I'm a simple companion \u2014 I mostly understand things like \u201chow am I doing today\u201d, \u201cmotivate me\u201d, or \u201cI'm tired\u201d. Try one of those?",
    mood: null
  };
}
