// Touch gestures (iPhone / iPad / Android): the same as Microsoft Remote Desktop's.
//
// Trackpad mode (Remote Desktop's "mouse pointer" mode: the finger moves the pointer):
//   slide                                      move the pointer (gently accelerated)
//   tap / tap tap / tap tap tap                left-click / double-click / triple-click
//   ... then touch and drag                    a drag with that click: in text, by character / word / paragraph
//                                              (the first is Remote Desktop's "double-tap and hold, then drag";
//                                              hold, then drag is the same)
//   two-finger tap, or tap and hold            right-click
//   two-finger tap, then touch and drag        right-click drag ("double-tap and hold with two fingers, then drag")
//   two-finger slide (held first or not)       mouse wheel, with momentum in smooth mode
//   stationary long press                     optional left-button hold until lift (both modes)
//   pinch                                      zoom the view (it follows the pointer)
//   three-finger slide / tap                   pan the view / keyboard
//
// Touch mode (Remote Desktop's "direct touch": click where you touch):
//   tap  left-click there     tap and hold  right-click     drag  left-click drag (pans the view instead when
//   zoomed in); the tap-and-hold-then-drag gestures above work too, where the fingers are.
//
// A tap presses at the pointer. A nearby second contact can continue the same press through a drag.
// Releasing in between can collapse a text selection. A second press on a title bar can maximize it.
import * as P from '../protocol.js';
import { isModifier } from './keymap.js';

const SLOP = 9;              // px before a touch counts as movement
const SCROLL_SLOP = 6;       // parallel travel of two contacts is less ambiguous than one finger moving
const SECOND_FINGER_MS = 72; // allow a second finger to land before committing a short direct-touch drag
const FINGER_SLOP = 3;       // below this, treat an individual contact as stationary
const LONE_FINGER = 24;      // one of two fingers moved this far past the other, resting one (not towards or away from it): a scroll
const PAIRED_LIFT_MS = 64;   // the two final coordinates can arrive in separate pointerup events
const TAP_MS = 280;
const HOLD_MS = 450;
// A touch this soon after a tap carries it on: dragging makes it a click-drag, or after taps the computer counted
// as a double or triple click, a double- or triple-click drag. (150 ms was too quick for real double taps.)
const TAP_AGAIN_MS = 350;
// Direct-touch taps close together reuse the first location to tolerate fingertip jitter.
const MULTI_CLICK_MS = 500, DOUBLE_TAP_PX = 36;
// A two-finger tap opens the context menu immediately. Its separate right-button drag avoids a double right-click.
const CLICK_APART_MS = 1000, CLICK_APART_PT = 6;
const SCROLL_K = 2.2;        // wheel units per CSS px of finger travel
// Momentum: the fingers' speed over their last FLING_MS, if they were still sliding FLING_FRESH_MS before the lift.
const FLING_MS = 80, FLING_FRESH_MS = 60;
// Trackpad mode: how far the pointer moves for a finger movement on screen. Gentle acceleration: slow movements
// already go 1.5× as far (fine aim shouldn't crawl), quick ones up to 2.6× (to cross the screen), ramping between
// 0.2 and 1.4 px/ms of finger speed. (The "Pointer speed" setting multiplies both.)
const ACCEL_MIN = 1.5, ACCEL_MAX = 2.6, ACCEL_FROM = 0.2, ACCEL_TO = 1.4;

function movingTogether(a, b) {
  const ax = a.x - a.mx, ay = a.y - a.my, bx = b.x - b.mx, by = b.y - b.my;
  return Math.min(Math.hypot(ax, ay), Math.hypot(bx, by)) >= FINGER_SLOP && ax * bx + ay * by > 0;
}

/**
 * When the finger did it, not when the page got round to it: while the page is busy (a new picture, the keyboard sliding
 * in) events wait and then arrive together. Timed by their arrival, a swipe lost its momentum or got a huge one, and a
 * tap could count as a hold. (A time that can't be right, from another clock or after a sleep, falls back to now.)
 */
function timeOf(e) {
  const now = performance.now(), t = e?.timeStamp;
  return t > 0 && t <= now && now - t < 1000 ? t : now;
}

export class TouchInput {
  /** @param {object} ctx { conn, viewport, cursor, layer, mods, ripple(x,y,kind), toggleKeyboard(), prefs(), screenScale(), onPress() } */
  constructor(ctx) {
    this.ctx = ctx;
    this.mode = 'trackpad';
    this.touches = new Map();
    this.g = null;                   // current gesture state
    this.lastTap = null;             // { t, x, y }: when and where (on the screen here) the last tap was
    this.lastTap2 = null;            // the same for the last two-finger tap
    this.held = null;                // a tap's press waiting for a drag: { tx, ty, timer }
    this.cursor = { nx: 0.5, ny: 0.5 };
    this.sentCursor = null;          // the pointer position the computer last got from here
    this.captured = false;           // the app there keeps the pointer in place during this drag (pointerHeld)
    this.reported = null;            // where the computer last said its pointer is
    this.cursorLocalAt = -Infinity;
    this.buttonDown = false;         // the left button
    this.rightDown = false;
    this.inertia = 0;
    this.h = {
      down: e => this._down(e), move: e => this._move(e), up: e => this._up(e), cancel: e => this._cancel(e),
      otherInput: e => {
        if (!this.held && !this.inertia && !this.g) return;
        if (e.pointerType === 'touch' && (e.type !== 'pointerdown' || e.target === this.ctx.layer)) return;
        if (e.pointerType === 'mouse' && e.sourceCapabilities?.firesTouchEvents) return;
        // A fling must not follow the pointer to another target or acquire Shift/Ctrl mid-flight.
        this.stopScrolling();
        if (!this.held || this.touches.size) return;
        this._letGo();
        this.lastTap = null;
      },
      touchstart: e => { if (e.target === this.ctx.layer) e.preventDefault(); },
      touchend: e => {
        // A browser can lose pointerup and capture together. Give the regular pointer
        // events the first chance to finish, then release any stranded button or key.
        if (e.touches.length || !this.touches.size) return;
        const g = this.g;
        clearTimeout(this.releaseTimer);
        this.releaseTimer = setTimeout(() => {
          if (g === this.g && this.touches.size) this.releaseAll();
        }, 0);
      },
    };
  }

  setMode(mode) {
    if (this.mode !== mode) this.releaseAll();
    this.mode = mode;
  }

  attach() {
    const l = this.ctx.layer;
    // A physical pointer, key, or toolbar action should see a completed tap before it takes over.
    const root = l.ownerDocument?.defaultView ?? l.ownerDocument ?? l;
    for (const type of ['pointerdown', 'pointermove', 'wheel', 'keydown', 'beforeinput']) {
      root.addEventListener(type, this.h.otherInput, true);
    }
    l.addEventListener('pointerdown', this.h.down);
    l.addEventListener('pointermove', this.h.move);
    l.addEventListener('pointerup', this.h.up);
    l.addEventListener('pointercancel', this.h.cancel);
    l.addEventListener('lostpointercapture', this.h.cancel);
    // Kills iOS double-tap zoom, the magnifier loupe and synthetic mouse events on the canvas.
    l.addEventListener('touchstart', this.h.touchstart, { passive: false });
    l.addEventListener('touchend', this.h.touchend, { passive: true });
    l.addEventListener('touchcancel', this.h.touchend, { passive: true });
  }

  detach() {
    const l = this.ctx.layer;
    // A physical pointer, key, or toolbar action should see a completed tap before it takes over.
    const root = l.ownerDocument?.defaultView ?? l.ownerDocument ?? l;
    for (const type of ['pointerdown', 'pointermove', 'wheel', 'keydown', 'beforeinput']) {
      root.removeEventListener(type, this.h.otherInput, { capture: true });
    }
    l.removeEventListener('pointerdown', this.h.down);
    l.removeEventListener('pointermove', this.h.move);
    l.removeEventListener('pointerup', this.h.up);
    l.removeEventListener('pointercancel', this.h.cancel);
    l.removeEventListener('lostpointercapture', this.h.cancel);
    l.removeEventListener('touchstart', this.h.touchstart);
    l.removeEventListener('touchend', this.h.touchend);
    l.removeEventListener('touchcancel', this.h.touchend);
    this.releaseAll();
  }

  /** Remote cursor moved by the host (e.g. an app warped it): adopt it unless we moved recently. */
  remoteCursor(nx, ny) {
    this.reported = { nx, ny };
    if (!this.captured && !this.drivingCursor()) this.cursor = { nx, ny };
  }

  /**
   * An app on the computer keeps the pointer in place while the button is down, as music apps do with a knob: only how
   * far the finger goes counts, past the picture's edges too, and the pointer stays where the computer has it. Word of
   * it takes a moment to get here, so it can be about a drag that's over: then the pointer is where that one left it,
   * unless a finger has moved it since, and a drag that has begun meanwhile isn't disturbed.
   */
  pointerHeld(held) {
    if (this.buttonDown || this.rightDown) this.captured = held;
    else if (held && !this.g?.moved) this._pointerLeft();
  }

  /** The drag is over: the pointer is where the computer has it, not where the finger got to. */
  _pointerLeft() {
    this.captured = false;
    this.ctx.cursor.setHeld?.(false);
    if (!this.reported) return;
    this.cursor = { ...this.reported };
    this.sentCursor = null;
    this.cursorLocalAt = -Infinity;
  }

  /**
   * A finger is moving the pointer (or just did): this side knows where it is. The computer's reports of its
   * position arrive a round trip late, so drawing them now would pull the pointer back: it jitters.
   */
  drivingCursor() {
    if (!this.ctx.inputAllowed() || this.captured) return false;
    return this.buttonDown || this.rightDown || (this.g && this.g.kind !== 'pinch' && this.g.kind !== 'scroll' && this.g.kind !== 'pan3')
      || performance.now() - this.cursorLocalAt < 700;
  }

  // ------------------------------------------------------------------ helpers

  _send(buf) {
    if (!this.ctx.inputAllowed()) return false;
    this.ctx.conn.sendBinary(buf);
    return true;
  }

  _sendCursor() {
    const { nx, ny } = this.cursor;
    if (this._send(P.mouseAbs(nx, ny))) this.sentCursor = { nx, ny };
  }

  _moveTo(nx, ny) {
    if (!this.ctx.inputAllowed()) return;
    if (this.captured) {
      this.cursor = { nx, ny };
      this._sendCursor();
      return;
    }
    this.cursor = { nx: Math.min(1, Math.max(0, nx)), ny: Math.min(1, Math.max(0, ny)) };
    this.cursorLocalAt = performance.now();
    this._sendCursor();
    const { cursor, viewport: v } = this.ctx;
    const x = this.cursor.nx * v.srcW, y = this.cursor.ny * v.srcH;
    if (cursor.setLocalPosition) cursor.setLocalPosition(x, y);
    else cursor.setPosition(x, y, cursor.visible);
    if (this.mode === 'trackpad') v.follow(this.cursor.nx, this.cursor.ny, 56);
  }

  _button(b, down) {
    if (down === (b === 0 ? this.buttonDown : this.rightDown)) return;
    if (down && !this.ctx.inputAllowed()) return;
    if (down) {
      // The press goes where the pointer is shown. Trackpad mode adopts the computer's reports of it (someone there
      // moved the mouse, an app moved it), which a Mac host doesn't count as moves of ours: it would press where
      // our last move left it.
      const s = this.sentCursor;
      if (!s || s.nx !== this.cursor.nx || s.ny !== this.cursor.ny) this._sendCursor();
      this.ctx.keyboard?.prepareClick();
      this.ctx.mods?.pressForClick(); this.ctx.onPress?.();
    }
    this._send(P.mouseButton(b, down));
    if (b === 0) this.buttonDown = down;
    if (b === 2) this.rightDown = down;
    if (this.captured && !this.buttonDown && !this.rightDown) this._pointerLeft();
    if (!down) this.ctx.mods?.releaseAfterClick();
  }

  _pressRightDrag(now, dx, dy) {
    const p = this.lastTap2, v = this.ctx.viewport, len = Math.hypot(dx, dy);
    if (p && v.srcW && len && now - p.t < CLICK_APART_MS) {
      const r = CLICK_APART_PT * Math.max(1, this.ctx.screenScale?.() || 1); // in the computer's pixels
      const ox = (this.cursor.nx - p.nx) * v.srcW, oy = (this.cursor.ny - p.ny) * v.srcH;
      if (Math.hypot(ox, oy) < r) {
        // How far along (ux, uy) from here the pointer is r from the click: |o + s·u| = r.
        const ux = dx / len, uy = dy / len, ou = ox * ux + oy * uy;
        const s = Math.sqrt(ou * ou - (ox * ox + oy * oy - r * r)) - ou;
        this._moveTo(this.cursor.nx + ux * s / v.srcW, this.cursor.ny + uy * s / v.srcH);
      }
    }
    this._button(2, true);
  }

  _click(b, x, y, kind) {
    this._button(b, true);
    this._button(b, false);
    this.ctx.ripple(x, y, kind);
  }

  /** Leave the release pending so another contact can drag from this exact press. */
  _holdClick(x, y, tx, ty) {
    if (!this.ctx.inputAllowed()) return;
    this._button(0, true);
    this.ctx.ripple(x, y, 'left');
    this.held = { tx, ty, timer: setTimeout(() => this._letGo(), TAP_AGAIN_MS) };
  }

  /** The held click's release goes out now. */
  _letGo() {
    const h = this.held;
    if (!h) return;
    clearTimeout(h.timer);
    this.held = null;
    if (this.buttonDown) this._button(0, false);
  }

  /** Trackpad mode: the pointer follows a finger movement (dx, dy), gently accelerated (see ACCEL_*). */
  _glide(g, now, dx, dy) {
    const v = this.ctx.viewport;
    const dt = Math.max(1, now - (g.lastMoveT || now - 16));
    // Speed smoothed over the last few events: one jittery sample doesn't make the pointer surge or stall.
    const speed = Math.hypot(dx, dy) / dt;                 // px/ms
    g.speed = g.speed == null ? speed : g.speed * 0.6 + speed * 0.4;
    const ramp = Math.min(1, Math.max(0, (g.speed - ACCEL_FROM) / (ACCEL_TO - ACCEL_FROM)));
    const accel = ACCEL_MIN + (ACCEL_MAX - ACCEL_MIN) * ramp;
    if (!v.encW || !v.encH || !v.scale) return;
    const k = (this.ctx.prefs().pointerSpeed || 1) * accel / v.scale;
    this._moveTo(this.cursor.nx + dx * k / v.encW, this.cursor.ny + dy * k / v.encH);
  }

  _cursorClient() {
    const p = this.ctx.viewport.fromRemote(this.cursor.nx, this.cursor.ny);
    return p;
  }

  _centroid(points = [...this.touches.values()]) {
    let x = 0, y = 0;
    for (const t of points) { x += t.x; y += t.y; }
    const n = Math.max(1, points.length);
    return { x: x / n, y: y / n };
  }

  _spread(pts = [...this.touches.values()]) {
    if (pts.length < 2) return 0;
    return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
  }

  _stopInertia() {
    if (this.inertia) cancelAnimationFrame(this.inertia);
    this.inertia = 0;
  }

  /** Another input source is taking over. A finger still down mustn't restart the scroll on lift. */
  stopScrolling() {
    this._stopInertia();
    const g = this.g;
    // Both fingers may have moved, with the frame that classifies the swipe still pending.
    if (g?.kind !== 'scroll' && g?.kind !== 'multi-pending') return;
    if (g.multiFrame) cancelAnimationFrame(g.multiFrame);
    g.multiFrame = 0;
    this._endScroll(g, true);
  }

  // ------------------------------------------------------------------ pointer events

  _down(e) {
    if (e.pointerType !== 'touch') return;
    e.preventDefault();
    this.ctx.onUserGesture?.(e);
    // Fingers again after a mouse or an iPad's trackpad (which show the pointer as this device's own): draw it here.
    if (this.ctx.inputAllowed()) this.ctx.cursor.setMode('overlay');
    if (this.touches.has(e.pointerId) || (e.isPrimary && this.touches.size)) this.releaseAll();
    this._stopInertia();
    try { this.ctx.layer.setPointerCapture(e.pointerId); } catch { }
    const now = timeOf(e);
    this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: now });

    if (this.touches.size === 1) {
      // Seed the trackpad cursor from the host's real position.
      if (this.mode === 'trackpad' && performance.now() - this.cursorLocalAt > 400 && !this.buttonDown) {
        const n = this.ctx.cursor.normalized;
        if (Number.isFinite(n.nx) && Number.isFinite(n.ny)) this.cursor = n;
      }
      // A nearby contact takes ownership of the release, even if it pauses before dragging.
      const near = this.mode === 'trackpad' ? 120 : DOUBLE_TAP_PX;
      let holding = false;
      if (this.held) {
        if (Math.hypot(e.clientX - this.held.tx, e.clientY - this.held.ty) < near) { clearTimeout(this.held.timer); holding = true; }
        else this._letGo();
      }
      this.g = { kind: 'pending', fingers: 1, start: now, holding, moved: false, holdFired: false };
      this.g.holdTimer = setTimeout(() => this._hold(), HOLD_MS);
    } else if (this.g) {
      clearTimeout(this.g.holdTimer);
      clearTimeout(this.g.dragTimer);
      this._letGo(); // finish a pending click before handling multiple contacts
      if (this.g.kind === 'drag' || this.g.kind === 'holddrag') {
        // A second finger during a drag: finish the drag first.
        if (this.buttonDown) this._button(0, false);
      }
      if (this.touches.size === 3 && ['scroll', 'rightdrag', 'pinch'].includes(this.g.kind)) {
        if (this.rightDown) this._button(2, false);
        if (this.g.kind === 'pinch') this.ctx.endPinch(true);
        if (this.g.modified) { this.ctx.mods.releaseAfterClick(); this.g.modified = false; }
        this.g.kind = 'pan3';
        this.g.moved = true;
      }
      this.g.fingers = Math.max(this.g.fingers, this.touches.size);
      const c = this._centroid();
      for (const p of this.touches.values()) { p.mx = p.x; p.my = p.y; }
      this.g.lifted = null;
      this.g.singleMoveAt = null;
      this.g.samples = [{ from: now, t: now, x: c.x, y: c.y }];
      if (this.g.kind !== 'pinch' && this.g.kind !== 'scroll' && this.g.kind !== 'pan3' && this.g.kind !== 'rightdrag') {
        if (this.g.kind !== 'multi-pending') {
          // Where the fingers came down; two of them again right after a two-finger tap: moving them is a
          // right-click drag.
          const l = this.lastTap2;
          this.g.ox = c.x; this.g.oy = c.y;
          this.g.armedRight = !!l && this.g.start - l.t < TAP_AGAIN_MS
            && Math.hypot(c.x - l.x, c.y - l.y) < (this.mode === 'trackpad' ? 120 : DOUBLE_TAP_PX * 2);
        }
        this.g.kind = 'multi-pending';
      }
      this.g.cx = c.x; this.g.cy = c.y; this.g.spread0 = this._spread(); this.g.spread = this.g.spread0;
      // A finger joining a pinch (lifted and put back): the zoom goes on from how the fingers are now.
      this.g.pinchSpread = this.g.spread0; this.g.pinchX = c.x; this.g.pinchY = c.y;
      this.g.lastMoveT = now;
    }
  }

  _hold() {
    const g = this.g;
    if (!g || g.kind !== 'pending' || g.moved || this.touches.size !== 1) return;
    g.holdFired = true;
    const t = [...this.touches.values()][0];
    if (this.ctx.prefs().longPress === 'left' && this.ctx.inputAllowed()) {
      g.kind = 'holddrag';
      g.holdOrigin = { x: t.x, y: t.y };
      g.moved = true; // a second finger must not turn the hold into a two-finger tap
      if (g.holding) this.held = null;
      else {
        if (this.mode === 'touch') {
          const r = this.ctx.viewport.toRemote(t.sx, t.sy);
          this._moveTo(r.nx, r.ny);
        }
        this._button(0, true);
      }
    }
    this.ctx.ripple(t.x, t.y, 'hold');
    navigator.vibrate?.(8);
  }

  _move(e) {
    if (e.pointerType !== 'touch') return;
    const t = this.touches.get(e.pointerId);
    if (!t || !this.g) return;
    e.preventDefault();
    this._moveContact(t, e.clientX, e.clientY, timeOf(e));
  }

  /** `now`: when the finger got there (timeOf). */
  _moveContact(t, x, y, now, commit = false) {
    const px = t.x, py = t.y;
    t.x = x; t.y = y; t.t = now;
    const g = this.g;
    const v = this.ctx.viewport;

    if (this.touches.size === 1 && g.kind === 'multi-pending' && Math.hypot(t.x - g.cx, t.y - g.cy) > SLOP) {
      g.moved = true; // a lingering finger can cancel a tap
    }

    if (g.kind === 'rightdrag') {
      // The pointer follows the fingers (however many are still down), with the right button held.
      const c = this._centroid();
      const dx = c.x - g.cx, dy = c.y - g.cy;
      g.cx = c.x; g.cy = c.y;
      if (this.mode === 'trackpad') this._glide(g, now, dx, dy);
      else { const r = v.toRemote(c.x, c.y); this._moveTo(r.x, r.y); }
      g.lastMoveT = now;
      return;
    }

    if (this.touches.size === 1 && (g.kind === 'pending' || g.kind === 'move' || g.kind === 'drag' || g.kind === 'holddrag' || g.kind === 'pan')) {
      let dx = t.x - px, dy = t.y - py;
      if (g.holdOrigin) {
        dx = t.x - g.holdOrigin.x; dy = t.y - g.holdOrigin.y;
        if (Math.hypot(dx, dy) < SLOP) return;
        g.holdOrigin = null;
      }
      if (g.kind === 'pending') {
        if (Math.hypot(t.x - t.sx, t.y - t.sy) < SLOP) return;
        dx = t.x - t.sx; dy = t.y - t.sy;
        clearTimeout(g.holdTimer);
        g.moved = true;
        if (!commit && this.mode === 'touch' && !g.holding && !v.zoomed &&
            now - g.start < SECOND_FINGER_MS && Math.hypot(dx, dy) < 3 * SLOP) {
          g.dragTimer ??= setTimeout(() => this._moveContact(t, t.x, t.y, t.t, true), SECOND_FINGER_MS - (performance.now() - g.start));
          return;
        }
        clearTimeout(g.dragTimer);
        if (g.holding) {
          this.held = null; // the drag owns the existing press until lift or cancellation
          g.kind = 'holddrag';
        } else if (!this.ctx.inputAllowed()) {
          g.kind = v.zoomed ? 'pan' : 'move';
        } else if (!g.holdFired && this.mode === 'trackpad') {
          g.kind = 'move';
        } else if (!g.holdFired && v.zoomed) {
          g.kind = 'pan';
        } else {
          g.kind = 'drag';
          if (this.mode === 'touch') {
            const r = v.toRemote(t.sx, t.sy);
            this._moveTo(r.nx, r.ny);
          }
          this._button(0, true);
        }
      }
      if (g.kind === 'pan') { v.panBy(dx, dy); return; }
      if (this.mode === 'trackpad') this._glide(g, now, dx, dy);
      else { const r = v.toRemote(t.x, t.y); this._moveTo(r.x, r.y); }
      g.lastMoveT = now;
      return;
    }

    if (this.touches.size >= 2) {
      this._sample(g, now);
      g.multiFrame ||= requestAnimationFrame(() => {
        g.multiFrame = 0;
        if (g === this.g && this.touches.size >= 2) this._multiMove(g, Math.max(...[...this.touches.values()].map(p => p.t)));
      });
    }
  }

  /**
   * Where the fingers' centre was, for the speed of a scroll as they lift. Kept for every report, not every frame: a
   * whole swipe can arrive between two frames of a busy page. Two fingers report separately, often less than a
   * millisecond apart: that's one place, not a leap at an absurd speed.
   */
  _sample(g, now) {
    if (g.kind !== 'multi-pending' && g.kind !== 'scroll') return;
    const s = g.samples, last = s[s.length - 1], c = this._centroid();
    if (last && g.kind === 'multi-pending' && now - last.t > FLING_MS) s.length = 0; // they rested first: that's not part of the swipe
    if (s.length && now - last.from < 4) { last.t = now; last.x = c.x; last.y = c.y; }
    else s.push({ from: now, t: now, x: c.x, y: c.y });
    while (s.length > 2 && now - s[1].t > FLING_MS) s.shift();
  }

  /** `now`: when the fingers got where they are (timeOf). */
  _multiMove(g, now) {
    const v = this.ctx.viewport;
    const points = [...this.touches.values()];
    if (g.lifted) {
      // Only parallel travel can complete a scroll. Pinching ends at the first lift,
      // so ignore any later change in spacing from the remaining finger alone.
      const { point, other, at } = g.lifted;
      if (now - at > PAIRED_LIFT_MS || !movingTogether(point, points[0])) points[0] = other;
      points.push(point);
    }
    const c = this._centroid(points), spread = this._spread(points);
    const dcx = c.x - g.cx, dcy = c.y - g.cy;
    if (g.kind === 'multi-pending') {
      // Each finger reports on its own, so halfway through a frame one finger has moved and the other not yet:
      // the centre seems to shift by half a pinch. Decide only once one kind of movement clearly leads.
      const moved = Math.hypot(dcx, dcy);
      const pinchDelta = Math.abs(spread - g.spread0);
      const pinching = points.length === 2 && pinchDelta > Math.max(12, Math.min(24, g.spread0 * 0.12))
        && pinchDelta > moved * 1.4;
      let together = true;
      if (points.length === 2) {
        const [a, b] = points;
        const ta = Math.hypot(a.x - a.mx, a.y - a.my), tb = Math.hypot(b.x - b.mx, b.y - b.my);
        const alone = Math.min(ta, tb) < FINGER_SLOP && Math.max(ta, tb) >= LONE_FINGER && pinchDelta < Math.max(ta, tb) / 2;
        together = alone || movingTogether(a, b);
        // A fingertip can roll as it lifts from an otherwise stationary two-finger tap.
        if (Math.min(ta, tb) < FINGER_SLOP && Math.max(ta, tb) <= 14) return;
        if (Math.max(ta, tb) > SLOP) g.moved = true;
        // Reports can be staggered even after both fingers start sliding. Give the
        // trailing finger two frames to catch up before switching to pinch.
        if (Math.min(ta, tb) < FINGER_SLOP || (pinching && together)) {
          g.singleMoveAt ??= now;
          if (!g.lifted && now - g.singleMoveAt < 32) return;
        }
      }
      if (pinching) g.kind = 'pinch';
      else if (together && moved > (points.length === 2 ? SCROLL_SLOP : SLOP * 2) && moved > pinchDelta * 1.2) g.kind = points.length >= 3 ? 'pan3' : g.armedRight ? 'rightdrag' : 'scroll';
      else return;
      g.pinchSpread = g.spread0; g.pinchX = g.cx; g.pinchY = g.cy; // what the picture shows so far
      if (g.kind === 'scroll') {
        // Never replay a view-only swipe as wheel events after control is granted.
        if (!this.ctx.inputAllowed()) { g.kind = 'multi-done'; g.moved = true; return; }
        if (this.mode === 'touch') {
          const r = v.toRemote(g.cx, g.cy);
          this._moveTo(r.nx, r.ny);
        } else this._sendCursor();
        this.scrollAccX = this.scrollAccY = 0;
        g.axis = Math.abs(dcx) > 2.5 * Math.abs(dcy) ? 'x' : Math.abs(dcy) > 2.5 * Math.abs(dcx) ? 'y' : null;
        g.sentStep = false;
        this.lastTap = this.lastTap2 = null;
        g.stepped = this.ctx.steppedScroll?.() ?? false;
        g.modified = !!this.ctx.mods?.hasActive();
        this.ctx.keyboard?.prepareClick();
        g.physicalModifier = this._modifierDown();
        if (g.modified) this.ctx.mods.pressForClick();
      }
      if (g.kind === 'rightdrag') {
        // Two-finger double-tap and hold, then drag: the right button goes down where the pointer is (touch
        // mode: where the fingers came down), a few points along the drag from the right-click just before.
        if (this.mode === 'touch') { const r = v.toRemote(g.cx, g.cy); this._moveTo(r.nx, r.ny); }
        this._pressRightDrag(now, dcx, dcy);
        g.cx = c.x; g.cy = c.y; g.lastMoveT = now;
        return;
      }
    }
    if (g.kind === 'pinch') {
      this._applyPinch(g, c, spread);
    } else if (g.kind === 'pan3') {
      v.panBy(dcx, dcy);
    } else if (g.kind === 'scroll') {
      this._scroll(dcx, dcy, g);
    }
    g.cx = c.x; g.cy = c.y; g.lastMoveT = now;
  }

  _applyPinch(g, c, spread) {
    const factor = g.pinchSpread > 0 && spread > 0 ? spread / g.pinchSpread : 1;
    this.ctx.pinch(factor, c.x, c.y, 'touch', c.x - g.pinchX, c.y - g.pinchY);
    g.pinchSpread = spread; g.pinchX = c.x; g.pinchY = c.y;
  }

  _scroll(dx, dy, g) {
    if (g?.axis) {
      // The first few pixels can go sideways while the fingers settle. Ignore small
      // drift, but let a sustained turn change the axis, including its momentum.
      const horizontal = g.axis === 'x';
      const along = horizontal ? dx : dy, cross = horizontal ? dy : dx;
      g.cross = Math.abs(cross) > 2.5 * Math.abs(along) ? (g.cross || 0) + cross : 0;
      if (Math.abs(g.cross) >= 2 * SCROLL_SLOP) {
        if (horizontal) dy = g.cross; else dx = g.cross;
        g.axis = horizontal ? 'y' : 'x';
        g.samples = g.samples.slice(-1);
        g.cross = this.scrollAccX = this.scrollAccY = 0;
        g.sentStep = false;
      }
    }
    if (g?.axis === 'x') dy = 0;
    if (g?.axis === 'y') dx = 0;
    const natural = this.ctx.prefs().naturalScroll !== false;
    const s = natural ? 1 : -1;
    // A zoomed-out phone view shows the desktop small, so a finger-length swipe should cover more;
    // sqrt keeps it from becoming twitchy.
    const v = this.ctx.viewport;
    const k = SCROLL_K * Math.min(3, Math.max(1, Math.sqrt(v.srcW / (v.encW * v.scale) || 1)));
    this.scrollAccX = (this.scrollAccX || 0) + -dx * k * s;
    this.scrollAccY = (this.scrollAccY || 0) + dy * k * s;
    const unit = g?.stepped ? 120 : 1;
    if (g?.stepped && !g.sentStep) {
      // Count the first notch at the gesture threshold. Keep the distance beyond it,
      // so the same swipe sends the same number of notches at any frame rate.
      const firstStep = delta => Math.sign(delta) * (unit + Math.max(0, Math.abs(delta) - SCROLL_SLOP * k));
      if (Math.abs(this.scrollAccX) > Math.abs(this.scrollAccY)) this.scrollAccX = firstStep(this.scrollAccX);
      else this.scrollAccY = firstStep(this.scrollAccY);
    }
    const sx = Math.trunc(this.scrollAccX / unit) * unit, sy = Math.trunc(this.scrollAccY / unit) * unit;
    if (!sx && !sy) return;
    this.scrollAccX -= sx; this.scrollAccY -= sy;
    if (g?.stepped) {
      // Some applications count each message as one detent, even if its magnitude is larger.
      for (let x = sx, y = sy; x || y;) {
        const wx = Math.sign(x) * unit, wy = Math.sign(y) * unit;
        this._send(P.wheel(wx, wy, true));
        x -= wx; y -= wy;
      }
      g.sentStep = true;
    } else this._send(P.wheel(sx, sy));
  }

  _up(e) {
    if (e.pointerType !== 'touch') return;
    const t = this.touches.get(e.pointerId);
    if (!t) return;
    e.preventDefault();
    // Pointerup can carry movement that was never delivered as a separate pointermove.
    const g = this.g, now = timeOf(e);
    if (g && (t.x !== e.clientX || t.y !== e.clientY || (g.kind === 'pending' && g.dragTimer))) {
      this._moveContact(t, e.clientX, e.clientY, now, true);
    }
    if (this.touches.size >= 2 && (g?.multiFrame || g?.kind === 'multi-pending')) {
      cancelAnimationFrame(g.multiFrame);
      g.multiFrame = 0;
      this._multiMove(g, now);
    } else if (g?.kind === 'multi-pending' && g.lifted) {
      // Both releases now have coordinates. Use the original centre and spacing once.
      g.cx = g.ox; g.cy = g.oy; g.spread0 = g.lifted.spread;
      this._multiMove(g, now);
    }
    this.touches.delete(e.pointerId);
    if (g?.kind === 'pan3' && this.touches.size < 3) g.kind = 'multi-done';
    if (g?.kind === 'scroll' && this.touches.size < 2) this._endScroll(g, false, now);
    if (g?.kind === 'pinch' && this.touches.size < 2) this.ctx.endPinch();
    if (!g) return;
    if (this.touches.size > 0) {
      // Keep the first lift only while a two-finger gesture is still undecided.
      if (g.kind === 'multi-pending' && g.fingers === 2) {
        const [other] = this.touches.values();
        g.lifted = { point: t, other: { ...other }, at: now, spread: g.spread0 };
      }
      // Fingers lifting one by one: recompute the reference for the remaining ones.
      const c = this._centroid();
      g.cx = c.x; g.cy = c.y; g.spread0 = g.spread = this._spread();
      g.pinchSpread = g.spread; g.pinchX = c.x; g.pinchY = c.y;
      return;
    }
    clearTimeout(g.holdTimer);
    clearTimeout(g.dragTimer);
    const dur = now - g.start;
    // A busy page can run the hold's timer before it hands over a lift that came first: that was a tap.
    const heldStill = g.holdFired && dur >= HOLD_MS;
    this.g = null;

    switch (g.kind) {
      case 'pending': {
        if (heldStill && g.holding) {
          // A tap followed by a stationary hold releases the same button.
          this._letGo();
          this.lastTap = null;
          return;
        }
        if (heldStill) {
          // Hold + release without moving = right click.
          const p = this.mode === 'trackpad' ? this._cursorClient() : { x: t.sx, y: t.sy };
          if (this.mode === 'touch') { const r = this.ctx.viewport.toRemote(t.sx, t.sy); this._moveTo(r.nx, r.ny); }
          this._click(2, p.x, p.y, 'right');
          this.lastTap = null;
          return;
        }
        if (g.moved || dur > TAP_MS + 200 || (g.holding && dur > TAP_MS)) {
          // A tap, then a touch held a moment that never dragged: the tap's click was all, not a slow double click.
          this._letGo();
          this.lastTap = null;
          return;
        }
        // A stationary second tap finishes the first click before starting the second.
        this._letGo();
        this.lastTap2 = null;
        if (this.mode === 'trackpad') {
          const p = this._cursorClient();
          this._holdClick(p.x, p.y, t.sx, t.sy);
          this.lastTap = { t: now, x: t.sx, y: t.sy };
        } else {
          // Direct: a second tap near the first reuses its position so double-clicks register.
          let x = t.sx, y = t.sy;
          if (this.lastTap && now - this.lastTap.t < MULTI_CLICK_MS && Math.hypot(x - this.lastTap.x, y - this.lastTap.y) < DOUBLE_TAP_PX) {
            x = this.lastTap.x; y = this.lastTap.y;
          }
          const r = this.ctx.viewport.toRemote(x, y);
          this._moveTo(r.nx, r.ny);
          this._holdClick(x, y, x, y);
          this.lastTap = { t: now, x, y };
        }
        return;
      }
      case 'multi-pending':
        // (Not after a finger already slid, dragged or panned: a second one joining that isn't a tap.)
        if (dur < TAP_MS + 150 && !g.moved) {
          if (g.fingers === 2) {
            // The right-click goes where the fingers came down (touch mode), between them.
            const c = { x: g.ox, y: g.oy };
            if (this.mode === 'touch') { const r = this.ctx.viewport.toRemote(c.x, c.y); this._moveTo(r.nx, r.ny); }
            const p = this.mode === 'trackpad' ? this._cursorClient() : c;
            this._click(2, p.x, p.y, 'right');
            this.lastTap = null;
            this.lastTap2 = { t: now, x: c.x, y: c.y, ...this.cursor }; // two fingers again right after: a right-click drag
            return;
          } else if (g.fingers >= 3) {
            this.ctx.toggleKeyboard();
          }
        }
        this.lastTap = null;
        this.lastTap2 = null;
        return;
      case 'drag':
      case 'holddrag':
        if (this.buttonDown) this._button(0, false);
        this.lastTap = null;
        return;
      case 'rightdrag':
        if (this.rightDown) this._button(2, false);
        this.lastTap2 = null;
        return;
      default:
        return;
    }
  }

  _modifierDown() {
    for (const code of this.ctx.keyboard?.down || []) if (isModifier(code)) return true;
    return false;
  }

  _endScroll(g, cancel = false, now = performance.now()) {
    g.kind = 'multi-done';
    g.moved = true;
    if (g.modified) {
      this.ctx.mods.releaseAfterClick();
      g.modified = false;
      return;
    }
    if (cancel || g.stepped || g.physicalModifier || this._modifierDown() || !this.ctx.inputAllowed()) return;
    const s = g.samples, from = s[0], to = s[s.length - 1];
    if (s.length < 2 || now - to.t >= FLING_FRESH_MS || to.t - from.t < 8) return; // (8: two reports of a 120 Hz screen)
    this._startInertia(g, (to.x - from.x) / (to.t - from.t), (to.y - from.y) / (to.t - from.t));
  }

  /** `vx`, `vy`: the fingers' speed as they lifted, px/ms. */
  _startInertia(g, vx, vy) {
    vx = g.axis === 'y' ? 0 : Math.max(-4, Math.min(4, vx));
    vy = g.axis === 'x' ? 0 : Math.max(-4, Math.min(4, vy));
    if (Math.hypot(vx, vy) < 0.15) return;
    let last = performance.now();
    const step = () => {
      if (!this.ctx.inputAllowed() || this._modifierDown()) { this.inertia = 0; return; }
      const now = performance.now();
      const dt = Math.min(48, now - last);
      last = now;
      const decay = Math.pow(0.94, dt / 16);
      vx *= decay; vy *= decay;
      this._scroll(vx * dt, vy * dt);
      if (Math.hypot(vx, vy) > 0.02) this.inertia = requestAnimationFrame(step);
      else this.inertia = 0;
    };
    this.inertia = requestAnimationFrame(step);
  }

  _cancel(e) {
    if (this.touches.has(e.pointerId)) this.releaseAll();
  }

  releaseAll() {
    clearTimeout(this.releaseTimer);
    this.cursorLocalAt = -Infinity;
    if (this.g?.modified) this.ctx.mods.releaseAfterClick();
    if (this.g?.kind === 'pinch') this.ctx.endPinch(true);
    if (this.g) {
      clearTimeout(this.g.holdTimer);
      clearTimeout(this.g.dragTimer);
      if (this.g.multiFrame) cancelAnimationFrame(this.g.multiFrame);
    }
    this.g = this.lastTap = this.lastTap2 = this.sentCursor = null;
    this.scrollAccX = this.scrollAccY = 0;
    if (this.held) { clearTimeout(this.held.timer); this.held = null; }
    if (this.buttonDown) this._button(0, false);
    if (this.rightDown) this._button(2, false);
    this.touches.clear();
    this._stopInertia();
  }
}
