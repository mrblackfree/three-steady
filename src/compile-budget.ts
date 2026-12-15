import * as THREE from 'three';
import { listenerOnAll, ownListeners, recordDisposeListeners, TEXTURE_SLOTS } from './internal.js';

/**
 * Why this exists
 * ---------------
 * When a level appears, every material in it needs a shader program, and three.js compiles each one inside the first
 * frame that draws it. On iOS, WebKit compiles them to Metal while the frame waits; a frame that compiles a dozen
 * programs can take seconds, and iPhones then kill the page. In the game this was taken from, App Review's iPhones lost
 * the page on the way into town about every other try: 14 programs in the first frame, 12 more in the frame the
 * player's body came in.
 *
 * What the budget does
 * --------------------
 * While it is running, a frame may draw only `perFrame` materials that need a program, picked among those on an
 * object in the camera's view. That is a material with no program yet, and also one whose program three must make
 * again: after `needsUpdate`, when the number of lights changes (lit materials), and for one object when it is the
 * first of its kind with that material (skinned, instanced, batched, morphed) or the first in a scene whose fog or
 * environment the material has not been drawn with (each one is remembered, so scenes drawn in turn cost nothing). A
 * transparent double-sided material counts twice (three draws it back, then front, with a program each). The others are hidden for that frame (`material.visible = false`, or the object's layers for a single
 * object; three reads both per draw, and neither changes a program) and get their turn in the next frames. A material
 * out of view is left alone (three does not draw it, and it still casts its shadow); when the camera turns to it, it
 * waits for its turn like the others.
 *
 * A material with several kinds of objects needs a program per kind, and each counts. An object that needs programs
 * for several of its materials (groups) gets them all in one frame or waits.
 *
 * It also spreads uploads: geometries and textures going to the GPU for the first time, at most
 * `uploadBytesPerFrame` a frame (the first of each frame always goes, and a material's turn brings its textures within
 * the same limit). An object whose geometry must wait is hidden by its layers (three uploads an object's buffers before
 * it looks at its material). A texture three did not upload after all (a slot the material's program does not sample)
 * is not counted again.
 *
 * Hidden materials and objects are shown again right after the frame. The budget looks at objects the way three is
 * about to draw them: world matrices of this frame, LOD levels picked for this camera, an array material through its
 * geometry's groups. A material that had its turn and still did not get its program (three did not draw it after all)
 * waits behind the others from then on, and after three such turns it is let be, so it can never hold them up. With an
 * `ArrayCamera` or in WebXR every object on the camera's layers counts as in view.
 *
 * Call `before()` and `after()` around every render, also while the budget is not running: that is how it learns which
 * geometries the renderer has uploaded (three tells this only to the geometry, by the dispose listener it adds). A
 * `before()` / `after()` pair inside a render that is itself between `before()` and `after()` (a render to a target from
 * `onBeforeRender`) passes through. Light counts are kept per scene. Not spread: the scene's `overrideMaterial`, a light
 * change in the very frame the budget starts, a program change for a reason three keeps no record of (tone mapping or
 * colour space when drawing into a different target, clipping planes, a new `envMap` on the material itself), and,
 * before the renderer has uploaded any geometry, new geometries that already carry a dispose listener of your own (the
 * budget cannot tell them from uploaded ones until three uploads its first).
 *
 * Run it only around moments that bring many new materials at once (entering a level, a big spawn); the scene fills in
 * over a few frames, which is usually hidden behind a fade or a loading cover anyway.
 */

export interface CompileBudgetOptions {
  /** Programs allowed per frame. Default 2. */
  perFrame?: number;
  /** A frame that took longer than this (ms) since the previous one gets only one program. Default 160. */
  slowFrameMs?: number;
  /**
   * Geometry and texture data sent to the GPU for the first time per frame, in bytes; the first upload of a frame always
   * goes, however big. Default 4 MiB. `Infinity` leaves uploads alone.
   */
  uploadBytesPerFrame?: number;
}

/** What three keeps in `renderer.properties` per material and per texture (the parts the budget reads). */
interface Kept {
  currentProgram?: unknown;
  __version?: number;
  needsLights?: boolean;
  lightsStateVersion?: number;
  fog?: { isFogExp2?: boolean } | null;
  environment?: unknown;
  skinning?: boolean;
  instancing?: boolean;
  batching?: boolean;
  instancingColor?: boolean;
  instancingMorph?: boolean;
  batchingColor?: boolean;
  morphTargets?: boolean;
  morphNormals?: boolean;
  morphColors?: boolean;
  morphTargetsCount?: number;
  vertexAlphas?: boolean;
  vertexTangents?: boolean;
  __webglInit?: boolean;
}
type Props = { get(o: object): Kept };
const hasProgram = (props: Props, m: THREE.Material) => !!props.get(m).currentProgram;

/** What the budget reads on an object. */
type Item = THREE.Object3D & {
  material?: THREE.Material | THREE.Material[];
  geometry?: THREE.BufferGeometry;
  isMesh?: boolean;
  isPoints?: boolean;
  isLine?: boolean;
  isSprite?: boolean;
  isLOD?: boolean;
  autoUpdate?: boolean;
  update?: (camera: THREE.Camera) => void;
  intersectsFrustum?: (f: THREE.Frustum) => boolean;
  isSkinnedMesh?: boolean;
  isInstancedMesh?: boolean;
  isBatchedMesh?: boolean;
  instanceColor?: unknown;
  morphTexture?: unknown;
  _colorsTexture?: unknown;
};
type Light = THREE.Object3D & {
  isLight?: boolean;
  isAmbientLight?: boolean;
  isLightProbe?: boolean;
  isSunLight?: boolean;
  isDirectionalLight?: boolean;
  isSpotLight?: boolean;
  isRectAreaLight?: boolean;
  isPointLight?: boolean;
  isHemisphereLight?: boolean;
  map?: unknown;
};
type Mat = THREE.Material & {
  fog?: boolean;
  envMap?: unknown;
  vertexColors?: boolean;
  normalMap?: unknown;
  anisotropy?: number;
  isMeshStandardMaterial?: boolean;
  isMeshLambertMaterial?: boolean;
  isMeshPhongMaterial?: boolean;
  uniforms?: Record<string, { value?: unknown } | undefined>;
};

const drawable = (x: Item) => !!(x.isMesh || x.isPoints || x.isLine || x.isSprite);

/** Whether three would draw `o` with this frustum: the same test three runs before drawing. */
function inView(o: Item, f: THREE.Frustum): boolean {
  if (!o.frustumCulled) return true;
  // three r160–r18x test in the renderer; newer ones ask the object
  if (typeof o.intersectsFrustum === 'function') return o.intersectsFrustum(f);
  return o.isSprite ? f.intersectsSprite(o as unknown as THREE.Sprite) : f.intersectsObject(o);
}

/**
 * The parts of a program three picks by the object it draws (skinning, instancing, batching, morphing, vertex alpha and
 * tangents), as one number; {@link programKey} reads the same from what three recorded for the material's program.
 */
function objectKey(o: Item, m: Mat): number {
  const g = o.geometry, ma = g?.morphAttributes, at = g?.attributes;
  const inst = o.isInstancedMesh === true, bat = o.isBatchedMesh === true;
  let k = (o.isSkinnedMesh ? 1 : 0) | (inst ? 2 : 0) | (bat ? 4 : 0);
  if (inst && o.instanceColor) k |= 8;
  if (inst && o.morphTexture) k |= 16;
  if (bat && o._colorsTexture) k |= 32;
  if (ma?.position) k |= 64;
  if (ma?.normal) k |= 128;
  if (ma?.color) k |= 256;
  if (m.vertexColors === true && at?.color && at.color.itemSize === 4) k |= 512;
  if (at?.tangent && (m.normalMap || (m.anisotropy ?? 0) > 0)) k |= 1024;
  const morph = ma?.position || ma?.normal || ma?.color;
  return k + (morph ? morph.length : 0) * 2048;
}
function programKey(p: Kept): number {
  const k =
    (p.skinning ? 1 : 0) | (p.instancing ? 2 : 0) | (p.batching ? 4 : 0) | (p.instancingColor ? 8 : 0) | (p.instancingMorph ? 16 : 0) | (p.batchingColor ? 32 : 0) |
    (p.morphTargets ? 64 : 0) | (p.morphNormals ? 128 : 0) | (p.morphColors ? 256 : 0) | (p.vertexAlphas ? 512 : 0) | (p.vertexTangents ? 1024 : 0);
  return k + (p.morphTargetsCount ?? 0) * 2048;
}

/** Counts a light the way three's lights hash does (a change of any count makes every lit material's program again). */
function countLight(c: Int32Array, l: Light) {
  if (l.isAmbientLight) return;
  if (l.isLightProbe) c[11]++;
  else if (l.isSunLight) {
    c[0]++;
    if (l.castShadow) c[1]++;
  } else if (l.isDirectionalLight) {
    c[2]++;
    if (l.castShadow) c[3]++;
  } else if (l.isSpotLight) {
    c[4]++;
    if (l.map) c[5]++;
    if (l.castShadow) c[6]++;
  } else if (l.isRectAreaLight) c[7]++;
  else if (l.isPointLight) {
    c[8]++;
    if (l.castShadow) c[9]++;
  } else if (l.isHemisphereLight) c[10]++;
}

const fogKind = (f: unknown) => (f ? ((f as { isFogExp2?: boolean }).isFogExp2 ? 2 : 1) : 0);

/** Whether three lights `m` (its programs depend on the number of lights), as three's materialNeedsLights decides. */
function lit(m: Mat & { isMeshToonMaterial?: boolean; isShadowMaterial?: boolean; isShaderMaterial?: boolean; lights?: boolean }): boolean {
  return !!(m.isMeshLambertMaterial || m.isMeshToonMaterial || m.isMeshPhongMaterial || m.isMeshStandardMaterial || m.isShadowMaterial || (m.isShaderMaterial && m.lights === true));
}
/** Whether `m` takes the scene's environment (its programs then depend on it). */
const usesEnvironment = (m: Mat) => !!(m.isMeshStandardMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial) && !m.envMap;
/** Programs three makes for one draw of `m`: a transparent double-sided material is drawn back, then front. */
const passes = (m: THREE.Material) => (m.transparent && m.side === THREE.DoubleSide && !m.forceSinglePass ? 2 : 1);

const byteLength = (a: unknown) => {
  const x = a as { isInterleavedBufferAttribute?: boolean; data?: { array?: ArrayBufferView }; array?: ArrayBufferView };
  return (x.isInterleavedBufferAttribute ? x.data?.array : x.array)?.byteLength ?? 0;
};
function geometryBytes(g: THREE.BufferGeometry): number {
  let n = g.index ? byteLength(g.index) : 0;
  for (const k in g.attributes) n += byteLength(g.attributes[k]);
  const morph = g.morphAttributes as Record<string, unknown[] | undefined>;
  for (const k in morph) for (const a of morph[k] ?? []) n += byteLength(a);
  return n;
}

/** Bytes three sends the first time it draws texture `t`; 0 once it is on the GPU (or while it has no image yet). */
function firstUploadBytes(props: Props, t: unknown): number {
  const x = t as THREE.Texture & { isRenderTargetTexture?: boolean; isCompressedTexture?: boolean; mipmaps?: { data?: ArrayBufferView }[] };
  if (!x || !x.isTexture || x.isRenderTargetTexture || x.version === 0) return 0;
  if (props.get(x).__webglInit !== undefined) return 0;
  const images = (Array.isArray(x.image) ? x.image : [x.image]) as ({ data?: ArrayBufferView; width?: number; height?: number; depth?: number; videoWidth?: number; videoHeight?: number; mipmaps?: { data?: ArrayBufferView }[] } | null)[];
  let n = 0;
  if (x.isCompressedTexture) {
    for (const mip of x.mipmaps ?? []) n += mip?.data?.byteLength ?? 0;
    for (const img of images) for (const mip of img?.mipmaps ?? []) n += mip?.data?.byteLength ?? 0;
    return n;
  }
  for (const img of images) {
    if (!img) continue;
    n += img.data?.byteLength ?? (img.width ?? img.videoWidth ?? 0) * (img.height ?? img.videoHeight ?? 0) * (img.depth ?? 1) * 4;
  }
  return x.generateMipmaps ? Math.ceil((n * 4) / 3) : n;
}

/** Per renderer: three's geometry-dispose handler, which it adds to a geometry when it uploads it (learned once per context). */
const geometryHandlers = new WeakMap<THREE.WebGLRenderer, { info: object; fn: ((e: unknown) => void) | null }>();

/**
 * What a frame is about to draw, the way three will see it: the camera's frustum and layers, world matrices of this
 * frame, LOD levels for this camera, array materials through their geometry's groups, the override material.
 */
class View {
  readonly frustum = new THREE.Frustum();
  private readonly viewProjection = new THREE.Matrix4();
  camera: THREE.Camera | null = null;
  /** ArrayCamera or WebXR: every object on the camera's layers counts as in view (three culls per sub-camera). */
  loose = false;
  /** The scene updates world matrices in render(): candidates are brought up to date before they are tested. */
  matrices = false;
  override: THREE.Material | null = null;

  /** The layers three tests objects and lights against: the camera's, or in WebXR the XR camera's. */
  layers: THREE.Layers | null = null;

  set(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera) {
    this.camera = camera;
    this.layers = camera.layers;
    this.matrices = scene.matrixWorldAutoUpdate === true;
    const sc = scene as THREE.Scene;
    this.override = sc.isScene ? sc.overrideMaterial : null;
    const xr = renderer.xr as { enabled?: boolean; isPresenting?: boolean } | undefined;
    this.loose = (camera as THREE.ArrayCamera).isArrayCamera === true || (xr?.enabled === true && xr.isPresenting === true);
    if (this.loose) {
      if (!(camera as THREE.ArrayCamera).isArrayCamera) this.layers = (renderer.xr as { getCamera?: () => THREE.Camera }).getCamera?.()?.layers ?? camera.layers;
      return;
    }
    // as render() does: a camera without a parent is updated there, one with a parent by the scene's update
    if (camera.parent === null) {
      if (camera.matrixWorldAutoUpdate === true) camera.updateMatrixWorld();
    } else if (this.matrices) camera.updateWorldMatrix(true, false);
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.viewProjection, THREE.WebGLCoordinateSystem, (camera as { reversedDepth?: boolean }).reversedDepth === true);
  }

  /** False for an object three will not draw with this camera (layers); picks an LOD's level first. */
  admit(o: Item): boolean {
    if (o.isLOD && o.autoUpdate === true && o.update && !this.loose) {
      if (this.matrices) o.updateWorldMatrix(true, false);
      o.update(this.camera!);
    }
    if (!drawable(o) || !o.material) return false;
    return o.layers.test(this.layers!);
  }

  /** The object's material three will need a program for, or null when it draws `m` with the override material. */
  own(m: THREE.Material | null | undefined): THREE.Material | null {
    if (!m || !m.visible) return null;
    if (this.override && m.allowOverride !== false) return null;
    return m;
  }

  visible(o: Item): boolean {
    if (this.loose) return true;
    if (this.matrices && o.frustumCulled) o.updateWorldMatrix(true, false);
    return inView(o, this.frustum);
  }
}

/** Calls `fn(o, m)` for each material three draws `o` with: an array material only through its geometry's groups. */
function eachMaterial(o: Item, fn: (o: Item, m: THREE.Material | undefined) => void) {
  const mat = o.material!;
  if (!Array.isArray(mat)) return fn(o, mat);
  const groups = o.geometry?.groups;
  if (groups) for (let i = 0; i < groups.length; i++) fn(o, mat[groups[i].materialIndex ?? 0]);
}

/** Per scene: its light counts in its last frame of this run, and the light change now waiting (lit programs older than it are out of date). */
interface SceneState {
  run: number;
  lights: Int32Array;
  newest: number;
  staleBelow: number;
  change: number;
}

/**
 * The programs three already has for a material, as entries (see `entry`): the object's kind with the scene's fog,
 * environment and light counts where the material uses them. Forgotten when the material changes (`needsUpdate`).
 */
interface Known {
  v: number;
  keys: number[];
}

/** Turns a material may have without getting its program; then it is let be (three draws it when it draws it). */
const MAX_TRIES = 3;

/** Spreads shader compiles and uploads over frames. See the notes at the top of this file. */
export class CompileBudget {
  private on = false;
  private ending = false;
  private run = 0;
  private changes = 0;
  private waitingN = 0;
  private last = 0;
  private readonly perFrame: number;
  private readonly slowFrameMs: number;
  private readonly uploadBytes: number;
  private readonly view = new View();
  private props: Props | null = null;
  /** Turns a material had in view without getting the program it needed: it waits behind the others. Cleared when the budget ends. */
  private tries = new WeakMap<THREE.Material, number>();
  private readonly known = new WeakMap<THREE.Material, Known>();
  /** The version of a material compiled but never drawn (three records none until it draws it) when the budget first saw it. */
  private readonly compiledAt = new WeakMap<THREE.Material, number>();
  private readonly scenes = new WeakMap<THREE.Object3D, SceneState>();
  /** The light change a material already had its turn for (a material drawn in two scenes is not stale over and over). */
  private readonly lightsTurn = new WeakMap<THREE.Material, number>();
  /** Small ids for environments (part of an entry). */
  private readonly envIds = new WeakMap<object, number>();
  private nextEnv = 0;
  /** Textures let through that three did not upload for that material (a slot its program does not sample), while nothing changed. */
  private readonly unsampled = new WeakMap<THREE.Texture, { tv: number; m: THREE.Material; mv: number }>();
  /** Geometries let through that three did not upload (an object it did not draw after all): not counted again. */
  private readonly undrawn = new WeakSet<THREE.BufferGeometry>();
  /** The current renderer's geometry-dispose handler, and the listening that learns it. */
  private geometryHandler: ((e: unknown) => void) | null = null;
  private learning: { renderer: THREE.WebGLRenderer; added: [object, unknown][]; stop: () => void; before: number } | null = null;
  /** A frame is open (before() without after() yet) and the task that opened it is still running: a before() now is nested. */
  private open = false;
  private openTask = false;
  private nested = 0;
  private readonly taskEnded = () => {
    this.openTask = false;
  };

  /* this frame */
  private st: SceneState | null = null;
  private fog = 0;
  private envId = 0;
  private lightsHash = 0;
  private limit = false;
  private bytes = 0;
  private uploaded = false;
  private budget = 0;
  private readonly lights = new Int32Array(12);
  private readonly objs: Item[] = [];
  /** Per object: -1 not looked at yet, 0 out of view, 1 in view, 2 held back for its upload. */
  private readonly vis: number[] = [];
  private readonly pairObj: number[] = [];
  private readonly pairMat: THREE.Material[] = [];
  private cur = 0;
  private readonly needs = new Map<THREE.Material, boolean>();
  /** Materials that need a program → whether one of their objects is in view. */
  private readonly fresh = new Map<THREE.Material, boolean>();
  /** Their objects in view, with each object's entry. */
  private readonly freshObj: number[] = [];
  private readonly freshMat: THREE.Material[] = [];
  private readonly freshKey: number[] = [];
  private readonly later: THREE.Material[] = [];
  private readonly varObj: number[] = [];
  private readonly varMat: THREE.Material[] = [];
  private readonly varKey: number[] = [];
  private readonly geometryOk = new Map<THREE.BufferGeometry, boolean>();
  private readonly geometryObj: number[] = [];
  private readonly geometryLet: THREE.BufferGeometry[] = [];
  private readonly textureOk = new Map<THREE.Texture, boolean>();
  private readonly texturesLooked = new Set<THREE.Material>();
  private readonly pending: THREE.Texture[] = [];
  private pendingBytes = 0;
  private pendingRefused = false;
  private pendingMat: THREE.Material | null = null;
  /* what this frame changed, undone or noted in after() */
  private readonly granted: THREE.Material[] = [];
  /** Entries given a program this frame, per material. */
  private readonly grantedKeys = new Map<THREE.Material, number[]>();
  /** Each entry given a program this frame, with an object drawing it. */
  private readonly grantObj: number[] = [];
  private readonly grantMat: THREE.Material[] = [];
  private readonly grantKey: number[] = [];
  /** Entries three will draw (their object and material not hidden), noted as known after the frame. */
  private readonly drawnMat: THREE.Material[] = [];
  private readonly drawnKey: number[] = [];
  private readonly allowed: THREE.Texture[] = [];
  private readonly allowedMat: THREE.Material[] = [];
  private readonly letThrough: THREE.BufferGeometry[] = [];
  private readonly hiddenMats: THREE.Material[] = [];
  private readonly hiddenObjs: THREE.Object3D[] = [];
  private readonly hiddenMasks: number[] = [];
  private readonly hiddenSet = new Set<THREE.Object3D>();

  private readonly visit = (o: THREE.Object3D) => {
    const x = o as Item & Light;
    if (x.isLight) {
      if (o.layers.test(this.view.layers!)) countLight(this.lights, x);
      return;
    }
    if (!this.view.admit(x)) return;
    this.cur = this.objs.length;
    this.objs.push(x);
    this.vis.push(-1);
    eachMaterial(x, this.pair);
  };
  private readonly pair = (_o: Item, mat: THREE.Material | undefined) => {
    const m = this.view.own(mat);
    if (!m) return;
    this.pairObj.push(this.cur);
    this.pairMat.push(m);
  };

  constructor(options: CompileBudgetOptions = {}) {
    this.perFrame = Math.max(1, options.perFrame ?? 2);
    this.slowFrameMs = options.slowFrameMs ?? 160;
    this.uploadBytes = options.uploadBytesPerFrame ?? 4 * 1024 * 1024;
  }

  /** Starts limiting compiles and uploads (for example when a level starts loading). */
  start(): void {
    if (!this.on) this.run++;
    this.on = true;
    this.ending = false;
  }

  /** Stops limiting once everything waiting in view has had its turn (never all the rest in one frame). */
  stop(): void {
    if (this.on) this.ending = true;
  }

  /** True while the budget is limiting compiles. */
  get active(): boolean {
    return this.on;
  }

  /** Materials and objects in view still waiting for a frame (0 when none, or when not running). */
  get waiting(): number {
    return this.on ? this.waitingN : 0;
  }

  /** Call right before `renderer.render(scene, camera)`, every frame. */
  before(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera): void {
    // a render inside the render (to a target, from onBeforeRender): the outer frame's choices stay as they are
    if (this.open && this.openTask) {
      this.nested++;
      return;
    }
    this.settle();
    this.open = this.openTask = true;
    queueMicrotask(this.taskEnded);
    this.listen(renderer);
    if (!this.on) return;
    const t = performance.now();
    const slow = this.last > 0 && t - this.last > this.slowFrameMs;
    this.last = t;
    const props = (this.props = renderer.properties as unknown as Props);
    let waiting = 0;
    try {
      this.view.set(renderer, scene, camera);
      let st = this.scenes.get(scene);
      if (!st) this.scenes.set(scene, (st = { run: 0, lights: new Int32Array(12), newest: -1, staleBelow: -1, change: 0 }));
      this.st = st;
      this.lights.fill(0);
      scene.traverseVisible(this.visit);
      const sc = scene as THREE.Scene;
      this.fog = sc.isScene ? fogKind(sc.fog) : 0;
      this.envId = this.idOf(sc.isScene ? sc.environment : null);
      let h = 0;
      for (let j = 0; j < 12; j++) h = (h * 31 + this.lights[j]) >>> 0;
      this.lightsHash = (h % 63) + 1;
      this.lightsChanged(props, st);
      this.limit = this.uploadBytes < Infinity;
      this.bytes = this.uploadBytes;
      this.uploaded = false;
      const full = (this.budget = slow ? 1 : this.perFrame);

      // 1. geometries going to the GPU for the first time (three uploads them before it looks at the material)
      if (this.limit) {
        for (let i = 0; i < this.objs.length; i++) {
          const g = this.objs[i].geometry;
          if (!g || this.undrawn.has(g) || this.isUploaded(g) || !this.inView(i)) continue;
          let ok = this.geometryOk.get(g);
          if (ok === undefined) {
            const n = geometryBytes(g);
            ok = !this.uploaded || n <= this.bytes;
            if (ok) {
              this.bytes -= n;
              this.uploaded = true;
            }
            this.geometryOk.set(g, ok);
          }
          if (ok) {
            this.geometryObj.push(i);
            this.geometryLet.push(g);
          } else {
            this.hideObject(this.objs[i]);
            this.vis[i] = 2;
            waiting++;
          }
        }
      }

      // 2. materials that need a program, and objects that need another program of their material
      for (let k = 0; k < this.pairObj.length; k++) {
        const i = this.pairObj[k], m = this.pairMat[k];
        if (this.vis[i] === 2) continue;
        let need = this.needs.get(m);
        if (need === undefined) this.needs.set(m, (need = this.needsProgram(m, props.get(m))));
        const e = this.entry(m, objectKey(this.objs[i], m as Mat));
        if (need) {
          const v = this.inView(i);
          if (this.fresh.get(m) !== true) this.fresh.set(m, v);
          if (v) {
            this.freshObj.push(i);
            this.freshMat.push(m);
            this.freshKey.push(e);
          }
          continue;
        }
        const p = props.get(m);
        const known = this.knownOf(m);
        // what three drew it with last (noted as known, so a budget started late learns it)
        const now = this.entryOf(m, p);
        if (!known.keys.includes(now)) this.remember(known, now);
        if (e === now || known.keys.includes(e) || !this.inView(i)) continue;
        this.varObj.push(i);
        this.varMat.push(m);
        this.varKey.push(e);
      }

      // 3. turns: materials in view never tried first, then objects needing another program, then materials that were tried
      for (const [m, view] of this.fresh) {
        // out of view: three will not draw it, so it is left as it is
        if (!view) continue;
        const tries = this.tries.get(m) ?? 0;
        // tried often enough without getting its program: three does not draw it after all, so it holds nothing up
        if (tries >= MAX_TRIES) continue;
        if (tries > 0) this.later.push(m);
        else waiting += this.give(m);
      }
      for (let k = 0; k < this.varObj.length; ) {
        // the programs one object needs (several materials through groups): all in this frame, or the object waits
        const i = this.varObj[k];
        let end = k, n = 0;
        for (; end < this.varObj.length && this.varObj[end] === i; end++) if (this.firstOf(k, end)) n += passes(this.varMat[end]);
        if (n > 0 && (n <= this.budget || this.budget === full)) {
          for (let j = k; j < end; j++) if (this.firstOf(k, j)) this.grant(this.varMat[j], this.varKey[j], i);
          this.budget = Math.max(0, this.budget - n);
        } else if (n > 0) {
          this.hideObject(this.objs[i]);
          waiting++;
        }
        k = end;
      }
      for (const m of this.later) waiting += this.give(m);

      // 4. textures going to the GPU for the first time, of the other materials this frame draws
      if (this.limit) {
        for (let k = 0; k < this.pairObj.length; k++) {
          const i = this.pairObj[k], m = this.pairMat[k];
          if (this.vis[i] === 2 || !m.visible || this.texturesLooked.has(m) || this.hiddenSet.has(this.objs[i])) continue;
          const n = this.pendingTextures(m);
          if (n === 0) {
            this.texturesLooked.add(m);
            continue;
          }
          // decided by an object of it in view
          if (!this.inView(i)) continue;
          this.texturesLooked.add(m);
          if (n > 0 && (!this.uploaded || n <= this.bytes)) this.allow(n, m);
          else {
            this.hideMaterial(m);
            waiting++;
          }
        }
      }

      // what three will really draw (object and material still shown) is noted after the frame
      for (let j = 0; j < this.grantObj.length; j++) {
        const m = this.grantMat[j];
        if (!m.visible || this.hiddenSet.has(this.objs[this.grantObj[j]])) continue;
        this.drawnMat.push(m);
        this.drawnKey.push(this.grantKey[j]);
      }
      for (let j = 0; j < this.geometryObj.length; j++) if (!this.hiddenSet.has(this.objs[this.geometryObj[j]])) this.letThrough.push(this.geometryLet[j]);
    } catch {
      this.restore();
      this.granted.length = 0;
      this.drawnMat.length = 0;
      this.drawnKey.length = 0;
      this.allowed.length = 0;
      this.allowedMat.length = 0;
      this.letThrough.length = 0;
      waiting = 0;
    }
    this.clearFrame();
    this.waitingN = waiting;
    if (this.ending && !waiting) {
      this.on = false;
      this.ending = false;
      this.last = 0;
      this.tries = new WeakMap();
    }
  }

  /** Call right after `renderer.render(...)`, every frame: what was held back is shown again for whoever draws next. */
  after(): void {
    if (this.nested) {
      this.nested--;
      return;
    }
    this.settle();
  }

  /** In view, not yet looked at: tests it now (with this frame's world matrix). */
  private inView(i: number): boolean {
    let v = this.vis[i];
    if (v === -1) this.vis[i] = v = this.view.visible(this.objs[i]) ? 1 : 0;
    return v === 1;
  }

  /** A program of `m` for an object of kind `key` in this frame's scene: the kind, plus fog, environment and lights where `m` uses them. */
  private entry(m: THREE.Material, key: number): number {
    const x = m as Mat;
    const fog = x.fog === true ? this.fog : 0;
    const env = usesEnvironment(x) ? this.envId : 0;
    return ((key * 4 + fog) * 64 + env) * 64 + (lit(x) ? this.lightsHash : 0);
  }

  /** The entry of the program three drew `m` with last (lights taken as this scene's: a light change makes it stale first). */
  private entryOf(m: THREE.Material, p: Kept): number {
    const x = m as Mat;
    const fog = x.fog === true ? fogKind(p.fog) : 0;
    const env = usesEnvironment(x) ? this.idOf(p.environment) : 0;
    return ((programKey(p) * 4 + fog) * 64 + env) * 64 + (lit(x) ? this.lightsHash : 0);
  }

  private idOf(e: unknown): number {
    if (!e || typeof e !== 'object') return 0;
    let id = this.envIds.get(e);
    if (id === undefined) this.envIds.set(e, (id = (this.nextEnv++ % 63) + 1));
    return id;
  }

  /**
   * A material's turn: its program for each kind of object in view, and its new textures, within this frame's budget.
   * Returns how many of its objects wait (or 1 when the whole material waits).
   */
  private give(m: THREE.Material): number {
    if (this.budget <= 0) {
      this.hideMaterial(m);
      return 1;
    }
    const n = this.limit ? this.pendingTextures(m) : 0;
    if (n < 0 || (n > 0 && this.uploaded && n > this.bytes)) {
      this.hideMaterial(m);
      return 1;
    }
    this.texturesLooked.add(m);
    if (n > 0) this.allow(n, m);
    const cost = passes(m);
    this.budget = Math.max(0, this.budget - cost);
    this.granted.push(m);
    // three makes programs per kind of object drawing it: the first comes with the turn, each other one counts
    let first = true, held = 0;
    for (let k = 0; k < this.freshObj.length; k++) {
      if (this.freshMat[k] !== m) continue;
      const i = this.freshObj[k], e = this.freshKey[k];
      if (first) {
        first = false;
        this.grant(m, e, i);
      } else if (this.grantedKeys.get(m)!.includes(e)) this.grant(m, e, i);
      else if (this.budget >= cost) {
        this.budget -= cost;
        this.grant(m, e, i);
      } else if (!this.hiddenSet.has(this.objs[i])) {
        this.hideObject(this.objs[i]);
        held++;
      }
    }
    return held;
  }

  /** Gives entry `e` of material `m` its program this frame (drawn by object `i`: noted as known if it is really drawn). */
  private grant(m: THREE.Material, e: number, i: number) {
    const keys = this.grantedKeys.get(m);
    if (!keys) this.grantedKeys.set(m, [e]);
    else if (!keys.includes(e)) keys.push(e);
    this.grantObj.push(i);
    this.grantMat.push(m);
    this.grantKey.push(e);
  }

  /** Whether variant j (of the object's run k…) is the first of its material and entry among them, and not given yet this frame. */
  private firstOf(k: number, j: number): boolean {
    const m = this.varMat[j], e = this.varKey[j];
    if (this.grantedKeys.get(m)?.includes(e)) return false;
    for (let x = k; x < j; x++) if (this.varMat[x] === m && this.varKey[x] === e) return false;
    return true;
  }

  /** Lets the textures in `pending` (of material `m`) go to the GPU this frame. */
  private allow(n: number, m: THREE.Material) {
    for (const t of this.pending) {
      this.textureOk.set(t, true);
      this.allowed.push(t);
      this.allowedMat.push(m);
    }
    this.bytes -= n;
    this.uploaded = true;
  }

  /** Whether three must make (or find) a program for `m` before it can draw it, for the whole material. */
  private needsProgram(m: THREE.Material, p: Kept): boolean {
    if (!p.currentProgram) return true;
    if (p.__version === undefined) {
      // compiled (renderer.compile) but never drawn: three records the version only when it draws
      const at = this.compiledAt.get(m);
      if (at === undefined) this.compiledAt.set(m, m.version);
      else if (at !== m.version) return true;
    } else if (p.__version !== m.version) return true;
    const st = this.st!;
    return !!p.needsLights && st.change > 0 && (p.lightsStateVersion ?? -1) < st.staleBelow && this.lightsTurn.get(m) !== st.change;
  }

  /** The programs three has for `m`, forgotten when the material changed (a two-pass material changes every draw: kept). */
  private knownOf(m: THREE.Material): Known {
    const v = passes(m) === 2 ? -1 : m.version;
    let k = this.known.get(m);
    if (!k) this.known.set(m, (k = { v, keys: [] }));
    else if (k.v !== v) {
      k.v = v;
      k.keys.length = 0;
    }
    return k;
  }

  private remember(k: Known, e: number) {
    // a material seen in very many settings: start over rather than grow
    if (k.keys.length >= 64) k.keys.length = 0;
    k.keys.push(e);
  }

  /** A light change in this scene since its last frame makes every lit material drawn before it out of date. */
  private lightsChanged(props: Props, st: SceneState) {
    if (st.run !== this.run) {
      // the first frame of this run in this scene (counts from an earlier run say nothing)
      st.run = this.run;
      st.lights.set(this.lights);
      st.newest = -1;
      st.staleBelow = -1;
      st.change = 0;
    }
    for (let k = 0; k < this.pairMat.length; k++) {
      const p = props.get(this.pairMat[k]);
      if (p.needsLights && typeof p.lightsStateVersion === 'number' && p.lightsStateVersion > st.newest) st.newest = p.lightsStateVersion;
    }
    let changed = false;
    for (let j = 0; j < 12; j++) if (this.lights[j] !== st.lights[j]) changed = true;
    st.lights.set(this.lights);
    if (!changed) return;
    // three gives the new light state a version above every earlier one; with no lit material seen in this scene yet,
    // every lit program is taken as out of date (each still gets one turn only)
    st.staleBelow = st.newest >= 0 ? st.newest + 1 : Infinity;
    st.change = ++this.changes;
  }

  /** Whether the renderer has `g` on the GPU. */
  private isUploaded(g: THREE.BufferGeometry): boolean {
    const h = this.geometryHandler;
    if (h) return g.hasEventListener('dispose', h);
    // not learned yet: a geometry with no dispose listener (but this library's) was surely never uploaded; any other may have been
    const ls = (g as unknown as { _listeners?: { dispose?: unknown[] } })._listeners?.dispose;
    if (ls) for (const fn of ls) if (!ownListeners.has(fn as object)) return true;
    return false;
  }

  /** Textures of `m` going to the GPU for the first time and not decided yet this frame (in `pending`): their bytes; -1 when one was refused. */
  private pendingTextures(m: THREE.Material): number {
    this.pending.length = 0;
    this.pendingBytes = 0;
    this.pendingRefused = false;
    this.pendingMat = m;
    const slots = m as unknown as Record<string, unknown>;
    for (const k of TEXTURE_SLOTS) this.addTexture(slots[k]);
    const u = (m as Mat).uniforms;
    if (u) for (const k in u) this.addUniform(u[k]?.value, 0);
    return this.pendingRefused ? -1 : this.pendingBytes;
  }

  /** A uniform's value: a texture, or arrays and structs of them (three binds those too). */
  private addUniform(v: unknown, depth: number) {
    if (!v || typeof v !== 'object') return;
    if ((v as THREE.Texture).isTexture) return this.addTexture(v);
    if (depth > 3) return;
    if (Array.isArray(v)) for (const e of v) this.addUniform(e, depth + 1);
    else if (Object.getPrototypeOf(v) === Object.prototype) for (const k in v) this.addUniform((v as Record<string, unknown>)[k], depth + 1);
  }

  private addTexture(t: unknown) {
    if (!t || !(t as THREE.Texture).isTexture) return;
    const x = t as THREE.Texture;
    const ok = this.textureOk.get(x);
    if (ok === false) this.pendingRefused = true;
    if (ok !== undefined) return;
    const u = this.unsampled.get(x), m = this.pendingMat!;
    if (u && u.tv === x.version && u.m === m && u.mv === m.version) return;
    const b = firstUploadBytes(this.props!, x);
    if (b > 0 && !this.pending.includes(x)) {
      this.pending.push(x);
      this.pendingBytes += b;
    }
  }

  private hideMaterial(m: THREE.Material) {
    if (!m.visible) return;
    try {
      m.visible = false;
    } catch {
      // frozen: it is drawn
      return;
    }
    this.hiddenMats.push(m);
  }

  /** Hides one object, not its children: three skips an object whose layers the camera does not see, and goes on to its children. */
  private hideObject(o: THREE.Object3D) {
    if (this.hiddenSet.has(o)) return;
    const mask = o.layers.mask;
    try {
      o.layers.mask = 0;
    } catch {
      // frozen layers: it is drawn
      return;
    }
    this.hiddenSet.add(o);
    this.hiddenObjs.push(o);
    this.hiddenMasks.push(mask);
  }

  /** Starts listening for the renderer's geometry-dispose handler, while it is not known yet. */
  private listen(renderer: THREE.WebGLRenderer) {
    let h = geometryHandlers.get(renderer);
    // a restored context has a new info and new handlers
    if (!h || h.info !== renderer.info) geometryHandlers.set(renderer, (h = { info: renderer.info, fn: null }));
    this.geometryHandler = h.fn;
    if (h.fn || this.learning) return;
    const added: [object, unknown][] = [];
    this.learning = { renderer, added, stop: recordDisposeListeners(THREE.BufferGeometry.prototype, added), before: renderer.info.memory.geometries };
  }

  /**
   * The handler is the listener on every geometry three was given during the render, added once to each geometry three
   * registered (three's morph-texture listener is on morphed geometries only; a geometry disposed meanwhile spoils it).
   */
  private learn() {
    const l = this.learning!;
    this.learning = null;
    l.stop();
    const registered = l.renderer.info.memory.geometries - l.before;
    if (registered <= 0) return;
    const fn = listenerOnAll(l.added, (g) => (g as THREE.BufferGeometry).isBufferGeometry === true);
    if (!fn) return;
    const got = new Set<object>();
    for (const [g, f] of l.added) if (f === fn) got.add(g);
    const h = geometryHandlers.get(l.renderer);
    if (got.size === registered && h && h.info === l.renderer.info) {
      h.fn = fn;
      this.geometryHandler = fn;
    }
  }

  /** After the frame: notes which turns got their program and shows what was held back. */
  private settle() {
    this.open = false;
    this.nested = 0;
    try {
      if (this.learning) this.learn();
      const props = this.props;
      if (props) {
        const change = this.st ? this.st.change : 0;
        for (const m of this.granted) {
          if (change > 0) this.lightsTurn.set(m, change);
          if (this.needsProgram(m, props.get(m))) this.tries.set(m, (this.tries.get(m) ?? 0) + 1);
          else this.tries.delete(m);
        }
        for (let j = 0; j < this.drawnMat.length; j++) {
          const known = this.knownOf(this.drawnMat[j]);
          if (!known.keys.includes(this.drawnKey[j])) this.remember(known, this.drawnKey[j]);
        }
        for (let j = 0; j < this.allowed.length; j++) {
          const t = this.allowed[j], m = this.allowedMat[j];
          if (props.get(t).__webglInit === undefined) this.unsampled.set(t, { tv: t.version, m, mv: m.version });
        }
        for (const g of this.letThrough) if (!this.isUploaded(g)) this.undrawn.add(g);
      }
    } finally {
      this.granted.length = 0;
      this.drawnMat.length = 0;
      this.drawnKey.length = 0;
      this.allowed.length = 0;
      this.allowedMat.length = 0;
      this.letThrough.length = 0;
      this.grantedKeys.clear();
      this.restore();
    }
  }

  private restore() {
    for (const m of this.hiddenMats) {
      try {
        m.visible = true;
      } catch {
        // made read-only meanwhile: nothing more to do for it
      }
    }
    this.hiddenMats.length = 0;
    for (let j = this.hiddenObjs.length - 1; j >= 0; j--) {
      try {
        this.hiddenObjs[j].layers.mask = this.hiddenMasks[j];
      } catch {
        // made read-only meanwhile
      }
    }
    this.hiddenObjs.length = 0;
    this.hiddenMasks.length = 0;
    this.hiddenSet.clear();
  }

  private clearFrame() {
    this.objs.length = 0;
    this.vis.length = 0;
    this.pairObj.length = 0;
    this.pairMat.length = 0;
    this.needs.clear();
    this.fresh.clear();
    this.freshObj.length = 0;
    this.freshMat.length = 0;
    this.freshKey.length = 0;
    this.later.length = 0;
    this.varObj.length = 0;
    this.varMat.length = 0;
    this.varKey.length = 0;
    this.grantObj.length = 0;
    this.grantMat.length = 0;
    this.grantKey.length = 0;
    this.geometryOk.clear();
    this.geometryObj.length = 0;
    this.geometryLet.length = 0;
    this.textureOk.clear();
    this.texturesLooked.clear();
    this.pending.length = 0;
    this.pendingMat = null;
  }
}

export interface WarmSceneOptions {
  /** Return true to stop early (the view was closed). */
  cancelled?: () => boolean;
  /** Most frames to spend. Default 120. */
  maxFrames?: number;
}

const nextFrame = () =>
  new Promise<void>((resolve) => {
    let raf = 0;
    // a hidden page gets no animation frames
    const timer = setTimeout(() => {
      if (raf) cancelAnimationFrame(raf);
      resolve();
    }, 250);
    if (typeof requestAnimationFrame === 'function') {
      raf = requestAnimationFrame(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });

/**
 * Compiles a scene's programs one per frame by drawing it with only one new material shown, until every material in
 * the camera's view has a program, so that the scene's real first draw compiles nothing. Meant for a scene a second
 * renderer is about to show (a portrait, a minimap, a preview): this draws into that renderer's canvas. Each warm-up
 * frame draws only the objects of the material being compiled. Materials out of view are skipped: drawing them would
 * compile nothing. Resolves with the number of programs compiled.
 */
export async function warmScene(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera, options: WarmSceneOptions = {}): Promise<number> {
  const props = renderer.properties as unknown as Props;
  const view = new View();
  const tried = new Set<THREE.Material>();
  const shown = new Set<THREE.Material>();
  const maxFrames = options.maxFrames ?? 120;
  let next: THREE.Material | null = null;
  const look = (o: Item, mat: THREE.Material | undefined) => {
    const m = view.own(mat);
    if (!m) return;
    shown.add(m);
    if (next || tried.has(m) || hasProgram(props, m)) return;
    if (view.visible(o)) next = m;
  };
  const visit = (o: THREE.Object3D) => {
    if (view.admit(o as Item)) eachMaterial(o as Item, look);
  };
  let compiled = 0;
  for (let frame = 0; frame < maxFrames; frame++) {
    if (options.cancelled?.()) break;
    shown.clear();
    next = null;
    view.set(renderer, scene, camera);
    scene.traverseVisible(visit);
    const m = next as THREE.Material | null;
    if (!m) break;
    tried.add(m);
    for (const other of shown) if (other !== m) other.visible = false;
    try {
      renderer.render(scene, camera);
    } catch {
      break;
    } finally {
      for (const other of shown) other.visible = true;
    }
    if (hasProgram(props, m)) compiled++;
    await nextFrame();
  }
  return compiled;
}
