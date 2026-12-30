// Phone gestures (web/js/input/touch.js) replayed at real speeds, checked by what the Mac host ends up doing:
// its click counts (500 ms / 5 pt), the buttons it holds, its drags and scrolling. See tests/touch-fixture.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { touchFixture } from './touch-fixture.mjs';
import { wheel } from '../web/js/protocol.js';

test('adding a third finger switches a modified scroll to a local pan and releases the modifier', t => {
  const f = touchFixture(t);
  const mod = [];
  f.ctx.mods = { hasActive: () => true, pressForClick: () => mod.push('down'), releaseAfterClick: () => mod.push('up') };
  f.two(X, Y, 0, 40, { keep: true }); f.frame();
  const count = f.sent.length;
  f.down(3, X, Y + 80);
  assert.deepEqual(mod, ['down', 'up']);
  f.move(1, X - 40, Y + 60); f.move(2, X + 40, Y + 60); f.move(3, X, Y + 100);
  f.frame(); f.up(3); f.up(1); f.up(2); f.advance(1000);
  assert.ok(f.local.pan.length);
  assert.equal(f.sent.length, count);
  assert.deepEqual(mod, ['down', 'up']);
});

test('a finger rolling on lift preserves a two-finger tap, and a parallel 8 px swipe scrolls before lift', t => {
  const f = touchFixture(t);
  f.ctx.steppedScroll = () => true;
  f.down(1, X, Y); f.down(2, X + 50, Y); f.advance(80);
  f.up(1, X + 12, Y); f.fire('lostpointercapture', 1, X + 12, Y); f.up(2);
  assert.deepEqual(f.host().presses, [[2, 1]]);
  assert.equal(f.host().wheel.x, 0);
  f.advance(600);
  f.two(X, Y, 0, 8, { keep: true }); f.frame();
  assert.equal(f.host().wheel.y, 120);
  f.advance(500); f.up(1); f.up(2);
  assert.equal(f.host().wheel.y, 120);
});

test('one finger reporting a frame early mid-swipe does not start a pinch', t => {
  const f = touchFixture(t);
  f.down(1, X - 40, Y); f.down(2, X + 40, Y);
  f.move(1, X - 36, Y); f.move(2, X + 44, Y); f.frame();
  f.move(1, X - 5, Y); f.frame();
  f.advance(12);
  f.move(2, X + 75, Y); f.frame();
  f.up(1); f.up(2);
  assert.ok(f.host().wheel.x < 0);
  assert.deepEqual(f.local.pinch, []);
});

test('a short two-finger swipe can arrive as two releases without any moves', t => {
  for (const mode of ['touch', 'trackpad']) {
    for (const [dx, dy] of [[0, -8], [20, 0]]) {
      const f = touchFixture(t, { mode });
      f.ctx.steppedScroll = () => true;
      f.down(1, X - 40, Y); f.down(2, X + 40, Y);
      f.advance(50);
      f.up(1, X - 40 + dx, Y + dy);
      f.advance(8);
      f.up(2, X + 40 + dx, Y + dy);
      f.advance(700);
      assert.deepEqual(f.host().presses, []);
      assert.deepEqual(f.local.pinch, []);
      assert.deepEqual(f.host().wheel, { x: dx ? -120 : 0, y: dy ? -120 : 0 });
    }
  }
});

test('a lingering finger after a two-finger tap cannot turn it into a swipe', t => {
  const f = touchFixture(t);
  f.down(1, X - 40, Y); f.down(2, X + 40, Y);
  f.up(1, X - 40, Y + 10);
  f.advance(150);
  f.up(2, X + 40, Y + 24);
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.local.pinch, []);
});

test('stepped scrolling counts travel consistently across different event rates', t => {
  for (const steps of [1, 2, 4, 8, 10, 16, 30, 40]) {
    const f = touchFixture(t);
    f.ctx.steppedScroll = () => true;
    f.two(X, Y, 0, -100, { steps });
    assert.deepEqual(f.host().wheel, { x: 0, y: -480 }, `${steps} samples`);
  }
});

test('a stationary left hold absorbs finger wobble and lift jitter in direct and trackpad modes', t => {
  for (const mode of ['touch', 'trackpad']) {
    const f = touchFixture(t, { mode });
    f.prefs.longPress = 'left';
    f.down(1, X, Y); f.move(1, X + 3, Y); f.advance(500);
    f.move(1, X + 5, Y + 1); f.move(1, X + 1, Y - 1); f.up(1, X + 4, Y);
    const h = f.host();
    assert.deepEqual(h.presses, [[0, 1]]);
    assert.deepEqual(h.held, []);
    assert.deepEqual(h.drags, [0, 0]);
  }
});

test('stepped wheels retain the legacy packet prefix and mark discrete events for the Mac', () => {
  assert.deepEqual([...new Uint8Array(wheel(-120, 120, true))], [...new Uint8Array(wheel(-120, 120)), 1]);
  assert.equal(wheel(7, 19).byteLength, 5);
});

test('staggered direct-touch scroll never grabs the control under the first finger', t => {
  const f = touchFixture(t, { mode: 'touch' });
  f.down(1, X, Y); f.advance(16); f.move(1, X, Y - 12);
  f.advance(20); f.down(2, X + 50, Y - 12);
  f.advance(16); f.move(1, X, Y - 17); f.move(2, X + 57, Y - 15); f.frame();
  f.advance(16); f.move(1, X, Y - 34); f.move(2, X + 52, Y - 34);
  f.up(1); f.up(2); f.advance(500);
  assert.deepEqual(f.host().presses, []);
  assert.deepEqual(f.local.pinch, []);
  assert.ok(f.host().wheel.y < 0);
  assert.equal(f.host().wheel.x, 0);
});

test('quick direct drags flush on lift and a short stationary drag commits at the two-finger deadline', t => {
  for (const quickLift of [false, true]) {
    const f = touchFixture(t, { mode: 'touch' });
    f.down(1, X, Y); f.advance(16); f.move(1, X, Y + 14);
    if (!quickLift) { f.advance(90); assert.deepEqual(f.host().held, [0]); }
    f.up(1); f.advance(1000);
    assert.deepEqual(f.host().presses, [[0, 1]]);
    assert.deepEqual(f.host().held, []);
    assert.ok(f.host().drags[0] > 0);
  }
});

test('minor sideways drift stays off the horizontal wheel through staggered lift and momentum', t => {
  const f = touchFixture(t);
  f.two(X, Y, 12, -150, { keep: true });
  f.up(1); f.advance(120);
  assert.ok(f.touch.inertia);
  f.up(2); f.advance(1400);
  assert.ok(f.host().wheel.y < 0);
  assert.equal(f.host().wheel.x, 0);
});

test('short parallel strokes scroll the intended target when the first finger reports a frame early', t => {
  for (const mode of ['touch', 'trackpad']) {
    for (const steps of [false, true]) {
      const f = touchFixture(t, { mode, cursorAt: [0.2, 0.7] });
      f.ctx.steppedScroll = () => steps;
      f.down(1, X - 35, Y); f.down(2, X + 35, Y);
      f.move(1, X - 21, Y); f.advance(16);
      f.move(2, X + 49, Y); f.up(2); f.up(1); f.advance(500);
      assert.deepEqual(f.local.pinch, []);
      assert.deepEqual(f.host().presses, []);
      assert.ok(f.host().wheel.x < 0);
      const at = f.sent[0].p;
      const target = mode === 'touch' ? f.viewport.toRemote(X, Y) : { nx: 0.2, ny: 0.7 };
      assert.equal(at[0], 'at');
      assert.ok(Math.hypot(at[1] - target.nx, at[2] - target.ny) < 0.00001);
      if (steps) assert.deepEqual(f.sent.at(-1).p, ['wheel', -120, 0]);
    }
  }
});

test('wheel steps preserve both axes and direction without momentum or cross-gesture residue', t => {
  for (const natural of [true, false]) {
    const f = touchFixture(t);
    f.ctx.steppedScroll = () => true;
    f.prefs.naturalScroll = natural;
    f.two(X, Y, 90, -70);
    const wheel = f.sent.map(x => x.p).filter(p => p[0] === 'wheel');
    assert.ok(wheel.length >= 2);
    for (const [, x, y] of wheel) {
      assert.ok([0, natural ? -120 : 120].includes(x));
      assert.ok([0, natural ? -120 : 120].includes(y));
    }
    assert.ok(f.host().wheel.x && f.host().wheel.y);
    const count = f.sent.length;
    f.advance(1000);
    assert.equal(f.sent.length, count);
    f.two(X, Y, 0, 10);
    assert.deepEqual(f.sent.at(-1).p, ['wheel', 0, natural ? 120 : -120]);
  }
});

test('sticky modifiers span the full phone scroll and release before any plain wheel can follow', t => {
  for (const interrupted of [false, true]) {
    const f = touchFixture(t);
    let active = true;
    f.ctx.mods = { hasActive: () => active, pressForClick: () => f.sent.push({ p: ['mod', 1] }),
      releaseAfterClick: () => { active = false; f.sent.push({ p: ['mod', 0] }); } };
    f.two(X, Y, 0, -110, { keep: true }); f.frame();
    if (interrupted) f.cancel(2);
    f.up(1); f.up(2); f.advance(1500);
    const events = f.sent.map(e => e.p).filter(p => p[0] !== 'at');
    assert.deepEqual(events[0], ['mod', 1]);
    assert.deepEqual(events.at(-1), ['mod', 0]);
    assert.ok(events.length > 2 && events.slice(1, -1).every(p => p[0] === 'wheel'));
  }
});

test('left hold presses before lift and releases once on lift, capture loss or a second finger', t => {
  for (const mode of ['touch', 'trackpad']) {
    for (const end of ['lift', 'lost capture', 'second finger']) {
      const f = touchFixture(t, { mode });
      f.prefs.longPress = 'left';
      f.down(1, X, Y); f.advance(500);
      assert.deepEqual(f.host().held, [0]);
      f.move(1, X + 20, Y);
      if (end === 'lost capture') f.fire('lostpointercapture', 1, X, Y);
      if (end === 'second finger') f.down(2, X + 60, Y);
      if (end !== 'lift') assert.deepEqual(f.host().held, []);
      f.up(1); if (end === 'second finger') f.up(2);
      f.advance(1500);
      assert.deepEqual(f.host().events.filter(e => e.type === 'up' || e.type === 'down').map(e => [e.type, e.b]), [['down', 0], ['up', 0]]);
      assert.ok(f.host().drags[0]);
    }
  }
});

test('the first trackpad movement preserves its full displacement on both axes', t => {
  const f = touchFixture(t);
  f.down(1, X, Y);
  for (let d = 1; d <= 8; d++) { f.move(1, X + d / 2, Y + d / 2); f.advance(12); }
  f.move(1, X + 12, Y + 12); f.up(1);
  const pos = f.host().pos;
  assert.ok(pos.x - 640 >= 12 * 1.5 / f.viewport.scale - 0.01);
  assert.ok(Math.abs((pos.x - 640) - (pos.y - 360)) < 0.01);
});

const X = 195, Y = 300; // a finger on a phone in portrait; the desktop is drawn 384 × 216 from (0, 200)

/** A tap, then `n - 1` more `gap` ms apart (lift to touch). */
function taps(f, n, { gap = 110, hold = 90, x = X, y = Y, jitter = 4 } = {}) {
  for (let i = 0; i < n; i++) {
    if (i) f.advance(gap);
    f.tap(x + (i % 2 ? jitter : -jitter), y + (i % 2 ? -jitter : jitter), { hold });
  }
}

test('trackpad taps click the moment the finger lifts, and the host counts tap tap / tap tap tap as double / triple clicks', t => {
  for (const n of [1, 2, 3]) {
    const f = touchFixture(t);
    taps(f, n);
    const liftAt = f.clock.now;
    f.advance(1000);
    const h = f.host();
    assert.deepEqual(h.presses, [[0, 1], [0, 2], [0, 3]].slice(0, n), `${n} taps`);
    assert.equal(h.events.filter(e => e.type === 'down').at(-1).t, liftAt, 'the click went out as the finger lifted');
    assert.deepEqual(h.held, [], 'nothing stays pressed');
    assert.deepEqual(h.drags, [0, 0]);
  }
});

test('tap, then touch and drag carries the click count: by character, word, paragraph', t => {
  for (const n of [1, 2, 3]) {
    const f = touchFixture(t);
    taps(f, n);
    f.advance(150);
    f.slide(X, Y, 70, 10);
    f.advance(1000);
    const h = f.host();
    const drag = h.events.filter(e => e.type === 'down').at(-1);
    assert.equal(drag.clickState, n, `${n} taps then drag: the drag's press counts ${n}`);
    assert.ok(h.drags[0] >= 5, 'the pointer dragged with the left button down');
    assert.deepEqual(h.held, []);
    assert.equal(h.presses.length, n, 'the drag continues the last press');
  }
});

test('tap-drag grabs a narrow target once and keeps it through the final drop', t => {
  for (const mode of ['trackpad', 'touch']) {
    for (const [x, y] of [[8, 8], [299, 0], [150, 120]]) {
      const f = touchFixture(t, { mode, srcW: 300, srcH: 200, scale: 1, ox: 0, oy: 0, cursorAt: [x / 300, y / 200] });
      f.tap(x, y);
      f.advance(170);
      f.down(1, x - 4, y + 3);
      f.advance(500);
      f.move(1, x - 4, y + 5); // wobble while acquiring the grip
      f.move(1, x - 24, y + 30);
      f.move(1, 100, 135);
      f.up(1, 110, 152); // the final position arrives only with the release
      f.advance(1000);
      const { events, presses, held } = f.host();
      assert.deepEqual(presses, [[0, 1]], mode);
      const seq = events.filter(e => e.type !== 'moved');
      assert.deepEqual([seq[0].x, seq[0].y].map(Math.round), [x, y]);
      assert.equal(seq[0].type, 'down');
      assert.ok(seq.length >= 3);
      assert.ok(seq.slice(1, -1).every(e => e.type === 'leftDragged'));
      assert.equal(seq.at(-1).type, 'up');
      const drop = seq.at(-1);
      assert.deepEqual([drop.x, drop.y], [seq.at(-2).x, seq.at(-2).y]);
      if (mode === 'touch') assert.deepEqual([drop.x, drop.y].map(Math.round), [110, 152]);
      assert.deepEqual(held, []);
    }
  }
});

test('losing capture during a tap-drag releases once and ignores the old finger', t => {
  const f = touchFixture(t);
  f.tap(X, Y);
  f.down(2, X + 2, Y);
  f.move(2, X + 30, Y);
  f.fire('lostpointercapture', 2, X + 30, Y);
  assert.deepEqual(f.host().held, []);
  const count = f.sent.length;
  f.up(2, X + 50, Y);
  f.advance(1000);
  assert.equal(f.sent.length, count);
});

test('a second tap that begins after the drag window completes two clicks', t => {
  const f = touchFixture(t);
  f.tap(X, Y);
  f.advance(350);
  assert.deepEqual(f.host().held, []);
  f.tap(X, Y);
  f.advance(350);
  assert.deepEqual(f.host().presses, [[0, 1], [0, 2]]);
  assert.deepEqual(f.host().held, []);
});

test('a pending click releases before a physical key is handled at the window', t => {
  const f = touchFixture(t);
  f.touch.detach();
  const root = new EventTarget();
  f.ctx.layer.ownerDocument = Object.assign(new EventTarget(), { defaultView: root });
  f.touch.attach();
  root.addEventListener('keydown', () => f.sent.push({ p: ['key', 'KeyA', 1] }), true);
  f.tap(X, Y);
  root.dispatchEvent(new Event('keydown'));
  assert.deepEqual(f.sent.slice(-2).map(e => e.p), [['button', 0, 0], ['key', 'KeyA', 1]]);
});

test('another input completes a pending tap before it moves the pointer or uses a key', t => {
  for (const type of ['pointermove', 'pointerdown', 'wheel', 'keydown', 'beforeinput']) {
    const f = touchFixture(t);
    f.tap(X, Y);
    assert.deepEqual(f.host().held, [0]);
    f.ctx.layer.dispatchEvent(Object.assign(new Event(type), { pointerType: 'mouse' }));
    assert.deepEqual(f.host().held, []);
    const count = f.sent.length;
    f.advance(700);
    assert.equal(f.sent.length, count);
  }
});

test('the user\'s slow taps (150 to 400 ms apart) still make double and triple clicks', t => {
  for (const gap of [150, 250, 330, 400]) {
    const f = touchFixture(t);
    taps(f, 3, { gap, hold: 90 });
    f.advance(1000);
    const h = f.host();
    // Press to press is gap + hold: within the host's 500 ms each time.
    assert.deepEqual(h.presses, [[0, 1], [0, 2], [0, 3]], `gap ${gap}`);
    assert.deepEqual(h.held, []);
  }
});

test('hold then drag is a left drag; tap and hold is a right-click; two-finger tap is a right-click', t => {
  {
    const f = touchFixture(t);
    f.slide(X, Y, 60, 0, { pause: 500 });
    f.advance(500);
    const h = f.host();
    assert.deepEqual(h.presses, [[0, 1]]);
    assert.ok(h.drags[0] >= 5);
    assert.deepEqual(h.held, []);
  }
  {
    const f = touchFixture(t);
    f.tap(X, Y, { hold: 600 });
    f.advance(500);
    assert.deepEqual(f.host().presses, [[2, 1]]);
    assert.deepEqual(f.host().held, []);
    assert.deepEqual(f.local.ripples, ['hold', 'right']);
  }
  {
    const f = touchFixture(t);
    f.two(X, Y);
    f.advance(500);
    assert.deepEqual(f.host().presses, [[2, 1]]);
    assert.deepEqual(f.host().held, []);
  }
});

test('two-finger tap, then two fingers drag: a right-click drag that ends with nothing held', t => {
  const f = touchFixture(t);
  f.two(X, Y);
  f.advance(150);
  f.two(X, Y, 60, 40);
  f.advance(500);
  const h = f.host();
  assert.deepEqual(h.presses, [[2, 1], [2, 1]], 'the drag\'s press is apart from the right-click (no double right-click)');
  assert.ok(h.drags[1] >= 5, 'moves with the right button down');
  assert.equal(h.drags[0], 0);
  assert.deepEqual(h.held, []);
});

test('two fingers scroll with momentum; a tap while it moves stops it and clicks, a two-finger tap right-clicks', t => {
  const f = touchFixture(t);
  f.two(X, Y, 0, -150);
  const lifted = f.clock.now;
  f.advance(100);
  const scrolled = f.host().wheel.y;
  assert.ok(scrolled < -600, `content follows the fingers up: the wheel scrolls down (${scrolled})`);
  assert.ok(f.host().events.some(e => e.type === 'wheel' && e.t > lifted), 'momentum continues after the fingers lift');
  f.tap(X, Y);
  const stopped = f.clock.now;
  f.advance(1500);
  assert.ok(!f.host().events.some(e => e.type === 'wheel' && e.t > stopped), 'the touch stopped the momentum');
  assert.deepEqual(f.host().presses, [[0, 1]], 'the tap that stopped it clicked too');

  const g = touchFixture(t);
  g.two(X, Y, 0, -150);
  g.advance(100);
  assert.ok(g.touch.inertia, 'still moving');
  g.two(X, Y);
  const stopped2 = g.clock.now;
  g.advance(1500);
  assert.ok(!g.host().events.some(e => e.type === 'wheel' && e.t > stopped2), 'the two fingers stopped the momentum');
  assert.deepEqual(g.host().presses, [[2, 1]], 'and right-clicked');
});

test('three-finger tap toggles the keyboard and three fingers sliding pan the view; neither reaches the computer', t => {
  const f = touchFixture(t);
  f.down(1, X - 40, Y); f.down(2, X, Y); f.down(3, X + 40, Y);
  f.advance(80);
  f.up(1); f.up(2); f.up(3);
  assert.equal(f.local.keyboard, 1);
  f.advance(500);
  f.down(1, X - 40, Y); f.down(2, X, Y); f.down(3, X + 40, Y);
  for (let i = 1; i <= 8; i++) { f.advance(16); f.move(1, X - 40, Y - 8 * i); f.move(2, X, Y - 8 * i); f.move(3, X + 40, Y - 8 * i); }
  f.advance(16);
  f.up(1); f.up(2); f.up(3);
  f.advance(500);
  assert.ok(f.local.pan.reduce((s, [, dy]) => s + dy, 0) < -30, 'the view panned with the fingers');
  assert.equal(f.local.keyboard, 1, 'a slide isn\'t a tap');
  assert.deepEqual(f.host().events.filter(e => e.type !== 'moved'), []);
});

test('touch mode: a tap clicks under the finger, tap tap double-clicks there, a hold right-clicks there, a drag drags from where it landed', t => {
  const at = (f, x, y) => ({ x: (x - f.viewport.ox) / (f.viewport.encW * f.viewport.scale) * 1280, y: (y - f.viewport.oy) / (f.viewport.encH * f.viewport.scale) * 720 });
  {
    const f = touchFixture(t, { mode: 'touch' });
    taps(f, 2, { jitter: 5 });
    f.advance(1000);
    const h = f.host(), p = at(f, X - 5, Y + 5);
    assert.deepEqual(h.presses, [[0, 1], [0, 2]], 'the second tap lands where the first did');
    assert.ok(h.events.filter(e => e.type === 'down').every(e => Math.abs(e.x - p.x) < 1 && Math.abs(e.y - p.y) < 1));
  }
  {
    const f = touchFixture(t, { mode: 'touch' });
    f.tap(250, 260, { hold: 600 });
    f.advance(500);
    const h = f.host(), p = at(f, 250, 260);
    assert.deepEqual(h.presses, [[2, 1]]);
    assert.ok(Math.abs(h.events[h.events.length - 1].x - p.x) < 1);
  }
  {
    const f = touchFixture(t, { mode: 'touch' });
    f.slide(150, 250, 90, 30);
    f.advance(500);
    const h = f.host(), from = at(f, 150, 250), to = at(f, 240, 280);
    const press = h.events.find(e => e.type === 'down'), release = h.events.find(e => e.type === 'up');
    assert.ok(Math.abs(press.x - from.x) < 1 && Math.abs(press.y - from.y) < 1, 'pressed where the finger landed');
    assert.ok(Math.abs(release.x - to.x) < 1 && Math.abs(release.y - to.y) < 1, 'released where it lifted');
    assert.deepEqual(h.held, []);
  }
});

test('trackpad mode: a tap clicks where the pointer is shown, also after the computer moved it', t => {
  const f = touchFixture(t);
  f.slide(X, Y, 60, 0);
  f.advance(1000);
  // Someone at the computer moves the mouse; its reports arrive here and the pointer is drawn there.
  f.cursor.setPosition(100, 100);
  f.touch.remoteCursor(100 / 1280, 100 / 720);
  f.tap(X, Y);
  f.advance(500);
  const press = f.host().events.find(e => e.type === 'down');
  assert.deepEqual([press.x, press.y].map(Math.round), [100, 100]);
});

test('lifting one finger of a pinch and putting it back zooms on without a jump', t => {
  const f = touchFixture(t);
  f.down(1, 150, 300); f.down(2, 250, 300);
  for (let i = 1; i <= 5; i++) { f.advance(16); f.move(1, 150 - 4 * i, 300); f.move(2, 250 + 4 * i, 300); }
  f.advance(16);
  f.up(2);
  f.advance(100);
  f.down(3, 300, 300);
  for (let i = 1; i <= 4; i++) { f.advance(16); f.move(3, 300 + 3 * i, 300); }
  f.advance(16);
  f.up(1); f.up(3);
  assert.ok(f.local.pinch.length >= 6);
  for (const [factor, , , source, dx, dy] of f.local.pinch) {
    assert.equal(source, 'touch');
    assert.ok(Math.abs(dx) < 3 && Math.abs(dy) < 3, `the picture follows the fingers smoothly (pan ${dx}, ${dy})`);
    assert.ok(factor > 0.9 && factor < 1.25);
  }
  assert.deepEqual(f.host().events, [], 'zooming the view sends nothing');
});

test('a second finger joining a drag ends the drag and is never a two-finger tap', t => {
  for (const mode of ['touch', 'trackpad']) {
    const f = touchFixture(t, { mode });
    f.slide(X, Y, 60, 0, { keep: true });
    f.down(2, X + 100, Y);
    f.advance(30);
    f.up(1); f.up(2);
    f.advance(500);
    const h = f.host();
    assert.ok(!h.presses.some(([b]) => b === 2), `${mode}: no right-click`);
    assert.deepEqual(h.held, []);
    assert.equal(f.local.keyboard, 0);
  }
});

test('fingers after a mouse or an iPad trackpad (this device\'s own pointer showing) draw the computer\'s pointer again', t => {
  const f = touchFixture(t);
  f.cursor.setMode('css'); // a mouse moved over the picture (MouseInput)
  f.tap(X, Y);
  assert.equal(f.cursor.mode, 'overlay');
});

test('a quick tap the page handles late, after its own hold timer, is a tap and not a right-click', t => {
  for (const mode of ['trackpad', 'touch']) {
    const f = touchFixture(t, { mode });
    f.down(1, X, Y);
    const down = f.clock.now;
    f.advance(520); // the page was busy: the hold's timer ran first
    f.state.at = down + 90; f.up(1); f.state.at = undefined;
    f.advance(600);
    assert.deepEqual(f.host().presses, [[0, 1]], mode);
    assert.deepEqual(f.host().held, []);
    // And one held that long is still a right-click.
    f.advance(1000);
    f.tap(X, Y, { hold: 520 });
    assert.deepEqual(f.host().presses, [[0, 1], [2, 1]], mode);
  }
});

test('a two-finger tap handled late still right-clicks, and pointer speed follows the finger, not the page', t => {
  const f = touchFixture(t);
  f.down(1, X - 30, Y); f.down(2, X + 30, Y);
  const down = f.clock.now;
  f.advance(700);
  f.state.at = down + 80; f.up(1); f.up(2); f.state.at = undefined;
  assert.deepEqual(f.host().presses, [[2, 1]]);

  const travel = late => {
    const g = touchFixture(t);
    g.down(1, X, Y);
    const start = g.clock.now;
    for (let i = 1; i <= 10; i++) {
      if (!late) g.advance(16); else if (i === 1) g.advance(200); // all ten at once
      g.state.at = start + i * 16; g.move(1, X + i * 4, Y);
    }
    g.up(1);
    return g.host().pos.x - 640;
  };
  assert.ok(Math.abs(travel(true) - travel(false)) < 1);
});

test('one finger sliding past another that rests scrolls; towards or away from it, it pinches', t => {
  for (const [dx, dy] of [[0, -90], [0, 90], [70, 0], [-60, 0]]) {
    const f = touchFixture(t);
    f.down(1, X - 40, Y); f.down(2, X + 40, Y); f.advance(60);
    for (let i = 1; i <= 12; i++) { f.advance(16); f.move(2, X + 40 + dx * i / 12, Y + dy * i / 12); }
    f.up(1); f.up(2); f.advance(1500);
    const { wheel, presses } = f.host();
    assert.deepEqual(presses, []);
    if (dy) { assert.equal(Math.sign(wheel.y), Math.sign(dy)); assert.deepEqual(f.local.pinch, []); }
    else { assert.deepEqual(wheel, { x: 0, y: 0 }); assert.ok(f.local.pinch.length); }
  }
});

test('trackpad: a knob that holds the pointer in place turns as far as the finger goes, and the pointer stays at it', t => {
  const f = touchFixture(t, { mode: 'trackpad', cursorAt: [0.5, 0.05] });
  f.touch.remoteCursor(0.5, 0.05);
  f.tap(200, 300);                          // tap, then drag: the button stays down
  f.advance(100);
  f.down(1, 200, 300);
  f.advance(16); f.move(1, 200, 290);
  f.touch.pointerHeld(true);
  const local = [f.cursor.x, f.cursor.y];
  const ys = () => f.sent.filter(m => m.p[0] === 'at').map(m => m.p[2]);
  for (let i = 1; i <= 20; i++) { f.advance(16); f.move(1, 200, 290 - i * 10); f.touch.remoteCursor(0.5, 0.05); }
  const up = ys();
  assert.ok(up.at(-1) < -0.2, `past the top edge: ${up.at(-1)}`);
  assert.ok(up.slice(-20).every((y, i, a) => !i || y < a[i - 1]), 'every move counts');
  assert.deepEqual([f.cursor.x, f.cursor.y], local, 'the drawn pointer is left to the computer');
  f.up(1);
  assert.deepEqual(f.touch.cursor, { nx: 0.5, ny: 0.05 });
  // The next drag starts at the knob again.
  f.advance(200);
  const n = f.sent.length;
  f.slide(200, 300, 0, 40);
  const first = f.sent.slice(n).find(m => m.p[0] === 'at').p;
  assert.ok(first[2] > 0.05 && first[2] < 0.15, `went on from ${first[2]}`);
});

test('trackpad: word that a pointer was let go again comes late, and never pulls back a finger that has moved on', t => {
  for (const next of ['glide', 'drag']) {
    const f = touchFixture(t, { mode: 'trackpad' });
    const held = [];
    f.cursor.setHeld = on => held.push(on);
    const drag = () => { f.tap(200, 300); f.advance(100); f.down(1, 200, 300); f.advance(16); f.move(1, 200, 290); };
    f.touch.remoteCursor(0.3, 0.4);
    drag();
    f.touch.pointerHeld(true);
    f.move(1, 200, 250);
    f.touch.remoteCursor(0.3, 0.4);
    f.up(1);
    assert.deepEqual(f.touch.cursor, { nx: 0.3, ny: 0.4 });
    assert.deepEqual(held.splice(0), [false], 'drawn here again from the lift on');
    f.advance(30);
    if (next === 'glide') { f.down(1, 200, 300); f.advance(16); f.move(1, 230, 300); } else drag();
    const at = { ...f.touch.cursor };
    assert.ok(at.nx !== 0.3 || at.ny !== 0.4);
    f.touch.pointerHeld(false);
    assert.deepEqual(f.touch.cursor, at, next);
    if (next === 'glide') f.touch.pointerHeld(true); // that the drag before was held at all, later still
    assert.deepEqual(f.touch.cursor, at, next);
    assert.equal(f.touch.captured, false);
    f.up(1);
    f.touch.detach();
  }
});

test('trackpad: word of a held pointer that comes after the button is up only says where the pointer was left', t => {
  const f = touchFixture(t, { mode: 'trackpad' });
  f.touch.remoteCursor(0.3, 0.4);
  f.touch.pointerHeld(true);
  assert.equal(f.touch.captured, false);
  assert.deepEqual(f.touch.cursor, { nx: 0.3, ny: 0.4 });
});
