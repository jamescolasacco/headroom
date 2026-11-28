// People and usernames in the web client (web/js/ui/people.js): the same username rules as the account server, how
// people are named ("robin (robin@example.com)", "Alex (Guest)"), the glow's colours, who joined and left, and the
// one-time ticket a signed-in guest's first connection carries.
import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window ??= {};
globalThis.matchMedia ??= () => ({ matches: false });
process.env.BREACH_CHECK = 'off';
const people = await import('../web/js/ui/people.js');
const server = await import('../account-server/server.mjs');
const { Connection } = await import('../web/js/connection.js');

test('the web client refuses exactly the usernames the account server refuses, with the same words', () => {
  const names = ['robin', 'Robin', 'ann.lee', 'j_doe2', 'ab', 'abc', 'a'.repeat(20), 'a'.repeat(21), '1abc', '_abc', 'a__b', 'a._b',
    'abc.', 'ab-c', 'äbc', 'ab c', 'x.y.z', 'x..y', '  padded  ', ''];
  for (const n of names) assert.equal(people.usernameProblem(n), server.usernameProblem(n) || '', JSON.stringify(n));
  assert.equal(people.normalizeUsername('  Sam.Rivera '), 'sam.rivera');
  assert.equal(people.USERNAME_MAX, server.USERNAME_MAX);
});

test('people are named one way: signed in as "username (email)", typed guests as "Name (Guest)"', () => {
  assert.equal(people.personLabel({ name: 'robin', email: 'robin@example.com', verified: true }), 'robin (robin@example.com)');
  assert.equal(people.personLabel({ name: 'Alex', verified: false, guest: true }), 'Alex (Guest)');
  assert.equal(people.personLabel({ name: 'bob', email: 'bob@x.org', verified: true, guest: true }), 'bob (bob@x.org)');
  assert.equal(people.personLabel({ name: 'Sam', guest: true }), 'Sam (Guest)');
  assert.equal(people.personLabel({ label: 'given (by the computer)', name: 'x' }), 'given (by the computer)');
  // A sign-in from before usernames: its email.
  assert.equal(people.personLabel(people.accountPerson({ email: 'old@x.org' })), 'old@x.org');
  assert.equal(people.personLabel(people.accountPerson({ email: 'robin@example.com', username: 'robin', avatar: 'ab' })), 'robin (robin@example.com)');
});

test('a typed name can\'t pass for a signed-in one', () => {
  for (const bad of ['robin (robin@example.com)', 'me@x.org', 'Bob [admin]', 'a<b>', 'x{y}']) assert.ok(people.typedNameProblem(bad), bad);
  for (const ok of ['Alex', 'María José', 'Dad', 'Jo-Ann O\'Neil']) assert.equal(people.typedNameProblem(ok), '', ok);
});

test('the glow: the same seed always gives the same light, never a red one', () => {
  assert.deepEqual(people.glowColors('3f2a9c01d4e5b6a7'), people.glowColors('3f2a9c01d4e5b6a7'));
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const { top, body, x } = people.glowColors(`seed-${i}`);
    for (const hue of [top, body]) assert.ok(hue >= 25 && hue <= 335, `hue ${hue} is red`);
    assert.ok(x >= 30 && x < 70);
    seen.add(top);
  }
  assert.ok(seen.size > 250, 'many different lights');
  assert.notDeepEqual(people.glowColors('a'), people.glowColors('b'));
});

test('who joined and left: the first list is remembered quietly, then each change is said once', () => {
  const j = new people.JoinNotices();
  const me = { id: 's1', name: 'robin', email: 'robin@example.com', verified: true, browser: 'Safari on iPhone' };
  const alex = { id: 's2', name: 'Alex', verified: false, guest: true };
  const laptop = { id: 's3', name: 'robin', email: 'robin@example.com', verified: true, browser: 'Chrome on Windows' };
  assert.deepEqual(j.update({ you: 's1', people: [me, alex] }), []);
  assert.deepEqual(j.update({ you: 's1', people: [me, alex, laptop] }).map(n => n.text), ['robin (robin@example.com) joined from Chrome on Windows']);
  assert.deepEqual(j.update({ you: 's1', people: [me, laptop] }).map(n => n.text), ['Alex (Guest) left']);
  assert.deepEqual(j.update({ you: 's1', people: [me, laptop] }), []);
  // Never this viewer itself; connected again, the next list is a new baseline.
  j.reset();
  assert.deepEqual(j.update({ you: 's9', people: [{ ...me, id: 's9' }, laptop] }), []);
  assert.equal(j.update({ you: 's9', people: [{ ...me, id: 's9' }] })[0].person.id, 's3');
});

test('a signed-in guest\'s first connection carries its one-time ticket; reconnecting with the resume key doesn\'t', t => {
  class Socket {
    static OPEN = 1;
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; Socket.last = this; }
    send(d) { this.sent.push(d); }
    close() { this.readyState = 3; }
  }
  const was = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => { globalThis.WebSocket = was; });
  const host = { url: 'https://relay.test/c/1234', name: 'Studio Mac', support: { code: '123456789', name: 'robin' }, ticket: 'T1' };
  const c = new Connection(host);
  t.after(() => c.close());
  c.connect();
  assert.equal(Socket.last.url, 'wss://relay.test/c/1234/ws?ticket=T1');
  assert.equal(host.ticket, null, 'used up');
  c.reconnectNow();
  assert.equal(Socket.last.url, 'wss://relay.test/c/1234/ws', 'no ticket left: a guest like any other');
  host.ticket = 'T2';
  host.token = 'resume-key';
  host.url = 'https://relay.test/r/abcdefghijklmnop';
  c.reconnectNow();
  assert.equal(Socket.last.url, 'wss://relay.test/r/abcdefghijklmnop/ws', 'accepted: its resume key, never a ticket');
  assert.equal(host.ticket, 'T2');
});
