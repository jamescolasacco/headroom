// The session's layout against a phone's keyboard: what shows of the page (input/screenarea.js) and where the picture
// goes (viewport.js), with the event sequences and sizes recorded in the iOS 26.3 Simulator (2026-12-24). They prove
// the layout logic, not what a phone does (that was watched there).
import assert from 'node:assert/strict';
import test from 'node:test';
import { ScreenArea, keyboardHeight, isTextField } from '../web/js/input/screenarea.js';
import { Viewport } from '../web/js/viewport.js';
import { SoftKeyboard } from '../web/js/input/softkbd.js';

const on = (target, type, props = {}) => target.dispatchEvent(Object.assign(new Event(type), props));
const field = (over = {}) => ({ matches: s => s.includes('textarea'), readOnly: false, ...over });

/** A phone's page: `width` × `height` px, a visual viewport, animation frames run by frame(). */
function phone(t, { width = 402, height = 714 } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const vv = Object.assign(new EventTarget(), { width, height, offsetTop: 0, offsetLeft: 0, scale: 1 });
  const win = Object.assign(new EventTarget(), { innerHeight: height, visualViewport: vv, devicePixelRatio: 3 });
  const doc = Object.assign(new EventTarget(), { documentElement: { clientWidth: width, clientHeight: height }, activeElement: null, visibilityState: 'visible' });
  const frames = new Map();
  let id = 0;
  Object.assign(globalThis, { window: win, document: doc,
    requestAnimationFrame: fn => { frames.set(++id, fn); return id; }, cancelAnimationFrame: n => { frames.delete(n); } });
  const life = new AbortController();
  t.after(() => life.abort());
  const p = { vv, win, doc, life, layouts: 0, frame() { const due = [...frames.values()]; frames.clear(); due.forEach(fn => fn()); } };
  p.area = new ScreenArea({ signal: life.signal, onChange: () => { p.layouts++; p.fit?.(); } });
  /** iOS reports a new visible area. */
  p.shows = (h, { top = 0, inner = win.innerHeight } = {}) => { vv.height = h; vv.offsetTop = top; win.innerHeight = inner; on(vv, 'resize'); };
  p.turn = (w, h, shown) => { doc.documentElement.clientWidth = vv.width = w; doc.documentElement.clientHeight = win.innerHeight = h; p.shows(shown); };
  p.focus = el => { doc.activeElement = el; on(doc, 'focusin'); };
  return p;
}
const event = (type, target, relatedTarget = null) => { const e = new Event(type); Object.defineProperty(e, 'target', { value: target }); return Object.assign(e, { relatedTarget }); };

test('the session takes the whole page the moment the keyboard\'s field lets go, not when the phone says so', t => {
  const p = phone(t), sink = field();
  p.shows(404);
  assert.deepEqual(p.area.measure(), { top: 0, left: 0, width: 402, height: 404, below: 310 });
  assert.equal(p.area.keyboard, 310);
  const before = p.layouts;
  p.doc.dispatchEvent(event('focusout', sink));
  assert.equal(p.layouts, before, 'not inside the tap: a button that moves between its press and its click misses it');
  p.frame();
  assert.equal(p.layouts, before + 1, 'before the next picture');
  assert.deepEqual(p.area.measure(), { top: 0, left: 0, width: 402, height: 714, below: 0 });
  assert.equal(p.area.keyboard, 0);
  t.mock.timers.tick(800);
  p.shows(714); // what the phone says ~450-800 ms later changes nothing
  assert.equal(p.area.leaving, 0);
  assert.deepEqual(p.area.measure(), { top: 0, left: 0, width: 402, height: 714, below: 0 });
});

test('a keyboard that stays after all (another field, or no word from the phone) is laid out for again', t => {
  const p = phone(t), a = field(), b = field();
  p.shows(404);
  p.doc.dispatchEvent(event('focusout', a, b)); // straight on to another field
  assert.equal(p.area.leaving, 0);
  p.doc.dispatchEvent(event('focusout', a));    // iOS: let go first, then the other
  p.doc.dispatchEvent(event('focusin', b));
  p.frame();
  assert.equal(p.area.measure().height, 404);
  p.doc.dispatchEvent(event('focusout', b));
  p.frame();
  assert.equal(p.area.measure().height, 714);
  t.mock.timers.tick(2000);
  assert.equal(p.area.measure().height, 404, 'it never went');
  // Buttons and read-only fields have no keyboard to take away; with none up, nothing is on its way out.
  p.doc.dispatchEvent(event('focusout', { matches: () => false }));
  p.doc.dispatchEvent(event('focusout', field({ readOnly: true })));
  assert.equal(p.area.leaving, 0);
  p.shows(714);
  p.doc.dispatchEvent(event('focusout', a));
  assert.equal(p.area.leaving, 0);
});

test('the keyboard is measured against the page, also when iOS scrolls the page to the field', t => {
  const p = phone(t);
  p.shows(377, { top: 326.66, inner: 387 }); // recorded with a field low in a sheet
  assert.equal(keyboardHeight(), 337);
  const m = p.area.measure();
  assert.equal(m.top, 326.66);
  assert.ok(Math.abs(m.below - 10.34) < 0.01);
  p.shows(614, { top: 100, inner: 614 }); // a hardware keyboard: only the form bar
  assert.equal(p.area.keyboard, 0);
  p.shows(874, { inner: 874, top: 111 }); // the Home Screen app: scrolled past the page, no keyboard
  assert.equal(keyboardHeight(), 0);
});

test('mid-turn sizes that can\'t be right leave the session where it was', t => {
  const p = phone(t);
  p.shows(404);
  const was = p.area.measure();
  p.shows(-8);
  assert.equal(p.area.measure(), was);
  p.turn(874, 296, 63);
  assert.equal(p.area.measure().height, 63);
});

test('a session started from a field on the home page opens at full height while that keyboard slides away', t => {
  const p = phone(t);
  p.shows(404);
  p.doc.activeElement = null; // the page let go of the field as it left the home page
  const area = new ScreenArea({ signal: p.life.signal, onChange() { } });
  assert.equal(area.measure().height, 714);
  assert.equal(area.keyboard, 0);
  p.shows(714);
  assert.equal(area.leaving, 0);
  p.shows(404);
  p.doc.activeElement = field();
  assert.equal(new ScreenArea({ signal: p.life.signal, onChange() { } }).measure().height, 404, 'one that is typed on stays');
});

test('ending the session stops it listening', t => {
  const p = phone(t);
  p.shows(404);
  p.doc.dispatchEvent(event('focusout', field()));
  p.life.abort();
  p.frame();
  t.mock.timers.tick(5000);
  const n = p.layouts;
  p.shows(714); on(p.win, 'resize');
  assert.equal(p.layouts, n);
});

/** The session's own wiring (session.js _fitToScreen and layoutChrome): 64 px of toolbar, or a 98 px dock while typing. */
function session(p, { dock = 98, bar = 64 } = {}) {
  const viewer = { style: { setProperty() { } }, box: { width: 402, height: 714 }, getBoundingClientRect: () => ({ left: 0, top: 0, ...viewer.box }) };
  const v = new Viewport(viewer, { style: {} });
  const sink = Object.assign(new EventTarget(), field(), { setSelectionRange() { } });
  sink.focus = () => { if (p.doc.activeElement === sink) return; p.doc.activeElement = sink; on(sink, 'focus'); p.doc.dispatchEvent(event('focusin', sink)); };
  sink.blur = () => { if (p.doc.activeElement !== sink) return; p.doc.activeElement = null; on(sink, 'blur'); p.doc.dispatchEvent(event('focusout', sink)); };
  const kbd = new SoftKeyboard({ sink, signal: p.life.signal, touch: true });
  const seen = [];
  const look = () => { const at = [Math.round(v.oy), Math.round(v.encH * v.scale)]; if (`${at}` !== `${seen.at(-1)}`) seen.push(at); };
  const bars = () => v.setInsets(0, kbd.open ? dock : p.area.keyboard ? 0 : bar);
  p.fit = () => {
    const a = p.area.measure();
    viewer.box = { width: a.width, height: a.height };
    kbd.viewportChanged();
    v.setKeyboard(kbd.open || !!p.area.keyboard, p.area.keyboard);
    bars();
    v.layout();
  };
  kbd.addEventListener('change', () => { v.setKeyboard(kbd.open || !!p.area.keyboard, p.area.keyboard); bars(); });
  v.setSizes(1280, 720); p.fit(); look();
  /** What was painted: once per frame. */
  const paint = () => { p.frame(); look(); };
  return { v, kbd, sink, seen, paint };
}

test('opening and hiding the keyboard moves the picture once each way and never changes its size', t => {
  for (const [w, h, up] of [[402, 714, 404], [874, 341, 108]]) {
    const p = phone(t, { width: w, height: h });
    const s = session(p, w > h ? { dock: 52 } : {});
    const [home] = s.seen;
    s.kbd.show(); s.paint();
    p.shows(up); s.paint();
    const typing = s.seen.at(-1);
    s.seen.length = 0;
    s.kbd.hide(); s.paint();
    t.mock.timers.tick(450);
    p.shows(h); s.paint();
    assert.deepEqual(s.seen, [home], `${w}x${h}: straight back to where it was`);
    assert.equal(typing[1], home[1], 'the same size while typing');
    t.mock.timers.reset();
  }
});

test('turning the phone with the keyboard up fits the picture to the turned page, not to the strip above the keys', t => {
  const p = phone(t), s = session(p);
  s.kbd.show(); p.shows(404); s.paint();
  p.turn(874, 296, 63); s.paint();
  assert.equal(Math.round(s.v.encH * s.v.scale), 296 - 64, 'as big as it will be without the keyboard');
  assert.equal(s.kbd.open, true);
  p.turn(402, 714, 404); s.paint();
  assert.equal(Math.round(s.v.encH * s.v.scale), 226);
  s.kbd.hide(); s.paint();
  assert.deepEqual(s.seen.at(-1), [Math.round((714 - 64 - 226.125) / 2), 226]);
});

test('the pointer stays in the strip above the keys, however thin', t => {
  const p = phone(t, { width: 874, height: 341 }), s = session(p, { dock: 52 });
  s.kbd.show(); p.shows(63); s.paint();
  for (const ny of [0, 0.3, 0.75, 1]) {
    s.v.follow(0.5, ny, 56);
    const y = s.v.oy + ny * s.v.encH * s.v.scale;
    assert.ok(y >= 0 && y <= 11, `pointer at ${ny} shows at ${y} of 11 px`);
  }
});

test('text fields are the ones a keyboard types into', () => {
  assert.equal(isTextField(null), false);
  assert.equal(isTextField({}), false);
  assert.equal(isTextField(field()), true);
});
