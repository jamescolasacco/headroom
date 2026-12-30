// How much of the page shows on a phone or tablet: all of it, or what the on-screen keyboard leaves. The session lays
// itself out by this, and SoftKeyboard tells from it whether a keyboard is up.
//
// Seen on iOS 26 (Safari, Home Screen app):
// - A keyboard coming up shrinks only what shows of the page (the visual viewport); the page keeps its height. When the
//   field would be covered, iOS also scrolls the page to it: innerHeight shrinks then too, clientHeight doesn't.
// - A keyboard going away starts sliding the moment its field loses focus, but the visual viewport only grows about
//   450-800 ms later. Laid out by that, the session stood in the top half of the screen until the keyboard was gone and
//   then jumped. So it takes the whole page as soon as the field lets go (`leaving`), and the keyboard slides off it.
// - While the phone turns, the visual viewport's height can be zero or negative for a moment.

/** An on-screen keyboard covers at least this much of the page (iOS counts a hardware keyboard's bar alone as 45 to 100 px). */
export const KEYBOARD_MIN = 140;
/** A keyboard whose field let go this long ago, and is still there, isn't leaving after all. */
const LEAVING_MS = 2000;

const TEXT_FIELD = 'textarea, [contenteditable]:not([contenteditable="false"]), '
  + 'input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset], [type=range], [type=color], [type=file])';
export const isTextField = el => !!el?.matches?.(TEXT_FIELD);
const bringsKeyboard = el => isTextField(el) && !el.readOnly;

const pageHeight = () => Math.max(document.documentElement?.clientHeight || 0, window.innerHeight || 0);

/** How much of the page's height an on-screen keyboard covers now, in px (0: none, or a browser that shrinks the page itself for it). */
export function keyboardHeight() {
  const vv = window.visualViewport;
  return vv ? Math.max(0, Math.round(pageHeight() - vv.height * (vv.scale || 1))) : 0;
}

export class ScreenArea {
  /** @param {object} o { signal (the session's life), onChange() (lay out again) } */
  constructor({ signal, onChange }) {
    this.onChange = onChange;
    this.leaving = 0; // the timer while a keyboard slides away
    this.frame = 0;
    this.last = null;
    const options = { signal }, changed = () => this._changed();
    window.addEventListener('resize', changed, options);
    window.visualViewport?.addEventListener('resize', changed, options);
    window.visualViewport?.addEventListener('scroll', changed, options);
    document.addEventListener('focusin', e => this._focused(e), options);
    document.addEventListener('focusout', e => this._blurred(e), options);
    signal?.addEventListener('abort', () => { this._stay(); cancelAnimationFrame(this.frame); });
    // The session began from a field on the home page (Return on its keyboard): that keyboard is on its way out.
    if (keyboardHeight() >= KEYBOARD_MIN && !bringsKeyboard(document.activeElement)) this._leaves();
  }

  /** The keyboard's height while one is up and staying (0: none, or on its way out). */
  get keyboard() {
    const px = this.leaving ? 0 : keyboardHeight();
    return px >= KEYBOARD_MIN ? px : 0;
  }

  /**
   * Where the session goes on the page: { top, left, width, height, below } in px (`below`: how much of the page's
   * bottom is out of sight under it). Null where the browser can't say (the session then fills the page).
   */
  measure() {
    const vv = window.visualViewport, page = document.documentElement;
    if (!vv) return null;
    if (this.leaving) return { top: 0, left: 0, width: page.clientWidth, height: pageHeight(), below: 0 };
    if (!(vv.height > 0) && this.last) return this.last; // mid-turn: a real size follows
    this.last = {
      top: vv.offsetTop, left: vv.offsetLeft, width: vv.width, height: vv.height,
      below: Math.max(0, page.clientHeight - vv.offsetTop - vv.height),
    };
    return this.last;
  }

  _changed() {
    if (this.leaving && keyboardHeight() < KEYBOARD_MIN) this._stay(); // it's gone
    this.onChange();
  }

  _blurred(e) {
    if (!bringsKeyboard(e.target) || bringsKeyboard(e.relatedTarget) || keyboardHeight() < KEYBOARD_MIN) return;
    this._leaves();
    this._changeSoon();
  }

  _leaves() {
    clearTimeout(this.leaving);
    this.leaving = setTimeout(() => { this.leaving = 0; this.onChange(); }, LEAVING_MS);
  }

  _focused(e) {
    if (!bringsKeyboard(e.target)) return;
    this._stay(); // on to another field: the keyboard stays up
    if (this.keyboard) this._changeSoon();
  }

  /**
   * Before the next frame, but not at once: a tap on a button takes the focus from a field between its press and its
   * click, and a button that moved in that moment doesn't get the click.
   */
  _changeSoon() {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.onChange());
  }

  _stay() {
    clearTimeout(this.leaving);
    this.leaving = 0;
  }
}
