import * as THREE from 'three';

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
 * This relies on three.js internals (`renderer.info.programs`, `renderer.properties`, program `usedTimes`). They have
 * been stable for many releases; if they are missing the keeper turns itself off (`stats().on === false`).
 */

export interface ProgramKeepOptions {
  /** Idle programs (used by no material) kept at most. Default 96. */
  maxIdle?: number;
  /** An idle program unused this long is let go, in ms; so is a kept ShaderMaterial (see `keepShaderSources`). Default 10 minutes. */
  idleMs?: number;
  /** How often idle programs are looked at, in ms. Default 2000. */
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
  /** performance.now() when a material with this shader text was last disposed. */
  at: number;
}
interface SourceKeep {
  props: Props;
  max: number;
  /** One material per shader text, the text disposed longest ago first. */
  kept: Map<string, Kept>;
  dispose: THREE.ShaderMaterial['dispose'];
  users: number;
}
let sourceKeep: SourceKeep | null = null;

const sourceKey = (m: THREE.ShaderMaterial) => m.vertexShader + '\n/*three-steady*/\n' + m.fragmentShader;

/** Really disposes the material kept for `key`; its program is then an ordinary idle program. */
function letGo(s: SourceKeep, key: string) {
  const k = s.kept.get(key);
  if (!k) return;
  s.kept.delete(key);
  delete k.material.userData.threeSteadyKept;
  s.dispose.call(k.material);
}

function keepShaderSources(r: THREE.WebGLRenderer, max: number) {
  if (sourceKeep) {
    sourceKeep.users++;
    return;
  }
  const props = propsOf(r);
  if (typeof props?.has !== 'function') return;
  const P = THREE.ShaderMaterial.prototype;
  const s: SourceKeep = { props, max, kept: new Map(), dispose: P.dispose, users: 1 };
  sourceKeep = s;
  P.dispose = function (this: THREE.ShaderMaterial) {
    const key = sourceKey(this);
    const k = s.kept.get(key);
    if (k) {
      // the text is in use again: it moves to the back of the line
      s.kept.delete(key);
      k.at = performance.now();
      s.kept.set(key, k);
      // the kept material itself, drawn again and disposed again, stays kept
      if (k.material === this) return;
    } else if (s.max > 0 && s.props.has!(this) && s.props.get(this).currentProgram) {
      // room for it: the text disposed longest ago goes
      while (s.kept.size >= s.max) letGo(s, s.kept.keys().next().value!);
      s.kept.set(key, { material: this, at: performance.now() });
      this.userData.threeSteadyKept = true;
      return;
    }
    s.dispose.call(this);
  };
}

/** Lets go of the kept materials whose shader text no material has been disposed with for `idleMs`. */
function trimShaderSources(now: number, idleMs: number) {
  const s = sourceKeep;
  if (!s) return;
  for (const [key, k] of s.kept) {
    if (now - k.at < idleMs) break;
    letGo(s, key);
  }
}

function releaseShaderSources() {
  const s = sourceKeep;
  if (!s || --s.users > 0) return;
  THREE.ShaderMaterial.prototype.dispose = s.dispose;
  for (const key of [...s.kept.keys()]) letGo(s, key);
  sourceKeep = null;
}

/* ---- the keeper ---- */

type Render = THREE.WebGLRenderer['render'];
type Compile = THREE.WebGLRenderer['compile'];

/** Keeps shader programs linked after their materials are disposed. See the notes at the top of this file. */
export class ProgramKeeper {
  private holds = new Map<Prog, Hold>();
  /** The `info.programs` array the holds belong to: a new array means a new context and a new program cache. */
  private list: Prog[] | null = null;
  private n = -1;
  private tail: Prog | undefined;
  private release: Listener | null = null;
  private sweptAt = 0;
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
    this.release = this.grabDisposeHandler();
    if (!this.release || !Array.isArray(programsOf(renderer))) return;
    this.on = true;
    if (options.keepShaderSources !== false) {
      keepShaderSources(renderer, options.maxShaderSources ?? 64);
      this.sources = true;
    }
    // Every draw and compile with this renderer, whoever calls it (post-processing passes, warm-ups): a program made
    // there is held before anything can dispose its material.
    const render = (this.render = renderer.render), compile = (this.compile = renderer.compile);
    const self = this;
    this.wrappedRender = function (this: THREE.WebGLRenderer, ...a: Parameters<Render>) {
      render.apply(this, a);
      self.tick();
    } as Render;
    this.wrappedCompile = function (this: THREE.WebGLRenderer, ...a: Parameters<Compile>) {
      const out = compile.apply(this, a);
      self.tick();
      return out;
    } as Compile;
    renderer.render = this.wrappedRender;
    renderer.compile = this.wrappedCompile;
    this.tick();
  }

  /** The renderer's own material-dispose handler, as a material it has compiled receives it. */
  private grabDisposeHandler(): Listener | null {
    const m = new THREE.MeshBasicMaterial(), geo = new THREE.BufferGeometry();
    let fn: Listener | null = null;
    const add = m.addEventListener;
    m.addEventListener = function (this: THREE.MeshBasicMaterial, type: string, l: Listener) {
      if (type === 'dispose') fn = l;
      return add.call(this, type as never, l as never);
    } as typeof m.addEventListener;
    try {
      this.renderer.compile(new THREE.Mesh(geo, m), new THREE.PerspectiveCamera());
    } catch {
      fn = null;
    }
    m.dispose();
    geo.dispose();
    return fn;
  }

  private hold(p: Prog, props: Props) {
    const holder = new THREE.Material();
    holder.name = 'three-steady:program-keep';
    props.get(holder).programs = new Map([[p.cacheKey, p]]);
    p.usedTimes++;
    holder.addEventListener('dispose', this.release as never);
    this.holds.set(p, { holder, idle: 0 });
  }

  /** Runs after each draw and compile: holds new programs (cheap when there are none) and now and then lets idle ones go. */
  tick(): void {
    if (!this.on) return;
    const list = programsOf(this.renderer);
    if (!list) return;
    const n = list.length, tail = list[n - 1];
    if (list !== this.list || n !== this.n || tail !== this.tail) {
      const props = propsOf(this.renderer);
      if (list !== this.list) {
        // First call, or a restored context: old holds point into a dead cache, so they are dropped, not disposed.
        const first = this.list === null;
        this.holds.clear();
        this.list = list;
        if (first) for (const p of list) this.hold(p, props);
      }
      for (let i = 0; i < n; i++) {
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
  }

  private sweep(now: number, all = false) {
    this.sweptAt = now;
    // kept ShaderMaterials past idleMs are disposed for real first, so their programs count as idle below
    if (this.sources) trimShaderSources(now, all ? 0 : this.idleMs);
    let idle: [Prog, Hold][] | null = null;
    for (const e of this.holds) {
      const h = e[1];
      if (e[0].usedTimes > 1) h.idle = 0;
      else {
        if (!h.idle) h.idle = now;
        (idle ??= []).push(e);
      }
    }
    if (!idle) return;
    let over = all ? idle.length : idle.length - this.maxIdle;
    if (over <= 0 && !idle.some((e) => now - e[1].idle >= this.idleMs)) return;
    idle.sort((a, b) => a[1].idle - b[1].idle);
    for (const [p, h] of idle) {
      if (over <= 0 && now - h.idle < this.idleMs) break;
      this.holds.delete(p);
      // → the renderer's handler → releaseProgram: usedTimes reaches 0, the program leaves the cache and is deleted
      h.holder.dispose();
      this.freed++;
      over--;
    }
    // the list changed under the cheap check in tick()
    this.n = -1;
  }

  /**
   * Lets every idle program go now (for example when leaving a level for good), and the ShaderMaterials kept by
   * `keepShaderSources` with them. Programs in use stay.
   */
  releaseIdle(): void {
    if (this.on) this.sweep(performance.now(), true);
  }

  stats(): ProgramKeepStats {
    let idle = 0;
    for (const [p] of this.holds) if (p.usedTimes <= 1) idle++;
    return { on: this.on, held: this.holds.size, idle, made: this.made, freed: this.freed };
  }

  /** Stops keeping: idle programs are released, the renderer's methods are put back. */
  dispose(): void {
    if (!this.on) return;
    this.on = false;
    const r = this.renderer;
    if (r.render === this.wrappedRender) r.render = this.render!;
    if (r.compile === this.wrappedCompile) r.compile = this.compile!;
    // only holders of the current cache: older ones belong to a lost context
    if (this.list === programsOf(r)) for (const h of this.holds.values()) h.holder.dispose();
    this.holds.clear();
    if (this.sources) releaseShaderSources();
    this.sources = false;
  }
}

/** Starts a {@link ProgramKeeper} on `renderer`. Call it once, right after creating the renderer. */
export function keepPrograms(renderer: THREE.WebGLRenderer, options?: ProgramKeepOptions): ProgramKeeper {
  return new ProgramKeeper(renderer, options);
}
