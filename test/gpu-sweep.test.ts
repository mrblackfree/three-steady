import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GpuSweeper } from '../src/gpu-sweep.js';

const bigData = () => new THREE.DataTexture(new Uint8Array(128 * 128 * 4), 128, 128);
const disposals = (o: THREE.EventDispatcher<{ dispose: object }>) => {
  const c = { n: 0 };
  o.addEventListener('dispose', () => c.n++);
  return c;
};

describe('GpuSweeper', () => {
  it('disposes what has been out of the scene longer than idleSeconds, and nothing still in it', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 5 });
    const scene = new THREE.Scene();
    const kept = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: bigData() }));
    const gone = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: bigData() }));
    scene.add(kept, gone);
    const keptGeo = disposals(kept.geometry), keptMap = disposals(kept.material.map!);
    const goneGeo = disposals(gone.geometry), goneMap = disposals(gone.material.map!);
    sweeper.update(scene, 1);
    expect(sweeper.stats().tracked).toBe(4);
    scene.remove(gone);
    for (let i = 0; i < 4; i++) sweeper.update(scene, 1);
    expect(goneGeo.n).toBe(0);
    for (let i = 0; i < 3; i++) sweeper.update(scene, 1);
    expect(goneGeo.n).toBe(1);
    expect(goneMap.n).toBe(1);
    expect(keptGeo.n).toBe(0);
    expect(keptMap.n).toBe(0);
    expect(sweeper.stats()).toEqual({ tracked: 2, disposed: 2 });
  });

  it('counts extra roots as in use and never disposes userData.keep', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 });
    const scene = new THREE.Scene();
    const away = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    const pinned = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    pinned.geometry.userData.keep = true;
    scene.add(away, pinned);
    const awayGeo = disposals(away.geometry), pinnedGeo = disposals(pinned.geometry);
    sweeper.update(scene, 1);
    scene.remove(away, pinned);
    for (let i = 0; i < 5; i++) sweeper.update(scene, 1, () => [away]);
    expect(awayGeo.n).toBe(0);
    expect(pinnedGeo.n).toBe(0);
    for (let i = 0; i < 5; i++) sweeper.update(scene, 1);
    expect(awayGeo.n).toBe(1);
    expect(pinnedGeo.n).toBe(0);
  });

  it('forgets what its owner disposed and leaves image textures alone unless asked', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 });
    const scene = new THREE.Scene();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: new THREE.Texture() }));
    scene.add(mesh);
    sweeper.update(scene, 1);
    // a plain Texture (an image texture) is not swept by default; only the geometry is tracked
    expect(sweeper.stats().tracked).toBe(1);
    mesh.geometry.dispose();
    expect(sweeper.stats().tracked).toBe(0);
    const marked = new THREE.Texture();
    marked.userData.sweep = true;
    mesh.material.map = marked;
    sweeper.update(scene, 1);
    expect(sweeper.stats().tracked).toBe(2);
  });

  it('counts the scene background and environment as in use', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 });
    const scene = new THREE.Scene();
    const background = bigData(), environment = bigData();
    scene.background = background;
    scene.environment = environment;
    const b = disposals(background), e = disposals(environment);
    for (let i = 0; i < 6; i++) sweeper.update(scene, 1);
    expect(sweeper.stats().tracked).toBe(2);
    expect(b.n + e.n).toBe(0);
    // a colour background is no texture; the old ones are out of the scene now
    scene.background = new THREE.Color(0x102030);
    scene.environment = null;
    for (let i = 0; i < 4; i++) sweeper.update(scene, 1);
    expect(b.n).toBe(1);
    expect(e.n).toBe(1);
  });

  it('looks in ShaderMaterial uniforms', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 });
    const scene = new THREE.Scene();
    const t = bigData();
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.ShaderMaterial({ uniforms: { pic: { value: t }, list: { value: [bigData()] } } }));
    scene.add(mesh);
    const c = disposals(t);
    for (let i = 0; i < 6; i++) sweeper.update(scene, 1);
    expect(c.n).toBe(0);
    expect(sweeper.stats().tracked).toBe(3);
    sweeper.dispose();
    expect(sweeper.stats().tracked).toBe(0);
  });
});
