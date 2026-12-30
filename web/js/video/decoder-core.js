// WebCodecs H.264 decode + present. Runs inside the video worker, or on the main thread as a fallback.
//
// Rules learned the hard way by other web streamers (Selkies, moonlight-web-stream, KasmVNC):
//  * after configure()/reset(), the first chunk must be a keyframe; drop deltas until one arrives;
//  * always close() VideoFrames, keep only the newest (hardware pools are ~16 frames and stall silently);
//  * a decoder can accept a config yet never output (old iOS / some GPUs): watchdog -> prefer-software;
//  * Chrome reclaims idle decoders in background tabs (QuotaExceededError): recreate + ask for an IDR;
//  * if decode falls behind, reset and resync on a fresh keyframe instead of building latency.
//
// A watch stream (docs/PROTOCOL.md section 7, setWatch) is played on the watch clock instead of at once: chunks wait
// as they came (encoded, cheap) and are decoded just before their moment, because decoded frames can't be held for
// long (the decoder's pool). Then the newest picture that's due is shown; older ones that were due too are closed.
import { WatchClock } from '../watch-clock.js';

/** Absolute milliseconds: the same clock in the page and its workers (what frames' `at` is). */
const abs = () => performance.timeOrigin + performance.now();

/**
 * The decoder's 'config' message from the host's `video-config` (its `description` is base64). optimizeForLatency is
 * honoured by Chromium; on WebKit it caused smearing on iOS 27 (reported), and the host's SPS already declares zero
 * reordering, which is what really removes buffering.
 */
export function configMessage(cfg, optimizeForLatency) {
  const desc = Uint8Array.from(atob(cfg.description), c => c.charCodeAt(0));
  return {
    type: 'config', epoch: cfg.epoch, codec: cfg.codec, description: desc.buffer,
    width: cfg.width, height: cfg.height, optimizeForLatency,
  };
}

export class DecoderCore {
  /**
   * @param {object} sink   { kind: 'canvas', canvas } | { kind: 'vtg', writer }
   * @param {function} post  (msg) => void   status/stat messages back to the presenter
   */
  constructor(sink, post) {
    this.sink = sink;
    this.post = post;
    this.decoder = null;
    this.config = null;
    this.epoch = -1;
    this.needKey = true;
    this.hwPref = 'no-preference';
    this.inFlight = new Map();      // timestamp -> {t0, frameId}
    this.lastOutputAt = 0;
    this.lastChunkAt = 0;
    this.chunksSinceOutput = 0;
    // (Not 0: a worker's clock starts when the worker does, and its first request would look like a repeat.)
    this.keyRequestAt = -Infinity;
    this.ctx = null;
    this.stats = { decoded: 0, dropped: 0, skipped: 0, decodeMsSum: 0, errors: 0 };
    this.statsTimer = setInterval(() => this.flushStats(), 500);
    this.watch = null;   // the watch stream's clock (setWatch)
    this.pending = [];   // watch: chunks waiting for their time to be decoded
    this.ready = [];     // watch: decoded frames waiting for their moment
    this.pumpTimer = 0;
    this.watchSaidAt = 0;
  }

  /** A watch stream (true) or the live one (false: everything waiting is decoded now; the newest picture shows). */
  setWatch(on) {
    if (!!on === !!this.watch) return;
    if (on) {
      this.watch = new WatchClock();
      return;
    }
    clearTimeout(this.pumpTimer);
    this.pumpTimer = 0;
    this.watch = null;
    const ready = this.ready.splice(0), last = ready.pop();
    for (const f of ready) f.close();
    if (last) this._show(last);
    for (const m of this.pending.splice(0)) this._feed(m);
    this.post({ type: 'watch', on: false });
  }

  /** The sound's clock (watch-clock.js setAudio): what the speaker plays now. Null: no sound. */
  setAudioClock(clock) {
    if (!this.watch) return;
    this.watch.setAudio(clock);
    this._pump();
  }

  configure(cfg) {
    // cfg: { epoch, codec, description(ArrayBuffer), width, height, optimizeForLatency }
    this.config = cfg;
    this.epoch = cfg.epoch;
    if (this.watch) this.watch.startedAt = null; // a new stream's first seconds (a whole picture) don't count
    this.hwPref = cfg.hardwareAcceleration || this.hwPref;
    if (this.sink.kind === 'canvas') {
      const c = this.sink.canvas;
      if (c.width !== cfg.width || c.height !== cfg.height) { c.width = cfg.width; c.height = cfg.height; }
      if (!this.ctx) this.ctx = c.getContext('2d', { alpha: false, desynchronized: true });
    }
    // The host's keyframe is already on its way: a new config always comes right before one. Asking for another
    // cost a second whole picture at every reconnect, resolution change and display switch.
    this._createDecoder(false);
  }

  /** A fresh decoder, waiting for a keyframe; `askForKey` when one isn't coming anyway (recovering mid-stream). */
  _createDecoder(askForKey = true) {
    if (this.decoder && this.decoder.state !== 'closed') {
      try { this.decoder.close(); } catch { }
    }
    this.inFlight.clear();
    for (const f of this.ready.splice(0)) f.close();
    this.needKey = true;
    const cfg = this.config;
    const dc = {
      codec: cfg.codec,
      description: cfg.description,
      codedWidth: cfg.width,
      codedHeight: cfg.height,
      hardwareAcceleration: this.hwPref,
      optimizeForLatency: cfg.optimizeForLatency !== false,
    };
    const decoder = new VideoDecoder({
      output: frame => { if (this.decoder === decoder) this._output(frame); else frame.close(); },
      error: e => { if (this.decoder === decoder) this._error(e); },
    });
    this.decoder = decoder;
    try {
      this.decoder.configure(dc);
    } catch (e) {
      this._error(e);
      return;
    }
    this.lastOutputAt = performance.now();
    this.chunksSinceOutput = 0;
    if (askForKey) this._requestKey('reset');
  }

  decode(m) {
    // m: { epoch, frameId, key, refine, at (arrival, absolute ms), data(ArrayBuffer), ts (capture, host µs) }
    if (!this.decoder || this.decoder.state !== 'configured' || m.epoch !== this.epoch) return;
    if (this.watch) {
      this.watch.arrival(m.ts, m.at ?? abs(), !!m.refine);
      this.pending.push(m);
      this._pump();
      return;
    }
    this._feed(m);
  }

  _feed(m) {
    if (!this.decoder || this.decoder.state !== 'configured' || m.epoch !== this.epoch) return;
    if (this.needKey && !m.key) {
      this.stats.dropped++;
      this._requestKey('waiting-for-key');
      return;
    }
    // Backlog: the decoder can't keep up — resync rather than lag behind.
    if (this.decoder.decodeQueueSize > 8) {
      this.post({ type: 'log', level: 'warn', msg: `decoder backlog ${this.decoder.decodeQueueSize}; resyncing` });
      this._createDecoder();
      return;
    }
    this.needKey = false;
    const now = performance.now();
    this.lastChunkAt = now;
    this.chunksSinceOutput++;
    this.inFlight.set(m.ts, { t0: now, frameId: m.frameId });
    try {
      this.decoder.decode(new EncodedVideoChunk({ type: m.key ? 'key' : 'delta', timestamp: m.ts, data: m.data }));
    } catch (e) {
      this._error(e);
      return;
    }
    // Watchdog: config accepted but nothing ever comes out.
    if (this.chunksSinceOutput > 30 && now - this.lastOutputAt > 2000) {
      // (In software too: left alone, the picture would stand still until the next connection.)
      this.post({ type: 'log', level: 'warn', msg: 'decoder produced no output; retrying with software decoding' });
      this.hwPref = 'prefer-software';
      this._createDecoder();
    }
  }

  _output(frame) {
    const now = performance.now();
    this.lastOutputAt = now;
    this.chunksSinceOutput = 0;
    const meta = this.inFlight.get(frame.timestamp);
    this.inFlight.delete(frame.timestamp);
    if (this.inFlight.size > 32) this.inFlight.clear();
    if (meta) { this.stats.decodeMsSum += now - meta.t0; this.watch?.decoded(now - meta.t0); }
    this.stats.decoded++;
    this.post({ type: 'decoded', frameId: meta?.frameId, decodeMs: meta ? now - meta.t0 : 0, w: frame.displayWidth, h: frame.displayHeight });
    if (this.watch) {
      this.ready.push(frame);
      this._pump();
      return;
    }
    this._show(frame);
  }

  /**
   * The watch stream's heartbeat: decodes what's due soon (a frame needs the clock's lead to be decoded and on
   * screen; late ones go at once, a few at a time so the decoder's queue stays short), shows the newest picture that's
   * due, and comes back for the next.
   */
  _pump() {
    clearTimeout(this.pumpTimer);
    this.pumpTimer = 0;
    const w = this.watch;
    if (!w) return;
    const now = abs();
    w.tick(now);
    const lead = w.leadMs;
    const room = () => (this.decoder?.decodeQueueSize ?? 0) < 6;
    while (this.pending.length && room()) {
      const m = this.pending[0];
      if (w.dueAt(m.ts, now) - lead > now && this.pending.length < 120) break;
      this.pending.shift();
      this._feed(m);
    }
    let show = -1;
    for (let i = 0; i < this.ready.length; i++) if (w.dueAt(this.ready[i].timestamp, now) <= now + 2) show = i;
    if (show >= 0) {
      const due = this.ready.splice(0, show + 1), f = due.pop();
      for (const old of due) { old.close(); this.stats.skipped++; }
      this._show(f);
    }
    // The decoder's pool is small: rather than hold more, the oldest goes on screen early.
    while (this.ready.length > 3) this._show(this.ready.shift());
    let next = Infinity;
    if (this.pending.length) next = room() ? w.dueAt(this.pending[0].ts, now) - lead : now + 4;
    if (this.ready.length) next = Math.min(next, w.dueAt(this.ready[0].timestamp, now));
    if (next < Infinity) this.pumpTimer = setTimeout(() => this._pump(), Math.max(1, Math.min(250, next - now)));
    else this.pumpTimer = setTimeout(() => this._pump(), 250); // (the clock's own easing and its numbers)
    if (now - this.watchSaidAt >= 250) {
      this.watchSaidAt = now;
      this.post({ type: 'watch', on: true, offsetMs: w.offsetMs(now), shownUs: this.shownUs, shownAt: this.shownAt, ...w.stats(now) });
    }
  }

  /** On screen now. */
  _show(frame) {
    if (this.watch) { this.shownUs = frame.timestamp; this.shownAt = abs(); } // (the watch stream's numbers)
    if (this.sink.kind === 'vtg') {
      const w = this.sink.writer;
      if (w.desiredSize !== null && w.desiredSize <= 0) {
        frame.close();
        this.stats.dropped++;
        return;
      }
      w.write(frame).catch(() => { try { frame.close(); } catch { } });
      return;
    }
    // Canvas: draw immediately; the compositor shows it at the next vsync.
    try {
      const c = this.sink.canvas;
      this.ctx.drawImage(frame, 0, 0, c.width, c.height);
    } finally {
      frame.close();
    }
  }

  _error(e) {
    this.stats.errors++;
    const name = e?.name || '';
    this.post({ type: 'log', level: 'error', msg: `decoder error: ${name} ${e?.message || e}` });
    // QuotaExceededError = reclaimed by the browser: just recreate. Real errors one after another: try software. (One
    // now and then, say each time another app was in front, isn't a decoder that can't.)
    if (name !== 'QuotaExceededError') {
      const now = performance.now();
      this.errorsAt = [...(this.errorsAt || []).filter(t => now - t < 20_000), now];
      if (this.errorsAt.length > 3) this.hwPref = 'prefer-software';
    }
    // Recreate on the next tick so we're not inside the decoder's error callback.
    clearTimeout(this.retryTimer);
    const decoder = this.decoder;
    this.retryTimer = setTimeout(() => {
      if (this.config && this.decoder === decoder) this._createDecoder();
    }, 100);
  }

  _requestKey(reason) {
    const now = performance.now();
    if (now - this.keyRequestAt < 400) return;
    this.keyRequestAt = now;
    this.post({ type: 'need-keyframe', reason });
  }

  flushStats() {
    const s = this.stats;
    this.post({
      type: 'stats', decoded: s.decoded, dropped: s.dropped, skipped: s.skipped, errors: s.errors,
      decodeMs: s.decoded ? s.decodeMsSum / s.decoded : 0, queue: this.decoder?.decodeQueueSize || 0, hw: this.hwPref,
    });
    this.stats = { decoded: 0, dropped: 0, skipped: 0, decodeMsSum: 0, errors: s.errors };
  }

  close() {
    clearInterval(this.statsTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.pumpTimer);
    this.watch = null;
    this.pending = [];
    for (const f of this.ready.splice(0)) f.close();
    this.config = null;
    this.inFlight.clear();
    try { this.decoder?.close(); } catch { }
    this.decoder = null;
  }
}
