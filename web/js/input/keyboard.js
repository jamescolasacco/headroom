// Physical keyboard -> host. Scancode-positional (event.code), so the host's layout decides characters and
// every shortcut works like a keyboard plugged into the host.
import * as P from '../protocol.js';
import { isApple, isTouchPrimary, hasKeyboardLock } from '../platform.js';
import { codeFromEvent, isModifier, macCmdTranslation, macOptionTranslation } from './keymap.js';
import { sheetOpen, closeSheet, toast } from '../ui/dom.js';

const missingSide = e => !e.location && (!e.code || e.code === 'Unidentified') && e.key !== 'AltGraph';

export class KeyboardInput {
  /**
   * @param {object} ctx { conn, mods (sticky modifiers), sink (textarea), clipboard, onLocalHotkey(key), onKey(code) (a key
   *   went to the computer) }
   */
  constructor(ctx) {
    this.ctx = ctx;
    this.profile = 'pc';
    this.hostOs = 'windows';
    this.enabled = false;
    this.down = new Set();          // codes we told the host are down
    this.domModifiers = new Map();  // browser modifier code before translation -> was the side unknown?
    this.physicalControls = new Set();
    this.deferred = new Map();      // modifier code -> { sent, used } (Mac profile)
    this.swallowUp = new Set();     // keys whose keyup must not be forwarded (translated chords)
    this.metaHeldKeys = new Set();  // keys pressed while Cmd held (their keyup may never arrive on macOS)
    this.pendingPaste = null;
    this.pasteTimers = new Set();
    this.lastLocks = null;
    this._onDown = e => this._keydown(e);
    this._onUp = e => this._keyup(e);
    this._onPaste = e => this._paste(e);
    this._onBlur = () => this.releaseAll();
  }

  /**
   * Profiles: 'pc' sends keys as pressed; 'mac' translates Mac shortcuts for a Windows host (⌘C → Ctrl+C…);
   * 'cmdctrl' swaps ⌘/Win and Ctrl. Auto picks by viewer and host: Mac→Windows 'mac', PC→Mac 'cmdctrl'
   * (Ctrl+C → ⌘C), and same-platform pairs 'pc'.
   */
  setProfile(p, hostOs = this.hostOs) {
    this.hostOs = hostOs || 'windows';
    const macHost = this.hostOs === 'macos';
    if (p === 'auto') this.profile = macHost ? (isApple ? 'pc' : 'cmdctrl') : (isApple ? 'mac' : 'pc');
    else this.profile = macHost && p === 'mac' ? 'pc' : p; // Windows-shortcut translation means nothing on a Mac host
  }

  get macHost() { return this.hostOs === 'macos'; }

  attach() {
    this.enabled = true;
    window.addEventListener('keydown', this._onDown, true);
    window.addEventListener('keyup', this._onUp, true);
    document.addEventListener('paste', this._onPaste, true);
    window.addEventListener('blur', this._onBlur);
  }

  detach() {
    this.releaseAll();
    this.enabled = false;
    window.removeEventListener('keydown', this._onDown, { capture: true });
    window.removeEventListener('keyup', this._onUp, { capture: true });
    document.removeEventListener('paste', this._onPaste, { capture: true });
    window.removeEventListener('blur', this._onBlur);
  }

  // ------------------------------------------------------------------ host I/O

  /** Control of the computer (and a connection): without it, nothing goes out but the release of a key it has down. */
  get allowed() { return this.ctx.inputAllowed ? !!this.ctx.inputAllowed() : true; }

  send(code, isDown) {
    if (!this.allowed && (isDown || !this.down.has(code))) return;
    if (isDown) this.down.add(code); else this.down.delete(code);
    this.ctx.conn.sendBinary(P.key(code, isDown));
  }

  /**
   * Press codes in order then release in reverse. '+X' = release everything so far, then tap X.
   * '-Shift' = temporarily lift a physically held Shift for this chord.
   */
  chord(codes) {
    if (!this.allowed) return;
    const held = [];
    const lifted = [];
    for (const c of codes) {
      if (c === '-Shift') {
        for (const s of ['ShiftLeft', 'ShiftRight']) if (this.down.has(s)) { this.send(s, false); lifted.push(s); }
        continue;
      }
      if (c.startsWith('+')) {
        while (held.length) this.send(held.pop(), false);
        this.send(c.slice(1), true); this.send(c.slice(1), false);
        continue;
      }
      if (this.down.has(c)) continue; // already physically held (e.g. Shift)
      this.send(c, true);
      held.push(c);
    }
    while (held.length) this.send(held.pop(), false);
    for (const s of lifted) this.send(s, true);
  }

  tap(code) { if (this.allowed) { this.send(code, true); this.send(code, false); } }

  /**
   * A key captured by Headroom Viewer's low-level hook (Win, Alt+Tab, PrtScn...) — the page never sees
   * these as DOM events, so they bypass the browser path and go straight to the host.
   */
  nativeKey(code, down) {
    if (!this.enabled) return;
    this._trackControl(code, down);
    const hostCode = this._mapPlain(code);
    if (!down && !this.down.has(hostCode)) return;
    if (down && !this.allowed) return;
    if (down && !isModifier(code)) this.ctx.mods?.pressForKey();
    this.send(hostCode, down);
    if (down) this.ctx.mods?.consume(code);
  }

  releaseAll() {
    // A browser paste and its delayed host shortcut belong to the same focused session.
    clearTimeout(this.pendingPaste?.timer);
    this.pendingPaste = null;
    for (const timer of this.pasteTimers) clearTimeout(timer);
    this.pasteTimers.clear();
    this.lastLocks = null;
    for (const c of [...this.down]) this.send(c, false);
    this.down.clear();
    this.domModifiers.clear();
    this.physicalControls.clear();
    this.deferred.clear();
    this.swallowUp.clear();
    this.metaHeldKeys.clear();
    this.ctx.conn.sendJson({ t: 'release' });
  }

  // ------------------------------------------------------------------ events

  _ours(e) {
    if (!this.enabled) return false;
    const t = e.target;
    if (t && t !== this.ctx.sink && t !== document.body && t.closest) {
      // A toolbar button the pointer left focused (its sheet just closed, say) doesn't keep typing from the computer:
      // the keys go there, and so does focus. Used from the keyboard (Ctrl+Alt+Shift+M), the toolbar keeps them.
      const bar = t.closest('#toolbar');
      if (bar && !bar.classList.contains('kbd') && !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !this.ctx.softKeyboardHandles?.(e)) {
        if (!isTouchPrimary && e.type === 'keydown') this.ctx.sink?.focus({ preventScroll: true });
        return true;
      }
      // Typing into our own UI (dialogs, sheets, the toolbar, the overlay's buttons) stays local.
      if (t.closest('#sheet, dialog, .local-input, #toolbar, #overlay, #extra-keys')) return false;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && t !== this.ctx.sink) return false;
    }
    if (this.ctx.softKeyboardHandles?.(e)) return false; // soft keyboard sends text instead
    return true;
  }

  _syncLocks(e) {
    if (!e.getModifierState || !this.allowed) return;
    // A Mac or iPad has no Num Lock (its browsers say it's off) and its keypad always types digits: on a PC, Num Lock on.
    const caps = e.getModifierState('CapsLock'), num = isApple || e.getModifierState('NumLock');
    const key = `${caps}|${num}`;
    if (key === this.lastLocks) return;
    this.lastLocks = key;
    this.ctx.conn.sendJson({ t: 'locks', caps, num });
  }

  _trackControl(code, down) {
    if (code !== 'ControlLeft' && code !== 'ControlRight') return;
    if (down) this.physicalControls.add(code); else this.physicalControls.delete(code);
  }

  _keydown(e) {
    if (!this.enabled) return;
    const code = codeFromEvent(e);
    // A real Ctrl down, wherever focus is (a sheet, a dialog): it's what tells a Ctrl+wheel from a trackpad pinch (mouse.js).
    if (isModifier(code)) {
      if (!this.domModifiers.has(code)) this.domModifiers.set(code, missingSide(e));
      this._trackControl(code, true);
    }
    if (!this._ours(e)) return;
    // An option sheet is open: Escape closes it (it isn't meant for the remote computer).
    if (e.key === 'Escape' && sheetOpen()) { e.preventDefault(); e.stopPropagation(); closeSheet(); return; }
    this.ctx.onUserGesture?.(e);
    // This device's own input method has the key (Japanese, Chinese, Korean...): no page can take it from it, and what
    // it makes goes to the computer as text (SoftKeyboard's input path). Sending the key as well would type it twice.
    if (e.isComposing || e.keyCode === 229) return;
    if (!code) return;

    // Local hotkeys: Ctrl+Alt+Shift+<key> never reach the host.
    if (e.ctrlKey && e.altKey && e.shiftKey && !isModifier(code)) {
      if (this.ctx.onLocalHotkey?.(code)) {
        for (const d of this.deferred.values()) d.used = true; // its Option isn't a tap of Alt on the computer
        e.preventDefault(); e.stopPropagation(); return;
      }
    }

    // Lock keys change the lock state themselves (the host toggles on the key): syncing too would toggle twice.
    if (!e.repeat && code !== 'CapsLock' && code !== 'NumLock') this._syncLocks(e);

    // Ctrl+Alt+End = Ctrl+Alt+Del on the remote (the real one never reaches applications) — RDP's convention.
    if (code === 'End' && e.ctrlKey && e.altKey && !e.shiftKey) {
      e.preventDefault();
      for (const d of this.deferred.values()) d.used = true;
      if (!e.repeat && this.allowed) this.ctx.conn.sendJson({ t: 'special', action: 'cad' });
      return;
    }

    // Caps Lock on Apple keyboards reports state changes, not presses: each transition = one tap.
    if (code === 'CapsLock' && isApple) {
      e.preventDefault();
      this.tap('CapsLock');
      return;
    }

    // Paste: let the browser fire 'paste' so we get clipboard text without a permission prompt,
    // push it to the host, then replay the shortcut (Selkies-style ordering hold).
    const pasteCombo = code === 'KeyV' && !e.altKey && (this.macHost
      ? (this.profile === 'cmdctrl' ? e.ctrlKey && !e.metaKey : e.metaKey && !e.ctrlKey)
      : (this.profile === 'pc' ? e.ctrlKey && !e.metaKey : (e.metaKey || e.ctrlKey)));
    if (pasteCombo && !e.repeat) {
      if (!this.allowed) { e.preventDefault(); return; }
      let action = this._resolve(code, e);
      // Replay as a self-contained chord: the user may release Ctrl before the replay fires.
      if (action.kind === 'key') {
        const mods = [];
        if (e.ctrlKey) mods.push(this._mapModifier(this.down.has('ControlRight') ? 'ControlRight' : 'ControlLeft'));
        if (e.metaKey) mods.push(this._mapModifier('MetaLeft'));
        if (e.shiftKey) mods.push('ShiftLeft');
        if (e.altKey) mods.push('AltLeft');
        action = { kind: 'chord', codes: [...mods, action.code] };
      }
      // The deferred Cmd was "used" by this shortcut: releasing it must not tap Win (Start menu).
      for (const d of this.deferred.values()) d.used = true;
      if (this.pendingPaste) clearTimeout(this.pendingPaste.timer);
      this.pendingPaste = { action, timer: setTimeout(() => this._flushPaste(), 150) };
      this.swallowUp.add(code);
      this.ctx.sink?.focus({ preventScroll: true });
      return; // no preventDefault
    }

    // Copy/cut: keep a gesture-privileged clipboard write waiting for the host's new clipboard.
    if ((code === 'KeyC' || code === 'KeyX') && (e.metaKey || e.ctrlKey) && !e.altKey && !e.repeat) {
      this.ctx.clipboard?.expectRemoteCopy();
    }

    e.preventDefault();
    e.stopPropagation();
    if (!isModifier(code)) this.ctx.mods?.pressForKey();
    this._perform(this._resolve(code, e), code, e);
    this.ctx.mods?.consume(code);
    this.ctx.onKey?.(code);
  }

  _keyup(e) {
    if (!this.enabled) return;
    let code = codeFromEvent(e);
    if (!code) return;
    // A keyboard can omit code and location on just one edge. Match its other edge, never a sticky or native hold.
    if (isModifier(code) && !this.domModifiers.has(code)) {
      if (missingSide(e)) {
        code = e.key + 'Right'; // no matching left key (the default)
        if (!this.domModifiers.has(code)) return;
      } else if (code.endsWith('Right')) {
        const left = code.slice(0, -5) + 'Left';
        if (this.domModifiers.get(left)) code = left;
      }
    }
    this.domModifiers.delete(code);
    this._trackControl(code, false);
    // Released in our own UI (Ctrl+Alt+Shift+M took focus to the toolbar, say): still let go of what the host has down,
    // as the host knows it (Ctrl went to a Mac as ⌘).
    if (!this._ours(e) && !this.down.has(this._mapPlain(code)) && !this.deferred.has(code)) return;
    e.preventDefault();
    if (code === 'CapsLock' && isApple) { this.tap('CapsLock'); return; }

    // Deferred modifiers (Mac profile): released without being used = a tap (Cmd alone opens Start).
    const d = this.deferred.get(code);
    if (d) {
      this.deferred.delete(code);
      const hostCode = d.sentAs || this._mapModifier(code);
      if (d.sent) this.send(hostCode, false);
      else if (!d.used) this.tap(hostCode);
      if (code.startsWith('Meta')) {
        // macOS drops keyups for keys pressed while Cmd was held: release them now.
        for (const k of this.metaHeldKeys) if (this.down.has(k)) this.send(k, false);
        this.metaHeldKeys.clear();
      }
      return;
    }
    if (this.swallowUp.delete(code)) return;
    const hostCode = this._mapPlain(code);
    if (this.down.has(hostCode)) this.send(hostCode, false);
  }

  _paste(e) {
    if (!this.enabled) return;
    const t = e.target;
    if (t && t.closest && t.closest('#sheet, dialog, .local-input')) return;
    const text = e.clipboardData?.getData('text/plain');
    e.preventDefault();
    if (!this.allowed) return;
    if (text && this.ctx.clipboard?.pushLocal(text) === 'too-large') {
      // It can't go over: pasting now would paste what the other computer had already.
      if (this.pendingPaste) { clearTimeout(this.pendingPaste.timer); this.pendingPaste = null; }
      toast('Too much text to paste (the limit is 4 MB)');
      return;
    }
    if (this.pendingPaste) {
      clearTimeout(this.pendingPaste.timer);
      const { action } = this.pendingPaste;
      this.pendingPaste = null;
      // Give the host a moment to set its clipboard before the keystroke lands.
      this._queuePaste(() => this._replay(action), text ? 40 : 0);
    } else if (text) {
      // Paste from the browser's menu: paste on the host too.
      this._queuePaste(() => this.chord([this.macHost ? 'MetaLeft' : 'ControlLeft', 'KeyV']), 40);
    }
  }

  _queuePaste(replay, delay) {
    const timer = setTimeout(() => {
      this.pasteTimers.delete(timer);
      if (this.enabled && this.allowed) replay();
    }, delay);
    this.pasteTimers.add(timer);
  }

  _flushPaste() {
    if (!this.pendingPaste) return;
    const { action } = this.pendingPaste;
    this.pendingPaste = null;
    this._replay(action);
  }

  /** Replays a held-back shortcut as a complete press (its physical keyup is swallowed). */
  _replay(action) {
    if (!this.allowed) return;
    // A quick tap's keyup already came (and was swallowed): the replay mustn't wait to swallow another one.
    const held = this.swallowUp.has('KeyV');
    this._perform(action, 'KeyV', null);
    if (action.kind === 'key' && this.down.has(action.code)) this.send(action.code, false);
    if (!held) this.swallowUp.delete('KeyV');
  }

  /**
   * A mouse button is about to go down: deferred modifiers (Mac profile) must reach the host now so
   * Cmd+click = Ctrl+click (multi-select), Option+click = Alt+click, Cmd+Shift+click, etc.
   */
  prepareClick() {
    for (const [mod, d] of this.deferred) {
      d.used = true;
      if (d.sent) continue;
      const hostCode = this.profile === 'mac' && (mod.startsWith('Meta') || mod.startsWith('OS')) ? 'ControlLeft' : this._mapModifier(mod);
      this.send(hostCode, true);
      d.sent = true;
      d.sentAs = hostCode;
    }
  }

  // ------------------------------------------------------------------ translation

  _mapModifier(code) {
    if (this.profile === 'cmdctrl') {
      if (code === 'MetaLeft' || code === 'OSLeft') return 'ControlLeft';
      if (code === 'MetaRight' || code === 'OSRight') return 'ControlRight';
      if (code === 'ControlLeft') return 'MetaLeft';
      if (code === 'ControlRight') return 'MetaRight';
    }
    if (code === 'OSLeft') return 'MetaLeft';
    if (code === 'OSRight') return 'MetaRight';
    return code;
  }

  _mapPlain(code) { return isModifier(code) ? this._mapModifier(code) : code; }

  /** Returns { kind: 'chord', codes } | { kind: 'key', code } | { kind: 'defer' } */
  _resolve(code, e) {
    if (this.profile === 'mac') {
      if (code.startsWith('Meta') || code.startsWith('OS') || code === 'AltLeft') return { kind: 'defer' };
      const cmd = [...this.deferred.keys()].some(k => k.startsWith('Meta') || k.startsWith('OS'));
      const opt = this.deferred.has('AltLeft');
      if (cmd) {
        const tr = macCmdTranslation(code, { shift: e?.shiftKey });
        if (tr) return { kind: 'chord', codes: tr, uses: 'cmd' };
      } else if (opt) {
        const tr = macOptionTranslation(code);
        if (tr) return { kind: 'chord', codes: tr, uses: 'opt' };
      }
    }
    return { kind: 'key', code: this._mapPlain(code) };
  }

  _perform(action, physicalCode, e) {
    if (action.kind === 'defer') {
      if (!this.deferred.has(physicalCode)) this.deferred.set(physicalCode, { sent: false, used: false });
      return;
    }
    if (action.kind === 'chord') {
      for (const d of this.deferred.values()) d.used = true;
      // Shift may be physically held; keep it, the chord adds the rest.
      this.chord(action.codes);
      this.swallowUp.add(physicalCode);
      return;
    }
    // A plain key: any deferred modifiers now really go down (Cmd+E -> Win+E, Option+Tab -> Alt+Tab). Not for another
    // modifier: with Cmd+Shift or Option+Shift down, the key after it still decides (Cmd+Shift+Z = Ctrl+Y,
    // Option+Shift+← = Ctrl+Shift+←, Cmd+Shift+click = Ctrl+Shift+click), and Cmd+Shift alone is no tap of Win.
    const modifier = isModifier(physicalCode);
    for (const [mod, d] of this.deferred) {
      d.used = true;
      if (!d.sent && !modifier) { this.send(this._mapModifier(mod), true); d.sent = true; }
    }
    const code = action.code;
    if (e?.repeat && !this.down.has(code) && !isModifier(code)) { /* repeat after a synthesized up */ }
    // This press's keyup goes to the host. One left to swallow from an earlier press of this key (its keyup lost while
    // Cmd was held, or already gone by when a paste replayed) would leave the key down there.
    this.swallowUp.delete(physicalCode);
    this.send(code, true);
    const metaHeld = e && e.metaKey && isApple && !isModifier(physicalCode);
    if (metaHeld) {
      // No keyup will come while Cmd is held on macOS/iPadOS: complete the press now.
      this.send(code, false);
      this.swallowUp.add(physicalCode);
      this.metaHeldKeys.add(code);
    }
  }

  // ------------------------------------------------------------------ keyboard lock (Chromium fullscreen)

  async lockSystemKeys() {
    if (!hasKeyboardLock) return false;
    try {
      await navigator.keyboard.lock(); // no args = everything, incl. Alt+Tab / Win (Chromium hooks only then)
      return true;
    } catch { return false; }
  }

  unlockSystemKeys() {
    try { navigator.keyboard?.unlock(); } catch { }
  }
}
