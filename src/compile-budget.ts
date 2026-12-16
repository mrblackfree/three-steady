import * as THREE from 'three';
import { listenerOnAll, listenersOnAll, ownListeners, preRender, recordDisposeListeners, slotsOfMaterial } from './internal.js';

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
 * of view that the shadow pass will draw counts too; the new textures its shadow takes (`displacementMap`, and `map`
 * and `alphaMap` when alpha-tested) go ahead of it with `renderer.initTexture`. One held back casts no shadow until
 * its turn, waits like an object in view, and a shadow drawn on request only (`needsUpdate`) is asked for again while
 * anything is held back. A texture three did not upload for a material after all (a slot its program does not
 * sample) is not counted again for that material.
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
  isLightProbeGrid?: boolean;
  texture?: unknown;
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
/** The light counts a frame keeps: those three's lit programs depend on, then the light probe grids. */
const LIGHT_SLOTS = 13;
/** three r187+ counts the light probe grids that have their texture baked; r186, all of them. */
const GRIDS_BAKED = parseInt(THREE.REVISION, 10) >= 187;
function countLight(c: Int32Array, l: Light) {
  if (l.isLightProbeGrid) {
    // the number of grids goes into every material's program (lit or not)
    if (!GRIDS_BAKED || (l.texture ?? null) !== null) c[12]++;
    return;
  }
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
/**
 * Two-pass materials: three bumps their version twice each time any renderer draws one, so a version that moved on is
 * not by itself a change. Their version at the end of the last render that drew them (seen by a budget) ...
 */
const drawnAt = new WeakMap<THREE.Material, number>();
/** ... and the newest version programs made at or before are out of date (a change came after it). */
const staleTo = new WeakMap<THREE.Material, number>();
/** A two-pass material a renderer has just drawn: its version now is the one its draws left. */
function noteDrawn(m: THREE.Material) {
  // first seen: what was made before this draw (two passes back) cannot be told apart from a change
  if (!drawnAt.has(m) && !staleTo.has(m)) staleTo.set(m, m.version - 2);
  drawnAt.set(m, m.version);
}
/**
 * Whether `m` changed since one renderer last drew (or compiled) it at version `v`. A two-pass material counts as
 * changed when its version moved on since its last draw a budget saw (by any renderer), or when that renderer's
 * version is from before such a change; another renderer's draws alone do not change it. (A renderer that draws it
 * without a budget moves its version on unseen: that counts as a change.)
 */
function changed(m: THREE.Material, v: number): boolean {
  if (m.version === v) return false;
  if (passes(m) !== 2) return true;
  const d = drawnAt.get(m);
  if (d === undefined) return true;
  if (m.version !== d) {
    const s = staleTo.get(m);
    if (s === undefined || s < d) staleTo.set(m, d);
    return true;
  }
  return v <= (staleTo.get(m) ?? -Infinity);
}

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
  const images = (Array.isArray(x.image) ? x.image : [x.image]) as ({ data?: ArrayBufferView; width?: number; height?: number; depth?: number; naturalWidth?: number; naturalHeight?: number; videoWidth?: number; videoHeight?: number; displayWidth?: number; displayHeight?: number; mipmaps?: { data?: ArrayBufferView }[] } | null)[];
  let n = 0;
  if (x.isCompressedTexture) {
    for (const mip of x.mipmaps ?? []) n += mip?.data?.byteLength ?? 0;
    for (const img of images) for (const mip of img?.mipmaps ?? []) n += mip?.data?.byteLength ?? 0;
    return n;
  }
  // mipmaps of its own: three uploads each level (and makes none)
  const own = Array.isArray(x.image) ? undefined : (x.mipmaps as ({ data?: ArrayBufferView; width?: number; height?: number } | null)[] | undefined);
  if (own && own.length > 0) {
    for (const mip of own) n += mip?.data?.byteLength ?? (mip?.width ?? 0) * (mip?.height ?? 0) * 4;
    return n;
  }
  for (const img of images) {
    if (!img) continue;
    // an <img> goes up at its own size, not the size it is shown at (three reads naturalWidth too)
    const w = img.naturalWidth || img.videoWidth || img.displayWidth || img.width || 0;
    const h = img.naturalHeight || img.videoHeight || img.displayHeight || img.height || 0;
    n += img.data?.byteLength ?? w * h * (img.depth ?? 1) * 4;
  }
  return x.generateMipmaps ? Math.ceil((n * 4) / 3) : n;
}

/** Per renderer: three's geometry-dispose handler, which it adds to a geometry when it uploads it (learned once per context). */
const geometryHandlers = new WeakMap<THREE.WebGLRenderer, Handlers>();
/**
 * A renderer's geometry handler, once learned; until then the listeners its uploads so far all have (three's morph
 * listener is on a morphed geometry too, and with only such geometries uploaded the two cannot be told apart yet).
 */
interface Handlers {
  info: object;
  fn: ((e: unknown) => void) | null;
  candidates: ((e: unknown) => void)[] | null;
}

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
    // three updates an LOD only when the LOD itself is on the camera's layers (its levels are looked at either way)
    if (o.isLOD && o.autoUpdate === true && o.update && !this.loose && o.layers.test(this.layers!)) {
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
  /** three's properties of the material when noted: disposing the material drops them, and its programs with them. */
  p: object | null;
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
  /**
   * Let through for the shadow pass only and not uploaded (three's shadow test differed): not counted for it again
   * until this render count. New each run.
   */
  shadowSkip: WeakMap<object, number>;
  /** How often each was let through for the shadow pass and not uploaded, this run. */
  shadowTries: WeakMap<object, number>;
  /** The shadow map type three's shadow pass last ran with in this run (undefined: not seen yet). */
  shadowType: number | undefined;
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
  shadowSkip: new WeakMap(),
  shadowTries: new WeakMap(),
  shadowType: undefined,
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
/** A material as three's shadow pass reads it for its depth material. */
type ShadowMat = THREE.Material & { map?: unknown; alphaMap?: unknown; displacementMap?: unknown; alphaToCoverage?: boolean };
/** three's depth material samples `map` and `alphaMap` only to cut a shadow out (alpha test); `displacementMap` always. */
const cutsShadow = (m: ShadowMat) => m.alphaTest > 0 || m.alphaToCoverage === true;

/** three r186+ turns a point light's own camera to each face of its cube shadow map, with these directions and ups. */
const v3 = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const CUBE_DIRS = [v3(1, 0, 0), v3(-1, 0, 0), v3(0, 1, 0), v3(0, -1, 0), v3(0, 0, 1), v3(0, 0, -1)];
const CUBE_UPS = [v3(0, -1, 0), v3(0, -1, 0), v3(0, 0, 1), v3(0, 0, -1), v3(0, -1, 0), v3(0, -1, 0)];
const lightAt = new THREE.Vector3();
const faceTarget = new THREE.Vector3();
const faceMatrix = new THREE.Matrix4();
/** three r186+ makes every shadow map again, with its camera's projection, when the shadow map type changes. */
const TYPE_REMAKES = parseInt(THREE.REVISION, 10) >= 186;
/**
 * Renders after which something let through for the shadow pass and not uploaded is counted for it again (twice as
 * many the second time; after a third, for the rest of the run).
 */
const SHADOW_RETRY = 60;

/** The shadow map type three made `map` for (r186+): VSM's is two-channel, PCF's depth compares. */
function madeFor(map: unknown): number | undefined {
  const m = map as { texture?: { format?: number }; depthTexture?: { compareFunction?: number | null } | null } | null | undefined;
  if (!m || !m.depthTexture) return undefined;
  if (m.texture?.format === THREE.RGFormat) return THREE.VSMShadowMap;
  return m.depthTexture.compareFunction != null ? THREE.PCFShadowMap : THREE.BasicShadowMap;
}

/** Whether `o`'s own depth (or distance) material alpha-hashes: three gives it the caster's `map` and `alphaMap`, which it samples. */
function customCuts(o: Item): boolean {
  const x = o as Item & { customDepthMaterial?: { alphaHash?: boolean }; customDistanceMaterial?: { alphaHash?: boolean } };
  return x.customDepthMaterial?.alphaHash === true || x.customDistanceMaterial?.alphaHash === true;
}

const markNeedsUpdate = (o: THREE.Object3D) => {
  const m = (o as Item).material as THREE.Material | THREE.Material[] | undefined;
  if (Array.isArray(m)) {
    for (const x of m) if (x) x.needsUpdate = true;
  } else if (m) m.needsUpdate = true;
};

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
  /** Until the handler is learned: listeners one of which it is (see {@link Handlers}). */
  private geometryCandidates: ((e: unknown) => void)[] | null = null;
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
  private readonly lights = new Int32Array(LIGHT_SLOTS);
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
  /**
   * Shadow-casting lights this render; the frustums three's shadow pass will cull with (worked out when first needed,
   * with the scene and camera it gets), with a pool of them.
   */
  private readonly shadowLights: Light[] = [];
  private readonly shadowFrustums: THREE.Frustum[] = [];
  private readonly shadowLayers: (THREE.Layers | null)[] = [];
  private readonly frustumPool: THREE.Frustum[] = [];
  private frustaDone = false;
  private shadowScene: THREE.Object3D | null = null;
  private shadowCamera: THREE.Camera | null = null;
  private vsm = false;
  private typeChanged = false;
  /**
   * Shadows drawn on request only (`needsUpdate`) in this render, and its scene: when it held anything back, they are
   * asked for again right before that scene's next render (another scene drawn meanwhile would take the request).
   */
  private readonly manualShadows: NonNullable<Light['shadow']>[] = [];
  private manualMap: { needsUpdate?: boolean } | null = null;
  private manualScene: THREE.Object3D | null = null;
  private readonly owed = new WeakMap<object, { renderer: THREE.WebGLRenderer; shadows: NonNullable<Light['shadow']>[]; map: boolean }>();
  /** A point light three draws from the next frame on (VSM set meanwhile, its old map kept): keeps the budget going a frame. */
  private shadowHold = false;
  /** The object whose shadow textures are being looked at has an alpha-hashing depth material of its own. */
  private forceCut = false;
  /** Geometries and meshes let through only for the shadow pass (one three did not upload is not counted for it again for a while). */
  private readonly shadowLet = new Set<object>();
  /** New textures the shadow pass takes from the object being looked at. */
  private readonly shadowTex: THREE.Texture[] = [];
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
  /** The two-pass materials looked at in this render. */
  private readonly twoPass: THREE.Material[] = [];
  private readonly allowedMat: THREE.Material[] = [];
  private readonly letThrough: THREE.BufferGeometry[] = [];
  private readonly hiddenMats: THREE.Material[] = [];
  private readonly hiddenObjs: THREE.Object3D[] = [];
  private readonly hiddenLayers: THREE.Layers[] = [];
  private readonly layersPool: THREE.Layers[] = [];
  private readonly hiddenSet = new Set<THREE.Object3D>();

  private readonly visit = (o: THREE.Object3D) => {
    const x = o as Item & Light;
    // (three r186's LightProbeGridWebGL is an Object3D, r187's a Light: three takes both as lights)
    if (x.isLight || x.isLightProbeGrid) {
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
    // (a context guard's requests after a restore: seen below as asked for)
    preRender(renderer, scene);
    this.redrawShadows(renderer, scene);
    if (!this.on) return;
    const t = performance.now();
    const props = (this.props = renderer.properties as unknown as Props);
    const c = (this.c = this.ctxOf(props));
    let st = c.scenes.get(scene);
    if (!st) c.scenes.set(scene, (st = { run: 0, version: -1, lights: new Int32Array(LIGHT_SLOTS), newest: -1, staleBelow: -1, change: 0, waiting: 0, at: 0 }));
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
      this.lightsChanged(props, st, scene);
      this.limit = this.uploadBytes < Infinity;

      // 1. geometries going to the GPU for the first time (three uploads them before it looks at the material)
      //    and an InstancedMesh's own buffers (matrices, colours), which go with its geometry or on their own; for a
      //    shadow caster out of view that the shadow pass draws, also the textures its depth material takes
      const shadows = this.shadowRun(renderer, scene, camera) && !this.loose;
      if (this.limit) {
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
      if (!this.instancesLet.length) this.expectInstances = false;
      this.sampleLights(st);
    } catch {
      this.restore();
      this.granted.length = 0;
      this.drawnMat.length = 0;
      this.drawnKey.length = 0;
      this.twoPass.length = 0;
      this.allowed.length = 0;
      this.allowedMat.length = 0;
      this.letThrough.length = 0;
      this.instancesLet.length = 0;
      this.litSamples.length = 0;
      this.expectInstances = false;
      this.shadowLet.clear();
      waiting = 0;
    }
    // a point light three draws from the next frame on (see shadowRun): the budget goes on a frame for it
    if (this.shadowHold) waiting++;
    this.shadowHold = false;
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
      else if (changed(m, at)) return true;
    } else if (changed(m, p.__version)) return true;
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
    if (passes(m) === 2) this.twoPass.push(m);
    if (!need) {
      const known = this.knownOf(m, p);
      const now = this.entryOf(m, p);
      if (!known.keys.includes(now)) this.remember(known, now);
      this.nowEntry.set(m, now);
      this.knownNow.set(m, known);
    }
    return need;
  }

  /** The programs three has for `m`, forgotten when the material changed (for a two-pass material: a change of its own). */
  private knownOf(m: THREE.Material, p: object): Known {
    const v = passes(m) === 2 ? -2 - (staleTo.get(m) ?? -1) : m.version;
    let k = this.c.known.get(m);
    if (!k) this.c.known.set(m, (k = { v, keys: [], p }));
    else if (k.v !== v || k.p !== p) {
      // changed, or disposed and drawn again (three made new properties and will compile every kind again)
      k.v = v;
      k.p = p;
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
  private lightsChanged(props: Props, st: SceneState, scene: THREE.Object3D) {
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
    // three makes every material's program again when the number of light probe grids changes: marked here as three
    // would mark it in the render, so they take turns
    if (this.lights[12] !== st.lights[12]) scene.traverse(markNeedsUpdate);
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

  /** Whether the renderer has no geometry on the GPU (a new one, or one whose context was given back). */
  private cold(): boolean {
    const mem = (this.renderer?.info as { memory?: { geometries?: number } } | undefined)?.memory;
    return mem?.geometries === 0;
  }

  /** Whether the renderer has `g` on the GPU. */
  private isUploaded(g: THREE.BufferGeometry): boolean {
    const h = this.geometryHandler;
    if (h) return g.hasEventListener('dispose', h);
    // not learned yet: a renderer that has no geometry up has none of them (another renderer's listener says nothing);
    // with candidates, one of them is on every geometry it took; else a geometry with no dispose listener (but this
    // library's, or another renderer's handler) was surely never uploaded here, and any other may have been
    if (this.cold()) return false;
    const c = this.geometryCandidates;
    if (c) {
      for (let i = 0; i < c.length; i++) if (g.hasEventListener('dispose', c[i])) return true;
      return false;
    }
    return hasForeignListener(g);
  }

  /**
   * Whether three's shadow pass runs in this render (as three decides it at its start). Notes the shadows it draws on
   * request only, and whether the shadow map type changed (three r186+ makes every shadow map again then).
   */
  private shadowRun(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera): boolean {
    const sm = renderer.shadowMap as THREE.WebGLShadowMap & { needsUpdate?: boolean };
    if (!this.shadowLights.length || !sm?.enabled || (sm.autoUpdate === false && sm.needsUpdate !== true)) return false;
    // (three r186+ draws PCFSoftShadowMap as PCFShadowMap)
    const type = sm.type === THREE.PCFSoftShadowMap && TYPE_REMAKES ? THREE.PCFShadowMap : sm.type;
    const c = this.c;
    let changed = c.shadowType !== undefined && c.shadowType !== type;
    // first seen this run: the type the maps were made for (a point light keeps an older map under VSM)
    if (c.shadowType === undefined) {
      for (const light of this.shadowLights) {
        const made = madeFor(light.shadow!.map);
        if (made === undefined || made === type || (light.isPointLight && type === THREE.VSMShadowMap)) continue;
        changed = true;
        break;
      }
    }
    c.shadowType = type;
    this.typeChanged = TYPE_REMAKES && changed;
    this.vsm = type === THREE.VSMShadowMap;
    if (this.typeChanged) {
      // three is about to mark every material of the scene for new programs: marked now, they take turns
      scene.traverse(markNeedsUpdate);
      if (this.vsm) for (const light of this.shadowLights) if (light.isPointLight && light.shadow!.map) this.shadowHold = true;
    }
    if (sm.autoUpdate === false) this.manualMap = sm;
    for (const light of this.shadowLights) {
      const s = light.shadow!;
      if (s.autoUpdate === false && s.needsUpdate === true) this.manualShadows.push(s);
    }
    if (this.manualMap || this.manualShadows.length) this.manualScene = scene;
    this.shadowScene = scene;
    this.shadowCamera = camera;
    return true;
  }

  /**
   * The frustums three's shadow pass culls with in this render: each shadow's camera brought up to this frame as three
   * does it in the render (a map too large for the GPU made smaller first, a new map's projection, a point light's six
   * cube faces), with the shadow camera's own layers (r187+) when it has any but layer 0.
   */
  private shadowFrusta() {
    this.frustaDone = true;
    const renderer = this.renderer!, scene = this.shadowScene!, camera = this.shadowCamera!;
    const r = renderer as THREE.WebGLRenderer & { state?: { buffers?: { depth?: { getReversed?: () => boolean } } } };
    const reversed = r.state?.buffers?.depth?.getReversed?.() === true;
    const max = renderer.capabilities?.maxTextureSize ?? Infinity;
    let k = 0;
    const take = () => this.frustumPool[k] ?? (this.frustumPool[k] = new THREE.Frustum());
    for (const light of this.shadowLights) {
      const shadow = light.shadow!;
      if (shadow.autoUpdate === false && shadow.needsUpdate !== true) continue;
      const point = light.isPointLight === true;
      // r186+: a point light's own camera, turned to each cube face by the renderer (before: by the light's shadow)
      const cube = point && (TYPE_REMAKES || !Object.prototype.hasOwnProperty.call(Object.getPrototypeOf(shadow), 'updateMatrices'));
      const remade = !shadow.map || this.typeChanged;
      // three makes no VSM map for a point light (one it made before for another type is still drawn)
      if (cube && this.vsm && remade) continue;
      const layers = SHADOW_LAYERS && (shadow.camera.layers.mask & 0xfffffffe) !== 0 ? shadow.camera.layers : null;
      try {
        this.view.world(light);
        const cam = shadow.camera as THREE.PerspectiveCamera & { _reversedDepth?: boolean };
        const ext = shadow.getFrameExtents?.();
        if (ext && max < Infinity) {
          if (shadow.mapSize.x * ext.x > max) shadow.mapSize.x = Math.floor(max / ext.x);
          if (shadow.mapSize.y * ext.y > max) shadow.mapSize.y = Math.floor(max / ext.y);
        }
        if (TYPE_REMAKES) cam._reversedDepth = reversed;
        if (remade) cam.updateProjectionMatrix?.();
        if (cube) {
          // as three turns it, on the light's own camera (three does the same again in the render)
          const far = light.distance || cam.far;
          if (far !== cam.far) {
            cam.far = far;
            cam.updateProjectionMatrix();
          }
          lightAt.setFromMatrixPosition(light.matrixWorld);
          for (let face = 0; face < 6; face++) {
            cam.position.copy(lightAt);
            faceTarget.copy(cam.position).add(CUBE_DIRS[face]);
            cam.up.copy(CUBE_UPS[face]);
            cam.lookAt(faceTarget);
            cam.updateMatrixWorld();
            faceMatrix.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
            const f = take();
            // (r186+ takes the camera's coordinate system and depth direction)
            (f.setFromProjectionMatrix as (m: THREE.Matrix4, s?: number, r?: boolean) => THREE.Frustum).call(f, faceMatrix, cam.coordinateSystem, cam.reversedDepth);
            this.shadowFrustums.push(f);
            this.shadowLayers.push(layers);
            k++;
          }
          continue;
        }
        // its target moves with the scene's update only if it hangs in the scene (three reads its matrix as it is)
        const t = light.target;
        if (t && t.parent && inTree(t, scene)) this.view.world(t);
        const n = shadow.getViewportCount?.() ?? 1;
        // before r186 a point light's shadow turns its camera to each face itself
        if (point) {
          for (let face = 0; face < n; face++) {
            (shadow.updateMatrices as (l: THREE.Light, f?: number) => void).call(shadow, light as unknown as THREE.Light, face);
            this.shadowFrustums.push(take().copy(shadow.getFrustum!()));
            this.shadowLayers.push(layers);
            k++;
          }
          continue;
        }
        (shadow.updateMatrices as (l: THREE.Light, c?: THREE.Camera) => void).call(shadow, light as unknown as THREE.Light, camera);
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
  }

  /** Whether three's shadow pass, with this render's frustums, draws `o`. */
  private inShadow(o: Item): boolean {
    if (!this.frustaDone) this.shadowFrusta();
    return this.shadowFrustums.length > 0 && this.view.inShadow(o, this.shadowFrustums, this.shadowLayers);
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
    if (!this.inView(i)) {
      // out of view: only what the shadow pass brings, less what it was let through for lately and did not take
      if (!shadows || !this.casts(o)) return true;
      const skip = this.c.shadowSkip;
      if (gNew && (skip.get(g!) ?? -1) > this.renders) gNew = false;
      if (iBytes && (skip.get(o) ?? -1) > this.renders) iBytes = 0;
      const tex = this.shadowTexturesNew(o) && this.shadowTextureBytes(o) > 0;
      if ((!gNew && iBytes === 0 && !tex) || !this.inShadow(o)) return true;
      // the textures its shadow takes go first, uploaded now as many as fit (whatever the frame does with its material)
      if (tex && !this.texturesAhead()) {
        this.hideObject(o);
        this.vis[i] = 2;
        return false;
      }
    }
    if (!gNew && iBytes === 0) return true;
    const ok = gNew ? this.geometryOk.get(g!) : true;
    // its geometry waits (alone over the limit)
    let go = ok !== false;
    const pay = gNew && ok === undefined;
    if (go) {
      const n = iBytes + (pay ? geometryBytes(g!) : 0);
      // (a geometry already let through this frame costs nothing more, even past a first upload over the limit)
      go = n === 0 || !this.uploaded || n <= this.bytes;
      if (go) {
        this.bytes -= n;
        this.uploaded = true;
      }
      // a geometry over the limit waits for all its objects; one held back by its instance buffers, for this object only
      if (pay && (go || iBytes === 0)) this.geometryOk.set(g!, go);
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
    return true;
  }

  /**
   * Uploads the textures in `shadowTex` now with `initTexture`, as many as fit (the frame's first always). True when
   * none is left waiting (without `initTexture` they are left to three).
   */
  private texturesAhead(): boolean {
    const r = this.renderer as (THREE.WebGLRenderer & { initTexture?: (t: THREE.Texture) => void }) | null;
    if (typeof r?.initTexture !== 'function') return true;
    let all = true;
    for (const t of this.shadowTex) {
      const b = firstUploadBytes(this.props!, t);
      if (b === 0) continue;
      if (this.uploaded && b > this.bytes) {
        all = false;
        continue;
      }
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
    return all;
  }

  /** Whether a shown material of `o` may have a texture for the shadow pass that is not on the GPU yet (once per material and frame). */
  private shadowTexturesNew(o: Item): boolean {
    const mat = o.material, force = customCuts(o);
    if (!Array.isArray(mat)) return !!mat && mat.visible && this.shadowNewOf(mat, force);
    // (any of the array: one no group draws brings no bytes later)
    for (let k = 0; k < mat.length; k++) if (mat[k] && mat[k].visible && this.shadowNewOf(mat[k], force)) return true;
    return false;
  }

  /** Whether `m` has a new texture for the shadow pass (`force`: its object's own depth material alpha-hashes). */
  private shadowNewOf(m: THREE.Material, force = false): boolean {
    const x = m as ShadowMat, own = cutsShadow(x), cut = own || force;
    if (!x.displacementMap && !(cut && (x.map || x.alphaMap))) return false;
    // (cached per material for its own cut; an object's own depth material decides it for that object only)
    let n = cut === own ? this.shadowNew.get(m) : undefined;
    if (n === undefined) {
      n = (cut && (this.shadowTextureNew(x.map) || this.shadowTextureNew(x.alphaMap))) || this.shadowTextureNew(x.displacementMap);
      if (cut === own) this.shadowNew.set(m, n);
    }
    return n;
  }

  /** A texture the shadow pass would upload: not on the GPU, not refused. */
  private shadowTextureNew(t: unknown): boolean {
    const x = t as THREE.Texture | null | undefined;
    if (!x || !x.isTexture || this.c.refused.get(x) === x.version) return false;
    return firstUploadBytes(this.props!, x) > 0;
  }

  /** New textures the shadow pass takes from `o`'s shown materials (in `shadowTex`), and their bytes. */
  private shadowTextureBytes(o: Item): number {
    this.shadowTex.length = 0;
    this.shadowBytes = 0;
    this.forceCut = customCuts(o);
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
    if (!m.visible || !this.shadowNewOf(m, this.forceCut)) return;
    const x = m as ShadowMat;
    if (this.forceCut || cutsShadow(x)) {
      this.addShadowTexture(x.map);
      this.addShadowTexture(x.alphaMap);
    }
    this.addShadowTexture(x.displacementMap);
  }
  private addShadowTexture(t: unknown) {
    if (!this.shadowTextureNew(t) || this.shadowTex.includes(t as THREE.Texture)) return;
    this.shadowTex.push(t as THREE.Texture);
    this.shadowBytes += firstUploadBytes(this.props!, t);
  }

  /** Whether a geometry or InstancedMesh let through earlier and not drawn is still not counted. */
  private undrawn(x: object): boolean {
    return this.c.undrawn.has(x) || this.c.looseUndrawn.has(x);
  }

  /** Whether this context has an InstancedMesh's instance buffers on the GPU (three then listens for the mesh's dispose). */
  private instancesUploaded(o: Item): boolean {
    const h = this.c.instanceHandler;
    if (h) return o.hasEventListener('dispose', h as never);
    if (this.cold()) return false;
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
    // only the slots the material's class has (read once per material)
    for (const k of slotsOfMaterial(m)) this.addTexture(slots[k]);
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
    // on the GPU already (most of them, every frame): nothing more to look up
    if (this.props!.get(x).__webglInit !== undefined) return;
    const ok = this.textureOk.get(x);
    if (ok === false) this.pendingRefused = true;
    if (ok !== undefined || this.c.refused.get(x) === x.version) return;
    // let through for this material before and still not uploaded: none of its programs samples it, as long as the
    // material has no change three has not drawn yet (a change that makes it sampled bumps the version; three bumps
    // it on its own too, twice per draw of a transparent double-sided material, but then draws it at once)
    const m = this.pendingMat!, u = this.c.unsampled.get(m)?.get(x);
    const at = this.props!.get(m).__version;
    if (u === x.version && at !== undefined && !changed(m, at)) return;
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

  /**
   * Hides one object, not its children: three skips an object whose layers the camera does not see, and goes on to its
   * children. Its layers are swapped for empty ones (objects sharing its `Layers` stay shown).
   */
  private hideObject(o: THREE.Object3D) {
    if (this.hiddenSet.has(o)) return;
    const layers = o.layers;
    try {
      o.layers = this.noLayers();
    } catch {
      // frozen: it is drawn
      return;
    }
    this.hiddenSet.add(o);
    this.hiddenObjs.push(o);
    this.hiddenLayers.push(layers);
  }

  /** Empty layers for a hidden object (one each: three's code may write to an object's layers during the render). */
  private noLayers(): THREE.Layers {
    const k = this.hiddenObjs.length;
    const l = this.layersPool[k] ?? (this.layersPool[k] = new THREE.Layers());
    l.mask = 0;
    return l;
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
      c.shadowSkip = new WeakMap();
      c.shadowTries = new WeakMap();
      c.shadowType = undefined;
    }
    return c;
  }

  /** Starts listening for the renderer's geometry-dispose handler, while it is not known yet. */
  private listen(renderer: THREE.WebGLRenderer) {
    let h = geometryHandlers.get(renderer);
    // a restored context has a new info and new handlers
    if (!h || h.info !== renderer.info) geometryHandlers.set(renderer, (h = { info: renderer.info, fn: null, candidates: null }));
    this.geometryHandler = h.fn;
    this.geometryCandidates = h.candidates;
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
    const h = geometryHandlers.get(l.renderer);
    if (!h || h.info !== l.renderer.info) return;
    let fns = listenersOnAll(l.added, (g) => (g as THREE.BufferGeometry).isBufferGeometry === true);
    // the handler is on every geometry this renderer took so far: what was on all of them before and is again
    if (h.candidates) fns = fns.filter((f) => h.candidates!.includes(f));
    if (!fns.length) return;
    if (fns.length > 1) {
      h.candidates = this.geometryCandidates = fns;
      return;
    }
    const fn = fns[0];
    const got = new Set<object>();
    for (const [g, f] of l.added) if (f === fn) got.add(g);
    if (got.size === registered) {
      h.fn = fn;
      h.candidates = this.geometryCandidates = null;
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
        // the two-pass materials this renderer has just drawn: their versions now are what draws left
        for (const m of this.twoPass) if (props.get(m).__version === m.version) noteDrawn(m);
        const change = this.st ? this.st.change : 0;
        for (const m of this.granted) {
          if (change > 0) this.c.lightsTurn.set(m, change);
          if (this.needsProgram(m, props.get(m))) this.c.tries.set(m, (this.c.tries.get(m) ?? 0) + 1);
          else this.c.tries.delete(m);
        }
        for (let j = 0; j < this.drawnMat.length; j++) {
          const known = this.knownOf(this.drawnMat[j], props.get(this.drawnMat[j]));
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
        // let through for the shadow pass only and not taken: not counted for it again for a while (still counted in view)
        for (const g of this.letThrough) {
          if (this.isUploaded(g)) continue;
          if (this.shadowLet.has(g)) this.skipShadow(g);
          else undrawn.add(g);
        }
        for (const o of this.instancesLet) {
          if (!this.instancesUploaded(o)) {
            if (this.shadowLet.has(o)) this.skipShadow(o);
            else undrawn.add(o);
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
      this.twoPass.length = 0;
      this.allowed.length = 0;
      this.allowedMat.length = 0;
      this.letThrough.length = 0;
      this.instancesLet.length = 0;
      this.litSamples.length = 0;
      this.sampleScene = null;
      this.shadowLet.clear();
      this.grantedKeys.clear();
      // a shadow drawn on request this frame lacks what was held back: asked for again before its scene's next render
      if (this.manualScene && this.renderer && (this.hiddenObjs.length || this.hiddenMats.length)) {
        this.owed.set(this.manualScene, { renderer: this.renderer, shadows: this.manualShadows.slice(), map: this.manualMap !== null });
      }
      this.manualShadows.length = 0;
      this.manualMap = null;
      this.manualScene = null;
      this.restore();
    }
  }

  /** Asks three again for the shadows drawn on request only that a render of `scene` drew with something held back. */
  private redrawShadows(renderer: THREE.WebGLRenderer, scene: THREE.Object3D) {
    const owed = this.owed.get(scene);
    if (!owed || owed.renderer !== renderer) return;
    this.owed.delete(scene);
    for (const s of owed.shadows) {
      try {
        s.needsUpdate = true;
      } catch {
        // read-only: left as it is
      }
    }
    if (owed.map) (renderer.shadowMap as { needsUpdate?: boolean }).needsUpdate = true;
  }

  /** Not counted for the shadow pass for a while: 60 renders, then 120, then for the rest of the run. */
  private skipShadow(x: object) {
    const c = this.c, n = (c.shadowTries.get(x) ?? 0) + 1;
    c.shadowTries.set(x, n);
    c.shadowSkip.set(x, n >= 3 ? Infinity : this.renders + SHADOW_RETRY * n);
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
        this.hiddenObjs[j].layers = this.hiddenLayers[j];
      } catch {
        // made read-only meanwhile
      }
    }
    this.hiddenObjs.length = 0;
    this.hiddenLayers.length = 0;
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
    this.shadowNew.clear();
    this.frustaDone = false;
    this.shadowScene = null;
    this.shadowCamera = null;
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
 * apart). The camera sees only a layer no object of the scene is on, and that object and the lights are put on it (no
 * walk through the scene each frame; without a free layer, or with an `ArrayCamera`, every other object is hidden by its
 * layers instead), so three neither compiles nor uploads anything else (but what three draws on its own: a transparent
 * double-sided material is two programs, shadows and a background can bring theirs). A shadow drawn only on request is
 * asked for again after each warm-up frame. Materials out of view are skipped: drawing them would compile nothing. Objects added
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
  // per material and kind, an object of it in view in the scene as it is now: looked through at most once a frame,
  // when an object picked was removed meanwhile
  let stand: Map<THREE.Material, Map<number, Item>> | null = null;
  const another = (m: THREE.Material, key: number): Item | null => {
    if (!stand) {
      const index = (stand = new Map());
      view.set(renderer, scene, camera);
      try {
        scene.traverseVisible((o) => {
          if (!view.admit(o as Item)) return;
          eachMaterial(o as Item, (x, mat) => {
            const own = view.own(mat);
            // (one of its kinds may have its program by now: the others still need theirs)
            if (!own || !kinds.has(own)) return;
            let byKey = index.get(own);
            if (!byKey) index.set(own, (byKey = new Map()));
            const k = objectKey(x, own as Mat);
            if (!byKey.has(k) && view.visible(x)) byKey.set(k, x);
          });
        });
      } finally {
        view.release();
      }
    }
    return stand.get(m)?.get(key) ?? null;
  };
  // still in the scene: a removed group takes its children out without clearing their `parent` (the scene given may
  // itself hang under something)
  const inScene = (o: THREE.Object3D) => {
    let x: THREE.Object3D | null = o;
    while (x && x !== scene) x = x.parent;
    return x === scene;
  };
  // the layers in use and the lights the camera sees, once: each warm-up frame the camera sees only a layer no object
  // is on, and the object whose turn it is and those lights are put on it (no walk through the scene each frame)
  let used = 0;
  const lights: THREE.Object3D[] = [];
  scene.traverse((o) => {
    used |= o.layers.mask;
    if (((o as THREE.Light).isLight || (o as Light).isLightProbeGrid) && o.layers.test(camera.layers)) lights.push(o);
  });
  let free = -1;
  if (!(camera as THREE.ArrayCamera).isArrayCamera) for (let b = 31; b > 0 && free < 0; b--) if ((used & (1 << b)) === 0) free = b;
  view.set(renderer, scene, camera);
  scene.traverseVisible((o) => {
    if (view.admit(o as Item)) eachMaterial(o as Item, look);
  });
  view.release();
  const programs = () => (renderer.info as unknown as { programs: unknown[] | null }).programs?.length ?? 0;
  // what one frame changed, put back after it whatever happens: each layers object once (objects may share one)
  const masks = new Map<THREE.Layers, number>();
  const setMask = (l: THREE.Layers, mask: number) => {
    const was = l.mask;
    try {
      l.mask = mask;
      if (!masks.has(l)) masks.set(l, was);
    } catch {
      // frozen: left as it is
    }
  };
  const hidden: THREE.Material[] = [];
  let shown: Item | null = null;
  // shadows drawn on request only: a warm-up frame draws them with one object, so they are asked for again
  const owed: { needsUpdate: boolean }[] = [];
  const owe = (x: THREE.Object3D) => {
    const s = (x as THREE.Light & { shadow?: THREE.LightShadow }).shadow;
    if ((x as THREE.Light).isLight && s && s.needsUpdate === true && !owed.includes(s)) owed.push(s);
  };
  const hideOthers = (x: THREE.Object3D) => {
    owe(x);
    const l = x.layers;
    if (x === shown || !drawable(x as Item) || l === shown!.layers || masks.has(l)) return;
    setMask(l, 0);
  };
  const showOnly = (o: Item) => {
    const bit = 1 << free;
    setMask(camera.layers, bit);
    setMask(o.layers, o.layers.mask | bit);
    for (const l of lights) {
      owe(l);
      setMask(l.layers, l.layers.mask | bit);
      // r187 and later cull the shadow pass with the shadow camera's own layers
      const cam = (l as THREE.Light & { shadow?: THREE.LightShadow }).shadow?.camera;
      if (cam) setMask(cam.layers, bit);
    }
    // objects added since warming began may be on that layer too (`layers.enableAll()`): taken off it for the frame
    for (let i = 0; i < added.length; i++) {
      const a = added[i];
      if (inScene(a)) a.traverse(offLayer);
    }
  };
  const offLayer = (x: THREE.Object3D) => {
    const l = x.layers, bit = 1 << free;
    if ((l.mask & bit) === 0 || x === shown || l === shown!.layers || lights.includes(x)) return;
    setMask(l, l.mask & ~bit);
  };
  const added: THREE.Object3D[] = [];
  const stopAdds = free >= 0 ? recordAdds(added) : null;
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
  try {
    for (let k = 0, frame = 0; k < turns.length && frame < maxFrames; k++) {
      if (options.cancelled?.()) break;
      const { m, key } = turns[k];
      let o: Item | null = turns[k].o;
      // gone from the scene meanwhile: another object of it, if there is one
      if (o !== scene && !inScene(o)) o = another(m, key);
      if (!o) continue;
      frame++;
      turn = m;
      shown = o;
      preRender(renderer, scene);
      const map = renderer.shadowMap as { needsUpdate?: boolean };
      const mapOwed = map.needsUpdate === true;
      let failed = false;
      try {
        if (o.material) eachMaterial(o, other);
        // only the object on a layer of its own; without a free layer, every other object of the scene as it is now
        // (objects added meanwhile are hidden too), hidden ones included: an LOD shows another level during the render
        if (free >= 0) showOnly(o);
        else scene.traverse(hideOthers);
        const before = programs();
        renderer.render(scene, camera);
        compiled += Math.max(0, programs() - before);
      } catch {
        failed = true;
      } finally {
        for (const s of owed) {
          try {
            s.needsUpdate = true;
          } catch {
            // read-only
          }
        }
        owed.length = 0;
        if (mapOwed) map.needsUpdate = true;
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
        stand = null;
      }
      if (failed) break;
      await nextFrame();
    }
  } finally {
    stopAdds?.();
  }
  return compiled;
}

type AddFn = (this: THREE.Object3D, ...objects: THREE.Object3D[]) => THREE.Object3D;
/** One spy on `Object3D.prototype.add` while anything warms, shared by the warm-ups running. */
let addTap: { subs: Set<THREE.Object3D[]>; orig: AddFn; spy: AddFn } | null = null;
/**
 * Records, until the returned function is called, every object `add` is given (anywhere: the caller checks where).
 * Does nothing if the prototype cannot be patched.
 */
function recordAdds(out: THREE.Object3D[]): () => void {
  const proto = THREE.Object3D.prototype as unknown as { add: AddFn };
  if (!addTap) {
    const orig = proto.add, subs = new Set<THREE.Object3D[]>();
    const spy: AddFn = function (this: THREE.Object3D, ...objects: THREE.Object3D[]) {
      const r = orig.apply(this, objects);
      for (const s of subs) for (let i = 0; i < objects.length; i++) s.push(objects[i]);
      return r;
    };
    try {
      proto.add = spy;
    } catch {
      return () => {};
    }
    if (proto.add !== spy) return () => {};
    addTap = { subs, orig, spy };
  }
  const t = addTap;
  t.subs.add(out);
  return () => {
    t.subs.delete(out);
    if (t.subs.size || addTap !== t) return;
    addTap = null;
    // put back only if nothing replaced it since (else the spy stays in the chain, passing straight through)
    if (proto.add === t.spy) proto.add = t.orig;
  };
}
