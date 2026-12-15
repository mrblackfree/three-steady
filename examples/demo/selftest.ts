// Browser self-tests for the parts of three-steady that need a real WebGL context.
// Open /selftest.html in the demo server; scripts/browser-check.mjs runs it headless and reads window.__steady.
import * as THREE from 'three';
import {
  CompileBudget,
  GpuSweeper,
  SpriteBatch,
  guardContextLoss,
  keepPrograms,
  preventPullToRefresh,
  rollPointLights,
  singlePassGlows,
  unrollPointLights,
  warmScene,
} from '../../src/index.js';

// before any material exists
singlePassGlows();

interface Result {
  name: string;
  ok: boolean;
  detail: string;
}
const results: Result[] = [];
const out = document.getElementById('out')!;
const log = (r: Result) => {
  results.push(r);
  out.textContent += `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}\n`;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));

function makeRenderer(size = 64) {
  const r = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true });
  r.setSize(size, size, false);
  r.setPixelRatio(1);
  document.getElementById('canvases')!.append(r.domElement);
  return r;
}
const camera = () => {
  const c = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  c.position.set(0, 0, 4);
  return c;
};
const programOf = (r: THREE.WebGLRenderer, m: THREE.Material) => (r.properties.get(m) as { currentProgram?: object }).currentProgram;
const programCount = (r: THREE.WebGLRenderer) => r.info.programs?.length ?? 0;

async function test(name: string, fn: () => Promise<string> | string) {
  try {
    log({ name, ok: true, detail: await fn() });
  } catch (e) {
    log({ name, ok: false, detail: e instanceof Error ? e.message : String(e) });
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/* ---------- point lights in a loop: same pixels, loop in the shader ---------- */

function litScene() {
  const scene = new THREE.Scene();
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1.2, 48, 32), new THREE.MeshStandardMaterial({ color: 0xbbbbbb, roughness: 0.4, metalness: 0.1 }));
  scene.add(mesh);
  const colors = [0xff4040, 0x40ff40, 0x4040ff, 0xffff40, 0xff40ff, 0x40ffff, 0xffffff, 0xff8800];
  colors.forEach((c, i) => {
    const l = new THREE.PointLight(c, 6, 10);
    const a = (i / colors.length) * Math.PI * 2;
    l.position.set(Math.cos(a) * 2.2, Math.sin(a * 2) * 1.2, Math.sin(a) * 2.2 + 1);
    scene.add(l);
  });
  return { scene, mesh };
}
function pixels(r: THREE.WebGLRenderer) {
  const gl = r.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return px;
}

await test('rollPointLights: 8 point lights in a loop give the same image', () => {
  const cam = camera();
  const a = makeRenderer(96);
  const A = litScene();
  a.render(A.scene, cam);
  const before = pixels(a);
  assert(rollPointLights(), 'rollPointLights() returned false on this three.js');
  const b = makeRenderer(96);
  const B = litScene();
  b.render(B.scene, cam);
  const after = pixels(b);
  let max = 0, lit = 0;
  for (let i = 0; i < before.length; i++) {
    max = Math.max(max, Math.abs(before[i] - after[i]));
    if (i % 4 === 0 && before[i] + before[i + 1] + before[i + 2] > 60) lit++;
  }
  // the shader really has the loop
  const gl = b.getContext();
  const prog = programOf(b, B.mesh.material) as { program: WebGLProgram } | undefined;
  assert(prog, 'no program');
  const src = gl.getAttachedShaders(prog.program)!.map((s) => gl.getShaderSource(s) ?? '').join('\n');
  // (three writes the light count into the source: NUM_POINT_LIGHTS becomes 8)
  assert(/for \( int i = 0; i < 8; i \+\+ \) \{\s*pointLight = pointLights\[ i \];/.test(src), 'loop not in the compiled shader');
  // the loop branch is the one compiled: no point light casts a shadow (three's unrolled copy stays as the #elif)
  assert(/#if \( 8 > 0 \) && defined\( RE_Direct \) && !\( defined\( USE_SHADOWMAP \) && 0 > 0 \)/.test(src), 'the loop branch is not the active one');
  assert(lit > 500, `scene too dark to compare (${lit} lit pixels)`);
  assert(max <= 2, `pixels differ by up to ${max}`);
  unrollPointLights();
  return `${lit} lit pixels, largest channel difference ${max}/255; compiled fragment shader contains the loop`;
});

/* ---------- program keeper ---------- */

await test('ProgramKeeper: a disposed material’s program is reused, not linked again', async () => {
  const cam = camera();
  const run = (keep: boolean) => {
    const r = makeRenderer();
    const keeper = keep ? keepPrograms(r) : null;
    const scene = new THREE.Scene();
    scene.add(new THREE.AmbientLight(0xffffff, 1));
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ color: 0xff0000 }));
    scene.add(mesh);
    r.render(scene, cam);
    const first = programOf(r, mesh.material);
    const shader = () => new THREE.ShaderMaterial({ vertexShader: 'void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}', fragmentShader: 'void main(){gl_FragColor=vec4(1.0,0.5,0.0,1.0);}' });
    const fx = new THREE.Mesh(new THREE.PlaneGeometry(), shader());
    scene.add(fx);
    r.render(scene, cam);
    const firstFx = programOf(r, fx.material);
    // an effect ends and a new one starts with the same shaders
    mesh.material.dispose();
    fx.material.dispose();
    scene.remove(mesh, fx);
    r.render(scene, cam);
    const between = programCount(r);
    mesh.material = new THREE.MeshStandardMaterial({ color: 0x00ff00 });
    fx.material = shader();
    scene.add(mesh, fx);
    r.render(scene, cam);
    const result = {
      sameStd: programOf(r, mesh.material) === first,
      sameFx: programOf(r, fx.material) === firstFx,
      between,
      stats: keeper?.stats(),
      idleBefore: 0,
      idleAfter: 0,
    };
    if (keeper) {
      // everything gone for good: releaseIdle lets the idle programs go
      mesh.material.dispose();
      scene.remove(mesh, fx);
      r.render(scene, cam);
      result.idleBefore = programCount(r);
      keeper.releaseIdle();
      result.idleAfter = programCount(r);
      keeper.dispose();
      assert(!keeper.stats().on, 'still on after dispose');
    }
    return result;
  };
  const off = run(false), on = run(true);
  assert(!off.sameStd && !off.sameFx, 'control: three.js reused the programs on its own (test is not meaningful)');
  assert(on.sameStd, 'MeshStandardMaterial program was linked again');
  assert(on.sameFx, 'ShaderMaterial program was linked again');
  assert(on.between > off.between, 'programs were not held while unused');
  assert(on.idleAfter < on.idleBefore, `releaseIdle freed nothing (${on.idleBefore} → ${on.idleAfter})`);
  return `without keeper both programs were linked again; with keeper both were reused (programs alive while unused: ${on.between} vs ${off.between}; releaseIdle ${on.idleBefore} → ${on.idleAfter})`;
});

await test('ProgramKeeper: kept ShaderMaterial sources make room for new ones and expire after idleMs', async () => {
  const r = makeRenderer();
  const cam = camera();
  const keeper = keepPrograms(r, { maxShaderSources: 2, idleMs: 300, sweepMs: 0 });
  const scene = new THREE.Scene();
  const shader = (rgb: string) =>
    new THREE.ShaderMaterial({ vertexShader: 'void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}', fragmentShader: `void main(){gl_FragColor=vec4(${rgb},1.0);}` });
  const mesh = new THREE.Mesh<THREE.BufferGeometry, THREE.Material>(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial());
  scene.add(mesh);
  const texts = ['1.0,0.0,0.0', '0.0,1.0,0.0', '0.0,0.0,1.0'];
  const first: object[] = [];
  // a kept material is not really disposed, so its 'dispose' event has not fired
  const freed = [0, 0, 0];
  texts.forEach((rgb, i) => {
    const m = shader(rgb);
    m.addEventListener('dispose', () => freed[i]++);
    mesh.material = m;
    r.render(scene, cam);
    first.push(programOf(r, m)!);
    m.dispose();
  });
  const afterThree = [...freed];
  // the two used last are still findable: drawing them again links nothing
  const again = [1, 2].map((i) => {
    const m = shader(texts[i]);
    mesh.material = m;
    r.render(scene, cam);
    const same = programOf(r, m) === first[i];
    m.dispose();
    return same;
  });
  mesh.material = new THREE.MeshBasicMaterial();
  await sleep(400);
  r.render(scene, cam);
  const afterIdle = [...freed];
  keeper.dispose();
  assert(afterThree.join() === '1,0,0', `after three texts with room for two, freed ${afterThree} (expected 1,0,0: the oldest makes room)`);
  assert(again.every(Boolean), `the two kept texts were linked again (${again})`);
  assert(afterIdle.join() === '1,1,1', `after idleMs, freed ${afterIdle} (expected 1,1,1)`);
  return 'oldest kept text made room for the newest; both kept texts reused; all let go after idleMs';
});

await test('ProgramKeeper: links no program of its own, and still keeps', () => {
  const r = makeRenderer();
  const gl = r.getContext();
  let links = 0;
  const link = gl.linkProgram;
  gl.linkProgram = function (this: WebGL2RenderingContext, program: WebGLProgram) {
    links++;
    return link.call(this, program);
  };
  const keeper = keepPrograms(r);
  const atStart = links;
  const cam = camera();
  const scene = new THREE.Scene();
  const mesh = new THREE.Mesh<THREE.BufferGeometry, THREE.Material>(new THREE.PlaneGeometry(), new THREE.MeshLambertMaterial());
  scene.add(mesh);
  r.render(scene, cam);
  const first = programOf(r, mesh.material);
  mesh.material.dispose();
  mesh.material = new THREE.MeshLambertMaterial();
  r.render(scene, cam);
  const same = programOf(r, mesh.material) === first;
  gl.linkProgram = link;
  keeper.dispose();
  r.forceContextLoss();
  assert(atStart === 0, `keepPrograms linked ${atStart} program(s) of its own when it started`);
  assert(first && same, 'the disposed material’s program was linked again');
  return 'no link when the keeper starts; the first real material taught it the handler and its program was kept';
});

await test('ProgramKeeper: learns the renderer’s handler, not the shadow map’s (alpha-tested caster)', () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const keeper = keepPrograms(r);
  const cam = camera();
  const scene = new THREE.Scene();
  const light = new THREE.DirectionalLight(0xffffff, 1);
  light.castShadow = true;
  light.position.set(0, 0, 5);
  scene.add(light);
  const map = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  map.needsUpdate = true;
  // three's shadow map puts its own dispose listener on this material before the renderer compiles it
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial({ map, alphaTest: 0.5 }));
  mesh.castShadow = true;
  scene.add(mesh);
  r.render(scene, cam);
  const linked = programCount(r);
  mesh.material.dispose();
  scene.remove(mesh);
  r.render(scene, cam);
  const held = programCount(r);
  keeper.releaseIdle();
  const after = programCount(r);
  keeper.dispose();
  r.forceContextLoss();
  assert(held === linked, `the keeper did not hold the programs (${linked} → ${held})`);
  assert(after < held, `releaseIdle let no program go (${held} → ${after}): the keeper took another listener for the renderer’s`);
  return `programs ${linked}, held after dispose ${held}, after releaseIdle ${after}`;
});

await test('ProgramKeeper: each renderer keeps its own shader texts', () => {
  const a = makeRenderer(), b = makeRenderer();
  const cam = camera();
  const ka = keepPrograms(a, { sweepMs: 0 }), kb = keepPrograms(b, { sweepMs: 0 });
  const shader = () =>
    new THREE.ShaderMaterial({ vertexShader: 'void main(){gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}', fragmentShader: 'void main(){gl_FragColor=vec4(0.25,0.5,0.75,1.0);}' });
  const draw = (r: THREE.WebGLRenderer, m: THREE.Material) => {
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(), m));
    r.render(scene, cam);
    return programOf(r, m);
  };
  // renderer A keeps the text first
  const ma = shader();
  draw(a, ma);
  ma.dispose();
  // renderer B draws and disposes its own material with the same text
  const mb = shader();
  const first = draw(b, mb);
  mb.dispose();
  // B's next material with that text finds B's program
  const mb2 = shader();
  const again = draw(b, mb2);
  mb2.dispose();
  ka.dispose();
  kb.dispose();
  a.forceContextLoss();
  b.forceContextLoss();
  assert(first && again === first, 'renderer B linked the shader again: only renderer A kept the text');
  return 'renderer B reused its program while renderer A kept the same text';
});

await test('ProgramKeeper: a program used between two sweeps is not let go as if idle all along', async () => {
  const r = makeRenderer();
  const cam = camera();
  const keeper = keepPrograms(r, { idleMs: 500, sweepMs: 400 });
  const scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xffffff, 1), new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
  // a short effect: drawn once, then disposed
  const effect = () => {
    const fx = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshLambertMaterial({ color: 0xffaa00 }));
    scene.add(fx);
    r.render(scene, cam);
    const p = programOf(r, fx.material);
    scene.remove(fx);
    fx.material.dispose();
    fx.geometry.dispose();
    return p;
  };
  const first = effect();
  await sleep(420);
  r.render(scene, cam); // a sweep: the effect's program is idle now
  await sleep(150);
  effect(); // used again, between two sweeps
  await sleep(400);
  r.render(scene, cam); // a sweep 550 ms after the first one, 400 ms after the last use
  const again = effect();
  keeper.dispose();
  assert(first, 'no program');
  assert(again === first, 'the program was let go 0.4 s after it was last used (idleMs is 0.5 s) and linked again');
  return 'a program last used 0.4 s ago was kept (idleMs 0.5 s) and reused';
});

await test('ProgramKeeper: idle programs are let go a few per sweep, releaseIdle lets the rest go at once', () => {
  const r = makeRenderer();
  const cam = camera();
  const keeper = keepPrograms(r, { maxIdle: 0, sweepMs: 0, releasePerSweep: 2 });
  const scene = new THREE.Scene();
  // seven effects with their own programs, drawn together, then all disposed: seven idle programs at once
  const effects = Array.from({ length: 7 }, (_, i) => {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_FX: i };
    return new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
  });
  scene.add(...effects);
  r.render(scene, cam);
  scene.remove(...effects);
  for (const e of effects) e.material.dispose();
  const counts = [programCount(r)];
  for (let i = 0; i < 2; i++) {
    r.render(scene, cam);
    counts.push(programCount(r));
  }
  const drops = counts.slice(1).map((c, i) => counts[i] - c);
  keeper.releaseIdle();
  const afterAll = programCount(r);
  keeper.dispose();
  assert(drops.every((d) => d <= 2), `a sweep let go of ${Math.max(...drops)} programs (releasePerSweep 2)`);
  assert(drops.some((d) => d > 0), 'no sweep let go of anything');
  assert(afterAll < counts[counts.length - 1], 'releaseIdle let nothing go');
  return `programs per render: ${counts.join(' → ')} (at most 2 let go per sweep), releaseIdle → ${afterAll}`;
});

/* ---------- context guard ---------- */

await test('guardContextLoss: no exception in the gap before webglcontextlost, onGone retries, restore works', async () => {
  const cam = camera();
  const freshScene = () => {
    const s = new THREE.Scene();
    s.add(new THREE.Mesh(new THREE.TorusKnotGeometry(0.6, 0.2), new THREE.MeshNormalMaterial()));
    return s;
  };
  // The gap as Safari has it: the context is lost (isContextLost() true, createShader() null) but the
  // 'webglcontextlost' event has not been dispatched yet. Chrome dispatches it too early to show the gap, so the
  // context is made to look that way here.
  const inGap = (r: THREE.WebGLRenderer, fn: () => void) => {
    const gl = r.getContext() as WebGL2RenderingContext & Record<string, unknown>;
    const own = { isContextLost: gl.isContextLost, createShader: gl.createShader, createProgram: gl.createProgram };
    gl.isContextLost = () => true;
    gl.createShader = () => null;
    gl.createProgram = () => null as unknown as WebGLProgram;
    try {
      fn();
    } finally {
      Object.assign(gl, own);
    }
  };
  const draw = (r: THREE.WebGLRenderer) => {
    try {
      inGap(r, () => r.render(freshScene(), cam));
      return 'no exception';
    } catch (e) {
      return e instanceof Error ? e.name : 'exception';
    }
  };
  const control = draw(makeRenderer());
  const guarded = makeRenderer();
  const gapGuard = guardContextLoss(guarded);
  const withGuard = draw(guarded);
  gapGuard.dispose();
  assert(control !== 'no exception', 'control: three.js did not throw in the gap (test is not meaningful)');
  assert(withGuard === 'no exception', `render threw in the gap: ${withGuard}`);

  const r = makeRenderer();
  let gone = 0, restored = 0;
  const guard = guardContextLoss(r, {
    waitMs: 150,
    retryMs: 80,
    onGone: () => (++gone < 2 ? false : undefined),
    onRestored: () => restored++,
  });
  const ext = r.getContext().getExtension('WEBGL_lose_context')!;
  ext.loseContext();
  let threw = false;
  try {
    r.render(freshScene(), cam);
    r.compile(freshScene(), cam);
  } catch {
    threw = true;
  }
  assert(!threw, 'render threw during the loss');
  assert(guard.lost, 'guard does not report the loss');
  await sleep(400);
  assert(gone === 2, `onGone ran ${gone} times (expected 2: "not now", then handled)`);
  ext.restoreContext();
  for (let i = 0; i < 50 && restored === 0; i++) await sleep(20);
  assert(restored === 1, 'onRestored did not run');
  assert(!guard.lost, 'still lost after restore');
  const s = freshScene();
  r.render(s, cam);
  const m = (s.children[0] as THREE.Mesh).material as THREE.Material;
  assert(programOf(r, m), 'no program after restore');
  guard.dispose();
  return `in the loss gap: without guard ${control}, with guard ${withGuard}; real loss: onGone asked ${gone}×, restored and drawing again`;
});

/* ---------- compile budget ---------- */

await test('CompileBudget: at most 2 new programs per frame, everything drawn in the end', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  scene.add(new THREE.AmbientLight(0xffffff, 1));
  const mats: THREE.Material[] = [];
  for (let i = 0; i < 9; i++) {
    const m = new THREE.MeshStandardMaterial({ color: 0x8888ff });
    m.defines = { STEADY_VARIANT: i };
    mats.push(m);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), m);
    mesh.position.set((i % 3) - 1, Math.floor(i / 3) - 1, 0);
    scene.add(mesh);
  }
  const budget = new CompileBudget({ perFrame: 2, slowFrameMs: 1e9 });
  budget.start();
  budget.stop(); // ends by itself once nothing waits
  const perFrame: number[] = [];
  for (let f = 0; f < 20 && budget.active; f++) {
    const before = programCount(r);
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    perFrame.push(programCount(r) - before);
    assert(mats.every((m) => m.visible), 'a material was left hidden after the frame');
    await frame();
  }
  assert(!budget.active, 'budget never finished');
  assert(Math.max(...perFrame) <= 2, `a frame compiled ${Math.max(...perFrame)} programs`);
  assert(mats.every((m) => programOf(r, m)), 'some material never got a program');
  return `programs compiled per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: materials behind the camera are still limited once the camera turns to them', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const mats: THREE.Material[] = [];
  for (let i = 0; i < 8; i++) {
    const m = new THREE.MeshBasicMaterial({ color: 0x88ff88 });
    m.defines = { STEADY_BEHIND: i };
    mats.push(m);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), m);
    // behind the camera (it looks down -z from z = 4)
    mesh.position.set((i - 3.5) * 0.6, 0, 10);
    scene.add(mesh);
  }
  const budget = new CompileBudget({ perFrame: 2, slowFrameMs: 1e9 });
  budget.start();
  const step = () => {
    const before = programCount(r);
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    return programCount(r) - before;
  };
  for (let f = 0; f < 6; f++) {
    step();
    await frame();
  }
  cam.lookAt(0, 0, 10);
  const perFrame: number[] = [];
  for (let f = 0; f < 12 && !mats.every((m) => programOf(r, m)); f++) {
    perFrame.push(step());
    await frame();
  }
  budget.stop();
  assert(mats.every((m) => programOf(r, m)), 'some material never got a program');
  assert(Math.max(...perFrame) <= 2, `after the camera turned, a frame compiled ${Math.max(...perFrame)} programs`);
  return `after the camera turned: ${perFrame.join(', ')} programs per frame`;
});

await test('CompileBudget: a material its mesh never draws does not hold the others up', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 1 });
  const scene = new THREE.Scene();
  // material 0 is in the array but no group draws it
  const geo = new THREE.PlaneGeometry();
  geo.clearGroups();
  geo.addGroup(0, Infinity, 1);
  const unused = new THREE.MeshBasicMaterial();
  unused.defines = { STEADY_UNUSED: 1 };
  const used = new THREE.MeshBasicMaterial({ color: 0xff0000 });
  used.defines = { STEADY_USED: 1 };
  scene.add(new THREE.Mesh(geo, [unused, used]));
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  budget.start();
  let frames = 0;
  while (frames < 5 && !programOf(r, used)) {
    draw();
    frames++;
  }
  budget.stop();
  draw();
  const stillOn = budget.active;
  budget.stop();
  r.forceContextLoss();
  assert(programOf(r, used), `the drawn material got no program in ${frames} frames (perFrame 1)`);
  assert(!stillOn, 'stop() did not finish');
  return `drawn material compiled in frame ${frames}; stop() finished`;
});

await test('CompileBudget: new geometries go to the GPU a few megabytes a frame', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 2 * 1024 * 1024 });
  const scene = new THREE.Scene();
  const mat = new THREE.MeshBasicMaterial();
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  // a first small geometry while the budget is idle (it learns how the renderer marks uploaded geometries)
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), mat));
  draw();
  // six geometries of 1 MiB each (all at the origin, in view)
  const big = () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(87381 * 3), 3));
    return g;
  };
  for (let i = 0; i < 6; i++) scene.add(new THREE.Mesh(big(), mat));
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = r.info.memory.geometries;
    draw();
    perFrame.push(r.info.memory.geometries - before);
  }
  budget.stop();
  draw();
  const total = perFrame.reduce((a, b) => a + b, 0);
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 2, `a frame uploaded ${Math.max(...perFrame)} geometries of 1 MiB (budget 2 MiB): ${perFrame.join(', ')}`);
  assert(total === 6, `only ${total} of 6 geometries were uploaded: ${perFrame.join(', ')}`);
  return `geometries uploaded per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: new textures go to the GPU a few megabytes a frame', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 2 * 1024 * 1024 });
  const scene = new THREE.Scene();
  // 1 MiB textures; their programs are made first, before the pictures arrive
  const textures = Array.from({ length: 6 }, () => new THREE.DataTexture(new Uint8Array(512 * 512 * 4), 512, 512));
  for (const t of textures) scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshBasicMaterial({ map: t })));
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  const before0 = r.info.memory.textures;
  for (const t of textures) t.needsUpdate = true;
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = r.info.memory.textures;
    draw();
    perFrame.push(r.info.memory.textures - before);
  }
  budget.stop();
  draw();
  const total = r.info.memory.textures - before0;
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 2, `a frame uploaded ${Math.max(...perFrame)} textures of 1 MiB (budget 2 MiB): ${perFrame.join(', ')}`);
  assert(total === 6, `only ${total} of 6 textures were uploaded`);
  return `textures uploaded per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: a material on an instanced mesh for the first time waits for its turn', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 1 });
  const scene = new THREE.Scene();
  const mats = Array.from({ length: 4 }, (_, i) => {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_VARIANT: i };
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m));
    return m;
  });
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  const plain = programCount(r);
  // the same materials on instanced meshes: four new programs
  for (const m of mats) scene.add(new THREE.InstancedMesh(new THREE.PlaneGeometry(0.2, 0.2), m, 2));
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = programCount(r);
    draw();
    perFrame.push(programCount(r) - before);
  }
  budget.stop();
  draw();
  const made = programCount(r) - plain;
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame compiled ${Math.max(...perFrame)} instancing programs (perFrame 1): ${perFrame.join(', ')}`);
  assert(made === 4, `${made} instancing programs instead of 4`);
  return `instancing programs per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: a new light makes lit materials compile again a few per frame', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 2 });
  const scene = new THREE.Scene();
  const light = new THREE.PointLight(0xffffff, 5);
  light.position.set(0, 0, 2);
  scene.add(light);
  for (let i = 0; i < 6; i++) {
    const m = new THREE.MeshLambertMaterial();
    m.defines = { STEADY_LIT: i };
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m));
  }
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  budget.start();
  draw();
  const lit = programCount(r);
  // one more light: every lit material needs a new program
  const second = new THREE.PointLight(0xff0000, 5);
  second.position.set(1, 0, 2);
  scene.add(second);
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = programCount(r);
    draw();
    perFrame.push(programCount(r) - before);
  }
  budget.stop();
  draw();
  const made = programCount(r) - lit;
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 2, `a frame compiled ${Math.max(...perFrame)} programs after the light came (perFrame 2): ${perFrame.join(', ')}`);
  assert(made === 6, `${made} programs for two lights instead of 6`);
  return `programs per frame after a second light: ${perFrame.join(', ')}`;
});

await test('CompileBudget: started before the renderer’s first draw, new geometries still wait', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 2 * 1024 * 1024 });
  const scene = new THREE.Scene();
  const mat = new THREE.MeshBasicMaterial();
  for (let i = 0; i < 6; i++) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(87381 * 3), 3));
    scene.add(new THREE.Mesh(g, mat));
  }
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = r.info.memory.geometries;
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    perFrame.push(r.info.memory.geometries - before);
  }
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 2, `a frame uploaded ${Math.max(...perFrame)} geometries of 1 MiB (budget 2 MiB): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((a, b) => a + b, 0) === 6, `not all 6 geometries were uploaded: ${perFrame.join(', ')}`);
  return `geometries uploaded per frame from the very first: ${perFrame.join(', ')}`;
});

await test('CompileBudget: a texture the program does not sample does not hold the others up', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 2 * 1024 * 1024 });
  const scene = new THREE.Scene();
  // clearcoat 0: three never samples (or uploads) its 4 MiB clearcoat map
  const unused = new THREE.DataTexture(new Uint8Array(1024 * 1024 * 4), 1024, 1024);
  unused.needsUpdate = true;
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshPhysicalMaterial({ clearcoat: 0, clearcoatMap: unused })));
  const textures = Array.from({ length: 3 }, () => new THREE.DataTexture(new Uint8Array(512 * 512 * 4), 512, 512));
  for (const t of textures) scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshBasicMaterial({ map: t })));
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  for (const t of textures) t.needsUpdate = true;
  const before = r.info.memory.textures;
  budget.start();
  budget.stop();
  let frames = 0;
  while (budget.active && frames < 12) {
    draw();
    frames++;
  }
  const uploaded = r.info.memory.textures - before;
  r.forceContextLoss();
  assert(!budget.active, `the budget never finished: ${uploaded} of 3 textures uploaded after ${frames} frames`);
  assert(uploaded === 3, `${uploaded} of 3 textures uploaded`);
  return `all 3 textures uploaded and the budget finished after ${frames} frames`;
});

await test('CompileBudget: a material’s turn brings its textures within the upload limit', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 4, uploadBytesPerFrame: 2 * 1024 * 1024 });
  const scene = new THREE.Scene();
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  for (let i = 0; i < 4; i++) {
    const t = new THREE.DataTexture(new Uint8Array(512 * 512 * 4), 512, 512);
    t.needsUpdate = true;
    const m = new THREE.MeshBasicMaterial({ map: t });
    m.defines = { STEADY_JOINT: i };
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m));
  }
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 5; f++) {
    const before = r.info.memory.textures;
    draw();
    perFrame.push(r.info.memory.textures - before);
  }
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 2, `a frame uploaded ${Math.max(...perFrame)} textures of 1 MiB with new programs (budget 2 MiB): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((a, b) => a + b, 0) === 4, `not all 4 textures were uploaded: ${perFrame.join(', ')}`);
  return `textures per frame with their programs: ${perFrame.join(', ')}`;
});

await test('CompileBudget: a new material on a plain and an instanced mesh counts two programs', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 1 });
  const scene = new THREE.Scene();
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  const start = programCount(r);
  for (let i = 0; i < 3; i++) {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_KINDS: i };
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m), new THREE.InstancedMesh(new THREE.PlaneGeometry(0.2, 0.2), m, 2));
  }
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 8; f++) {
    const before = programCount(r);
    draw();
    perFrame.push(programCount(r) - before);
  }
  const made = programCount(r) - start;
  // every program made: the next frames draw all 6 meshes (no kind taken for new again)
  draw();
  const calls = r.info.render.calls;
  const waiting = budget.waiting;
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 1): ${perFrame.join(', ')}`);
  assert(made === 6, `${made} programs instead of 6`);
  assert(calls === 6 && waiting === 0, `after all programs were made: ${calls} of 6 meshes drawn, ${waiting} waiting`);
  return `programs per frame: ${perFrame.join(', ')}; then all 6 meshes drawn, none waiting`;
});

await test('CompileBudget: two scenes with different lights drawn in turn hide nothing', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 1 });
  const scenes = [1, 2].map((lights, s) => {
    const scene = new THREE.Scene();
    for (let i = 0; i < lights; i++) scene.add(new THREE.PointLight(0xffffff, 1));
    for (let i = 0; i < 4; i++) {
      const m = new THREE.MeshLambertMaterial();
      m.defines = { STEADY_SCENE: s * 10 + i };
      scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m));
    }
    return scene;
  });
  const draw = (scene: THREE.Scene) => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    return r.info.render.calls;
  };
  for (let f = 0; f < 2; f++) for (const s of scenes) draw(s);
  const programs = programCount(r);
  budget.start();
  const calls: number[] = [];
  for (let f = 0; f < 4; f++) for (const s of scenes) calls.push(draw(s));
  r.forceContextLoss();
  assert(calls.every((c) => c === 4), `draw calls per scene render: ${calls.join(', ')} (4 expected: lit materials were held back as if the lights had changed)`);
  assert(programCount(r) === programs, 'new programs were compiled');
  return `every render drew all 4 meshes: ${calls.join(', ')}`;
});

await test('CompileBudget: a budgeted render inside the render keeps the outer frame’s limits', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 1 });
  const scene = new THREE.Scene();
  const inner = new THREE.Scene();
  const target = new THREE.WebGLRenderTarget(8, 8);
  scene.onBeforeRender = () => {
    budget.before(r, inner, cam);
    const was = r.getRenderTarget();
    r.setRenderTarget(target);
    r.render(inner, cam);
    r.setRenderTarget(was);
    budget.after();
  };
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  const start = programCount(r);
  for (let i = 0; i < 4; i++) {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_NESTED: i };
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m));
  }
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = programCount(r);
    draw();
    perFrame.push(programCount(r) - before);
  }
  const made = programCount(r) - start;
  target.dispose();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 1): ${perFrame.join(', ')}`);
  assert(made === 4, `${made} programs instead of 4`);
  return `programs per frame with a render inside: ${perFrame.join(', ')}`;
});

await test('CompileBudget: materials shared by a fogged and a clear scene drawn in turn are not held back', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 1 });
  const mats = [0, 1].map((i) => {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_FOG: i };
    return m;
  });
  const scenes = [true, false].map((fogged) => {
    const scene = new THREE.Scene();
    if (fogged) scene.fog = new THREE.Fog(0x000000, 1, 50);
    for (const m of mats) scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m));
    return scene;
  });
  const draw = (scene: THREE.Scene) => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    return r.info.render.calls;
  };
  for (let f = 0; f < 2; f++) for (const sc of scenes) draw(sc);
  budget.start();
  const calls: number[] = [];
  for (let f = 0; f < 4; f++) for (const sc of scenes) calls.push(draw(sc));
  r.forceContextLoss();
  // the budget learns what three has only from what it sees while running: the first round may give a turn
  assert(calls.slice(2).every((c) => c === 2), `draw calls per render: ${calls.join(', ')} (2 expected after the first round)`);
  return `draw calls per render: ${calls.join(', ')} (after the first round nothing is held back)`;
});

await test('CompileBudget: a transparent double-sided material counts two programs', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 2 });
  const scene = new THREE.Scene();
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  const start = programCount(r);
  for (let i = 0; i < 3; i++) {
    const m = new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide });
    m.defines = { STEADY_TWO_PASS: i };
    scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m));
  }
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 5; f++) {
    const before = programCount(r);
    draw();
    perFrame.push(programCount(r) - before);
  }
  const made = programCount(r) - start;
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 2, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 2): ${perFrame.join(', ')}`);
  assert(made === 6, `${made} programs instead of 6`);
  return `programs per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: lit meshes shown after a light change still wait for their turn', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 1 });
  const scene = new THREE.Scene();
  scene.add(new THREE.PointLight(0xffffff, 1));
  const meshes = Array.from({ length: 4 }, (_, i) => {
    const m = new THREE.MeshLambertMaterial();
    m.defines = { STEADY_LATE: i };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    scene.add(mesh);
    return mesh;
  });
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  for (const m of meshes) m.visible = false;
  budget.start();
  draw();
  scene.add(new THREE.PointLight(0xff0000, 1));
  draw();
  for (const m of meshes) m.visible = true;
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = programCount(r);
    draw();
    perFrame.push(programCount(r) - before);
  }
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 1): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((a, b) => a + b, 0) === 4, `not all 4 programs for two lights were made: ${perFrame.join(', ')}`);
  return `programs per frame once shown: ${perFrame.join(', ')}`;
});

await test('warmScene: compiles one program per frame, then the real draw compiles none', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  scene.add(new THREE.DirectionalLight(0xffffff, 2));
  const kinds = [THREE.MeshStandardMaterial, THREE.MeshLambertMaterial, THREE.MeshPhongMaterial, THREE.MeshToonMaterial, THREE.MeshNormalMaterial];
  kinds.forEach((K, i) => {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.3), new K());
    mesh.position.x = i * 0.7 - 1.4;
    scene.add(mesh);
  });
  const compiled = await warmScene(r, scene, cam);
  const before = programCount(r);
  r.render(scene, cam);
  assert(compiled === 5, `compiled ${compiled}`);
  assert(programCount(r) === before, 'the real draw compiled more programs');
  return `${compiled} programs compiled ahead, 0 in the real draw`;
});

/* ---------- draw calls ---------- */

await test('SpriteBatch: 100 sprites in 1 draw call (100 THREE.Sprite take 100)', () => {
  const r = makeRenderer();
  const cam = camera();
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.needsUpdate = true;
  const plain = new THREE.Scene(), batched = new THREE.Scene();
  const batch = new SpriteBatch(tex, null, { capacity: 128 });
  batched.add(batch);
  const mat = new THREE.SpriteMaterial({ map: tex, blending: THREE.AdditiveBlending, depthWrite: false });
  for (let i = 0; i < 100; i++) {
    const x = (i % 10) / 5 - 1, y = Math.floor(i / 10) / 5 - 1;
    const s = new THREE.Sprite(mat);
    s.position.set(x, y, 0);
    s.scale.setScalar(0.1);
    plain.add(s);
    const b = batch.addSprite(0xffffff, 0.8);
    b.position.set(x, y, 0);
    b.scale.setScalar(0.1);
  }
  r.render(plain, cam);
  const plainCalls = r.info.render.calls;
  r.render(batched, cam);
  const batchCalls = r.info.render.calls;
  assert(batchCalls === 1, `batch took ${batchCalls} draw calls`);
  return `THREE.Sprite: ${plainCalls} calls, SpriteBatch: ${batchCalls} call`;
});

await test('SpriteBatch: each frame draws the sprites where they are in that frame', () => {
  const r = makeRenderer(64);
  const cam = camera();
  const tex = new THREE.DataTexture(new Uint8Array(16 * 4).fill(255), 4, 4);
  tex.needsUpdate = true;
  const scene = new THREE.Scene();
  const batch = new SpriteBatch(tex, null, { blending: THREE.NormalBlending });
  scene.add(batch);
  const s = batch.addSprite(0xffffff, 1);
  // red channel at row y, column x (x = 0 is the left edge, y = 0 the bottom)
  const red = (x: number) => pixels(r)[(32 * 64 + x) * 4];
  s.position.set(-1.2, 0, 0);
  r.render(scene, cam);
  const firstLeft = red(11);
  s.position.set(1.2, 0, 0);
  r.render(scene, cam);
  const left = red(11), right = red(53);
  batch.dispose();
  assert(firstLeft > 128, `the first frame did not show the sprite (red ${firstLeft} where it should be)`);
  assert(right > 128 && left < 64, `after a move the sprite was drawn where it was a frame earlier (left ${left}, right ${right})`);
  return `first frame shows the sprite; after a move it is drawn at its new place (left ${left}, right ${right})`;
});

await test('singlePassGlows: a double-sided additive glow is 1 draw, glass stays 2', () => {
  const r = makeRenderer();
  const cam = camera();
  const draw = (m: THREE.Material) => {
    const s = new THREE.Scene();
    s.add(new THREE.Mesh(new THREE.TorusGeometry(0.8, 0.2), m));
    r.render(s, cam);
    return r.info.render.calls;
  };
  const glow = draw(new THREE.MeshBasicMaterial({ color: 0x66ccff, transparent: true, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false }));
  const glass = draw(new THREE.MeshBasicMaterial({ color: 0x66ccff, transparent: true, side: THREE.DoubleSide, opacity: 0.5 }));
  assert(glow === 1, `glow took ${glow} draws`);
  assert(glass === 2, `glass took ${glass} draws`);
  return `glow: ${glow} draw, glass: ${glass} draws`;
});

/* ---------- GPU sweep ---------- */

await test('GpuSweeper.watch: a mesh drawn and removed between two looks is still freed from the GPU', async () => {
  const run = (watch: boolean) => {
    const r = makeRenderer();
    const cam = camera();
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 });
    if (watch) sweeper.watch(r);
    const scene = new THREE.Scene();
    r.render(scene, cam);
    const g0 = r.info.memory.geometries;
    // a short-lived effect: in the scene for one frame only, never there when the sweeper looks
    const fx = new THREE.Mesh(new THREE.IcosahedronGeometry(0.5, 3), new THREE.MeshBasicMaterial());
    scene.add(fx);
    r.render(scene, cam);
    scene.remove(fx);
    const g1 = r.info.memory.geometries;
    for (let i = 0; i < 6; i++) {
      sweeper.update(scene, 1);
      r.render(scene, cam);
    }
    const g2 = r.info.memory.geometries;
    sweeper.dispose();
    return { g0, g1, g2 };
  };
  const off = run(false), on = run(true);
  assert(on.g1 === on.g0 + 1, 'the effect was not uploaded');
  assert(off.g2 === off.g1, 'control: the geometry was freed without watch (test is not meaningful)');
  assert(on.g2 === on.g0, `with watch, GPU geometries ${on.g2} (expected ${on.g0})`);
  return `GPU geometries after 6 s: without watch ${off.g2} (leaked), with watch ${on.g2} (freed)`;
});

await test('GpuSweeper: scene.background and scene.environment are in use, not swept', async () => {
  const r = makeRenderer();
  const cam = camera();
  const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 }).watch(r);
  const pic = () => {
    // 64 × 64: a data texture that size is swept by default (an HDR map is a data texture)
    const t = new THREE.DataTexture(new Uint8Array(64 * 64 * 4).fill(200), 64, 64);
    t.needsUpdate = true;
    return t;
  };
  const scene = new THREE.Scene();
  const background = pic(), environment = pic();
  environment.mapping = THREE.EquirectangularReflectionMapping;
  scene.background = background;
  scene.environment = environment;
  scene.add(new THREE.Mesh(new THREE.SphereGeometry(1, 16, 8), new THREE.MeshStandardMaterial()));
  const freed = { background: 0, environment: 0 };
  background.addEventListener('dispose', () => freed.background++);
  environment.addEventListener('dispose', () => freed.environment++);
  r.render(scene, cam);
  for (let i = 0; i < 6; i++) {
    sweeper.update(scene, 1);
    r.render(scene, cam);
  }
  sweeper.dispose();
  assert(freed.background === 0 && freed.environment === 0, `swept while in use: background ${freed.background}×, environment ${freed.environment}×`);
  return 'after 6 s with idleSeconds 2, background and environment were never disposed';
});

await test('GpuSweeper.watch: three’s own background mesh keeps its geometry', async () => {
  const r = makeRenderer(64);
  const cam = camera();
  const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 }).watch(r);
  const white = new THREE.DataTexture(new Uint8Array(64 * 64 * 4).fill(255), 64, 64);
  white.needsUpdate = true;
  const scene = new THREE.Scene();
  scene.background = white;
  r.setClearColor(0x000000, 1);
  r.render(scene, cam);
  const center = () => pixels(r)[(32 * 64 + 32) * 4];
  const before = center();
  for (let i = 0; i < 6; i++) {
    sweeper.update(scene, 1);
    r.render(scene, cam);
  }
  const after = center();
  // a plain colour for 4 s (three does not draw its plane then), and the texture again
  scene.background = new THREE.Color(0x000000);
  for (let i = 0; i < 4; i++) {
    sweeper.update(scene, 1);
    r.render(scene, cam);
  }
  scene.background = white;
  r.render(scene, cam);
  const back = center();
  sweeper.dispose();
  assert(before > 200, `the background was not drawn at first (red ${before})`);
  assert(after > 200, `after 6 s the background is gone (red ${before} → ${after})`);
  assert(back > 200, `after 4 s of a plain colour the texture background is gone for good (red ${back})`);
  return `background drawn before and after 6 s with idleSeconds 2, and again after 4 s of a plain colour (red ${before} → ${after} → ${back})`;
});

await test('GpuSweeper: something that comes back while its batch is disposed is kept', () => {
  const run = (watch: boolean, dt: number) => {
    const r = makeRenderer();
    const cam = camera();
    const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2, disposePerUpdate: 2 });
    if (watch) sweeper.watch(r);
    const scene = new THREE.Scene();
    const textures: THREE.DataTexture[] = [];
    const meshes = Array.from({ length: 10 }, () => {
      const t = new THREE.DataTexture(new Uint8Array(128 * 128 * 4), 128, 128);
      t.needsUpdate = true;
      textures.push(t);
      return new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshBasicMaterial({ map: t }));
    });
    scene.add(...meshes);
    let freed = 0;
    const last = meshes[9];
    textures[9].addEventListener('dispose', () => freed++);
    last.geometry.addEventListener('dispose', () => freed++);
    const step = (s: number) => {
      sweeper.update(scene, s);
      r.render(scene, cam);
    };
    step(1);
    scene.remove(...meshes);
    // until the batch starts going
    for (let i = 0; i < 6 && sweeper.stats().pending === 0; i++) step(1);
    const pending = sweeper.stats().pending;
    // the last one comes back before its turn
    scene.add(last);
    for (let i = 0; i < 20 && sweeper.stats().pending > 0; i++) step(dt);
    sweeper.dispose();
    r.forceContextLoss();
    return { pending, freed };
  };
  const watched = run(true, 0.016), looked = run(false, 0.3);
  assert(watched.pending > 4, `the batch was too small to test (${watched.pending})`);
  assert(watched.freed === 0, `with watch(): disposed ${watched.freed} resource(s) of a mesh drawn again while it waited`);
  assert(looked.freed === 0, `without watch(): disposed ${looked.freed} resource(s) of a mesh back in the scene while it waited`);
  return `batch of ${watched.pending}: the returning mesh kept its texture and geometry (with watch and without)`;
});

await test('guardContextLoss: a compileAsync still compiling when the context is lost resolves', async () => {
  const run = async (guarded: boolean) => {
    const r = makeRenderer();
    const gl = r.getContext();
    // a phone still compiling when the context goes: the driver says "not yet" until then
    const ask = gl.getProgramParameter;
    gl.getProgramParameter = function (this: WebGL2RenderingContext, program: WebGLProgram, name: number) {
      if (name === 0x91b1 && !this.isContextLost()) return false;
      return ask.call(this, program, name);
    };
    const guard = guarded ? guardContextLoss(r) : null;
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(new THREE.SphereGeometry(), new THREE.MeshStandardMaterial()));
    const done = r.compileAsync(scene, camera());
    await sleep(30);
    r.getContext().getExtension('WEBGL_lose_context')?.loseContext();
    const how = await Promise.race([done.then(() => 'resolved'), sleep(1500).then(() => 'stuck')]);
    gl.getProgramParameter = ask;
    guard?.dispose();
    return how;
  };
  const parallel = makeRenderer();
  const has = parallel.extensions.has('KHR_parallel_shader_compile');
  parallel.forceContextLoss();
  if (!has) return 'skipped: this browser has no KHR_parallel_shader_compile (three does not poll without it)';
  // a lost context answers "ready" to the completion query (KHR_parallel_shader_compile), so three's polling ends
  const without = await run(false), withGuard = await run(true);
  assert(without === 'resolved', 'without the guard compileAsync never settled after the context was lost');
  assert(withGuard === 'resolved', 'with the guard compileAsync never settled after the context was lost');
  return 'the browser reports a lost context’s programs as ready: compileAsync resolved, with the guard and without';
});

await test('preventPullToRefresh: a tap reads no layout, a drag over boxes that do not scroll reads no sizes', () => {
  const outer = document.createElement('div'), inner = document.createElement('div');
  outer.append(inner);
  document.body.append(outer);
  const remove = preventPullToRefresh();
  let reads = 0;
  const keys = ['scrollHeight', 'scrollWidth', 'clientHeight', 'clientWidth'] as const;
  const saved = keys.map((k) => [k, Object.getOwnPropertyDescriptor(Element.prototype, k)!] as const);
  for (const [k, d] of saved) {
    Object.defineProperty(Element.prototype, k, {
      configurable: true,
      get(this: Element) {
        reads++;
        return d.get!.call(this);
      },
    });
  }
  const touch = (type: string, x: number, y: number) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'touches', { value: [{ clientX: x, clientY: y }] });
    inner.dispatchEvent(e);
    return e;
  };
  touch('touchstart', 10, 10);
  const atStart = reads;
  const held = touch('touchmove', 10, 40).defaultPrevented;
  const atMove = reads;
  for (const [k, d] of saved) Object.defineProperty(Element.prototype, k, d);
  remove();
  outer.remove();
  assert(atStart === 0, `a touch start read element sizes ${atStart} times`);
  assert(atMove === 0, `a drag over boxes that do not scroll read element sizes ${atMove} times`);
  assert(held, 'the downward drag was not held back');
  return 'no size read on touch start or on a drag over boxes that do not scroll; the pull was held back';
});

const done = { done: true, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results, three: THREE.REVISION, userAgent: navigator.userAgent };
(window as unknown as { __steady: unknown }).__steady = done;
out.textContent += `\n${done.passed} passed, ${done.failed} failed (three r${THREE.REVISION})\n`;
