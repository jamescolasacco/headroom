// Tiny DOM helpers: element builder, toast, bottom-sheet and dialog plumbing.
import { isTextField } from '../input/screenarea.js';

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function svg(pathData, size = 22) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', size); s.setAttribute('height', size);
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = pathData;
  return s;
}

/** The English plural for a count, by the language's rules: plural(3, '1 device', '3 devices'). */
const pluralRules = new Intl.PluralRules('en');
export const plural = (n, one, other) => (pluralRules.select(n) === 'one' ? one : other);

// Switching between light and dark mustn't animate every colour at once: transitions are off for that frame.
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
  const root = document.documentElement;
  root.classList.add('theme-switching');
  void root.offsetHeight; // apply the new colours with transitions off
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')));
});

let uid = 0;
/** A unique id for wiring labels, hints and errors to their controls. */
export const nextId = (prefix = 'hr') => `${prefix}-${++uid}`;

/**
 * Headroom Viewer's and Headroom Server's windows: hover styles apply only while the window is in front (app.css
 * gates every :hover on `:where(html:not([data-bg]))`). A window in the background gets no mouse moves, so the web view
 * keeps showing whatever was under the pointer when it went there: a link that opened the browser stayed lit, and
 * nothing else lit up until the window was clicked again. (Not in a browser tab: there, clicking the address bar takes
 * focus from the page too, and its links don't send you to another app.) Focus in an embedded frame (the human check)
 * still counts as in front.
 */
export function trackWindowFront() {
  const root = document.documentElement;
  const mark = () => root.toggleAttribute('data-bg', !document.hasFocus());
  addEventListener('focus', mark);
  addEventListener('blur', () => setTimeout(mark, 0)); // where focus went (a frame of ours, or another app) is known a moment later
  mark();
}

/**
 * How the page was last used, on <html data-input>: "pointer" after a tap or click, "keys" after a key that moves
 * around the page. Focus the page moves by itself (a dialog closing, coming back from a session) then draws its ring
 * only for keyboard users (app.css): Safari draws one after a tap too. The control last pressed is kept, because
 * Safari doesn't focus a button you tap: confirmAction goes back to it. So is the kind of pointer last moved or pressed
 * ("mouse", "pen" or "touch"), for the message bar (toast).
 */
let pressed = null, pointerInUse = '';
export function trackInput() {
  const root = document.documentElement;
  const set = kind => { if (root.dataset.input !== kind) root.dataset.input = kind; };
  addEventListener('pointerdown', e => {
    set('pointer');
    pressed = e.target?.closest?.(CONTROL) || null;
    pointerInUse = e.pointerType;
  }, true);
  addEventListener('pointermove', e => { pointerInUse = e.pointerType; }, true);
  addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey || MODIFIERS.has(e.key)) return; // a shortcut, or a modifier on its own
    // Typing in a field isn't moving around (a phone's keyboard types too); Tab and Escape always are.
    if (e.key === 'Tab' || e.key === 'Escape' || !isTextField(e.target)) set('keys');
  }, true);
}
const CONTROL = 'button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn']);
/**
 * Focus for a form the page comes back to by itself (a session ended, signed out): its first field, ready to type. After
 * a tap it's the form's heading: a phone opens its keyboard for a field, and nobody asked for it.
 */
export function focusForm(form) {
  const heading = form?.querySelector('h2'), first = form?.querySelector('input:not([type=hidden])');
  const el = pointerInUse === 'touch' && heading ? heading : first;
  if (el && el === heading) el.setAttribute('tabindex', '-1');
  el?.focus({ preventScroll: true });
}

/**
 * Before a dialog or sheet opens after a tap: a text field lets go of the focus (and its keyboard goes). Both give focus
 * back as they close, and on a phone that brought the keyboard up again, unasked.
 */
function leaveField() {
  if (pointerInUse === 'touch' && isTextField(document.activeElement)) document.activeElement.blur();
}

/**
 * Tells screen readers about something that changed, politely. The region (#announcer) is always in the page and
 * starts empty, so every update is read; clearing it first makes a repeated message read again.
 */
let announceTimer = 0, announceQueue = [];
export function announce(message) {
  const el = document.getElementById('announcer');
  if (!el || !message) return;
  announceQueue.push(message);
  el.textContent = '';
  clearTimeout(announceTimer);
  // A moment after clearing (so the same words twice are read again); messages that arrive together are read together.
  announceTimer = setTimeout(() => { el.textContent = announceQueue.join(' '); announceQueue = []; }, 60);
}

let toastTimer = 0, toastLeft = 0, toastSince = 0, toastWired = false;
/**
 * Only the pointer in use (trackInput: the one last moved or pressed), and one that hovers, holds a message by resting
 * on it. After a tap, Safari on a phone reports a mouse where the finger was: it enters whatever opens under that spot,
 * like the message, and never leaves, as nothing moves it (a tap on a session's screen moves the hover without telling
 * the page). It was never moved or pressed, so it doesn't count.
 */
const restsOnToast = e => e.pointerType !== 'touch' && e.pointerType === pointerInUse;
const hideToast = el => {
  if (el.hidePopover && el.matches(':popover-open')) { try { el.hidePopover(); } catch { } }
  else el.hidden = true;
};
/** (Re)starts the countdown to hiding the message, with the time it has left. */
function armToast(el) {
  clearTimeout(toastTimer);
  toastSince = Date.now();
  toastTimer = setTimeout(() => hideToast(el), toastLeft);
}
/** Stops the countdown (a mouse on the message, or the tab in the background): nobody misses a message. */
function pauseToast() {
  if (!toastTimer) return;
  clearTimeout(toastTimer);
  toastTimer = 0;
  toastLeft = Math.max(1200, toastLeft - (Date.now() - toastSince));
}
/**
 * A short message at the bottom of the screen, on every screen. It sits in the top layer (a popover) so it also
 * shows above an open dialog, and it is announced. Longer messages stay longer. `lead`: an element before the words
 * (a person's picture, for who joined).
 */
export function toast(message, ms, lead) {
  const el = document.getElementById('toast');
  if (!el) return;
  if (!toastWired) {
    toastWired = true;
    // Moving on it counts too: a real mouse taking over from the one a tap left there enters nothing new.
    el.addEventListener('pointerenter', e => { if (restsOnToast(e)) pauseToast(); });
    el.addEventListener('pointermove', e => { if (restsOnToast(e)) pauseToast(); });
    el.addEventListener('pointerleave', () => { if (!toastTimer && !el.hidden) armToast(el); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) pauseToast(); else if (!toastTimer && el.textContent) armToast(el); });
    el.addEventListener('toggle', e => { if (e.newState === 'closed') { el.hidden = true; el.textContent = ''; clearTimeout(toastTimer); toastTimer = 0; } });
  }
  if (lead) el.replaceChildren(lead, message); else el.textContent = message;
  el.classList?.toggle('has-lead', !!lead);
  el.hidden = false;
  if (el.showPopover && !el.matches(':popover-open')) { try { el.showPopover(); } catch { } }
  announce(message);
  toastLeft = ms ?? Math.min(9000, Math.max(2600, message.length * 60));
  if (document.hidden) { clearTimeout(toastTimer); toastTimer = 0; } else armToast(el);
}

/** Takes the message down now, if it's still `message` (one that no longer holds, like "Uploading…"). */
export function clearToast(message) {
  const el = document.getElementById('toast');
  if (!el || el.hidden || el.textContent !== message) return;
  clearTimeout(toastTimer);
  toastTimer = 0;
  hideToast(el);
  el.hidden = true;
  el.textContent = '';
}

/**
 * A labelled form field: the label is bound to the input, an optional hint is linked as its description, and
 * an error line below it is linked too and starts empty. Returns the nodes to append plus `error(text)` to show
 * or clear the error (which also marks the field invalid).
 */
export function field(label, input, { hint } = {}) {
  input.id ||= nextId('f');
  const lab = h('label', { class: 'field', for: input.id }, label);
  const hintEl = hint ? h('p', { class: 'hint', id: nextId('hint') }, hint) : null;
  const errEl = h('p', { class: 'field-error', id: nextId('err'), hidden: true });
  const describe = () => {
    const ids = [hintEl && !hintEl.hidden ? hintEl.id : null, errEl.hidden ? null : errEl.id].filter(Boolean).join(' ');
    if (ids) input.setAttribute('aria-describedby', ids); else input.removeAttribute('aria-describedby');
  };
  describe();
  const error = text => {
    errEl.textContent = text || '';
    errEl.hidden = !text;
    if (hintEl) hintEl.hidden = !!text; // the error says what to do; the hint would only repeat it
    if (text) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
    describe();
    // Moving focus to the field reads the error out; when focus is already there, say it.
    if (text && document.activeElement === input) announce(text);
  };
  input.addEventListener('input', () => { if (!errEl.hidden) error(''); });
  return { nodes: [lab, input, hintEl, errEl], error, input };
}

/**
 * Marks a submit button busy without disabling it (a disabled button drops keyboard focus): it shows `busyLabel`,
 * ignores further presses, and is restored by the returned function.
 */
export function busy(button, busyLabel) {
  if (button.getAttribute('aria-disabled') === 'true') return null;
  const label = button.textContent;
  button.setAttribute('aria-disabled', 'true');
  button.classList.add('busy');
  if (busyLabel) button.textContent = busyLabel;
  return () => {
    button.removeAttribute('aria-disabled');
    button.classList.remove('busy');
    button.textContent = label;
  };
}

// ------------------------------------------------------------------ sheet (popover menus in the viewer)
let sheetClose = null;

/**
 * The way out of a dialog or sheet, in its top corner: a sticky strip holds it, so it stays in view while a tall one
 * scrolls (on a phone, its other buttons can be a long scroll away). In a dialog, once it scrolls, the strip turns
 * solid with the dialog's name in it, and the rows pass under it instead of under a floating button.
 */
function closeStrip(cls, onClick, title = '') {
  return h('div', { class: 'close-strip' },
    title ? h('span', { class: 'strip-title', 'aria-hidden': 'true' }, title) : null,
    h('button', { type: 'button', class: `icon-btn ${cls}`, 'aria-label': 'Close', onclick: onClick }, svg('<path d="M18 6 6 18M6 6l12 12"/>', 20)));
}
/** Marks a dialog scrolled (its close strip turns solid) while it isn't at the top. */
function trackScrolled(dlg) {
  const mark = () => dlg.classList.toggle('scrolled', dlg.scrollTop > 4);
  dlg.onscroll = mark;
  mark();
}

/**
 * Opens the session's option sheet. It's named `label` (the name of the button that opened it), else by its first
 * heading; it takes focus, keeps Tab inside it, closes on Escape, its close button or a tap outside, and gives focus
 * back to its button.
 */
export function openSheet(build, { onClose, label } = {}) {
  const sheet = document.getElementById('sheet');
  const backdrop = document.getElementById('sheet-backdrop');
  leaveField();
  const opener = document.activeElement;
  const openerName = opener?.getAttribute?.('aria-label');
  closeSheet();
  sheet.replaceChildren();
  build(sheet);
  const title = sheet.querySelector('h2, h3');
  if (label) { sheet.setAttribute('aria-label', label); sheet.removeAttribute('aria-labelledby'); }
  else if (title) { sheet.removeAttribute('aria-label'); title.id ||= nextId('sheet'); sheet.setAttribute('aria-labelledby', title.id); }
  else { sheet.removeAttribute('aria-label'); sheet.removeAttribute('aria-labelledby'); }
  // A way out you can see (on a phone a tall sheet leaves little to tap around it).
  sheet.prepend(closeStrip('sheet-close', () => close()));
  sheet.hidden = false;
  backdrop.hidden = false;
  const onKey = e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== 'Tab') return;
    // Modal: Tab and Shift+Tab go round the sheet's own controls (the ones showing: not inside a folded section).
    const shown = el => {
      if (el.disabled || !el.getClientRects().length) return false;
      for (let d = el.closest('details'); d; d = d.parentElement?.closest('details')) {
        if (!d.open && !d.querySelector(':scope > summary')?.contains(el)) return false;
      }
      return true;
    };
    const stops = [...sheet.querySelectorAll('button, input:not([type=hidden]), textarea, select, summary, a[href], [tabindex]:not([tabindex="-1"])')]
      .filter(shown);
    if (!stops.length) { e.preventDefault(); return; }
    const first = stops[0], last = stops[stops.length - 1];
    if (e.shiftKey && (document.activeElement === first || !sheet.contains(document.activeElement))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  const close = () => {
    // (Said before it goes: a browser may not tell the page that a field it removes lost the focus, and its keyboard.)
    if (sheet.contains(document.activeElement)) document.activeElement.blur();
    sheet.hidden = true; backdrop.hidden = true; sheet.replaceChildren();
    backdrop.removeEventListener('pointerdown', close);
    sheet.removeEventListener('keydown', onKey);
    sheetClose = null;
    onClose?.();
    // Back to the button that opened it, even if the toolbar was redrawn meanwhile (found again by its name).
    const back = opener?.isConnected ? opener
      : openerName ? document.querySelector(`#toolbar [aria-label="${CSS.escape(openerName)}"]`) : null;
    back?.focus?.({ preventScroll: true });
  };
  backdrop.addEventListener('pointerdown', close);
  sheet.addEventListener('keydown', onKey);
  sheetClose = close;
  // Focus the selected option, else the first control (keyboard users land inside; pointer users don't see a ring: a
  // text field always shows one, so after a tap it isn't a field).
  const tapped = document.documentElement.dataset.input === 'pointer';
  const first = sheet.querySelector('.item.active, [aria-pressed="true"]')
    || [...sheet.querySelectorAll('button:not(.sheet-close):enabled, input:enabled:not([hidden]), textarea:enabled, select:enabled, [tabindex="0"]')]
      .find(el => !(tapped && isTextField(el)));
  first?.focus({ preventScroll: true });
  if (!sheet.contains(document.activeElement)) sheet.querySelector('.sheet-close').focus({ preventScroll: true });
  return close;
}

/**
 * Scrolls a sheet so `field` shows, with its whole row (its buttons) if there's room. Only the sheet moves:
 * scrollIntoView would shift the page behind it too.
 */
export function scrollToField(sheet, field, gap = 8) {
  const view = sheet.getBoundingClientRect(), row = field.closest('.row')?.getBoundingClientRect();
  const r = row && row.height <= view.height - 2 * gap ? row : field.getBoundingClientRect();
  let by = Math.max(0, r.bottom + gap - view.bottom);
  if (r.top - by < view.top + gap) by = r.top - view.top - gap;
  if (Math.abs(by) >= 1) sheet.scrollTop += by;
}

export function closeSheet() { sheetClose?.(); }
export function sheetOpen() { return !!sheetClose; }

export function sheetItem(label, { sub, onClick, active, icon } = {}) {
  return h('button', { class: 'item' + (active ? ' active' : ''), type: 'button', onclick: onClick },
    h('span', {}, icon || null, label), sub != null ? h('span', { class: 'sub' }, sub) : null);
}

export function segmented(options, value, onChange, label) {
  const wrap = h('div', { class: 'seg', role: 'group', 'aria-label': label || null });
  for (const o of options) {
    const b = h('button', { type: 'button', 'aria-pressed': String(o.value === value) }, o.label);
    b.addEventListener('click', () => {
      for (const x of wrap.children) x.setAttribute('aria-pressed', 'false');
      b.setAttribute('aria-pressed', 'true');
      onChange(o.value);
    });
    wrap.append(b);
  }
  return wrap;
}

// ------------------------------------------------------------------ modal dialog
/**
 * Opens the modal dialog. It is named by its first heading. Focus goes to the element marked `autofocus`, else
 * to the heading (so the dialog is read from the top and no keyboard pops up on phones). Its close button (always
 * in view at the top), Escape or a click outside it close it, as Cancel would; closing gives focus back to
 * whatever opened it.
 */
export function dialog(build) {
  const dlg = document.getElementById('dlg');
  leaveField();
  const opener = document.activeElement;
  dlg.replaceChildren();
  return new Promise(resolve => {
    const done = v => { dlg.close(); resolve(v); };
    build(dlg, done);
    dlg.prepend(closeStrip('dlg-close', () => done(), dlg.querySelector('h2')?.textContent || ''));
    trackScrolled(dlg);
    // Outside it is the backdrop (the click lands on the dialog element itself, beyond its box). A press that started
    // inside, like selecting text and letting go outside, doesn't count.
    const outside = e => {
      const r = dlg.getBoundingClientRect();
      return e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
    };
    let pressedOutside = false;
    dlg.onpointerdown = e => { pressedOutside = outside(e); };
    dlg.onclick = e => { if (pressedOutside && outside(e)) done(); pressedOutside = false; };
    const title = dlg.querySelector('h2');
    if (title) {
      title.id ||= nextId('dlg');
      title.tabIndex = -1;
      dlg.setAttribute('aria-labelledby', title.id);
    } else dlg.removeAttribute('aria-labelledby');
    dlg.onclose = () => {
      resolve(undefined);
      if (opener?.isConnected && opener.focus) opener.focus({ preventScroll: true });
    };
    dlg.showModal();
    const first = dlg.querySelector('[autofocus]') || title;
    first?.focus({ preventScroll: true });
    dlg.scrollTop = 0;
    dlg.classList.remove('scrolled');
  });
}

/**
 * Asks before something hard to undo (removing a device, signing a browser out, deleting the account): its own small
 * dialog over whatever is open, with the question, what it means, and one red button; the X at the top or a click
 * outside cancel. On a phone it rises from the bottom, away from the row that was tapped, and it ignores presses for
 * its first half second, so the second tap of a double tap can't confirm. Resolves true once confirmed. `run`, when
 * given, is awaited with the button busy (and an error it throws is shown in the dialog).
 */
export function confirmAction({ title, message, confirm, run }) {
  const dlg = document.getElementById('dlg-confirm');
  if (!dlg) return Promise.resolve(false);
  leaveField();
  // The button that asked: after a tap Safari leaves focus on whatever held it (often the dialog underneath).
  const opener = document.documentElement.dataset.input === 'pointer' && pressed?.isConnected ? pressed : document.activeElement;
  return new Promise(resolve => {
    let settled = false;
    const finish = v => { if (settled) return; settled = true; if (dlg.open) dlg.close(); resolve(v); };
    const err = h('p', { class: 'form-error', role: 'alert' });
    const go = h('button', { type: 'button', class: 'danger-fill' }, confirm);
    const heading = h('h2', { id: nextId('confirm'), tabindex: '-1' }, title);
    const opened = performance.now();
    go.onclick = async () => {
      if (performance.now() - opened < 500 || go.getAttribute('aria-disabled') === 'true') return;
      if (!run) { finish(true); return; }
      err.textContent = '';
      const restore = busy(go, 'Working…');
      try { await run(); finish(true); } catch (e) { err.textContent = e?.body?.message || e?.message || String(e); restore?.(); }
    };
    dlg.replaceChildren(
      closeStrip('dlg-close', () => finish(false)),
      h('div', { class: 'body' }, heading, message ? h('p', { class: 'muted' }, message) : null, err, h('div', { class: 'actions' }, go)));
    dlg.setAttribute('aria-labelledby', heading.id);
    const outside = e => {
      const r = dlg.getBoundingClientRect();
      return e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
    };
    let pressedOutside = false;
    dlg.onpointerdown = e => { pressedOutside = outside(e); };
    dlg.onclick = e => { if (pressedOutside && outside(e)) finish(false); pressedOutside = false; };
    dlg.onclose = () => {
      if (!settled) { settled = true; resolve(false); }
      // Back to the button that asked; it may be gone (the row it removed): then to the heading of what's open under.
      const back = opener?.isConnected && opener.focus ? opener : document.querySelector('dialog[open]:not(#dlg-confirm) h2');
      back?.focus({ preventScroll: true });
    };
    dlg.showModal();
    heading.focus({ preventScroll: true }); // read from the top; Enter can't confirm by accident
  });
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}
