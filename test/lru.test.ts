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
});
