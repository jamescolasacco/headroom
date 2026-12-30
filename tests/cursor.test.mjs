import assert from 'node:assert/strict';
import test from 'node:test';
import { CursorRenderer } from '../web/js/cursor.js';

function fixture(t) {
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  const tick = ms => { now += ms; t.mock.timers.tick(ms); };
  const viewport = Object.assign(new EventTarget(), { srcW: 2000, srcH: 1000, encW: 1000, encH: 510, scale: 1 });
  const layer = { style: {} };
  const el = { style: {}, replaceChildren(node) { this.firstChild = node ?? null; } };
  globalThis.window = { devicePixelRatio: 2 };
  globalThis.document = { createElement: () => ({
    getContext: () => ({ putImageData() {}, drawImage() {} }),
    toDataURL() { return 'data:image/png;base64,' + this.width + 'x' + this.height; },
  }) };
  globalThis.ImageData = class {};
  const cursor = new CursorRenderer(layer, el, viewport);
  return { layer, el, viewport, cursor, tick };
}

const shape = id => ({ id, w: 32, h: 32, hotX: 2, hotY: 4, rgba: new Uint8ClampedArray(32 * 32 * 4) });

test('an active mouse stays local through hidden position reports, with no second drawn cursor', t => {
  const { layer, el, cursor, tick } = fixture(t);
  cursor.setShape(shape(1));
  cursor.setPosition(50, 50, true);
  assert.match(layer.style.cursor, /32x32.*1 2, default/);
  cursor.setLocalPosition(800, 700);
  cursor.setPosition(300, 150, false);
  assert.equal(layer.style.cursor, 'default');
  tick(600);
  cursor.setLocalPosition(900, 200);
  tick(101);
  assert.equal(layer.style.cursor, 'default');
  assert.equal(el.hidden, true);
  tick(600);
  assert.equal(layer.style.cursor, 'none');
  cursor.setVisible(true);
  assert.match(layer.style.cursor, /32x32/);
});

test('trackpad shows immediate feedback even before a shape or while Windows reports hidden', t => {
  const { layer, el, cursor, tick, viewport } = fixture(t);
  cursor.setMode('overlay');
  cursor.setLocalPosition(800, 700);
  assert.equal(layer.style.cursor, 'none');
  assert.equal(el.hidden, false);
  assert.equal(el.firstChild, null);
  assert.equal(el.style.transform, 'translate3d(400px, 357px, 0)');
  assert.deepEqual(cursor.normalized, { nx: 0.4, ny: 0.7 });
  tick(200);
  cursor.setShape(shape(2));
  cursor.setVisible(true);
  assert.equal(el.firstChild, cursor.current.canvas);
  viewport.scale = 2;
  viewport.dispatchEvent(new Event('change'));
  assert.equal(el.style.transform, 'translate3d(399px, 355px, 0)');
  tick(800);
  assert.equal(el.hidden, false);
  cursor.setVisible(false);
  assert.equal(el.hidden, true);
  cursor.setLocalPosition(820, 710);
  cursor.cancelLocal();
  assert.equal(el.hidden, true);
});

test('pointer lock and view-only mode never synthesize local motion', t => {
  const { layer, el, cursor } = fixture(t);
  cursor.setLocalPosition(250, 240);
  for (const mode of ['locked', 'watch']) {
    cursor.setMode(mode);
    cursor.setPosition(50, 150, false);
    cursor.setLocalPosition(900, 300);
    assert.equal(el.hidden, true);
    assert.equal(layer.style.cursor, mode === 'locked' ? 'none' : 'default');
    cursor.setPosition(50, 150, true);
    assert.equal(el.hidden, false);
    assert.equal(el.style.transform, 'translate3d(25px, 76.5px, 0)');
  }
});

test('cursor shapes follow host FIFO order, fall back after eviction and reset on reconnect', t => {
  const { cursor, layer, el, viewport } = fixture(t);
  cursor.setPosition(50, 50, true);
  for (let id = 1; id <= 64; id++) cursor.setShape(shape(id));
  cursor.setShape({ id: 1 });
  cursor.setShape(shape(65));
  assert.equal(cursor.shapes.size, 64);
  cursor.setShape({ id: 1 });
  assert.equal(cursor.current, null);
  assert.equal(layer.style.cursor, 'default');
  cursor.setShape(shape(1));
  assert.equal(cursor.current.id, 1);
  assert.equal(cursor.shapes.has(2), false);
  cursor.setMode('overlay');
  cursor.reset();
  assert.equal(el.hidden, true);
  assert.equal(el.firstChild, null);
  assert.equal(cursor.shapes.size + cursor.cssCache.size, 0);
  assert.deepEqual(cursor.normalized, { nx: 0.5, ny: 0.5 });
  cursor.dispose();
  layer.style.cursor = 'pointer';
  viewport.dispatchEvent(new Event('change'));
  assert.equal(layer.style.cursor, 'pointer');
});

test('large zoomed cursor images and hotspots fit within the browser size limit', t => {
  const { cursor, layer, viewport } = fixture(t);
  viewport.scale = 12;
  cursor.setPosition(1, 1, true);
  cursor.setShape({ ...shape(1), hotX: 65535, hotY: 65535 });
  assert.match(layer.style.cursor, /128x128.*62 62, default/);
});

test('while an app holds the pointer in place, the pointer is the computer\'s: shown or hidden where it has it', t => {
  const { layer, el, cursor, tick } = fixture(t);
  cursor.setMode('overlay');
  cursor.setShape(shape(1));
  cursor.setPosition(100, 100, true);
  cursor.setLocalPosition(300, 300);
  cursor.setHeld(true);
  cursor.setPosition(100, 100, true);
  const at = el.style.transform;
  cursor.setLocalPosition(500, 900);
  assert.equal(el.style.transform, at);
  cursor.setPosition(100, 100, false);       // the app hides it while the knob turns
  assert.equal(el.hidden, true);
  cursor.setHeld(false);
  cursor.setPosition(100, 100, true);
  assert.equal(el.hidden, false);
  cursor.setMode('css');
  cursor.setHeld(true);
  cursor.setPosition(100, 100, false);
  cursor.setLocalPosition(500, 900);
  tick(10);
  assert.equal(layer.style.cursor, 'none');
});

test('a mouse on a knob: its own cursor is hidden while the app holds the pointer, which is drawn at the knob', t => {
  const { layer, el, cursor } = fixture(t);
  cursor.setShape(shape(4));
  cursor.setPosition(800, 700, true);
  assert.equal(el.hidden, true);
  cursor.setHeld(true);
  assert.equal(layer.style.cursor, 'none');
  assert.equal(el.hidden, false);
  const at = el.style.transform;
  cursor.setLocalPosition(900, 100);
  assert.equal(el.style.transform, at, 'it stays at the knob');
  cursor.setPosition(800, 700, false);
  assert.equal(el.hidden, true, 'hidden there: hidden here');
  assert.equal(layer.style.cursor, 'none');
  cursor.setPosition(810, 700, true);
  assert.notEqual(el.style.transform, at, 'or where the computer moves it');
  cursor.setHeld(false);
  assert.equal(el.hidden, true);
  assert.match(layer.style.cursor, /32x32/);
});

test('a mouse over the picture stays in sight while the computer\'s pointer is on another display, or not known yet', t => {
  const { layer, el, viewport, cursor, tick } = fixture(t);
  viewport.dispatchEvent(new Event('change'));
  assert.equal(layer.style.cursor, 'default');
  cursor.setShape(shape(1));
  cursor.setPosition(50, 50, true);
  assert.match(layer.style.cursor, /32x32/);
  cursor.setAway();
  tick(2000);
  viewport.dispatchEvent(new Event('change'));
  assert.equal(layer.style.cursor, 'default');
  cursor.setPosition(50, 50, false);         // an app there hides it: so does this
  assert.equal(layer.style.cursor, 'none');
  cursor.setAway();
  cursor.setMode('overlay');
  assert.equal(el.hidden, true);             // a finger's pointer: there's none on this display to draw
});
