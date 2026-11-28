// shared/dom.js
// A tiny helper for building DOM nodes without ever touching innerHTML.
// Tab titles and URLs are attacker-controllable strings (any website can
// set its own <title>), so every page in this extension builds elements
// with createElement + textContent rather than string-concatenated HTML.
// This file is the one exception that's allowed to think about that.

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * el('div', { class: 'panel', dataset: { index: 3 } }, ['hello', otherNode])
 * - props.ns === 'svg' -> creates the element in the SVG namespace (required
 *   for <svg>, <circle>, <path>, etc. — document.createElement won't work for these)
 * - props.class / props.className -> class attribute (set via setAttribute so
 *   it works identically for HTML and SVG elements)
 * - props.dataset -> dataset.* entries (HTML elements only)
 * - props.on -> { click: fn, ... } event listeners
 * - any other prop is set via setAttribute (style strings, href, src, type, etc.)
 * - children: strings become text nodes, falsy entries are skipped, nodes are appended as-is
 */
export function el(tag, props = {}, children = []) {
  const node = props && props.ns === 'svg' ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);

  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'ns') continue;
    if (key === 'class' || key === 'className') {
      node.setAttribute('class', value);
    } else if (key === 'dataset') {
      for (const [dKey, dVal] of Object.entries(value)) node.dataset[dKey] = dVal;
    } else if (key === 'on') {
      for (const [evt, handler] of Object.entries(value)) node.addEventListener(evt, handler);
    } else if (key === 'html') {
      // Explicit escape hatch for trusted, hand-authored static markup only
      // (e.g. a literal inline SVG string). Never pass dynamic/user content here.
      node.innerHTML = value;
    } else {
      node.setAttribute(key, value);
    }
  }

  const kids = Array.isArray(children) ? children : [children];
  for (const child of kids) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }

  return node;
}

/** Removes all children of a node. */
export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

/** Convenience: replace a node's children in one call. */
export function setChildren(node, children) {
  clear(node);
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
}

/**
 * Delegated click-ripple effect for any `.btn` (or `.btn-ripple-anchor`)
 * element under `root`. Call once per document/page load — it's a single
 * listener, so it keeps working for buttons created after this call
 * (dashboard views rebuild their DOM on every route change).
 */
export function initRipple(root = document) {
  root.addEventListener('click', (e) => {
    const target = e.target.closest('.btn, .btn-ripple-anchor');
    if (!target) return;
    const prevPosition = getComputedStyle(target).position;
    if (prevPosition === 'static') target.style.position = 'relative';
    target.style.overflow = 'hidden';

    const rect = target.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height) * 1.6;
    const ripple = document.createElement('span');
    ripple.className = 'btn-ripple';
    ripple.style.width = ripple.style.height = `${size}px`;
    ripple.style.left = `${e.clientX - rect.left - size / 2}px`;
    ripple.style.top = `${e.clientY - rect.top - size / 2}px`;
    target.appendChild(ripple);
    ripple.addEventListener('animationend', () => ripple.remove());
    setTimeout(() => ripple.remove(), 700); // safety net if animationend doesn't fire (e.g. element removed mid-render)
  });
}

/**
 * Animates the text content of `node` counting from its current numeric
 * value (or 0) up to `target` over `duration` ms, using an ease-out curve.
 * `formatter(value)` controls the displayed string each frame (defaults to
 * a rounded integer).
 */
export function animateNumber(node, target, { duration = 600, formatter = (v) => String(Math.round(v)) } = {}) {
  const start = Number(String(node.textContent).replace(/[^0-9.-]/g, '')) || 0;
  const startTime = performance.now();

  function frame(now) {
    const elapsed = Math.min(1, (now - startTime) / duration);
    const eased = 1 - Math.pow(1 - elapsed, 3); // ease-out cubic
    const value = start + (target - start) * eased;
    node.textContent = formatter(value);
    if (elapsed < 1) requestAnimationFrame(frame);
    else node.textContent = formatter(target);
  }
  requestAnimationFrame(frame);
}
