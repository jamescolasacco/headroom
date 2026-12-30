// The watch stream (docs/PROTOCOL.md section 7) end to end: the real web client in headless Chromium, joined as a guest
// the person at the computer let in with View only, to a scratch Mac engine (test pattern, test music), through a
// simulated link (tools/netem.mjs: delay, jitter, and a stall now and then).
//   1. Muted: the picture plays a little behind live on its own clock (120-500 ms), and the link's jitter skips
//      nothing.
//   2. Sound on: the picture follows the sound (the frame on screen is the one the speaker is playing), and the sound
//      plays without a dropout through the jitter.
//   3. A stall longer than the delay covers: both jump back to live (the delay stays within 500 ms).
//   4. Given control: the stream goes live at once (no watch clock), and back to watching when control is taken away.
//
//   node tests/watch-cdp.mjs [--chrome=<chrome-headless-shell>] [--engine=host-macos/.build/release/headroom]
//        [--profile=remote] [--stall=900] [--stall-every=40000] [--acct=18793] [--net=18794] [--https=17654]
//        [--http=17291] [--dir=<scratch dir>]
// Nothing leaves 127.0.0.1.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { once } from 'node:events';

const root = resolve(new URL('..', import.meta.url).pathname);
const arg = (name, def) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? def;
const ports = { acct: +arg('acct', 18793), net: +arg('net', 18794), https: +arg('https', 17654), http: +arg('http', 17291) };
const chromePath = arg('chrome', join(homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-mac-arm64/chrome-headless-shell'));
const enginePath = resolve(root, arg('engine', 'host-macos/.build/release/headroom'));
const profile = arg('profile', 'remote');
const stallMs = +arg('stall', 900), stallEvery = +arg('stall-every', 40000);
const acct = `http://127.0.0.1:${ports.acct}`, viaNet = `http://127.0.0.1:${ports.net}`, admin = `http://127.0.0.1:${ports.http}/api/admin`;

const procs = [];
let dir, ws;

function start(name, cmd, args, env) {
  const p = spawn(cmd, args, { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.log = '';
  p.stdout.on('data', d => { p.log += d; }); p.stderr.on('data', d => { p.log += d; });
  p.name = name;
  procs.push(p);
  return p;
}

async function until(read, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await sleep(100);
  }
}

const json = async (url, opts = {}) => (await fetch(url, { ...opts, headers: { 'Content-Type': 'application/json' } })).json();

let cdpId = 0;
const pending = new Map();
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    pending.set(++cdpId, { resolve, reject, method });
    ws.send(JSON.stringify({ id: cdpId, method, params }));
  });
}
async function evaluate(expression, userGesture = false) {
  const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture });
  if (r.exceptionDetails) throw new Error(`${expression.slice(0, 60)}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
  return r.result.value;
}

/** The session's watch numbers, the sound's clock and the player's own (globalThis.__headroomAudioTest is on). */
const state = () => evaluate(`(() => {
  const s = __headroomSession, w = s.presenter.watchState, a = s.audio.stats, c = s.audio.clock;
  return { watching: s.watching, w, clock: c, audio: a && { playing: a.playing, codec: a.codec, underruns: a.underruns,
    concealedMs: a.concealedMs, skips: a.skips, skippedMs: a.skippedMs, droppedMs: a.droppedMs, bufferedMs: a.bufferedMs, targetMs: a.targetMs,
    extraMs: a.extraMs, maxDelayMs: a.maxDelayMs }, fps: s.presenter.fps, dec: s.presenter.lastStats,
    host: s.hostStats && { watch: s.hostStats.watch, watchLagMs: s.hostStats.watchLagMs, watchDropped: s.hostStats.watchDropped, fps: s.hostStats.fps } };
})()`);

async function joinAsViewOnlyGuest(name) {
  const made = await json(`${admin}/support/code`, { method: 'POST' });
  assert.match(made.code || '', /^\d{9}$/, 'a guest code: ' + JSON.stringify(made));
  await call('Page.navigate', { url: `${viaNet}/#code=${made.code}` });
  await until(() => evaluate(`!!document.querySelector('form.code-dialog input[name=name]')`), 'the code dialog');
  await evaluate(`(() => { const n = document.querySelector('form.code-dialog input[name=name]'); n.value = ${JSON.stringify(name)};
    n.closest('form').querySelector('button[type=submit]').click(); return true; })()`);
  const request = await until(async () => (await json(`${admin}/status`)).support?.requests?.find(r => r.name === name), 'the request to connect');
  await json(`${admin}/support/requests/${request.id}`, { method: 'POST', body: JSON.stringify({ accept: true, viewOnly: true, files: false, clipboard: false }) });
  await until(() => evaluate(`!!(window.__headroomSession?.viewport?.encW && __headroomSession.conn.isOpen)`), 'the session to stream', 25000);
}

/**
 * How far the picture on screen is from the sound being played, over `ms`: each sample is the frame last shown
 * (its capture time and when it went up) against the sound's clock (host moment = (time - offset) * 1000).
 */
async function syncErrors(ms) {
  const errors = [];
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    const s = await state();
    const w = s.w, c = s.clock;
    if (w?.audio && c && Number.isFinite(w.shownAt) && w.shownAt !== last) {
      last = w.shownAt;
      errors.push(Math.round((w.shownAt - (w.shownUs / 1000 + c.offsetMs)) * 10) / 10);
    }
    await sleep(150);
  }
  return errors;
}

let failed = false;
try {
  assert.ok(existsSync(chromePath), 'Chromium (chrome-headless-shell) at ' + chromePath);
  assert.ok(existsSync(enginePath), 'the engine at ' + enginePath);
  dir = arg('dir') || await mkdtemp(join(tmpdir(), 'headroom-watch-'));
  await mkdir(join(dir, 'host'), { recursive: true });
  await mkdir(join(dir, 'accounts'), { recursive: true });
  await writeFile(join(dir, 'host', 'config.json'), JSON.stringify({ server: acct, port: ports.https, httpHelperPort: ports.http }));
  start('account server', process.execPath, ['account-server/server.mjs'], { PORT: String(ports.acct), BIND: '127.0.0.1', DATA_DIR: join(dir, 'accounts'), DEV_MAIL: '1', BREACH_CHECK: 'off' });
  await until(() => fetch(`${acct}/`).then(r => r.ok), 'the account server');
  // The viewer reaches the relay through the simulated link; the computer reaches it directly.
  start('netem', process.execPath, ['tools/netem.mjs', `--listen=${ports.net}`, `--target=127.0.0.1:${ports.acct}`, `--profile=${profile}`,
    `--stall=${stallMs}`, `--stall-every=${stallEvery}`]);
  start('engine', enginePath, ['run', `--data=${join(dir, 'host')}`, '--webroot=web', '--loopback', '--test-pattern=1280x720'],
    { HEADROOM_TEST_AUDIO: 'music', HEADROOM_TEST_INPUT: join(dir, 'input.jsonl') });
  await until(async () => (await json(`${admin}/status`)).relay?.state === 'online', 'the engine on its relay', 30000);

  const prof = join(dir, 'chrome');
  start('chromium', chromePath, ['--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${prof}`,
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--autoplay-policy=no-user-gesture-required', '--mute-audio', 'about:blank']);
  const port = await until(async () => (await readFile(join(prof, 'DevToolsActivePort'), 'utf8')).split('\n')[0], 'Chromium');
  const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  await once(ws, 'open');
  ws.addEventListener('message', e => {
    const msg = JSON.parse(e.data);
    if (msg.method === 'Runtime.exceptionThrown') console.log('   page exception:', msg.params.exceptionDetails?.exception?.description?.split('\n')[0]);
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`)); else p.resolve(msg.result);
  });
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Page.addScriptToEvaluateOnNewDocument', { source: 'globalThis.__headroomAudioTest = true;' });

  await joinAsViewOnlyGuest('watcher');
  const engine = procs.find(p => p.name === 'engine');
  await until(async () => engine.log.includes('watch stream'), 'the engine to send a watch stream');
  await until(async () => (await state()).watching, 'the viewer to watch');

  // 1. Muted: the picture on its own clock.
  await sleep(8000);
  let s = await state();
  console.log('muted:', JSON.stringify({ w: s.w && { ...s.w, shownUs: undefined, shownAt: undefined, offsetMs: undefined }, fps: s.fps, dec: s.dec, host: s.host }));
  assert.equal(s.w?.on, true, 'the picture plays on the watch clock');
  assert.equal(s.w.audio, false, 'no sound to follow yet');
  assert.ok(s.w.delayMs >= 120 && s.w.delayMs <= 500, `a little behind live: ${s.w.delayMs} ms`);
  assert.ok(s.fps > 0, 'the picture keeps coming');
  assert.equal(s.host?.watch, true, 'the computer sends a watch stream');
  assert.equal(s.host.watchDropped, 0, 'no frame dropped for a keyframe on a link that only jitters');

  // 2. Sound on: the picture follows the sound.
  await evaluate(`__headroomSession.setPref('audioQuality', 'lossless'), true`);
  await evaluate('__headroomSession.setAudio(true), true', true);
  await until(async () => { const x = await state(); return x.audio?.playing && x.w?.audio; }, 'the sound to lead', 20000);
  await sleep(6000); // (the playout's start-up seconds)
  const before = (await state()).audio;
  const errors = await syncErrors(8000);
  s = await state();
  const sorted = errors.slice().sort((a, b) => Math.abs(a) - Math.abs(b));
  const p90 = sorted[Math.floor(sorted.length * 0.9)] ?? null;
  console.log('sound on:', JSON.stringify({ samples: errors.length, p90SyncMs: p90, worst: sorted.at(-1), audio: s.audio, w: s.w && { delayMs: s.w.delayMs, extraMs: s.w.extraMs, jumps: s.w.jumps } }));
  assert.equal(s.audio.maxDelayMs, 500, 'the sound keeps the watch stream\'s limits');
  assert.ok(errors.length >= 10, 'enough samples of what was on screen');
  assert.ok(Math.abs(p90) <= 20, `the picture is the sound's moment (90% within ${p90} ms)`);
  assert.equal(s.audio.underruns - before.underruns, 0, 'no dropout through the jitter');

  // 3. A stall the delay doesn't cover: back to live, not further behind.
  // (Where the music is silent just then, the sound's backlog goes in the silence: nothing is skipped.)
  const was = s;
  await until(async () => {
    const x = await state();
    return x.w.jumps > was.w.jumps || x.audio.skips > was.audio.skips || x.audio.droppedMs > was.audio.droppedMs + stallMs / 3;
  },
    `a ${stallMs} ms stall (every ${stallEvery / 1000} s) to come and be jumped over`, stallEvery + 10000);
  await sleep(3000);
  s = await state();
  console.log('after a stall:', JSON.stringify({ w: s.w && { delayMs: s.w.delayMs, targetMs: s.w.targetMs, jumps: s.w.jumps }, audio: s.audio }));
  assert.ok(s.audio.underruns - was.audio.underruns <= 2 && s.audio.skips - was.audio.skips <= 2,
    `one hole and one skip, not a stutter: dry ${s.audio.underruns - was.audio.underruns} times, ${s.audio.skips - was.audio.skips} skips`);
  assert.ok(s.w.delayMs <= 520, `back near live after the stall: ${s.w.delayMs} ms behind`);
  assert.ok(s.audio.bufferedMs <= 520, `the sound too: ${s.audio.bufferedMs} ms buffered`);

  // 4. Given control: live at once; taken away: watching again.
  const sess = (await json(`${admin}/status`)).sessions?.find(x => x.rights?.input === false);
  assert.ok(sess, 'the guest\'s session in the computer\'s list');
  await json(`${admin}/sessions/${sess.id}/rights`, { method: 'POST', body: JSON.stringify({ input: true }) });
  await until(async () => { const x = await state(); return !x.watching && !x.w; }, 'the live stream once control is given');
  await until(async () => engine.log.includes('live stream'), 'the engine to go live');
  await json(`${admin}/sessions/${sess.id}/rights`, { method: 'POST', body: JSON.stringify({ input: false }) });
  await until(async () => { const x = await state(); return x.watching && x.w?.on; }, 'watching again once control is taken away');
  console.log('  ok   watch stream: on its own clock, following the sound, back to live after a stall, live with control');
} catch (e) {
  failed = true;
  console.log('  FAIL', e.message);
  for (const p of procs) if (p.name !== 'chromium') console.log(`--- ${p.name} (last lines)\n${p.log.split('\n').slice(-15).join('\n')}`);
} finally {
  try { ws?.close(); } catch { }
  for (const p of procs.reverse()) { p.kill('SIGTERM'); }
  await sleep(500);
  if (!arg('dir') && dir) await rm(dir, { recursive: true, force: true }).catch(() => { });
}
process.exit(failed ? 1 : 0);
