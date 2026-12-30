// Bidirectional clipboard sync within browser rules:
//  local -> host: the 'paste' event (no prompt, every browser) + Chromium readText() on focus if already granted;
//  host -> local: writeText() when allowed, otherwise deferred to the next tap/keypress (a user gesture);
//  Cmd/Ctrl+C: a gesture-privileged ClipboardItem whose content is a promise that resolves when the host's
//  new clipboard arrives — the only way Safari lets a page write clipboard data that arrives later.

// Clipboard text goes in one WebSocket message, and every leg (the hosts, the relay) takes messages up to 16 MiB: more
// would drop the connection. Text over this isn't synced, either way (the hosts hold the same limit).
export const MAX_CLIP_BYTES = 4 * 1024 * 1024;
export function clipTooLarge(text) {
  if (text.length * 3 <= MAX_CLIP_BYTES) return false; // UTF-8 takes at most 3 bytes per UTF-16 unit
  return text.length > MAX_CLIP_BYTES || new TextEncoder().encode(text).length > MAX_CLIP_BYTES;
}

/** Windows gives text back with its own line ends. */
const lines = text => text?.replace(/\r\n/g, '\n');

export class ClipboardSync extends EventTarget {
  constructor(conn, allowed) {
    super();
    this.conn = conn;
    this.allowed = allowed;
    this.remote = '';
    this.pending = null;
    this.lastPushed = null;
    this.localSeen = null; // this device's clipboard text, as last read or written here
    this.waiting = null;
    this.revision = 0;
    this._onFocus = () => this._readLocalIfGranted();
    window.addEventListener('focus', this._onFocus);
    document.addEventListener('visibilitychange', this._onFocus);
  }

  dispose() {
    this.clear();
    window.removeEventListener('focus', this._onFocus);
    document.removeEventListener('visibilitychange', this._onFocus);
  }

  clear() {
    this.revision++;
    this.remote = '';
    this.pending = null;
    this.lastPushed = null;
    this.dispatchEvent(new CustomEvent('remote', { detail: '' }));
    if (this.waiting) {
      clearTimeout(this.waiting.timer);
      this.waiting.reject(new Error('clipboard sync ended'));
      this.waiting = null;
    }
  }

  /** Host clipboard changed. */
  onRemote(text) {
    if (!this.allowed()) return;
    this.revision++;
    this.pending = null;
    this.lastPushed = null;
    this.remote = text;
    this.dispatchEvent(new CustomEvent('remote', { detail: text }));
    // No text there (nothing copied, an image, or text too large to come over): this device's clipboard keeps what it
    // has. Writing "" would only wipe it.
    if (this.waiting) {
      clearTimeout(this.waiting.timer);
      this.waiting.revision = this.revision;
      if (text) this.waiting.resolve(text); else this.waiting.reject(new Error('no text on the other computer'));
      this.waiting = null;
      return;
    }
    if (text) this._tryWrite(text);
  }

  _tryWrite(text) {
    this.pending = text;
    if (document.hasFocus()) this.onUserGesture();
  }

  /** Call from keydown/pointerdown handlers (transient user activation). */
  async onUserGesture() {
    if (!this.allowed() || this.pending == null || !navigator.clipboard?.writeText) return;
    const revision = this.revision, text = this.pending;
    try {
      await navigator.clipboard.writeText(text);
      this.localSeen = text;
      if (revision === this.revision) this.pending = null;
    } catch { /* try again on a user gesture */ }
  }

  /** Cmd/Ctrl+C or X was just pressed (inside the keydown handler). */
  expectRemoteCopy() {
    if (!this.allowed() || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return;
    if (this.waiting) { clearTimeout(this.waiting.timer); this.waiting.reject(new Error('superseded')); }
    const p = new Promise((resolve, reject) => {
      this.waiting = { resolve, reject, timer: setTimeout(() => { this.waiting = null; reject(new Error('no clipboard change')); }, 1500) };
    });
    const request = this.waiting;
    const data = p.then(t => new Blob([t], { type: 'text/plain' }));
    data.catch(() => { }); // the browser may reject the write without reading the item
    const fallback = () => p.then(text => {
      if (request.revision === this.revision && this.allowed()) this._tryWrite(text);
    }, () => { });
    try {
      const item = new ClipboardItem({ 'text/plain': data });
      navigator.clipboard.write([item]).then(() => p).then(text => { this.localSeen = text; }).catch(fallback);
    } catch { fallback(); }
  }

  /**
   * Local clipboard text to put on the host (from paste events / manual panel). Says what happened: 'sent', 'same' (the
   * host has it already), 'off' (not allowed, or not connected right now) or 'too-large'.
   */
  pushLocal(text, { force = false } = {}) {
    if (!this.allowed() || text == null) return 'off';
    this.localSeen = text;
    this.revision++;
    this.pending = null; // a tap must never restore text from before this local copy
    if (!force && text === (this.lastPushed ?? this.remote)) return 'same';
    if (clipTooLarge(text)) return 'too-large';
    this.lastPushed = text;
    this.conn.sendJson({ t: 'clip', text });
    return 'sent';
  }

  async _readLocalIfGranted() {
    if (!this.allowed() || document.visibilityState !== 'visible' || !navigator.clipboard?.readText || !navigator.permissions) return;
    const revision = this.revision;
    try {
      const st = await navigator.permissions.query({ name: 'clipboard-read' });
      if (revision !== this.revision || !this.allowed() || st.state !== 'granted') return; // never prompt on focus
      const text = await navigator.clipboard.readText();
      if (!text || revision !== this.revision || document.visibilityState !== 'visible') return;
      // Only text copied on this device since: what it had before must not replace a newer copy from the computer
      // (which may still be waiting to be written here: now it can be).
      if (lines(text) !== lines(this.localSeen)) this.pushLocal(text); else this.onUserGesture();
    } catch { /* Safari has no clipboard-read permission name */ }
  }

  /**
   * Explicit "send my clipboard" (button): prompts in Chromium, shows the Paste callout in Safari. Resolves with the
   * text and what pushLocal did with it.
   */
  async readLocalExplicit() {
    if (!this.allowed()) throw new Error('clipboard unavailable');
    const revision = this.revision;
    const text = await navigator.clipboard.readText();
    if (revision !== this.revision || !this.allowed()) throw new Error('clipboard unavailable');
    return { text, status: this.pushLocal(text, { force: true }) };
  }
}
