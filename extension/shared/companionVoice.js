// shared/companionVoice.js
// Thin wrappers around the browser-native SpeechSynthesis and
// SpeechRecognition APIs — no network calls, no external service, exactly
// what sections 17-18 of the product spec ask for ("Use browser-native
// SpeechSynthesis API where available... optional backend AI can generate
// responses" — we don't have a backend AI layer yet, so this stays local).
// Both feature-detect and no-op safely where unsupported (older browsers,
// or SpeechRecognition specifically, which is Chromium-only under a
// webkit-prefixed name).

export function isSpeechSynthesisSupported() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window;
}

export function isSpeechRecognitionSupported() {
  return typeof window !== 'undefined' && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

/** Speaks `text` aloud. Cancels any speech already in progress first, so replies don't queue up and talk over each other. */
export function speak(text, { rate = 1, pitch = 1, volume = 1 } = {}) {
  if (!isSpeechSynthesisSupported() || !text) return;
  window.speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = rate;
  utterance.pitch = pitch;
  utterance.volume = volume;
  window.speechSynthesis.speak(utterance);
}

export function stopSpeaking() {
  if (isSpeechSynthesisSupported()) window.speechSynthesis.cancel();
}

/**
 * Starts one voice-input session. Calls onResult(transcript) with the final
 * recognized text, onError(message) on failure, and onEnd() when listening
 * stops (recognized, cancelled, or errored) so the caller can reset its mic
 * button state. Returns a stop() function; call it to cancel early.
 */
export function listenOnce({ onResult, onError, onEnd } = {}) {
  if (!isSpeechRecognitionSupported()) {
    if (onError) onError('Voice input is not supported in this browser.');
    return () => {};
  }
  const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
  const recognition = new SpeechRecognitionCtor();
  recognition.lang = navigator.language || 'en-US';
  recognition.interimResults = false;
  recognition.maxAlternatives = 1;

  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    if (onEnd) onEnd();
  };

  recognition.onresult = (event) => {
    const transcript = event.results?.[0]?.[0]?.transcript || '';
    if (onResult) onResult(transcript);
  };
  recognition.onerror = (event) => {
    if (onError) onError(event.error === 'not-allowed' ? 'Microphone access was blocked.' : `Voice input error: ${event.error}`);
  };
  recognition.onend = finish;

  try {
    recognition.start();
  } catch {
    if (onError) onError('Could not start voice input.');
    finish();
    return () => {};
  }

  return () => {
    try { recognition.stop(); } catch { /* already stopped */ }
  };
}
