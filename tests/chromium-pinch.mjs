// Exercise Chromium's gesture recognizer and DOM routing with the production input layer.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { touchFixture } from './touch-fixture.mjs';

// Replay the viewer's mouse packets into real text fields. An extra mouseup at the source
// collapses the selection before Chromium can start its native text drag.
async function checkTextDrop(call, evaluate, mode) {
  await evaluate(`document.body.innerHTML = '<textarea id="source">keep carry end</textarea><textarea id="destination"></textarea>';
    document.head.insertAdjacentHTML('beforeend', '<style>textarea{position:absolute;box-sizing:border-box;font:20px/28px monospace;padding:0;border:0;left:20px;top:36px;width:240px;height:40px}#destination{left:260px;top:90px;width:415px;height:250px}</style>');
    document.getElementById('source').focus();
    document.getElementById('source').setSelectionRange(5, 10)`);

  const cleanup = [];
  const f = touchFixture({ after: fn => cleanup.push(fn) }, {
    mode, srcW: 720, srcH: 400, scale: 1, ox: 0, oy: 0, cursorAt: [110 / 720, 50 / 400],
  });
  try {
    f.tap(110, 50);
    f.advance(120);
    const distance = mode === 'trackpad' ? 0.44 : 1; // account for trackpad acceleration
    f.slide(110, 50, 240 * distance, 96 * distance, { steps: 24, pause: 90 });
  } finally {
    for (const fn of cleanup.reverse()) fn();
  }
  let x, y, down = false;
  for (const { p } of f.sent) {
    let type;
    if (p[0] === 'at') {
      x = p[1] * 720; y = p[2] * 400;
      type = 'mouseMoved';
    } else {
      assert.equal(p[0], 'button');
      assert.equal(p[1], 0);
      down = !!p[2];
      type = down ? 'mousePressed' : 'mouseReleased';
    }
    await call('Input.dispatchMouseEvent', {
      type, x, y, buttons: down ? 1 : 0, button: down || type === 'mouseReleased' ? 'left' : 'none',
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    await delay(16);
  }
  assert.deepEqual(await evaluate("[document.getElementById('source').value, document.getElementById('destination').value]"),
    ['keep  end', 'carry'], mode + ' moved the selected text into the other field');
  console.log(mode, 'moved selected text between two fields');
}

const page = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>body {margin:0} #layer {width:100vw;height:100vh;touch-action:none}</style><div id="layer"></div>
<script type="module">
import {MouseInput} from '/js/input/mouse.js';
import {CursorRenderer} from '/js/cursor.js';
const layer = document.getElementById('layer');
const viewport = Object.assign(new EventTarget(), {
  srcW: innerWidth, srcH: innerHeight, encW: innerWidth, encH: innerHeight, scale: 1,
  toRemote:(x,y)=>({nx:x/innerWidth,ny:y/innerHeight})
});
const overlay = document.createElement('div');
overlay.id = 'remote-cursor';
layer.after(overlay);
window.cursor = new CursorRenderer(layer, overlay, viewport);
window.packets = [];
new MouseInput({layer, conn:{sendBinary(buf){window.packets.push(Array.from(new Uint8Array(buf)))}},
  viewport, cursor: window.cursor,
  inputAllowed:()=>true, pinchTarget:()=>'remote'}).attach();
window.ready = true;
</script>`;
const server = createServer(async (req, res) => {
  if (req.url === '/') return res.end(page);
  if (!['/js/input/mouse.js', '/js/protocol.js', '/js/cursor.js'].includes(req.url)) {
    res.writeHead(404); return res.end();
  }
  res.setHeader('Content-Type', 'text/javascript');
  res.end(await readFile(new URL('../web' + req.url, import.meta.url)));
});
const dir = await mkdtemp(join(tmpdir(), 'headroom-pinch-browser-'));
let chrome, ws;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  chrome = spawn(process.argv[2] || 'google-chrome', ['--headless', '--disable-gpu', '--no-first-run',
    '--remote-debugging-port=0', '--user-data-dir=' + dir, 'http://127.0.0.1:' + server.address().port], { stdio: 'ignore' });
  const launched = once(chrome, 'spawn');
  const exited = once(chrome, 'exit');
  await launched;
  async function until(read, what) {
    for (let n = 0; n < 120; n++) {
      if (chrome.exitCode !== null || chrome.signalCode) throw new Error('Chromium exited: ' + (chrome.exitCode ?? chrome.signalCode));
      const value = await read();
      if (value) return value;
      await delay(100);
    }
    throw new Error('Timed out waiting for ' + what);
  }
  const port = await until(async () => {
    try { return (await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; } catch {}
  }, 'Chromium');
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  await once(ws, 'open');
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', e => {
    const msg = JSON.parse(e.data), request = pending.get(msg.id);
    if (!request) return;
    pending.delete(msg.id);
    if (msg.error) request.reject(new Error(msg.error.message)); else request.resolve(msg.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expression => (await call('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  await until(() => evaluate('window.ready'), 'the viewer input layer');
  assert.deepEqual(await evaluate(`(() => {
    cursor.setMode('overlay');
    cursor.setLocalPosition(120, 90);
    const matrix = new DOMMatrixReadOnly(getComputedStyle(cursor.el).transform);
    return [cursor.el.hidden, matrix.e, matrix.f];
  })()`), [false, 120, 90]);
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 237, y: 114 });
  await until(() => evaluate("cursor.mode === 'css'"), 'local mouse control');
  assert.equal(await evaluate("cursor.el.hidden && getComputedStyle(cursor.layer).cursor === 'default'"), true);
  assert.equal(await evaluate(`(() => {
    cursor.setPosition(77, 55, true);
    cursor.setShape({ id: 2, w: 16, h: 16, hotX: 1, hotY: 2, rgba: new Uint8ClampedArray(1024).fill(255) });
    return cursor.el.hidden && getComputedStyle(cursor.layer).cursor.includes('data:image/png');
  })()`), true);
  for (const scaleFactor of [1.6, 0.65]) {
    await evaluate('window.packets.length = 0');
    await call('Input.synthesizePinchGesture', { x: 200, y: 150, scaleFactor, relativeSpeed: 400, gestureSourceType: 'mouse' });
    const packets = await until(async () => {
      const list = await evaluate('window.packets');
      return list.some(p => p[0] === 0x13) && list;
    }, 'remote zoom');
    let ctrl = false, steps = 0;
    for (const p of packets) {
      if (p[0] === 0x14) { assert.equal(String.fromCharCode(...p.slice(3)), 'ControlLeft'); ctrl = !!p[1]; }
      if (p[0] === 0x13) {
        assert.ok(ctrl);
        assert.equal(new DataView(Uint8Array.from(p).buffer).getInt16(3, true), 120 * Math.sign(scaleFactor - 1));
        steps++;
      }
    }
    assert.ok(steps >= 1); assert.equal(ctrl, false);
    assert.equal(await evaluate('visualViewport.scale'), 1);
    console.log('Browser pinch', scaleFactor, 'delivered', steps, 'remote zoom steps');
  }
  await checkTextDrop(call, evaluate, 'trackpad');
  await checkTextDrop(call, evaluate, 'touch');
  ws.close();
  chrome.kill(); await exited;
} finally {
  ws?.close(); chrome?.kill();
  server.closeAllConnections(); server.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
}
