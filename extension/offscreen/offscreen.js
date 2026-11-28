// offscreen/offscreen.js
// Runs inside an offscreen document (which has full Web Audio API access,
// unlike the service worker). background.js creates this document the first
// time it needs a sound, then just sends a message for every subsequent alert.

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'PLAY_ALERT_SOUND') {
    playAlert();
  } else if (msg.type === 'PLAY_COMPLETION_SOUND') {
    playCompletion(msg.sound, msg.customSoundDataUrl);
  } else if (msg.type === 'AMBIENT_SET') {
    setAmbientVolume(msg.sound, msg.volume);
  } else if (msg.type === 'AMBIENT_STOP_ALL') {
    stopAllAmbient();
  } else if (msg.type === 'FOCUS_TICK') {
    setFocusTick(msg.on, msg.style, msg.volume);
  }
});

function playAlert() {
  try {
    const ctx = new AudioContext();

    // Two descending tones — classic "warning" sound.
    // First tone: high (880 Hz), second tone: lower (550 Hz), slight delay between.
    const tones = [
      { freq: 880, startAt: 0,    duration: 0.18 },
      { freq: 550, startAt: 0.20, duration: 0.22 }
    ];

    tones.forEach(({ freq, startAt, duration }) => {
      const osc  = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.type = 'sine';
      osc.frequency.value = freq;

      // Quick fade-in then smooth fade-out so it's alerting but not jarring
      const t0 = ctx.currentTime + startAt;
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(0.35, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + duration);

      osc.start(t0);
      osc.stop(t0 + duration);
    });

    // Close the AudioContext a bit after the last tone finishes to free resources.
    setTimeout(() => ctx.close(), 800);
  } catch (err) {
    // AudioContext may fail in some environments — silently ignore.
    console.warn('StudyVerse: could not play alert sound', err);
  }
}

/**
 * Plays the user's chosen mission-completion sound. 'chime' and 'bell' are
 * synthesized (no audio assets to ship/host), 'custom' plays back whatever
 * clip the person uploaded in Settings (stored as a data: URL), and 'none'
 * never reaches here (background.js already short-circuits it).
 */
function playCompletion(sound, customSoundDataUrl) {
  try {
    if (sound === 'custom' && customSoundDataUrl) {
      const audio = new Audio(customSoundDataUrl);
      audio.volume = 0.95;
      audio.play().catch((err) => console.warn('StudyVerse: custom sound playback failed', err));
      return;
    }

    const ctx = new AudioContext();

    // Soft Chime: a gentle rising two-note major interval — warm, not alarming.
    // Bell: a single bright tone with a long, ringing decay.
    const notes = sound === 'bell'
      ? [{ freq: 987.77, startAt: 0, duration: 1.6, type: 'sine', peak: 0.42 }]
      : [
          { freq: 659.25, startAt: 0.00, duration: 0.5, type: 'sine', peak: 0.34 },
          { freq: 987.77, startAt: 0.12, duration: 0.7, type: 'sine', peak: 0.36 }
        ];

    notes.forEach(({ freq, startAt, duration, type, peak }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.type = type;
      osc.frequency.value = freq;

      const t0 = ctx.currentTime + startAt;
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(peak, t0 + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + duration);

      osc.start(t0);
      osc.stop(t0 + duration);
    });

    setTimeout(() => ctx.close(), 2200);
  } catch (err) {
    console.warn('StudyVerse: could not play completion sound', err);
  }
}

// ---------------------------------------------------------------------------
// Ambient Sound Mixer — Rain, Ocean Waves, Fireplace, Cafe Hum, Wind, Brown
// Noise, White Noise, and a soft Lo-fi pad. All procedurally generated with
// the Web Audio API (buffered/looped noise through filters + slow LFOs) —
// no bundled audio assets, so nothing to license or ship. Independently
// volume-controlled so several can layer at once (a real "mixer"), and the
// whole engine runs on a single shared AudioContext kept alive for as long
// as this offscreen document exists.
// ---------------------------------------------------------------------------

let ambientCtx = null;
const ambientVoices = {}; // name -> { source, filter, gain, lfo, crackleTimer }

function getAmbientCtx() {
  if (!ambientCtx) ambientCtx = new AudioContext();
  return ambientCtx;
}

/** Builds a few seconds of looping noise. 'white' = flat spectrum, 'brown' = deeper/softer (random-walk integrated). */
function makeNoiseBuffer(ctx, seconds, type) {
  const length = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  if (type === 'brown') {
    let last = 0;
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02;
      data[i] = last * 3.2;
    }
  } else {
    for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
  }
  return buffer;
}

// Each ambience is just a noise color + an optional filter + an optional
// slow LFO breathing the filter's cutoff (for waves/wind's natural swell).
const AMBIENT_DEFS = {
  rain: { noise: 'white', seconds: 3, filter: { type: 'bandpass', freq: 3200, Q: 0.7 }, peak: 0.5 },
  ocean: { noise: 'brown', seconds: 5, filter: { type: 'lowpass', freq: 450, Q: 0.8 }, lfo: { rate: 0.09, depth: 280 }, peak: 0.7 },
  fireplace: { noise: 'brown', seconds: 4, filter: { type: 'lowpass', freq: 700, Q: 0.5 }, peak: 0.45, crackle: true },
  cafe: { noise: 'brown', seconds: 4, filter: { type: 'lowpass', freq: 950, Q: 0.4 }, peak: 0.38 },
  wind: { noise: 'white', seconds: 4, filter: { type: 'bandpass', freq: 500, Q: 0.5 }, lfo: { rate: 0.14, depth: 240 }, peak: 0.4 },
  brownNoise: { noise: 'brown', seconds: 4, filter: null, peak: 0.5 },
  whiteNoise: { noise: 'white', seconds: 3, filter: null, peak: 0.3 },
  lofi: { pad: true, peak: 0.35 }
};

function startAmbientVoice(name) {
  const def = AMBIENT_DEFS[name];
  if (!def) return null;
  const ctx = getAmbientCtx();
  const gain = ctx.createGain();
  gain.gain.value = 0; // ramp up in setAmbientVolume
  gain.connect(ctx.destination);

  if (def.pad) {
    // Lo-fi: a slow, soft, detuned chord pad instead of noise — warm background hum.
    const freqs = [130.81, 164.81, 196.0, 246.94]; // C3 major7-ish
    const oscs = freqs.map((f) => {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = f;
      const voiceGain = ctx.createGain();
      voiceGain.gain.value = 0.22;
      osc.connect(voiceGain);
      voiceGain.connect(gain);
      osc.start();
      return osc;
    });
    const lfo = ctx.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 0.06;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 0.06;
    lfo.connect(lfoGain);
    lfoGain.connect(gain.gain);
    lfo.start();
    return { source: oscs, filter: null, gain, lfo, crackleTimer: null };
  }

  const buffer = makeNoiseBuffer(ctx, def.seconds, def.noise);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.loop = true;

  let filter = null;
  let lfo = null;
  if (def.filter) {
    filter = ctx.createBiquadFilter();
    filter.type = def.filter.type;
    filter.frequency.value = def.filter.freq;
    filter.Q.value = def.filter.Q;
    source.connect(filter);
    filter.connect(gain);
    if (def.lfo) {
      lfo = ctx.createOscillator();
      lfo.type = 'sine';
      lfo.frequency.value = def.lfo.rate;
      const lfoGain = ctx.createGain();
      lfoGain.gain.value = def.lfo.depth;
      lfo.connect(lfoGain);
      lfoGain.connect(filter.frequency);
      lfo.start();
    }
  } else {
    source.connect(gain);
  }
  source.start();

  let crackleTimer = null;
  if (def.crackle) {
    // Random little "pop" transients layered on top of the fireplace bed.
    const scheduleCrackle = () => {
      const delay = 250 + Math.random() * 900;
      crackleTimer = setTimeout(() => {
        try {
          const popBuf = makeNoiseBuffer(ctx, 0.06, 'white');
          const pop = ctx.createBufferSource();
          pop.buffer = popBuf;
          const popFilter = ctx.createBiquadFilter();
          popFilter.type = 'bandpass';
          popFilter.frequency.value = 1200 + Math.random() * 2000;
          popFilter.Q.value = 3;
          const popGain = ctx.createGain();
          const t0 = ctx.currentTime;
          popGain.gain.setValueAtTime(0, t0);
          popGain.gain.linearRampToValueAtTime(0.18 + Math.random() * 0.12, t0 + 0.005);
          popGain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.05);
          pop.connect(popFilter);
          popFilter.connect(popGain);
          popGain.connect(gain);
          pop.start(t0);
        } catch (err) { /* voice may have been stopped mid-schedule */ }
        scheduleCrackle();
      }, delay);
    };
    scheduleCrackle();
  }

  return { source, filter, gain, lfo, crackleTimer };
}

function setAmbientVolume(name, volume) {
  const v = Math.max(0, Math.min(1, Number(volume) || 0));
  const def = AMBIENT_DEFS[name];
  if (!def) return;
  try {
    if (v <= 0) {
      stopAmbientVoice(name);
      return;
    }
    let voice = ambientVoices[name];
    if (!voice) {
      voice = startAmbientVoice(name);
      if (!voice) return;
      ambientVoices[name] = voice;
    }
    const ctx = getAmbientCtx();
    voice.gain.gain.cancelScheduledValues(ctx.currentTime);
    voice.gain.gain.linearRampToValueAtTime(v * def.peak, ctx.currentTime + 0.4);
  } catch (err) {
    console.warn('StudyVerse: ambient sound error', err);
  }
}

function stopAmbientVoice(name) {
  const voice = ambientVoices[name];
  if (!voice) return;
  try {
    const ctx = getAmbientCtx();
    voice.gain.gain.cancelScheduledValues(ctx.currentTime);
    voice.gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.3);
    if (voice.crackleTimer) clearTimeout(voice.crackleTimer);
    setTimeout(() => {
      try {
        if (Array.isArray(voice.source)) voice.source.forEach((o) => o.stop());
        else voice.source.stop();
      } catch (err) { /* already stopped */ }
      if (voice.lfo) { try { voice.lfo.stop(); } catch (err) { /* already stopped */ } }
    }, 350);
  } catch (err) {
    // best-effort cleanup
  }
  delete ambientVoices[name];
}

function stopAllAmbient() {
  Object.keys(ambientVoices).forEach(stopAmbientVoice);
}


// ---------------------------------------------------------------------------
// Focus Lab ticking sound — one short click per second while a work phase runs.
// ---------------------------------------------------------------------------
let tickTimer = null;
let tickCtx = null;
let tickN = 0;

function setFocusTick(on, style = 'soft', volume = 0.4) {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  if (!on || style === 'off' || !(volume > 0)) return;
  try { tickCtx = tickCtx || new AudioContext(); } catch { return; }
  tickTimer = setInterval(() => playTick(style, volume), 1000);
}

function playTick(style, volume) {
  try {
    const ctx = tickCtx; if (ctx.state === 'suspended') ctx.resume();
    const t0 = ctx.currentTime; const gain = ctx.createGain(); gain.connect(ctx.destination);
    const vol = Math.min(1, Math.max(0, volume)) * 0.35;
    tickN++;
    if (style === 'wood') {
      const buf = ctx.createBuffer(1, ctx.sampleRate * 0.04, ctx.sampleRate); const d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.006));
      const src = ctx.createBufferSource(); src.buffer = buf;
      const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = tickN % 2 ? 900 : 650; f.Q.value = 6;
      src.connect(f); f.connect(gain); gain.gain.value = vol * 3; src.start(t0);
      return;
    }
    const osc = ctx.createOscillator(); osc.connect(gain);
    osc.type = style === 'clock' ? 'square' : 'sine';
    osc.frequency.value = style === 'clock' ? (tickN % 2 ? 1800 : 1400) : 1200;
    gain.gain.setValueAtTime(0, t0); gain.gain.linearRampToValueAtTime(vol, t0 + 0.002); gain.gain.exponentialRampToValueAtTime(0.0001, t0 + (style === 'clock' ? 0.03 : 0.05));
    osc.start(t0); osc.stop(t0 + 0.06);
  } catch { /* audio is best-effort */ }
}
