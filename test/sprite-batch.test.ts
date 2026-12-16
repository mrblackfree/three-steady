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

  it('copies its sprites when the world matrices are updated, and uploads only what changed', () => {
    const batch = new SpriteBatch(tex(), null, { capacity: 8 });
    const s = batch.addSprite(0xff0000, 1);
    s.position.set(1.25, 2, 3);
    const scene = new THREE.Scene();
    scene.add(batch);
    // render() does this before it uploads any buffer
    scene.updateMatrixWorld();
    expect(batch.geometry.instanceCount).toBe(1);
    expect(Array.from(batch.geometry.getAttribute('iPos').array.slice(0, 3))).toEqual([1.25, 2, 3]);
    const versions = () => ['iPos', 'iScale', 'iMisc', 'iCol'].map((n) => (batch.geometry.getAttribute(n) as THREE.BufferAttribute).version);
    const v0 = versions();
    // the draw right after: already copied
    sync(batch);
    expect(versions()).toEqual(v0);
    // nothing moved: nothing to upload
    scene.updateMatrixWorld();
    expect(versions()).toEqual(v0);
    // a move uploads positions only, a fade colours only
    s.position.x = 1.5;
    scene.updateMatrixWorld();
    const v1 = versions();
    expect(v1).toEqual([v0[0] + 1, v0[1], v0[2], v0[3]]);
    s.material.opacity = 0.5;
    scene.updateMatrixWorld();
    expect(versions()).toEqual([v1[0], v1[1], v1[2], v1[3] + 1]);
  });

  it('uploads only the span of sprites that changed, and keeps a span three did not upload', () => {
    const batch = new SpriteBatch(tex(), null, { capacity: 128 });
    const sprites = Array.from({ length: 100 }, (_, i) => {
      const s = batch.addSprite();
      s.position.x = i;
      return s;
    });
    sync(batch);
    const pos = batch.geometry.getAttribute('iPos') as THREE.InstancedBufferAttribute;
    expect(pos.updateRanges).toEqual([{ start: 0, count: 300 }]);
    // three uploads and clears the ranges
    for (const n of ['iPos', 'iScale', 'iMisc', 'iCol']) (batch.geometry.getAttribute(n) as THREE.InstancedBufferAttribute).clearUpdateRanges();
    sprites[40].position.y = 1;
    sync(batch);
    expect(pos.updateRanges).toEqual([{ start: 120, count: 3 }]);
    expect((batch.geometry.getAttribute('iCol') as THREE.InstancedBufferAttribute).updateRanges).toEqual([]);
    // not drawn (ranges still there): the next copy uploads both spans, from the first change to the last
    sprites[10].position.y = 1;
    sync(batch);
    expect(pos.updateRanges).toEqual([{ start: 30, count: 93 }]);
  });

  it('uploads whole buffers once two renderers draw it (each has its own copy, the ranges are one)', () => {
    const batch = new SpriteBatch(tex(), null, { capacity: 16 });
    const sprites = Array.from({ length: 10 }, () => batch.addSprite());
    const draw = (r: object) => (batch.onBeforeRender as unknown as (r: object) => void)(r);
    const a = {}, b = {};
    draw(a);
    const pos = batch.geometry.getAttribute('iPos') as THREE.InstancedBufferAttribute;
    pos.clearUpdateRanges();
    sprites[1].position.x = 1;
    draw(a);
    expect(pos.updateRanges).toEqual([{ start: 3, count: 3 }]);
    pos.clearUpdateRanges();
    draw(b);
    const v = pos.version;
    sprites[9].position.x = 1;
    draw(a);
    // the whole buffer: renderer b never got sprite 1's change
    expect(pos.updateRanges).toEqual([]);
    expect(pos.version).toBe(v + 1);
  });

  it('uploads whole buffers from the draw a second renderer is first seen at (it may have uploaded earlier without drawing)', () => {
    const batch = new SpriteBatch(tex(), null, { capacity: 16 });
    const sprites = Array.from({ length: 10 }, () => batch.addSprite());
    const draw = (r: object) => (batch.onBeforeRender as unknown as (r: object) => void)(r);
    draw({});
    const pos = batch.geometry.getAttribute('iPos') as THREE.InstancedBufferAttribute;
    sprites[1].position.x = 1;
    batch.updateMatrixWorld();
    expect(pos.updateRanges.length).toBe(1);
    const v = pos.version;
    draw({});
    expect(pos.updateRanges).toEqual([]);
    expect(pos.version).toBe(v + 1);
  });

  it('removes a sprite without searching, and keeps the order of the others', () => {
    const batch = new SpriteBatch(tex(), null, { capacity: 4 });
    const sprites = [0, 1, 2, 3].map((i) => {
      const s = batch.addSprite();
      s.position.x = i;
      return s;
    });
    sprites[1].removeFromParent();
    sprites[1].removeFromParent();
    batch.removeSprite(sprites[3]);
    expect(batch.size).toBe(2);
    // room again for two
    const a = batch.addSprite(), b = batch.addSprite();
    a.position.x = 4;
    b.position.x = 5;
    expect(batch.size).toBe(4);
    expect(batch.addSprite() && batch.size).toBe(4);
    sync(batch);
    expect(batch.geometry.instanceCount).toBe(4);
    const xs = Array.from(batch.geometry.getAttribute('iPos').array).filter((_, i) => i % 3 === 0).slice(0, 4);
    expect(xs).toEqual([0, 2, 4, 5]);
  });

  it('reads one texture per pixel when it has one texture', () => {
    const one = new SpriteBatch(tex());
    const t = tex();
    const same = new SpriteBatch(t, t);
    const two = new SpriteBatch(tex(), tex());
    expect(one.material.defines.STEADY_ONE_MAP).toBe('');
    expect(same.material.defines.STEADY_ONE_MAP).toBe('');
    expect(two.material.defines?.STEADY_ONE_MAP).toBeUndefined();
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
