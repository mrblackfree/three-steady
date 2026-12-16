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
import { LightProbeGridWebGL } from 'three/examples/jsm/lighting/LightProbeGridWebGL.js';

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
/** Loses the renderer's context and waits until it is back (and every listener of the restore has run). */
async function loseAndRestore(r: THREE.WebGLRenderer) {
  const ext = r.getContext().getExtension('WEBGL_lose_context')!;
  const back = new Promise<void>((res) => r.domElement.addEventListener('webglcontextrestored', () => res(), { once: true }));
  ext.loseContext();
  await sleep(20);
  ext.restoreContext();
  await Promise.race([back, sleep(2000)]);
  await sleep(0);
}
/** A light with a shadow drawn on request only, and casters that note when the shadow pass draws them. */
function staticShadowScene(casters: number, tag: string) {
  const scene = new THREE.Scene();
  const light = new THREE.DirectionalLight(0xffffff, 1);
  light.position.set(0, 3, 3);
  light.castShadow = true;
  light.shadow.autoUpdate = false;
  light.shadow.needsUpdate = true;
  scene.add(light);
  const drawn = new Set<THREE.Object3D>();
  for (let i = 0; i < casters; i++) {
    const m = new THREE.MeshLambertMaterial();
    m.defines = { [tag]: i };
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.45;
    mesh.castShadow = true;
    mesh.onBeforeShadow = () => void drawn.add(mesh);
    scene.add(mesh);
  }
  return { scene, light, drawn };
}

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

await test('ProgramKeeper: idle programs are let go one per frame, releaseIdle lets the rest go at once', async () => {
  const r = makeRenderer();
  const cam = camera();
  const keeper = keepPrograms(r, { maxIdle: 0 });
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
  await frame();
  const counts = [programCount(r)];
  for (let i = 0; i < 3; i++) {
    // two renders in one frame (the world and a HUD)
    r.render(scene, cam);
    r.render(scene, cam);
    counts.push(programCount(r));
    await frame();
  }
  const drops = counts.slice(1).map((c, i) => counts[i] - c);
  keeper.releaseIdle();
  const afterAll = programCount(r);
  const idle = keeper.stats().idle;
  keeper.dispose();
  assert(drops.every((d) => d <= 1), `a frame let go of ${Math.max(...drops)} programs`);
  assert(drops.every((d) => d === 1), `not one program let go per frame: ${drops.join(', ')}`);
  assert(afterAll < counts[counts.length - 1] && idle === 0, `releaseIdle left ${idle} idle programs`);
  return `programs per frame: ${counts.join(' → ')} (at most 1 let go per frame), releaseIdle → ${afterAll}`;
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

await test('guardContextLoss: a loss in the middle of the shadow pass leaves the render target as it was', () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const guard = guardContextLoss(r);
  const cam = camera();
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(0, 3, 3);
  l.castShadow = true;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), new THREE.MeshLambertMaterial());
  mesh.castShadow = true;
  scene.add(l, mesh);
  // the context goes while three compiles the shadow pass's depth program (its first shader of this renderer)
  const gl = r.getContext() as WebGL2RenderingContext & Record<string, unknown>;
  const own = { isContextLost: gl.isContextLost, createShader: gl.createShader };
  let gone = false;
  gl.isContextLost = () => gone;
  gl.createShader = () => {
    gone = true;
    return null;
  };
  let threw = false;
  try {
    r.render(scene, cam);
  } catch {
    threw = true;
  } finally {
    Object.assign(gl, own);
  }
  const target = r.getRenderTarget();
  guard.dispose();
  r.forceContextLoss();
  assert(!threw, 'render threw');
  assert(target === null, `the render target left selected is ${target === l.shadow.map ? 'the shadow map' : 'another one'}, not the canvas`);
  return 'the canvas is selected again after the render the loss cut short';
});

await test('guardContextLoss: a light drawn on request only gets its shadow drawn again after a restore', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  let restored = 0;
  const guard = guardContextLoss(r, { onRestored: () => restored++ });
  const cam = camera();
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(0, 3, 3);
  l.castShadow = true;
  l.shadow.autoUpdate = false;
  l.shadow.needsUpdate = true;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), new THREE.MeshLambertMaterial());
  mesh.castShadow = true;
  let shadowDraws = 0;
  mesh.onBeforeShadow = () => void shadowDraws++;
  scene.add(l, mesh);
  r.render(scene, cam);
  const before = shadowDraws;
  const ext = r.getContext().getExtension('WEBGL_lose_context')!;
  ext.loseContext();
  await sleep(20);
  ext.restoreContext();
  for (let i = 0; i < 50 && restored === 0; i++) await sleep(20);
  shadowDraws = 0;
  r.render(scene, cam);
  const after = shadowDraws;
  guard.dispose();
  r.forceContextLoss();
  assert(before === 1, `the shadow was drawn ${before} times before the loss`);
  assert(restored === 1, 'the context did not come back');
  assert(after === 1, `the shadow was drawn ${after} times after the restore (its map on the new GPU is empty)`);
  return 'the static shadow was drawn again in the first render after the restore';
});

await test('guardContextLoss + CompileBudget: after a restore, a shadow drawn on request ends up with every caster', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const guard = guardContextLoss(r);
  const cam = camera();
  const { scene, drawn } = staticShadowScene(4, 'STEADY_RESTORED_CASTER');
  r.render(scene, cam);
  await loseAndRestore(r);
  // the new GPU has no program: the budget lets the casters in one a frame
  const budget = new CompileBudget({ perFrame: 1, slowFrameMs: 1e9 });
  budget.start();
  budget.stop();
  let last = 0;
  for (let f = 0; f < 30; f++) {
    drawn.clear();
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    if (drawn.size) last = drawn.size;
    await frame();
  }
  guard.dispose();
  r.forceContextLoss();
  assert(!budget.active, 'the budget did not end');
  assert(last === 4, `the last shadow drawn after the restore had ${last} of 4 casters`);
  return 'the shadow was asked for again until every caster was in it';
});

await test('guardContextLoss + warmScene: after a restore, the first real frame draws the shadow with every caster', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const guard = guardContextLoss(r);
  const cam = camera();
  const { scene, drawn } = staticShadowScene(3, 'STEADY_RESTORED_WARM');
  r.render(scene, cam);
  await loseAndRestore(r);
  await warmScene(r, scene, cam);
  drawn.clear();
  r.render(scene, cam);
  const n = drawn.size;
  guard.dispose();
  r.forceContextLoss();
  assert(n === 3, `the first real frame drew the shadow with ${n} of 3 casters`);
  return 'the first real frame drew the shadow with all 3 casters';
});

await test('guardContextLoss: with the shadow map drawn on request, every scene gets its shadows again after a restore', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  r.shadowMap.autoUpdate = false;
  const guard = guardContextLoss(r);
  const cam = camera();
  const a = staticShadowScene(1, 'STEADY_TWO_SCENES_A'), b = staticShadowScene(1, 'STEADY_TWO_SCENES_B');
  for (const s of [a, b]) {
    r.shadowMap.needsUpdate = true;
    r.render(s.scene, cam);
  }
  await loseAndRestore(r);
  a.drawn.clear();
  b.drawn.clear();
  r.render(a.scene, cam);
  r.render(b.scene, cam);
  const got = [a.drawn.size, b.drawn.size];
  guard.dispose();
  r.forceContextLoss();
  assert(got[0] === 1 && got[1] === 1, `shadows drawn after the restore: scene a ${got[0]}, scene b ${got[1]}`);
  return 'both scenes drew their shadows in their first render after the restore';
});

await test('guardContextLoss: a render target selected before the loss is drawn into after the restore', async () => {
  const r = makeRenderer();
  const guard = guardContextLoss(r);
  const cam = camera();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(1, 0, 0);
  const rt = new THREE.WebGLRenderTarget(8, 8);
  r.setRenderTarget(rt);
  r.render(scene, cam);
  await loseAndRestore(r);
  scene.background = new THREE.Color(0, 1, 0);
  // still selected: no setRenderTarget after the restore
  r.render(scene, cam);
  const px = new Uint8Array(4);
  r.readRenderTargetPixels(rt, 4, 4, 1, 1, px);
  const selected = r.getRenderTarget() === rt;
  guard.dispose();
  r.forceContextLoss();
  assert(selected, 'the render target was not selected any more');
  assert(px[1] > 200 && px[0] < 50, `the render target holds rgb(${px[0]}, ${px[1]}, ${px[2]}), not the green of the render after the restore`);
  return 'the render after the restore went into the render target';
});

await test('guardContextLoss: a loss in the transmission pass leaves tone mapping and the camera viewport as they were', () => {
  const r = makeRenderer();
  r.toneMapping = THREE.ACESFilmicToneMapping;
  const guard = guardContextLoss(r);
  const cam = camera() as THREE.PerspectiveCamera & { viewport?: THREE.Vector4 };
  const viewport = new THREE.Vector4(0, 0, 64, 64);
  cam.viewport = viewport;
  const scene = new THREE.Scene();
  const opaque = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0x3366ff }));
  opaque.position.z = -1;
  const glass = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), new THREE.MeshPhysicalMaterial({ transmission: 1, roughness: 0 }));
  scene.add(opaque, glass);
  // the context goes while three compiles the opaque object's program for the transmission pass (its first shader)
  const gl = r.getContext() as WebGL2RenderingContext & Record<string, unknown>;
  const own = { isContextLost: gl.isContextLost, createShader: gl.createShader };
  let gone = false;
  gl.isContextLost = () => gone;
  gl.createShader = () => {
    gone = true;
    return null;
  };
  let threw = false;
  try {
    r.render(scene, cam);
  } catch {
    threw = true;
  } finally {
    Object.assign(gl, own);
  }
  const tone = r.toneMapping, vp = cam.viewport;
  guard.dispose();
  r.forceContextLoss();
  assert(!threw, 'render threw');
  assert(gone, 'no shader was made (test is not meaningful)');
  assert(tone === THREE.ACESFilmicToneMapping, `tone mapping is ${tone} after the loss (ACES is ${THREE.ACESFilmicToneMapping})`);
  assert(vp === viewport, 'the camera lost its viewport');
  return 'tone mapping and the camera viewport are as they were';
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

await test('CompileBudget: a world and a HUD drawn in one frame share its allowance, and the HUD does not end it early', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = (n: number, tag: number) => {
    const s = new THREE.Scene();
    for (let i = 0; i < n; i++) {
      const m = new THREE.MeshBasicMaterial();
      m.defines = { STEADY_SCENE: tag, STEADY_I: i };
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
      mesh.position.set((i % 4) * 0.3 - 0.45, Math.floor(i / 4) * 0.3 - 0.3, 0);
      s.add(mesh);
    }
    return s;
  };
  const world = scene(8, 1), hud = scene(2, 2);
  const budget = new CompileBudget({ perFrame: 2, slowFrameMs: 1e9 });
  budget.start();
  budget.stop(); // ends by itself once nothing waits, in either scene
  const perFrame: number[] = [];
  for (let f = 0; f < 20 && budget.active; f++) {
    const before = programCount(r);
    budget.before(r, world, cam);
    r.render(world, cam);
    budget.after();
    budget.before(r, hud, cam);
    r.render(hud, cam);
    budget.after();
    perFrame.push(programCount(r) - before);
    await frame();
  }
  const all = [...world.children, ...hud.children].every((o) => programOf(r, (o as THREE.Mesh).material as THREE.Material));
  r.forceContextLoss();
  assert(!budget.active, 'budget never finished');
  assert(Math.max(...perFrame) <= 2, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 2): ${perFrame.join(', ')}`);
  assert(all, 'some material never got a program');
  return `programs per frame (world + HUD): ${perFrame.join(', ')}`;
});

await test('CompileBudget: two materials sharing a texture their programs do not sample do not hold up a third', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  const scene = new THREE.Scene();
  // clearcoat 0: three never samples (or uploads) the shared 4 MiB clearcoat map
  const unused = new THREE.DataTexture(new Uint8Array(1024 * 1024 * 4), 1024, 1024);
  unused.needsUpdate = true;
  for (let i = 0; i < 2; i++) scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshPhysicalMaterial({ clearcoat: 0, clearcoatMap: unused })));
  const fresh = new THREE.DataTexture(new Uint8Array(256 * 256 * 4), 256, 256);
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshBasicMaterial({ map: fresh })));
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  fresh.needsUpdate = true;
  budget.start();
  budget.stop();
  let frames = 0;
  while (budget.active && frames < 12) {
    draw();
    frames++;
  }
  const uploaded = (r.properties.get(fresh) as { __webglInit?: boolean }).__webglInit === true;
  r.forceContextLoss();
  assert(!budget.active, `the budget never finished (third texture uploaded: ${uploaded}) after ${frames} frames`);
  assert(uploaded, 'the third material’s texture was never uploaded');
  return `the third material’s texture uploaded and the budget finished after ${frames} frames`;
});

await test('CompileBudget: a material whose new textures are over the limit together gets them one per frame first', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 3 * 1024 * 1024 });
  const scene = new THREE.Scene();
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), new THREE.MeshBasicMaterial()));
  draw();
  // four 2 MiB maps: 8 MiB together, the limit is 3 MiB
  const big = () => {
    const t = new THREE.DataTexture(new Uint8Array(1024 * 512 * 4), 1024, 512);
    t.needsUpdate = true;
    return t;
  };
  const maps = [big(), big(), big(), big()];
  const m = new THREE.MeshStandardMaterial({ map: maps[0], normalMap: maps[1], roughnessMap: maps[2], emissiveMap: maps[3] });
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), m));
  // (three uploads textures of its own for a standard material's first draw: only these four count)
  const up = () => maps.filter((t) => (r.properties.get(t) as { __webglInit?: boolean }).__webglInit === true).length;
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 10 && !programOf(r, m); f++) {
    const before = up();
    draw();
    perFrame.push(up() - before);
  }
  budget.stop();
  draw();
  const got = !!programOf(r, m);
  r.forceContextLoss();
  assert(got, `the material never got its program: ${perFrame.join(', ')}`);
  assert(Math.max(...perFrame) <= 1, `a frame uploaded ${Math.max(...perFrame)} textures of 2 MiB (limit 3 MiB): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((a, b) => a + b, 0) === 4, `${perFrame.reduce((a, b) => a + b, 0)} of 4 textures uploaded`);
  return `textures uploaded per frame: ${perFrame.join(', ')}, the program with the last`;
});

await test('CompileBudget: new textures in diffuseRoughnessMap (three r187+) count against the upload limit', () => {
  if (!('diffuseRoughnessMap' in new THREE.MeshPhysicalMaterial())) return 'skipped: this three.js has no diffuseRoughnessMap';
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 3 * 1024 * 1024 });
  const scene = new THREE.Scene();
  const small = () => {
    const t = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4);
    t.needsUpdate = true;
    return t;
  };
  const mats = [0, 1].map(() => new THREE.MeshPhysicalMaterial({ diffuseRoughness: 0.5, diffuseRoughnessMap: small() } as THREE.MeshPhysicalMaterialParameters));
  for (const m of mats) scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m));
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  // new 2 MiB maps for both (same program): 4 MiB together, the limit is 3 MiB
  const maps = mats.map((m) => {
    const t = new THREE.DataTexture(new Uint8Array(1024 * 512 * 4), 1024, 512);
    t.needsUpdate = true;
    (m as unknown as { diffuseRoughnessMap: THREE.Texture }).diffuseRoughnessMap = t;
    return t;
  });
  const up = () => maps.filter((t) => (r.properties.get(t) as { __webglInit?: boolean }).__webglInit === true).length;
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 4; f++) {
    const before = up();
    draw();
    perFrame.push(up() - before);
  }
  budget.stop();
  draw();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame uploaded ${Math.max(...perFrame)} textures of 2 MiB (limit 3 MiB): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((a, b) => a + b, 0) === 2, `${perFrame.reduce((a, b) => a + b, 0)} of 2 textures uploaded`);
  return `textures uploaded per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: stopping waits for the frame’s end: a HUD with more to compile than the world still gets its turns', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = (n: number, tag: number) => {
    const s = new THREE.Scene();
    for (let i = 0; i < n; i++) {
      const m = new THREE.MeshBasicMaterial();
      m.defines = { STEADY_STOP: tag, STEADY_I: i };
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
      mesh.position.x = i * 0.3 - 0.45;
      s.add(mesh);
    }
    return s;
  };
  const world = scene(1, 1), hud = scene(4, 2);
  const budget = new CompileBudget({ perFrame: 1, slowFrameMs: 1e9 });
  budget.start();
  budget.stop();
  const perFrame: number[] = [];
  for (let f = 0; f < 10 && budget.active; f++) {
    const before = programCount(r);
    for (const s of [world, hud]) {
      budget.before(r, s, cam);
      r.render(s, cam);
      budget.after();
    }
    perFrame.push(programCount(r) - before);
    await frame();
  }
  r.forceContextLoss();
  assert(!budget.active, 'budget never finished');
  assert(Math.max(...perFrame) <= 1, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 1): ${perFrame.join(', ')}`);
  return `programs per frame (world + HUD): ${perFrame.join(', ')}`;
});

await test('CompileBudget: a frame never compiles more than perFrame, a two-pass material included', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 2, slowFrameMs: 1e9 });
  const scene = new THREE.Scene();
  const mats = [
    new THREE.MeshBasicMaterial(),
    new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide }),
    new THREE.MeshBasicMaterial(),
    new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide }),
  ];
  mats.forEach((m, i) => {
    m.defines = { STEADY_TWO: i };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.45;
    scene.add(mesh);
  });
  budget.start();
  budget.stop();
  const perFrame: number[] = [];
  for (let f = 0; f < 10 && budget.active; f++) {
    const before = programCount(r);
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    perFrame.push(programCount(r) - before);
  }
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 2, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 2): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((a, b) => a + b, 0) === 6, `${perFrame.reduce((a, b) => a + b, 0)} of 6 programs`);
  return `programs per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: a two-pass material drawn twice a frame does not hold up another texture with one it does not sample', () => {
  const r = makeRenderer();
  const cam = camera();
  const mirror = camera();
  const map = () => new THREE.DataTexture(new Uint8Array(256 * 256 * 4), 256, 256);
  // limit: one 256 KiB texture a frame
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 300 * 1024 });
  const scene = new THREE.Scene();
  // clearcoat 0: three never samples its clearcoat map; drawn in two passes (transparent, double-sided)
  const unusedMap = map();
  const twoPass = new THREE.MeshPhysicalMaterial({ clearcoat: 0, clearcoatMap: unusedMap, transparent: true, side: THREE.DoubleSide });
  const twoPassMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), twoPass);
  // also on layer 1, which only the mirror sees: the mirror draws this material only
  twoPassMesh.layers.enable(1);
  mirror.layers.set(1);
  scene.add(twoPassMesh);
  const other = new THREE.MeshBasicMaterial({ map: map() });
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), other));
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    // a second render of the same scene that the budget does not see (a mirror, a reflection)
    r.render(scene, mirror);
  };
  draw();
  unusedMap.needsUpdate = true;
  const fresh = map();
  fresh.needsUpdate = true;
  other.map = fresh;
  budget.start();
  budget.stop();
  let frames = 0;
  while (budget.active && frames < 12) {
    draw();
    frames++;
  }
  const uploaded = (r.properties.get(fresh) as { __webglInit?: boolean }).__webglInit === true;
  r.forceContextLoss();
  assert(uploaded, `the other material’s texture was never uploaded after ${frames} frames`);
  assert(!budget.active, `the budget never finished after ${frames} frames`);
  return `uploaded and finished after ${frames} frames`;
});

await test('CompileBudget: textures whose image is not loaded yet hold nothing up', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 1024 * 1024 });
  const scene = new THREE.Scene();
  // images that never finish loading (three skips them, with a warning): 16 MiB each by their size
  const loading = () => {
    const t = new THREE.Texture({ width: 2048, height: 2048, complete: false } as unknown as HTMLImageElement);
    t.needsUpdate = true;
    return t;
  };
  const m = new THREE.MeshStandardMaterial({ map: loading(), normalMap: loading() });
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), m));
  const warn = console.warn;
  console.warn = () => {};
  budget.start();
  budget.stop();
  let frames = 0;
  try {
    while (budget.active && frames < 12) {
      budget.before(r, scene, cam);
      r.render(scene, cam);
      budget.after();
      frames++;
    }
  } finally {
    console.warn = warn;
  }
  const got = !!programOf(r, m);
  r.forceContextLoss();
  assert(got, 'the material never got its program');
  assert(!budget.active, `the budget never finished after ${frames} frames`);
  return `program made and budget finished after ${frames} frames`;
});

await test('CompileBudget: a frame slower than a second does not end the budget early', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  for (let i = 0; i < 3; i++) {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_SLOW: i };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.3;
    scene.add(mesh);
  }
  const budget = new CompileBudget({ perFrame: 1, slowFrameMs: 1e9 });
  const now = performance.now.bind(performance);
  let skew = 0;
  performance.now = () => now() + skew;
  const perFrame: number[] = [];
  try {
    budget.start();
    budget.stop();
    for (let f = 0; f < 10 && budget.active; f++) {
      const before = programCount(r);
      budget.before(r, scene, cam);
      r.render(scene, cam);
      // a phone's first frame: 1.2 s
      skew += 1200;
      budget.after();
      perFrame.push(programCount(r) - before);
      await frame();
    }
  } finally {
    performance.now = now;
  }
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 1): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((a, b) => a + b, 0) === 3, `the budget ended with ${3 - perFrame.reduce((a, b) => a + b, 0)} of 3 materials still waiting: ${perFrame.join(', ')}`);
  assert(!budget.active, 'budget never finished');
  return `programs per 1.2 s frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: a material drawn plain in one scene and instanced in another does not count its unsampled texture again', async () => {
  const r = makeRenderer();
  const cam = camera();
  const map = () => new THREE.DataTexture(new Uint8Array(256 * 256 * 4), 256, 256);
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 300 * 1024 });
  const unusedMap = map();
  const shared = new THREE.MeshPhysicalMaterial({ clearcoat: 0, clearcoatMap: unusedMap });
  const world = new THREE.Scene(), hud = new THREE.Scene();
  world.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), shared));
  const inst = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.2, 0.2), shared, 2);
  inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(0.3, 0, 0));
  hud.add(inst);
  const other = new THREE.MeshBasicMaterial({ map: map() });
  const otherMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), other);
  otherMesh.position.y = 0.3;
  world.add(otherMesh);
  const draw = () => {
    for (const s of [world, hud]) {
      budget.before(r, s, cam);
      r.render(s, cam);
      budget.after();
    }
  };
  draw();
  unusedMap.needsUpdate = true;
  const fresh = map();
  fresh.needsUpdate = true;
  other.map = fresh;
  budget.start();
  budget.stop();
  let frames = 0;
  while (budget.active && frames < 12) {
    draw();
    frames++;
    await frame();
  }
  const uploaded = (r.properties.get(fresh) as { __webglInit?: boolean }).__webglInit === true;
  r.forceContextLoss();
  assert(uploaded, `the other material’s texture was never uploaded after ${frames} frames`);
  assert(!budget.active, `the budget never finished after ${frames} frames`);
  return `uploaded and finished after ${frames} frames`;
});

await test('CompileBudget: a static parent moved by hand still moves its children nobody looked at', () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  // nothing updates itself: world matrices change only where a matrix was marked changed
  scene.matrixAutoUpdate = false;
  const parent = new THREE.Group();
  parent.matrixAutoUpdate = false;
  scene.add(parent);
  const child = (x: number, m: THREE.Material) => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1), m);
    mesh.position.x = x;
    mesh.updateMatrix();
    mesh.matrixAutoUpdate = false;
    parent.add(mesh);
    return mesh;
  };
  const old = child(-0.3, new THREE.MeshBasicMaterial());
  const budget = new CompileBudget({ perFrame: 1 });
  budget.before(r, scene, cam);
  r.render(scene, cam);
  budget.after();
  // a new material beside it, and the parent moved by hand
  const fresh = new THREE.MeshBasicMaterial();
  fresh.defines = { STEADY_MOVED: 1 };
  child(0.3, fresh);
  parent.position.y = 0.2;
  parent.updateMatrix();
  budget.start();
  budget.before(r, scene, cam);
  r.render(scene, cam);
  budget.after();
  budget.stop();
  const y = old.matrixWorld.elements[13];
  r.forceContextLoss();
  assert(Math.abs(y - 0.2) < 1e-6, `the other child is drawn at y = ${y}, not 0.2`);
  return 'the child nobody looked at moved with its parent';
});

await test('CompileBudget: one budget for two renderers does not take one’s programs for the other’s', async () => {
  const ra = makeRenderer(), rb = makeRenderer();
  const cam = camera();
  const mats = [0, 1, 2, 3].map((i) => {
    const m = new THREE.MeshLambertMaterial();
    m.defines = { STEADY_TWO_RENDERERS: i };
    return m;
  });
  const plain = new THREE.Scene(), instanced = new THREE.Scene();
  for (const s of [plain, instanced]) s.add(new THREE.AmbientLight(0xffffff, 1));
  mats.forEach((m, i) => {
    const a = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    a.position.x = i * 0.3 - 0.45;
    plain.add(a);
    const b = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.2, 0.2), m, 1);
    b.position.x = i * 0.3 - 0.45;
    instanced.add(b);
  });
  const budget = new CompileBudget({ perFrame: 1, slowFrameMs: 1e9 });
  const draw = (r: THREE.WebGLRenderer, s: THREE.Scene) => {
    budget.before(r, s, cam);
    r.render(s, cam);
    budget.after();
  };
  budget.start();
  // a: the instanced kind of each material; b: the plain kind (8 programs at one a frame)
  for (let f = 0; f < 10; f++) {
    draw(ra, instanced);
    draw(rb, plain);
    await frame();
  }
  assert(programCount(rb) >= 4, `renderer b has ${programCount(rb)} programs after the warm-up, not its 4 plain ones`);
  // b's first instanced draws: one program a frame, although a has them all
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = programCount(rb);
    draw(rb, instanced);
    perFrame.push(programCount(rb) - before);
    await frame();
  }
  budget.stop();
  ra.forceContextLoss();
  rb.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `renderer b compiled ${Math.max(...perFrame)} programs in a frame (perFrame 1): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((a, b) => a + b, 0) === 4, `${perFrame.reduce((a, b) => a + b, 0)} of 4 instanced programs in b`);
  return `renderer b, programs per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: materials drawn under other lights in another scene get turns for this scene’s lights', async () => {
  const r = makeRenderer();
  const cam = camera();
  const mats = [0, 1, 2, 3].map((i) => {
    const m = new THREE.MeshLambertMaterial();
    m.defines = { STEADY_OTHER_LIGHTS: i };
    return m;
  });
  // a: no lights; b: one point light, and a material of its own already drawn there
  const a = new THREE.Scene(), b = new THREE.Scene();
  const light = new THREE.PointLight(0xffffff, 1);
  light.position.set(0, 0, 2);
  b.add(light, new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshLambertMaterial()));
  mats.forEach((m, i) => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.45;
    a.add(mesh);
  });
  const budget = new CompileBudget({ perFrame: 1, slowFrameMs: 1e9 });
  const draw = (s: THREE.Scene) => {
    budget.before(r, s, cam);
    r.render(s, cam);
    budget.after();
  };
  budget.start();
  for (let f = 0; f < 6; f++) {
    draw(a);
    draw(b);
    await frame();
  }
  // the same materials, now in b too
  mats.forEach((m, i) => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.set(i * 0.3 - 0.45, 0.3, 0);
    b.add(mesh);
  });
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = programCount(r);
    draw(b);
    perFrame.push(programCount(r) - before);
    await frame();
  }
  budget.stop();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 1): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((x, y) => x + y, 0) === 4, `${perFrame.reduce((x, y) => x + y, 0)} of 4 programs for b’s lights`);
  return `programs per frame in b: ${perFrame.join(', ')}`;
});

await test('CompileBudget: an InstancedMesh’s own buffers count against the upload limit', () => {
  const r = makeRenderer();
  const cam = camera();
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  const scene = new THREE.Scene();
  const geometry = new THREE.PlaneGeometry(0.01, 0.01);
  const mat = new THREE.MeshBasicMaterial();
  // the geometry and program are there already
  scene.add(new THREE.Mesh(geometry, mat));
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  // three meshes of 50,000 instances: 3.2 MB of matrices each
  const meshes = [0, 1, 2].map(() => {
    const m = new THREE.InstancedMesh(geometry, mat, 50000);
    m.frustumCulled = false;
    scene.add(m);
    return m;
  });
  const up = () => meshes.filter((m) => (m as unknown as { _listeners?: { dispose?: unknown[] } })._listeners?.dispose?.length).length;
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < 5; f++) {
    const before = up();
    draw();
    perFrame.push(up() - before);
  }
  budget.stop();
  draw();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame uploaded ${Math.max(...perFrame)} meshes’ instance buffers of 3.2 MB (limit 4 MiB): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((x, y) => x + y, 0) === 3, `${perFrame.reduce((x, y) => x + y, 0)} of 3 uploaded`);
  return `instanced meshes uploaded per frame: ${perFrame.join(', ')}`;
});

const instanceUploads = (m: THREE.Object3D) => (m as unknown as { _listeners?: { dispose?: unknown[] } })._listeners?.dispose?.length ?? 0;

await test('CompileBudget: an InstancedMesh whose new geometry and instance buffers are over the limit together is still drawn', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  // a plane's geometry plus 70,000 instance matrices (4.5 MB): over the 4 MiB limit together, the geometry alone within
  const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.01, 0.01), new THREE.MeshBasicMaterial(), 70000);
  mesh.frustumCulled = false;
  scene.add(mesh);
  const budget = new CompileBudget({ perFrame: 4, uploadBytesPerFrame: 4 * 1024 * 1024 });
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  budget.start();
  budget.stop();
  let frames = 0;
  while (budget.active && frames < 10) {
    draw();
    frames++;
    await frame();
  }
  const drawn = instanceUploads(mesh) > 0;
  r.forceContextLoss();
  assert(drawn, `the mesh was never drawn after ${frames} frames (held back for good)`);
  assert(!budget.active, 'the budget never ended');
  return `drawn, and the budget ended after ${frames} frame${frames === 1 ? '' : 's'}`;
});

await test('CompileBudget: instance buffers another renderer uploaded still count for this one', async () => {
  const ra = makeRenderer(), rb = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const geometry = new THREE.PlaneGeometry(0.01, 0.01);
  const mat = new THREE.MeshBasicMaterial();
  scene.add(new THREE.Mesh(geometry, mat));
  const meshes = [0, 1, 2].map(() => {
    const m = new THREE.InstancedMesh(geometry, mat, 50000);
    m.frustumCulled = false;
    return m;
  });
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  const draw = (r: THREE.WebGLRenderer) => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  // both have the geometry and the program; then a uploads the three meshes (one a frame)
  draw(ra);
  draw(rb);
  scene.add(...meshes);
  budget.start();
  for (let f = 0; f < 5; f++) {
    draw(ra);
    await frame();
  }
  assert(meshes.every((m) => instanceUploads(m) === 1), 'renderer a did not upload all three meshes');
  const perFrame: number[] = [];
  for (let f = 0; f < 5; f++) {
    const before = meshes.filter((m) => instanceUploads(m) === 2).length;
    draw(rb);
    perFrame.push(meshes.filter((m) => instanceUploads(m) === 2).length - before);
    await frame();
  }
  budget.stop();
  ra.forceContextLoss();
  rb.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `renderer b uploaded ${Math.max(...perFrame)} meshes’ instance buffers of 3.2 MB in a frame (limit 4 MiB): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((x, y) => x + y, 0) === 3, `${perFrame.reduce((x, y) => x + y, 0)} of 3 uploaded on renderer b`);
  return `renderer b, instanced meshes uploaded per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: colour buffers added to drawn InstancedMeshes count against the limit', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const geometry = new THREE.PlaneGeometry(0.01, 0.01);
  const mat = new THREE.MeshBasicMaterial();
  scene.add(new THREE.Mesh(geometry, mat));
  const meshes = [0, 1, 2].map(() => {
    const m = new THREE.InstancedMesh(geometry, mat, 50000);
    m.frustumCulled = false;
    scene.add(m);
    return m;
  });
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 1024 * 1024 });
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  budget.start();
  for (let f = 0; f < 5; f++) {
    draw();
    await frame();
  }
  // the first setColorAt adds a colour buffer of 600 KB to each (a new program for each kind too: that goes first)
  let uploads = 0;
  for (const m of meshes) {
    m.setColorAt(0, new THREE.Color(1, 0, 0));
    m.instanceColor!.onUploadCallback = () => uploads++;
  }
  const perFrame: number[] = [];
  for (let f = 0; f < 8; f++) {
    const before = uploads;
    draw();
    perFrame.push(uploads - before);
    await frame();
  }
  budget.stop();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame uploaded ${Math.max(...perFrame)} colour buffers of 600 KB (limit 1 MiB): ${perFrame.join(', ')}`);
  assert(uploads === 3, `${uploads} of 3 colour buffers uploaded`);
  return `colour buffers uploaded per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: a scene drawn by two renderers keeps the budget while one of them still waits', async () => {
  const ra = makeRenderer(), rb = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  [0, 1, 2, 3].forEach((i) => {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_SAME_SCENE: i };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.45;
    scene.add(mesh);
  });
  // b has every program already
  rb.render(scene, cam);
  const budget = new CompileBudget({ perFrame: 1, slowFrameMs: 1e9 });
  const draw = (r: THREE.WebGLRenderer) => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  budget.start();
  budget.stop();
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = programCount(ra);
    draw(ra);
    draw(rb);
    perFrame.push(programCount(ra) - before);
    await frame();
  }
  ra.forceContextLoss();
  rb.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `renderer a compiled ${Math.max(...perFrame)} programs in a frame (perFrame 1): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((x, y) => x + y, 0) === 4, `${perFrame.reduce((x, y) => x + y, 0)} of 4 programs`);
  return `renderer a, programs per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: two renderers drawing the same transparent double-sided materials let the budget end', async () => {
  const ra = makeRenderer(), rb = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  for (let i = 0; i < 3; i++) {
    const m = new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, opacity: 0.5 });
    m.defines = { STEADY_GLASS_TWO: i };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.3;
    scene.add(mesh);
  }
  const budget = new CompileBudget({ perFrame: 2, slowFrameMs: 1e9 });
  const draw = (r: THREE.WebGLRenderer) => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  budget.start();
  budget.stop();
  let frames = 0;
  for (; frames < 40 && budget.active; frames++) {
    draw(ra);
    draw(rb);
    await frame();
  }
  const programs = programCount(ra) + programCount(rb);
  ra.forceContextLoss();
  rb.forceContextLoss();
  assert(!budget.active, `the budget still ran after ${frames} frames (${programs} programs made)`);
  return `ended after ${frames} frames, ${programs} programs in the two renderers`;
});

await test('CompileBudget: a two-pass material changed by two version steps (alphaTest, then needsUpdate) waits for its turn', () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const mats: THREE.MeshBasicMaterial[] = [];
  for (let i = 0; i < 5; i++) {
    const m = new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, opacity: 0.5 });
    m.defines = { STEADY_TWO_STEP: i };
    mats.push(m);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.25 - 0.5;
    scene.add(mesh);
  }
  const budget = new CompileBudget({ perFrame: 2, slowFrameMs: 1e9 });
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  budget.start();
  for (let f = 0; f < 8; f++) draw();
  // alphaTest from 0 bumps the version once, needsUpdate once more: a new program (ALPHATEST) for each
  for (const m of mats) {
    m.alphaTest = 0.5;
    m.needsUpdate = true;
  }
  const per: number[] = [];
  for (let f = 0; f < 8; f++) {
    const before = programCount(r);
    draw();
    per.push(programCount(r) - before);
  }
  r.forceContextLoss();
  assert(per.reduce((x, y) => x + y, 0) >= 5, `only ${per.reduce((x, y) => x + y, 0)} new programs (test is not meaningful)`);
  assert(Math.max(...per) <= 2, `a frame made ${Math.max(...per)} programs (perFrame 2): ${per.join(', ')}`);
  return `programs per frame after the change: ${per.join(', ')}`;
});

await test('CompileBudget: a change to a two-pass material forgets the kinds of object it had programs for', () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const mats: THREE.MeshBasicMaterial[] = [];
  for (let i = 0; i < 2; i++) {
    const m = new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, opacity: 0.5 });
    m.defines = { STEADY_TWO_KINDS: i };
    mats.push(m);
    const plain = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    plain.position.set(i * 0.5 - 0.5, 0.25, 0);
    const inst = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.2, 0.2), m, 1);
    inst.position.set(i * 0.5 - 0.5, -0.25, 0);
    scene.add(plain, inst);
  }
  const budget = new CompileBudget({ perFrame: 2, slowFrameMs: 1e9 });
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  budget.start();
  for (let f = 0; f < 10; f++) draw();
  // one version step: every kind of object needs a new program (two passes each)
  for (const m of mats) {
    m.defines = { ...m.defines, STEADY_TWO_KINDS_B: 1 };
    m.needsUpdate = true;
  }
  const per: number[] = [];
  for (let f = 0; f < 10; f++) {
    const before = programCount(r);
    draw();
    per.push(programCount(r) - before);
  }
  r.forceContextLoss();
  assert(per.reduce((x, y) => x + y, 0) >= 4, `only ${per.reduce((x, y) => x + y, 0)} new programs (test is not meaningful)`);
  assert(Math.max(...per) <= 2, `a frame made ${Math.max(...per)} programs (perFrame 2): ${per.join(', ')}`);
  return `programs per frame after the change: ${per.join(', ')}`;
});

await test('CompileBudget: a new renderer does not take another renderer’s uploads for its own', () => {
  const ra = makeRenderer(), rb = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const mat = new THREE.MeshBasicMaterial();
  for (let i = 0; i < 6; i++) {
    // 6 geometries of about 1.5 MB
    const g = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(125000 * 3), 3));
    const mesh = new THREE.Mesh(g, mat);
    mesh.frustumCulled = false;
    scene.add(mesh);
  }
  // renderer a draws everything without a budget
  ra.render(scene, cam);
  const budget = new CompileBudget({ uploadBytesPerFrame: 4 * 1024 * 1024 });
  budget.start();
  const per: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = rb.info.memory.geometries;
    budget.before(rb, scene, cam);
    rb.render(scene, cam);
    budget.after();
    per.push(rb.info.memory.geometries - before);
  }
  ra.forceContextLoss();
  rb.forceContextLoss();
  assert(Math.max(...per) <= 3, `renderer b uploaded ${Math.max(...per)} geometries of 1.5 MB in one frame (limit 4 MiB): ${per.join(', ')}`);
  assert(per.reduce((x, y) => x + y, 0) === 6, `${per.reduce((x, y) => x + y, 0)} of 6 uploaded`);
  return `renderer b, geometries per frame: ${per.join(', ')}`;
});

await test('CompileBudget: a new renderer whose first upload was a morphed geometry still spreads the rest', () => {
  const ra = makeRenderer(), rb = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const mat = new THREE.MeshBasicMaterial();
  for (let i = 0; i < 6; i++) {
    // about 1.5 MB of position and 1.5 MB of morph target each
    const g = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(125000 * 3), 3));
    g.morphAttributes.position = [new THREE.BufferAttribute(new Float32Array(125000 * 3), 3)];
    const mesh = new THREE.Mesh(g, mat);
    mesh.frustumCulled = false;
    scene.add(mesh);
  }
  ra.render(scene, cam);
  // one geometry a frame (three adds its morph-texture listener beside its own to the first one)
  const budget = new CompileBudget({ uploadBytesPerFrame: 2 * 1024 * 1024 });
  budget.start();
  const per: number[] = [];
  for (let f = 0; f < 8; f++) {
    const before = rb.info.memory.geometries;
    budget.before(rb, scene, cam);
    rb.render(scene, cam);
    budget.after();
    per.push(rb.info.memory.geometries - before);
  }
  ra.forceContextLoss();
  rb.forceContextLoss();
  assert(per[0] >= 1, `renderer b uploaded nothing in its first frame: ${per.join(', ')}`);
  assert(Math.max(...per) <= 2, `renderer b uploaded ${Math.max(...per)} morphed geometries of 3 MB in one frame (limit 2 MiB): ${per.join(', ')}`);
  return `renderer b, geometries per frame: ${per.join(', ')}`;
});

await test('CompileBudget: an LOD on a layer the camera does not see keeps the level three leaves it at', () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const lod = new THREE.LOD();
  const near = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshBasicMaterial());
  const far = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), new THREE.MeshBasicMaterial());
  lod.addLevel(near, 0);
  lod.addLevel(far, 2);
  // the LOD itself on layer 3 (three does not update it), its levels on the camera's layer
  lod.layers.set(3);
  scene.add(lod);
  // left on the near level (an update for this camera, 4 away, would pick the far one)
  near.visible = true;
  far.visible = false;
  const budget = new CompileBudget();
  budget.start();
  budget.before(r, scene, cam);
  const during = [near.visible, far.visible];
  r.render(scene, cam);
  budget.after();
  r.forceContextLoss();
  assert(during[0] && !during[1], `the budget switched the LOD's levels (near ${during[0]}, far ${during[1]}); three leaves them as they were`);
  return 'the levels stayed as three leaves them';
});

await test('CompileBudget: light probe grids count as lights', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const mats: THREE.Material[] = [];
  for (let i = 0; i < 6; i++) {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_GRID: i };
    mats.push(m);
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.25 - 0.6;
    scene.add(mesh);
  }
  const budget = new CompileBudget({ perFrame: 2, slowFrameMs: 1e9 });
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  budget.start();
  draw();
  // three's own grid (r186: an Object3D, r187: a Light; r187 counts it once baked, which a texture stands for here):
  // three makes every material's program again
  const grid = new LightProbeGridWebGL(4, 4, 4, 2, 2, 2) as unknown as THREE.Object3D & { texture: unknown };
  grid.texture = new THREE.Data3DTexture(new Uint8Array(4), 1, 1, 1);
  scene.add(grid);
  const per: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = programCount(r);
    draw();
    per.push(programCount(r) - before);
  }
  r.forceContextLoss();
  assert(per.reduce((x, y) => x + y, 0) > 0, 'adding the grid made no programs (test is not meaningful)');
  assert(Math.max(...per) <= 2, `a frame made ${Math.max(...per)} programs (perFrame 2): ${per.join(', ')}`);
  return `programs per frame after the grid came: ${per.join(', ')}`;
});

/** Four lit materials drawn (and their programs made) in scene a, then also put into scene b. */
async function movedUnderOtherLights(a: THREE.Scene, b: THREE.Scene, warmB: boolean, aBeforeBudget = false) {
  const r = makeRenderer();
  const cam = camera();
  const mats = [0, 1, 2, 3].map((i) => {
    const m = new THREE.MeshLambertMaterial();
    m.defines = { STEADY_MOVED: i + (warmB ? 10 : 0) };
    return m;
  });
  mats.forEach((m, i) => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.45;
    a.add(mesh);
  });
  b.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), warmB ? new THREE.MeshLambertMaterial() : new THREE.MeshBasicMaterial()));
  const budget = new CompileBudget({ perFrame: 1, slowFrameMs: 1e9 });
  const draw = (s: THREE.Scene) => {
    budget.before(r, s, cam);
    r.render(s, cam);
    budget.after();
  };
  // a drawn before the budget ran: it never learns the light state the programs were made under
  if (aBeforeBudget) r.render(a, cam);
  budget.start();
  // b is drawn too: with an unlit material only, it has no lit program to learn its lights from
  for (let f = 0; f < 6; f++) {
    if (!aBeforeBudget) draw(a);
    draw(b);
    await frame();
  }
  mats.forEach((m, i) => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.set(i * 0.3 - 0.45, 0.3, 0);
    b.add(mesh);
  });
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = programCount(r);
    draw(b);
    perFrame.push(programCount(r) - before);
    await frame();
  }
  budget.stop();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 1): ${perFrame.join(', ')}`);
  assert(perFrame.reduce((x, y) => x + y, 0) === 4, `${perFrame.reduce((x, y) => x + y, 0)} of 4 programs for b’s lights`);
  return `programs per frame in b: ${perFrame.join(', ')}`;
}

await test('CompileBudget: materials put into a scene whose lights it has not learned yet still get turns', () => {
  const b = new THREE.Scene();
  const light = new THREE.PointLight(0xffffff, 1);
  light.position.set(0, 0, 2);
  b.add(light);
  return movedUnderOtherLights(new THREE.Scene(), b, false);
});

await test('CompileBudget: materials made under lights the budget never saw get turns in a scene whose lights it knows', () => {
  const b = new THREE.Scene();
  const light = new THREE.PointLight(0xffffff, 1);
  light.position.set(0, 0, 2);
  b.add(light);
  return movedUnderOtherLights(new THREE.Scene(), b, true, true);
});

await test('CompileBudget: light setups are told apart exactly (no lights, and a directional, a spot and a point light)', () => {
  const b = new THREE.Scene();
  const point = new THREE.PointLight(0xffffff, 1);
  point.position.set(0, 0, 2);
  const spot = new THREE.SpotLight(0xffffff, 1);
  spot.position.set(0, 1, 2);
  b.add(new THREE.DirectionalLight(0xffffff, 1), spot, point);
  return movedUnderOtherLights(new THREE.Scene(), b, true);
});

await test('CompileBudget: an ArrayCamera on a turning rig is culled as three culls it', async () => {
  const r = makeRenderer();
  const sub = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
  (sub as THREE.PerspectiveCamera & { viewport: THREE.Vector4 }).viewport = new THREE.Vector4(0, 0, 64, 64);
  // its one camera looks backwards: three r187 culls with it, r186 with the array camera's own frustum
  sub.rotation.y = Math.PI;
  const cam = new THREE.ArrayCamera([sub]);
  cam.add(sub);
  const rig = new THREE.Group();
  rig.add(cam);
  const scene = new THREE.Scene();
  scene.add(rig);
  const geometry = new THREE.PlaneGeometry(0.01, 0.01);
  const mat = new THREE.MeshBasicMaterial();
  const plain = new THREE.Mesh(geometry, mat);
  plain.frustumCulled = false;
  scene.add(plain);
  // three meshes of 50,000 instances (3.2 MB each), ahead of the array camera, behind its camera
  const meshes = [0, 1, 2].map((i) => {
    const m = new THREE.InstancedMesh(geometry, mat, 50000);
    m.position.set(i * 0.3 - 0.3, 0, -6);
    scene.add(m);
    return m;
  });
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  const remove = meshes.map((m) => (scene.remove(m), m));
  draw();
  scene.add(...remove);
  budget.start();
  const perFrame: number[] = [];
  const count = () => meshes.filter((m) => instanceUploads(m) > 0).length;
  for (let f = 0; f < 10; f++) {
    // the rig turns round halfway
    if (f === 5) rig.rotation.y = Math.PI;
    const before = count();
    draw();
    perFrame.push(count() - before);
    await frame();
  }
  budget.stop();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame uploaded ${Math.max(...perFrame)} meshes of 3.2 MB (limit 4 MiB): ${perFrame.join(', ')}`);
  assert(count() === 3, `${count()} of 3 uploaded`);
  return `instanced meshes uploaded per frame (turned after five): ${perFrame.join(', ')}`;
});

await test('CompileBudget: objects sharing a geometry over the limit are all drawn in the frame it goes', () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  // about 3 MB, over a 1 MiB limit (the first upload of a frame goes anyway)
  const geometry = new THREE.PlaneGeometry(0.2, 0.2, 300, 300);
  const mat = new THREE.MeshBasicMaterial();
  const warm = new THREE.Mesh(new THREE.PlaneGeometry(0.01, 0.01), mat);
  scene.add(warm);
  r.render(scene, cam);
  for (let i = 0; i < 3; i++) {
    const m = new THREE.Mesh(geometry, mat);
    m.position.x = i * 0.3 - 0.3;
    scene.add(m);
  }
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 1024 * 1024 });
  budget.start();
  budget.before(r, scene, cam);
  r.render(scene, cam);
  budget.after();
  const calls = r.info.render.calls;
  budget.stop();
  r.forceContextLoss();
  assert(calls === 4, `${calls} draw calls in the frame the geometry went, not 4 (objects on it were held back)`);
  return '4 draw calls: every object on the geometry was drawn';
});

interface ShadowCase {
  /** The light's shadow is drawn on request only (`needsUpdate`, asked for once), or the renderer's shadow map is. */
  manual?: 'light' | 'renderer';
  /** The casters share one `Layers` object. */
  sharedLayers?: boolean;
  /** How many casters (default 3). */
  casters?: number;
  /** Where caster `i` goes, from the light's position (default: around the light's target). */
  place?: (i: number, light: THREE.Vector3) => THREE.Vector3;
  /** The point light's shadow camera far plane. */
  far?: number;
  /** Opaque casters with an alpha-hashing depth material of their own (three gives it their maps). */
  alphaHash?: boolean;
}

/**
 * Three shadow casters out of the camera's view, by a shadow-casting light also out of view: their first uploads
 * happen in the shadow pass. `what` picks what is new about them: their geometries (about 5 MB each), or the alpha-
 * tested maps their depth material takes (2.4 MB each).
 */
async function shadowUploads(light: 'directional' | 'point', what: 'geometries' | 'maps', o: ShadowCase = {}) {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const cam = camera();
  const scene = new THREE.Scene();
  const at = new THREE.Vector3(20, 0, 0);
  let l: THREE.DirectionalLight | THREE.PointLight;
  if (light === 'directional') {
    const d = (l = new THREE.DirectionalLight(0xffffff, 1));
    d.position.set(at.x, 10, 0);
    d.target.position.copy(at);
    scene.add(d, d.target);
  } else {
    l = new THREE.PointLight(0xffffff, 1);
    l.position.set(at.x, 3, 0);
    if (o.far) l.shadow.camera.far = o.far;
    scene.add(l);
  }
  l.castShadow = true;
  const ask = () => {
    if (o.manual === 'light') l.shadow.needsUpdate = true;
    if (o.manual === 'renderer') r.shadowMap.needsUpdate = true;
  };
  if (o.manual === 'light') l.shadow.autoUpdate = false;
  if (o.manual === 'renderer') r.shadowMap.autoUpdate = false;
  ask();
  const small = new THREE.PlaneGeometry(0.5, 0.5);
  const warm = new THREE.Mesh(small, new THREE.MeshBasicMaterial());
  warm.castShadow = true;
  warm.position.copy(at);
  scene.add(warm);
  // the shadow map and the depth program are there already
  r.render(scene, cam);
  const maps: THREE.DataTexture[] = [];
  const shared = new THREE.Layers();
  const n = o.casters ?? 3;
  const casters = Array.from({ length: n }, (_, i) => {
    let geometry: THREE.BufferGeometry = small;
    const mat = new THREE.MeshBasicMaterial();
    if (what === 'geometries') geometry = new THREE.PlaneGeometry(0.5, 0.5, 300, 300);
    else {
      const map = new THREE.DataTexture(new Uint8Array(768 * 768 * 4).fill(255), 768, 768);
      map.needsUpdate = true;
      maps.push(map);
      mat.map = map;
      if (!o.alphaHash) mat.alphaTest = 0.5;
    }
    const m = new THREE.Mesh(geometry, mat);
    m.castShadow = true;
    if (o.place) m.position.copy(o.place(i, l.position));
    else m.position.set(at.x + i - 1, 0, 1);
    if (o.sharedLayers) m.layers = shared;
    if (o.alphaHash) m.customDepthMaterial = new THREE.MeshDepthMaterial({ alphaHash: true });
    return m;
  });
  scene.add(...casters);
  // one shadow drawn on request, for the casters just added
  ask();
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  const count = () =>
    what === 'geometries'
      ? casters.filter((m) => instanceUploads(m.geometry as unknown as THREE.Object3D) > 0).length
      : maps.filter((t) => (r.properties.get(t) as { __webglInit?: boolean }).__webglInit !== undefined).length;
  budget.start();
  const perFrame: number[] = [];
  for (let f = 0; f < n + 3; f++) {
    const before = count();
    draw();
    perFrame.push(count() - before);
    await frame();
  }
  // the budget ends (nothing waits) within a few frames
  budget.stop();
  let more = 0;
  while (budget.active && more < 10) {
    draw();
    more++;
    await frame();
  }
  r.forceContextLoss();
  const kind = what === 'geometries' ? 'geometries of 5 MB' : 'maps of 2.4 MB';
  assert(Math.max(...perFrame) <= 1, `the shadow pass uploaded ${Math.max(...perFrame)} ${kind} in a frame (limit 4 MiB): ${perFrame.join(', ')}`);
  assert(count() === n, `${count()} of ${n} uploaded (per frame: ${perFrame.join(', ')})`);
  assert(!budget.active, 'the budget did not end');
  return `uploaded per frame: ${perFrame.join(', ')}`;
}

await test('CompileBudget: geometries of shadow casters out of view count against the limit (directional light)', () => shadowUploads('directional', 'geometries'));
await test('CompileBudget: geometries of shadow casters out of view count against the limit (point light)', () => shadowUploads('point', 'geometries'));
await test('CompileBudget: the maps alpha-tested shadow casters out of view bring count against the limit', () => shadowUploads('directional', 'maps'));
await test('CompileBudget: a light’s shadow drawn on request is asked for again until its casters are all drawn', () => shadowUploads('directional', 'geometries', { manual: 'light' }));
await test('CompileBudget: a shadow map drawn on request is asked for again until its casters are all drawn', () => shadowUploads('point', 'geometries', { manual: 'renderer' }));
await test('CompileBudget: casters sharing one Layers object are held back one by one', () => shadowUploads('directional', 'geometries', { sharedLayers: true, casters: 4 }));
// just past the corner of a point light's reach: outside the box its six faces span, inside three's test for one face
await test('CompileBudget: the maps an alpha-hashing customDepthMaterial takes from opaque casters count', () => shadowUploads('directional', 'maps', { alphaHash: true }));
await test('CompileBudget: a point light’s shadow counts casters as three’s six cube faces cull them', () =>
  shadowUploads('point', 'geometries', { far: 10, place: (i, p) => new THREE.Vector3(p.x + 10.42, p.y + (i - 1) * 0.6, p.z + 10) }));

await test('CompileBudget: a new light’s shadow camera bounds count from its first frame', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const cam = camera();
  const scene = new THREE.Scene();
  const warm = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), new THREE.MeshBasicMaterial());
  warm.castShadow = true;
  scene.add(warm);
  r.render(scene, cam);
  // a light added now, its shadow camera widened to ±30 without updateProjectionMatrix (three applies it with the new map)
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(20, 10, 0);
  l.target.position.set(20, 0, 0);
  l.castShadow = true;
  Object.assign(l.shadow.camera, { left: -30, right: 30, top: 30, bottom: -30 });
  scene.add(l, l.target);
  // three casters of about 5 MB, out of view, 12–14 units from the light's target (outside three's default ±5)
  const casters = [0, 1, 2].map((i) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5, 300, 300), new THREE.MeshBasicMaterial());
    m.castShadow = true;
    m.position.set(32 + i, 0, 0);
    scene.add(m);
    return m;
  });
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  budget.start();
  const count = () => casters.filter((m) => instanceUploads(m.geometry as unknown as THREE.Object3D) > 0).length;
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = count();
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    perFrame.push(count() - before);
    await frame();
  }
  budget.stop();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `the first shadow frame uploaded ${Math.max(...perFrame)} geometries of 5 MB (limit 4 MiB): ${perFrame.join(', ')}`);
  assert(count() === 3, `${count()} of 3 uploaded`);
  return `uploaded per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: a shadow caster’s new textures over what is left go ahead of it, one a frame', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const cam = camera();
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(20, 10, 0);
  l.target.position.set(20, 0, 0);
  l.castShadow = true;
  scene.add(l, l.target);
  const small = new THREE.PlaneGeometry(0.5, 0.5);
  const warm = new THREE.Mesh(small, new THREE.MeshBasicMaterial());
  warm.castShadow = true;
  warm.position.set(20, 0, 0);
  scene.add(warm);
  r.render(scene, cam);
  // one caster out of view whose depth material takes three new maps of 2.4 MB
  const tex = () => {
    const t = new THREE.DataTexture(new Uint8Array(768 * 768 * 4).fill(255), 768, 768);
    t.needsUpdate = true;
    return t;
  };
  const mat = new THREE.MeshBasicMaterial({ map: tex(), alphaMap: tex(), alphaTest: 0.5 });
  (mat as THREE.MeshBasicMaterial & { displacementMap: THREE.Texture }).displacementMap = tex();
  const maps = [mat.map!, mat.alphaMap!, (mat as THREE.MeshBasicMaterial & { displacementMap: THREE.Texture }).displacementMap];
  const caster = new THREE.Mesh(small, mat);
  caster.castShadow = true;
  caster.position.set(20, 0, 1);
  scene.add(caster);
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  budget.start();
  const count = () => maps.filter((t) => (r.properties.get(t) as { __webglInit?: boolean }).__webglInit !== undefined).length;
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = count();
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    perFrame.push(count() - before);
    await frame();
  }
  budget.stop();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame uploaded ${Math.max(...perFrame)} maps of 2.4 MB (limit 4 MiB): ${perFrame.join(', ')}`);
  assert(count() === 3, `${count()} of 3 maps uploaded`);
  return `maps uploaded per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: a material shared by a caster out of view and an object in view gets its turn', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const cam = camera();
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(20, 10, 0);
  l.target.position.set(20, 0, 0);
  l.castShadow = true;
  scene.add(l, l.target);
  const small = new THREE.PlaneGeometry(0.5, 0.5);
  const warm = new THREE.Mesh(small, new THREE.MeshBasicMaterial());
  warm.castShadow = true;
  warm.position.set(20, 0, 0);
  scene.add(warm);
  r.render(scene, cam);
  // an alpha-tested map the shadow takes and a normal map it does not, 2.25 MiB each (4 MiB a frame)
  const tex = () => {
    const t = new THREE.DataTexture(new Uint8Array(768 * 768 * 4).fill(255), 768, 768);
    t.needsUpdate = true;
    return t;
  };
  const mat = new THREE.MeshStandardMaterial({ map: tex(), normalMap: tex(), alphaTest: 0.5 });
  const seen = new THREE.Mesh(small, mat);
  const caster = new THREE.Mesh(small, mat);
  caster.castShadow = true;
  caster.position.set(20, 0, 1);
  scene.add(seen, caster);
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  budget.start();
  budget.stop();
  let frames = 0;
  while (budget.active && frames < 20) {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    frames++;
    await frame();
  }
  const up = [mat.map!, mat.normalMap!].filter((t) => (r.properties.get(t) as { __webglInit?: boolean }).__webglInit !== undefined).length;
  const drawn = programOf(r, mat) !== undefined;
  r.forceContextLoss();
  assert(!budget.active, `the budget still waited after ${frames} frames (${up} of 2 textures uploaded)`);
  assert(up === 2 && drawn, `${up} of 2 textures uploaded, material ${drawn ? '' : 'not '}drawn`);
  return `both textures up and the material drawn; the budget ended after ${frames} frames`;
});

/** A shadow map type change (PCF to Basic) with bounds widened without updateProjectionMatrix, made while the budget runs or just before it starts. */
async function typeChange(when: 'running' | 'before start') {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const cam = camera();
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(20, 10, 0);
  l.target.position.set(20, 0, 0);
  l.castShadow = true;
  scene.add(l, l.target);
  const warm = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), new THREE.MeshBasicMaterial());
  warm.castShadow = true;
  warm.position.set(20, 0, 0);
  scene.add(warm);
  r.render(scene, cam);
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  if (when === 'running') {
    budget.start();
    draw();
    await frame();
  }
  // bounds widened to ±30 without updateProjectionMatrix, then another map type: three makes the map again with them
  Object.assign(l.shadow.camera, { left: -30, right: 30, top: 30, bottom: -30 });
  r.shadowMap.type = THREE.BasicShadowMap;
  const casters = [0, 1, 2].map((i) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5, 300, 300), new THREE.MeshBasicMaterial());
    m.castShadow = true;
    m.position.set(32 + i, 0, 0);
    scene.add(m);
    return m;
  });
  if (when === 'before start') budget.start();
  const count = () => casters.filter((m) => instanceUploads(m.geometry as unknown as THREE.Object3D) > 0).length;
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = count();
    draw();
    perFrame.push(count() - before);
    await frame();
  }
  budget.stop();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame uploaded ${Math.max(...perFrame)} geometries of 5 MB (limit 4 MiB): ${perFrame.join(', ')}`);
  assert(count() === 3, `${count()} of 3 uploaded`);
  return `uploaded per frame: ${perFrame.join(', ')}`;
}

await test('CompileBudget: a shadow map type change counts casters with the projection three makes again', () => typeChange('running'));
await test('CompileBudget: a shadow map type change just before start() counts the same way', () => typeChange('before start'));

await test('CompileBudget: a shadow map type change spreads the programs three makes again', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const cam = camera();
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(0, 3, 3);
  l.castShadow = true;
  scene.add(l, new THREE.AmbientLight(0xffffff, 0.2));
  // eight lit materials in view that receive the shadow: their programs depend on the shadow map type
  const mats = Array.from({ length: 8 }, (_, i) => {
    const m = new THREE.MeshLambertMaterial();
    m.defines = { STEADY_TYPE_CHANGE: i };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.set((i % 4) * 0.3 - 0.45, Math.floor(i / 4) * 0.3 - 0.15, 0);
    mesh.receiveShadow = mesh.castShadow = true;
    scene.add(mesh);
    return m;
  });
  r.render(scene, cam);
  const budget = new CompileBudget({ perFrame: 2 });
  budget.start();
  const draw = () => {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
  };
  draw();
  await frame();
  r.shadowMap.type = THREE.BasicShadowMap;
  let last = mats.map((m) => programOf(r, m));
  const perFrame: number[] = [];
  for (let f = 0; f < 8; f++) {
    draw();
    const now = mats.map((m) => programOf(r, m));
    perFrame.push(now.filter((p, i) => p !== last[i]).length);
    last = now;
    await frame();
  }
  budget.stop();
  r.forceContextLoss();
  const total = perFrame.reduce((a, b) => a + b, 0);
  assert(Math.max(...perFrame) <= 2, `a frame made ${Math.max(...perFrame)} programs (perFrame 2): ${perFrame.join(', ')}`);
  assert(total === 8, `${total} of 8 materials got their new program (${perFrame.join(', ')})`);
  return `new programs per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: casters three’s shadow pass keeps leaving out do not keep the budget going', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const cam = camera();
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(20, 10, 0);
  l.target.position.set(20, 0, 0);
  l.castShadow = true;
  scene.add(l, l.target);
  r.render(scene, cam);
  // 61 casters of about 42 KB each (32 KB a frame), which three's shadow pass, made to draw nothing, never uploads
  const casters = Array.from({ length: 61 }, (_, i) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.1, 30, 30), new THREE.MeshBasicMaterial());
    m.castShadow = true;
    m.position.set(18 + (i % 8) * 0.5, Math.floor(i / 8) * 0.5 - 2, 0);
    scene.add(m);
    return m;
  });
  const shadowRender = r.shadowMap.render;
  r.shadowMap.render = () => {};
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 32 * 1024 });
  budget.start();
  budget.stop();
  let frames = 0;
  try {
    while (budget.active && frames < 400) {
      budget.before(r, scene, cam);
      r.render(scene, cam);
      budget.after();
      frames++;
      await Promise.resolve();
    }
  } finally {
    r.shadowMap.render = shadowRender;
  }
  const uploaded = casters.filter((m) => instanceUploads(m.geometry as unknown as THREE.Object3D) > 0).length;
  r.forceContextLoss();
  assert(!budget.active, `the budget still waited after ${frames} frames`);
  return `the budget ended after ${frames} frames (${uploaded} uploaded)`;
});

await test('CompileBudget: a shadow map drawn on request for two scenes is asked for again for the scene that held back', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  r.shadowMap.autoUpdate = false;
  r.autoClear = false;
  const cam = camera();
  const light = (s: THREE.Scene) => {
    const l = new THREE.DirectionalLight(0xffffff, 1);
    l.position.set(20, 10, 0);
    l.target.position.set(20, 0, 0);
    l.castShadow = true;
    s.add(l, l.target);
    const warm = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), new THREE.MeshBasicMaterial());
    warm.castShadow = true;
    warm.position.set(20, 0, 0);
    s.add(warm);
  };
  const a = new THREE.Scene(), b = new THREE.Scene();
  light(a);
  light(b);
  r.shadowMap.needsUpdate = true;
  r.render(a, cam);
  r.shadowMap.needsUpdate = true;
  r.render(b, cam);
  const casters = [0, 1, 2].map((i) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5, 300, 300), new THREE.MeshBasicMaterial());
    m.castShadow = true;
    m.position.set(19 + i, 0, 1);
    a.add(m);
    return m;
  });
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  budget.start();
  r.shadowMap.needsUpdate = true;
  const count = () => casters.filter((m) => instanceUploads(m.geometry as unknown as THREE.Object3D) > 0).length;
  const perFrame: number[] = [];
  for (let f = 0; f < 6; f++) {
    const before = count();
    for (const s of [a, b]) {
      budget.before(r, s, cam);
      r.render(s, cam);
      budget.after();
    }
    perFrame.push(count() - before);
    await frame();
  }
  budget.stop();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame uploaded ${Math.max(...perFrame)} geometries of 5 MB (limit 4 MiB): ${perFrame.join(', ')}`);
  assert(count() === 3, `${count()} of 3 uploaded (per frame: ${perFrame.join(', ')})`);
  return `uploaded per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: textures with mipmaps of their own count every level', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const warm = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5), new THREE.MeshBasicMaterial());
  scene.add(warm);
  r.render(scene, cam);
  // two 1024×512 RGBA textures with their whole mip chain: 2 MiB each at level 0, about 2.67 MiB with the chain
  const tex = () => {
    const mipmaps: { data: Uint8Array; width: number; height: number }[] = [];
    for (let w = 1024, h = 512; ; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
      mipmaps.push({ data: new Uint8Array(w * h * 4).fill(255), width: w, height: h });
      if (w === 1 && h === 1) break;
    }
    const t = new THREE.DataTexture(mipmaps[0].data, 1024, 512);
    t.mipmaps = mipmaps as unknown as THREE.DataTexture['mipmaps'];
    t.generateMipmaps = false;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.needsUpdate = true;
    return t;
  };
  const mat = new THREE.MeshBasicMaterial({ map: tex(), alphaMap: tex() });
  scene.add(new THREE.Mesh(warm.geometry, mat));
  const maps = [mat.map!, mat.alphaMap!];
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  budget.start();
  const count = () => maps.filter((t) => (r.properties.get(t) as { __webglInit?: boolean }).__webglInit !== undefined).length;
  const perFrame: number[] = [];
  for (let f = 0; f < 4; f++) {
    const before = count();
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    perFrame.push(count() - before);
    await frame();
  }
  budget.stop();
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame uploaded ${Math.max(...perFrame)} textures of about 2.67 MiB (limit 4 MiB): ${perFrame.join(', ')}`);
  assert(count() === 2, `${count()} of 2 uploaded`);
  return `uploaded per frame: ${perFrame.join(', ')}`;
});

await test('CompileBudget: shadow casters outside every shadow camera are left alone', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const cam = camera();
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(20, 10, 0);
  l.target.position.set(20, 0, 0);
  l.castShadow = true;
  scene.add(l, l.target);
  r.render(scene, cam);
  // out of view and far from the light's shadow camera (±5 around its target)
  const casters = [0, 1, 2].map((i) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.5, 300, 300), new THREE.MeshBasicMaterial());
    m.castShadow = true;
    m.position.set(-20 + i, 0, 0);
    scene.add(m);
    return m;
  });
  const budget = new CompileBudget({ perFrame: 8, uploadBytesPerFrame: 4 * 1024 * 1024 });
  budget.start();
  budget.stop();
  let frames = 0;
  while (budget.active && frames < 10) {
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    frames++;
    await frame();
  }
  const uploaded = casters.filter((m) => instanceUploads(m.geometry as unknown as THREE.Object3D) > 0).length;
  r.forceContextLoss();
  assert(frames === 1, `the budget ran ${frames} frames (casters three does not draw were held back)`);
  assert(uploaded === 0, `${uploaded} casters three does not draw were uploaded`);
  return `the budget ended after ${frames} frame${frames === 1 ? '' : 's'}; nothing uploaded`;
});

await test('CompileBudget: static children of a moved parent are seen where three will draw them', () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const group = new THREE.Group();
  scene.add(group);
  for (let i = 0; i < 4; i++) {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_STATIC: i };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.45;
    mesh.updateMatrix();
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
  }
  // first far out of view, then moved into it
  group.position.x = 100;
  scene.updateMatrixWorld();
  group.position.x = 0;
  const budget = new CompileBudget({ perFrame: 1, slowFrameMs: 1e9 });
  budget.start();
  budget.stop();
  const perFrame: number[] = [];
  for (let f = 0; f < 10 && budget.active; f++) {
    const before = programCount(r);
    budget.before(r, scene, cam);
    r.render(scene, cam);
    budget.after();
    perFrame.push(programCount(r) - before);
  }
  r.forceContextLoss();
  assert(Math.max(...perFrame) <= 1, `a frame compiled ${Math.max(...perFrame)} programs (perFrame 1): ${perFrame.join(', ')}`);
  return `programs per frame: ${perFrame.join(', ')}`;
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

await test('warmScene: one object a frame: no other geometry goes up, and each kind of object of a material compiles apart', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  scene.add(new THREE.DirectionalLight(0xffffff, 2));
  // one material on a plain and an instanced mesh: two programs
  const shared = new THREE.MeshStandardMaterial();
  const plain = new THREE.Mesh(new THREE.SphereGeometry(0.3), shared);
  plain.position.x = -0.8;
  const inst = new THREE.InstancedMesh(new THREE.SphereGeometry(0.2), shared, 3);
  inst.position.x = 0.8;
  scene.add(plain, inst);
  // three boxes, each with its own material of one program
  for (let i = 0; i < 3; i++) {
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshLambertMaterial());
    box.position.set(i * 0.4 - 0.4, 0.6, 0);
    scene.add(box);
  }
  const frames: { programs: number; geometries: number }[] = [];
  const render = r.render;
  r.render = function (this: THREE.WebGLRenderer, s: THREE.Object3D, c: THREE.Camera) {
    const p = programCount(r), g = r.info.memory.geometries;
    render.call(this, s, c);
    frames.push({ programs: programCount(r) - p, geometries: r.info.memory.geometries - g });
  };
  let compiled = 0;
  try {
    compiled = await warmScene(r, scene, cam);
  } finally {
    r.render = render;
  }
  const before = programCount(r);
  r.render(scene, cam);
  const after = programCount(r);
  r.forceContextLoss();
  const most = (k: 'programs' | 'geometries') => Math.max(...frames.map((f) => f[k]));
  assert(compiled === 3, `compiled ${compiled} (expected 3: the plain and the instanced kind, and the boxes’ one)`);
  assert(most('programs') <= 1, `a warm-up frame compiled ${most('programs')} programs`);
  assert(most('geometries') <= 1, `a warm-up frame uploaded ${most('geometries')} geometries`);
  assert(after === before, 'the real draw compiled more programs');
  return `${compiled} programs over ${frames.length} warm-up frames, at most one program and one geometry each; none in the real draw`;
});

await test('warmScene: an object removed before its turn is stood in for by another of its material', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const first = new THREE.MeshBasicMaterial();
  first.defines = { STEADY_STAND_IN: 0 };
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), first));
  const m = new THREE.MeshBasicMaterial();
  m.defines = { STEADY_STAND_IN: 1 };
  const picked = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
  const standIn = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
  picked.position.x = 0.3;
  standIn.position.x = -0.3;
  scene.add(picked, standIn);
  const render = r.render;
  let renders = 0;
  r.render = function (this: THREE.WebGLRenderer, s: THREE.Object3D, c: THREE.Camera) {
    render.call(this, s, c);
    // after the first warm-up frame, the object picked for m leaves
    if (++renders === 1) scene.remove(picked);
  };
  let compiled = 0;
  try {
    compiled = await warmScene(r, scene, cam);
  } finally {
    r.render = render;
  }
  const got = !!programOf(r, m);
  r.forceContextLoss();
  assert(got, 'the material whose object left was never compiled');
  return `${compiled} programs; the material was compiled with the other object`;
});

await test('warmScene: lights on layers the camera does not see stay out of the warm-up', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.layers.set(2);
  scene.add(l);
  for (let i = 0; i < 3; i++) {
    const m = new THREE.MeshLambertMaterial();
    m.defines = { STEADY_UNSEEN_LIGHT: i };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.3;
    scene.add(mesh);
  }
  const warmed = await warmScene(r, scene, cam);
  const before = programCount(r);
  r.render(scene, cam);
  const more = programCount(r) - before;
  r.forceContextLoss();
  assert(warmed >= 3, `${warmed} programs warmed (test is not meaningful)`);
  assert(more === 0, `the first real frame made ${more} more programs`);
  return `${warmed} programs warmed, none made in the first real frame`;
});

await test('warmScene: a removed object is stood in for by one of its kind, also after another kind got its program', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const m = new THREE.MeshBasicMaterial();
  m.defines = { STEADY_STAND_KIND: 1 };
  const plain = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
  const picked = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.2, 0.2), m, 1);
  const standIn = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.2, 0.2), m, 1);
  picked.position.x = 0.3;
  standIn.position.x = -0.3;
  scene.add(plain, picked, standIn);
  const render = r.render;
  let renders = 0;
  r.render = function (this: THREE.WebGLRenderer, s: THREE.Object3D, c: THREE.Camera) {
    render.call(this, s, c);
    // after the plain mesh's frame, the instanced mesh picked leaves
    if (++renders === 1) scene.remove(picked);
  };
  try {
    await warmScene(r, scene, cam);
  } finally {
    r.render = render;
  }
  const before = programCount(r);
  r.render(scene, cam);
  const more = programCount(r) - before;
  r.forceContextLoss();
  assert(more === 0, `the first real frame made ${more} more programs (the instanced kind was not warmed)`);
  return 'the instanced kind was warmed with the other instanced mesh';
});

await test('warmScene: an object added on every layer while it warms is not drawn in the warm-up', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  for (let i = 0; i < 3; i++) {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_ADDED_ALL: i };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.3;
    scene.add(mesh);
  }
  const late = new THREE.MeshBasicMaterial();
  late.defines = { STEADY_ADDED_ALL: 99 };
  const lateMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), late);
  lateMesh.layers.enableAll();
  const render = r.render;
  let renders = 0;
  r.render = function (this: THREE.WebGLRenderer, s: THREE.Object3D, c: THREE.Camera) {
    render.call(this, s, c);
    if (++renders === 1) scene.add(lateMesh);
  };
  try {
    await warmScene(r, scene, cam);
  } finally {
    r.render = render;
  }
  const drawn = !!programOf(r, late);
  r.forceContextLoss();
  assert(renders >= 3, `${renders} warm-up frames (test is not meaningful)`);
  assert(!drawn, 'the object added while warming was drawn in a warm-up frame');
  return 'the object added on every layer stayed hidden while warming';
});

await test('warmScene: a mesh whose group was removed counts as removed', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const m = new THREE.MeshBasicMaterial();
  m.defines = { STEADY_GROUP_GONE: 1 };
  const group = new THREE.Group();
  const picked = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
  group.add(picked);
  const standIn = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
  standIn.position.x = -0.3;
  const first = new THREE.MeshBasicMaterial();
  first.defines = { STEADY_GROUP_GONE: 0 };
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), first), group, standIn);
  const render = r.render;
  let renders = 0, pickedDrawn = 0;
  picked.onBeforeRender = () => void pickedDrawn++;
  r.render = function (this: THREE.WebGLRenderer, s: THREE.Object3D, c: THREE.Camera) {
    render.call(this, s, c);
    // after the first warm-up frame the group (not the mesh) leaves: the mesh keeps its parent
    if (++renders === 1) scene.remove(group);
  };
  try {
    await warmScene(r, scene, cam);
  } finally {
    r.render = render;
  }
  const got = !!programOf(r, m);
  r.forceContextLoss();
  assert(got, 'the material of the mesh whose group left was never compiled (the warm-up frame drew nothing)');
  return 'the material was compiled with the other object';
});

await test('warmScene: a shadow drawn on request is asked for again after warming', async () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  const cam = camera();
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(0, 3, 3);
  l.castShadow = true;
  l.shadow.autoUpdate = false;
  l.shadow.needsUpdate = true;
  scene.add(l);
  for (let i = 0; i < 3; i++) {
    const m = new THREE.MeshLambertMaterial();
    m.defines = { STEADY_WARM_SHADOW: i };
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.3;
    mesh.castShadow = true;
    scene.add(mesh);
  }
  await warmScene(r, scene, cam);
  const owed = l.shadow.needsUpdate;
  r.forceContextLoss();
  assert(owed, 'the shadow was drawn with one caster and not asked for again');
  return 'the shadow is still asked for, for the scene’s first real frame';
});

await test('warmScene: puts every object back, shared layers included, and hides objects added while it warms', async () => {
  const r = makeRenderer();
  const cam = camera();
  const scene = new THREE.Scene();
  const shared = new THREE.Layers();
  const meshes = [0, 1, 2].map((i) => {
    const m = new THREE.MeshBasicMaterial();
    m.defines = { STEADY_WARM_LAYERS: i };
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.2), m);
    mesh.position.x = i * 0.3 - 0.3;
    scene.add(mesh);
    return mesh;
  });
  // two of them share one layers object
  meshes[1].layers = shared;
  meshes[2].layers = shared;
  let late: THREE.Mesh | null = null;
  const render = r.render;
  r.render = function (this: THREE.WebGLRenderer, s: THREE.Object3D, c: THREE.Camera) {
    render.call(this, s, c);
    // an object added after the first warm-up frame
    if (!late) {
      late = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshBasicMaterial());
      scene.add(late);
    }
  };
  try {
    await warmScene(r, scene, cam);
  } finally {
    r.render = render;
  }
  // the three planes went up (the two sharing layers together), the box added meanwhile did not
  const geometries = r.info.memory.geometries;
  const masks = [...meshes, late!].map((m) => m.layers.mask);
  r.forceContextLoss();
  assert(masks.every((x) => x === 1), `layers left as ${masks.join(', ')}`);
  assert(geometries === 3, `${geometries} geometries uploaded while warming (3 planes expected, not the box added meanwhile)`);
  return `layers put back (${masks.join(', ')}); the object added meanwhile was hidden`;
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

await test('SpriteBatch: under a mirrored parent it is drawn as THREE.Sprite is', () => {
  const r = makeRenderer();
  const cam = camera();
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.needsUpdate = true;
  const scene = new THREE.Scene();
  const group = new THREE.Group();
  group.scale.x = -1;
  scene.add(group);
  const batch = new SpriteBatch(tex);
  group.add(batch);
  batch.addSprite(0xffffff, 1).scale.setScalar(0.5);
  r.render(scene, cam);
  const px = new Uint8Array(4);
  const gl = r.getContext();
  gl.readPixels(32, 32, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  r.forceContextLoss();
  assert(px[0] > 200, `the centre is rgb(${px[0]}, ${px[1]}, ${px[2]}): the sprite was culled`);
  return 'the sprite is drawn under a parent with scale.x = -1';
});

await test('SpriteBatch: a batch in an LOD level shown again draws where its sprites are now', () => {
  const r = makeRenderer();
  const cam = camera();
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.needsUpdate = true;
  const scene = new THREE.Scene();
  const lod = new THREE.LOD();
  const near = new THREE.Group(), far = new THREE.Group();
  lod.addLevel(near, 0);
  lod.addLevel(far, 2);
  scene.add(lod);
  const batch = new SpriteBatch(tex);
  near.add(batch);
  const s = batch.addSprite(0xffffff, 1);
  s.scale.setScalar(0.15);
  const gl = r.getContext();
  const lit = (x: number, y: number) => {
    const px = new Uint8Array(4);
    gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return px[0] > 200;
  };
  cam.position.z = 1;
  r.render(scene, cam);
  const first = lit(32, 32);
  // far away: the near level (and the batch) hidden; the sprite moves meanwhile
  cam.position.z = 4;
  r.render(scene, cam);
  s.position.x = 0.25;
  cam.position.z = 1;
  r.render(scene, cam);
  const centre = lit(32, 32);
  // 0.25 at distance 1, half-height tan(25°): about 17 pixels right of the centre
  const moved = lit(49, 32) || lit(50, 32) || lit(48, 32);
  r.forceContextLoss();
  assert(first, 'the sprite was not drawn at first (test is not meaningful)');
  assert(!centre && moved, `the shown batch drew its sprite ${centre ? 'where it was before' : 'nowhere'}`);
  return 'the batch shown again drew the sprite at its new place';
});

await test('SpriteBatch: looks like THREE.Sprite under a scaled parent, a texture offset and logarithmic depth', () => {
  const r = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true, logarithmicDepthBuffer: true });
  r.setSize(64, 64, false);
  r.setPixelRatio(1);
  document.getElementById('canvases')!.append(r.domElement);
  const cam = camera();
  // red | blue, shown through offset and repeat: only the blue half
  const tex = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]), 2, 1);
  tex.magFilter = tex.minFilter = THREE.NearestFilter;
  tex.offset.set(0.5, 0);
  tex.repeat.set(0.5, 1);
  tex.needsUpdate = true;
  const draw = (batched: boolean) => {
    const scene = new THREE.Scene();
    // an opaque wall in front of the left half of the sprite
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(1, 3), new THREE.MeshBasicMaterial({ color: 0x00ff00 }));
    wall.position.set(-0.5, 0, 0.5);
    scene.add(wall);
    const group = new THREE.Group();
    group.scale.setScalar(2);
    scene.add(group);
    if (batched) {
      const batch = new SpriteBatch(tex, null, { blending: THREE.NormalBlending });
      group.add(batch);
      batch.addSprite(0xffffff, 1).scale.setScalar(0.6);
    } else {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, blending: THREE.NormalBlending, depthWrite: false }));
      s.scale.setScalar(0.6);
      group.add(s);
    }
    r.render(scene, cam);
    return pixels(r);
  };
  const plain = draw(false), batch = draw(true);
  r.forceContextLoss();
  let max = 0, at = -1;
  for (let i = 0; i < plain.length; i++) {
    const d = Math.abs(plain[i] - batch[i]);
    if (d > max) {
      max = d;
      at = i >> 2;
    }
  }
  const blue = (px: Uint8Array) => {
    let n = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i + 2] > 200 && px[i] < 50 && px[i + 1] < 50) n++;
    return n;
  };
  assert(blue(plain) > 50, `THREE.Sprite showed ${blue(plain)} blue pixels (test is not meaningful)`);
  assert(max <= 8, `the batch differs from THREE.Sprite by ${max} at pixel (${at % 64}, ${Math.floor(at / 64)}); blue pixels: sprite ${blue(plain)}, batch ${blue(batch)}`);
  return `same image as THREE.Sprite (largest difference ${max}), ${blue(batch)} blue pixels`;
});

await test('SpriteBatch: a second renderer uploading it with its material hidden leaves no stale sprite', () => {
  const tex = new THREE.DataTexture(new Uint8Array(16 * 4).fill(255), 4, 4);
  tex.needsUpdate = true;
  const scene = new THREE.Scene();
  const batch = new SpriteBatch(tex, null, { blending: THREE.NormalBlending });
  scene.add(batch);
  const a = batch.addSprite(0xffffff, 1), b = batch.addSprite(0xffffff, 1);
  a.scale.setScalar(0.5);
  b.scale.setScalar(0.5);
  a.position.set(-1.2, 0, 0);
  b.position.set(1.2, 0, 0);
  const one = makeRenderer(64), two = makeRenderer(64);
  const cam = camera();
  const hiddenDraw = () => {
    batch.material.visible = false;
    two.render(scene, cam);
    batch.material.visible = true;
  };
  one.render(scene, cam);
  hiddenDraw();
  // the second renderer takes the first sprite's move with its material hidden (as a CompileBudget may hide it)
  a.position.set(0, 1.2, 0);
  hiddenDraw();
  // then the first renderer draws after the other sprite moved
  b.position.set(1.2, -0.2, 0);
  one.render(scene, cam);
  const px = pixels(one);
  const red = (x: number, y: number) => px[(y * 64 + x) * 4];
  const top = red(32, 51), left = red(11, 32);
  batch.dispose();
  one.forceContextLoss();
  two.forceContextLoss();
  assert(top > 128 && left < 64, `the first renderer drew the moved sprite where it was before (top ${top}, left ${left})`);
  return `the first renderer drew the sprite the other one uploaded at its new place (top ${top}, left ${left})`;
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

await test('GpuSweeper: a geometry sharing an attribute with a swept one still draws its changes', () => {
  const r = makeRenderer();
  const cam = camera();
  const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2 }).watch(r);
  // two primitives of one glTF mesh: the same position accessor, their own index
  const plane = new THREE.PlaneGeometry(0.6, 0.6);
  const pos = plane.attributes.position as THREE.BufferAttribute;
  // off the centre at first
  for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) - 1.2);
  const shared = (color: number) => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', pos);
    g.setIndex(plane.index!.clone());
    return new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color }));
  };
  const gone = shared(0xff0000), stays = shared(0x00ff00);
  const scene = new THREE.Scene();
  scene.add(gone, stays);
  let disposed = 0;
  gone.geometry.addEventListener('dispose', () => disposed++);
  sweeper.update(scene, 1);
  r.render(scene, cam);
  scene.remove(gone);
  for (let i = 0; i < 12 && disposed === 0; i++) {
    sweeper.update(scene, 1);
    r.render(scene, cam);
  }
  // the one left moves onto the centre
  for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) + 1.2);
  pos.needsUpdate = true;
  r.render(scene, cam);
  const px = pixels(r);
  const c = ((32 * 64) + 32) * 4;
  const green = px[c + 1] > 200 && px[c] < 50;
  sweeper.dispose();
  r.forceContextLoss();
  assert(disposed === 1, 'the geometry out of the scene was not swept');
  assert(green, `the centre pixel is rgb(${px[c]}, ${px[c + 1]}, ${px[c + 2]}): the geometry left draws from the buffer deleted with the swept one`);
  return 'the swept geometry left the shared position buffer alone; the other one drew its moved vertices';
});

await test('GpuSweeper: a shadow map’s depth texture is never swept, whatever sweepable says', () => {
  const r = makeRenderer();
  r.shadowMap.enabled = true;
  r.shadowMap.autoUpdate = false;
  r.shadowMap.needsUpdate = true;
  const cam = camera();
  const sweeper = new GpuSweeper({ everySeconds: 1, idleSeconds: 2, sweepable: () => true }).watch(r);
  const scene = new THREE.Scene();
  const l = new THREE.DirectionalLight(0xffffff, 1);
  l.position.set(0, 3, 3);
  l.castShadow = true;
  const caster = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), new THREE.MeshLambertMaterial());
  caster.castShadow = true;
  scene.add(l, caster);
  r.render(scene, cam);
  const depth = l.shadow.map?.depthTexture ?? null;
  let disposed = 0;
  depth?.addEventListener('dispose', () => disposed++);
  // the static shadow map is drawn once: its depth texture is never seen again
  for (let i = 0; i < 8; i++) {
    sweeper.update(scene, 1);
    r.render(scene, cam);
  }
  sweeper.dispose();
  r.forceContextLoss();
  assert(depth, 'no depth texture on the shadow map (test is not meaningful)');
  assert(disposed === 0, 'the shadow map’s depth texture was disposed');
  return 'the static shadow map kept its depth texture';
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
