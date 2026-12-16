// The watch stream's clock (web/js/watch-clock.js): the delay that picture, sound and pointer share on a session that
// can't control (docs/PROTOCOL.md section 7).
import test from 'node:test';
import assert from 'node:assert/strict';
import { WatchClock, quantile } from '../web/js/watch-clock.js';

const HOST0 = 5_000_000_000;   // host µs at the start (its own clock)
const ABS0 = 1.8e12;           // the viewer's absolute ms at the start (another clock)
const PATH = 23;               // one-way delay of an on-time frame (ms)

/** Frames at `fps` for `seconds`, each arriving PATH ms plus `late(i, t)` after capture; returns the last time. */
function feed(clock, { from = 0, seconds, fps = 60, late = () => 0, refine = () => false, decodeMs = 4 }) {
  const n = Math.round(seconds * fps);
  let at = 0, results = [];
  for (let i = 0; i < n; i++) {
    const t = from + i * 1000 / fps;           // ms since the start, on the host
    const us = HOST0 + t * 1000;
    at = ABS0 + t + PATH + late(i, t);
    results.push(clock.arrival(us, at, refine(i, t)));
    clock.decoded(decodeMs);
  }
  return { at, end: from + n * 1000 / fps, results };
}

test('quantile picks the value at or above the share asked for', () => {
  assert.equal(quantile([], 0.95), 0);
  assert.equal(quantile([5], 0.95), 5);
  assert.equal(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
  assert.equal(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5), 5);
});

test('on a steady path the picture plays 120 ms behind its fastest arrival', () => {
  const c = new WatchClock();
  const { at, end } = feed(c, { seconds: 10, late: i => (i % 7) * 1.5 });
  const off = c.offsetMs(at);
  // A capture shows at its time plus the offset: the fastest arrival's path delay plus the delay.
  assert.ok(Math.abs(off - (ABS0 - HOST0 / 1000 + PATH + 120)) < 0.01, `offset ${off - (ABS0 - HOST0 / 1000)}`);
  assert.equal(c.delayMs, 120);
  assert.equal(c.jumps, 0);
  assert.equal(c.late, 0);
  assert.equal(c.stats(at).delayMs, 120);
  assert.ok(Math.abs(c.dueAt(HOST0 + end * 1000, at) - (ABS0 + end + PATH + 120)) < 0.01);
});

test('a late frame raises the delay at once, to cover it', () => {
  const c = new WatchClock();
  feed(c, { seconds: 5 });
  // At 5 s (past the start-up seconds) one frame comes 200 ms late: shown late itself, the delay now covers it.
  const r = c.arrival(HOST0 + 5000_000, ABS0 + 5000 + PATH + 200);
  assert.deepEqual(r, { late: true, jumped: false });
  assert.ok(c.delayMs >= 200 + c.leadMs - 1 && c.delayMs <= 200 + c.leadMs + 1, `delay ${c.delayMs}, lead ${c.leadMs}`);
  assert.equal(c.late, 1);
  assert.equal(c.jumps, 0);
});

test('a stall longer than the delay allows is not waited for: it jumps back to live', () => {
  const c = new WatchClock();
  feed(c, { seconds: 5 });
  // 600 ms late: more than 300 ms past the 120 ms delay.
  const r = c.arrival(HOST0 + 5000_000, ABS0 + 5000 + PATH + 600);
  assert.deepEqual(r, { late: true, jumped: true });
  assert.equal(c.delayMs, 120, 'the delay stays as it was');
  assert.equal(c.jumps, 1);
  // The frames after it are on time again: no catching up to do.
  const next = c.arrival(HOST0 + 5100_000, ABS0 + 5100 + PATH + 3);
  assert.deepEqual(next, { late: false, jumped: false });
});

test('the delay never goes past 500 ms', () => {
  const c = new WatchClock();
  feed(c, { seconds: 5 });
  c.arrival(HOST0 + 5000_000, ABS0 + 5000 + PATH + 250); // grows to ~280
  c.arrival(HOST0 + 5100_000, ABS0 + 5100 + PATH + 480); // within 300 ms of that: grows, but only to the cap
  assert.equal(c.delayMs, 500);
  assert.equal(c.jumps, 0);
});

test('sharpening passes and the first seconds of a stream do not move the delay', () => {
  const c = new WatchClock();
  // The first picture is a whole one, 400 ms late on a busy link: the start-up doesn't count.
  c.arrival(HOST0, ABS0 + PATH + 400);
  feed(c, { from: 17, seconds: 4 });
  // A sharpening pass of the still screen, late: changes nothing.
  const r = c.arrival(HOST0 + 4500_000, ABS0 + 4500 + PATH + 350, true);
  assert.deepEqual(r, { late: false, jumped: false });
  assert.equal(c.delayMs, 120);
  assert.equal(c.late, 0);
  // After a new epoch (startedAt cleared) its first seconds don't count either.
  c.startedAt = null;
  assert.deepEqual(c.arrival(HOST0 + 4600_000, ABS0 + 4600 + PATH + 300), { late: false, jumped: false });
});

test('after a calm minute the delay eases back, 5 ms a second, to what the lateness needs', () => {
  const c = new WatchClock();
  feed(c, { seconds: 5 });
  c.arrival(HOST0 + 5000_000, ABS0 + 5000 + PATH + 300);
  const grown = c.delayMs;
  assert.ok(grown > 300);
  // 50 s of calm: still where it was.
  let r = feed(c, { from: 5017, seconds: 50 });
  assert.equal(c.delayMs, grown);
  // 20 s more (70 s after): it came down by about 10 s x 5 ms.
  r = feed(c, { from: r.end, seconds: 20 });
  assert.ok(c.delayMs < grown - 40 && c.delayMs > grown - 60, `eased to ${c.delayMs} from ${grown}`);
  // Long enough: back at the floor (the last minute's lateness is small).
  feed(c, { from: r.end, seconds: 60 });
  assert.equal(c.delayMs, 120);
});

test('a viewer clock that drifts is followed (the fastest arrival rises slowly)', () => {
  const c = new WatchClock();
  // The viewer's clock runs 100 ppm fast: arrivals drift 0.1 ms later per second, for 10 minutes.
  feed(c, { seconds: 600, fps: 10, late: (i, t) => t * 1e-4 });
  assert.equal(c.late, 0);
  assert.equal(c.delayMs, 120);
});

test('with sound on, the picture follows the sound, and asks it for more delay when it arrives too late for it', () => {
  const c = new WatchClock();
  const { at, end } = feed(c, { seconds: 5 });
  // The speaker plays 150 ms behind the fastest arrival's moment.
  const offsetMs = ABS0 - HOST0 / 1000 + PATH + 150;
  c.setAudio({ offsetMs, playing: true, at });
  assert.equal(c.offsetMs(at), offsetMs);
  assert.ok(c.audioLeads(at));
  assert.equal(c.stats(at).delayMs, 150);
  // A frame 200 ms late: 50 ms + lead too late for the sound's schedule.
  const r = c.arrival(HOST0 + end * 1000, ABS0 + end + PATH + 200);
  assert.deepEqual(r, { late: true, jumped: false });
  assert.ok(c.extraMs > 50 && c.extraMs < 50 + c.leadMs + 1, `extra ${c.extraMs}`);
  assert.equal(c.delayMs, 120, 'the picture\'s own delay waits: the sound decides');
  // The sound stops reporting (a suspended context): the picture goes on by itself.
  assert.equal(c.offsetMs(at + 700), c.base + c.delayMs);
});

test('sound waiting for packets holds the picture for a second at most', () => {
  const c = new WatchClock();
  const { at } = feed(c, { seconds: 5 });
  const offsetMs = ABS0 - HOST0 / 1000 + PATH + 150;
  c.setAudio({ offsetMs, playing: false, at });
  assert.ok(c.audioLeads(at + 500));
  c.setAudio({ offsetMs: offsetMs + 500, playing: false, at: at + 500 }); // (still waiting: the clock stands still)
  assert.ok(c.audioLeads(at + 900));
  assert.ok(!c.audioLeads(at + 1100), 'after a second the picture goes on alone');
  c.setAudio({ offsetMs, playing: true, at: at + 1200 });
  assert.ok(c.audioLeads(at + 1200));
  c.setAudio(null);
  assert.ok(!c.audioLeads(at + 1200));
});

test('what is asked of the sound eases back after a calm minute too', () => {
  const c = new WatchClock();
  let { at, end } = feed(c, { seconds: 5 });
  const offsetMs = ABS0 - HOST0 / 1000 + PATH + 150;
  c.setAudio({ offsetMs, playing: true, at });
  c.arrival(HOST0 + end * 1000, ABS0 + end + PATH + 250);
  const asked = c.extraMs;
  assert.ok(asked > 100);
  // A minute and a half of frames on time for the sound (it took the delay meanwhile).
  for (let t = end + 17; t < end + 90_000; t += 100) {
    c.setAudio({ offsetMs: offsetMs + asked, playing: true, at: ABS0 + t + PATH });
    c.arrival(HOST0 + t * 1000, ABS0 + t + PATH);
  }
  assert.ok(c.extraMs < asked - 100, `eased to ${c.extraMs} from ${asked}`);
});

test('a computer whose clock starts again (a reconnect) starts the clock afresh, rather than calling every frame late', () => {
  const c = new WatchClock();
  feed(c, { seconds: 600, fps: 10 }); // ten minutes on one connection
  const jumpsBefore = c.jumps, lateBefore = c.late;
  // The new connection's clock starts near 0 (a Windows computer's session clock): captures 10 minutes "earlier".
  const back = 600_000;
  let r;
  for (let i = 0; i < 50; i++) {
    const t = 600_000 + 3000 + i * 100; // ms on the viewer since the start; the computer's new clock says t - back
    r = c.arrival(HOST0 + (t - back) * 1000, ABS0 + t + PATH);
  }
  assert.deepEqual(r, { late: false, jumped: false });
  assert.equal(c.jumps, jumpsBefore, 'no jumps to live for frames that are on time');
  assert.equal(c.late, lateBefore);
  assert.equal(c.delayMs, 120);
  // A computer that restarted with a clock far ahead of the old one: the same.
  for (let i = 0; i < 50; i++) {
    const t = 610_000 + i * 100;
    r = c.arrival(HOST0 + (t + 3_600_000) * 1000 - 0, ABS0 + t + PATH);
  }
  assert.ok(Math.abs(c.offsetMs(ABS0 + 615_000) - (ABS0 - HOST0 / 1000 - 3_600_000 + PATH + 120)) < 0.01);
  assert.equal(c.jumps, jumpsBefore);
});
