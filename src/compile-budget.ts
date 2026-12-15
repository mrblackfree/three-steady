import * as THREE from 'three';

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
 * While it is running, a frame may draw only `perFrame` materials that have no program yet, picked among those on an
 * object in the camera's view. The others are hidden for that frame (`material.visible = false`, which three reads per
 * draw and which changes no program) and get their turn in the next frames, also those out of view: when the camera
 * turns to them, they still come in `perFrame` at a time. Hidden materials are made visible again right after the
 * frame. (So an object out of view whose material has no program yet casts no shadow until it comes into view or the
 * budget stops.) The budget looks at objects the way three is about to draw them: world matrices of this frame, LOD
 * levels picked for this camera, an array material through its geometry's groups. A material that had its turn in view
 * and still got no program (three did not draw it after all) waits behind the others from then on, so it can never
 * hold them up. With an `ArrayCamera` or in WebXR every material counts as in view.
 *
 * What it does not spread: a program three needs for a material that already has one (the same material on a skinned
 * or instanced mesh for the first time, or every lit material when the number of lights changes), the scene's
 * `overrideMaterial`, and geometry uploads (three uploads an object's buffers before it reads `material.visible`).
 *
 * Run it only around moments that bring many new materials at once (entering a level, a big spawn); the scene fills in
 * over a few frames, which is usually hidden behind a fade or a loading cover anyway.
 */

export interface CompileBudgetOptions {
  /** New programs allowed per frame. Default 2. */
  perFrame?: number;
  /** A frame that took longer than this (ms) since the previous one gets only one new program. Default 160. */
  slowFrameMs?: number;
}

type Props = { get(o: object): { currentProgram?: unknown } };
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
 * What a frame is about to draw, the way three will see it: the camera's frustum and layers, world matrices of this
 * frame, LOD levels for this camera, array materials through their geometry's groups, the override material.
 */
class View {
  readonly frustum = new THREE.Frustum();
  private readonly viewProjection = new THREE.Matrix4();
  camera: THREE.Camera | null = null;
  /** ArrayCamera or WebXR: every object counts as in view (three culls per sub-camera, with layers of its own). */
  loose = false;
  /** The scene updates world matrices in render(): candidates are brought up to date before they are tested. */
  matrices = false;
  override: THREE.Material | null = null;

  set(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera) {
    this.camera = camera;
    this.matrices = scene.matrixWorldAutoUpdate === true;
    const sc = scene as THREE.Scene;
    this.override = sc.isScene ? sc.overrideMaterial : null;
    const xr = renderer.xr as { enabled?: boolean; isPresenting?: boolean } | undefined;
    this.loose = (camera as THREE.ArrayCamera).isArrayCamera === true || (xr?.enabled === true && xr.isPresenting === true);
    if (this.loose) return;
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
    return this.loose || o.layers.test(this.camera!.layers);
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

/** Spreads shader compiles over frames. See the notes at the top of this file. */
export class CompileBudget {
  private on = false;
  private ending = false;
  /** Hidden for this frame. */
  private kept: THREE.Material[] = [];
  /** Given a turn this frame. */
  private granted: THREE.Material[] = [];
  /** Turns a material had in view without getting a program: it waits behind the others. Cleared when the budget ends. */
  private tries = new WeakMap<THREE.Material, number>();
  private readonly later: THREE.Material[] = [];
  private waitingN = 0;
  private last = 0;
  private readonly perFrame: number;
  private readonly slowFrameMs: number;
  /** This frame: materials already looked at, and those with no program yet → whether one of their objects is in view. */
  private readonly seen = new Set<THREE.Material>();
  private readonly fresh = new Map<THREE.Material, boolean>();
  private readonly view = new View();
  private props: Props | null = null;
  private readonly look = (o: Item, mat: THREE.Material | undefined) => {
    const m = this.view.own(mat);
    if (!m) return;
    if (this.seen.has(m)) {
      // a material waiting so far only out of view: this object may bring it into view
      if (this.fresh.get(m) === false && this.view.visible(o)) this.fresh.set(m, true);
      return;
    }
    this.seen.add(m);
    if (!hasProgram(this.props!, m)) this.fresh.set(m, this.view.visible(o));
  };
  private readonly visit = (o: THREE.Object3D) => {
    if (this.view.admit(o as Item)) eachMaterial(o as Item, this.look);
  };

  constructor(options: CompileBudgetOptions = {}) {
    this.perFrame = Math.max(1, options.perFrame ?? 2);
    this.slowFrameMs = options.slowFrameMs ?? 160;
  }

  /** Starts limiting compiles (for example when a level starts loading). */
  start(): void {
    this.on = true;
    this.ending = false;
  }

  /** Stops limiting once every waiting material in view has had its turn (never all the rest in one frame). */
  stop(): void {
    if (this.on) this.ending = true;
  }

  /** True while the budget is limiting compiles. */
  get active(): boolean {
    return this.on;
  }

  /** Materials in view still waiting for a frame (0 when none, or when not running). */
  get waiting(): number {
    return this.on ? this.waitingN : 0;
  }

  /** Call right before `renderer.render(scene, camera)`. */
  before(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera): void {
    if (!this.on) return;
    this.settle();
    const t = performance.now();
    const slow = this.last > 0 && t - this.last > this.slowFrameMs;
    this.last = t;
    let budget = slow ? 1 : this.perFrame;
    this.props = renderer.properties as unknown as Props;
    let waiting = 0;
    try {
      // Only materials of objects in view get a turn: one out of view would take a turn and compile nothing.
      this.view.set(renderer, scene, camera);
      scene.traverseVisible(this.visit);
      for (const [m, inView] of this.fresh) {
        if (inView && (this.tries.get(m) ?? 0) > 0) {
          // had its turn and was not drawn: after the others
          this.later.push(m);
          continue;
        }
        if (inView && budget > 0) {
          budget--;
          this.granted.push(m);
          continue;
        }
        // out of view or past the budget: hidden for this frame (out of view costs nothing, and if it comes into view
        // during the frame after all, it still waits for a turn)
        m.visible = false;
        this.kept.push(m);
        if (inView) waiting++;
      }
      for (const m of this.later) {
        if (budget > 0) {
          budget--;
          this.granted.push(m);
        } else {
          m.visible = false;
          this.kept.push(m);
        }
      }
    } catch {
      this.restore();
      this.granted.length = 0;
      waiting = 0;
    }
    this.later.length = 0;
    this.seen.clear();
    this.fresh.clear();
    this.waitingN = waiting;
    if (this.ending && !waiting) {
      this.on = false;
      this.ending = false;
      this.last = 0;
      this.tries = new WeakMap();
    }
  }

  /** Call right after `renderer.render(...)`: materials held back are visible again for whoever draws next. */
  after(): void {
    this.settle();
  }

  /** Notes which turns compiled nothing and makes the hidden materials visible again. */
  private settle() {
    if (this.granted.length) {
      for (const m of this.granted) {
        if (!hasProgram(this.props!, m)) this.tries.set(m, (this.tries.get(m) ?? 0) + 1);
      }
      this.granted.length = 0;
    }
    if (this.kept.length) this.restore();
  }

  private restore() {
    for (const m of this.kept) m.visible = true;
    this.kept.length = 0;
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
