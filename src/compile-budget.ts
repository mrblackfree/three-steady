import type * as THREE from 'three';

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
 * While it is running, a frame may draw only `perFrame` materials that have no program yet. The others are hidden for
 * that frame (`material.visible = false`, which three reads per draw and which changes no program) and get their turn
 * in the next frames. A material that got its turn and still has no program was not in view; it keeps its turn and
 * costs nothing again. Hidden materials are made visible again right after the frame.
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

function drawable(o: THREE.Object3D): boolean {
  const x = o as THREE.Mesh & { isPoints?: boolean; isLine?: boolean; isSprite?: boolean };
  return !!(x.isMesh || x.isPoints || x.isLine || x.isSprite);
}

/** Spreads shader compiles over frames. See the notes at the top of this file. */
export class CompileBudget {
  private on = false;
  private ending = false;
  private kept: THREE.Material[] = [];
  private given = new WeakSet<THREE.Material>();
  private waitingN = 0;
  private last = 0;
  private readonly perFrame: number;
  private readonly slowFrameMs: number;
  private readonly seen = new Set<THREE.Material>();

  constructor(options: CompileBudgetOptions = {}) {
    this.perFrame = Math.max(1, options.perFrame ?? 2);
    this.slowFrameMs = options.slowFrameMs ?? 160;
  }

  /** Starts limiting compiles (for example when a level starts loading). */
  start(): void {
    this.on = true;
    this.ending = false;
  }

  /** Stops limiting once every waiting material has had its turn (never all the rest in one frame). */
  stop(): void {
    if (this.on) this.ending = true;
  }

  /** True while the budget is limiting compiles. */
  get active(): boolean {
    return this.on;
  }

  /** Materials still waiting for a frame (0 when none, or when not running). */
  get waiting(): number {
    return this.on ? this.waitingN : 0;
  }

  /** Call right before `renderer.render(scene, camera)`. */
  before(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera): void {
    if (!this.on) return;
    this.restore();
    const t = performance.now();
    const slow = this.last > 0 && t - this.last > this.slowFrameMs;
    this.last = t;
    let budget = slow ? 1 : this.perFrame;
    const props = renderer.properties as unknown as Props;
    const seen = this.seen;
    seen.clear();
    let waiting = 0;
    try {
      scene.traverseVisible((o) => {
        const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
        if (!mat || !drawable(o) || !o.layers.test(camera.layers)) return;
        for (const m of Array.isArray(mat) ? mat : [mat]) {
          if (!m || !m.visible || seen.has(m)) continue;
          seen.add(m);
          if (hasProgram(props, m) || this.given.has(m)) continue;
          if (budget > 0) {
            budget--;
            this.given.add(m);
          } else {
            m.visible = false;
            this.kept.push(m);
            waiting++;
          }
        }
      });
    } catch {
      this.restore();
      waiting = 0;
    }
    this.waitingN = waiting;
    seen.clear();
    if (this.ending && !waiting) {
      this.on = false;
      this.ending = false;
      this.given = new WeakSet();
      this.last = 0;
    }
  }

  /** Call right after `renderer.render(...)`: materials held back are visible again for whoever draws next. */
  after(): void {
    if (this.kept.length) this.restore();
  }

  private restore() {
    for (const m of this.kept) m.visible = true;
    this.kept = [];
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
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    // a hidden page gets no animation frames
    setTimeout(resolve, 250);
  });

/**
 * Compiles a scene's programs one per frame by drawing it with all but one new material hidden, until every visible
 * material has a program, so that the scene's real first draw compiles nothing. Meant for a scene a second renderer
 * is about to show (a portrait, a minimap, a preview): this draws into that renderer's canvas.
 * Resolves with the number of programs compiled.
 */
export async function warmScene(renderer: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera, options: WarmSceneOptions = {}): Promise<number> {
  const props = renderer.properties as unknown as Props;
  const tried = new Set<THREE.Material>();
  const maxFrames = options.maxFrames ?? 120;
  let compiled = 0;
  for (let frame = 0; frame < maxFrames; frame++) {
    if (options.cancelled?.()) break;
    const fresh: THREE.Material[] = [];
    scene.traverseVisible((o) => {
      const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!mat) return;
      for (const m of Array.isArray(mat) ? mat : [mat]) if (m && m.visible && !tried.has(m) && !fresh.includes(m) && !hasProgram(props, m)) fresh.push(m);
    });
    if (!fresh.length) break;
    tried.add(fresh[0]);
    const hide = fresh.slice(1);
    for (const m of hide) m.visible = false;
    try {
      renderer.render(scene, camera);
    } catch {
      break;
    } finally {
      for (const m of hide) m.visible = true;
    }
    if (hasProgram(props, fresh[0])) compiled++;
    await nextFrame();
  }
  return compiled;
}
