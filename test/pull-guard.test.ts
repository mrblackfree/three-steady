// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { preventPullToRefresh } from '../src/pull-guard.js';

let remove: () => void = () => {};
const holds: number[] = [];

/** A box that can scroll vertically (jsdom has no layout, so the sizes are set by hand). */
function scrollBox(scrollTop: number, scrollHeight = 500, clientHeight = 100) {
  const el = document.createElement('div');
  el.style.overflowY = 'auto';
  Object.defineProperty(el, 'scrollHeight', { value: scrollHeight });
  Object.defineProperty(el, 'clientHeight', { value: clientHeight });
  Object.defineProperty(el, 'scrollWidth', { value: 100 });
  Object.defineProperty(el, 'clientWidth', { value: 100 });
  el.scrollTop = scrollTop;
  document.body.append(el);
  return el;
}

function touch(target: Element, type: 'touchstart' | 'touchmove', x: number, y: number) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'touches', { value: [{ clientX: x, clientY: y }] });
  target.dispatchEvent(e);
  return e;
}

/** A drag from (100, 100) by (dx, dy): was the page held back? */
function drag(target: Element, dx: number, dy: number) {
  touch(target, 'touchstart', 100, 100);
  return touch(target, 'touchmove', 100 + dx, 100 + dy).defaultPrevented;
}

beforeEach(() => {
  holds.length = 0;
  remove = preventPullToRefresh({ onHold: (i) => holds.push(i.scrollers) });
});
afterEach(() => {
  remove();
  document.body.innerHTML = '';
});

describe('preventPullToRefresh', () => {
  it('holds back a drag on something that cannot scroll', () => {
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    expect(drag(canvas, 0, 40)).toBe(true);
    expect(holds).toEqual([0]);
  });

  it('lets a list scroll, and holds it back at its top', () => {
    const mid = scrollBox(50);
    expect(drag(mid, 0, 40)).toBe(false);
    expect(drag(mid, 0, -40)).toBe(false);
    const top = scrollBox(0);
    expect(drag(top, 0, 40)).toBe(true);
    // upward is still free at the top
    expect(drag(top, 0, -40)).toBe(false);
    const end = scrollBox(400);
    expect(drag(end, 0, -40)).toBe(true);
  });

  it('leaves text fields alone and can be removed', () => {
    const input = document.createElement('input');
    document.body.append(input);
    expect(drag(input, 0, 40)).toBe(false);
    remove();
    const canvas = document.createElement('canvas');
    document.body.append(canvas);
    expect(drag(canvas, 0, 40)).toBe(false);
  });

  it('waits for a direction inside a list', () => {
    const box = scrollBox(0);
    touch(box, 'touchstart', 100, 100);
    expect(touch(box, 'touchmove', 100, 101).defaultPrevented).toBe(false);
    expect(touch(box, 'touchmove', 100, 130).defaultPrevented).toBe(true);
  });
});
