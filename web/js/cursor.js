// Remote cursor rendering.
//  * "css" mode (a real mouse over the view): the local OS cursor *is* the remote cursor — we set its image
//    to the host's current shape, so it moves with zero latency and still looks right (I-beam, resize...). While an app
//    there keeps the pointer in place during a drag (setHeld), it's drawn there instead and the mouse's own is hidden.
//  * "overlay" follows a finger locally. "locked" follows the host in relative mode.
//  * "watch" shows the host's pointer independently of a spectator's own mouse.

const LOCAL_HOLD_MS = 700;
const clamp = (n, max) => Math.max(0, Math.min(max, n));

export class CursorRenderer {
  constructor(layer, overlayEl, viewport) {
    this.layer = layer;
    this.el = overlayEl;
    this.viewport = viewport;
    this.shapes = new Map();
    this.current = null;
    this.mode = 'css';
    this.cssCache = new Map();
    this.revision = 0;
    this._layout = () => { this._applyCss(); this._placeOverlay(); };
    viewport.addEventListener('change', this._layout);
    this.reset();
  }

  reset() {
    this.revision++;
    this.cancelLocal();
    this.shapes.clear();
    this.cssCache.clear();
    this.current = null;
    this.visible = false;
    this.away = true; // on none of what's shown here, as far as is known: see setAway
    this.positioned = false;
    this.held = false;
    this.x = this.y = 0;
    this.el.replaceChildren();
    this.el.hidden = true;
    this.layer.style.cursor = 'default';
  }

  dispose() {
    this.viewport.removeEventListener('change', this._layout);
    this.reset();
  }

  cancelLocal() {
    const active = this.localUntil > -Infinity;
    clearTimeout(this.hideTimer);
    this.hideTimer = 0;
    this.localUntil = -Infinity;
    if (active && !this.visible) this._layout();
  }

  setMode(mode) {
    if (this.mode === mode) return;
    this.revision++;
    this.cancelLocal();
    this.mode = mode;
    this._layout();
  }

  /** An app on the computer keeps the pointer in place during a drag here: it stays (or hides) where the computer has it. */
  setHeld(held) {
    if (this.held === held) return;
    this.held = held;
    this.revision++;
    this.cancelLocal();
    this._layout();
  }

  /** A shape from the computer, shown now (or only kept, `show` false: a watch stream shows it at its moment). */
  setShape({ id, w, h, hotX, hotY, rgba }, show = true) {
    let s = this.shapes.get(id);
    if (rgba) {
      if (!w || !h || w > 512 || h > 512 || rgba.length !== w * h * 4) return;
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').putImageData(new ImageData(rgba, w, h), 0, 0);
      s = { id, w, h, hotX: clamp(hotX, w - 1), hotY: clamp(hotY, h - 1), canvas: c };
      // Full payloads, unlike id-only references, enter the host's FIFO again.
      this.shapes.delete(id);
      this.shapes.set(id, s);
      if (this.shapes.size > 64) this.shapes.delete(this.shapes.keys().next().value);
    }
    if (show) this._use(s);
  }

  /** A shape kept earlier, by its id (a watch stream's timed report names it). */
  showShape(id) {
    this._use(this.shapes.get(id));
  }

  _use(s) {
    if (s && this.current === s) return;
    // Older hosts sometimes refer to an evicted shape. Never leave the previous tool's cursor in its place.
    this.current = s || null;
    this._layout();
  }

  setPosition(x, y, visible) {
    this.positioned = true;
    this.x = x; this.y = y;
    if (visible !== this.visible || this.away) { this.visible = visible; this.away = false; this._applyCss(); }
    if (this.mode !== 'css' || this.held) this._placeOverlay();
  }

  // A hidden DXGI pointer may already be part of the video. Give immediate feedback
  // during motion, then leave only that image. Never synthesize a pointer in games.
  setLocalPosition(x, y) {
    if (this.held || (this.mode !== 'css' && this.mode !== 'overlay')) return;
    this.revision++;
    const now = performance.now();
    const first = now >= this.localUntil;
    this.localUntil = now + LOCAL_HOLD_MS;
    this.positioned = true;
    this.x = x; this.y = y;
    if (this.mode !== 'css') this._placeOverlay();
    else if (first && !this.visible) this._applyCss();
  }

  /** The computer's pointer is on another display. Nothing hides it there: a mouse over the picture here stays in sight. */
  setAway() {
    this.away = true;
    this.setVisible(false);
    this._applyCss();
  }

  _show() {
    if (this.visible || (this.away && this.mode === 'css' && !this.held)) return true;
    if (this.mode !== 'css' && this.mode !== 'overlay') return false;
    const left = this.localUntil - performance.now();
    if (left <= 0) return false;
    if (!this.hideTimer) this.hideTimer = setTimeout(() => {
      this.hideTimer = 0;
      this._layout();
    }, Math.ceil(left));
    return true;
  }

  /** Shows or hides it where it is (the computer's report while a finger here is moving the pointer). */
  setVisible(visible) {
    if (visible === this.visible) return;
    this.visible = visible;
    this._applyCss();
    this._placeOverlay();
  }

  /** Remote cursor position as normalized coords. */
  get normalized() {
    const v = this.viewport;
    if (!this.positioned || !v.srcW || !v.srcH) return { nx: 0.5, ny: 0.5 };
    return { nx: clamp(this.x / v.srcW, 1), ny: clamp(this.y / v.srcH, 1) };
  }

  _applyCss() {
    if (this.mode === 'watch') { this.layer.style.cursor = 'default'; return; }
    if (this.mode !== 'css' || this.held || !this._show()) { this.layer.style.cursor = 'none'; return; }
    const s = this.visible && this.current;
    if (!s) { this.layer.style.cursor = 'default'; return; }
    const v = this.viewport;
    // Remote shape px -> on-screen CSS px: (source -> encoded) * view scale.
    const k = v.srcW ? (v.encW / v.srcW) * v.scale : 1;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    let cssW = Math.max(1, Math.round(s.w * k)), cssH = Math.max(1, Math.round(s.h * k));
    const limit = Math.max(1, Math.floor(128 / dpr));
    let f = 1;
    if (cssW > limit || cssH > limit) f = limit / Math.max(cssW, cssH);
    cssW = Math.max(1, Math.round(cssW * f)); cssH = Math.max(1, Math.round(cssH * f));
    const key = `${s.id}:${cssW}x${cssH}@${dpr}`;
    let url = this.cssCache.get(key);
    if (!url) {
      const c = document.createElement('canvas');
      c.width = Math.round(cssW * dpr); c.height = Math.round(cssH * dpr);
      const g = c.getContext('2d');
      g.imageSmoothingQuality = 'high';
      g.drawImage(s.canvas, 0, 0, c.width, c.height);
      url = c.toDataURL('image/png');
      this.cssCache.set(key, url);
      if (this.cssCache.size > 64) this.cssCache.delete(this.cssCache.keys().next().value);
    }
    const hx = clamp(Math.round(s.hotX * k * f), cssW - 1), hy = clamp(Math.round(s.hotY * k * f), cssH - 1);
    const st = this.layer.style;
    st.cursor = `url(${url}) ${hx} ${hy}, default`;
    if (dpr > 1) {
      // Crisp on HiDPI where supported (ignored otherwise, keeping the plain url above).
      st.cursor = `-webkit-image-set(url(${url}) ${dpr}x) ${hx} ${hy}, default`;
      st.cursor = `image-set(url(${url}) ${dpr}x) ${hx} ${hy}, default`;
    }
  }

  _placeOverlay() {
    const show = (this.mode !== 'css' || this.held) && this.positioned && this._show();
    if (this.el.hidden === show) this.el.hidden = !show;
    if (!show) return;
    const v = this.viewport;
    const s = this.visible ? this.current : null;
    const rx = v.srcW ? v.encW / v.srcW : 1, ry = v.srcH ? v.encH / v.srcH : 1;
    const hx = s ? s.hotX : 0, hy = s ? s.hotY : 0;
    const scale = Math.max(v.scale, 0.0001);
    const k = s ? Math.max(rx, 0.55 / scale) : 1 / scale;
    // On a move, only the compositor transform changes. An empty overlay uses the CSS arrow.
    if (this.el.firstChild !== (s?.canvas || null)) this.el.replaceChildren(...(s ? [s.canvas] : []));
    const width = (s?.w ?? 16) * k + 'px', height = (s?.h ?? 22) * k + 'px';
    if (this.el.style.width !== width) this.el.style.width = width;
    if (this.el.style.height !== height) this.el.style.height = height;
    this.el.style.transform = `translate3d(${this.x * rx - hx * k}px, ${this.y * ry - hy * k}px, 0)`;
  }
}
