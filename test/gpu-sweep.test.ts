import { describe, expect, it, vi } from 'vitest';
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
    expect(sweeper.stats()).toEqual({ tracked: 2, disposed: 2, pending: 0 });
  });

  it('lets go of the buffers of disposed geometries while new ones keep coming (the queue never empties)', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 1, disposePerUpdate: 1 });
    const scene = new THREE.Scene();
    const geometries = new Set<THREE.BufferGeometry>();
    for (let i = 0; i < 400; i++) {
      scene.clear();
      // two new meshes a frame, one disposed a frame: something always waits
      for (let k = 0; k < 2; k++) {
        const g = new THREE.BoxGeometry();
        geometries.add(g);
        scene.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial()));
      }
      sweeper.update(scene, 1);
    }
    expect(sweeper.stats().disposed).toBeGreaterThan(100);
    expect(sweeper.stats().pending).toBeGreaterThan(0);
    // what it holds for the batch is no more than the buffers of what still waits (a box: 3 attributes and an index)
    const held = (sweeper as unknown as { queuedBuffers: Set<object> }).queuedBuffers.size;
    expect(held).toBeLessThanOrEqual(4 * (sweeper.stats().pending + 2));
  });

  for (const how of ['comes back', 'is kept'] as const) {
    it(`leaves a buffer shared with a geometry of the same batch that ${how}`, () => {
      const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2, disposePerUpdate: 1 });
      const scene = new THREE.Scene();
      const position = new THREE.BufferAttribute(new Float32Array(9), 3);
      const a = new THREE.BufferGeometry().setAttribute('position', position);
      const b = new THREE.BufferGeometry().setAttribute('position', position);
      if (how === 'is kept') b.userData.keep = true;
      const ma = new THREE.Mesh(a, new THREE.MeshBasicMaterial()), mb = new THREE.Mesh(b, ma.material);
      scene.add(ma, mb);
      sweeper.update(scene, 1);
      scene.remove(ma, mb);
      // three deletes the buffers of the attributes a geometry has when its dispose event goes out
      let left: string[] | null = null;
      a.addEventListener('dispose', () => (left = Object.keys(a.attributes)));
      const bGone = disposals(b);
      for (let i = 0; i < 12 && !left; i++) sweeper.update(scene, 1);
      expect(left).toEqual([]);
      if (how === 'comes back') scene.add(mb);
      for (let i = 0; i < 6; i++) sweeper.update(scene, 1);
      expect(bGone.n).toBe(0);
      expect(a.attributes.position).toBe(position);
    });
  }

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

  it('disposes a large batch a few per update, and skips what came back meanwhile', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2, disposePerUpdate: 3 });
    const scene = new THREE.Scene();
    const meshes = Array.from({ length: 8 }, () => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
    scene.add(...meshes);
    const freed = meshes.map((m) => disposals(m.geometry));
    sweeper.update(scene, 1);
    scene.remove(...meshes);
    sweeper.update(scene, 1);
    sweeper.update(scene, 1); // 2 s unseen: all 8 are due; they wait one update (one frame of draws)
    expect(freed.reduce((a, c) => a + c.n, 0)).toBe(0);
    expect(sweeper.stats().pending).toBe(8);
    sweeper.update(scene, 0.1); // 3 go now
    expect(freed.reduce((a, c) => a + c.n, 0)).toBe(3);
    expect(sweeper.stats().pending).toBe(5);
    // one of the waiting ones is back in the scene before its turn
    scene.add(meshes[7]);
    sweeper.update(scene, 1);
    sweeper.update(scene, 0);
    expect(freed[7].n).toBe(0);
    expect(freed.slice(0, 7).every((c) => c.n === 1)).toBe(true);
    expect(sweeper.stats().pending).toBe(0);
  });

  it('counts textures three keeps on objects and in the override material as in use', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 });
    const scene = new THREE.Scene();
    const morph = bigData(), spot = bigData(), override = bigData();
    const instanced = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 2);
    instanced.morphTexture = morph;
    const light = new THREE.SpotLight();
    light.map = spot;
    scene.add(instanced, light);
    scene.overrideMaterial = new THREE.MeshBasicMaterial({ map: override });
    const c = [disposals(morph), disposals(spot), disposals(override)];
    for (let i = 0; i < 6; i++) sweeper.update(scene, 1);
    expect(c.map((x) => x.n)).toEqual([0, 0, 0]);
    // geometry + three textures
    expect(sweeper.stats().tracked).toBe(4);
  });

  it('looks in sampler arrays with gaps and in custom shadow materials', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 });
    const scene = new THREE.Scene();
    const second = bigData(), depth = bigData();
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(),
      new THREE.ShaderMaterial({ uniforms: { maps: { value: [undefined, second] } } }),
    );
    mesh.customDepthMaterial = new THREE.ShaderMaterial({ uniforms: { cutout: { value: depth } } });
    scene.add(mesh);
    const c = [disposals(second), disposals(depth)];
    for (let i = 0; i < 6; i++) sweeper.update(scene, 1);
    expect(c.map((x) => x.n)).toEqual([0, 0]);
    expect(sweeper.stats().tracked).toBe(3);
  });

  it('looks in uniform structs and arrays of structs, and skips number arrays', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 });
    const scene = new THREE.Scene();
    const inStruct = bigData(), inList = bigData();
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        light: { value: { color: new THREE.Color(), shadow: inStruct } },
        layers: { value: [{ weight: 1, map: inList }] },
        weights: { value: [0.1, 0.2, 0.3] },
      },
    });
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(), mat));
    const c = [disposals(inStruct), disposals(inList)];
    for (let i = 0; i < 6; i++) sweeper.update(scene, 1);
    expect(c.map((x) => x.n)).toEqual([0, 0]);
    expect(sweeper.stats().tracked).toBe(3);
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

  it('spreads a look through a large scene over several updates', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 });
    const scene = new THREE.Scene();
    const mat = new THREE.MeshBasicMaterial();
    for (let i = 0; i < 2500; i++) scene.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
    sweeper.update(scene, 1);
    const first = sweeper.stats().tracked;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(2500);
    sweeper.update(scene, 0.01);
    sweeper.update(scene, 0.01);
    expect(sweeper.stats().tracked).toBe(2500);
    // nothing was due meanwhile
    expect(sweeper.stats().disposed).toBe(0);
  });

  it('keeps what a long look saw at its start, however long the look takes', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 1 });
    const scene = new THREE.Scene();
    const tex = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    const mat = new THREE.MeshBasicMaterial({ map: tex });
    const geos = Array.from({ length: 3000 }, () => new THREE.BufferGeometry());
    for (const g of geos) scene.add(new THREE.Mesh(g, mat));
    const gone = [tex, geos[0], geos[1]].map(disposals);
    // half-second steps: a look through 3,000 objects takes three of them, 1.5 s
    for (let i = 0; i < 12; i++) sweeper.update(scene, 0.5);
    expect(gone.map((g) => g.n)).toEqual([0, 0, 0]);
    expect(sweeper.stats().disposed).toBe(0);
  });

  it('keeps disposing while something new is found at every update', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 1, disposePerUpdate: 4 });
    const scene = new THREE.Scene();
    let mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    scene.add(mesh);
    for (let i = 0; i < 20; i++) {
      sweeper.update(scene, 1);
      // a new mesh every second: every look finds one more geometry gone
      scene.remove(mesh);
      mesh = new THREE.Mesh(new THREE.BufferGeometry(), mesh.material);
      scene.add(mesh);
    }
    expect(sweeper.stats().disposed).toBeGreaterThanOrEqual(15);
    expect(sweeper.stats().pending).toBeLessThanOrEqual(2);
  });

  it('keeps a queued geometry that a later look finds back in the scene, however long that look takes', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 1, disposePerUpdate: 1 });
    const scene = new THREE.Scene();
    const mat = new THREE.MeshBasicMaterial();
    const a = new THREE.Mesh(new THREE.BufferGeometry(), mat), b = new THREE.Mesh(new THREE.BufferGeometry(), mat);
    scene.add(a, b);
    sweeper.update(scene, 1);
    scene.remove(a, b);
    sweeper.update(scene, 1.5); // both are due: queued
    expect(sweeper.stats().pending).toBe(2);
    // b comes back at the start of a large scene: the look through it takes three updates of 0.6 s, longer than idleSeconds
    for (let i = 0; i < 2300; i++) scene.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
    scene.children.unshift(b);
    b.parent = scene;
    const gone = disposals(b.geometry);
    for (let i = 0; i < 8; i++) sweeper.update(scene, 0.6);
    expect(gone.n).toBe(0);
  });

  it('with idleSeconds 0, keeps what the look itself saw', () => {
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 0 });
    const scene = new THREE.Scene();
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    scene.add(mesh);
    const gone = disposals(mesh.geometry);
    for (let i = 0; i < 5; i++) {
      sweeper.update(scene, 1);
      sweeper.update(scene, 0);
    }
    expect(gone.n).toBe(0);
  });

  it('with watch(), a queued texture uploaded again through initTexture is kept', () => {
    const renderer = {
      render() {},
      renderBufferDirect() {},
      initTexture(t: THREE.Texture) {
        // three adds its listener only the first time
        if (!t.hasEventListener('dispose', listener)) t.addEventListener('dispose', listener);
      },
    } as unknown as THREE.WebGLRenderer;
    const listener = () => {};
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 1 }).watch(renderer);
    const t = bigData();
    renderer.initTexture(t);
    const gone = disposals(t);
    const scene = new THREE.Scene();
    sweeper.update(scene, 2); // unseen for 2 s: queued
    expect(sweeper.stats().pending).toBe(1);
    renderer.initTexture(t); // uploaded again: in use
    sweeper.update(scene, 0.01);
    expect(gone.n).toBe(0);
    sweeper.dispose();
  });

  it('with watch(), notes textures uploaded ahead of their draw (initTexture)', () => {
    const renderer = {
      render() {},
      renderBufferDirect() {},
      // three adds its dispose listener when it uploads a texture
      initTexture(t: THREE.Texture) {
        t.addEventListener('dispose', () => {});
      },
    } as unknown as THREE.WebGLRenderer;
    const sweeper = new GpuSweeper().watch(renderer);
    const t = bigData();
    renderer.initTexture(t);
    expect(sweeper.stats().tracked).toBe(1);
    sweeper.dispose();
    expect((renderer as unknown as { initTexture: unknown }).initTexture).not.toBe(undefined);
  });

  it('with watch(), keeps a texture that is set only while drawing (onBeforeRender)', () => {
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera();
    const mat = new THREE.MeshBasicMaterial();
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), mat);
    scene.add(mesh);
    const swapped = bigData();
    let uploaded = false;
    // a renderer that draws the mesh with its texture set for the draw only
    const renderer = {
      render(this: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera) {
        mat.map = swapped;
        // three adds its listener when it uploads the texture: that is how the sweeper notes it
        if (!uploaded) swapped.addEventListener('dispose', () => {});
        uploaded = true;
        this.renderBufferDirect(c, s, mesh.geometry, mat, mesh, null as unknown as THREE.GeometryGroup);
        mat.map = null;
      },
      renderBufferDirect() {},
    } as unknown as THREE.WebGLRenderer;
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 }).watch(renderer);
    const gone = disposals(swapped);
    try {
      for (let i = 0; i < 40; i++) {
        sweeper.update(scene, 0.25);
        renderer.render(scene, cam);
      }
      expect(gone.n).toBe(0);
    } finally {
      sweeper.dispose();
    }
  });

  it('with watch(), keeps a texture an onAfterRender puts back for the next draw of the same material', () => {
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera();
    const mat = new THREE.ShaderMaterial({ uniforms: { tex: { value: null } } });
    const first = new THREE.Mesh(new THREE.PlaneGeometry(), mat), second = new THREE.Mesh(new THREE.PlaneGeometry(), mat);
    scene.add(first, second);
    const temporary = bigData(), usual = bigData();
    // three adds its listener when it uploads a texture: that is how the sweeper notes them
    temporary.addEventListener('dispose', () => {});
    usual.addEventListener('dispose', () => {});
    // the first mesh draws with a texture of its own and puts the usual one back for the second
    first.onBeforeRender = () => void (mat.uniforms.tex.value = temporary);
    first.onAfterRender = () => void (mat.uniforms.tex.value = usual);
    const renderer = {
      render(this: THREE.WebGLRenderer, s: THREE.Scene, c: THREE.Camera) {
        for (const o of [first, second]) {
          o.onBeforeRender(this, s, c, o.geometry, mat, null as unknown as THREE.Group);
          this.renderBufferDirect(c, s, o.geometry, mat, o, null as unknown as THREE.GeometryGroup);
          o.onAfterRender(this, s, c, o.geometry, mat, null as unknown as THREE.Group);
        }
        // between frames the uniform holds neither: only the draws show them
        mat.uniforms.tex.value = null;
      },
      renderBufferDirect() {},
    } as unknown as THREE.WebGLRenderer;
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2, sweepable: () => true }).watch(renderer);
    const gone = disposals(usual);
    try {
      // seen in a look, then only drawn
      mat.uniforms.tex.value = usual;
      sweeper.update(scene, 1);
      sweeper.update(scene, 1);
      expect(sweeper.stats().tracked).toBe(3);
      mat.uniforms.tex.value = null;
      for (let i = 0; i < 60; i++) {
        sweeper.update(scene, 0.25);
        renderer.render(scene, cam);
      }
      expect(gone.n).toBe(0);
    } finally {
      sweeper.dispose();
    }
  });

  it('while a batch waits, looks through the scene again only when no renderer is watched', () => {
    const count = (watch: boolean) => {
      const sweeper = new GpuSweeper({ everySeconds: 2, idleSeconds: 2, disposePerUpdate: 1 });
      if (watch) sweeper.watch({ render() {}, renderBufferDirect() {} } as unknown as THREE.WebGLRenderer);
      const scene = new THREE.Scene();
      const mat = new THREE.MeshBasicMaterial();
      const meshes = Array.from({ length: 60 }, () => new THREE.Mesh(new THREE.BufferGeometry(), mat));
      scene.add(...meshes);
      sweeper.update(scene, 2);
      scene.remove(...meshes.slice(10));
      sweeper.update(scene, 2); // the 50 removed are due
      const spy = vi.spyOn(GpuSweeper.prototype as unknown as { seeObject: () => void }, 'seeObject');
      try {
        for (let i = 0; i < 20; i++) sweeper.update(scene, 0.05);
        expect(sweeper.stats().disposed).toBe(20);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
        sweeper.dispose();
      }
    };
    expect(count(true)).toBe(0);
    // scene + 10 meshes, every quarter second (3 or 4 times in one second of float steps)
    const relooked = count(false);
    expect(relooked % 11).toBe(0);
    expect(relooked).toBeGreaterThanOrEqual(33);
  });
});
