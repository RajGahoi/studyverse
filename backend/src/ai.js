// AI layer. If ANTHROPIC_API_KEY is set, calls the Claude Messages API.
// Otherwise (or if the call fails) falls back to deterministic rule-based
// generators so every feature still works offline / without a key.
import { config } from './config.js';

export const aiMode = () => (config.anthropicKey ? 'llm' : 'rule-based');

async function callLLM(system, user, maxTokens = 1500) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': config.anthropicKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: config.anthropicModel, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
    signal: AbortSignal.timeout(30000)
  });
  if (!res.ok) throw new Error(`LLM ${res.status}`);
  const data = await res.json();
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
}
const parseJSON = (t) => JSON.parse(t.replace(/^```(?:json)?\s*|\s*```$/g, '').trim());

// ---------------------------------------------------------------- helpers --
const sentences = (text) => text.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 15);
const shuffle = (a) => a.map((v) => [Math.random(), v]).sort((x, y) => x[0] - y[0]).map((p) => p[1]);
const STOP = new Set('the a an of and or to in on for with is are was were be this that it as by at from which can will'.split(' '));
const keyTerm = (s) => {
  const words = s.replace(/[^\w\s-]/g, '').split(' ').filter((w) => w.length > 4 && !STOP.has(w.toLowerCase()));
  return words.sort((a, b) => b.length - a.length)[0] || null;
};

// ------------------------------------------------------- rule-based tools --
const rule = {
  explain: (t) => `In plain terms: ${sentences(t)[0] || t.slice(0, 200)}\n\nKey ideas to remember:\n${sentences(t).slice(0, 4).map((s) => `• ${s}`).join('\n')}`,
  summarize: (t) => (sentences(t).slice(0, 3).join(' ') || t.slice(0, 300)),
  notes: (t) => sentences(t).slice(0, 8).map((s) => `• ${s}`).join('\n') || `• ${t.slice(0, 200)}`,
  flashcards: (t, n = 8) => {
    const out = [];
    for (const s of sentences(t)) {
      const m = s.match(/^(.{3,60}?)\s+(?:is|are|means|refers to|stands for)\s+(.+)$/i);
      if (m) out.push({ front: `What ${/\bare\b/i.test(s) ? 'are' : 'is'} ${m[1]}?`, back: m[2].replace(/[.]$/, '') });
      else { const k = keyTerm(s); if (k) out.push({ front: s.replace(new RegExp(k, 'i'), '_____'), back: k }); }
      if (out.length >= n) break;
    }
    return out;
  },
  quiz: (t, n = 5) => {
    const terms = [...new Set(sentences(t).map(keyTerm).filter(Boolean))];
    return sentences(t).map((s) => {
      const k = keyTerm(s); if (!k || terms.length < 4) return null;
      const options = shuffle([k, ...shuffle(terms.filter((x) => x !== k)).slice(0, 3)]);
      return { question: s.replace(new RegExp(k, 'i'), '_____'), options, answerIndex: options.indexOf(k) };
    }).filter(Boolean).slice(0, n);
  }
};

const PROMPTS = {
  explain: ['Explain the following study material simply, with one analogy. Plain text.', false],
  summarize: ['Summarize the following study material in 3-4 sentences. Plain text.', false],
  notes: ['Turn the following into concise bullet-point revision notes using "• ". Plain text.', false],
  quiz: ['Create 5 multiple-choice questions from the material. Return ONLY a JSON array of {"question":string,"options":[4 strings],"answerIndex":number}.', true],
  flashcards: ['Create up to 8 flashcards from the material. Return ONLY a JSON array of {"front":string,"back":string}.', true]
};

export async function runTool(action, text, { count } = {}) {
  if (!PROMPTS[action]) throw new Error('Unknown AI action');
  if (config.anthropicKey) {
    try {
      const [sys, json] = PROMPTS[action];
      const out = await callLLM(sys, text.slice(0, 12000));
      return json ? parseJSON(out) : out;
    } catch (e) { console.warn('[ai] LLM failed, using fallback:', e.message); }
  }
  return rule[action](text, count);
}

// ------------------------------------------------------------ study planner --
// tasks: [{title, subject, dueDate:'YYYY-MM-DD', estimateMin, priority 1-3}]
export function rulePlan({ tasks, days, minutesPerDay, startDate }) {
  const start = new Date(startDate || Date.now());
  const dayKeys = Array.from({ length: days }, (_, i) => new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10));
  const plan = dayKeys.map((date) => ({ date, blocks: [], used: 0 }));
  // Earliest deadline first, then higher priority, then bigger tasks.
  const queue = [...tasks].sort((a, b) => (a.dueDate || '9999').localeCompare(b.dueDate || '9999') || (b.priority || 2) - (a.priority || 2) || (b.estimateMin || 0) - (a.estimateMin || 0));
  const BLOCK = 50; const BREAK = 10;
  for (const t of queue) {
    let remaining = t.estimateMin || 50;
    for (const day of plan) {
      if (remaining <= 0) break;
      if (t.dueDate && day.date > t.dueDate) break;
      while (remaining > 0 && day.used + Math.min(BLOCK, remaining) <= minutesPerDay) {
        const len = Math.min(BLOCK, remaining);
        day.blocks.push({ title: t.title, subject: t.subject || null, minutes: len });
        day.used += len + (day.blocks.length ? BREAK : 0); remaining -= len;
      }
    }
    if (remaining > 0) plan.unscheduled = [...(plan.unscheduled || []), { title: t.title, minutes: remaining }];
  }
  return { plan: plan.map(({ date, blocks }) => ({ date, blocks })), unscheduled: plan.unscheduled || [] };
}

export async function makePlan(input) {
  const base = rulePlan(input);
  if (!config.anthropicKey) return { ...base, note: aiMode() };
  try {
    const out = await callLLM(
      'You are a study coach. Given a rule-based draft schedule, improve it: interleave subjects, put hard work early in the day, keep within minutesPerDay, never exceed deadlines. Return ONLY JSON {"plan":[{"date":"YYYY-MM-DD","blocks":[{"title":string,"subject":string|null,"minutes":number}]}],"unscheduled":[{"title":string,"minutes":number}],"tip":string}.',
      JSON.stringify({ ...input, draft: base }), 2500);
    return { ...parseJSON(out), note: 'llm' };
  } catch (e) { console.warn('[ai] plan fallback:', e.message); return { ...base, note: 'rule-based' }; }
}

// ------------------------------------------------------------- tutor / coach --
export async function chat({ message, context = {}, history = [] }) {
  if (config.anthropicKey) {
    try {
      const sys = `You are StudyVerse's friendly study companion. Be warm, brief (max 4 sentences), practical. The student's data today: ${JSON.stringify(context).slice(0, 800)}.`;
      const convo = history.slice(-6).map((h) => `${h.role === 'user' ? 'Student' : 'Companion'}: ${h.text}`).join('\n');
      return { reply: await callLLM(sys, `${convo}\nStudent: ${message}`, 400), mode: 'llm' };
    } catch (e) { console.warn('[ai] chat fallback:', e.message); }
  }
  return { reply: null, mode: 'rule-based' }; // null => extension uses its local rule-based replies
}

export async function coach(stats = {}) {
  const { focusMinutesToday = 0, goalMinutes = 0, streak = 0, topDistraction = null, avgFocusPct = null } = stats;
  if (config.anthropicKey) {
    try { return { text: await callLLM('You are a concise study coach. Give 3 specific, kind, actionable tips from the stats. Plain text bullets with "• ".', JSON.stringify(stats), 400), mode: 'llm' }; }
    catch (e) { console.warn('[ai] coach fallback:', e.message); }
  }
  const tips = [];
  if (goalMinutes && focusMinutesToday < goalMinutes) tips.push(`• You're ${goalMinutes - focusMinutesToday} min from today's goal — one ${Math.min(50, goalMinutes - focusMinutesToday)}-minute block gets you closer.`);
  else if (goalMinutes) tips.push('• Daily goal reached — protect the streak by doing a short review tomorrow morning.');
  if (topDistraction) tips.push(`• ${topDistraction} costs you the most focus. Try blocking it during missions.`);
  if (avgFocusPct !== null && avgFocusPct < 70) tips.push('• Focus is under 70% on average — shorten missions to 25–30 min and take real breaks.');
  if (streak >= 3) tips.push(`• ${streak}-day streak! Consistency beats intensity — keep sessions the same time each day.`);
  if (!tips.length) tips.push('• Start with one 25-minute mission on your hardest task.');
  return { text: tips.join('\n'), mode: 'rule-based' };
}
