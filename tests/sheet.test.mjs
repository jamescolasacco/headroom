// The session's sheets (ui/dom.js openSheet) and the focus: on a phone, focus on a text field is a keyboard on screen.
import assert from 'node:assert/strict';
import test from 'node:test';

const page = new EventTarget();
globalThis.addEventListener = page.addEventListener.bind(page);
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });
globalThis.window = {};
globalThis.CSS = { escape: s => s };

/** Just enough of an element for openSheet: a tag, children, focus, and the selectors it asks for. */
class El extends EventTarget {
  constructor(tag) { super(); this.tag = tag; this.kids = []; this.attrs = {}; this.hidden = false; this.log = []; this.scrollTop = 0; this.className = ''; this.style = {}; }
  get isConnected() { return true; }
  setAttribute(k, v) { this.attrs[k] = v; } getAttribute(k) { return this.attrs[k] ?? null; } removeAttribute(k) { delete this.attrs[k]; }
  append(...k) { this.kids.push(...k); } prepend(...k) { this.kids.unshift(...k); } replaceChildren(...k) { this.kids = k; }
  all() { return this.kids.flatMap(k => [k, ...(k.all?.() || [])]); }
  contains(x) { return x === this || this.all().includes(x); }
  matches(sel) { return /^(textarea|input)$/.test(this.tag) && sel.startsWith('textarea'); }
  querySelectorAll() { return this.all().filter(x => ['button', 'textarea', 'input', 'select'].includes(x.tag) && !x.className.includes('sheet-close')); }
  querySelector(sel) {
    if (sel === '.sheet-close') return this.all().find(x => x.className?.includes('sheet-close'));
    if (sel.startsWith('.item.active')) return this.all().find(x => x.className === 'item active');
    return this.querySelectorAll()[0];
  }
  focus() { document.activeElement?.blur?.(); document.activeElement = this; this.log.push('focus'); }
  blur() { if (document.activeElement === this) { document.activeElement = null; this.log.push('blur'); } }
}
globalThis.Node = El;
const sheet = new El('div'), backdrop = new El('div');
sheet.style = {}; sheet.querySelector = sel => (sel === 'h2, h3' ? null : El.prototype.querySelector.call(sheet, sel));
globalThis.document = Object.assign(new EventTarget(), {
  documentElement: { dataset: {} }, activeElement: null, createElement: tag => new El(tag), createElementNS: (_, tag) => new El(tag),
  createTextNode: s => s, getElementById: id => ({ sheet, 'sheet-backdrop': backdrop })[id], querySelector: () => null,
});
const { openSheet, closeSheet, trackInput, scrollToField, focusForm } = await import('../web/js/ui/dom.js');
trackInput();
const press = pointerType => page.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType }));

test('a sheet opened by a tap leaves the phone\'s keyboard down, and closing it doesn\'t bring it up', () => {
  // Android's Back took the keyboard away and left its field focused.
  const sink = new El('textarea');
  sink.focus();
  press('touch');
  openSheet(el => el.append(new El('button')));
  assert.deepEqual(sink.log, ['focus', 'blur']);
  closeSheet();
  assert.deepEqual(sink.log, ['focus', 'blur'], 'no focus back: the phone would show its keyboard, unasked');
});

test('with a mouse, a sheet gives the focus back to the field that had it (typing goes on)', () => {
  const sink = new El('textarea');
  sink.focus();
  press('mouse');
  openSheet(el => el.append(new El('button')));
  closeSheet();
  assert.equal(document.activeElement, sink);
});

test('after a tap a sheet starts on a button, never in a field; from the keyboard it starts on its first control', () => {
  for (const [how, first] of [['touch', 'button'], ['mouse', 'button'], ['keys', 'textarea']]) {
    if (how === 'keys') page.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Tab' })); else press(how);
    openSheet(el => el.append(new El('textarea'), new El('button')));
    assert.equal(document.activeElement.tag, first, how);
    closeSheet();
  }
  press('touch');
  openSheet(el => el.append(new El('textarea')));
  assert.equal(document.activeElement.className, 'icon-btn sheet-close', 'nothing but fields: its close button');
  closeSheet();
});

test('a field in a closing sheet lets go before it is removed, so the page hears its keyboard go', () => {
  press('touch');
  const f = new El('textarea');
  openSheet(el => el.append(f));
  f.focus();
  let inSheet = null;
  f.blur = () => { inSheet = sheet.contains(f); document.activeElement = null; };
  closeSheet();
  assert.equal(inSheet, true);
});

test('a sheet scrolls just enough to show a field with its buttons, or the field alone when only that fits', () => {
  const box = (top, bottom) => ({ top, bottom, height: bottom - top });
  const show = (view, row, field) => {
    const s = { scrollTop: 100, getBoundingClientRect: () => box(...view) };
    scrollToField(s, { closest: () => row && { getBoundingClientRect: () => box(...row) }, getBoundingClientRect: () => box(...field) });
    return s.scrollTop - 100;
  };
  assert.equal(show([0, 365], [398, 582], [404, 514]), 225, 'up from under the keyboard');
  assert.equal(show([0, 365], [100, 284], [106, 216]), 0, 'already showing');
  assert.equal(show([0, 365], [-40, 144], [-34, 76]), -48, 'down from above');
  assert.equal(show([0, 110], [398, 582], [404, 514]), 396, 'taller than the sheet: its top first');
  assert.equal(show([0, 365], null, [404, 514]), 157);
});

test('coming back to a form (a session ended, signed out) opens no keyboard on a phone; a computer is ready to type', () => {
  for (const [how, want] of [['touch', 'h2'], ['mouse', 'input']]) {
    press(how);
    const heading = new El('h2'), first = new El('input');
    focusForm({ querySelector: sel => (sel === 'h2' ? heading : first) });
    assert.equal(document.activeElement.tag, want, how);
  }
  focusForm(null);
});

test('text typed in a sheet is there again after the connection dropped and closed it, once', async () => {
  const { Toolbar } = await import('../web/js/ui/toolbar.js');
  const typed = [];
  const bar = Object.assign(Object.create(Toolbar.prototype), { peek() {}, s: { macHost: true, typeText: t => typed.push(t), clipboard: Object.assign(new EventTarget(), { remote: '' }) } });
  const field = () => sheet.all().find(x => x.tag === 'textarea' && !('readonly' in x.attrs));
  document.querySelector = sel => (sel.startsWith('#sheet textarea') ? field() : null);
  const text = () => field().kids.filter(k => typeof k === 'string').join('');
  press('touch');
  bar.specialSheet();
  field().value = 'half a sentence';
  bar.dropSheet();
  assert.equal(bar._sheetLabel, null, 'closed');
  bar.dropSheet(); // the next failed attempt
  bar.clipboardSheet();
  assert.equal(text(), '', 'another sheet\'s');
  closeSheet();
  bar.specialSheet();
  assert.equal(text(), 'half a sentence');
  closeSheet();
  bar.specialSheet();
  assert.equal(text(), '', 'closed by you: gone');
  closeSheet();
});

test('files picked after the connection dropped (which closes the sheet) still go, to the folder that was open', async () => {
  const { Toolbar } = await import('../web/js/ui/toolbar.js');
  const viewer = new El('div'), life = new AbortController(), sent = [];
  El.prototype.click = function () { this.clicked = true; };
  El.prototype.remove = function () { viewer.kids = viewer.kids.filter(k => k !== this); };
  const get = document.getElementById;
  document.getElementById = id => (id === 'viewer' ? viewer : get(id));
  const bar = Object.assign(Object.create(Toolbar.prototype), { s: { life }, uploadFiles: (files, dir) => sent.push([files, dir]) });
  bar._pickFiles('/one');
  bar._pickFiles('/two');
  assert.equal(viewer.kids.length, 1);
  const input = viewer.kids[0];
  assert.ok(input.clicked);
  closeSheet();
  input.files = ['a.txt'];
  input.dispatchEvent(new Event('change'));
  assert.deepEqual(sent, [[['a.txt'], '/two']]);
  assert.equal(viewer.kids.length, 0);
  document.getElementById = get;
});
