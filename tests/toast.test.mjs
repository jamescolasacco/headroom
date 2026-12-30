// The message bar (ui/dom.js toast) against the pointer events browsers send. A mouse resting on the message holds
// it. On a phone, Safari also reports a mouse where you last tapped (pointerType "mouse", pointerId 1): it enters a
// message that opens under that spot, and nothing ever sends its pointerleave. Recorded in the iOS 26.3 Simulator
// (2026-11-29): that pointerenter held a guest's join notice until the next message replaced it.
import assert from 'node:assert/strict';
import test from 'node:test';

const page = new EventTarget(); // the window: every pointer's moves and presses reach it
globalThis.addEventListener = page.addEventListener.bind(page);
globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });

/** #toast, a popover: closing it fires `toggle` (closed), as a browser's does. */
class Bar extends EventTarget {
  hidden = true; textContent = ''; open = false; classList = { toggle() {} };
  matches(selector) { return selector === ':popover-open' && this.open; }
  showPopover() { this.open = true; this.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'open' })); }
  hidePopover() { this.open = false; this.dispatchEvent(Object.assign(new Event('toggle'), { newState: 'closed' })); }
}
const bar = new Bar();
const announcer = { textContent: '' };
globalThis.document = Object.assign(new EventTarget(), {
  hidden: false, documentElement: { dataset: {} }, getElementById: id => ({ toast: bar, announcer })[id] ?? null,
});

const { toast, trackInput } = await import('../web/js/ui/dom.js');
trackInput(); // as app.js does first: the pointer in use

const send = (target, type, pointerType) =>
  target.dispatchEvent(Object.assign(new Event(type), { pointerType, pointerId: pointerType === 'mouse' ? 1 : 2 }));
/** A pointer moving over the message: the page hears it first (capture), then the message. */
const moveOver = pointerType => { send(page, 'pointermove', pointerType); send(bar, 'pointermove', pointerType); };
const JOINED = 'You\'re connected to Mac to watch: they didn\'t give you control. They can stop this at any time.';

test('on a phone, the mouse Safari reports where you tapped doesn\'t hold the message', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  send(page, 'pointerdown', 'touch'); // the tap on Connect
  toast(JOINED, 6000);
  // It opens over the tapped spot, and Safari's mouse there enters it. Taps on the session's screen after that move
  // the hover without a pointerleave, so none comes.
  send(bar, 'pointerover', 'mouse');
  send(bar, 'pointerenter', 'mouse');
  t.mock.timers.tick(5999);
  assert.equal(bar.open, true);
  t.mock.timers.tick(1);
  assert.equal(bar.open, false, 'gone after its 6 s');
});

test('a finger on the message doesn\'t hold it', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  send(page, 'pointerdown', 'touch');
  toast(JOINED, 6000);
  t.mock.timers.tick(1000);
  send(bar, 'pointerenter', 'touch');
  send(page, 'pointerdown', 'touch');
  t.mock.timers.tick(5000);
  assert.equal(bar.open, false);
});

test('a mouse resting on the message holds it until it moves off', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  send(page, 'pointermove', 'mouse');
  send(page, 'pointerdown', 'mouse'); // a click on a button under where the message opens
  toast('Copied to this device', 4000);
  t.mock.timers.tick(1000);
  send(bar, 'pointerenter', 'mouse');
  t.mock.timers.tick(60_000);
  assert.equal(bar.open, true, 'held while the mouse is on it');
  send(bar, 'pointerleave', 'mouse');
  t.mock.timers.tick(2999);
  assert.equal(bar.open, true, 'the rest of its time once the mouse leaves');
  t.mock.timers.tick(1);
  assert.equal(bar.open, false);
});

test('a mouse moved onto the message after a tap holds it (a touchscreen laptop, an iPad with a trackpad)', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  send(page, 'pointerdown', 'touch');
  toast(JOINED, 6000);
  send(bar, 'pointerenter', 'mouse'); // the tap's mouse
  t.mock.timers.tick(2000);
  moveOver('mouse'); // a real one, already inside: no pointerenter of its own
  t.mock.timers.tick(30_000);
  assert.equal(bar.open, true, 'held while the mouse is on it');
  send(bar, 'pointerleave', 'mouse');
  t.mock.timers.tick(3999);
  assert.equal(bar.open, true);
  t.mock.timers.tick(1);
  assert.equal(bar.open, false, 'its last 4 s, then gone');
});
