import test from 'node:test';
import assert from 'node:assert/strict';

const data = new Map();
globalThis.localStorage = { getItem: k => data.get(k), setItem: (k, v) => data.set(k, v) };
globalThis.matchMedia = () => ({ matches: false });
globalThis.window = { chrome: { webview: { postMessage() {} } } };
globalThis.location = { hostname: 'app.headroom.local' };
const { accountHosts, loadAccount, reachableUrl, lookUpCode, refreshComputers } = await import('../web/js/account.js');
const { loadPrefs, savePrefs, DEFAULT_PREFS } = await import('../web/js/store.js');

test('old or interrupted browser storage still opens the viewer', () => {
  for (const invalid of [null, false, [], 'old']) {
    data.set('headroom.account.v2', JSON.stringify(invalid));
    data.set('headroom.prefs.v1', JSON.stringify(invalid));
    assert.deepEqual(accountHosts(), []);
    assert.deepEqual(loadPrefs('device'), DEFAULT_PREFS);
    savePrefs('device', { maxFps: 30 });
    assert.equal(loadPrefs('device').maxFps, 30);
  }
  data.set('headroom.account.v2', JSON.stringify({ server: 'https://service.test', token: 'test' }));
  assert.deepEqual(loadAccount().computers, []);
  assert.deepEqual(accountHosts(), []);
});

test('incomplete saved devices still have sortable labels and usable addresses', async t => {
  data.set('headroom.account.v2', JSON.stringify({ server: 'https://service.test', token: 'test',
    computers: [{ id: 'a', lastUrl: 42 }, { id: 'b', name: {}, urls: false }] }));
  t.after(() => data.clear());
  const hosts = accountHosts();
  assert.equal(hosts[0].name.localeCompare(hosts[1].name), 0);
  assert.equal(hosts[0].name, 'Remote computer');
  assert.equal(await reachableUrl(hosts[0]), null);
});

test('a stale direct address for a different computer falls back to the matching relay', async t => {
  const direct = 'https://lan.test', relay = 'https://service.test/r/device';
  t.mock.method(globalThis, 'fetch', async url => Response.json({ host: { id: url.startsWith(direct) ? 'previous' : 'requested' } }));
  assert.equal(await reachableUrl({ hostId: 'requested', lastUrl: direct, urls: [], relayUrl: relay, relayOnline: true }), relay);
});

test('a captive portal and offline addresses leave a computer unreachable', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('portal')) return new Response('<html>sign in</html>');
    throw new Error('offline');
  });
  assert.equal(await reachableUrl({ hostId: 'requested', urls: ['https://portal.test', 'https://offline.test'] }), null);
});

test('a guest lookup times out instead of leaving Connect busy indefinitely', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  const lookup = lookUpCode('https://service.test', '123456789');
  t.mock.timers.tick(10000);
  await assert.rejects(lookup, /too long/);
});

test('a guest lookup needs a real computer and keeps a useful invalid-code message', async t => {
  const responses = [new Response('<html>offline</html>'), Response.json({}), Response.json({ error: 'bad-code' }, { status: 404 }),
    Response.json({ host: { id: 'host', name: 'Studio' } })];
  t.mock.method(globalThis, 'fetch', async () => responses.shift());
  const lookup = () => lookUpCode('https://service.test', '123456789');
  await assert.rejects(lookup, /reach Headroom/);
  await assert.rejects(lookup, /reach Headroom/);
  await assert.rejects(lookup, /code isn't valid/);
  assert.equal((await lookup()).url, 'https://service.test/c/1234');
});

test('a slow older device refresh cannot overwrite a newer list or sign it out', async t => {
  data.set('headroom.account.v2', JSON.stringify({ server: 'https://service.test', token: 'test' }));
  t.after(() => data.clear());
  const waiting = [];
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => waiting.push(resolve)));
  for (const stale of [Response.json({ computers: [] }), Response.json({}, { status: 401 })]) {
    const slow = refreshComputers(), fast = refreshComputers();
    waiting.pop()(Response.json({ computers: [{ id: 'device', name: 'Studio', online: true }] }));
    await fast;
    waiting.pop()(stale);
    assert.equal(await slow, undefined);
    assert.equal(accountHosts()[0].name, 'Studio');
  }
});
