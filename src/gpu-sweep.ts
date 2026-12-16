import * as THREE from 'three';
import { ownListeners, slotsOfMaterial, TEXTURE_SLOTS as SLOTS } from './internal.js';

/**
 * Why this exists
 * ---------------
 * three.js keeps a geometry's buffers and a texture's image on the GPU until something calls `dispose()` on them.
 * Games take levels, monsters and other players out of the scene all the time and rarely dispose everything they
 * held, so GPU memory only grows. In the game this was taken from, every round of town → field → tavern → crypt left
 * about 90 geometries and 390 textures behind, and an iPhone-sized page in a busy town held about 250 MB that nothing
 * drew any more after a minute and a half. iPhones then killed the page.
 *
 * What the sweeper does
 * ---------------------
 * Every few seconds it notes the geometries and textures that the scene (and any extra roots you pass) still uses:
 * those of meshes and their materials (shader uniforms included, also arrays and structs of them), the scene's
 * `background`, `environment` and `overrideMaterial`, and the textures three keeps on objects (bone, instancing-morph
 * and batching textures, a spot light's `map`). One that has not been seen for `idleSeconds` is disposed. That is
 * safe even if the object comes back later: three uploads it again on its next draw (the arrays and images stay in
 * memory), so the worst case is one upload, as when it was first drawn. A large batch of them (a whole level left
 * behind) is disposed a few per update (`disposePerUpdate`), not all in one frame.
 *
 * With {@link GpuSweeper.watch}, what the renderer uploads between two looks is noted too (a body that appeared and
 * disappeared within seconds, an effect), so it is not missed, and every geometry the renderer draws counts as in use.
 * Meshes three draws that are in no scene graph (the background's plane or box) are never swept: three uploads their
 * geometry only once.
 *
 * While a batch is being disposed, the sweeper checks again before each part: with `watch()`, whatever the renderer draws
 * (its geometry, and of the textures waiting in the batch those its material and the object hold) counts as in use at
 * once; without it, the scene is looked through again every quarter second, so something back for less than that may
 * still go (and is uploaded again when drawn, as before). A batch waits one update after the look that found it, so
 * that with `watch()` a texture set only while drawing (in `onBeforeRender`) is seen drawn before anything goes.
 *
 * A look is spread over updates (about a thousand objects each), so a large scene costs no single frame much.
 *
 * Which textures are swept: canvas textures, data textures (except small ones such as bone textures) and textures
 * you mark with `texture.userData.sweep = true`; with `images: true` also image textures (`HTMLImageElement`,
 * `ImageBitmap`), which three uploads again from the decoded image. Render targets (their depth textures included) and
 * cube textures are never swept, whatever `sweepable` says.
 * A geometry or texture with `userData.keep = true` is never disposed; use it for anything whose CPU copy you freed
 * after upload (an attribute's `onUpload` that drops its array, a closed `ImageBitmap`): three could not upload it again.
 *
 * An attribute or index that another geometry the sweeper tracks holds too (a glTF accessor or interleaved buffer two
 * primitives share) stays on the GPU when one of them is disposed: three would delete the buffer the other one's
 * vertex array still points at. It goes with the last of them, so one that a geometry of the batch coming back (or
 * kept) holds stays. Holders are counted when a batch is found (a look through what is tracked, spread over updates
 * like the rest), so a geometry first drawn after that is not taken into account.
 */

export interface GpuSweeperOptions {
  /** How often the scene is looked through, in seconds. Default 6. */
  everySeconds?: number;
  /** How long a geometry or texture may go unseen before it is disposed, in seconds. Default 75. */
  idleSeconds?: number;
  /** Also sweep image textures (HTMLImageElement, ImageBitmap). Default false; a good idea on phones. */
  images?: boolean;
  /** Your own say on which textures may be swept; runs after the built-in exclusions (render targets, cube maps). */
  sweepable?: (texture: THREE.Texture) => boolean;
  /** Most geometries and textures disposed in one update; the rest wait for the next updates. Default 24. */
  disposePerUpdate?: number;
}

export interface GpuSweeperStats {
  /** Geometries and textures being tracked. */
  tracked: number;
  /** Disposed by the sweeper since it was created. */
  disposed: number;
  /** Unseen for `idleSeconds` and waiting for their turn to be disposed. */
  pending: number;
}

type Resource = THREE.BufferGeometry | THREE.Texture;
type Render = THREE.WebGLRenderer['render'];
type Draw = THREE.WebGLRenderer['renderBufferDirect'];
type InitTexture = (texture: THREE.Texture) => void;
interface Watch {
  render: Render;
  draw: Draw;
  init?: InitTexture;
  wrapped?: Render;
  wrappedDraw?: Draw;
  wrappedInit?: InitTexture;
  /** False after dispose(): a wrapper that something else wrapped since stays in the chain, doing nothing. */
  live: boolean;
}
/** What the sweeper reads on an object, a scene or a light. */
type Holder = THREE.Object3D & {
  isScene?: boolean;
  background?: unknown;
  environment?: unknown;
  overrideMaterial?: THREE.Material | null;
  geometry?: THREE.BufferGeometry;
  material?: THREE.Material | THREE.Material[];
  skeleton?: { boneTexture?: unknown };
  isInstancedMesh?: boolean;
  morphTexture?: unknown;
  isBatchedMesh?: boolean;
  _matricesTexture?: unknown;
  _indirectTexture?: unknown;
  _colorsTexture?: unknown;
  isLight?: boolean;
  map?: unknown;
  customDepthMaterial?: THREE.Material;
  customDistanceMaterial?: THREE.Material;
};

/** Objects looked at per update while a look through the scene is under way. */
const LOOK_PER_UPDATE = 1000;
/** three's empty `onBeforeRender`s: an object or material with its own may set a texture for its draw only. */
const OBJECT_BEFORE = THREE.Object3D.prototype.onBeforeRender;
const OBJECT_AFTER = THREE.Object3D.prototype.onAfterRender;
const MATERIAL_BEFORE = (THREE.Material.prototype as { onBeforeRender?: unknown }).onBeforeRender;

/* ---- upload tracking: one hook on EventDispatcher, shared by every watching sweeper ---- */

/** The sweeper whose renderer is drawing right now (null outside a watched render). */
let drawing: GpuSweeper | null = null;
let hookUsers = 0;
let originalAdd: ((this: unknown, type: string, fn: unknown) => void) | null = null;
let hookFn: unknown = null;

function hook() {
  if (hookUsers++ > 0) return;
  const P = THREE.EventDispatcher.prototype as unknown as { addEventListener: (this: unknown, type: string, fn: unknown) => void };
  const add = (originalAdd = P.addEventListener);
  // three puts a 'dispose' listener on each geometry and texture the moment it uploads it: that is where we see it.
  P.addEventListener = (hookFn = function (this: unknown, type: string, fn: unknown) {
    const s = drawing;
    if (s && type === 'dispose') {
      drawing = null;
      try {
        s.noteUpload(this as Resource, fn);
      } finally {
        drawing = s;
      }
    }
    return add.call(this, type, fn);
  });
}
function unhook() {
  if (--hookUsers > 0 || !originalAdd) return;
  const P = THREE.EventDispatcher.prototype as unknown as { addEventListener: unknown };
  // put back only if nothing wrapped it since; otherwise ours stays in the chain, passing straight through
  // (`drawing` is null outside a watched render)
  if (P.addEventListener === hookFn) P.addEventListener = originalAdd;
  originalAdd = null;
  hookFn = null;
}

/** Disposes geometries and textures your scene stopped using. See the notes at the top of this file. */
export class GpuSweeper {
  private readonly every: number;
  private readonly idle: number;
  private readonly images: boolean;
  private readonly sweepable?: (texture: THREE.Texture) => boolean;
  private readonly perUpdate: number;
  private seen = new Map<Resource, number>();
  private clock = 0;
  private next: number;
  private disposed = 0;
  /** Unseen for idleSeconds at a look; disposed a few per update, in the order they were found. */
  private queue: (Resource | null)[] = [];
  private head = 0;
  /** The resources in the queue, with when they had last been seen as they were queued: seen since means back in use. */
  private readonly queued = new Map<Resource, number>();
  /** Per queue slot, the update that queued it: it is disposed at a later update, after a frame of draws. */
  private queueTick: number[] = [];
  /** Updates so far. */
  private ticks = 0;
  /** Other scenes the watched renderer drew since the last look (a mini-game's scene, a second view). */
  private drawn = new Set<THREE.Object3D>();
  private watched = new Map<THREE.WebGLRenderer, Watch>();
  /** Geometries of meshes three draws outside the scene graph: never swept. */
  private readonly pinned = new WeakSet<Resource>();
  private readonly forget: (this: Resource) => void;
  /** Materials already looked through during the current look (a material shared by many meshes is read once). */
  private readonly mats = new Set<THREE.Material>();
  /** Clock of the last look through the scene (when it started). */
  private noted = 0;
  /** Objects the look under way has still to look at. */
  private readonly stack: THREE.Object3D[] = [];
  private looking = false;
  /** Whether the look under way ends by picking what to dispose (false: a re-look while a batch waits). */
  private expire = false;
  /** Textures among the waiting batch: draws are read for textures only while there are some. */
  private queuedTextures = 0;
  /** True while a draw is read: only textures waiting in the batch count (the rest is for the looks). */
  private onlyQueued = false;
  /** Per material, the pass (render or update) it was last read in for a draw. */
  private drawnRead = new WeakMap<THREE.Material, number>();
  /** Counts watched renders and updates: a material is read once per pass for draws. */
  private pass = 0;
  /** The end of a periodic look: what is left to go through in `seen` (a few per update). */
  private expiring: Iterator<[Resource, number]> | null = null;
  /** GPU buffers (an attribute, an interleaved attribute's buffer, an index) of the geometries in the waiting batch. */
  private readonly queuedBuffers = new Set<object>();
  /**
   * Of those, how many tracked geometries (in the batch or not) hold each: a buffer goes with the last of them, and one a
   * geometry of the batch that comes back (or is kept) holds stays.
   */
  private readonly bufferHolders = new Map<object, number>();
  /** After a periodic look found geometries: what is left to go through in `seen` for buffers they share. */
  private sharing: Iterator<Resource> | null = null;
  /** Where the look under way is: 0 the walk through the scene, 1 the tracked resources, 2 their shared buffers. */
  private phase = 0;

  constructor(options: GpuSweeperOptions = {}) {
    this.every = options.everySeconds ?? 6;
    this.idle = options.idleSeconds ?? 75;
    this.images = options.images ?? false;
    this.sweepable = options.sweepable;
    this.perUpdate = Math.max(1, options.disposePerUpdate ?? 24);
    this.next = this.every;
    const seen = this.seen;
    // Disposed by its owner meanwhile: forgotten at once.
    const forget = function (this: Resource) {
      seen.delete(this);
      this.removeEventListener('dispose', forget as never);
    };
    this.forget = forget;
    ownListeners.add(forget);
  }

  /**
   * Also notes what `renderer` uploads while it draws, between two looks through the scene, and counts every geometry
   * it draws as in use. Draws by other renderers are left alone. Scenes this renderer draws besides the one passed to
   * {@link update} count as in use too.
   */
  watch(renderer: THREE.WebGLRenderer): this {
    if (this.watched.has(renderer)) return this;
    hook();
    const self = this;
    const w: Watch = { render: renderer.render, draw: renderer.renderBufferDirect, live: true };
    const render = w.render, draw = w.draw;
    w.wrapped = function (this: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera) {
      if (!w.live) return render.call(this, scene, camera);
      if (self.drawn.size < 64) self.drawn.add(scene);
      self.pass++;
      const was = drawing;
      drawing = self;
      try {
        return render.call(this, scene, camera);
      } finally {
        drawing = was;
      }
    } as Render;
    // Every draw call of this renderer, shadow passes included, and three's own meshes that are in no scene graph
    // (the background's plane or box): a geometry drawn now is in use now. One map look-up per draw.
    w.wrappedDraw = function (
      this: THREE.WebGLRenderer,
      camera: Parameters<Draw>[0],
      scene: Parameters<Draw>[1],
      geometry: Parameters<Draw>[2],
      material: Parameters<Draw>[3],
      object: Parameters<Draw>[4],
      group: Parameters<Draw>[5],
    ) {
      if (w.live) {
        const at = self.seen.get(geometry);
        if (at !== undefined) {
          // a mesh of three's own (the background's plane or box): three uploads its geometry once, when it makes it
          if (object.parent === null && scene !== null && object !== scene) self.pin(geometry);
          else if (at !== self.clock) self.seen.set(geometry, self.clock);
        }
        // while a batch waits to be disposed: what is drawn now is in use, textures included
        if (self.head < self.queue.length) self.seeDrawn(object as Holder, material);
      }
      return draw.call(this, camera, scene, geometry, material, object, group);
    } as Draw;
    // a texture uploaded ahead of its draw (by a CompileBudget, or by you) is noted too
    const r = renderer as unknown as { initTexture?: InitTexture };
    const init = r.initTexture;
    if (typeof init === 'function') {
      w.init = init;
      w.wrappedInit = function (this: unknown, texture: THREE.Texture) {
        if (!w.live) return init.call(this, texture);
        const was = drawing;
        drawing = self;
        try {
          return init.call(this, texture);
        } finally {
          drawing = was;
          // uploaded again (three adds no listener then): in use now
          self.noteInit(texture);
        }
      };
      r.initTexture = w.wrappedInit;
    }
    renderer.render = w.wrapped;
    renderer.renderBufferDirect = w.wrappedDraw;
    this.watched.set(renderer, w);
    return this;
  }

  /** @internal A texture `initTexture` was called for: one already tracked is in use now. */
  noteInit(t: THREE.Texture): void {
    if (t && this.seen.has(t)) this.seen.set(t, this.clock);
  }

  /** @internal Called from the upload hook. */
  noteUpload(r: Resource, listener: unknown): void {
    if (listener === this.forget || this.pinned.has(r)) return;
    const g = r as THREE.BufferGeometry, t = r as THREE.Texture;
    if (g.isBufferGeometry || (t.isTexture && this.owns(t) && !small(t))) this.mark(r);
  }

  private owns(t: THREE.Texture): boolean {
    // a render target's texture, or its depth texture (three sets `renderTarget` on it, not `isRenderTargetTexture`)
    if ((t as { isRenderTargetTexture?: boolean }).isRenderTargetTexture || (t as THREE.CubeTexture).isCubeTexture) return false;
    if ((t as THREE.DepthTexture).isDepthTexture || (t as { renderTarget?: unknown }).renderTarget) return false;
    if (this.sweepable) return this.sweepable(t);
    if ((t.userData as { sweep?: boolean } | undefined)?.sweep) return true;
    if ((t as THREE.DataTexture).isDataTexture || (t as THREE.CanvasTexture).isCanvasTexture) return true;
    const img = t.image as unknown;
    if (typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement) return true;
    if (typeof OffscreenCanvas !== 'undefined' && img instanceof OffscreenCanvas) return true;
    if (!this.images) return false;
    if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) return true;
    return typeof HTMLImageElement !== 'undefined' && img instanceof HTMLImageElement;
  }

  /** Three's own mesh (the background's): never swept. */
  private pin(r: Resource) {
    this.pinned.add(r);
    this.seen.delete(r);
    r.removeEventListener('dispose', this.forget as never);
  }

  private mark(r: Resource) {
    if (!this.seen.has(r)) r.addEventListener('dispose', this.forget as never);
    this.seen.set(r, this.clock);
  }

  /** Disposes a geometry, leaving on the GPU the buffers another tracked geometry holds too. */
  private disposeGeometry(g: THREE.BufferGeometry) {
    const holders = this.bufferHolders;
    if (!holders.size) {
      g.dispose();
      return;
    }
    const b = distinctBuffers(g);
    let shared: object[] | null = null;
    for (let i = 0; i < b.length; i++) {
      const n = holders.get(b[i]);
      if (n === undefined) continue;
      if (n > 1) {
        holders.set(b[i], n - 1);
        (shared ??= []).push(b[i]);
      } else holders.delete(b[i]);
    }
    if (!shared) {
      g.dispose();
      return;
    }
    const all = g.attributes, index = g.index;
    let left: typeof all | null = null;
    for (const name in all) {
      if (shared.includes(bufferOf(all[name]))) {
        if (!left) {
          left = {};
          for (const k in all) left[k] = all[k];
        }
        delete left[name];
      }
    }
    const keepIndex = index !== null && shared.includes(index);
    if (!left && !keepIndex) {
      g.dispose();
      return;
    }
    // three deletes the buffers of the attributes and index the geometry has when it is disposed
    if (left) g.attributes = left;
    if (keepIndex) g.index = null;
    try {
      g.dispose();
    } finally {
      g.attributes = all;
      g.index = index;
    }
  }

  /** Starts a look through `scene`, the other scenes drawn since the last one and `extra` (done over the next updates by {@link step}). */
  private begin(scene: THREE.Object3D, extra: Iterable<THREE.Object3D> | undefined, expire: boolean) {
    this.noted = this.clock;
    this.expire = expire;
    this.looking = true;
    this.phase = 0;
    this.mats.clear();
    const s = this.stack;
    s.length = 0;
    if (extra) for (const o of extra) s.push(o);
    for (const d of this.drawn) if (d !== scene) s.push(d);
    this.drawn.clear();
    s.push(scene);
  }

  /**
   * Looks at up to LOOK_PER_UPDATE more objects; at the end of a periodic look, goes through what is tracked (as many
   * a update) and queues what has been unseen for idleSeconds.
   */
  private step() {
    const s = this.stack;
    let n = LOOK_PER_UPDATE;
    for (; n > 0 && s.length; n--) {
      const o = s.pop()!;
      this.seeObject(o as Holder);
      const c = o.children;
      for (let i = c.length - 1; i >= 0; i--) s.push(c[i]);
    }
    if (s.length) return;
    // the walk is over: at the end of a periodic look, go through what is tracked (once)
    if (this.expire && this.phase === 0) {
      this.phase = 1;
      this.mats.clear();
      this.expiring = this.seen.entries();
      // (nothing is disposed while a look runs) the batch's buffers are found again from what still waits, so those of
      // entries that are gone are let go of
      const q = this.queue, qb = this.queuedBuffers;
      qb.clear();
      this.bufferHolders.clear();
      for (let i = this.head; i < q.length; i++) {
        const r = q[i];
        if (r && (r as THREE.BufferGeometry).isBufferGeometry) addBuffers(r as THREE.BufferGeometry, qb);
      }
    }
    const it = this.expiring;
    if (it) {
      // unseen since before the look began (it can take several updates: what it saw at its start is in use); a
      // Map iterator goes on past entries deleted or added meanwhile
      for (; n > 0; n--) {
        const e = it.next();
        if (e.done) {
          this.expiring = null;
          break;
        }
        const [r, at] = e.value;
        if (at < this.noted && this.noted - at >= this.idle && !this.queued.has(r)) {
          this.queued.set(r, at);
          this.queue.push(r);
          this.queueTick.push(this.ticks);
          if ((r as THREE.Texture).isTexture) this.queuedTextures++;
          else addBuffers(r as THREE.BufferGeometry, this.queuedBuffers);
        }
      }
      if (this.expiring) return;
      // then the buffers of the batch that a geometry staying holds too (looked for only when there is a batch)
      if (this.queuedBuffers.size) {
        this.phase = 2;
        this.bufferHolders.clear();
        this.sharing = this.seen.keys();
      }
    }
    const sh = this.sharing;
    if (sh) {
      const q = this.queuedBuffers, holders = this.bufferHolders;
      for (; n > 0; n--) {
        const e = sh.next();
        if (e.done) {
          this.sharing = null;
          break;
        }
        const g = e.value as THREE.BufferGeometry;
        if (!g.isBufferGeometry) continue;
        // each buffer once per geometry (an interleaved buffer serves several of its attributes)
        const b = distinctBuffers(g);
        for (let i = 0; i < b.length; i++) if (q.has(b[i])) holders.set(b[i], (holders.get(b[i]) ?? 0) + 1);
      }
      if (this.sharing) return;
    }
    this.looking = false;
    this.mats.clear();
  }

  private seeObject(x: Holder) {
    if (x.isScene) {
      // drawn without a mesh in the graph (the environment through a PMREM map that three makes again whenever its
      // source is disposed)
      this.seeTexture(x.background);
      this.seeTexture(x.environment);
      if (x.overrideMaterial) this.seeMaterial(x.overrideMaterial);
    }
    const g = x.geometry;
    if (g?.isBufferGeometry) this.mark(g);
    // textures three keeps on the object itself and binds when it draws it
    if (x.skeleton) this.seeTexture(x.skeleton.boneTexture);
    if (x.isInstancedMesh) this.seeTexture(x.morphTexture);
    if (x.isBatchedMesh) {
      this.seeTexture(x._matricesTexture);
      this.seeTexture(x._indirectTexture);
      this.seeTexture(x._colorsTexture);
    }
    if (x.isLight) this.seeTexture(x.map);
    // the shadow pass draws with these
    if (x.customDepthMaterial) this.seeMaterial(x.customDepthMaterial);
    if (x.customDistanceMaterial) this.seeMaterial(x.customDistanceMaterial);
    const mat = x.material;
    if (!mat) return;
    if (Array.isArray(mat)) {
      for (const m of mat) if (m) this.seeMaterial(m);
    } else this.seeMaterial(mat);
  }

  private seeTexture(t: unknown) {
    if (!t || !(t as THREE.Texture).isTexture) return;
    if (this.onlyQueued) {
      // a draw while a batch waits: one of the waiting textures (not disposed by its owner meanwhile) is in use
      if (this.queued.has(t as THREE.Texture) && this.seen.has(t as THREE.Texture)) this.seen.set(t as THREE.Texture, this.clock);
      return;
    }
    if (this.owns(t as THREE.Texture)) this.mark(t as THREE.Texture);
  }

  private seeMaterial(m: THREE.Material) {
    if (this.mats.has(m)) return;
    this.mats.add(m);
    this.scanMaterial(m);
  }

  /**
   * A draw while textures wait in the batch: those its material and the object hold are in use. A material is read at
   * its first draw in a render; at every draw when the object or the material has an `onBeforeRender` of its own,
   * which can set a texture for that draw only.
   */
  private seeDrawn(o: Holder, m: THREE.Material) {
    if (!this.queuedTextures) return;
    this.onlyQueued = true;
    try {
      // read once per render, unless callbacks of the object or material may set its textures around this draw: then
      // at this draw, and at the next one again (an onAfterRender may put back another texture for it)
      const own = o.onBeforeRender !== OBJECT_BEFORE || o.onAfterRender !== OBJECT_AFTER || m.onBeforeRender !== MATERIAL_BEFORE;
      if (own || this.drawnRead.get(m) !== this.pass) {
        if (own) this.drawnRead.delete(m);
        else this.drawnRead.set(m, this.pass);
        this.scanMaterial(m, slotsOfMaterial(m));
      }
      if (o.skeleton) this.seeTexture(o.skeleton.boneTexture);
      if (o.isInstancedMesh) this.seeTexture(o.morphTexture);
      if (o.isBatchedMesh) {
        this.seeTexture(o._matricesTexture);
        this.seeTexture(o._indirectTexture);
        this.seeTexture(o._colorsTexture);
      }
    } finally {
      this.onlyQueued = false;
    }
  }

  private scanMaterial(m: THREE.Material, names: readonly string[] = SLOTS) {
    const slots = m as unknown as Record<string, unknown>;
    for (const k of names) this.seeTexture(slots[k]);
    // a shader material's own textures are in use too
    const u = (m as THREE.ShaderMaterial).uniforms;
    if (u) for (const k in u) this.seeValue(u[k]?.value, 0);
  }

  /** A uniform's value: a texture, or an array or struct (plain object) holding textures, a few levels deep. */
  private seeValue(v: unknown, depth: number) {
    if (!v || typeof v !== 'object') return;
    if ((v as THREE.Texture).isTexture) {
      this.seeTexture(v);
      return;
    }
    if (depth >= 3) return;
    if (Array.isArray(v)) {
      // an array of numbers (a float[] uniform) holds no texture; a sampler array may have gaps
      if (v.length && typeof v[0] !== 'number') for (const e of v) if (e && typeof e === 'object') this.seeValue(e, depth + 1);
    } else if (Object.getPrototypeOf(v) === Object.prototype) {
      for (const k in v) this.seeValue((v as Record<string, unknown>)[k], depth + 1);
    }
  }

  /**
   * Call every frame with the frame's time step in seconds. Now and then it looks through `scene`, and what has been
   * out of it for a while is disposed over the next updates. `extra` lists objects that are alive but out of the scene
   * graph for the moment (bodies you detach while far away, a pooled effect): their geometries and textures count as
   * in use.
   */
  update(scene: THREE.Object3D, deltaSeconds: number, extra?: Iterable<THREE.Object3D> | (() => Iterable<THREE.Object3D>)): void {
    this.clock += deltaSeconds;
    this.ticks++;
    this.pass++;
    if (!this.looking) {
      if (this.clock >= this.next) {
        this.next = this.clock + this.every;
        this.begin(scene, typeof extra === 'function' ? extra() : extra, true);
      } else if (this.head < this.queue.length && !this.watched.size && this.clock - this.noted >= 0.25) {
        // a batch waits and no draw is watched: something may have come back since the look
        this.begin(scene, typeof extra === 'function' ? extra() : extra, false);
      }
    }
    if (this.looking) this.step();
    // not while a look is under way (its answer is not in yet), nor in the update that queued an entry
    if (!this.looking && this.head < this.queue.length && this.queueTick[this.head] < this.ticks) this.drain();
  }

  /** Disposes up to `disposePerUpdate` waiting resources that are still out of use. */
  private drain() {
    const q = this.queue, ticks = this.queueTick;
    let budget = this.perUpdate;
    // entries looked at, disposed or not (many came back: still a bounded update)
    let looks = this.perUpdate * 8;
    while (budget > 0 && looks-- > 0 && this.head < q.length && ticks[this.head] < this.ticks) {
      const r = q[this.head]!;
      // the slot lets go of it at once (the queue itself may live on for a while)
      q[this.head++] = null;
      const was = this.queued.get(r);
      this.queued.delete(r);
      if ((r as THREE.Texture).isTexture) this.queuedTextures--;
      const at = this.seen.get(r);
      // drawn or seen again since it was queued, or disposed by its owner meanwhile
      if (at === undefined || at !== was) continue;
      this.seen.delete(r);
      r.removeEventListener('dispose', this.forget as never);
      if ((r.userData as { keep?: boolean } | undefined)?.keep) continue;
      if ((r as THREE.BufferGeometry).isBufferGeometry) this.disposeGeometry(r as THREE.BufferGeometry);
      else r.dispose();
      this.disposed++;
      budget--;
    }
    if (this.head >= q.length) {
      q.length = 0;
      ticks.length = 0;
      this.head = 0;
      this.queuedBuffers.clear();
      this.bufferHolders.clear();
    } else if (this.head >= 1024 && this.head * 2 >= q.length) {
      q.splice(0, this.head);
      ticks.splice(0, this.head);
      this.head = 0;
    }
  }


  stats(): GpuSweeperStats {
    return { tracked: this.seen.size, disposed: this.disposed, pending: this.queue.length - this.head };
  }

  /** Stops tracking: renderers get their own `render` and `renderBufferDirect` back, nothing more is disposed. */
  dispose(): void {
    for (const [r, w] of this.watched) {
      w.live = false;
      if (r.render === w.wrapped) r.render = w.render;
      if (r.renderBufferDirect === w.wrappedDraw) r.renderBufferDirect = w.draw;
      const x = r as unknown as { initTexture?: InitTexture };
      if (w.wrappedInit && x.initTexture === w.wrappedInit) x.initTexture = w.init;
      unhook();
    }
    this.watched.clear();
    for (const r of this.seen.keys()) r.removeEventListener('dispose', this.forget as never);
    this.seen.clear();
    this.drawn.clear();
    this.queue = [];
    this.queueTick = [];
    this.head = 0;
    this.queued.clear();
    this.mats.clear();
    this.queuedTextures = 0;
    this.stack.length = 0;
    this.looking = false;
    this.expiring = null;
    this.sharing = null;
    this.drawnRead = new WeakMap();
    this.queuedBuffers.clear();
    this.bufferHolders.clear();
  }
}

/** The object three keys an attribute's GPU buffer on: an interleaved attribute's buffer, or the attribute. */
function bufferOf(a: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): object {
  return (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute ? (a as THREE.InterleavedBufferAttribute).data : a;
}

/** The GPU buffers of a geometry's attributes and index, each once (a scratch array, valid until the next call). */
function distinctBuffers(g: THREE.BufferGeometry): object[] {
  const b = scratchBuffers;
  b.length = 0;
  for (const name in g.attributes) {
    const x = bufferOf(g.attributes[name]);
    if (!b.includes(x)) b.push(x);
  }
  if (g.index && !b.includes(g.index)) b.push(g.index);
  return b;
}
const scratchBuffers: object[] = [];

/** Adds the GPU buffers of a geometry's attributes and index to `to`. */
function addBuffers(g: THREE.BufferGeometry, to: Set<object>) {
  for (const name in g.attributes) to.add(bufferOf(g.attributes[name]));
  if (g.index) to.add(g.index);
}

/** A data texture under 64 × 64 (a skeleton's bone texture): rebuilt every frame by whoever draws it. */
function small(t: THREE.Texture) {
  const img = t.image as { width?: number; height?: number } | undefined;
  return !!(t as THREE.DataTexture).isDataTexture && (img?.width ?? 0) * (img?.height ?? 0) < 4096;
}
