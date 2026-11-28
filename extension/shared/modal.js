// shared/modal.js
// One reusable, promise-based modal used everywhere a decision needs to be
// made without risking accidental data loss: mission cancellation, paused
// reminders, crash recovery, break suggestions, delete confirmations. Every
// caller gets the same glassmorphism treatment and keyboard behavior for free.
//
//   const choice = await showModal({
//     icon: '🚀',
//     title: 'Mission in Progress',
//     message: 'Do you want to save your current progress?',
//     actions: [
//       { label: 'Save & Exit', value: 'save', variant: 'primary' },
//       { label: 'Discard', value: 'discard', variant: 'danger' },
//       { label: 'Continue Mission', value: 'continue', variant: 'ghost' }
//     ]
//   });
//   // choice === 'save' | 'discard' | 'continue' | null (backdrop/Escape, only if dismissible)

import { el } from './dom.js';

let activeModal = null; // guards against stacking two modals at once

export function showModal({ icon = null, title, message = '', actions = [], dismissible = true, dismissValue = null }) {
  return new Promise((resolve) => {
    // If something's already open, resolve it as dismissed before replacing it —
    // callers should never end up with two modals racing for the same click.
    if (activeModal) activeModal.close(dismissValue);

    const backdrop = el('div', { class: 'modal-backdrop' });
    const actionsRow = el('div', { class: 'modal-actions' });

    const card = el('div', { class: 'modal-card', role: 'alertdialog', 'aria-modal': 'true', tabindex: '-1' }, [
      icon ? el('div', { class: 'modal-icon' }, [icon]) : null,
      el('div', { class: 'modal-title' }, [title]),
      message ? el('div', { class: 'modal-message' }, [message]) : null,
      actionsRow
    ]);
    backdrop.appendChild(card);

    function close(value) {
      if (activeModal !== controller) return;
      activeModal = null;
      document.removeEventListener('keydown', onKeydown);
      backdrop.classList.add('is-closing');
      setTimeout(() => backdrop.remove(), 160);
      resolve(value);
    }

    function onKeydown(e) {
      if (e.key === 'Escape' && dismissible) close(dismissValue);
      else if (e.key === 'Enter' && actions.length) {
        const primary = actions.find((a) => a.variant === 'primary') || actions[0];
        close(primary.value);
      }
    }

    actions.forEach((action) => {
      const btn = el('button', {
        type: 'button',
        class: `btn btn-${action.variant === 'danger' ? 'danger' : action.variant === 'ghost' ? 'ghost' : 'primary'} btn-block`
      }, [action.label]);
      btn.addEventListener('click', () => close(action.value));
      actionsRow.appendChild(btn);
    });

    if (dismissible) {
      backdrop.addEventListener('mousedown', (e) => {
        if (e.target === backdrop) close(dismissValue);
      });
    }

    const controller = { close };
    activeModal = controller;

    document.body.appendChild(backdrop);
    document.addEventListener('keydown', onKeydown);
    requestAnimationFrame(() => {
      backdrop.classList.add('is-visible');
      card.focus();
    });
  });
}
