// What CSS alone cannot do for the shell on a phone (components.css, .nova-shell).
//
// The keyboard: on iOS it covers the page instead of shrinking it, and the page
// is pushed up under it, header first. While a text field has the focus and
// part of the window is covered, the shell's top and bottom edges are moved to
// the part that can be seen. With no keyboard there is no number at all.
//
// The status bar: an installed iOS app can be drawn under the clock while iOS
// says there is no inset there. It is under the clock only when the page is as
// tall as the screen; then the status bar's height is put in.

export interface Seen {
  /** The window, and the part of it that can be seen (visualViewport). */
  layoutHeight: number;
  height: number;
  offsetTop: number;
  scale: number;
  /** A text field has the focus. */
  typing: boolean;
}

/** Less than any keyboard, more than a browser's own bars coming and going. */
const KEYBOARD_MIN = 120;

/** Where the shell's edges go while a keyboard is up; null with none (or zoomed in, which is the reader's own doing). */
export function keyboardEdges(s: Seen): { top: number; bottom: number } | null {
  if (!s.typing || Math.abs(s.scale - 1) > 0.01 || s.layoutHeight - s.height < KEYBOARD_MIN) return null;
  const top = Math.max(0, Math.round(s.offsetTop));
  return { top, bottom: Math.max(0, Math.round(s.layoutHeight - s.height - top)) };
}

/** The status bar's height to keep clear of when iOS does not say it; null when it does, or when nothing is drawn over the page. */
export function unsaidStatusBar(s: { installed: boolean; insetTop: number; insetBottom: number; windowHeight: number; windowWidth: number; screenHeight: number }): number | null {
  if (!s.installed || s.insetTop > 0 || s.windowWidth > s.windowHeight || s.windowHeight < s.screenHeight) return null;
  return s.insetBottom > 0 ? 59 : 20; // with a home indicator there is a notch or an island; without, a plain bar
}

const TEXT_INPUT = 'textarea, input:not([type="radio"], [type="checkbox"], [type="button"], [type="submit"]), [contenteditable="true"]';

/** Call once, when the app starts. */
export function fitPhone(win: Window = window): void {
  const root = win.document.documentElement;
  const vv = win.visualViewport;
  const set = (name: string, px: number | null) => (px === null ? root.style.removeProperty(name) : root.style.setProperty(name, `${px}px`));

  const keyboard = () => {
    const edges = vv
      ? keyboardEdges({ layoutHeight: root.clientHeight, height: vv.height, offsetTop: vv.offsetTop, scale: vv.scale, typing: win.document.activeElement?.matches(TEXT_INPUT) === true })
      : null;
    root.toggleAttribute("data-nova-keyboard", edges !== null);
    set("--nova-keyboard-top", edges?.top ?? null);
    set("--nova-keyboard-bottom", edges?.bottom ?? null);
  };
  vv?.addEventListener("resize", keyboard);
  vv?.addEventListener("scroll", keyboard);
  win.document.addEventListener("focusin", keyboard);
  win.document.addEventListener("focusout", keyboard);

  // Only iOS has this property, and only in an installed app is it true.
  if ((win.navigator as Navigator & { standalone?: boolean }).standalone !== true) return;
  const statusBar = () => {
    if (root.hasAttribute("data-nova-keyboard")) return; // not in the middle of a sentence
    const probe = win.document.createElement("div");
    probe.style.cssText = "position:fixed;visibility:hidden;padding:env(safe-area-inset-top,0px) 0 env(safe-area-inset-bottom,0px)";
    root.append(probe);
    const style = win.getComputedStyle(probe);
    const [insetTop, insetBottom] = [parseFloat(style.paddingTop) || 0, parseFloat(style.paddingBottom) || 0];
    probe.remove();
    set("--nova-status-bar", unsaidStatusBar({ installed: true, insetTop, insetBottom, windowHeight: win.innerHeight, windowWidth: win.innerWidth, screenHeight: win.screen.height }));
  };
  statusBar();
  win.addEventListener("resize", statusBar);
}
