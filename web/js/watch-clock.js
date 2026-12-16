// One clock for a watch stream (docs/PROTOCOL.md section 7): picture, sound and cursor each play at their capture
// time on the host's clock plus one delay, like a stream in a voice call: in sync, near live, nothing skipped while
// the delay covers it, and a jump back to live after a stall it doesn't.
//
// Pure: no timers and no DOM. Times come in as arguments, in absolute milliseconds (performance.timeOrigin +
// performance.now(), the same in the page and its workers), so the video worker, the page and Node's tests all run
// exactly this. Capture times are the host's microseconds.
//
// Without sound, the delay comes from the video frames' arrivals, as WebRTC's playout does it:
//   - A frame's lateness is how much later it arrived than the fastest frame (its arrival less its capture time),
//     the fastest being remembered with a slow rise (so a clock that drifts, or a path that got slower, is followed).
//   - The delay covers the lateness seen plus the time to decode (the slowest 5% of recent decodes) and one screen
//     refresh, 120 ms at least and 500 ms at most. A late frame raises it at once; it eases back (5 ms a second)
//     only after a calm minute, down to what the last minute's lateness needs (the 95th percentile of its
//     half-second peaks).
//   - Lateness more than 300 ms past the delay isn't waited for: that's a stall, and the stream jumps to live (late
//     frames are decoded but only the newest one due is shown), keeping the delay as it was. The burst that follows
//     a stall (everything held up arrives at once) teaches nothing about the path either: lateness within a second
//     of the last stalled frame doesn't move the delay.
//   - Sharpening passes (the still screen sent again, sharper) don't count: being late changes nothing on a still
//     screen. Nor do the first 3 s of a stream (its first picture is a whole one, and floods the link).
//   - A computer whose clock starts again (a reconnect to a Windows computer, where each session has its own clock;
//     the computer restarted) starts this clock again too: what it learned was about the other one.
// With sound on, the sound's playout is the clock (audio/playout.js knows which host moment the speaker plays):
// the picture follows it. A frame that arrives too late for it asks the sound for more delay (`extraMs`), which the
// sound takes in its next silence, never inside sound.

export const WATCH_DEFAULTS = Object.freeze({
  minMs: 120,          // never closer to live than this (the floor audio priority already keeps)
  maxMs: 500,          // never further behind
  jumpMs: 300,         // lateness this far past the delay isn't waited for: jump to live
  riseMsPerS: 1,       // the fastest arrival is forgotten this fast (clock drift is ~0.1 ms/s)
  windowMs: 500,       // lateness peaks per this long ...
  windows: 120,        // ... over the last minute ...
  percentile: 0.95,    // ... of which the delay covers this share, once it eases back
  decodeSamples: 64,   // decode times remembered
  decodeMarginMs: 10,  // on top of the slowest decodes ...
  refreshMs: 17,       // ... and one screen refresh
  calmMs: 60000,       // the delay eases back after this long without a late frame ...
  easeMsPerS: 5,       // ... this fast
  startupMs: 3000,     // a stream's first seconds don't count
  audioStaleMs: 600,   // a sound clock not heard from for this long no longer leads (a suspended context)
  audioHoldMs: 1000,   // the sound waiting for packets holds the picture this long at most
  recoverMs: 1000,     // after a stalled frame, lateness this long doesn't move the delay (the burst that follows)
  clockBackUs: 2_000_000, // a capture this much earlier than the last one: the computer's clock started again ...
  clockAheadMs: 10_000,   // ... and so does one this much later than the fastest (no path is that slow: it reconnects)
});

/** The `p` quantile of `values` (an unsorted array; empty: 0). */
export function quantile(values, p) {
  if (!values.length) return 0;
  const s = values.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}

export class WatchClock {
  constructor(o = {}) {
    const c = {};
    for (const k of Object.keys(WATCH_DEFAULTS)) c[k] = o[k] ?? WATCH_DEFAULTS[k];
    this.c = c;
    this.reset();
  }

  /** Forget everything (a new stream, or the watch stream starting again). */
  reset(at = null) {
    this.base = null;        // fastest arrival less capture time (ms), rising slowly
    this.baseAt = 0;
    this.delayMs = this.c.minMs; // the delay without sound
    this.grewAt = -Infinity;
    this.easedAt = null;
    this.peaks = [];         // lateness peak of each half second
    this.peak = 0;
    this.peakFrom = null;
    this.decodes = [];
    this.startedAt = at;
    this.extraMs = 0;        // more delay asked of the sound for the picture
    this.extraAt = -Infinity;
    this.extraEasedAt = -Infinity;
    this.audio = null;       // { offsetMs, at, waitingSince }
    this.jumps = 0;
    this.late = 0;
    this.recoverUntil = -Infinity; // the burst after a stall: its lateness doesn't count
    this.lastUs = null;
  }

  /** The computer's clock started again: start afresh, keeping only the decode times and the counts. */
  _restart(at) {
    const { decodes, jumps, late } = this;
    this.reset(at);
    Object.assign(this, { decodes, jumps, late });
  }

  /** A frame later than the jump allows: a stall (counted once per stall), and the burst after it doesn't count. */
  _stalled(at) {
    if (at >= this.recoverUntil) this.jumps++;
    this.recoverUntil = at + this.c.recoverMs;
    return { late: true, jumped: true };
  }

  /** The time a frame needs between arriving and being shown: decoding (slowest 5%), a margin and a refresh. */
  get leadMs() {
    return quantile(this.decodes, 0.95) + this.c.decodeMarginMs + this.c.refreshMs;
  }

  /** A decode took this long (ms). */
  decoded(ms) {
    if (!(ms >= 0) || ms > 1000) return;
    this.decodes.push(ms);
    if (this.decodes.length > this.c.decodeSamples) this.decodes.shift();
  }

  /**
   * The sound's clock, reported at absolute time `at`: { offsetMs (what the speaker plays: host µs / 1000 + offset
   * = now), playing (false: its buffer ran dry and it waits for packets, the clock standing still), at }; null: none.
   */
  setAudio(clock) {
    if (!clock) { this.audio = null; return; }
    const prev = this.audio;
    const waitingSince = clock.playing === false ? prev?.waitingSince ?? clock.at : null;
    // The sound waiting for packets (a stall) or jumping ahead (back to live): the frames around it are the stall's.
    if (clock.playing === false || (prev && clock.offsetMs < prev.offsetMs - 20)) {
      this.recoverUntil = Math.max(this.recoverUntil, clock.at + this.c.recoverMs);
    }
    this.audio = { offsetMs: clock.offsetMs, at: clock.at, waitingSince };
  }

  /**
   * Whether the sound leads now: it reported lately, and isn't stuck waiting for packets (the picture waits with it
   * for a second at most: then it's the sound that's missing, and the picture goes on by itself).
   */
  audioLeads(now) {
    const a = this.audio;
    if (!a || now - a.at > this.c.audioStaleMs) return false;
    return a.waitingSince === null || now - a.waitingSince < this.c.audioHoldMs;
  }

  /** Host-to-local offset (ms): a capture at `us` shows at us / 1000 + offset. Null before the first frame. */
  offsetMs(now) {
    if (this.audioLeads(now)) return this.audio.offsetMs;
    return this.base === null ? null : this.base + this.delayMs;
  }

  /** When (absolute ms) the moment captured at `us` is due. */
  dueAt(us, now) {
    const o = this.offsetMs(now);
    return o === null ? now : us / 1000 + o;
  }

  /**
   * A frame arrived: captured at `us` (host µs), whole at `at` (absolute ms). `refine`: a sharpening pass.
   * Returns { late, jumped }: it can't be shown on time, and it's late by more than the jump allows (a stall).
   */
  arrival(us, at, refine = false) {
    const c = this.c;
    if (this.lastUs !== null && (us < this.lastUs - c.clockBackUs || (this.base !== null && at - us / 1000 - this.base > c.clockAheadMs))) {
      this._restart(at);
    }
    this.lastUs = us;
    if (this.startedAt === null) this.startedAt = at;
    const x = at - us / 1000;
    // The fastest arrival, forgotten slowly.
    if (this.base === null || x < this.base + c.riseMsPerS * (at - this.baseAt) / 1000) { this.base = x; this.baseAt = at; }
    else if (at - this.baseAt > 1000) { this.base += c.riseMsPerS * (at - this.baseAt) / 1000; this.baseAt = at; }
    const lateness = Math.max(0, x - this.base);
    this._tick(at);
    if (refine || at - this.startedAt < c.startupMs) return { late: false, jumped: false };
    this._peak(lateness, at);
    const lead = this.leadMs;
    if (this.audioLeads(at)) {
      // Following the sound: how late against its schedule.
      const slack = us / 1000 + this.audio.offsetMs - at - lead;
      if (slack >= 0) return { late: false, jumped: false };
      this.late++;
      if (-slack > c.jumpMs) return this._stalled(at);
      if (at < this.recoverUntil) return { late: true, jumped: false };
      this.extraMs = Math.min(c.maxMs - c.minMs, this.extraMs + -slack);
      this.extraAt = at;
      return { late: true, jumped: false };
    }
    const need = lateness + lead;
    if (need <= this.delayMs) return { late: false, jumped: false };
    this.late++;
    if (need > this.delayMs + c.jumpMs) return this._stalled(at);
    if (at < this.recoverUntil) return { late: true, jumped: false };
    this.delayMs = Math.min(c.maxMs, Math.ceil(need));
    this.grewAt = at;
    this.easedAt = null;
    return { late: true, jumped: false };
  }

  _peak(lateness, at) {
    const c = this.c;
    if (this.peakFrom === null) this.peakFrom = at;
    while (at - this.peakFrom >= c.windowMs) {
      this.peaks.push(this.peak);
      if (this.peaks.length > c.windows) this.peaks.shift();
      this.peak = 0;
      this.peakFrom += c.windowMs;
      if (at - this.peakFrom > c.windowMs * c.windows) this.peakFrom = at; // a long pause: no empty windows
    }
    if (lateness > this.peak) this.peak = lateness;
  }

  /** What the last minute's lateness needs (the delay eases back to this, never lower than the minimum). */
  get needMs() {
    const c = this.c;
    return Math.min(c.maxMs, Math.max(c.minMs, quantile(this.peaks, c.percentile) + this.leadMs));
  }

  /** Time passes: after a calm minute the delay (and what's asked of the sound) eases back. */
  _tick(now) {
    const c = this.c;
    if (now - this.grewAt > c.calmMs && this.delayMs > this.needMs) {
      if (this.easedAt === null) this.easedAt = now;
      const step = c.easeMsPerS * (now - this.easedAt) / 1000;
      if (step >= 1) { this.delayMs = Math.max(this.needMs, this.delayMs - step); this.easedAt = now; }
    }
    if (this.extraMs > 0 && now - this.extraAt > c.calmMs) {
      const from = Math.max(this.extraAt + c.calmMs, this.extraEasedAt);
      this.extraMs = Math.max(0, this.extraMs - c.easeMsPerS * (now - from) / 1000);
      this.extraEasedAt = now;
    }
  }

  tick(now) { this._tick(now); }

  stats(now) {
    const o = this.offsetMs(now);
    return {
      delayMs: o === null || this.base === null ? null : Math.round(o - this.base),
      targetMs: Math.round(this.delayMs), needMs: Math.round(this.needMs), extraMs: Math.round(this.extraMs),
      audio: this.audioLeads(now), jumps: this.jumps, late: this.late,
    };
  }
}
