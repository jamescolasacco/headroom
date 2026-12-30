// Chooses the fastest decode/present path for this browser and hides the differences.
//   Safari 18+:  worker VideoDecoder -> VideoTrackGenerator -> <video>   (drawImage(VideoFrame) is slow in WebKit)
//   Chromium/FF: worker VideoDecoder -> OffscreenCanvas 2D               (off-main-thread, low latency)
//   fallback:    main-thread VideoDecoder -> <canvas>
// With the connection's socket in a worker (connection.js), the frames and their configs go from there straight to
// the video worker (receiveFrom): configure() and frame() then only keep the numbers.
import { DecoderCore, configMessage } from './decoder-core.js';
import { isWebKit } from '../platform.js';

export class VideoPresenter extends EventTarget {
  constructor({ video, canvas, preference = 'auto' }) {
    super();
    this.video = video;
    this.canvas = canvas;
    this.preference = preference;
    this.mode = null;
    this.worker = null;
    this.core = null;
    this.caps = null; // what the video worker said it can do
    this.config = null;
    this.width = 0;
    this.height = 0;
    this.lastStats = null;
    this.frameTimes = [];
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  async start() {
    // A canvas can only be transferred to a worker once; start every session on a fresh element.
    const fresh = this.canvas.cloneNode(false);
    this.canvas.replaceWith(fresh);
    this.canvas = fresh;
    let mode = 'main-canvas';
    try {
      this.worker = new Worker(new URL('./video-worker.js', import.meta.url), { type: 'module' });
      const caps = await this._workerReply({ type: 'probe' }, 'caps');
      if (this.closed) return;
      this.caps = caps;
      const canvas = !!this.canvas.transferControlToOffscreen;
      if (caps.decoder && caps.vtg && this.preference !== 'canvas' && (this.preference === 'video' || isWebKit || !canvas)) {
        const { track } = await this._workerReply({ type: 'init', mode: 'vtg' }, 'track');
        if (this.closed) { track?.stop(); return; }
        this.video.srcObject = new MediaStream([track]);
        mode = 'vtg';
        this.play();
      } else if (caps.decoder && canvas) {
        const off = this.canvas.transferControlToOffscreen();
        this.worker.postMessage({ type: 'init', mode: 'canvas', canvas: off }, [off]);
        mode = 'worker-canvas';
      }
    } catch (e) {
      if (this.closed) return;
      console.warn('[video] worker unavailable:', e);
      // A canvas that was transferred before a failed init cannot be used on this thread.
      const replacement = this.canvas.cloneNode(false);
      this.canvas.replaceWith(replacement);
      this.canvas = replacement;
    }
    if (mode === 'main-canvas') {
      this.worker?.terminate();
      this.worker = null;
      this.core = new DecoderCore({ kind: 'canvas', canvas: this.canvas }, msg => this._onWorker(msg));
    } else {
      this.worker.onmessage = e => this._onWorker(e.data);
    }
    this.mode = mode;
    if (this.watching) this.setWatch(true); // asked for before the decoder was there
    this.canvas.hidden = mode === 'vtg';
    this.video.hidden = mode !== 'vtg';
    console.info(`[video] render path: ${mode}`);
    this.emit('mode', { mode });
  }

  /**
   * Starts the <video> if it isn't playing. An iPhone in Low Power Mode refuses unless there was a tap just before (a
   * computer that took a while to answer), and can pause it later: tried again at every tap and when the page is back.
   */
  play() {
    if (this.closed || !this.video.srcObject || !this.video.paused) return;
    this.video.play().catch(err => console.warn('[video] play() rejected', err));
  }

  async _workerReply(request, replyType) {
    const worker = this.worker;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        this.cancelStartup = () => reject(new Error('session closed'));
        timer = setTimeout(() => reject(new Error(`video worker timed out waiting for ${replyType}`)), 3000);
        worker.onerror = reject;
        worker.onmessage = e => { if (e.data.type === replyType) resolve(e.data); };
        worker.postMessage(request);
      });
    } finally {
      clearTimeout(timer);
      this.cancelStartup = null;
      worker.onerror = null;
    }
  }

  _onWorker(m) {
    switch (m.type) {
      case 'decoded':
        this._trimFrameTimes();
        this.frameTimes.push(performance.now());
        this.emit('decoded', m);
        break;
      case 'stats':
        this.lastStats = m;
        this.emit('stats', m);
        break;
      case 'need-keyframe':
        this.emit('need-keyframe', m);
        break;
      case 'watch': // the watch clock's numbers and offset (watch-clock.js), about 4 times a second
        this.watchState = m.on ? m : null;
        this.emit('watch', m);
        break;
      case 'log':
        (m.level === 'error' ? console.error : console.warn)('[video]', m.msg);
        if (m.level === 'error') this.emit('error', m);
        break;
    }
  }

  /**
   * Frames from the connection's socket worker (connection.js routeVideo) go straight to the video worker, in order
   * with the video-config that starts each epoch, whatever this thread is doing.
   */
  receiveFrom(conn) {
    // (A video worker that doesn't say it takes a port, say an older copy from the cache, gets everything from here.)
    if (!this.worker || !this.caps?.port || this.routed || this.closed || typeof MessageChannel === 'undefined' || !conn?.offMain) return;
    const ch = new MessageChannel();
    this.worker.postMessage({ type: 'port', port: ch.port1 }, [ch.port1]);
    this.routed = conn.routeVideo(ch.port2, { optimizeForLatency: !isWebKit, onLost: () => { this.routed = false; } });
  }

  configure(cfg) {
    // cfg from host: { epoch, codec, description (base64), width, height, ... }
    this.width = cfg.width;
    this.height = cfg.height;
    this.config = cfg;
    if (this.routed) return; // the socket's worker gave it to the video worker
    const msg = configMessage(cfg, !isWebKit);
    if (this.worker) this.worker.postMessage(msg, [msg.description]);
    else this.core?.configure(msg);
  }

  frame(f) {
    if (!f.data) return; // routed: already with the video worker
    // Timestamps only need to be monotonic for the decoder: use the host capture clock (µs).
    const msg = { type: 'chunk', epoch: f.epoch, frameId: f.frameId, key: f.key, refine: f.refine, at: f.at, data: f.data.buffer, ts: f.captureUs };
    if (this.worker) this.worker.postMessage(msg, [msg.data]);
    else this.core?.decode(msg);
  }

  /**
   * A watch stream (docs/PROTOCOL.md section 7): pictures play on the watch clock, in sync with the sound, instead of
   * as soon as they arrive. Off: back to live at once.
   */
  setWatch(on) {
    this.watching = !!on;
    if (!on) this.watchState = null;
    if (this.worker) this.worker.postMessage({ type: 'watch', on: !!on });
    else this.core?.setWatch(on);
  }

  /** What the speaker plays now (audio/player.js 'clock'): the picture follows it. Null: no sound to follow. */
  setAudioClock(clock) {
    if (!this.watching) return;
    if (this.worker) this.worker.postMessage({ type: 'audio-clock', clock });
    else this.core?.setAudioClock(clock);
  }

  /** Displayed frames per second over the last second. */
  _trimFrameTimes() {
    const now = performance.now();
    while (this.frameTimes.length && now - this.frameTimes[0] > 1000) this.frameTimes.shift();
  }

  get fps() {
    this._trimFrameTimes();
    return this.frameTimes.length;
  }

  close() {
    this.closed = true;
    this.cancelStartup?.();
    this.worker?.terminate();
    this.worker = null;
    this.core?.close();
    this.core = null;
    if (this.video.srcObject) {
      this.video.srcObject.getTracks().forEach(t => t.stop());
      this.video.srcObject = null;
    }
  }
}
