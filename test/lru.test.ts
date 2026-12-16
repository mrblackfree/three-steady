import { describe, expect, it } from 'vitest';
import { touchRecent } from '../src/lru.js';

describe('touchRecent', () => {
  it('moves the used key to the end and drops the oldest past capacity', () => {
    const m = new Map([['a', 1], ['b', 2], ['c', 3], ['d', 4]]);
    const dropped: string[] = [];
    expect(touchRecent(m, 'a', 3, undefined, (k) => dropped.push(k))).toBe(1);
    expect([...m.keys()]).toEqual(['c', 'd', 'a']);
    expect(dropped).toEqual(['b']);
  });

  it('never drops entries that are not done, nor the key just used', () => {
    const loading = new Set(['a', 'b']);
    const m = new Map([['a', 'a'], ['b', 'b'], ['c', 'c'], ['d', 'd']]);
    expect(touchRecent(m, 'd', 1, (v) => !loading.has(v))).toBe(1);
    expect([...m.keys()]).toEqual(['a', 'b', 'd']);
  });

  it('does nothing for a missing key, and only reorders within capacity', () => {
    const m = new Map([['a', 1], ['b', 2]]);
    expect(touchRecent(m, 'z', 1)).toBe(0);
    expect([...m.keys()]).toEqual(['a', 'b']);
    expect(touchRecent(m, 'a', 5)).toBe(0);
    expect([...m.keys()]).toEqual(['b', 'a']);
  });

  it('handles undefined values that are present', () => {
    const m = new Map<string, number | undefined>([['a', undefined], ['b', 2]]);
    touchRecent(m, 'a', 5);
    expect([...m.keys()]).toEqual(['b', 'a']);
  });

  it('passes only a few loading entries per call, however many are loading', () => {
    const m = new Map<number, boolean>();
    // a thousand models loading (false), then one loaded
    for (let i = 0; i < 1000; i++) m.set(i, false);
    m.set(1000, true);
    let calls = 0;
    const isDone = (v: boolean) => {
      calls++;
      return v;
    };
    touchRecent(m, 1000, 256, isDone);
    expect(calls).toBeLessThanOrEqual(32);
    expect(m.size).toBe(1001);
    // once they are loaded, those past capacity go, oldest first, 16 a call
    for (let i = 0; i < 1000; i++) m.set(i, true);
    expect(touchRecent(m, 1000, 256, isDone)).toBe(16);
    while (m.size > 256) touchRecent(m, 1000, 256, isDone);
    // (the 32 passed over went behind the others: 32…999, 0…31, 1000)
    expect(m.size).toBe(256);
    expect([...m.keys()].slice(0, 2)).toEqual([777, 778]);
    expect([...m.keys()].slice(-2)).toEqual([31, 1000]);
  });

  it('puts back only the loading entries onDrop left in the map', () => {
    const m = new Map<string, boolean>([['a', false], ['b', true], ['c', true], ['d', true]]);
    // dropping b also drops a (still loading)
    touchRecent(m, 'd', 2, (v) => v, (k) => k === 'b' && m.delete('a'));
    expect(m.has('a')).toBe(false);
    expect([...m.keys()]).toEqual(['c', 'd']);
  });

  it('does not let loads that never finish keep the finished entries behind them', () => {
    const m = new Map<number, boolean>();
    // 40 loads that never finish, first in the map
    for (let i = 0; i < 40; i++) m.set(i, false);
    for (let i = 40; i < 2000; i++) {
      m.set(i, true);
      touchRecent(m, i, 64, (v) => v);
    }
    // the finished ones past capacity went; the loading ones stay
    expect(m.size).toBeLessThanOrEqual(64 + 40);
    for (let i = 0; i < 40; i++) expect(m.has(i)).toBe(true);
    expect(m.has(1999)).toBe(true);
  });
});
