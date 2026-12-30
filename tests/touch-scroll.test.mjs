// The phone scroll, the extra-key dock and the keyboard share a host. Check their
// packets together so a stale modifier can't turn the next wheel into a shortcut.
import assert from 'node:assert/strict';
import test from 'node:test';
import { touchFixture } from './touch-fixture.mjs';

globalThis.window = {};
globalThis.matchMedia = () => ({ matches: false });
const { StickyModifiers, ExtraKeysBar } = await import('../web/js/ui/extrakeys.js');
const { KeyboardInput } = await import('../web/js/input/keyboard.js');
const X = 190, Y = 310;

function phone(t, { stepped = false } = {}) {
  const f = touchFixture(t);
  f.ctx.steppedScroll = () => stepped;
  const keyboard = f.ctx.keyboard = new KeyboardInput(f.ctx);
  const mods = f.ctx.mods = new StickyModifiers(keyboard);
  const bar = Object.assign(Object.create(ExtraKeysBar.prototype), { mods, keyboard, visible: true, el: {} });
  return { ...f, keyboard, mods, bar };
}

test('hiding the extra keys clears armed and locked Shift before another phone scroll', t => {
  for (const lock of [false, true]) {
    const f = phone(t);
    f.mods.tap('ShiftLeft');
    if (lock) f.mods.tap('ShiftLeft');
    f.bar.hide();
    f.two(X, Y, 0, -140);
    f.advance(1700);
    assert.equal(f.mods.hasActive(), false);
    assert.ok(f.host().wheel.y < 0);
    assert.equal(f.sent.some(e => e.p[0] === 'key'), false);
  }
});

test('locked Shift is held only during each stroke and a plain wheel follows unlocking', t => {
  for (const stepped of [false, true]) {
    const f = phone(t, { stepped });
    f.mods.tap('ShiftLeft'); f.mods.tap('ShiftLeft');
    for (let stroke = 0; stroke < 12; stroke++) {
      f.two(X, Y, 0, -100);
      assert.deepEqual([...f.keyboard.down], []);
      assert.equal(f.mods.state.get('ShiftLeft'), 'locked');
      assert.equal(f.touch.inertia, 0);
    }
    f.mods.tap('ShiftLeft');
    f.two(X, Y, 0, -100);
    f.advance(1700);
    const held = [];
    let shifted = false;
    for (const { p } of f.sent) {
      if (p[0] === 'key') shifted = !!p[2];
      if (p[0] === 'at') held.push([]);
      if (p[0] === 'wheel') held.at(-1).push(shifted);
    }
    assert.equal(held.length, 13);
    assert.ok(held.every((stroke, i) => stroke.length && stroke.every(on => on === (i < 12))));
  }
});

test('a missing pointer release cannot carry Shift into another gesture', t => {
  for (const lost of ['lostpointercapture', 'touchend', 'touchcancel', 'new primary']) {
    const f = phone(t);
    f.mods.tap('ShiftLeft');
    f.two(X, Y, 0, -60, { keep: true }); f.frame();
    assert.ok(f.keyboard.down.has('ShiftLeft'));
    if (lost === 'new primary') {
      f.ctx.layer.dispatchEvent(Object.assign(new Event('pointerdown'), {
        pointerType: 'touch', pointerId: 3, clientX: X, clientY: Y, isPrimary: true,
      }));
      f.cancel(3);
    } else {
      // A capture loss can identify the pointer without the original pointer type.
      f.ctx.layer.dispatchEvent(Object.assign(new Event(lost), { pointerId: 1, touches: [] }));
      f.advance(40);
    }
    assert.equal(f.touch.touches.size, 0, lost);
    assert.deepEqual([...f.keyboard.down], [], lost);
    assert.equal(f.mods.hasActive(), false, lost);
    const count = f.sent.length;
    f.two(X, Y, 0, -100, { ids: [4, 5] });
    f.advance(1700);
    assert.ok(f.sent.slice(count).some(e => e.p[0] === 'wheel'), lost);
    assert.ok(!f.sent.slice(count).some(e => e.p[0] === 'key'), lost);
  }
});

test('a key, another pointer, a wheel or a toolbar tap stops ongoing momentum', t => {
  for (const type of ['keydown', 'beforeinput', 'wheel', 'pointerdown', 'pointermove', 'toolbar']) {
    const f = phone(t);
    f.two(X, Y, 0, -140);
    f.advance(50);
    assert.ok(f.touch.inertia);
    const count = f.sent.length;
    if (type === 'toolbar') f.touch.h.otherInput({ type: 'pointerdown', pointerType: 'touch', target: {} });
    else f.ctx.layer.dispatchEvent(Object.assign(new Event(type), { pointerType: 'mouse', code: 'ShiftLeft' }));
    f.advance(1700);
    assert.equal(f.sent.length, count, type);
  }
});

test('another input stops a pending or active swipe before it can pick up a new modifier', t => {
  for (const pending of [false, true]) {
    const f = phone(t);
    if (!pending) f.mods.tap('ShiftLeft');
    f.two(X, Y, 0, -90, { steps: pending ? 1 : 10, keep: true });
    assert.equal(f.keyboard.down.has('ShiftLeft'), !pending);
    f.ctx.layer.dispatchEvent(new Event('keydown'));
    assert.deepEqual([...f.keyboard.down], []);
    f.keyboard.send('ShiftRight', true);
    const count = f.sent.length;
    f.advance(20);
    f.move(1, X - 40, Y - 160); f.move(2, X + 40, Y - 160);
    f.up(1); f.up(2);
    f.advance(1000);
    assert.equal(f.sent.length, count);
    f.keyboard.send('ShiftRight', false);
  }
});

test('touch compatibility mouse moves leave a real touch gesture alone', t => {
  const f = phone(t);
  f.mods.tap('ShiftLeft');
  f.two(X, Y, 0, -120, { keep: true });
  f.ctx.layer.dispatchEvent(Object.assign(new Event('pointermove'), {
    pointerType: 'mouse', sourceCapabilities: { firesTouchEvents: true },
  }));
  assert.ok(f.keyboard.down.has('ShiftLeft'));
  f.up(1); f.up(2);
  assert.deepEqual([...f.keyboard.down], []);
});

test('a physical modifier or a view-only scroll never leaves momentum to run later', t => {
  for (const mod of ['ShiftRight', 'ControlLeft', 'MetaLeft', 'AltRight', null]) {
    const f = phone(t);
    if (mod) f.keyboard.send(mod, true);
    else f.state.allowed = false;
    f.two(X, Y, 0, -120);
    if (mod) {
      assert.ok(f.keyboard.down.has(mod));
      f.keyboard.send(mod, false);
    } else f.state.allowed = true;
    const count = f.sent.length;
    f.advance(1700);
    assert.equal(f.sent.length, count, mod);
  }
});

test('starting a vertical swipe slightly sideways cannot lock the wheel sideways', t => {
  for (const stepped of [false, true]) {
    const f = phone(t, { stepped });
    f.two(X, Y, 9, 0, { steps: 1, keep: true }); f.frame();
    for (let i = 1; i <= 10; i++) {
      f.advance(16);
      f.move(1, X - 40 + 9, Y - 10 * i); f.move(2, X + 40 + 9, Y - 10 * i);
    }
    f.up(1); f.up(2);
    const atLift = f.host().wheel;
    assert.ok(atLift.y <= -360);
    f.advance(1200);
    assert.equal(f.host().wheel.x, atLift.x);
  }
});

test('a new session and a reset immediately accept the host pointer, touch motion uses local rendering', t => {
  const f = phone(t);
  f.clock.now = 20;
  assert.equal(f.touch.drivingCursor(), false);
  const moves = [];
  f.cursor.setLocalPosition = (x, y) => moves.push([x, y]);
  f.slide(X, Y, 33, 0);
  assert.ok(moves.length);
  assert.equal(f.touch.drivingCursor(), true);
  f.touch.releaseAll();
  assert.equal(f.touch.drivingCursor(), false);
  f.cursor.setMode('css');
  f.touch.setMode('touch');
  assert.equal(f.cursor.mode, 'css');
  f.tap(X, Y);
  assert.equal(f.cursor.mode, 'overlay');
});

test('watching only preserves the host cursor while panning or zooming the picture', t => {
  for (const mode of ['trackpad', 'touch']) {
    const f = touchFixture(t, { mode });
    f.state.allowed = false;
    f.cursor.setMode('watch');
    f.viewport.zoomed = true;
    const start = f.cursor.normalized;
    f.slide(X, Y, 60, 0, { keep: true });
    assert.equal(f.touch.drivingCursor(), false);
    f.up(1);
    f.two(X, Y, 0, 0, { grow: 120 });
    assert.ok(f.local.pan.length && f.local.pinch.length);
    assert.equal(f.cursor.mode, 'watch');
    assert.deepEqual(f.cursor.normalized, start);
    assert.deepEqual(f.sent, []);
  }
});

/** A 150 px swipe up over 100 ms whose events the page handles `late` ms after the fingers, `per` reports at a time. */
function lateSwipe(f, { late = 0, per = 1, steps = 12, dy = -150, hold = 0 } = {}) {
  const start = f.clock.now, at = t => { f.state.at = t; };
  const events = [[start, () => { f.down(1, X - 40, Y); f.down(2, X + 40, Y); }]];
  for (let i = 1; i <= steps; i++) events.push([start + hold + i * 8, () => { f.move(1, X - 40, Y + dy * i / steps); f.move(2, X + 40, Y + dy * i / steps); }]);
  events.push([start + hold + steps * 8, () => { f.up(1); f.up(2); }]);
  for (let i = 0; i < events.length; i += per) {
    const batch = events.slice(i, i + per);
    f.advance(Math.max(0, batch.at(-1)[0] + late - f.clock.now));
    for (const [t, run] of batch) { at(t); run(); }
  }
  at(undefined);
}

test('the same swipe has the same momentum however late or bunched up a busy page handles it', t => {
  const run = opts => { const f = touchFixture(t); lateSwipe(f, opts); f.advance(2500); return f.host().wheel.y; };
  const prompt = run();
  assert.ok(prompt < -900, `the finger's travel and momentum (${prompt})`);
  for (const opts of [{ late: 120 }, { late: 40, per: 4 }, { late: 90, per: 7 }, { per: 14 }, { late: 300, per: 14 }]) {
    const y = run(opts);
    assert.ok(Math.abs(y - prompt) < Math.abs(prompt) * 0.12, `${JSON.stringify(opts)}: ${y} against ${prompt}`);
  }
});

test('a very short flick still has momentum, also after the fingers rested; one that stopped before the lift has none', t => {
  for (const hold of [0, 400]) {
    const f = touchFixture(t);
    lateSwipe(f, { steps: 2, dy: -24, hold });
    const lifted = f.sent.length;
    f.advance(2000);
    assert.ok(f.sent.length > lifted + 5, `goes on after a flick of 16 ms (rested ${hold} ms)`);
  }
  const f = touchFixture(t);
  f.two(X, Y, 0, -150, { keep: true });
  f.advance(120);
  f.up(1); f.up(2);
  const lifted = f.sent.length;
  f.advance(1500);
  assert.equal(f.sent.length, lifted);
});

test('fingers that report a moment apart at a steady pace give a steady momentum, never a leap', t => {
  const f = touchFixture(t);
  f.down(1, X - 40, Y); f.advance(0.5); f.down(2, X + 40, Y);
  for (let i = 1; i <= 20; i++) { f.advance(7.5); f.move(1, X - 40, Y - 4 * i); f.advance(0.5); f.move(2, X + 40, Y - 4 * i); }
  f.up(1);
  const before = f.host().wheel.y;
  f.up(2); f.advance(2500);
  // 0.5 px/ms, falling by 0.94 every 16 ms: about 130 px more.
  const glide = (before - f.host().wheel.y) / (before / -80);
  assert.ok(glide > 90 && glide < 170, `${glide} px`);
});
