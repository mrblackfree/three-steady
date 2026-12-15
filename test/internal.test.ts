import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { listenerOnAll, recordDisposeListeners } from '../src/internal.js';

describe('recordDisposeListeners', () => {
  it('recordings that overlap in any order leave the prototype as it was', () => {
    const P = THREE.BufferGeometry.prototype;
    const was = Object.getOwnPropertyDescriptor(P, 'addEventListener');
    const a: [object, unknown][] = [], b: [object, unknown][] = [];
    const stopA = recordDisposeListeners(P, a);
    const stopB = recordDisposeListeners(P, b);
    const g = new THREE.BufferGeometry();
    const f1 = () => {}, f2 = () => {};
    g.addEventListener('dispose', f1);
    stopA();
    g.addEventListener('dispose', f2);
    stopB();
    stopB();
    expect(a).toEqual([[g, f1]]);
    expect(b).toEqual([[g, f1], [g, f2]]);
    expect(g.hasEventListener('dispose', f1) && g.hasEventListener('dispose', f2)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(P, 'addEventListener')).toEqual(was);
  });

  it('calls a hook put on EventDispatcher after the recording started', () => {
    const P = THREE.BufferGeometry.prototype;
    const E = THREE.EventDispatcher.prototype as unknown as { addEventListener: (this: unknown, t: string, f: unknown) => void };
    const out: [object, unknown][] = [];
    const stop = recordDisposeListeners(P, out);
    const base = E.addEventListener;
    let hooked = 0;
    E.addEventListener = function (this: unknown, t: string, f: unknown) {
      hooked++;
      return base.call(this, t, f);
    };
    try {
      new THREE.BufferGeometry().addEventListener('dispose', () => {});
    } finally {
      E.addEventListener = base;
      stop();
    }
    expect(hooked).toBe(1);
    expect(out.length).toBe(1);
  });
});

describe('listenerOnAll', () => {
  it('picks the one listener on every counted object, else none', () => {
    const a = new THREE.Material(), b = new THREE.Material();
    const own = () => {}, some = () => {};
    // `some` only on a (like the shadow map's), `own` on both (like the renderer's)
    a.addEventListener('dispose', some);
    a.addEventListener('dispose', own);
    b.addEventListener('dispose', own);
    const rec: [object, unknown][] = [[a, some], [a, own], [b, own]];
    expect(listenerOnAll(rec, () => true)).toBe(own);
    // both on every counted object: no way to tell
    expect(listenerOnAll(rec, (o) => o === a)).toBe(null);
    expect(listenerOnAll([], () => true)).toBe(null);
  });
});
