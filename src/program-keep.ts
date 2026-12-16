import * as THREE from 'three';
import { listenerOnAll, recordDisposeListeners } from './internal.js';

/**
 * Why this exists
 * ---------------
 * three.js deletes a shader program when the last material using it is disposed, and the next material with the same
 * shader links it again: on the main thread, inside the frame that first draws it. Games make and dispose materials
 * all the time (hit flashes, skill effects, gibs, short-lived monsters), so the same programs are linked over and over.
 * In the game this was taken from, a raid linked 186–249 programs every 40 seconds, each link a 5–560 ms frame on a
 * desktop (ANGLE/Direct3D 11) and longer on phones. Warming shaders up ahead of time did not help, because the warm
 * programs died with the warm-up materials.
 *
 * What the keeper does
 * --------------------
 * Every program the renderer makes gets one extra holder: a bare `Material` that the renderer's own bookkeeping lists
 * as using it, and that carries the renderer's own dispose handler. A program therefore outlives its materials, and
 * the next material with that shader picks it up as it is. Programs that no material uses are let go, oldest first,
 * past `maxIdle` or after `idleMs`, by disposing their holder, so three.js releases them through its normal path and
 * none of its internal maps is edited by hand.
 *
 * `ShaderMaterial` needs one more step: three.js finds its program by ids of the shader *text*, and forgets a text's
 * id when the last material with that text is disposed. The next material then gets a new id, a new cache key and a
 * new program. With `keepShaderSources`, a drawn material of each shader text is kept alive when disposed (its
 * `dispose()` is skipped), so the ids, and therefore the programs, stay findable. At most `maxShaderSources` texts are
 * kept: a new one makes room by disposing the text disposed longest ago. A text no material has been disposed with for
 * `idleMs` is disposed for real too (a kept material still holds its uniforms, textures included), and its program then
 * becomes an ordinary idle program.
 *
 * When a program is let go, three deletes it and walks its whole vertex-array table for it (every geometry and object it
 * drew), so many at once make a hitch: idle programs are let go one at a time, oldest first, at most one per frame (one
 * task: all the renders of one `requestAnimationFrame` callback; a game making new programs faster than that keeps more
 * than `maxIdle` for a while), and only `releaseIdle()` (meant
 * for behind a loading cover) lets go of all of them in one go. A program counts as idle from the moment its last
 * material lets go of it; the idle ones are kept in that order, so finding the oldest costs nothing.
 *
 * The renderer's dispose handler is learned from the first material three compiles after the keeper starts, so the
 * keeper makes no program of its own. Programs linked before that are held from then on.
 *
 * This relies on three.js internals (`renderer.info.programs`, `renderer.properties`, program `usedTimes`). They have
 * been stable for many releases; if they are missing the keeper turns itself off (`stats().on === false`).
 */

export interface ProgramKeepOptions {
  /** Idle programs (used by no material) kept at most. Default 96. */
  maxIdle?: number;
  /** An idle program unused this long is let go, in ms; so is a kept ShaderMaterial (see `keepShaderSources`). Default 10 minutes. */
  idleMs?: number;
  /** How often idle programs and kept shader texts are checked against `idleMs`, in ms. Default 2000. */
  sweepMs?: number;
  /** Keep `ShaderMaterial` shader ids alive across dispose (see the notes above). Default true. */
  keepShaderSources?: boolean;
  /** Shader texts kept at most by `keepShaderSources`; past it, the text disposed longest ago is let go. Default 64. */
  maxShaderSources?: number;
}

export interface ProgramKeepStats {
  /** False when the renderer did not expose what the keeper needs, or after `dispose()`. */
  on: boolean;
  /** Programs held (in use or idle). */
  held: number;
  /** Held programs no material uses at the moment. */
  idle: number;
  /** Programs linked since the keeper was installed. */
  made: number;
  /** Idle programs let go since the keeper was installed. */
  freed: number;
}

interface Prog {
  usedTimes: number;
  cacheKey: string;
}
interface Hold {
  holder: THREE.Material;
  /** performance.now() since when only the holder is left; 0 while a material uses the program. */
  idle: number;
}
interface Props {
  has?(o: object): boolean;
  get(o: object): Record<string, unknown>;
}
type Listener = (e: unknown) => void;

const propsOf = (r: THREE.WebGLRenderer) => (r as unknown as { properties: Props }).properties;
const programsOf = (r: THREE.WebGLRenderer) => (r.info as unknown as { programs: Prog[] | null }).programs;

/* ---- ShaderMaterial source ids (shared by every keeper, installed once) ---- */

interface Kept {
  material: THREE.ShaderMaterial;
  /** The renderer whose shader ids this entry holds. */
  renderer: THREE.WebGLRenderer;
  /** performance.now() when a material with this shader text was last disposed. */
  at: number;
}
interface SourceKeep {
  /** The renderers of the keepers using it (once per keeper). Their `properties` are read when needed: three makes new ones after a lost context. */
  renderers: THREE.WebGLRenderer[];
  max: number;
  /** Per renderer and shader text, one material that renderer drew, the text disposed longest ago first. */
  kept: Map<string, Kept>;
  /** Entries per kept material (one drawn by two renderers holds the text for both). */
  refs: Map<THREE.ShaderMaterial, number>;
  dispose: THREE.ShaderMaterial['dispose'];
  wrapper: THREE.ShaderMaterial['dispose'];
}
let sourceKeep: SourceKeep | null = null;

const sourceKey = (m: THREE.ShaderMaterial) => m.vertexShader + '\n/*three-steady*/\n' + m.fragmentShader;
const rendererIds = new WeakMap<THREE.WebGLRenderer, number>();
let lastRendererId = 0;
function rendererId(r: THREE.WebGLRenderer): number {
  let id = rendererIds.get(r);
  if (id === undefined) rendererIds.set(r, (id = ++lastRendererId));
  return id;
}

/** True when `r` has a program for `m` (drew it, in its current context). */
function drawnBy(r: THREE.WebGLRenderer, m: THREE.ShaderMaterial): boolean {
  const props = propsOf(r);
  return props.has!(m) && !!props.get(m).currentProgram;
}

/** Drops the entry for `key`; a material no entry needs any more is disposed for real, and its program is then an ordinary idle program. */
function letGo(s: SourceKeep, key: string) {
  const k = s.kept.get(key);
  if (!k) return;
  s.kept.delete(key);
  const n = (s.refs.get(k.material) ?? 1) - 1;
  if (n > 0) {
    s.refs.set(k.material, n);
    return;
  }
  s.refs.delete(k.material);
  delete k.material.userData.threeSteadyKept;
  s.dispose.call(k.material);
}

function keepShaderSources(r: THREE.WebGLRenderer, max: number): boolean {
  if (typeof propsOf(r)?.has !== 'function') return false;
  if (sourceKeep) {
    sourceKeep.renderers.push(r);
    return true;
  }
  const P = THREE.ShaderMaterial.prototype;
  const s: SourceKeep = { renderers: [r], max, kept: new Map(), refs: new Map(), dispose: P.dispose, wrapper: P.dispose };
  sourceKeep = s;
  s.wrapper = P.dispose = function (this: THREE.ShaderMaterial) {
    // released, but something wrapped dispose after us: pass straight through
    if (sourceKeep !== s) return s.dispose.call(this);
    // a kept material drawn again and disposed again stays kept
    let keep = s.refs.has(this);
    let text: string | null = null;
    const now = performance.now();
    for (const r of s.renderers) {
      if (!drawnBy(r, this)) continue;
      text ??= sourceKey(this);
      const key = rendererId(r) + '\n' + text;
      const k = s.kept.get(key);
      if (k) {
        // the text is in use again on r: it moves to the back of the line
        s.kept.delete(key);
        k.at = now;
        s.kept.set(key, k);
        if (k.material === this || drawnBy(r, k.material)) continue;
        // kept before r lost its context, so it holds nothing there any more: this one takes over
        letGo(s, key);
      }
      if (s.max <= 0) continue;
      // room for it: the text disposed longest ago goes
      while (s.kept.size >= s.max) letGo(s, s.kept.keys().next().value!);
      s.kept.set(key, { material: this, renderer: r, at: now });
      s.refs.set(this, (s.refs.get(this) ?? 0) + 1);
      keep = true;
    }
    if (keep) {
      this.userData.threeSteadyKept = true;
      return;
    }
    s.dispose.call(this);
  };
  return true;
}

/**
 * Lets go of the kept materials whose shader text no material has been disposed with for `idleMs`; with `only`, of
 * that renderer's entries only.
 */
function trimShaderSources(now: number, idleMs: number, only?: THREE.WebGLRenderer) {
  const s = sourceKeep;
  if (!s) return;
  for (const [key, k] of s.kept) {
    if (now - k.at < idleMs) break;
    if (!only || k.renderer === only) letGo(s, key);
  }
}

function releaseShaderSources(r: THREE.WebGLRenderer) {
  const s = sourceKeep;
  if (!s) return;
  const i = s.renderers.indexOf(r);
  if (i >= 0) s.renderers.splice(i, 1);
  // the renderer's own entries go with its last keeper
  if (!s.renderers.includes(r)) trimShaderSources(0, -Infinity, r);
  if (s.renderers.length) return;
  for (const key of [...s.kept.keys()]) letGo(s, key);
  const P = THREE.ShaderMaterial.prototype;
  // put back only if nothing wrapped it since; otherwise ours stays in the chain and passes straight through
  if (P.dispose === s.wrapper) P.dispose = s.dispose;
  sourceKeep = null;
}

/* ---- the keeper ---- */

type Render = THREE.WebGLRenderer['render'];
type Compile = THREE.WebGLRenderer['compile'];

/** Keeps shader programs linked after their materials are disposed. See the notes at the top of this file. */
export class ProgramKeeper {
  private holds = new Map<Prog, Hold>();
  /** The held programs no material uses, in the order they became idle (oldest first). */
  private readonly idle = new Map<Prog, Hold>();
  /** The oldest idle program was past idleMs at the last sweep: they are let go, one per frame, until none is. */
  private expiring = false;
  /** A program was let go in this task (one frame: its renders and compiles let go of one at most). */
  private releasedNow = false;
  private readonly taskEnded = () => {
    this.releasedNow = false;
  };
  /** The `info.programs` array the holds belong to: a new array means a new context and a new program cache. */
  private list: Prog[] | null = null;
  private n = -1;
  private tail: Prog | undefined;
  private release: Listener | null = null;
  private sweptAt = 0;
  /** Programs there before the keeper (not counted as made); dropped at the first hold. */
  private atStart: Set<Prog> | null;
  private made = 0;
  private freed = 0;
  private on = false;
  private sources = false;
  private render?: Render;
  private compile?: Compile;
  private wrappedRender?: Render;
  private wrappedCompile?: Compile;
  private readonly maxIdle: number;
  private readonly idleMs: number;
  private readonly sweepMs: number;

  constructor(private readonly renderer: THREE.WebGLRenderer, options: ProgramKeepOptions = {}) {
    this.maxIdle = options.maxIdle ?? 96;
    this.idleMs = options.idleMs ?? 10 * 60_000;
    this.sweepMs = options.sweepMs ?? 2000;
    const list = programsOf(renderer);
    this.atStart = new Set(list ?? []);
    if (!Array.isArray(list) || typeof propsOf(renderer)?.get !== 'function') return;
    this.on = true;
    if (options.keepShaderSources !== false) this.sources = keepShaderSources(renderer, options.maxShaderSources ?? 64);
    // Every draw and compile with this renderer, whoever calls it (post-processing passes, warm-ups): a program made
    // there is held before anything can dispose its material.
    const render = (this.render = renderer.render), compile = (this.compile = renderer.compile);
    const self = this;
    // (fixed parameters rather than ...rest: no array per call)
    this.wrappedRender = function (this: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera) {
      if (self.release || !self.on) render.call(this, scene, camera);
      else self.learning(() => render.call(this, scene, camera));
      self.tick();
    } as Render;
    this.wrappedCompile = function (this: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera, targetScene?: THREE.Scene | null) {
      const out = self.release || !self.on ? compile.call(this, scene, camera, targetScene) : self.learning(() => compile.call(this, scene, camera, targetScene));
      self.tick();
      return out;
    } as Compile;
    renderer.render = this.wrappedRender;
    renderer.compile = this.wrappedCompile;
    this.tick();
  }

  /**
   * Runs a draw or compile while watching for the renderer's material-dispose handler: three adds it to a material the
   * moment it first compiles it, together with the material's program map.
   */
  private learning<T>(run: () => T): T {
    const seen: [object, unknown][] = [];
    const props = propsOf(this.renderer);
    const mapOf = (m: object) => (props.has ? (props.has(m) ? props.get(m).programs : undefined) : props.get(m).programs);
    // only materials this renderer has no program map for yet: three adds its handler right before it makes one (another
    // renderer compiling a material this one already has would otherwise pass for it)
    const stop = recordDisposeListeners(THREE.Material.prototype, seen, (m) => !(mapOf(m) instanceof Map));
    try {
      return run();
    } finally {
      stop();
      // the renderer's handler is on every material it gave a program map; the shadow map's own listener (on
      // alpha-tested casters) is not on the depth materials it makes, which got one too
      this.release = listenerOnAll(seen, (m) => mapOf(m) instanceof Map) as Listener | null;
    }
  }

  private hold(p: Prog, props: Props) {
    const holder = new THREE.Material();
    holder.name = 'three-steady:program-keep';
    props.get(holder).programs = new Map([[p.cacheKey, p]]);
    const h: Hold = { holder, idle: 0 };
    // three counts a program's users in usedTimes (++ when a material takes it, -- when one lets go). Watching the
    // count gives the exact moment the program went idle, also when a material took it and let go of it between two
    // looks, which a look now and then would miss (the program would look idle all along and be let go while in use).
    // The idle ones are kept in the order they went idle, so the oldest is always the first.
    let used = p.usedTimes;
    Object.defineProperty(p, 'usedTimes', {
      configurable: true,
      enumerable: true,
      get: () => used,
      set: (v: number) => {
        // (a hold of a lost context's cache, or one let go: nothing more to track)
        if (this.holds.get(p) === h) {
          if (v > used) {
            h.idle = 0;
            this.idle.delete(p);
          } else if (v === 1) {
            h.idle = performance.now();
            this.idle.delete(p);
            this.idle.set(p, h);
          }
        }
        used = v;
      },
    });
    p.usedTimes++;
    holder.addEventListener('dispose', this.release as never);
    this.holds.set(p, h);
  }

  /** Runs after each draw and compile: holds new programs (cheap when there are none) and now and then lets idle ones go. */
  tick(): void {
    if (!this.on || !this.release) return;
    const list = programsOf(this.renderer);
    if (!list) return;
    const n = list.length, tail = list[n - 1];
    if (list !== this.list || n !== this.n || tail !== this.tail) {
      const props = propsOf(this.renderer);
      let from = 0;
      if (list !== this.list) {
        // First call, or a restored context: old holds point into a dead cache, so they are dropped, not disposed.
        const first = this.list === null;
        this.holds.clear();
        this.idle.clear();
        this.expiring = false;
        this.list = list;
        if (first) {
          for (const p of list) {
            this.hold(p, props);
            if (!this.atStart?.has(p)) this.made++;
          }
        }
        this.atStart = null;
      } else if (n > this.n && this.n > 0 && list[this.n - 1] === this.tail) {
        // only new programs at the end (three removes one by moving the last into its place, which moves the tail)
        from = this.n;
      }
      for (let i = from; i < n; i++) {
        const p = list[i];
        if (!this.holds.has(p)) {
          this.hold(p, props);
          this.made++;
        }
      }
      this.n = list.length;
      this.tail = list[this.n - 1];
    }
    const now = performance.now();
    if (now - this.sweptAt >= this.sweepMs) this.sweep(now);
    // one program per frame (task) at most, past maxIdle or idleMs
    if ((this.expiring || this.idle.size > this.maxIdle) && !this.releasedNow) this.releaseOldest(now);
  }

  /** Now and then: kept ShaderMaterials past idleMs are disposed for real (their programs become idle), and idle programs are checked against idleMs. */
  private sweep(now: number) {
    this.sweptAt = now;
    if (this.sources) trimShaderSources(now, this.idleMs);
    this.expiring = false;
    for (const [, h] of this.idle) {
      this.expiring = now - h.idle >= this.idleMs;
      break;
    }
  }

  /** Lets the oldest idle program go if it is past maxIdle or idleMs. */
  private releaseOldest(now: number) {
    for (const [p, h] of this.idle) {
      if (this.idle.size <= this.maxIdle && now - h.idle < this.idleMs) break;
      this.letGo(p, h);
      this.releasedNow = true;
      queueMicrotask(this.taskEnded);
      return;
    }
    this.expiring = false;
  }

  private letGo(p: Prog, h: Hold) {
    this.holds.delete(p);
    this.idle.delete(p);
    // → the renderer's handler → releaseProgram: usedTimes reaches 0, the program leaves the cache and is deleted
    h.holder.dispose();
    this.freed++;
    // the list changed under the cheap check in tick()
    this.n = -1;
  }

  /**
   * Lets every idle program go now (for example when leaving a level for good), and the ShaderMaterials kept by
   * `keepShaderSources` with them. Programs in use stay.
   */
  releaseIdle(): void {
    if (!this.on) return;
    // the kept ShaderMaterials first, so their programs are idle too
    if (this.sources) trimShaderSources(performance.now(), 0, this.renderer);
    for (const [p, h] of [...this.idle]) this.letGo(p, h);
    this.expiring = false;
  }

  stats(): ProgramKeepStats {
    return { on: this.on, held: this.holds.size, idle: this.idle.size, made: this.made, freed: this.freed };
  }

  /** Stops keeping: idle programs are released, the renderer's methods are put back. */
  dispose(): void {
    if (!this.on) return;
    this.on = false;
    const r = this.renderer;
    if (r.render === this.wrappedRender) r.render = this.render!;
    if (r.compile === this.wrappedCompile) r.compile = this.compile!;
    // usedTimes becomes a plain property again
    for (const p of this.holds.keys()) Object.defineProperty(p, 'usedTimes', { value: p.usedTimes, writable: true, configurable: true, enumerable: true });
    // only holders of the current cache: older ones belong to a lost context
    const holds = [...this.holds.values()];
    this.holds.clear();
    this.idle.clear();
    if (this.list === programsOf(r)) for (const h of holds) h.holder.dispose();
    if (this.sources) releaseShaderSources(r);
    this.sources = false;
  }
}

/** Starts a {@link ProgramKeeper} on `renderer`. Call it once, right after creating the renderer. */
export function keepPrograms(renderer: THREE.WebGLRenderer, options?: ProgramKeepOptions): ProgramKeeper {
  return new ProgramKeeper(renderer, options);
}
