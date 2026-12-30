// Maps the remote desktop onto the window: fit / actual size / fill, plus pinch-zoom and pan.
// The stage element is sized in *encoded* pixels and transformed (GPU) — cheap at any zoom.
//
// The picture lives between `insetTop` (the status bar or notch, on a phone) and `insetBottom` (a phone's toolbar
// and the extra-keys bar). While the on-screen keyboard is up the visible area shrinks, but the picture keeps the
// size it has without one and pans instead (so the part you're typing into stays readable); the session calls layout()
// when the visible area changes.

export class Viewport extends EventTarget {
  constructor(viewer, stage) {
    super();
    this.viewer = viewer;
    this.stage = stage;
    this.encW = 0; this.encH = 0;    // decoded frame size
    this.srcW = 0; this.srcH = 0;    // host monitor size (input coordinates)
    this.mode = 'fit';
    this.zoom = 1;                   // user zoom on top of the mode's base scale
    this.ox = 0; this.oy = 0;        // stage offset in viewer CSS px
    this.cw = 0; this.ch = 0;        // the picture's area (between the insets)
    this.insetTop = 0;               // the status bar or notch (a phone)
    this.insetBottom = 0;            // a phone's toolbar and the extra-keys bar
    this.keyboard = false;           // the on-screen keyboard is up
    this.covered = 0;                // how much of the page it covers
    this.rest = null;                // without the keyboard: { cw, full (the viewer's height), bottom (its bars), ch }
    this.base = 1;
  }

  get scale() { return this.base * this.zoom; }
  get zoomed() { return this.zoom > 1.01; }

  setSizes(encW, encH, srcW, srcH) {
    // Another monitor starts unzoomed. The same one at another resolution (Auto follows the zoom) keeps the zoom
    // and the offsets: the picture is the same size here either way.
    const newSource = (srcW || encW) !== this.srcW || (srcH || encH) !== this.srcH;
    this.encW = encW; this.encH = encH; this.srcW = srcW || encW; this.srcH = srcH || encH;
    this.stage.style.width = `${encW}px`;
    this.stage.style.height = `${encH}px`;
    if (newSource) { this.zoom = 1; }
    this.layout();
  }

  setMode(mode) {
    this.mode = mode;
    this.zoom = 1;
    this.layout();
  }

  /** What the session's own bars cover at the top and bottom (the picture keeps clear of them). */
  setInsets(top, bottom) {
    if (Math.abs(top - this.insetTop) < 1 && Math.abs(bottom - this.insetBottom) < 1) return;
    this.insetTop = top;
    this.insetBottom = bottom;
    this.viewer.style.setProperty('--inset-bottom', `${bottom}px`);
    this.layout();
  }

  /** The on-screen keyboard is up (`covered`: how much of the page it covers so far) or not. */
  setKeyboard(open, covered = 0) {
    this.covered = covered;
    if (open === this.keyboard) return;
    this.keyboard = open;
    this.layout();
  }

  layout(keepCenter = true) {
    if (!this.encW) return;
    const rect = this.viewer.getBoundingClientRect(); // the session follows the visible area (session.js)
    this.cw = rect.width;
    this.ch = Math.max(1, rect.height - this.insetTop - this.insetBottom); // what really shows, however little
    const fitH = this._restHeight(rect);
    const dpr = window.devicePixelRatio || 1;
    const fit = Math.min(this.cw / this.encW, fitH / this.encH);
    if (this.mode === 'actual') this.base = (this.srcW / this.encW) / dpr;
    else if (this.mode === 'fill') this.base = Math.max(this.cw / this.encW, fitH / this.encH);
    else this.base = fit;
    if (!keepCenter) { this.ox = 0; this.oy = this.insetTop; }
    this._clamp();
    this._apply();
  }

  /**
   * The height the picture fits in: its area without the keyboard, so it keeps its size when one comes up. If the phone
   * turned meanwhile, that's worked out from what the keyboard covers and the bars there were.
   */
  _restHeight(rect) {
    const full = rect.height + (this.keyboard ? this.covered : 0), r = this.rest;
    if (!this.keyboard) this.rest = { cw: this.cw, full, bottom: this.insetBottom, ch: Math.max(60, this.ch) };
    else if (!r || Math.abs(r.cw - this.cw) > 1 || Math.abs(r.full - full) > 1) {
      const bottom = r?.bottom ?? this.insetBottom;
      this.rest = { cw: this.cw, full, bottom, ch: Math.max(60, full - this.insetTop - bottom) };
    }
    return this.rest.ch;
  }

  _clamp() {
    const w = this.encW * this.scale, h = this.encH * this.scale, top = this.insetTop;
    // Smaller than the area: centre. Larger: keep its edges covered (never under the toolbar or the keys).
    this.ox = w <= this.cw + 0.5 ? (this.cw - w) / 2 : Math.min(0, Math.max(this.cw - w, this.ox));
    this.oy = h <= this.ch + 0.5 ? top + (this.ch - h) / 2 : Math.min(top, Math.max(top + this.ch - h, this.oy));
  }

  _apply() {
    this.stage.style.transform = `translate3d(${this.ox}px, ${this.oy}px, 0) scale(${this.scale})`;
    this.dispatchEvent(new Event('change'));
  }

  /** Multiply zoom around a viewer-space point (pinch centre). */
  zoomAt(factor, cx, cy) {
    const old = this.scale;
    const maxZoom = Math.max(1, 4 / this.base);
    this.zoom = Math.min(Math.max(1, this.zoom * factor), Math.max(maxZoom, 1));
    const s = this.scale;
    this.ox = cx - (cx - this.ox) * (s / old);
    this.oy = cy - (cy - this.oy) * (s / old);
    this._clamp();
    this._apply();
  }

  panBy(dx, dy) {
    this.ox += dx; this.oy += dy;
    this._clamp();
    this._apply();
  }

  /** Zoom and pan in one step (a pinch frame), so the picture is redrawn once. */
  pinch(factor, cx, cy, dx, dy) {
    const old = this.scale;
    const maxZoom = Math.max(1, 4 / this.base);
    this.zoom = Math.min(Math.max(1, this.zoom * factor), Math.max(maxZoom, 1));
    const s = this.scale;
    this.ox = cx - (cx - this.ox) * (s / old) + dx;
    this.oy = cy - (cy - this.oy) * (s / old) + dy;
    this._clamp();
    this._apply();
  }

  resetZoom() { this.zoom = 1; this.layout(); }

  /** Viewer client coords -> normalized remote coords: `nx`, `ny` on the picture (0..1); `x`, `y` past its edges too. */
  toRemote(clientX, clientY) {
    const r = this.viewer.getBoundingClientRect();
    const x = (clientX - r.left - this.ox) / (this.encW * this.scale);
    const y = (clientY - r.top - this.oy) / (this.encH * this.scale);
    return { x, y, nx: Math.min(1, Math.max(0, x)), ny: Math.min(1, Math.max(0, y)), inside: x >= 0 && x <= 1 && y >= 0 && y <= 1 };
  }

  /** Normalized remote -> viewer client coords. */
  fromRemote(nx, ny) {
    const r = this.viewer.getBoundingClientRect();
    return { x: r.left + this.ox + nx * this.encW * this.scale, y: r.top + this.oy + ny * this.encH * this.scale };
  }

  /** When the picture is bigger than its area, pan so the given remote point stays `margin` px inside it. */
  follow(nx, ny, margin = 48) {
    const w = this.encW * this.scale, h = this.encH * this.scale;
    if (w <= this.cw + 0.5 && h <= this.ch + 0.5) return; // all of it is showing
    const top = this.insetTop;
    const px = this.ox + nx * w, py = this.oy + ny * h;
    const mx = Math.min(margin, this.cw / 3), my = Math.min(margin, this.ch / 3);
    let dx = 0, dy = 0;
    if (px < mx) dx = mx - px; else if (px > this.cw - mx) dx = this.cw - mx - px;
    if (py < top + my) dy = top + my - py; else if (py > top + this.ch - my) dy = top + this.ch - my - py;
    if (dx || dy) this.panBy(dx, dy);
  }
}
