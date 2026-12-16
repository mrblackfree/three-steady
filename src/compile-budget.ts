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
 * `uploadBytesPerFrame` a frame (a single one larger than that goes alone, as the frame's first upload). A material's
 * turn brings its new textures within the same limit; when they are more than that together, they are uploaded one at a
 * time first (`renderer.initTexture`), and the material waits until the last of them. An object whose geometry must
 * wait is hidden by its layers (three uploads an object's buffers before it looks at its material). A shadow caster out
 * of view that the shadow pass will draw counts too, with the `map`, `alphaMap` and `displacementMap` its shadow takes;
 * one held back casts no shadow until its turn, and waits like an object in view. A texture three did
 * not upload for a material after all (a slot its program does not sample) is not counted again for that material.
 *
 * The renders of one frame share its allowance: those in one task (one `requestAnimationFrame` callback drawing the
 * world, then a HUD or a minimap), until a scene is drawn a second time, which starts the next frame. After `stop()`
 * the budget ends once no scene drawn in the last second has anything waiting.
 *
 * Hidden materials and objects are shown again right after the frame. The budget looks at objects the way three is
 * about to draw them: world matrices of this frame, LOD levels picked for this camera, an array material through its
 * geometry's groups. A material that had its turn and still did not get its program (three did not draw it after all)
 * waits behind the others from then on, and after three such turns it is let be, so it can never hold them up. An
 * `ArrayCamera` is culled as three culls it (r187+: each of its cameras). In WebXR every object on the camera's layers
 * counts as in view, since three sets the XR cameras up during the render.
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
  instanceMatrix?: unknown;
  instanceColor?: unknown;
  castShadow?: boolean;
  receiveShadow?: boolean;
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
  shadow?: THREE.LightShadow & { autoUpdate?: boolean; needsUpdate?: boolean; getViewportCount?: () => number; getFrustum?: (i?: number) => THREE.Frustum };
  target?: THREE.Object3D;
  distance?: number;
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
function inView(o: Item, f: THREE.Frustum | THREE.FrustumArray): boolean {
  if (!o.frustumCulled) return true;
  // three r160–r18x test in the renderer; newer ones ask the object
  if (typeof o.intersectsFrustum === 'function') return o.intersectsFrustum(f as THREE.Frustum);
  return o.isSprite ? f.intersectsSprite(o as unknown as THREE.Sprite) : f.intersectsObject(o);
}

/** three r187+ draws shadows of objects on a shadow camera's own layers, when it has any but layer 0. */
const SHADOW_LAYERS = parseInt(THREE.REVISION, 10) >= 187;
/** three r187+ culls for an ArrayCamera with each of its cameras' frustums. */
const ARRAY_FRUSTUMS = parseInt(THREE.REVISION, 10) >= 187 && typeof (THREE as { FrustumArray?: unknown }).FrustumArray === 'function';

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
  if (!a) return 0;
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
  // three skips an image that is not loaded yet (and warns): nothing goes to the GPU
  if ((x.image as { complete?: boolean } | null)?.complete === false) return 0;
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
  /** three r187+ culls for an ArrayCamera with all its cameras' frustums (before, with the ArrayCamera's own). */
  private readonly frustums = ARRAY_FRUSTUMS ? new THREE.FrustumArray() : null;
  private cull: THREE.Frustum | THREE.FrustumArray = this.frustum;
  private readonly viewProjection = new THREE.Matrix4();
  camera: THREE.Camera | null = null;
  /** WebXR: every object on the camera's layers counts as in view (three culls with the XR cameras it sets up in the render). */
  loose = false;
  /** The scene updates world matrices in render(): candidates are brought up to date before they are tested. */
  matrices = false;
  override: THREE.Material | null = null;

  /** The layers three tests objects and lights against: the camera's, or in WebXR the XR camera's. */
  layers: THREE.Layers | null = null;
  /**
   * Objects whose world matrix is up to date for this frame (each is updated once, however many children it has), and
   * whether it changed: then its children's change too, static ones included, as `scene.updateMatrixWorld()` does.
   */
  private readonly current = new Map<THREE.Object3D, boolean>();
  private readonly chain: THREE.Object3D[] = [];

  set(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera) {
    this.current.clear();
    this.chain.length = 0;
    this.camera = camera;
    this.layers = camera.layers;
    this.matrices = scene.matrixWorldAutoUpdate === true;
    const sc = scene as THREE.Scene;
    this.override = sc.isScene ? sc.overrideMaterial : null;
    const xr = renderer.xr as { enabled?: boolean; isPresenting?: boolean } | undefined;
    this.loose = xr?.enabled === true && xr.isPresenting === true;
    if (this.loose) {
      this.layers = (renderer.xr as { getCamera?: () => THREE.Camera }).getCamera?.()?.layers ?? camera.layers;
      return;
    }
    // as render() does: a camera without a parent is updated there, one with a parent by the scene's update
    if (camera.parent === null) {
      if (camera.matrixWorldAutoUpdate === true) camera.updateMatrixWorld();
    } else if (this.matrices) this.updateWorld(camera);
    if ((camera as THREE.ArrayCamera).isArrayCamera && this.frustums) {
      // its cameras that hang under it (or anywhere in the scene) move with it in the scene's update
      if (camera.parent !== null && this.matrices) for (const c of (camera as THREE.ArrayCamera).cameras) if (c.parent !== null) this.updateWorld(c);
      this.frustums.setFromArrayCamera(camera as THREE.ArrayCamera);
      this.cull = this.frustums;
      return;
    }
    this.cull = this.frustum;
    this.viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.viewProjection, THREE.WebGLCoordinateSystem, (camera as { reversedDepth?: boolean }).reversedDepth === true);
  }

  /** False for an object three will not draw with this camera (layers); picks an LOD's level first. */
  admit(o: Item): boolean {
    if (o.isLOD && o.autoUpdate === true && o.update && !this.loose) {
      if (this.matrices) this.updateWorld(o);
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
    if (this.matrices && o.frustumCulled) this.updateWorld(o);
    return inView(o, this.cull);
  }

  /** Brings an object's world matrix up to this frame, when the scene updates them in render(). */
  world(o: THREE.Object3D) {
    if (this.matrices) this.updateWorld(o);
  }

  /**
   * Whether three's shadow pass, with these shadow frustums, draws `o` (a caster, or a receiver under VSM). A frustum's
   * layers, when given, are its shadow camera's own (the object passed the camera's already).
   */
  inShadow(o: Item, frustums: readonly THREE.Frustum[], layers: readonly (THREE.Layers | null)[]): boolean {
    if (this.matrices && o.frustumCulled) this.updateWorld(o);
    for (let k = 0; k < frustums.length; k++) {
      const l = layers[k];
      if (l && !o.layers.test(l)) continue;
      if (inView(o, frustums[k])) return true;
    }
    return false;
  }

  /** Lets go of the frame's objects (nothing of a scene is held between frames). */
  release() {
    this.current.clear();
    this.chain.length = 0;
    this.camera = null;
    this.layers = null;
    this.override = null;
  }

  /**
   * Brings the world matrix of `o` up to this frame, its parents' first, each object once per frame. As the scene's
   * update in `render()` does, a parent whose matrix changed makes its children's change too, static ones included
   * (`updateWorldMatrix(true, false)` alone would leave a static child where it was).
   */
  private updateWorld(o: THREE.Object3D) {
    const chain = this.chain;
    chain.length = 0;
    let x: THREE.Object3D | null = o;
    for (; x && !this.current.has(x); x = x.parent) chain.push(x);
    let force = x ? this.current.get(x) === true : false;
    try {
      for (let j = chain.length - 1; j >= 0; j--) {
        const c = chain[j];
        // (a matrix that updates itself always counts as changed: updateMatrix() marks it so)
        const dirty = c.matrixWorldNeedsUpdate;
        force = force || c.matrixAutoUpdate || dirty;
        (c.updateWorldMatrix as (parents: boolean, children: boolean, force?: boolean) => void)(false, false, force);
        // left for the scene's update in render(): it brings this object's other children along
        if (dirty) c.matrixWorldNeedsUpdate = true;
        this.current.set(c, force);
      }
    } finally {
      chain.length = 0;
    }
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
  /** three's light-state version for this scene, learned from what it drew (-1 not known yet). */
  version: number;
  lights: Int32Array;
  newest: number;
  staleBelow: number;
  change: number;
  /** What waited after its last render, and when that was (performance.now()). */
  waiting: number;
  at: number;
}

/**
 * The programs three already has for a material, as entries (see `entry`): the object's kind with the scene's fog,
 * environment and light counts where the material uses them. Forgotten when the material changes (`needsUpdate`).
 */
interface Known {
  v: number;
  keys: number[];
}

/**
 * What the budget knows about one renderer's GPU state (a renderer, and again after a lost context is restored: three
 * then starts over with new properties). Kept apart so that a budget shared by two renderers does not take one's
 * programs and uploads for the other's.
 */
interface Ctx {
  run: number;
  /** Turns a material had in view without getting the program it needed: it waits behind the others. New each run. */
  tries: WeakMap<THREE.Material, number>;
  known: WeakMap<THREE.Material, Known>;
  /** The version of a material compiled but never drawn (three records none until it draws it) when the budget first saw it. */
  compiledAt: WeakMap<THREE.Material, number>;
  scenes: WeakMap<THREE.Object3D, SceneState>;
  /** The light change a material already had its turn for (a material drawn in two scenes is not stale over and over). */
  lightsTurn: WeakMap<THREE.Material, number>;
  /** Per material, the textures let through that three did not upload for it (a slot its program does not sample). */
  unsampled: WeakMap<THREE.Material, WeakMap<THREE.Texture, number>>;
  /** Textures `initTexture` did not upload (an image three cannot read yet), at their version then: not counted until they change. */
  refused: WeakMap<THREE.Texture, number>;
  /**
   * Geometries (and InstancedMeshes, for their instance buffers) let through that three did not upload (an object it
   * did not draw after all): not counted again. In WebXR, where the budget cannot tell what three culls, only for the
   * rest of the run (`looseUndrawn`, new each run).
   */
  undrawn: WeakSet<object>;
  looseUndrawn: WeakSet<object>;
  /** Let through for the shadow pass only and not uploaded (three's shadow test differed): not counted for it again this run. */
  shadowSkip: WeakSet<object>;
  /** three's dispose listener on the InstancedMeshes this context uploads, once learned. */
  instanceHandler: unknown;
  /** Instance buffers known to be on the GPU in this context (a colour buffer added later is new). */
  instanceAttrs: WeakSet<object>;
}
const newCtx = (): Ctx => ({
  run: -1,
  tries: new WeakMap(),
  known: new WeakMap(),
  compiledAt: new WeakMap(),
  scenes: new WeakMap(),
  lightsTurn: new WeakMap(),
  unsampled: new WeakMap(),
  refused: new WeakMap(),
  undrawn: new WeakSet(),
  looseUndrawn: new WeakSet(),
  shadowSkip: new WeakSet(),
  instanceHandler: null,
  instanceAttrs: new WeakSet(),
});

/** three's light-state versions (one counter for all scenes and renderers) → the light setup they were made for. */
const lightsOfVersion = new Map<number, number>();
/** Light setups (the counts three's lit programs depend on) → small ids, exact (a hash of them collided). */
const lightSetups = new Map<string, number>();
function lightsId(counts: Int32Array): number {
  const k = counts.join(',');
  let id = lightSetups.get(k);
  if (id === undefined) {
    if (lightSetups.size >= 65535) {
      lightSetups.clear();
      lightsOfVersion.clear();
    }
    lightSetups.set(k, (id = lightSetups.size + 1));
  }
  return id;
}

/** Learned dispose handlers of renderers (and of their earlier contexts): a listener of another's says nothing of this one. */
const knownHandlers = new WeakSet<object>();
/** Whether `o` has a dispose listener that is not this library's nor a known handler of a renderer. */
function hasForeignListener(o: object): boolean {
  const ls = (o as { _listeners?: { dispose?: unknown[] } })._listeners?.dispose;
  if (ls) for (const fn of ls) if (!ownListeners.has(fn as object) && !knownHandlers.has(fn as object)) return true;
  return false;
}
const instanceBytes = (o: Item) => byteLength(o.instanceMatrix) + byteLength(o.instanceColor);
const isInstanced = (o: object) => (o as Item).isInstancedMesh === true;
/** The texture slots three's shadow pass copies from a caster's material onto its depth material. */
const SHADOW_SLOTS = ['map', 'alphaMap', 'displacementMap'] as const;

/** Sets `f` to the box of half-size `r` around `c`: what a point light's six shadow faces cover together. */
function boxFrustum(f: THREE.Frustum, c: THREE.Vector3, r: number): THREE.Frustum {
  const [a, b, d, e, g, h] = f.planes;
  a.normal.set(1, 0, 0);
  a.constant = r - c.x;
  b.normal.set(-1, 0, 0);
  b.constant = r + c.x;
  d.normal.set(0, 1, 0);
  d.constant = r - c.y;
  e.normal.set(0, -1, 0);
  e.constant = r + c.y;
  g.normal.set(0, 0, 1);
  g.constant = r - c.z;
  h.normal.set(0, 0, -1);
  h.constant = r + c.z;
  return f;
}

/** Whether `o` hangs in `root`'s tree (the scene's update in render() reaches it). */
function inTree(o: THREE.Object3D, root: THREE.Object3D): boolean {
  let p: THREE.Object3D | null = o;
  while (p.parent) p = p.parent;
  return p === root;
}
/** Turns a material may have without getting its program; then it is let be (three draws it when it draws it). */
const MAX_TRIES = 3;
/** A scene not drawn for this long (ms) no longer keeps a stopping budget running. */
const SCENE_GONE_MS = 1000;

/** Spreads shader compiles and uploads over frames. See the notes at the top of this file. */
export class CompileBudget {
  private on = false;
  private ending = false;
  private run = 0;
  private changes = 0;
  /** The scenes drawn in this run, with what each had waiting at its last render. */
  /** Per scene and renderer, drawn in this run (a scene drawn by two renderers waits for both). */
  private readonly runScenes = new Set<SceneState>();
  private last = 0;
  /** A frame is under way: its renders share one allowance. It ends with its task, or when a scene it drew is drawn again. */
  private frameOpen = false;
  private readonly frameScenes: SceneState[] = [];
  private readonly frameEnded = () => {
    this.frameOpen = false;
    this.frameDone();
  };
  /** The frame's whole program allowance (an object needing more than is left waits for a frame's start). */
  private full = 0;
  private renderer: THREE.WebGLRenderer | null = null;
  private readonly perFrame: number;
  private readonly slowFrameMs: number;
  private readonly uploadBytes: number;
  private readonly view = new View();
  private props: Props | null = null;
  /** Per renderer (and per context of it): what the budget knows of its programs and uploads. */
  private readonly ctxs = new WeakMap<object, Ctx>();
  /** The current render's. */
  private c: Ctx = newCtx();
  /** Small ids for environments (part of an entry). */
  private readonly envIds = new WeakMap<object, number>();
  private nextEnv = 0;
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
  /** For materials that need no program: the entry three drew each with last, and the entries it has (looked up once per frame). */
  private readonly nowEntry = new Map<THREE.Material, number>();
  private readonly knownNow = new Map<THREE.Material, Known>();
  /** Bytes of new textures per material, looked up once per frame. */
  private readonly texBytes = new Map<THREE.Material, number>();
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
  /** InstancedMeshes whose instance buffers go to the GPU this frame (those not hidden after all, for settle()). */
  private readonly instanceObj: number[] = [];
  private readonly instancesLet: Item[] = [];
  /** Learning this context's InstancedMesh dispose handler during the render (only while one is let through). */
  private instLearning: { c: Ctx; added: [object, unknown][]; stop: () => void } | null = null;
  private expectInstances = false;
  /** Whether this render's view was loose (WebXR), and three's render count at its start (renders inside it count too). */
  private loose = false;
  private renders = 0;
  /** Shadow-casting lights this render, the frustums three's shadow pass will cull with, and a pool of them. */
  private readonly shadowLights: Light[] = [];
  private readonly shadowFrustums: THREE.Frustum[] = [];
  private readonly shadowLayers: (THREE.Layers | null)[] = [];
  private readonly frustumPool: THREE.Frustum[] = [];
  private readonly lightPos = new THREE.Vector3();
  private vsm = false;
  /** Geometries, meshes and textures let through only for the shadow pass (one three did not upload is not counted again this run). */
  private readonly shadowLet = new Set<object>();
  private readonly shadowTex: THREE.Texture[] = [];
  private readonly shadowTexLet: THREE.Texture[] = [];
  /** The material each texture in `shadowTexLet` was let through for (a material hidden later in the frame draws no shadow). */
  private readonly shadowTexMat: THREE.Material[] = [];
  private readonly shadowTexMats: THREE.Material[] = [];
  /** Geometries let through this frame for an object in view (the others went for the shadow pass only). */
  private readonly viewLet = new Set<object>();
  /** Per material this frame: whether a texture the shadow pass takes from it is not on the GPU yet. */
  private readonly shadowNew = new Map<THREE.Material, boolean>();
  /** Lit materials drawn this frame, read after it for the scene's light-state version; and the frame's lights hash. */
  private readonly litSamples: THREE.Material[] = [];
  private sampleHash = 0;
  private sampleScene: SceneState | null = null;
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
      if (o.layers.test(this.view.layers!)) {
        countLight(this.lights, x);
        if (x.castShadow && x.shadow) this.shadowLights.push(x);
      }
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

  /** Stops limiting once everything waiting in view (or held back from a shadow), in every scene drawn lately, has had its turn (never all the rest in one frame). */
  stop(): void {
    if (this.on) this.ending = true;
  }

  /** True while the budget is limiting compiles. */
  get active(): boolean {
    return this.on;
  }

  /** Materials and objects in view, and shadow casters held back for their upload, still waiting for a frame, in the scenes drawn lately (0 when none, or when not running). */
  get waiting(): number {
    if (!this.on) return 0;
    const now = performance.now();
    let n = 0;
    for (const st of this.runScenes.values()) if (now - st.at <= SCENE_GONE_MS) n += st.waiting;
    return n;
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
    const props = (this.props = renderer.properties as unknown as Props);
    const c = (this.c = this.ctxOf(props));
    let st = c.scenes.get(scene);
    if (!st) c.scenes.set(scene, (st = { run: 0, version: -1, lights: new Int32Array(12), newest: -1, staleBelow: -1, change: 0, waiting: 0, at: 0 }));
    // the renders of one frame (the world, then a HUD or a minimap) share its allowance: a frame ends with its task, or
    // when a scene it drew is drawn again (by the same renderer)
    if (!this.frameOpen || this.frameScenes.includes(st)) {
      if (this.frameOpen) this.frameDone();
      if (!this.on) return;
      const slow = this.last > 0 && t - this.last > this.slowFrameMs;
      this.last = t;
      this.frameOpen = true;
      this.frameScenes.length = 0;
      queueMicrotask(this.frameEnded);
      this.full = this.budget = slow ? 1 : this.perFrame;
      this.bytes = this.uploadBytes;
      this.uploaded = false;
    }
    this.frameScenes.push(st);
    this.renderer = renderer;
    let waiting = 0;
    try {
      this.view.set(renderer, scene, camera);
      this.st = st;
      this.lights.fill(0);
      scene.traverseVisible(this.visit);
      const sc = scene as THREE.Scene;
      this.fog = sc.isScene ? fogKind(sc.fog) : 0;
      this.envId = this.idOf(sc.isScene ? sc.environment : null);
      this.loose = this.view.loose;
      this.renders = (renderer.info as { render?: { frame?: number } }).render?.frame ?? 0;
      this.lightsHash = lightsId(this.lights);
      this.lightsChanged(props, st);
      this.limit = this.uploadBytes < Infinity;

      // 1. geometries going to the GPU for the first time (three uploads them before it looks at the material)
      //    and an InstancedMesh's own buffers (matrices, colours), which go with its geometry or on their own; for a
      //    shadow caster out of view that the shadow pass draws, also the textures its depth material takes
      if (this.limit) {
        const shadows = this.shadowPass(renderer, scene, camera);
        for (let i = 0; i < this.objs.length; i++) {
          const o = this.objs[i], g = o.geometry;
          const gNew = !!g && !this.isUploaded(g) && !this.undrawn(g);
          const iBytes = o.isInstancedMesh === true ? this.instanceBytesNow(o) : 0;
          // nothing new of its own: only a shadow caster out of view may bring its material's textures to the shadow pass
          if (!gNew && iBytes === 0 && (!shadows || !this.casts(o) || !this.shadowTexturesNew(o))) continue;
          if (!this.uploadTurn(i, gNew, iBytes, shadows)) waiting++;
        }
      }

      // 2. materials that need a program, and objects that need another program of their material
      for (let k = 0; k < this.pairObj.length; k++) {
        const i = this.pairObj[k], m = this.pairMat[k];
        if (this.vis[i] === 2) continue;
        let need = this.needs.get(m);
        if (need === undefined) need = this.lookAt(m, props.get(m), st);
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
        if (e === this.nowEntry.get(m) || this.knownNow.get(m)!.keys.includes(e) || !this.inView(i)) continue;
        this.varObj.push(i);
        this.varMat.push(m);
        this.varKey.push(e);
      }

      // 3. turns: materials in view never tried first, then objects needing another program, then materials that were tried
      for (const [m, view] of this.fresh) {
        // out of view: three will not draw it, so it is left as it is
        if (!view) continue;
        const tries = this.c.tries.get(m) ?? 0;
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
        if (n > 0 && (n <= this.budget || this.budget === this.full)) {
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
          // looked up once per material and frame, however many of its objects are out of view
          let n = this.texBytes.get(m);
          if (n === undefined) this.texBytes.set(m, (n = this.pendingTextures(m)));
          if (n === 0) {
            this.texturesLooked.add(m);
            continue;
          }
          // decided by an object of it in view
          if (!this.inView(i)) continue;
          this.texturesLooked.add(m);
          // again now: textures let through meanwhile for other materials no longer count
          n = this.pendingTextures(m);
          if (n === 0) continue;
          if (n > 0 && this.texturesFit(n)) this.allow(m);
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
      for (let j = 0; j < this.geometryObj.length; j++) {
        const i = this.geometryObj[j], g = this.geometryLet[j];
        if (this.hiddenSet.has(this.objs[i])) continue;
        this.letThrough.push(g);
        if (this.vis[i] === 1) this.viewLet.add(g);
      }
      // let through for the shadow pass only (no object in view drawn with it)
      for (const g of this.letThrough) if (!this.viewLet.has(g)) this.shadowLet.add(g);
      for (const i of this.instanceObj) {
        const o = this.objs[i];
        if (this.hiddenSet.has(o)) continue;
        this.instancesLet.push(o);
        if (this.vis[i] !== 1) this.shadowLet.add(o);
      }
      // a texture let through for a material hidden since (its turn did not come) is not drawn into the shadow
      for (let k = this.shadowTexLet.length - 1; k >= 0; k--) {
        if (this.shadowTexMat[k].visible) continue;
        this.shadowTexLet.splice(k, 1);
        this.shadowTexMat.splice(k, 1);
      }
      if (!this.instancesLet.length) this.expectInstances = false;
      this.sampleLights(st);
    } catch {
      this.restore();
      this.granted.length = 0;
      this.drawnMat.length = 0;
      this.drawnKey.length = 0;
      this.allowed.length = 0;
      this.allowedMat.length = 0;
      this.letThrough.length = 0;
      this.instancesLet.length = 0;
      this.litSamples.length = 0;
      this.expectInstances = false;
      this.shadowLet.clear();
      this.shadowTexLet.length = 0;
      this.shadowTexMat.length = 0;
      waiting = 0;
    }
    this.clearFrame();
    this.view.release();
    st.waiting = waiting;
    st.at = t;
    this.runScenes.add(st);
    // three puts its handler on an InstancedMesh it uploads: learn this context's from the ones let through
    if (this.expectInstances && !c.instanceHandler && !this.instLearning) {
      // only the meshes let through (a render inside this one, by another renderer, puts that one's handler on others)
      const added: [object, unknown][] = [];
      const lets = new Set<object>(this.instancesLet);
      this.instLearning = { c, added, stop: recordDisposeListeners(THREE.InstancedMesh.prototype, added, (o) => lets.has(o)) };
    }
    this.expectInstances = false;
  }

  /**
   * At the end of a frame (its task, or the same scene drawn again): forgets scenes not drawn for a second, and once
   * stopping, stops if no scene drawn lately has anything waiting. Decided here, not after each render, so that a scene
   * drawn later in the frame (a HUD after the world) counts.
   */
  private frameDone() {
    if (!this.on) return;
    const now = performance.now();
    // the frame's own scenes are current, however long it took (a first frame on a phone can take seconds)
    for (const st of this.frameScenes) st.at = now;
    if (this.anyWaiting(now) || !this.ending) return;
    this.on = false;
    this.ending = false;
    this.last = 0;
    this.runScenes.clear();
    this.frameScenes.length = 0;
    this.renderer = null;
  }

  private anyWaiting(now: number): boolean {
    let any = false;
    for (const st of this.runScenes) {
      if (now - st.at > SCENE_GONE_MS) this.runScenes.delete(st);
      else if (st.waiting) any = true;
    }
    return any;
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
    return ((key * 4 + fog) * 4096 + env) * 65536 + (lit(x) ? this.lightsHash : 0);
  }

  /**
   * The entry of the program three drew `m` with last. Its lights: the setup of the light state it was made for, when
   * the budget has seen that state drawn (in any scene); otherwise this scene's when it is this scene's state or the
   * budget has not learned this scene's yet (a light change in it makes the program stale first); otherwise unknown (0,
   * matching no entry): made under other lights, it may need a program for this scene's, so it gets a turn.
   */
  private entryOf(m: THREE.Material, p: Kept): number {
    const x = m as Mat;
    const fog = x.fog === true ? fogKind(p.fog) : 0;
    const env = usesEnvironment(x) ? this.idOf(p.environment) : 0;
    let h = 0;
    if (lit(x)) {
      const v = p.lightsStateVersion, st = this.st!;
      const seen = v === undefined ? undefined : lightsOfVersion.get(v);
      if (seen !== undefined) h = seen;
      else if (v === undefined || st.version < 0 || v === st.version) h = this.lightsHash;
    }
    return ((programKey(p) * 4 + fog) * 4096 + env) * 65536 + h;
  }

  /**
   * A few lit materials this frame draws (shown, an object in view), among its first pairs: after the frame, their
   * light state is this scene's. Not in WebXR, where the budget cannot tell what three draws.
   */
  private sampleLights(st: SceneState) {
    this.litSamples.length = 0;
    this.sampleHash = this.lightsHash;
    this.sampleScene = this.loose ? null : st;
    if (this.loose) return;
    let more = 8;
    const end = Math.min(this.pairObj.length, 256);
    for (let k = 0; k < end && this.litSamples.length < 8; k++) {
      const i = this.pairObj[k], m = this.pairMat[k];
      if (!m.visible || this.vis[i] === 2 || this.hiddenSet.has(this.objs[i]) || !lit(m as Mat) || this.litSamples.includes(m)) continue;
      // (testing objects not tested yet, a few)
      if (this.vis[i] === -1 && more-- <= 0) continue;
      if (this.inView(i)) this.litSamples.push(m);
    }
  }

  /**
   * After the frame: the light state most of the sampled materials were drawn with is the scene's. Not when three
   * rendered more than once since before() (a portal, a reflection: its scene may have drawn them last).
   */
  private learnLights(props: Props) {
    const n = this.litSamples.length, st = this.sampleScene;
    if (!n || !st) return;
    const frame = (this.renderer?.info as { render?: { frame?: number } } | undefined)?.render?.frame;
    if (frame !== undefined && frame - this.renders > 1) return;
    let best = -1, bestN = 0;
    for (let a = 0; a < n; a++) {
      const v = props.get(this.litSamples[a]).lightsStateVersion;
      if (typeof v !== 'number' || v === best) continue;
      let c = 0;
      for (let b = 0; b < n; b++) if (props.get(this.litSamples[b]).lightsStateVersion === v) c++;
      if (c > bestN) {
        best = v;
        bestN = c;
      }
    }
    if (bestN * 2 <= n) return;
    st.version = best;
    if (lightsOfVersion.size >= 1024) lightsOfVersion.clear();
    lightsOfVersion.set(best, this.sampleHash);
  }

  private idOf(e: unknown): number {
    if (!e || typeof e !== 'object') return 0;
    let id = this.envIds.get(e);
    if (id === undefined) this.envIds.set(e, (id = (this.nextEnv++ % 4095) + 1));
    return id;
  }

  /**
   * A material's turn: its program for each kind of object in view, and its new textures, within this frame's budget.
   * Returns how many of its objects wait (or 1 when the whole material waits).
   */
  private give(m: THREE.Material): number {
    const cost = passes(m);
    // (a material needing more than the frame's whole allowance gets it at a frame's start)
    if (this.budget <= 0 || (cost > this.budget && this.budget < this.full)) {
      this.hideMaterial(m);
      return 1;
    }
    const n = this.limit ? this.pendingTextures(m) : 0;
    if (n < 0 || (n > 0 && !this.texturesFit(n))) {
      this.hideMaterial(m);
      return 1;
    }
    this.texturesLooked.add(m);
    if (n > 0) this.allow(m);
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

  /**
   * Whether the textures in `pending` (`n` bytes) can go to the GPU this frame together, with their material: within
   * what is left of the frame's allowance, or a single texture alone as the frame's first upload. If not, those that fit
   * are uploaded now, one by one (`renderer.initTexture`), and the material waits for the rest.
   */
  private texturesFit(n: number): boolean {
    if (n <= this.bytes || (!this.uploaded && this.pending.length === 1)) return true;
    const r = this.renderer as (THREE.WebGLRenderer & { initTexture?: (t: THREE.Texture) => void }) | null;
    // (no initTexture: the textures go together as the frame's first upload)
    if (typeof r?.initTexture !== 'function') return !this.uploaded;
    for (const t of this.pending) {
      const b = firstUploadBytes(this.props!, t);
      if (this.uploaded && b > this.bytes) continue;
      try {
        r.initTexture(t);
      } catch {
        // (thrown: not counted again until it changes)
      }
      // three may upload nothing (an image it cannot read yet): such a texture holds nothing up until it changes
      if (this.props!.get(t).__webglInit === undefined) {
        this.c.refused.set(t, t.version);
        continue;
      }
      this.textureOk.set(t, true);
      this.bytes -= b;
      this.uploaded = true;
    }
    // what is left (refused ones no longer count) may fit now
    return this.pendingTextures(this.pendingMat!) === 0;
  }

  /** Lets the textures in `pending` (of material `m`) go to the GPU this frame. */
  private allow(m: THREE.Material) {
    if (!this.pending.length) return;
    for (const t of this.pending) {
      this.textureOk.set(t, true);
      this.allowed.push(t);
      this.allowedMat.push(m);
    }
    this.bytes -= this.pendingBytes;
    this.uploaded = true;
  }

  /** Whether three must make (or find) a program for `m` before it can draw it, for the whole material. */
  private needsProgram(m: THREE.Material, p: Kept): boolean {
    if (!p.currentProgram) return true;
    if (p.__version === undefined) {
      // compiled (renderer.compile) but never drawn: three records the version only when it draws
      const at = this.c.compiledAt.get(m);
      if (at === undefined) this.c.compiledAt.set(m, m.version);
      else if (at !== m.version) return true;
    } else if (p.__version !== m.version) return true;
    const st = this.st!;
    return !!p.needsLights && st.change > 0 && (p.lightsStateVersion ?? -1) < st.staleBelow && this.c.lightsTurn.get(m) !== st.change;
  }

  /**
   * Once per material and frame: whether it needs a program. If not, the program three drew it with last is noted as
   * known (so a budget started late learns it), and kept for its objects with the entries known.
   */
  private lookAt(m: THREE.Material, p: Kept, st: SceneState): boolean {
    // the newest light state its lit programs were made for (a light change makes the older ones stale)
    if (p.needsLights && typeof p.lightsStateVersion === 'number' && p.lightsStateVersion > st.newest) st.newest = p.lightsStateVersion;
    const need = this.needsProgram(m, p);
    this.needs.set(m, need);
    if (!need) {
      const known = this.knownOf(m);
      const now = this.entryOf(m, p);
      if (!known.keys.includes(now)) this.remember(known, now);
      this.nowEntry.set(m, now);
      this.knownNow.set(m, known);
    }
    return need;
  }

  /** The programs three has for `m`, forgotten when the material changed (a two-pass material changes every draw: kept). */
  private knownOf(m: THREE.Material): Known {
    const v = passes(m) === 2 ? -1 : m.version;
    let k = this.c.known.get(m);
    if (!k) this.c.known.set(m, (k = { v, keys: [] }));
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
    let changed = false;
    for (let j = 0; j < 12; j++) if (this.lights[j] !== st.lights[j]) changed = true;
    st.lights.set(this.lights);
    if (!changed) return;
    // the newest light state of the lit programs drawn so far (noted once per material in every frame by lookAt), and
    // of this frame's materials, drawn last in another scene maybe
    for (let k = 0; k < this.pairMat.length; k++) {
      const p = props.get(this.pairMat[k]);
      if (p.needsLights && typeof p.lightsStateVersion === 'number' && p.lightsStateVersion > st.newest) st.newest = p.lightsStateVersion;
    }
    // three gives the new light state a version above every earlier one; with no lit material seen in this scene yet,
    // every lit program is taken as out of date (each still gets one turn only)
    st.staleBelow = st.newest >= 0 ? st.newest + 1 : Infinity;
    st.change = ++this.changes;
  }

  /** Whether the renderer has `g` on the GPU. */
  private isUploaded(g: THREE.BufferGeometry): boolean {
    const h = this.geometryHandler;
    if (h) return g.hasEventListener('dispose', h);
    // not learned yet: a geometry with no dispose listener (but this library's, or another renderer's handler) was surely
    // never uploaded here; any other may have been
    return hasForeignListener(g);
  }

  /**
   * Whether three's shadow pass runs in this render, and if so the frustums it will cull with: each shadow-casting
   * light's, from its shadow camera brought up to this frame as three does it (it does the same again in the render),
   * a box around a point light. False in WebXR (everything counts as in view there anyway).
   */
  private shadowPass(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera): boolean {
    const sm = renderer.shadowMap as THREE.WebGLShadowMap & { needsUpdate?: boolean };
    if (this.loose || !this.shadowLights.length || !sm?.enabled || (sm.autoUpdate === false && sm.needsUpdate !== true)) return false;
    this.vsm = sm.type === THREE.VSMShadowMap;
    let k = 0;
    const take = () => this.frustumPool[k] ?? (this.frustumPool[k] = new THREE.Frustum());
    for (const light of this.shadowLights) {
      const shadow = light.shadow!;
      if (shadow.autoUpdate === false && shadow.needsUpdate !== true) continue;
      const point = (light as { isPointLight?: boolean }).isPointLight === true;
      // three draws no VSM shadow for a point light
      if (point && this.vsm) continue;
      // r187+: the shadow camera's own layers, when it has any but layer 0
      const layers = SHADOW_LAYERS && (shadow.camera.layers.mask & 0xfffffffe) !== 0 ? shadow.camera.layers : null;
      try {
        this.view.world(light);
        // three sets a new shadow map's camera projection up when it makes the map (bounds set without it work there)
        if (!shadow.map) (shadow.camera as THREE.OrthographicCamera).updateProjectionMatrix?.();
        if (point) {
          this.lightPos.setFromMatrixPosition(light.matrixWorld);
          const far = light.distance || (shadow.camera as THREE.PerspectiveCamera).far;
          this.shadowFrustums.push(boxFrustum(take(), this.lightPos, far));
          this.shadowLayers.push(layers);
          k++;
          continue;
        }
        // its target moves with the scene's update only if it hangs in the scene (three reads its matrix as it is)
        const t = light.target;
        if (t && t.parent && inTree(t, scene)) this.view.world(t);
        (shadow.updateMatrices as (l: THREE.Light, c?: THREE.Camera) => void).call(shadow, light as unknown as THREE.Light, camera);
        const n = shadow.getViewportCount?.() ?? 1;
        for (let face = 0; face < n; face++) {
          const f = shadow.getFrustum?.(face);
          if (!f) continue;
          this.shadowFrustums.push(take().copy(f));
          this.shadowLayers.push(layers);
          k++;
        }
      } catch {
        // a shadow it cannot follow: its casters out of view are left to three, as before
      }
    }
    return this.shadowFrustums.length > 0;
  }

  /** Whether three's shadow pass draws `o` at all (a mesh, line or points casting, or receiving under VSM). */
  private casts(o: Item): boolean {
    return !!(o.isMesh || o.isLine || o.isPoints) && (o.castShadow === true || (this.vsm && o.receiveShadow === true));
  }

  /**
   * The upload turn of object `i`, with something new to go to the GPU when three draws it (its geometry, its instance
   * buffers) or when its shadow is drawn (also its depth material's textures). False when it is held back.
   */
  private uploadTurn(i: number, gNew: boolean, iBytes: number, shadows: boolean): boolean {
    const o = this.objs[i], g = o.geometry;
    let tBytes = 0;
    if (!this.inView(i)) {
      // out of view: only what the shadow pass brings, less what it was let through for and did not take this run
      if (!shadows || !this.casts(o) || !this.view.inShadow(o, this.shadowFrustums, this.shadowLayers)) return true;
      const skip = this.c.shadowSkip;
      if (gNew && skip.has(g!)) gNew = false;
      if (iBytes && skip.has(o)) iBytes = 0;
      if (this.shadowTexturesNew(o)) tBytes = this.shadowTextureBytes(o);
      if (!gNew && iBytes === 0 && tBytes === 0) return true;
      // a set of textures over what is left goes ahead of the object, as many a frame as fit
      if (tBytes && (gNew || iBytes || this.shadowTex.length > 1) && iBytes + tBytes + (gNew && this.geometryOk.get(g!) === undefined ? geometryBytes(g!) : 0) > this.bytes) {
        this.texturesAhead();
        this.hideObject(o);
        this.vis[i] = 2;
        return false;
      }
    } else if (!gNew && iBytes === 0) return true;
    const ok = gNew ? this.geometryOk.get(g!) : true;
    // its geometry waits (alone over the limit)
    let go = ok !== false;
    const pay = gNew && ok === undefined;
    if (go) {
      const n = iBytes + tBytes + (pay ? geometryBytes(g!) : 0);
      // (a geometry already let through this frame costs nothing more, even past a first upload over the limit)
      go = n === 0 || !this.uploaded || n <= this.bytes;
      if (go) {
        this.bytes -= n;
        this.uploaded = true;
      }
      // a geometry over the limit waits for all its objects; one held back by its instance buffers or textures, for this object only
      if (pay && (go || (iBytes === 0 && tBytes === 0))) this.geometryOk.set(g!, go);
    }
    if (!go) {
      this.hideObject(o);
      this.vis[i] = 2;
      return false;
    }
    if (gNew) {
      this.geometryObj.push(i);
      this.geometryLet.push(g!);
    }
    if (iBytes) {
      this.instanceObj.push(i);
      this.expectInstances = true;
    }
    if (tBytes) {
      for (let k = 0; k < this.shadowTex.length; k++) {
        this.textureOk.set(this.shadowTex[k], true);
        this.shadowTexLet.push(this.shadowTex[k]);
        this.shadowTexMat.push(this.shadowTexMats[k]);
      }
    }
    return true;
  }

  /** Uploads the textures in `shadowTex` ahead of their object with `initTexture`, as many as fit (the frame's first always). */
  private texturesAhead() {
    const r = this.renderer as (THREE.WebGLRenderer & { initTexture?: (t: THREE.Texture) => void }) | null;
    if (typeof r?.initTexture !== 'function') return;
    for (const t of this.shadowTex) {
      const b = firstUploadBytes(this.props!, t);
      if (this.uploaded && b > this.bytes) continue;
      try {
        r.initTexture(t);
      } catch {
        // (thrown: not counted again until it changes)
      }
      if (this.props!.get(t).__webglInit === undefined) {
        this.c.refused.set(t, t.version);
        continue;
      }
      this.textureOk.set(t, true);
      this.bytes -= b;
      this.uploaded = true;
    }
  }

  /** Whether a shown material of `o` has a texture for the shadow pass that is not on the GPU yet (once per material and frame). */
  private shadowTexturesNew(o: Item): boolean {
    const mat = o.material;
    if (!Array.isArray(mat)) return !!mat && mat.visible && this.shadowNewOf(mat);
    let any = false;
    eachMaterial(o, (_o, m) => {
      if (!any && m && m.visible && this.shadowNewOf(m)) any = true;
    });
    return any;
  }

  private shadowNewOf(m: THREE.Material): boolean {
    let n = this.shadowNew.get(m);
    if (n === undefined) {
      const slots = m as unknown as Record<string, unknown>;
      n = this.shadowTextureNew(slots.map) || this.shadowTextureNew(slots.alphaMap) || this.shadowTextureNew(slots.displacementMap);
      this.shadowNew.set(m, n);
    }
    return n;
  }

  /** A texture the shadow pass would upload: not on the GPU, not refused, not let through for it already this run. */
  private shadowTextureNew(t: unknown): boolean {
    const x = t as THREE.Texture | null | undefined;
    if (!x || !x.isTexture || this.c.shadowSkip.has(x) || this.c.refused.get(x) === x.version) return false;
    return firstUploadBytes(this.props!, x) > 0;
  }

  /** New textures the shadow pass takes from `o`'s shown materials (in `shadowTex`, with their materials), and their bytes; textures decided this frame cost nothing. */
  private shadowTextureBytes(o: Item): number {
    this.shadowTex.length = 0;
    this.shadowTexMats.length = 0;
    this.shadowBytes = 0;
    const mat = o.material;
    if (!Array.isArray(mat)) {
      if (mat) this.addShadowTextures(mat);
    } else eachMaterial(o, this.addShadowTexturesOf);
    return this.shadowBytes;
  }
  private shadowBytes = 0;
  private readonly addShadowTexturesOf = (_o: Item, m: THREE.Material | undefined) => {
    if (m) this.addShadowTextures(m);
  };
  private addShadowTextures(m: THREE.Material) {
    if (!m.visible || !this.shadowNewOf(m)) return;
    const slots = m as unknown as Record<string, unknown>;
    for (const k of SHADOW_SLOTS) {
      const t = slots[k] as THREE.Texture | null | undefined;
      if (!this.shadowTextureNew(t) || this.textureOk.has(t!) || this.shadowTex.includes(t!)) continue;
      this.shadowTex.push(t!);
      this.shadowTexMats.push(m);
      this.shadowBytes += firstUploadBytes(this.props!, t);
    }
  }

  /** Whether a geometry or InstancedMesh let through earlier and not drawn is still not counted. */
  private undrawn(x: object): boolean {
    return this.c.undrawn.has(x) || this.c.looseUndrawn.has(x);
  }

  /** Whether this context has an InstancedMesh's instance buffers on the GPU (three then listens for the mesh's dispose). */
  private instancesUploaded(o: Item): boolean {
    const h = this.c.instanceHandler;
    if (h) return o.hasEventListener('dispose', h as never);
    return hasForeignListener(o);
  }

  /** Bytes of an InstancedMesh's instance buffers going to the GPU for the first time (with a colour buffer added later). */
  private instanceBytesNow(o: Item): number {
    if (!this.instancesUploaded(o)) return this.undrawn(o) ? 0 : instanceBytes(o);
    const known = this.c.instanceAttrs, matrix = o.instanceMatrix as object, color = o.instanceColor as object | null | undefined;
    if (!known.has(matrix)) {
      // first seen on the GPU: what it has is there
      known.add(matrix);
      if (color) known.add(color);
      return 0;
    }
    return color && !known.has(color) ? byteLength(color) : 0;
  }

  /** The dispose handler three put on every InstancedMesh it uploaded in the render is this context's. */
  private learnInstances() {
    const l = this.instLearning!;
    this.instLearning = null;
    l.stop();
    const fn = listenerOnAll(l.added, isInstanced);
    if (!fn || l.c.instanceHandler) return;
    l.c.instanceHandler = fn;
    knownHandlers.add(fn);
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
    if (ok !== undefined || this.c.refused.get(x) === x.version) return;
    // let through for this material before and still not uploaded: none of its programs samples it, as long as the
    // material has no change three has not drawn yet (a change that makes it sampled bumps the version; three bumps
    // it on its own too, twice per draw of a transparent double-sided material, but then draws it at once)
    const m = this.pendingMat!, u = this.c.unsampled.get(m)?.get(x);
    if (u === x.version && this.props!.get(m).__version === m.version) return;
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

  /** The renderer's state the budget keeps (per `renderer.properties`: new for a restored context). */
  private ctxOf(props: object): Ctx {
    let c = this.ctxs.get(props);
    if (!c) this.ctxs.set(props, (c = newCtx()));
    // turns are counted per run
    if (c.run !== this.run) {
      c.run = this.run;
      c.tries = new WeakMap();
      c.looseUndrawn = new WeakSet();
      c.shadowSkip = new WeakSet();
    }
    return c;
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
      knownHandlers.add(fn);
    }
  }

  /** After the frame: notes which turns got their program and shows what was held back. */
  private settle() {
    this.open = false;
    this.nested = 0;
    try {
      if (this.learning) this.learn();
      if (this.instLearning) this.learnInstances();
      const props = this.props;
      if (props) {
        const change = this.st ? this.st.change : 0;
        for (const m of this.granted) {
          if (change > 0) this.c.lightsTurn.set(m, change);
          if (this.needsProgram(m, props.get(m))) this.c.tries.set(m, (this.c.tries.get(m) ?? 0) + 1);
          else this.c.tries.delete(m);
        }
        for (let j = 0; j < this.drawnMat.length; j++) {
          const known = this.knownOf(this.drawnMat[j]);
          if (!known.keys.includes(this.drawnKey[j])) this.remember(known, this.drawnKey[j]);
        }
        for (let j = 0; j < this.allowed.length; j++) {
          const t = this.allowed[j], m = this.allowedMat[j];
          if (props.get(t).__webglInit !== undefined) continue;
          let w = this.c.unsampled.get(m);
          if (!w) this.c.unsampled.set(m, (w = new WeakMap()));
          w.set(t, t.version);
        }
        const undrawn = this.loose ? this.c.looseUndrawn : this.c.undrawn;
        // let through for the shadow pass only and not taken: not counted for it again this run (still counted in view)
        const skip = this.c.shadowSkip;
        for (const g of this.letThrough) if (!this.isUploaded(g)) (this.shadowLet.has(g) ? skip : undrawn).add(g);
        for (const t of this.shadowTexLet) if (props.get(t).__webglInit === undefined) skip.add(t);
        for (const o of this.instancesLet) {
          if (!this.instancesUploaded(o)) {
            (this.shadowLet.has(o) ? skip : undrawn).add(o);
            continue;
          }
          this.c.instanceAttrs.add(o.instanceMatrix as object);
          if (o.instanceColor) this.c.instanceAttrs.add(o.instanceColor as object);
        }
        this.learnLights(props);
      }
    } finally {
      this.granted.length = 0;
      this.drawnMat.length = 0;
      this.drawnKey.length = 0;
      this.allowed.length = 0;
      this.allowedMat.length = 0;
      this.letThrough.length = 0;
      this.instancesLet.length = 0;
      this.litSamples.length = 0;
      this.sampleScene = null;
      this.shadowLet.clear();
      this.shadowTexLet.length = 0;
      this.shadowTexMat.length = 0;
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
    this.nowEntry.clear();
    this.knownNow.clear();
    this.texBytes.clear();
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
    this.instanceObj.length = 0;
    this.textureOk.clear();
    this.texturesLooked.clear();
    this.pending.length = 0;
    this.pendingMat = null;
    this.shadowLights.length = 0;
    this.shadowFrustums.length = 0;
    this.shadowLayers.length = 0;
    this.shadowTex.length = 0;
    this.shadowTexMats.length = 0;
    this.shadowNew.clear();
    this.viewLet.clear();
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
 * Compiles a scene's programs one per frame, so that the scene's real first draw compiles nothing. Meant for a scene a
 * second renderer is about to show (a portrait, a minimap, a preview): this draws into that renderer's canvas.
 *
 * It looks at the scene once, then each warm-up frame draws a single object: one for each material in the camera's
 * view that has no program yet and each kind of object drawing it (plain, skinned, instanced…, which three compiles
 * apart). Every other object in the scene at that frame is hidden by its layers, so three neither compiles nor uploads
 * anything else (but what three draws on its own: a transparent double-sided material is two programs, shadows and a
 * background can bring theirs). Materials out of view are skipped: drawing them would compile nothing. Objects added
 * to the scene meanwhile are not waited for (an object removed meanwhile is stood in for by another of its material
 * and kind, if any), and a material that already has a program is not looked at (its other kinds of object compile
 * when the scene is drawn). Resolves with how much `renderer.info.programs` grew.
 *
 * When it stops early (`maxFrames`, `cancelled`), what was left compiles when the scene is first drawn: draw those first
 * frames with a {@link CompileBudget} to spread them too.
 */
export async function warmScene(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera, options: WarmSceneOptions = {}): Promise<number> {
  const props = renderer.properties as unknown as Props;
  const view = new View();
  const maxFrames = options.maxFrames ?? 120;
  // once: for each material without a program and kind of object, one object in view
  const turns: { o: Item; m: THREE.Material; key: number }[] = [];
  const kinds = new Map<THREE.Material, number[]>();
  const look = (o: Item, mat: THREE.Material | undefined) => {
    const m = view.own(mat);
    if (!m || hasProgram(props, m)) return;
    const key = objectKey(o, m as Mat);
    const seen = kinds.get(m);
    if (seen?.includes(key) || !view.visible(o)) return;
    if (seen) seen.push(key);
    else kinds.set(m, [key]);
    turns.push({ o, m, key });
  };
  // another object of material `m` and kind `key` in the scene (the one picked was removed meanwhile)
  const another = (m: THREE.Material, key: number): Item | null => {
    let found: Item | null = null;
    view.set(renderer, scene, camera);
    try {
      scene.traverseVisible((o) => {
        if (found || !view.admit(o as Item)) return;
        eachMaterial(o as Item, (x, mat) => {
          if (!found && view.own(mat) === m && objectKey(x, m as Mat) === key && view.visible(x)) found = x;
        });
      });
    } finally {
      view.release();
    }
    return found;
  };
  view.set(renderer, scene, camera);
  scene.traverseVisible((o) => {
    if (view.admit(o as Item)) eachMaterial(o as Item, look);
  });
  view.release();
  const programs = () => (renderer.info as unknown as { programs: unknown[] | null }).programs?.length ?? 0;
  // what one frame hid, put back after it whatever happens: each layers object once (objects may share one)
  const masks = new Map<THREE.Layers, number>();
  const hidden: THREE.Material[] = [];
  let shown: Item | null = null;
  const hideOthers = (x: THREE.Object3D) => {
    const l = x.layers;
    if (x === shown || !drawable(x as Item) || l === shown!.layers || masks.has(l)) return;
    const mask = l.mask;
    try {
      l.mask = 0;
      masks.set(l, mask);
    } catch {
      // frozen: it is drawn
    }
  };
  // the object's other materials (groups), hidden while it draws the one whose turn it is
  let turn: THREE.Material | null = null;
  const other = (_o: Item, mat: THREE.Material | undefined) => {
    const x = view.own(mat);
    if (!x || x === turn || !x.visible) return;
    try {
      x.visible = false;
      hidden.push(x);
    } catch {
      // frozen: it is drawn
    }
  };
  let compiled = 0;
  for (let k = 0, frame = 0; k < turns.length && frame < maxFrames; k++) {
    if (options.cancelled?.()) break;
    const { m, key } = turns[k];
    let o: Item | null = turns[k].o;
    // gone from the scene meanwhile: another object of it, if there is one
    if (!o.parent && o !== scene) o = another(m, key);
    if (!o) continue;
    frame++;
    turn = m;
    shown = o;
    let failed = false;
    try {
      if (o.material) eachMaterial(o, other);
      // the scene as it is now (objects added meanwhile are hidden too), hidden ones included: an LOD shows another
      // level during the render
      scene.traverse(hideOthers);
      const before = programs();
      renderer.render(scene, camera);
      compiled += Math.max(0, programs() - before);
    } catch {
      failed = true;
    } finally {
      for (const x of hidden) {
        try {
          x.visible = true;
        } catch {
          // made read-only meanwhile
        }
      }
      hidden.length = 0;
      for (const [l, mask] of masks) {
        try {
          l.mask = mask;
        } catch {
          // made read-only meanwhile
        }
      }
      masks.clear();
      shown = null;
    }
    if (failed) break;
    await nextFrame();
  }
  return compiled;
}
