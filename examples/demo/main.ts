// three-steady visual demo: glows on one draw call, one-pass portal rings, point lights in a loop, effects that are
// made and disposed every frame without linking shaders again, a context-loss button and a GPU sweeper.
import * as THREE from 'three';
import { GpuSweeper, SpriteBatch, guardContextLoss, keepPrograms, rollPointLights, singlePassGlows, type ProgramKeeper } from '../../src/index.js';

// global patches first, before any material or program exists
singlePassGlows();
rollPointLights();

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
document.body.append(renderer.domElement);

const $ = (id: string) => document.getElementById(id)!;
const status = $('status');
const guard = guardContextLoss(renderer, {
  waitMs: 3000,
  onGone: () => {
    status.textContent = 'context still lost after 3 s: a game would save and reload here';
  },
  onRestored: () => {
    status.textContent = 'context restored, three.js re-uploaded everything';
  },
});
let keeper: ProgramKeeper | null = keepPrograms(renderer);
const sweeper = new GpuSweeper({ everySeconds: 2, idleSeconds: 6 }).watch(renderer);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x07060f);
scene.fog = new THREE.Fog(0x07060f, 8, 22);
const camera = new THREE.PerspectiveCamera(55, innerWidth / innerHeight, 0.1, 60);
camera.position.set(0, 3.2, 9);
camera.lookAt(0, 1.8, 0);

// ground and a few pillars, lit by eight moving point lights (rolled into a loop by rollPointLights)
const ground = new THREE.Mesh(new THREE.CircleGeometry(12, 64), new THREE.MeshStandardMaterial({ color: 0x1b1830, roughness: 0.85 }));
ground.rotation.x = -Math.PI / 2;
scene.add(ground);
const pillarMat = new THREE.MeshStandardMaterial({ color: 0x5a5470, roughness: 0.5, metalness: 0.2 });
for (let i = 0; i < 8; i++) {
  // (offset so no pillar stands between the camera and the rings)
  const a = ((i + 0.5) / 8) * Math.PI * 2;
  const p = new THREE.Mesh(new THREE.CylinderGeometry(0.25, 0.32, 3, 16), pillarMat);
  p.position.set(Math.cos(a) * 5, 1.5, Math.sin(a) * 5);
  scene.add(p);
}
scene.add(new THREE.HemisphereLight(0x6655aa, 0x110f1c, 0.4));
const lights: THREE.PointLight[] = [];
const hues = [0xff3355, 0xff9933, 0xffee44, 0x55ff88, 0x33ccff, 0x6677ff, 0xcc55ff, 0xff55bb];
for (const h of hues) {
  const l = new THREE.PointLight(h, 10, 9);
  lights.push(l);
  scene.add(l);
}

// portal rings: transparent, double-sided, additive: one pass each with singlePassGlows
const ringMat = new THREE.MeshBasicMaterial({ color: 0x55aaff, transparent: true, opacity: 0.55, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false });
const rings: THREE.Mesh[] = [];
for (let i = 0; i < 6; i++) {
  const r = new THREE.Mesh(new THREE.TorusGeometry(1.1 + i * 0.22, 0.04, 8, 96), ringMat);
  r.position.y = 2.4;
  rings.push(r);
  scene.add(r);
}

// 400 glows on one draw call
function glowTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.3, 'rgba(255,255,255,0.5)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
const batch = new SpriteBatch(glowTexture(), null, { capacity: 400 });
scene.add(batch);
const glows = Array.from({ length: 400 }, (_, i) => {
  const s = batch.addSprite(new THREE.Color().setHSL((i / 400) * 0.8 + 0.5, 0.9, 0.6), 0.8);
  s.scale.setScalar(0.25 + (i % 7) * 0.04);
  return { s, a: Math.random() * Math.PI * 2, r: 1.5 + Math.random() * 5, y: 0.2 + Math.random() * 3.5, v: 0.1 + Math.random() * 0.4 };
});

// Short-lived effects, the way games make them: a burst of new materials, disposed when the burst ends. The three
// kinds take turns and each burst is gone before the next one starts, so without the keeper every burst links its
// shader program again; with the keeper the counter stays flat.
type Fx = { mesh: THREE.Mesh; t: number };
const fxList: Fx[] = [];
const fxGeo = new THREE.IcosahedronGeometry(0.35, 1);
const FX_LIFE = 0.6, FX_EVERY = 1.0;
const fxKinds: (() => THREE.Material)[] = [
  () => new THREE.MeshPhysicalMaterial({ color: new THREE.Color().setHSL(Math.random(), 0.8, 0.55), clearcoat: 1, roughness: 0.2 }),
  () => new THREE.MeshToonMaterial({ color: new THREE.Color().setHSL(Math.random(), 0.9, 0.6) }),
  () =>
    new THREE.ShaderMaterial({
      uniforms: { tint: { value: new THREE.Color().setHSL(Math.random(), 0.9, 0.6) } },
      vertexShader: 'varying vec3 vN; void main(){ vN = normalMatrix * normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'uniform vec3 tint; varying vec3 vN; void main(){ float f = pow(1.0 - abs(normalize(vN).z), 2.0); gl_FragColor = vec4(tint * (0.4 + 1.6 * f), 1.0); }',
    }),
];
let fxOn = true;
let fxTurn = 0;
function spawnFx(count = 6) {
  const make = fxKinds[fxTurn++ % fxKinds.length];
  for (let i = 0; i < count; i++) {
    const mesh = new THREE.Mesh(fxGeo, make());
    const a = Math.random() * Math.PI * 2;
    mesh.position.set(Math.cos(a) * 3, 0.4, Math.sin(a) * 3);
    scene.add(mesh);
    fxList.push({ mesh, t: 0 });
  }
}

// counting links: every program object the renderer has not had before was linked
const seenPrograms = new WeakSet<object>();
let linked = 0;
function countLinks() {
  for (const p of renderer.info.programs ?? []) {
    if (!seenPrograms.has(p)) {
      seenPrograms.add(p);
      linked++;
    }
  }
}

$('keep').addEventListener('click', (e) => {
  const b = e.currentTarget as HTMLButtonElement;
  if (keeper) {
    keeper.dispose();
    keeper = null;
    b.textContent = 'Program keeper: off';
  } else {
    keeper = keepPrograms(renderer);
    b.textContent = 'Program keeper: on';
  }
});
$('fx').addEventListener('click', (e) => {
  fxOn = !fxOn;
  (e.currentTarget as HTMLButtonElement).textContent = `Effects: ${fxOn ? 'on' : 'off'}`;
});
$('lose').addEventListener('click', () => {
  const ext = renderer.getContext().getExtension('WEBGL_lose_context');
  if (!ext) return;
  ext.loseContext();
  // draw straight away, in the gap before the browser's webglcontextlost event: without the guard this throws
  spawnFx();
  renderer.render(scene, camera);
  status.textContent = 'context lost: the loop keeps running; restoring in 1.5 s';
  setTimeout(() => ext.restoreContext(), 1500);
});

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

const stats = $('stats');
const clock = new THREE.Clock();
let frames = 0, fpsAt = 0, fps = 0, spawnAt = 0;
renderer.setAnimationLoop(() => {
  const dt = Math.min(clock.getDelta(), 0.1), t = clock.elapsedTime;
  lights.forEach((l, i) => {
    const a = t * 0.5 + (i / lights.length) * Math.PI * 2;
    l.position.set(Math.cos(a) * 4, 1 + Math.sin(t + i) * 0.8, Math.sin(a) * 4);
  });
  rings.forEach((r, i) => {
    r.rotation.x = t * (0.3 + i * 0.07);
    r.rotation.y = t * (0.2 + i * 0.05);
  });
  for (const g of glows) {
    g.a += g.v * dt;
    g.s.position.set(Math.cos(g.a) * g.r, g.y + Math.sin(t * 2 + g.r) * 0.15, Math.sin(g.a) * g.r);
  }
  if (fxOn && t - spawnAt > FX_EVERY) {
    spawnAt = t;
    spawnFx();
  }
  for (let i = fxList.length - 1; i >= 0; i--) {
    const f = fxList[i];
    f.t += dt;
    f.mesh.position.y += dt * 3;
    f.mesh.rotation.y += dt * 3;
    if (f.t > FX_LIFE) {
      scene.remove(f.mesh);
      (f.mesh.material as THREE.Material).dispose();
      fxList.splice(i, 1);
    }
  }
  sweeper.update(scene, dt);
  renderer.render(scene, camera);
  countLinks();
  frames++;
  if (t - fpsAt > 0.5) {
    fps = Math.round(frames / (t - fpsAt));
    frames = 0;
    fpsAt = t;
    const k = keeper?.stats();
    stats.textContent = [
      `fps                ${fps}`,
      `draw calls         ${renderer.info.render.calls}  (400 glows = 1 call, 6 rings = 6 calls)`,
      `programs alive     ${renderer.info.programs?.length ?? 0}`,
      `programs linked    ${linked}  ${k ? '(keeper on: stays flat)' : '(keeper off: climbs with every effect)'}`,
      `context            ${guard.lost ? 'LOST' : 'ok'}`,
      `sweeper            ${sweeper.stats().tracked} tracked, ${sweeper.stats().disposed} freed`,
    ].join('\n');
  }
});
