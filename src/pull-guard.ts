/**
 * Why this exists
 * ---------------
 * Safari and Chrome on iPhone reload the page when a downward drag pulls the page itself down past its top. For a
 * full-screen game that is a lost session from a stray swipe. In our testing, `overscroll-behavior: none` on the page
 * did not stop it on iOS, and `touch-action: none` on the root does not reach into a panel or list that can scroll:
 * there the drag belongs to the list, and when the list has nothing more to scroll that way (at its top, or too short
 * to scroll) iOS hands the drag on to the page. In the game this was taken from, one iPhone reloaded the game four
 * times in sixteen minutes while the player stood in town.
 *
 * What the guard does
 * -------------------
 * A drag that nothing under the finger can scroll in its direction is held back (`preventDefault` on `touchmove`), so
 * the page itself never moves. Panels and lists that can scroll still scroll; taps, joysticks, text fields, sliders and
 * every pointer handler are untouched (they never needed the page to move).
 *
 * The guard reads the page's layout only when a touch starts to move, and only for elements styled to scroll: a tap
 * reads nothing, and a drag over a canvas reads only computed styles (no forced layout while the game draws).
 *
 * Typical use: `if (isAppleTouch()) preventPullToRefresh()`.
 */

export interface PullGuardOptions {
  /** Called when a downward drag that would have pulled the page was held back (for your own telemetry). */
  onHold?: (info: { target: Element | null; scrollers: number }) => void;
  /** A drag shorter than this (px) has no direction yet. Default 3. */
  decidePx?: number;
}

type Scroller = { el: Element; x: boolean; y: boolean };

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

const scrolls = (overflow: string) => overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay';

/** The elements from the finger up to the page (as the touch started; reads no layout). */
function chainOf(t: EventTarget | null, out: Element[]) {
  out.length = 0;
  let el: Element | null = t instanceof Element ? t : t instanceof Node ? t.parentElement : null;
  const root = document.documentElement, body = document.body;
  for (; el && el !== root && el !== body; el = el.parentElement) out.push(el);
}

/**
 * Those of `chain` that can scroll, and along which axis. Styles first: only an element styled to scroll has its sizes
 * read (reading sizes makes the browser lay the page out first).
 */
function scrollersOf(chain: Element[]): Scroller[] {
  const out: Scroller[] = [];
  for (const el of chain) {
    const s = getComputedStyle(el);
    const ox = scrolls(s.overflowX), oy = scrolls(s.overflowY);
    if (!ox && !oy) continue;
    const sx = ox && el.scrollWidth > el.clientWidth + 1;
    const sy = oy && el.scrollHeight > el.clientHeight + 1;
    if (sx || sy) out.push({ el, x: sx, y: sy });
  }
  return out;
}

/** Can something under the finger scroll the way this drag goes? (finger down = toward the top) */
function canScroll(scrollers: Scroller[], dx: number, dy: number): boolean {
  const vertical = Math.abs(dy) >= Math.abs(dx);
  for (const s of scrollers) {
    const e = s.el;
    if (vertical && s.y && (dy > 0 ? e.scrollTop > 0 : e.scrollTop + e.clientHeight < e.scrollHeight - 1)) return true;
    // scrollLeft runs negative in a right-to-left box
    if (!vertical && s.x) {
      const left = Math.abs(e.scrollLeft);
      if (dx > 0 ? left > 0 : left + e.clientWidth < e.scrollWidth - 1) return true;
    }
  }
  return false;
}

/**
 * Stops iOS pull-to-refresh (and page rubber-banding) without stopping scrollable panels. Returns a function that
 * removes the guard.
 */
export function preventPullToRefresh(options: PullGuardOptions = {}): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  const decidePx = options.decidePx ?? 3;
  let x0 = 0;
  let y0 = 0;
  /** What can scroll under the finger: looked up at the touch's first move (null until then). */
  let scrollers: Scroller[] | null = null;
  const chain: Element[] = [];
  /** This touch's verdict: undefined until decided, then true = held back. */
  let hold: boolean | undefined;
  let target: Element | null = null;

  const onStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) {
      hold = false;
      return;
    }
    const t = e.touches[0];
    x0 = t.clientX;
    y0 = t.clientY;
    hold = undefined;
    scrollers = null;
    chain.length = 0;
    try {
      target = e.target instanceof Element ? e.target : null;
      // a text field or a slider handles its own drag
      if (target?.closest(EDITABLE)) hold = false;
      else chainOf(e.target, chain);
    } catch {
      hold = false;
    }
  };
  const onMove = (e: TouchEvent) => {
    if (hold === undefined) {
      const t = e.touches[0];
      if (!t) return;
      const dx = t.clientX - x0, dy = t.clientY - y0;
      const m = Math.max(Math.abs(dx), Math.abs(dy));
      if (!m) return;
      if (!scrollers) {
        try {
          scrollers = scrollersOf(chain);
        } catch {
          hold = false;
          return;
        }
      }
      // nothing here scrolls at all: decided at the first move; otherwise once the drag has a direction
      if (scrollers.length && m < decidePx) return;
      hold = !scrollers.length || !canScroll(scrollers, dx, dy);
      if (hold && dy > Math.abs(dx)) options.onHold?.({ target, scrollers: scrollers.length });
    }
    if (hold && e.cancelable) e.preventDefault();
  };
  window.addEventListener('touchstart', onStart, { capture: true, passive: true });
  window.addEventListener('touchmove', onMove, { capture: true, passive: false });
  return () => {
    window.removeEventListener('touchstart', onStart, { capture: true });
    window.removeEventListener('touchmove', onMove, { capture: true });
  };
}
