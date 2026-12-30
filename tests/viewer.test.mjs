import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window = {};
globalThis.matchMedia = () => ({ matches: false });
const { Connection } = await import('../web/js/connection.js');
const { SoftKeyboard } = await import('../web/js/input/softkbd.js');
const { Session } = await import('../web/js/session.js');

class Socket {
  static OPEN = 1;
  static CLOSING = 2;
  constructor() { this.readyState = 0; this.sent = []; }
  open() { this.readyState = Socket.OPEN; this.onopen(); }
  message(obj) { this.onmessage({ data: JSON.stringify(obj) }); }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; }
}

globalThis.WebSocket = Socket;

test('delayed pointer reports cannot rewind newer touch motion, and a settled warp updates both views', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = Object.create(Session.prototype);
  let driving = true;
  const positions = [], touch = [];
  s.permissions = { input: true };
  s.viewport = { srcW: 1000, srcH: 500 };
  s.cursor = { mode: 'overlay', revision: 1, setVisible() {}, setAway() {}, setPosition: (...p) => positions.push(p) };
  s.touch = { drivingCursor: () => driving, remoteCursor: (...p) => touch.push(p) };
  s._cursorPosition({ x: 10, y: 30, visible: true });
  s.cursor.revision++;
  driving = false;
  t.mock.timers.tick(900);
  assert.deepEqual(positions, []);
  assert.deepEqual(touch, []);
  driving = true;
  s._cursorPosition({ x: 40, y: 50, visible: true });
  s._cursorPosition({ x: 500, y: 125, visible: true });
  t.mock.timers.tick(800);
  assert.deepEqual(positions, []);
  driving = false;
  t.mock.timers.tick(201);
  s._cursorPosition({ x: -100, y: 250, visible: false });
  assert.deepEqual(positions, [[500, 125, true]]);
  assert.deepEqual(touch, [[0.5, 0.25]]);
});

test('a pointer whose place came before the size of the display is judged again: on another one, the mouse here stays in sight', () => {
  const s = Object.create(Session.prototype), did = [];
  s.conn = new EventTarget();
  s.permissions = { input: true };
  s.viewport = { srcW: 0, srcH: 0, setSizes(w, h, sw, sh) { this.srcW = sw; this.srcH = sh; } };
  s.presenter = { configure() {} };
  s.cursor = { mode: 'css', setAway: () => did.push('away'), setPosition: (x, y, visible) => did.push([x, y, visible]) };
  s.touch = { remoteCursor() {} };
  s._hideOverlay = () => {};
  s._wireConnection();
  const send = (type, detail) => s.conn.dispatchEvent(new CustomEvent(type, { detail }));
  send('cursor-pos', { x: 2500, y: 300, visible: false });
  send('video-config', { monitor: 'a', width: 960, height: 540, sourceWidth: 1920, sourceHeight: 1080 });
  assert.deepEqual(did, [[2500, 300, false], 'away']);
});

test('word of a held pointer counts for the drawn one only while the button is down here', () => {
  const s = Object.create(Session.prototype), held = [];
  s.cursor = { setHeld: on => held.push(on) };
  s.touch = { captured: false, pointerHeld() {} };
  s.mouse = { buttons: new Set() };
  s._pointerHeld(true);
  s.touch.captured = true;
  s._pointerHeld(true);
  s.touch.captured = false;
  s.mouse.buttons.add(0);
  s._pointerHeld(true);
  s._pointerHeld(false);
  assert.deepEqual(held, [false, true, true, false]);
});

test('incomplete cursor packets are ignored and valid shapes and references still arrive', () => {
  const received = [];
  const conn = Object.assign(Object.create(Connection.prototype), { bytesIn: 0, emit: (...args) => received.push(args) });
  const shape = new Uint8Array(20);
  shape[0] = 5; shape[4] = 42; shape[8] = shape[10] = 1;
  conn._onMessage(new ArrayBuffer(0));
  conn._onMessage(Uint8Array.of(2, 1).buffer);
  for (let n = 1; n <= 20; n++) conn._onMessage(shape.slice(0, n).buffer);
  shape[8] = shape[10] = 0;
  conn._onMessage(shape.slice(0, 16).buffer);
  assert.deepEqual(received.map(([name, m]) => [name, m.id, m.rgba?.length ?? 0]), [
    ['cursor-shape', 42, 4], ['cursor-shape', 42, 0],
  ]);
});

test('a fresh viewer can recover video immediately and throttles repeated keyframe requests', t => {
  const s = new Session({ id: 'test' }, {});
  t.after(() => { s.life.abort(); s.audio.close(); });
  let now = 12;
  t.mock.method(performance, 'now', () => now);
  const sent = [];
  s.conn = { sendJson: m => sent.push(m.t) };
  s.presenter = new EventTarget();
  s._wirePresenter();
  const ask = () => s.presenter.dispatchEvent(new Event('need-keyframe'));
  ask();
  assert.deepEqual(sent, ['keyframe']);
  now += 499;
  ask();
  assert.equal(sent.length, 1);
  now++;
  ask();
  assert.deepEqual(sent, ['keyframe', 'keyframe']);
});

test('a session ending remotely releases input and sound before showing Back', t => {
  const s = new Session({ id: 'test' }, {});
  t.after(() => { s.life.abort(); s.audio.close(); });
  const events = [];
  s.conn = new EventTarget();
  s.conn.sendJson = () => {};
  s.keyboard = { releaseAll: () => events.push('released') };
  s.softkbd = { hide: () => events.push('hidden') };
  s.clipboard = { clear: () => events.push('cleared') };
  s.toolbar = { refresh() {} };
  s.audioOn = true;
  t.mock.method(s.audio, 'close', () => events.push('muted'));
  s._dropHint = on => assert.equal(on, false);
  s._overlay = (title, detail, spinner, actions) => events.push(title, actions[0].label);
  s._wireConnection();
  s.conn.dispatchEvent(new CustomEvent('fatal', { detail: { code: 'ended' } }));
  assert.equal(s.audioOn, false);
  assert.deepEqual(events, ['released', 'hidden', 'cleared', 'muted', 'Session ended', 'Back']);
});

test('a replacement socket waits for its own welcome and ignores queued events from the old one', t => {
  const c = new Connection({ url: 'https://host.example', token: 'test' });
  t.after(() => c.close());
  c.connect();
  const old = c.ws;
  old.open();
  old.message({ t: 'welcome' });
  c.reconnectNow();
  const next = c.ws;
  next.open();
  old.message({ t: 'welcome', resumeToken: 'stale' });
  c.sendJson({ t: 'keyframe' });
  c.sendBinary(new ArrayBuffer(1));
  assert.equal(Boolean(c.isOpen), false);
  assert.equal(c.host.token, 'test');
  assert.deepEqual(next.sent.map(JSON.parse).map(m => m.t), ['hello']);
  next.message({ t: 'welcome' });
  c.sendJson({ t: 'keyframe' });
  assert.equal(JSON.parse(next.sent.at(-1)).t, 'keyframe');
});

test('bringing the viewer to the foreground after the host ends a session leaves it closed', t => {
  const c = new Connection({ url: 'https://host.example', token: 'test' });
  t.after(() => c.close());
  c.connect();
  c.ws.open();
  c.ws.message({ t: 'error', code: 'ended' });
  c.ws.onclose({ code: 1000 });
  c.reconnectNow();
  assert.equal(c.state, 'closed');
  assert.equal(c.ws, null);
});

test('mobile text goes to the current session after leaving and rejoining', () => {
  const sink = new EventTarget();
  sink.setSelectionRange = () => {};
  const sent = [];
  for (let session = 0; session < 20; session++) {
    const life = new AbortController();
    new SoftKeyboard({ sink, signal: life.signal, conn: { sendJson: m => sent.push([session, m.s]) } });
    sink.value = sink.value.slice(0, 12) + 'hello' + sink.value.slice(12);
    sink.dispatchEvent(new Event('input'));
    life.abort();
  }
  assert.deepEqual(sent, Array.from({ length: 20 }, (_, i) => [i, 'hello']));
});

const { VideoPresenter } = await import('../web/js/video/presenter.js');
const { DecoderCore } = await import('../web/js/video/decoder-core.js');
const canvas = () => ({ cloneNode: canvas, replaceWith() {} });

test('cancel during the video worker probe disposes resources without starting a renderer', async t => {
  let worker;
  globalThis.Worker = class {
    constructor() { worker = this; }
    postMessage() {}
    terminate() { this.terminated = true; }
  };
  t.after(() => delete globalThis.Worker);
  const presenter = new VideoPresenter({ canvas: canvas(), video: {} });
  const starting = presenter.start();
  presenter.close();
  await starting;
  assert.equal(worker.terminated, true);
  assert.equal(presenter.core, null);
  assert.equal(presenter.mode, null);
});

test('a worker that reports video track support but fails initialization falls back to canvas', async t => {
  globalThis.Worker = class {
    postMessage(m) {
      queueMicrotask(() => {
        if (m.type === 'probe') this.onmessage({ data: { type: 'caps', decoder: true, vtg: true } });
        else this.onerror(new Error('track unavailable'));
      });
    }
    terminate() {}
  };
  t.after(() => delete globalThis.Worker);
  const presenter = new VideoPresenter({ canvas: canvas(), video: {}, preference: 'video' });
  t.after(() => presenter.close());
  await presenter.start();
  assert.equal(presenter.mode, 'main-canvas');
  assert.ok(presenter.core);
});

test('frame timing stays bounded through a long session with the stats overlay closed', () => {
  const p = new VideoPresenter({ canvas: canvas(), video: {} });
  p.frameTimes = Array.from({ length: 20000 }, (_, i) => performance.now() - 22000 + i);
  p._onWorker({ type: 'decoded' });
  assert.equal(p.frameTimes.length, 1);
  p.close();
});

test('closing a failed decoder cancels its queued recovery', async () => {
  const core = new DecoderCore({ kind: 'canvas' }, () => {});
  let reopened = false;
  core.config = {};
  core._createDecoder = () => { reopened = true; };
  core._error(new Error('decode stopped'));
  core.close();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(reopened, false);
});

test('switching apps while a guest is waiting keeps the same approval request', t => {
  const c = new Connection({ url: 'https://host.test', support: 'guest' });
  t.after(() => c.close());
  c.connect();
  const socket = c.ws;
  socket.open();
  socket.message({ t: 'pending' });
  c.resume();
  assert.equal(c.ws, socket);
  assert.equal(socket.sent.length, 1);
  socket.message({ t: 'welcome' });
  c.resume();
  assert.equal(JSON.parse(socket.sent.at(-1)).t, 'keyframe');
});

test('a new video config waits for the host\'s keyframe; a decoder reset mid-stream asks for one', async t => {
  const decoders = [];
  globalThis.VideoDecoder = class {
    constructor(init) { this.init = init; this.state = 'unconfigured'; this.decodeQueueSize = 0; this.chunks = []; decoders.push(this); }
    configure() { this.state = 'configured'; }
    decode(chunk) { this.chunks.push(chunk); }
    close() { this.state = 'closed'; }
  };
  globalThis.EncodedVideoChunk = class { constructor(init) { Object.assign(this, init); } };
  t.after(() => { delete globalThis.VideoDecoder; delete globalThis.EncodedVideoChunk; });
  const posted = [];
  const core = new DecoderCore({ kind: 'vtg', writer: { desiredSize: 1, write: async () => {} } }, m => posted.push(m));
  t.after(() => core.close());
  const asks = () => posted.filter(m => m.type === 'need-keyframe').map(m => m.reason);
  // A session's first config (the worker's clock has barely started), then a resolution change: the host sends
  // the new epoch's keyframe right after its config either way.
  core.configure({ epoch: 1, codec: 'avc1.640028', description: new ArrayBuffer(8), width: 1280, height: 720 });
  core.decode({ epoch: 1, frameId: 1, key: true, data: new ArrayBuffer(4), ts: 1 });
  core.keyRequestAt = -Infinity; // (no earlier request to throttle against)
  core.configure({ epoch: 2, codec: 'avc1.640028', description: new ArrayBuffer(8), width: 640, height: 360 });
  assert.deepEqual(asks(), []);
  // A delta before any keyframe can't be decoded: dropped, and a keyframe asked for (even right at the start).
  core.decode({ epoch: 2, frameId: 2, key: false, data: new ArrayBuffer(4), ts: 2 });
  assert.deepEqual(asks(), ['waiting-for-key']);
  assert.equal(decoders.at(-1).chunks.length, 0);
  core.decode({ epoch: 2, frameId: 3, key: true, data: new ArrayBuffer(4), ts: 3 });
  assert.equal(decoders.at(-1).chunks.length, 1);
  // The decoder fails mid-epoch: it's recreated and nothing more is coming by itself, so it asks.
  core.keyRequestAt = -Infinity;
  decoders.at(-1).init.error(new Error('decode failed'));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(asks(), ['waiting-for-key', 'reset']);
  assert.equal(decoders.at(-1).state, 'configured');
});

test('a guest whose session can no longer be resumed is told it ended instead of reconnecting forever', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
  const tryFor = (host, ms) => {
    const c = new Connection(host);
    const fatal = [];
    c.addEventListener('fatal', e => fatal.push(e.detail));
    c.connect();
    c.ws.open();
    c.ws.message({ t: 'welcome', resumeToken: 'key', relayPath: '/r/abcdefghijkl', support: !!host.support });
    // The connection drops, and every try after it fails (the computer came back under another relay address).
    c.ws.onclose({ code: 1006 });
    let tries = 0;
    for (let waited = 0; waited < ms && c.state !== 'closed'; waited += 6100) {
      t.mock.timers.tick(6100);
      if (c.ws) { tries++; c.ws.onclose({ code: 1006 }); }
    }
    return { c, fatal, tries };
  };
  const guest = tryFor({ url: 'https://relay.test/c/1234', name: 'Studio Mac', support: { code: '123456789', name: 'Sam' } }, 600_000);
  assert.equal(guest.c.state, 'closed');
  assert.deepEqual(guest.fatal.map(f => f.code), ['ended']);
  assert.match(guest.fatal[0].message, /connection to Studio Mac was lost/);
  assert.ok(guest.tries > 10 && guest.tries < 40, `tried ${guest.tries} times`);
  guest.c.resume();
  guest.c.reconnectNow();
  assert.equal(guest.c.ws, null);
  // Your own computer may just be asleep: that keeps being tried.
  const own = tryFor({ url: 'https://relay.test/r/123456789', name: 'Studio Mac', token: 'device-key' }, 600_000);
  assert.equal(own.c.state, 'reconnecting');
  assert.deepEqual(own.fatal, []);
  own.c.close();
});

test('a guest whose tries connect but never get back in also ends once its resume key has run out', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_700_000_000_000 });
  const c = new Connection({ url: 'https://relay.test/c/1234', name: 'Studio Mac', support: { code: '123456789', name: 'Sam' } });
  const fatal = [];
  c.addEventListener('fatal', e => fatal.push(e.detail));
  c.connect();
  c.ws.open();
  c.ws.message({ t: 'welcome', resumeToken: 'key', relayPath: '/r/abcdefghijkl', support: true });
  c.ws.onclose({ code: 1006 });
  // From now on each try reaches something that accepts the socket and then never answers its hello.
  for (let waited = 0; waited < 600_000 && c.state !== 'closed'; waited += 1000) {
    t.mock.timers.tick(1000);
    if (c.ws && c.ws.readyState === 0) c.ws.open();
  }
  assert.equal(c.state, 'closed');
  assert.deepEqual(fatal.map(f => f.code), ['ended']);
  assert.equal(c.ws, null);
});

test('a guest still waiting to be let in stops trying once their code is gone, and only then', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const settle = () => new Promise(r => setImmediate(r));
  const asked = [];
  let answer;
  globalThis.fetch = async url => { asked.push(url); return answer(); };
  const reply = (status, body) => () => ({ status, json: async () => body });
  const drop = c => c.ws.onclose({ code: 1006, reason: '' });
  const start = (more = {}) => {
    const c = new Connection({ url: 'https://relay.test/c/1234', name: 'Studio Mac', support: { code: '123456789', name: 'Sam' }, ...more });
    const fatal = [];
    c.addEventListener('fatal', e => fatal.push(e.detail.code));
    t.after(() => c.close());
    c.connect();
    return { c, fatal };
  };
  /** One failed attempt, then the wait before the next. */
  const failOnce = async c => { drop(c); await settle(); t.mock.timers.tick(7000); };

  // A lost network, a busy server or a sleeping computer: the retries go on.
  for (const a of [() => { throw new TypeError('no network'); }, reply(429, { error: 'rate-limited' }), reply(503, { error: 'offline' }), reply(200, { host: { id: 'x' } })]) {
    answer = a;
    const { c, fatal } = start();
    for (let i = 0; i < 4; i++) await failOnce(c);
    assert.deepEqual(fatal, []);
    assert.ok(c.ws, 'it tried again');
  }

  // The code expired or was used up: it says so, and nothing more goes out.
  asked.length = 0;
  answer = reply(404, { error: 'bad-code' });
  const { c, fatal } = start();
  await failOnce(c);
  assert.deepEqual(asked, [], 'one drop alone is not asked about');
  drop(c);
  await settle();
  assert.deepEqual(asked, ['https://relay.test/c/1234/api/info']);
  assert.deepEqual(fatal, ['bad-code']);
  assert.equal(c.state, 'closed');
  t.mock.timers.tick(60_000);
  assert.equal(c.ws, null);

  // Let in meanwhile, or accepted before: never.
  const late = start();
  await failOnce(late.c);
  drop(late.c);
  t.mock.timers.tick(7000);
  late.c.ws.open();
  await settle();
  assert.deepEqual(late.fatal, [], 'connected again before the answer came');
  asked.length = 0;
  const accepted = start({ token: 'resume-key', url: 'https://relay.test/r/abcdefghijklmnop' });
  for (let i = 0; i < 4; i++) await failOnce(accepted.c);
  assert.deepEqual([asked, accepted.fatal], [[], []]);
});

test('back from another app, a connection that still answers is kept; one that doesn\'t is replaced', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let clock = 1000;
  t.mock.method(performance, 'now', () => clock);
  const hadDocument = globalThis.document;
  globalThis.document = { visibilityState: 'visible' };
  t.after(() => { globalThis.document = hadDocument; });
  const pass = ms => { for (let i = 0; i < ms; i += 1000) { clock += 1000; t.mock.timers.tick(1000); } };
  /** The phone freezes the page: time goes by, no timer runs; the overdue one fires when it's back. */
  const sleep = ms => { clock += ms; t.mock.timers.tick(1000); };
  const start = () => {
    const c = new Connection({ url: 'https://host.test', token: 'x' });
    t.after(() => c.close());
    c.connect();
    c.ws.open();
    c.ws.message({ t: 'welcome' });
    return c;
  };
  const alive = start(), socket = alive.ws;
  sleep(30_000);
  assert.equal(alive.ws, socket, 'it is asked first');
  assert.equal(JSON.parse(socket.sent.at(-1)).t, 'ping');
  clock += 100;
  socket.message({ t: 'pong', id: alive.pingSeq });
  pass(4000);
  assert.equal(alive.ws, socket);
  alive.close();

  const dead = start(), old = dead.ws;
  sleep(30_000);
  pass(2000);
  assert.notEqual(dead.ws, old, 'no answer: a new connection within 2 s');
  dead.close();

  // Silence while the page was awake all along: as before.
  const silent = start(), was = silent.ws;
  pass(6000);
  assert.equal(silent.ws, was);
  pass(1000);
  assert.notEqual(silent.ws, was);
});

test('a picture the phone refused to start is started by the next tap, once', async t => {
  let calls = 0;
  const video = { srcObject: null, paused: true, play: async () => { calls++; if (calls === 1) throw new Error('NotAllowedError'); video.paused = false; } };
  const p = new VideoPresenter({ canvas: canvas(), video });
  t.mock.method(console, 'warn', () => {});
  p.play();
  assert.equal(calls, 0, 'nothing to play yet');
  video.srcObject = { getTracks: () => [] };
  p.play();
  await new Promise(r => setImmediate(r));
  p.play();
  p.play();
  assert.equal(calls, 2);
  p.close();
  video.paused = true;
  p.play();
  assert.equal(calls, 2, 'not after the session');
});

test('a decoder that fails now and then stays on hardware; failures one after another move it to software', t => {
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const core = new DecoderCore({ kind: 'canvas' }, () => {});
  t.after(() => core.close());
  for (let i = 0; i < 10; i++) { clock += 60_000; core._error(new Error('session invalidated')); }
  assert.equal(core.hwPref, 'no-preference');
  for (let i = 0; i < 3; i++) { clock += 200; core._error(new Error('decode failed')); }
  assert.equal(core.hwPref, 'prefer-software');
});

test('a decoder that goes quiet is started over each time, on software too', t => {
  let clock = 0, made = 0;
  t.mock.method(performance, 'now', () => clock);
  const had = [globalThis.VideoDecoder, globalThis.EncodedVideoChunk];
  t.after(() => { [globalThis.VideoDecoder, globalThis.EncodedVideoChunk] = had; });
  globalThis.VideoDecoder = class {
    constructor() { made++; this.decodeQueueSize = 0; }
    configure() { this.state = 'configured'; }
    decode() { }
    close() { this.state = 'closed'; }
  };
  globalThis.EncodedVideoChunk = class { };
  const asked = [];
  const core = new DecoderCore({ kind: 'canvas', canvas: canvas() }, m => { if (m.type === 'need-keyframe') asked.push(m.reason); });
  t.after(() => core.close());
  core.ctx = {};
  core.configure({ epoch: 1, codec: 'avc1.640028', width: 640, height: 360 });
  const watch = () => { for (let i = 0; i < 100; i++) { clock += 33; core.decode({ epoch: 1, frameId: i, key: i === 0, ts: clock * 1000, data: new ArrayBuffer(1) }); } };
  watch();
  assert.deepEqual([made, core.hwPref], [2, 'prefer-software']);
  watch();
  assert.equal(made, 3, 'quiet again: another one, not a picture that stands still for good');
  assert.ok(asked.length >= 2, 'each with a new whole picture');
});

test('the display you chose is kept while the computer\'s displays sleep', () => {
  const s = Object.create(Session.prototype);
  s.monitorId = 'd2';
  s.monitors = [];
  s._keepMonitor();
  assert.equal(s.monitorId, 'd2');
  s.monitors = [{ id: 'd1', primary: true }, { id: 'd2' }];
  s._keepMonitor();
  assert.equal(s.monitorId, 'd2');
  s.monitors = [{ id: 'd3' }, { id: 'd1', primary: true }];
  s._keepMonitor();
  assert.equal(s.monitorId, 'd1', 'unplugged: the main one');
});

test('the screen may go dark once the session has ended, also when the lock was only being asked for', async t => {
  const released = [];
  let grant;
  const hadDocument = globalThis.document;
  globalThis.document = { visibilityState: 'visible' };
  Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: () => new Promise(r => { grant = r; }) } });
  t.after(() => { globalThis.document = hadDocument; delete navigator.wakeLock; });
  const lock = name => ({ addEventListener() {}, release: async () => { released.push(name); } });
  const s = Object.create(Session.prototype);
  const asked = s._requestWakeLock();
  grant(lock('first'));
  await asked;
  s._ended = true;
  s._releaseWakeLock();
  assert.deepEqual(released, ['first']);
  grant = null;
  await s._requestWakeLock();
  assert.equal(grant, null, 'not asked for again');
  s._ended = false;
  const late = s._requestWakeLock();
  s._ended = true;
  grant(lock('late'));
  await late;
  assert.deepEqual(released, ['first', 'late']);
});

test('a session cancelled just as its computer answered never starts', async () => {
  const s = Object.create(Session.prototype);
  s.disposed = true;
  await s.start(); // (would throw here without the page's elements)
  assert.equal(s.conn, undefined);
});
