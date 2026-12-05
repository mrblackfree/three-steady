import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { SpriteBatch } from '../src/sprite-batch.js';

const tex = () => new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4);
/** What the batch does right before it is drawn. */
const sync = (b: SpriteBatch) => (b.onBeforeRender as unknown as () => void)();

describe('SpriteBatch', () => {
  it('packs only the shown, not faded sprites into the instance buffers', () => {
    const batch = new SpriteBatch(tex(), tex(), { capacity: 8 });
    const a = batch.addSprite(0xff0000, 0.5);
    const hidden = batch.addSprite(0x00ff00);
    const faded = batch.addSprite(0x0000ff, 0);
    const b = batch.addSprite(0xffffff, 1, 1);
    hidden.visible = false;
    a.position.set(1, 2, 3);
    a.scale.set(4, 5, 1);
    a.center.set(0.5, 0);
    b.position.set(-1, 0, 0);
    sync(batch);
    expect(batch.geometry.instanceCount).toBe(2);
    const pos = batch.geometry.getAttribute('iPos').array;
    const scale = batch.geometry.getAttribute('iScale').array;
    const misc = batch.geometry.getAttribute('iMisc').array;
    const col = batch.geometry.getAttribute('iCol').array;
    expect(Array.from(pos.slice(0, 6))).toEqual([1, 2, 3, -1, 0, 0]);
    expect(Array.from(scale.slice(0, 2))).toEqual([4, 5]);
    expect(Array.from(misc.slice(0, 6))).toEqual([0.5, 0, 0, 0.5, 0.5, 1]);
    expect(Array.from(col.slice(0, 4))).toEqual([1, 0, 0, 0.5]);
    // a later change shows up at the next draw
    faded.material.opacity = 1;
    sync(batch);
    expect(batch.geometry.instanceCount).toBe(3);
  });

  it('respects its capacity and lets sprites leave', () => {
    const batch = new SpriteBatch(tex(), null, { capacity: 2 });
    const a = batch.addSprite();
    batch.addSprite();
    batch.addSprite();
    expect(batch.size).toBe(2);
    a.removeFromParent();
    expect(batch.size).toBe(1);
    sync(batch);
    expect(batch.geometry.instanceCount).toBe(1);
  });

  it('is one additive, depth-free draw that ignores frustum culling', () => {
    const t = tex();
    const batch = new SpriteBatch(t);
    expect(batch.material.blending).toBe(THREE.AdditiveBlending);
    expect(batch.material.depthWrite).toBe(false);
    expect(batch.material.uniforms.map0.value).toBe(t);
    expect(batch.material.uniforms.map1.value).toBe(t);
    expect(batch.frustumCulled).toBe(false);
    let disposed = 0;
    batch.geometry.addEventListener('dispose', () => disposed++);
    batch.material.addEventListener('dispose', () => disposed++);
    batch.dispose();
    expect(disposed).toBe(2);
  });
});
