import assert from 'node:assert/strict';
import test from 'node:test';
import { ClipboardSync, MAX_CLIP_BYTES, clipTooLarge } from '../web/js/clipboard.js';

function fixture(t, api = {}) {
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => false });
  const sent = [], written = [];
  Object.defineProperties(navigator, {
    clipboard: { configurable: true, value: { writeText: async s => written.push(s), ...api } },
    permissions: { configurable: true, value: { query: async () => ({ state: 'granted' }) } },
  });
  const clip = new ClipboardSync({ sendJson: m => sent.push(m.text) }, () => true);
  t.after(() => { clip.dispose(); delete navigator.clipboard; delete navigator.permissions; });
  return { clip, sent, written };
}

test('a newer local copy or an empty host clipboard cancels an older deferred write', t => {
  const { clip, written, sent } = fixture(t);
  clip.onRemote('previous');
  clip.onRemote('');
  clip.onUserGesture();
  clip.onRemote('host');
  clip.pushLocal('local');
  clip.onUserGesture();
  assert.deepEqual(written, []);
  clip.pushLocal('host');
  assert.deepEqual(sent, ['local', 'host']);
});

test('a clipboard read started before reconnect cannot send text into the next connection', async t => {
  const reads = [];
  const { clip, sent } = fixture(t, { readText: () => new Promise(resolve => reads.push(resolve)) });
  const auto = clip._readLocalIfGranted();
  await Promise.resolve();
  const explicit = clip.readLocalExplicit();
  clip.clear();
  reads.forEach(resolve => resolve('stale'));
  await auto;
  await assert.rejects(explicit, /unavailable/);
  assert.deepEqual(sent, []);
});

test('a clipboard write finishing after a reconnect cannot suppress a new paste', async t => {
  let finish;
  const { clip } = fixture(t, { writeText: () => new Promise(resolve => { finish = resolve; }) });
  clip.onRemote('abc');
  clip.onUserGesture();
  clip.clear();
  finish();
  await Promise.resolve();
  assert.equal(clip.pushLocal('abc'), 'sent');
});

test('a rejected browser copy falls back to the next gesture without reviving superseded text', async t => {
  const { clip, written } = fixture(t, { write: async () => { throw new Error('not supported'); } });
  const original = globalThis.ClipboardItem;
  globalThis.ClipboardItem = class {};
  t.after(() => { if (original) globalThis.ClipboardItem = original; else delete globalThis.ClipboardItem; });
  clip.expectRemoteCopy();
  clip.onRemote('superseded');
  clip.onRemote('latest');
  await new Promise(r => setImmediate(r));
  await clip.onUserGesture();
  clip.expectRemoteCopy();
  clip.onRemote('fallback');
  await new Promise(r => setImmediate(r));
  await clip.onUserGesture();
  assert.deepEqual(written, ['latest', 'fallback']);
});

test('clipboard sync respects permission changes during a browser read', async () => {
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => false });
  const sent = [];
  let allowed = false, reads = 0, finish;
  Object.defineProperties(navigator, {
    permissions: { configurable: true, value: { query: async () => ({ state: 'granted' }) } },
    clipboard: { configurable: true, value: { readText() { reads++; return new Promise(r => { finish = r; }); } } },
  });
  const clip = new ClipboardSync({ sendJson: m => sent.push(m.text) }, () => allowed);
  try {
    await clip._readLocalIfGranted();
    clip.pushLocal('before acceptance');
    assert.equal(reads, 0);
    allowed = true;
    const read = clip.readLocalExplicit();
    allowed = false;
    finish('after revocation');
    await assert.rejects(read, /unavailable/);
    assert.deepEqual(sent, []);
    allowed = true;
    clip.pushLocal('first');
    clip.onRemote('second');
    clip.pushLocal('first');
    assert.deepEqual(sent, ['first', 'first']);
  } finally {
    clip.dispose();
    delete navigator.permissions;
    delete navigator.clipboard;
  }
});

test('clipboard text says what became of it, and text over the limit is never sent', async () => {
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => false });
  const sent = [];
  let allowed = false;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: async () => 'ü'.repeat(MAX_CLIP_BYTES / 2 + 1) } });
  const clip = new ClipboardSync({ sendJson: m => sent.push(m.text) }, () => allowed);
  try {
    assert.equal(clip.pushLocal('not connected'), 'off');
    allowed = true;
    assert.equal(clip.pushLocal('hello'), 'sent');
    assert.equal(clip.pushLocal('hello'), 'same');
    clip.onRemote('on the host');
    assert.equal(clip.pushLocal('on the host'), 'same');
    // The limit is in UTF-8 bytes: 3-byte characters reach it at a third of the length.
    assert.equal(clipTooLarge('a'.repeat(MAX_CLIP_BYTES)), false);
    assert.equal(clipTooLarge('a'.repeat(MAX_CLIP_BYTES + 1)), true);
    assert.equal(clipTooLarge('中'.repeat(MAX_CLIP_BYTES / 3)), false);
    assert.equal(clipTooLarge('中'.repeat(MAX_CLIP_BYTES / 3 + 1)), true);
    assert.equal(clip.pushLocal('中'.repeat(MAX_CLIP_BYTES / 3 + 1)), 'too-large');
    const r = await clip.readLocalExplicit();
    assert.equal(r.status, 'too-large');
    assert.deepEqual(sent, ['hello']);
  } finally {
    clip.dispose();
    delete navigator.clipboard;
  }
});

test('a reconnect forgets what was waiting to be written', async () => {
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => false });
  const writes = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => { writes.push(t); } } });
  const clip = new ClipboardSync({ sendJson() { } }, () => true);
  try {
    clip.onRemote('copied before the connection dropped'); // no focus: kept for the next gesture
    assert.equal(clip.pending, 'copied before the connection dropped');
    clip.clear();
    clip.onUserGesture();
    await Promise.resolve();
    assert.deepEqual(writes, []);
    assert.equal(clip.remote, '');
  } finally {
    clip.dispose();
    delete navigator.clipboard;
  }
});

test('a remote clipboard with no text (nothing copied, an image, over the limit) never wipes this device\'s', async () => {
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => true });
  const written = [];
  Object.defineProperties(navigator, {
    clipboard: { configurable: true, value: { writeText: async t => { written.push(t); } } },
  });
  const clip = new ClipboardSync({ sendJson() {} }, () => true);
  try {
    clip.onRemote('');            // Refresh while the other computer holds no text
    clip.onUserGesture();         // a later tap must not flush an empty write either
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(written, []);
    assert.equal(clip.remote, '', 'the sheet still shows what the other computer has');
    clip.onRemote('real text');
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(written, ['real text']);
  } finally {
    clip.dispose();
    delete navigator.clipboard;
  }
});

test('coming back to the window sends only text copied here since, never an old copy over the computer\'s newer one', async t => {
  let local = 'mine';
  const { clip, sent, written } = fixture(t, { readText: async () => local });
  const written2 = navigator.clipboard.writeText;
  navigator.clipboard.writeText = async s => { local = s.replace(/\n/g, '\r\n'); return written2(s); }; // (as Windows does)
  await clip._readLocalIfGranted();
  assert.deepEqual(sent, ['mine'], 'the first look: the computer hasn\'t had it');
  // Copied on the computer while this window was behind another one: nothing can be written here yet.
  clip.onRemote('theirs\nnewer');
  await clip._readLocalIfGranted();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(sent, ['mine']);
  assert.deepEqual(written, ['theirs\nnewer'], 'and the copy arrives here');
  await clip._readLocalIfGranted();
  assert.deepEqual(sent, ['mine'], 'what was just written here isn\'t sent back');
  local = 'copied here';
  await clip._readLocalIfGranted();
  assert.deepEqual(sent, ['mine', 'copied here']);
});
