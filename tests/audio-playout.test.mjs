// web/js/audio/playout.js in simulated time: packets arrive when a modelled network delivers them (on an output clock
// that can run off by ±ppm), the playout renders 128-frame quanta, and every output sample is checked.
//
// The test signal is an index: sound frame n plays L = 1/4 + (n mod 2^21) / 2^23, R = 1/4 + floor(n / 2^21) / 2^23
// (exact in float32, never 0), digital silence plays 0. So each output sample says which source frame it is: a jump
// over sound frames is sound dropped, a step back is sound repeated, zeros between consecutive sound frames are an
// underrun, a value between frames is resampling, anything else was altered (a fade).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Playout, WATCH_LIMITS, decodePcm24, PLAYOUT_DEFAULTS } from '../web/js/audio/playout.js';

const W = 2097152, S = 1 / 8388608;
function dec(l, r) {
  const x = (l - 0.25) * 8388608, y = (r - 0.25) * 8388608;
  if (!(x >= 0 && x < W && y >= 0 && y < W) || !Number.isInteger(y)) return NaN;
  return x + y * W;
}

function rng(seed) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
}

/** The lab's music shape: 3 s of sound, 1 s of digital silence (packet-aligned). */
const music = k => k % 400 < 300;

/**
 * Arrival times (output frames) of packets 0..n-1: the host finishes packet k at (k + 1) x 10 ms on its clock, which
 * runs `ppm` fast against the output's; the network adds `delay(k, sendMs)` ms and keeps the order (TCP); a stall
 * holds everything sent during it until it ends, then the backlog arrives at the link's rate.
 */
function arrivals(n, { ppm = 0, delay = () => 1, stall = null, linkMs = 0.4 } = {}) {
  const out = new Float64Array(n);
  let last = -Infinity;
  for (let k = 0; k < n; k++) {
    const sent = (k + 1) * 10;
    let at = sent + delay(k, sent);
    if (stall) { const end = stall(at); if (end) at = Math.max(at, end); }
    at = Math.max(at, last + linkMs);
    last = at;
    out[k] = at * 48 / (1 + ppm * 1e-6);
  }
  return out;
}

/**
 * Plays packets arriving at `arr` through a Playout and follows the output. `kind(k)`: 'sound' | 'silence'.
 * `samples(k)` may supply a packet's samples (then index checks are skipped). Returns counts and the buffer's history.
 */
function run({ arr, kind = () => 'sound', codecOf = () => 1, opts = {}, samples = null, warmMs = 60000, onQuantum = null, holdOutput = null, quantum = 128, hashes = true }) {
  const events = [];
  const p = new Playout({ mode: 'priority', hashes, trace: e => { if (events.length < 100000) events.push(e); }, ...opts });
  const L = new Float32Array(quantum), R = new Float32Array(quantum);
  const n = arr.length, end = arr[n - 1]; // the stream just stops after its last packet: no tail to run dry
  const c = { droppedSound: 0, repeatedSound: 0, underrunFrames: 0, altered: 0, resampled: 0, nan: 0, played: 0, maxStep: 0 };
  const buf = [];
  let k = 0, prev = -1, zeros = 0, alt = 0, frames = 0, lastL = 0, lastR = 0;
  while (frames < end) {
    while (k < n && arr[k] <= frames) {
      if (kind(k) === 'silence') p.push({ seq: k + 1, timeUs: k * 10000, codec: 2, frames: 480 });
      else {
        let left, right;
        if (samples) ({ left, right } = samples(k));
        else {
          left = new Float32Array(480); right = new Float32Array(480);
          for (let i = 0, n = k * 480; i < 480; i++, n++) { left[i] = 0.25 + (n % W) * S; right[i] = 0.25 + Math.floor(n / W) * S; }
        }
        p.push({ seq: k + 1, timeUs: k * 10000, codec: codecOf(k), left, right });
      }
      k++;
    }
    if (holdOutput && holdOutput(frames)) { frames += quantum; continue; } // the output clock stands still
    p.render(L, R);
    for (let i = 0; i < quantum; i++) {
      const l = L[i], r = R[i];
      if (l !== l || r !== r) { c.nan++; continue; }
      if ((l !== 0 || r !== 0) && (lastL !== 0 || lastR !== 0)) c.maxStep = Math.max(c.maxStep, Math.abs(l - lastL), Math.abs(r - lastR)); // a click (onsets from silence are the signal's own)
      lastL = l; lastR = r;
      if (samples) continue;
      if (l === 0 && r === 0) { if (prev >= 0) zeros++; continue; }
      const x = dec(l, r);
      if (Number.isNaN(x)) { c.altered++; alt++; continue; }
      c.played++;
      if (!Number.isInteger(x)) c.resampled++;
      if (prev >= 0) {
        const step = x - prev;
        if (step > 1.5 + alt * 1.01) {
          for (let m = Math.floor(prev) + 1; m < Math.ceil(x); m++) if (kind(Math.floor(m / 480)) === 'sound') c.droppedSound++;
        } else if (step < 0.5) c.repeatedSound += Math.round(1 - step);
        else if (zeros) c.underrunFrames += zeros;
      }
      prev = x; zeros = 0; alt = 0;
    }
    if (frames >= warmMs * 48) buf.push(p.bufferedFrames / 48);
    onQuantum?.(p, frames);
    frames += quantum;
  }
  const sorted = Float64Array.from(buf).sort();
  const pct = q => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : NaN;
  return { p, st: p.stats(), c, events, buf: { p50: pct(0.5), p95: pct(0.95), min: sorted[0], max: sorted[sorted.length - 1] } };
}

const none = r => {
  assert.equal(r.c.nan, 0, 'no NaN');
  assert.equal(r.c.droppedSound, 0, 'no sound dropped');
  assert.equal(r.c.repeatedSound, 0, 'no sound repeated');
};

// ------------------------------------------------------------------------------------------- the basics

test('decodePcm24: signed 24-bit little-endian stereo, value / 2^23, exact', () => {
  const vals = [0, 1, -1, 8388607, -8388608, 123456, -654321, 4194304];
  const b = new Uint8Array(vals.length * 3);
  vals.forEach((v, i) => { const u = v & 0xffffff; b[i * 3] = u & 255; b[i * 3 + 1] = (u >> 8) & 255; b[i * 3 + 2] = u >> 16; });
  const { left, right, frames } = decodePcm24(b);
  assert.equal(frames, 4);
  assert.deepEqual([...left], [0, -1, -8388608, -654321].map(v => v / 8388608));
  assert.deepEqual([...right], [1, 8388607, 123456, 4194304].map(v => v / 8388608));
  assert.equal(left[2], -1);
  assert.deepEqual(Object.keys(PLAYOUT_DEFAULTS).length > 10, true);
});

test('priority: a good network plays every sound sample bit-exactly, holding the 120 ms floor, adjusting only inside silence', () => {
  const r = rng(1);
  const arr = arrivals(12000, { delay: () => 2 + 6 * r() });
  const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence') });
  none(res);
  assert.equal(res.st.underruns, 0);
  assert.equal(res.c.underrunFrames, 0);
  assert.equal(res.c.altered + res.c.resampled, 0, 'every sound sample exact');
  assert.equal(res.st.hashes.consumed, res.st.hashes.played, 'what left the buffer is what played');
  assert.equal(res.st.hashes.consumedFrames, res.st.hashes.playedFrames);
  assert.ok(res.buf.min >= 105 && res.buf.p95 <= 150, `the floor holds, within the 150 ms bound: ${res.buf.min}-${res.buf.p95} ms (p95)`);
  const adj = res.events.filter(e => e.type === 'drop' || e.type === 'insert');
  assert.ok(adj.every(e => !music(Math.floor((e.host - 480) / 480))), 'adjusted only in silence');
});

// ------------------------------------------------------------------------------------------- clock drift

for (const ppm of [300, -300]) {
  test(`drift ${ppm > 0 ? '+' : ''}${ppm} ppm over 2 hours of music with a 1 s silence every 4 s: no underrun, nothing dropped or added inside sound, delay in band`, () => {
    const r = rng(ppm > 0 ? 7 : 8);
    const arr = arrivals(720000, { ppm, delay: () => 3 + 8 * r() });
    const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence'), hashes: false });
    none(res);
    assert.equal(res.st.underruns, 0);
    assert.equal(res.c.underrunFrames, 0);
    assert.equal(res.c.altered + res.c.resampled, 0, 'every sound sample exact (silence re-centres it all)');
    assert.equal(res.st.resampledMs, 0);
    assert.ok(Math.abs(res.st.driftPpm - ppm) < 5, `drift measured: ${res.st.driftPpm} ppm`);
    // 300 ppm for 2 h is 2.16 s of clock difference: all of it absorbed in silence.
    const moved = ppm > 0 ? res.st.droppedMs : res.st.insertedMs;
    assert.ok(moved > 2000, `${moved} ms re-centred in silence`);
    assert.ok(res.buf.min > 100 && res.buf.max < 150, `buffer stays in band (the 120 ms floor) after the first minute: ${res.buf.min}-${res.buf.max} ms`);
  });
}

test('30 minutes of sound without silence at +200 ppm: the slow resampler engages (counted), no underrun', () => {
  const r = rng(3);
  const arr = arrivals(180000, { ppm: 200, delay: () => 3 + 5 * r() });
  // A smooth signal (the index jumps every 2^21 frames, which a resampler rings across): 375 Hz and 1200 Hz tones.
  const tl = Float32Array.from({ length: 128 }, (_, i) => 0.4 * Math.sin(2 * Math.PI * i / 128));
  const tr = Float32Array.from({ length: 40 }, (_, i) => 0.3 * Math.sin(2 * Math.PI * i / 40));
  const smooth = k => {
    const left = new Float32Array(480), right = new Float32Array(480);
    for (let i = 0, n = k * 480; i < 480; i++, n++) { left[i] = tl[n % 128]; right[i] = tr[n % 40]; }
    return { left, right };
  };
  const res = run({ arr, samples: smooth });
  assert.equal(res.c.nan, 0);
  assert.equal(res.st.underruns, 0);
  assert.equal(res.st.skippedMs, 0);
  assert.equal(res.st.droppedMs + res.st.insertedMs, 0, 'no silence to adjust in');
  assert.ok(res.st.resampledMs > 60000, `resampled ${res.st.resampledMs} ms`);
  assert.ok(res.events.some(e => e.type === 'resample-start'));
  assert.ok(res.c.maxStep < 0.3 * 2 * Math.PI / 40 * 1.01, `no clicks (max step ${res.c.maxStep}, the 1200 Hz tone's own ${0.3 * 2 * Math.PI / 40})`);
  assert.ok(Math.abs(res.st.driftPpm - 200) < 5, `drift ${res.st.driftPpm}`);
  // The drift runs free within the band (60 ms over target), then a steady 1000 ppm correction to 15 ms over it and
  // a hand-back to bit-exact: at 200 ppm that's about a sixth of the time.
  assert.ok(res.buf.max - res.buf.min < 80, `buffer held within the band: ${res.buf.min}-${res.buf.max} ms`);
  assert.ok(res.st.resampledMs < 0.25 * 1800000, `resampling ${(res.st.resampledMs / 18000).toFixed(1)}% of the time`);
  assert.ok(res.events.filter(e => e.type === 'resample-stop').length >= 3, 'hands back to bit-exact between corrections');
});

test('the resampler is clean: >= 95 dB SNR at 1 kHz and 15 kHz while 731 ppm off', () => {
  for (const f of [1000, 15000]) {
    const amp = 0.5, w = 2 * Math.PI * f / 48000;
    const p = new Playout({ mode: 'priority', bandHighMs: -1e6, ratioSlewPpm: 1e6 });
    p._wantDev = () => 731e-6; // a fixed step, so the ideal output is known ...
    p._rsDone = () => false;   // ... for as long as it runs
    const q = 128, L = new Float32Array(q), R = new Float32Array(q);
    let sig = 0, err = 0, k = 0;
    for (let quantum = 0; quantum < 2000; quantum++) {
      while (k * 480 < (quantum + 60) * q) { // keep well fed
        const left = new Float32Array(480);
        for (let i = 0; i < 480; i++) left[i] = amp * Math.sin(w * (k * 480 + i));
        p.push({ seq: k + 1, codec: 1, left, right: left, arrival: 0 });
        k++;
      }
      const resampling = p.rs && p.ratioDev === 731e-6;
      const pos = p.rd + p.frac, step = 1 + p.ratioDev;
      p.render(L, R);
      if (!resampling || quantum < 400) continue;
      for (let i = 0; i < q; i++) {
        const ideal = amp * Math.sin(w * (pos + i * step));
        sig += ideal * ideal;
        err += (L[i] - ideal) ** 2;
      }
    }
    assert.ok(sig > 0, 'it resampled');
    const snr = 10 * Math.log10(sig / err);
    assert.ok(snr >= 95, `${f} Hz: ${snr.toFixed(1)} dB`);
  }
});

// ------------------------------------------------------------------------------------------- networks

const profiles = {
  // base ± jitter (ms); stalls as in COMMON-audio.md
  wifi: { delay: r => () => 3 + 30 * r(), p95: 150 },
  remote: { delay: r => () => 40 + 40 * r(), p95: 150 },
  tight: { delay: r => () => 20 + 10 * r() + (r() < 0.02 ? 50 * r() : 0), p95: 250 },
};
for (const [name, prof] of Object.entries(profiles)) {
  test(`${name}: zero underruns, nothing dropped or added inside sound, bit-exact, buffer p95 <= ${prof.p95} ms`, () => {
    const r = rng(name.length * 101);
    const arr = arrivals(18000, { delay: prof.delay(r) });
    const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence') });
    none(res);
    assert.equal(res.st.underruns, 0);
    assert.equal(res.c.underrunFrames, 0);
    assert.equal(res.c.altered + res.c.resampled, 0);
    assert.ok(res.buf.p95 <= prof.p95, `buffer p95 ${res.buf.p95} ms`);
  });
}

test('400 ms stalls after warm-up (cellular: 70 ms ± 40 ms): the first is concealed and raises the target; the rest play through', () => {
  const r = rng(99);
  const stall = at => { const x = at % 20000; return at > 30000 && x < 400 ? at - x + 400 : 0; }; // every 20 s from 40 s
  const arr = arrivals(18000, { delay: () => 70 + 80 * r(), stall, linkMs: 0.4 });
  const after = [];
  const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence'), onQuantum: (p, f) => { if (f % 48000 === 0) after.push([f / 48000, p.stats()]); } });
  none(res);
  const unders = res.events.filter(e => e.type === 'underrun');
  assert.ok(unders.length <= 1, `${unders.length} underruns`);
  if (unders.length) assert.ok(unders[0].out < 48000 * 42, 'only at the first stall');
  const before = after.find(([s]) => s === 39)[1], later = after.find(([s]) => s === 60)[1];
  assert.ok(later.targetMs > before.targetMs + 250, `target ${before.targetMs} -> ${later.targetMs} ms`);
  assert.ok(res.st.concealedMs < 400, `concealed ${res.st.concealedMs} ms`);
});

test('lossless the link can\'t carry, then the step down to Opus: the overload\'s lateness is shed, nothing touched in sound after it', () => {
  // 2896-byte PCM packets on a 2 Mb/s link: each takes 11.6 ms for 10 ms of sound, so it falls behind; at 4 s the host
  // switches to Opus (~640 B, 2.6 ms each) and the backlog drains.
  const n = 3000, arr = new Float64Array(n);
  let last = 0;
  for (let k = 0; k < n; k++) { last = Math.max((k + 1) * 10 + 5, last + (k < 400 ? 11.6 : 2.6)); arr[k] = last * 48; }
  const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence'), codecOf: k => (k < 400 ? 1 : 0), warmMs: 15000 });
  none(res);
  assert.equal(res.st.resampledMs, 0, 'never resampled');
  assert.equal(res.st.skips, 0, 'never skipped: the backlog went in silence');
  const after = res.events.filter(e => e.type === 'underrun' && e.out > 48 * 6000);
  assert.deepEqual(after, [], 'no underrun once the backlog has drained');
  assert.ok(res.buf.p95 < 250, `buffer p95 ${res.buf.p95} ms from 15 s (it learned up to ${Math.round((arr[399] / 48) - 4000)} ms of lateness before the switch)`);
});

test('the network getting worse mid-sound waits for silence: no resampling (drift alone moves the resampler)', () => {
  const r = rng(11);
  // Lateness steps up 100 ms at 45.5 s, mid-sound: more than the floor can absorb (smaller steps only use up the
  // floor's headroom and need nothing), less than the reserve (no underrun).
  const arr = arrivals(6000, { delay: (k, sent) => 3 + 2 * r() + (sent > 45500 ? 100 : 0) });
  const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence'), warmMs: 0 });
  none(res);
  assert.equal(res.st.underruns, 0);
  assert.equal(res.st.resampledMs, 0);
  assert.equal(res.c.altered + res.c.resampled, 0, 'bit-exact throughout');
  assert.ok(res.st.insertedMs >= 20, `the reserve was rebuilt in the next silence (${res.st.insertedMs} ms added)`);
});

test('a switch from lossless to Opus joins seamlessly once the fresh decoder\'s lookahead is dropped', () => {
  // Opus's sound lags its packet by the 120-frame lookahead. The first Opus packet after lossless comes without it
  // (trim: 120, 360 frames): the sound must go on exactly where the lossless stopped, nothing repeated or missing.
  const run1 = trimmed => {
    const p = new Playout({ mode: 'priority' });
    const L = new Float32Array(128), R = new Float32Array(128);
    const out = [];
    let k = 0;
    for (let q = 0; q < 1080; q++) { // (stops before the last packet plays: the stream doesn't run dry)
      while (k < 300 && k * 480 <= q * 128 + 4800) { // arrives on time, ~100 ms ahead
        const lag = k >= 150 ? 120 : 0; // packets 150 on: Opus
        const cut = trimmed && k === 150 ? 120 : 0;
        const n = 480 - cut, left = new Float32Array(n), right = new Float32Array(n);
        for (let i = 0; i < n; i++) { const src = k * 480 - lag + cut + i; [left[i], right[i]] = [0.25 + (src % W) * S, 0.25]; }
        p.push({ seq: k + 1, codec: k >= 150 ? 0 : 1, left, right, trim: cut || undefined, arrival: Math.max(0, k * 480 - 4800) });
        k++;
      }
      p.render(L, R);
      for (let i = 0; i < 128; i++) if (L[i] !== 0) out.push(Math.round((L[i] - 0.25) * 8388608));
    }
    let repeats = 0, gaps = 0;
    for (let i = 1; i < out.length; i++) { const d = out[i] - out[i - 1]; if (d < 1) repeats += 1 - d; else if (d > 1) gaps += d - 1; }
    return { repeats, gaps, st: p.stats() };
  };
  const t = run1(true);
  assert.deepEqual([t.repeats, t.gaps], [0, 0], 'continuous across the switch');
  assert.equal(t.st.underruns, 0);
  const u = run1(false);
  assert.equal(u.repeats, 120, 'without dropping it, 2.5 ms would play twice');
});

// ------------------------------------------------------------------------------------------- backlogs

test('a backlog under 1 s in sound waits for silence and goes there; over 1 s it is skipped with a crossfade', () => {
  // The output clock stands still (a suspended context) while packets keep coming: the stream runs ahead.
  for (const [holdMs, skips] of [[500, 0], [2000, 1]]) {
    const r = rng(holdMs);
    const arr = arrivals(6000, { delay: () => 2 + 4 * r() });
    const t0 = 20500 * 48; // mid-sound (sound is 0-3 s of every 4 s)
    const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence'), holdOutput: f => f >= t0 && f < t0 + holdMs * 48, warmMs: 0 });
    assert.equal(res.c.nan, 0);
    assert.equal(res.st.skips, skips, `skips after ${holdMs} ms: ${JSON.stringify(res.events.filter(e => e.type === 'skip'))}`);
    if (!skips) {
      none(res);
      assert.equal(res.st.underruns, 0);
      assert.ok(res.st.droppedMs > holdMs * 0.8, `dropped ${res.st.droppedMs} ms of silence`);
    } else {
      assert.ok(res.st.skippedMs > 900 && res.st.skippedMs < holdMs, `skipped ${res.st.skippedMs} ms`);
      const between = res.c.altered + res.c.resampled; // a crossfade of two places decodes as neither of them
      assert.ok(between >= 96 && between < 600, `crossfaded over a few ms (${between} samples between the two places)`);
      assert.equal(res.c.repeatedSound, 0);
    }
    assert.ok(res.buf.p95 < 140, `then back near target: p95 ${res.buf.p95} ms`);
  }
});

// ------------------------------------------------------------------------------------------- underruns

test('an underrun is concealed with a fade (no NaN, no click) and raises the target', () => {
  const amp = 0.5, f = 1000, w = 2 * Math.PI * f / 48000;
  const sine = k => { const left = new Float32Array(480); for (let i = 0; i < 480; i++) left[i] = amp * Math.sin(w * (k * 480 + i)); return { left, right: left }; };
  // Steady, then a 300 ms stall in the middle of sound, after the start reserve has gone.
  const stall = at => (at > 45000 && at < 45300 ? 45300 : 0);
  const arr = arrivals(9000, { delay: () => 2, stall });
  let before = null;
  const res = run({ arr, samples: sine, onQuantum: (p, fr) => { if (fr === 44000 * 48) before = p.stats(); } });
  assert.equal(res.c.nan, 0, 'no NaN');
  assert.equal(res.st.underruns, 1);
  assert.ok(res.st.concealedMs > 100 && res.st.concealedMs < 300, `concealed ${res.st.concealedMs} ms (the 120 ms floor bridged the rest)`);
  const slew = amp * w;
  assert.ok(res.c.maxStep <= slew + amp * Math.PI / (2 * 193) + 1e-6, `no click: max step ${res.c.maxStep} vs the sine's own ${slew}`);
  assert.ok(res.st.targetMs > 300 && res.st.targetMs > before.targetMs + 200, `the target now covers a 300 ms stall: ${before.targetMs} -> ${res.st.targetMs} ms`);
  const e = res.events.find(x => x.type === 'conceal');
  assert.ok(e && e.frames > 0, 'the concealment is reported with its length');
});

test('start-up lateness (a keyframe flooding the link, then another big frame) is forgotten once the stream is steady', () => {
  const r = rng(31);
  // Packets of the first half second arrive ~300 ms late; at 4 s another 200 ms; then a quiet path.
  const delay = (k, sent) => 3 + 2 * r() + (sent < 500 ? 300 - sent * 0.4 : 0) + (sent > 4000 && sent < 4150 ? 200 : 0);
  const arr = arrivals(6000, { delay });
  const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence'), warmMs: 12000 });
  none(res);
  assert.deepEqual(res.events.filter(e => e.type === 'underrun' && e.out > 48000), [], 'no dropout after the first second');
  assert.ok(res.buf.p95 <= 150, `back near the floor once steady: p95 ${res.buf.p95} ms from 12 s (the start-up was ~300 ms late)`);
  assert.equal(res.c.altered + res.c.resampled, 0, 'bit-exact');
});

test('lateness that keeps coming is relearned at most once after the start-up seconds, then remembered: no dropouts after', () => {
  const r = rng(32);
  // 250 ms of lateness every 2.5 s, from the start and on.
  const stall = at => { const x = at % 2500; return x < 250 ? at - x + 250 : 0; };
  const arr = arrivals(4000, { delay: () => 3 + 2 * r(), stall });
  let at20 = null;
  const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence'), warmMs: 0, onQuantum: (p, f) => { if (f === 20000 * 48) at20 = p.stats(); } });
  none(res);
  // From the start it looks like start-up turbulence and may be forgotten once between two stalls (one concealed
  // dropout relearns it); after that it is remembered.
  const unders = res.events.filter(e => e.type === 'underrun' && e.out > 48000);
  assert.ok(unders.length <= 2, `${unders.length} dropouts after the first second`);
  assert.deepEqual(unders.filter(e => e.out > 48 * 15000), [], 'none after 15 s');
  assert.ok(at20.targetMs > 250, `the target covers it at 20 s: ${at20.targetMs} ms`);
});

test('the 120 ms floor bridges a 100 ms main-thread stall on a quiet path, mid-sound, long after the start reserve', () => {
  const r = rng(21);
  // Nothing reaches the worklet for 100 ms (a sheet opening, GC), then everything at once.
  const stall = at => (at > 61200 && at < 61300 ? 61300 : 0);
  const arr = arrivals(8000, { delay: () => 2 + 2 * r(), stall });
  const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence') });
  none(res);
  assert.equal(res.st.underruns, 0, 'no dropout');
  assert.equal(res.c.underrunFrames + res.c.altered + res.c.resampled, 0, 'bit-exact through it');
  assert.ok(res.buf.p95 <= 150, `buffer p95 ${res.buf.p95} ms`);
});

test('a stall in silence is no dropout: the silence just lasts longer', () => {
  const stall = at => (at > 43200 && at < 43700 ? 43700 : 0); // inside the 1 s silence at 43-44 s
  const arr = arrivals(8000, { delay: () => 2, stall });
  const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence') });
  none(res);
  assert.equal(res.st.underruns, 0);
  assert.equal(res.c.underrunFrames, 0);
  assert.equal(res.st.concealedMs, 0);
  assert.equal(res.c.altered, 0);
});

test('lost packets keep their place: faded out, silence, faded in; never a flush', () => {
  const r = rng(5);
  const arr = arrivals(3000, { delay: () => 2 + 4 * r() });
  const lost = new Set([2100, 2101, 2102]); // in sound, at 21 s
  const p = new Playout({ mode: 'priority' });
  const L = new Float32Array(128), Rr = new Float32Array(128);
  let k = 0, frames = 0, maxStep = 0, last = 0, nan = 0;
  while (frames < arr[2999] + 4800) {
    while (k < 3000 && arr[k] <= frames) {
      if (!lost.has(k)) {
        const left = new Float32Array(480);
        for (let i = 0; i < 480; i++) left[i] = 0.5 * Math.sin(2 * Math.PI * 500 * (k * 480 + i) / 48000);
        p.push({ seq: k + 1, codec: 1, left, right: left });
      }
      k++;
    }
    p.render(L, Rr);
    for (const v of L) { if (v !== v) nan++; maxStep = Math.max(maxStep, Math.abs(v - last)); last = v; }
    frames += 128;
  }
  const st = p.stats();
  assert.equal(nan, 0);
  assert.equal(st.lost, 3);
  assert.equal(st.underruns, 0, 'the timeline kept its place: nothing ran dry');
  assert.ok(st.concealedMs >= 8 && st.concealedMs < 45, `concealed ${st.concealedMs} ms (30 ms lost, some of it dropped as silence, + fades)`);
  assert.ok(maxStep < 0.5 * 2 * Math.PI * 500 / 48000 + 0.01, `no click: ${maxStep}`);
});

// ------------------------------------------------------------------------------------------- standard

const TONE = 0.02; // radians a frame
/**
 * Plays a tone through standard mode for `sec` seconds. Packet k is made at 10k ms and arrives `delay(ms)` after its
 * end (in order); `what(k)` says 'sound', 'silence', 'lost' or 'none' (nothing captured: seq stands still and timeUs goes on).
 */
function standard({ sec, delay = () => 20, what = () => 'sound', at = null }) {
  const p = new Playout({ mode: 'standard' });
  const x = new Float32Array(480), a = new Float32Array(128), b = new Float32Array(128);
  const out = new Float32Array(sec * 48000), holes = [];
  let k = 0, seq = 1, last = 0, prev = 0, step = 0, hole = 0;
  for (let f = 0; f + 128 <= out.length; f += 128) {
    for (;;) {
      const t = Math.max(last, k * 10 + 10 + delay(k * 10));
      if (t * 48 > f) break;
      last = t;
      const kind = what(k), timeUs = 5e6 + k * 10000;
      if (kind === 'sound') for (let i = 0; i < 480; i++) x[i] = 0.5 * Math.sin((k * 480 + i) * TONE);
      if (kind === 'sound') p.push({ seq, timeUs, codec: 0, left: x, right: x });
      if (kind === 'silence') p.push({ seq, timeUs, codec: 2, frames: 480 });
      if (kind !== 'none') seq++;
      k++;
    }
    p.render(a, b);
    assert.deepEqual(a, b);
    out.set(a, f);
    for (const v of a) { step = Math.max(step, Math.abs(v - prev)); prev = v; }
    // Holes in the sound, after its start.
    if (a.every(v => v === 0)) hole += 128;
    else { if (hole && f > hole + 128) holes.push({ at: (f - hole) / 48, ms: hole / 48 }); hole = 0; }
    at?.(p, f / 48);
  }
  return { p, out, holes, step, st: p.stats() };
}
const NO_CLICK = 0.5 * TONE + 0.5 / 144 + 0.002; // the tone's own steepest step, and a fade's

test('standard: packets on time play sample for sample, 60 ms buffered', () => {
  const { out, st, holes } = standard({ sec: 10 });
  const first = out.findIndex(v => v !== 0) - 1; // (the tone starts at 0)
  assert.ok(first / 48 >= 60 && first / 48 <= 85, `starts at ${first / 48} ms`);
  for (let i = 144; first + i < out.length; i++) { // (after the fade-in: unmuting joins in the middle of sound)
    if (out[first + i] !== Math.fround(0.5 * Math.sin(i * TONE))) assert.fail(`sample ${i}`);
  }
  assert.equal(holes.length, 0);
  assert.equal(st.underruns, 0);
});

test('standard: stalls as long as one that cut the sound don\'t cut it again, and nothing clicks', () => {
  const stalled = t => (t % 3000 >= 2000 ? Math.max(20, 2150 - t % 3000) : 20); // 150 ms, every 3 s
  const { holes, st, step } = standard({ sec: 60, delay: stalled });
  assert.equal(st.underruns, 1, `cut ${st.underruns} times`);
  assert.ok(holes.length <= 1);
  assert.ok(step <= NO_CLICK, `no click: ${step}`);
});

test('standard: after half a minute without a cut the delay comes down again', () => {
  const seen = [];
  const { st } = standard({
    sec: 150, delay: t => (t >= 5000 && t < 5200 ? Math.max(20, 5200 - t) : 20),
    at: (p, ms) => { if (ms % 1000 < 2.6) seen.push([ms, p.starget / 48]); },
  });
  const target = ms => seen.find(([t]) => t >= ms)[1];
  assert.equal(st.underruns, 1);
  assert.ok(target(10000) > 150 && target(10000) <= 250, `raised: ${target(10000)}`);
  assert.equal(target(30000), target(10000));
  assert.ok(target(100000) < target(30000) - 55, `coming down: ${target(100000)}`);
  assert.ok(target(149000) >= 60);
});

test('standard: a few lost packets silence only themselves', () => {
  const { holes, st, step, out } = standard({ sec: 6, what: k => (k >= 300 && k < 303 ? 'lost' : 'sound') });
  assert.equal(st.underruns, 0);
  assert.equal(st.flushes, 0);
  assert.equal(holes.length, 1);
  assert.ok(holes[0].ms <= 30, `${holes[0].ms} ms`);
  assert.ok(step <= NO_CLICK, `no click: ${step}`);
  const first = out.findIndex(v => v !== 0) - 1, i = 5 * 48000; // everything after it is where it was
  assert.equal(out[first + i], Math.fround(0.5 * Math.sin(i * TONE)));
});

test('standard: packets the computer let go keep their place, however much of the hole has passed', () => {
  // 160 ms of them: the buffer runs dry, and what comes next is on time.
  const { p, holes, st, step } = standard({ sec: 6, what: k => (k >= 300 && k < 316 ? 'lost' : 'sound') });
  assert.equal(holes.length, 1);
  assert.ok(Math.abs(holes[0].ms - 160) <= 6, `a hole of ${holes[0].ms} ms`);
  assert.ok(st.bufferedMs <= 75, `no further behind than before: ${st.bufferedMs}`);
  assert.equal(p.starget, 60 * 48);
  assert.ok(step <= NO_CLICK, `no click: ${step}`);
});

test('standard: sound with short silences between plays on, however full the buffer', () => {
  // 40 ms of sound, 210 ms of silence, of which the Mac sends 200: with a 250 ms target, starting afresh at each hole
  // never got to playing at all.
  const { st, out } = standard({
    sec: 20, delay: t => (t >= 2000 && t < 2230 ? Math.max(20, 2250 - t) : 20),
    what: k => (k < 300 || k % 25 < 4 ? 'sound' : k % 25 < 24 ? 'silence' : 'lost'),
  });
  assert.equal(st.targetMs, 250);
  let heard = 0;
  for (let i = 4 * 48000; i < 19 * 48000; i++) if (out[i]) heard++;
  assert.ok(Math.abs(heard / 48 - 15 * 160) < 60, `${heard / 48} ms heard of ${15 * 160}`);
  assert.equal(st.underruns, 1);
});

test('standard: short pauses of the computer\'s sound (Windows) are played, and leave the buffer as it was', () => {
  for (const ms of [20, 50, 120, 300]) {
    const { st, holes, step } = standard({ sec: 20, what: k => (k % 100 >= 100 - ms / 10 ? 'none' : 'sound') });
    assert.equal(st.underruns, 0, `${ms} ms: ${st.underruns} dropouts`);
    assert.equal(st.targetMs, 60);
    assert.ok(holes.length >= 18 && holes.every(h => Math.abs(h.ms - ms) < 12), `${ms} ms: ${JSON.stringify(holes.slice(0, 3))}`);
    assert.ok(step <= NO_CLICK, `${ms} ms: no click: ${step}`);
  }
});

test('standard: a computer whose clock is slow costs a hole now and then, not a stutter', () => {
  // 0.29 s behind in the end: an hour at 80 ppm (here in 12 minutes).
  const r = rng(3), late = new Map();
  const { st, p } = standard({ sec: 720, delay: t => { if (!late.has(t)) late.set(t, 20 + 15 * r()); return late.get(t) + t * 400e-6; } });
  assert.ok(st.underruns >= 2 && st.underruns <= 9, `dry ${st.underruns} times`);
  assert.ok(p.starget <= 70 * 48, `the delay doesn't creep up: ${p.starget / 48}`);
});

test('standard: whatever the network and the computer do, no click, nothing but numbers, and the buffer stays in bounds', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const r = rng(seed), p = new Playout({ mode: 'standard' }), q = [];
    const jitter = 40 * r() ** 2, stalls = 0.004 * r(), losses = 0.01 * r(), pauses = 0.01 * r();
    let seq = seed % 3 ? 1 : 0xffffff00, idle = 0, last = 0, held = 0, prev = 0, step = 0, hold = 0;
    for (let t = 0; t < 30000; t += 10) {
      if (r() < stalls) held = Math.max(held, t + 20 + 1500 * r() ** 3);
      if (r() < pauses) { const ms = 10 * Math.floor(2 + 60 * r() ** 2); t += ms; idle += ms; } // (the sound goes on where it stopped)
      if (r() < losses) { const n = Math.floor(1 + 50 * r() ** 3); seq += n; t += n * 10; }
      if (r() < 0.0002) seq = 5; // the computer's sound starts again
      last = Math.max(t + 30 + jitter * r(), held + 30, last + 0.3);
      q.push({ at: last, t, tone: (t - idle) * 48, seq: seq++ >>> 0 });
    }
    const x = new Float32Array(480), a = new Float32Array(128);
    for (let f = 0, k = 0; f < 29 * 48000; f += 128) {
      for (; k < q.length && q[k].at <= f / 48; k++) {
        for (let i = 0; i < 480; i++) x[i] = 0.5 * Math.sin((q[k].tone + i) * TONE);
        p.push({ seq: q[k].seq, timeUs: 5e6 + q[k].t * 1000, codec: 0, left: x, right: x });
      }
      if (r() < 0.0001) hold = Math.floor(r() * 1000); // the output stands still
      if (hold && hold--) continue;
      if (r() < 0.0001) p.flush();
      p.render(a);
      for (const v of a) { step = Math.max(step, Math.abs(v - prev)); prev = v; }
      assert.ok(p.bufferedFrames >= 0 && p.bufferedFrames < 1.4 * 48000, `seed ${seed}: ${p.bufferedFrames}`);
    }
    assert.ok(step <= NO_CLICK, `seed ${seed}: ${step}`); // (NaN too)
  }
  const p = new Playout({ mode: 'standard' }), a = new Float32Array(128), odd = new Float32Array(480).fill(0.1);
  odd[7] = NaN; odd[300] = Infinity;
  for (let k = 0; k < 12; k++) p.push({ seq: k + 1, timeUs: k * 10000, codec: 0, left: odd, right: odd });
  for (let k = 0; k < 40; k++) { p.render(a); assert.ok(a.every(Number.isFinite)); }
});

test('standard: the computer\'s silence and its pauses don\'t count as late', () => {
  // The Mac skips seqs in silence; Windows captures nothing while no app plays, and its seq stands still.
  for (const kind of ['lost', 'none', 'silence']) {
    const { p, step, st } = standard({ sec: 30, what: k => (k % 300 >= 200 ? kind : 'sound') });
    assert.equal(p.starget, 60 * 48, `${kind}: ${p.starget / 48}`);
    if (kind !== 'silence') assert.ok(step <= NO_CLICK, `${kind}: no click: ${step}`); // (there the tone itself stops dead)
    assert.ok(st.bufferedMs <= 110, `${kind}: ${st.bufferedMs}`);
  }
});

test('standard: a burst far over the target is skipped without a click', () => {
  for (const [ms, skips] of [[800, 1], [2500, 3]]) { // (all at once: more than a second over goes at once, the buffer holds two)
    const { st, step } = standard({ sec: 20, delay: t => (t >= 5000 && t < 5000 + ms ? Math.max(20, 5000 + ms - t) : 20) });
    assert.ok(st.droppedMs > 100, `${st.droppedMs}`);
    assert.ok(st.skips >= 1 && st.skips <= skips, `${ms} ms: ${st.skips} skips`);
    assert.ok(st.bufferedMs <= 370, `${st.bufferedMs}`);
    assert.ok(step <= NO_CLICK, `no click: ${step}`);
  }
});

test('standard: host times that jitter put no silence into the sound', () => {
  // A sound device without times of its own is stamped on arrival: a busy moment looks like 20-40 ms went by.
  const r = rng(11), p = new Playout({ mode: 'standard' }), x = new Float32Array(480), a = new Float32Array(128);
  let k = 0, i = 0;
  for (let f = 0; f < 30 * 48000; f += 128) {
    while ((k * 10 + 30) * 48 <= f) {
      for (let j = 0; j < 480; j++) x[j] = 0.5 * Math.sin((k * 480 + j) * TONE);
      p.push({ seq: k + 1, timeUs: 5e6 + k * 10000 + (r() < 0.05 ? 20000 + 20000 * r() : 0), codec: 0, left: x, right: x });
      k++;
    }
    p.render(a);
    for (const v of a) {
      if (!i && !v) continue; // not started yet (the tone starts at 0)
      i++;
      if (i > 200 && v !== Math.fround(0.5 * Math.sin(i * TONE))) assert.fail(`sample ${i} at ${f / 48} ms: ${v}`);
    }
  }
  assert.ok(i > 29 * 48000);
  assert.equal(p.stats().underruns, 0);
});

test('standard: a sound shorter than the buffer plays', () => {
  // 30 ms, and then nothing for a second (Windows).
  const { out, step } = standard({ sec: 8, what: k => (k % 100 < 3 ? 'sound' : 'none') });
  let heard = 0;
  for (const v of out) if (v) heard++;
  assert.ok(heard >= 7 * 1440, `${heard / 48} ms heard`);
  assert.ok(step <= NO_CLICK, `no click: ${step}`);
});

test('standard: PCM without a seq plays too, and flush() empties the buffer', () => {
  const p = new Playout({ mode: 'standard' }), a = new Float32Array(128), x = new Float32Array(480).fill(0.25);
  for (let k = 0; k < 6; k++) p.push({ left: x, right: x });
  p.render(a);
  p.render(a);
  assert.ok(a[0] < 0.25 && a[127] === 0.25);
  p.flush();
  p.render(a); // what played last dies away ...
  assert.ok(a[0] > 0.24 && a[127] < 0.05);
  p.render(a);
  p.render(a);
  assert.ok(a.every(v => v === 0)); // ... and nothing follows
  for (let k = 0; k < 6; k++) p.push({ left: x, right: x });
  p.render(a);
  assert.ok(a[0] < 0.01 && a[127] > 0.2);
});

// ------------------------------------------------------------------------------------------- watch streams

test('a watch stream jumps back to live after a stall in sound, then keeps its usual delay (not the stall\'s)', () => {
  const r = rng(7);
  const stall = at => (at > 40000 && at < 40900 ? 40900 : 0); // one 900 ms stall at 40 s
  const arr = arrivals(9000, { delay: () => 40 + 40 * r(), stall, linkMs: 0.4 });
  const seen = [];
  const res = run({ arr, kind: () => 'sound', opts: { ...WATCH_LIMITS }, warmMs: 0,
    onQuantum: (p, f) => { if (f % 4800 === 0) seen.push([f / 48, p.stats(), p.clock()]); } });
  assert.equal(res.c.nan, 0);
  assert.ok(res.st.skips >= 1, `the stall's backlog was skipped (${res.st.skips} skips, ${res.st.skippedMs} ms)`);
  const at = ms => seen.find(([t]) => t >= ms);
  const before = at(39000)[1], after = at(50000)[1], later = at(85000)[1];
  assert.ok(after.targetMs < before.targetMs + 60, `the stall didn't raise the delay: ${before.targetMs} -> ${after.targetMs} ms`);
  assert.ok(later.targetMs < before.targetMs + 60, `nor later: ${later.targetMs} ms`);
  assert.ok(Math.max(...seen.map(([t, s]) => (t > 45000 ? s.bufferedMs : 0))) <= 500, 'never more than 500 ms behind once caught up');
  // The clock: the host moment of what plays next, moving with the output while it plays.
  const [t1, , c1] = at(60000), [t2, , c2] = at(61000);
  assert.ok(c1.playing && c2.playing);
  assert.ok(Math.abs((c2.hostUs - c1.hostUs) / 1000 - (t2 - t1)) < 30, `the clock moves with the output: ${(c2.hostUs - c1.hostUs) / 1000} ms in ${t2 - t1} ms`);
});

test('a stall costs one hole and one skip, however fast its backlog comes; then the sound is where it was', () => {
  for (const [opts, stallMs, behind] of [[WATCH_LIMITS, 900, 200], [WATCH_LIMITS, 2500, 200], [{}, 2500, 1500]]) {
    for (const linkMs of [0.4, 1.2, 3, 6]) {
      const r = rng(7), stall = at => (at > 40000 && at < 40000 + stallMs ? 40000 + stallMs : 0);
      const arr = arrivals(5000, { delay: () => 40 + 20 * r(), stall, linkMs });
      let last = null;
      const res = run({ arr, kind: () => 'sound', opts, warmMs: 0, onQuantum: (p, f) => { last = [p.stats(), f, p.clock()]; } });
      const [st, f, clock] = last, late = f / 48 - clock.hostUs / 1000, what = `${stallMs} ms at ${linkMs} ms a packet (${JSON.stringify(opts)})`;
      assert.equal(st.underruns, 1, `${what}: dry ${st.underruns} times`);
      assert.equal(st.skips, 1, `${what}: ${st.skips} skips`);
      assert.ok(late < behind, `${what}: ${late} ms behind`);
      assert.equal(res.c.nan, 0);
    }
  }
});

test('a watch stream whose packets are all late from some moment on is timed afresh, and still jumps back to live', () => {
  // Back after 10 s without a connection: the computer's sound had stopped, and its numbers go on where they were.
  const r = rng(5), away = k => (k >= 3000 ? 10000 : 0);
  const arr = arrivals(8000, { delay: k => 40 + 20 * r() + away(k) + (k >= 6000 && k < 6200 ? (6200 - k) * 10 : 0), linkMs: 1.2 });
  let last = null;
  const res = run({ arr, opts: WATCH_LIMITS, warmMs: 0, onQuantum: (p, f) => { last = [p.stats(), f / 48 - 10000 - p.clock()?.hostUs / 1000]; } });
  const [st, behind] = last;
  assert.ok(behind < 250, `${behind} ms behind`);
  assert.equal(st.underruns, 2, 'the connection, and the stall');
  assert.equal(st.skips, 1);
  assert.equal(res.c.nan, 0);
});

test('a watch stream never lets its target pass 500 ms, and takes its picture\'s extra delay in silence', () => {
  const r = rng(11);
  const arr = arrivals(6000, { delay: () => 30 + 300 * r() * r() }); // a path with a long jitter tail
  const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence'), opts: { ...WATCH_LIMITS }, warmMs: 20000,
    onQuantum: (p, f) => { if (f === 30000 * 48) p.setExtra(150); } });
  none(res);
  assert.ok(res.buf.max <= 510, `buffered at most ${res.buf.max} ms (the cap, and at most a packet arriving)`);
  assert.equal(res.st.extraMs, 150);
  assert.ok(res.st.maxDelayMs === 500);
});

test('catchUp() skips to the target at once, in sound (control given back: live)', () => {
  const r = rng(3);
  const arr = arrivals(3000, { delay: () => 20 + 10 * r() });
  let before = null, after = null;
  const res = run({ arr, kind: k => (music(k) ? 'sound' : 'silence'), opts: { ...WATCH_LIMITS }, warmMs: 0,
    onQuantum: (p, f) => {
      if (f === 5000 * 48) p.setExtra(250);         // the picture needs more: taken in the next silence (7-8 s)
      if (f === 10496 * 48) {                         // mid-sound (8-11 s): control given back, live again at once
        before = p.stats();
        p.setExtra(0); p.setLimits(null); p.catchUp();
      }
      if (f === 10752 * 48) after = p.stats();
    } });
  assert.equal(res.c.nan, 0);
  assert.ok(before.bufferedMs > 300, `the extra delay was taken in silence: ${before.bufferedMs} ms buffered`);
  assert.equal(after.skips, before.skips + 1, 'one crossfaded skip, right away');
  assert.ok(after.skippedMs - before.skippedMs > 150, `skipped ${after.skippedMs - before.skippedMs} ms`);
  assert.ok(after.bufferedMs < 200, `then about the live target: ${after.bufferedMs} ms`);
  assert.equal(after.maxDelayMs, 0, 'the live stream\'s limits');
});
