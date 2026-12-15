import * as THREE from 'three';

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
 * Every few seconds it notes the geometries and textures that the scene (and any extra roots you pass) still uses,
 * including the scene's `background` and `environment`.
 * One that has not been seen for `idleSeconds` is disposed. That is safe even if the object comes back later: three
 * uploads it again on its next draw (the arrays and images stay in memory), so the worst case is one upload, as when
 * it was first drawn.
 *
 * With {@link GpuSweeper.watch}, what the renderer uploads between two looks is noted too (a body that appeared and
 * disappeared within seconds, an effect), so it is not missed.
 *
 * Which textures are swept: canvas textures, data textures (except small ones such as bone textures) and textures
 * you mark with `texture.userData.sweep = true`; with `images: true` also image textures (`HTMLImageElement`,
 * `ImageBitmap`), which three uploads again from the decoded image. Render targets and cube textures are never swept.
 * A geometry or texture with `userData.keep = true` is never disposed.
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
}

export interface GpuSweeperStats {
  /** Geometries and textures being tracked. */
  tracked: number;
  /** Disposed by the sweeper since it was created. */
  disposed: number;
}

type Resource = THREE.BufferGeometry | THREE.Texture;

/** Texture slots that materials keep textures in. */
const SLOTS = ['map', 'normalMap', 'emissiveMap', 'alphaMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'bumpMap', 'specularMap', 'gradientMap', 'lightMap', 'displacementMap', 'envMap', 'matcap',
  'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap', 'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap', 'thicknessMap', 'specularIntensityMap', 'specularColorMap', 'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap'] as const;

/* ---- upload tracking: one hook on EventDispatcher, shared by every watching sweeper ---- */

/** The sweeper whose renderer is drawing right now (null outside a watched render). */
let drawing: GpuSweeper | null = null;
let hookUsers = 0;
let originalAdd: ((this: unknown, type: string, fn: unknown) => void) | null = null;

function hook() {
  if (hookUsers++ > 0) return;
  const P = THREE.EventDispatcher.prototype as unknown as { addEventListener: (this: unknown, type: string, fn: unknown) => void };
  const add = (originalAdd = P.addEventListener);
  // three puts a 'dispose' listener on each geometry and texture the moment it uploads it: that is where we see it.
  P.addEventListener = function (this: unknown, type: string, fn: unknown) {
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
  };
}
function unhook() {
  if (--hookUsers > 0 || !originalAdd) return;
  (THREE.EventDispatcher.prototype as unknown as { addEventListener: unknown }).addEventListener = originalAdd;
  originalAdd = null;
}

/** Disposes geometries and textures your scene stopped using. See the notes at the top of this file. */
export class GpuSweeper {
  private readonly every: number;
  private readonly idle: number;
  private readonly images: boolean;
  private readonly sweepable?: (texture: THREE.Texture) => boolean;
  private seen = new Map<Resource, number>();
  private clock = 0;
  private next: number;
  private disposed = 0;
  /** Other scenes the watched renderer drew since the last look (a mini-game's scene, a second view). */
  private drawn = new Set<THREE.Object3D>();
  private watched = new Map<THREE.WebGLRenderer, { render: THREE.WebGLRenderer['render']; wrapped: THREE.WebGLRenderer['render'] }>();
  private readonly forget: (this: Resource) => void;

  constructor(options: GpuSweeperOptions = {}) {
    this.every = options.everySeconds ?? 6;
    this.idle = options.idleSeconds ?? 75;
    this.images = options.images ?? false;
    this.sweepable = options.sweepable;
    this.next = this.every;
    const seen = this.seen;
    // Disposed by its owner meanwhile: forgotten at once.
    const forget = function (this: Resource) {
      seen.delete(this);
      this.removeEventListener('dispose', forget as never);
    };
    this.forget = forget;
  }

  /**
   * Also notes what `renderer` uploads while it draws, between two looks through the scene. Draws by other renderers
   * are left alone. Scenes this renderer draws besides the one passed to {@link update} count as in use too.
   */
  watch(renderer: THREE.WebGLRenderer): this {
    if (this.watched.has(renderer)) return this;
    hook();
    const render = renderer.render, self = this;
    const wrapped = function (this: THREE.WebGLRenderer, scene: THREE.Object3D, camera: THREE.Camera) {
      if (self.drawn.size < 64) self.drawn.add(scene);
      const was = drawing;
      drawing = self;
      try {
        return render.call(this, scene, camera);
      } finally {
        drawing = was;
      }
    } as THREE.WebGLRenderer['render'];
    renderer.render = wrapped;
    this.watched.set(renderer, { render, wrapped });
    return this;
  }

  /** @internal Called from the upload hook. */
  noteUpload(r: Resource, listener: unknown): void {
    if (listener === this.forget) return;
    const g = r as THREE.BufferGeometry, t = r as THREE.Texture;
    if (g.isBufferGeometry || (t.isTexture && this.owns(t) && !small(t))) this.mark(r);
  }

  private owns(t: THREE.Texture): boolean {
    if ((t as { isRenderTargetTexture?: boolean }).isRenderTargetTexture || (t as THREE.CubeTexture).isCubeTexture) return false;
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

  private mark(r: Resource) {
    if (!this.seen.has(r)) r.addEventListener('dispose', this.forget as never);
    this.seen.set(r, this.clock);
  }

  private note(scene: THREE.Object3D, extra?: Iterable<THREE.Object3D>) {
    // a material shared by many meshes is looked through once
    const mats = new Set<THREE.Material>();
    const see = (o: THREE.Object3D) => {
      // a scene's background and environment are drawn without a mesh in the graph (the environment through a
      // PMREM map that three makes again whenever its source is disposed)
      const sc = o as THREE.Scene;
      if (sc.isScene) {
        for (const t of [sc.background, sc.environment] as unknown[]) if (t && (t as THREE.Texture).isTexture && this.owns(t as THREE.Texture)) this.mark(t as THREE.Texture);
      }
      const g = (o as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
      if (g?.isBufferGeometry) this.mark(g);
      const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!mat) return;
      for (const m of Array.isArray(mat) ? mat : [mat]) {
        if (!m || mats.has(m)) continue;
        mats.add(m);
        for (const k of SLOTS) {
          const t = (m as unknown as Record<string, THREE.Texture | null | undefined>)[k];
          if (t && t.isTexture && this.owns(t)) this.mark(t);
        }
        // a shader material's own textures are in use too
        const u = (m as THREE.ShaderMaterial).uniforms;
        if (u) for (const k in u) {
          const v = u[k]?.value as THREE.Texture | THREE.Texture[] | null | undefined;
          if (!v) continue;
          if (Array.isArray(v)) {
            for (const t of v) if (t && (t as THREE.Texture).isTexture && this.owns(t)) this.mark(t);
          } else if ((v as THREE.Texture).isTexture && this.owns(v as THREE.Texture)) this.mark(v as THREE.Texture);
        }
      }
    };
    scene.traverse(see);
    for (const s of this.drawn) if (s !== scene) s.traverse(see);
    this.drawn.clear();
    if (extra) for (const o of extra) o.traverse(see);
  }

  /**
   * Call every frame with the frame's time step in seconds. Now and then it looks through `scene` and disposes what has
   * been out of it for a while. `extra` lists objects that are alive but out of the scene graph for the moment (bodies
   * you detach while far away, a pooled effect): their geometries and textures count as in use.
   */
  update(scene: THREE.Object3D, deltaSeconds: number, extra?: Iterable<THREE.Object3D> | (() => Iterable<THREE.Object3D>)): void {
    this.clock += deltaSeconds;
    if (this.clock < this.next) return;
    this.next = this.clock + this.every;
    this.note(scene, typeof extra === 'function' ? extra() : extra);
    for (const [r, at] of this.seen) {
      if (this.clock - at < this.idle) continue;
      this.seen.delete(r);
      r.removeEventListener('dispose', this.forget as never);
      if (!(r.userData as { keep?: boolean } | undefined)?.keep) {
        r.dispose();
        this.disposed++;
      }
    }
  }

  stats(): GpuSweeperStats {
    return { tracked: this.seen.size, disposed: this.disposed };
  }

  /** Stops tracking: renderers get their own `render` back, nothing more is disposed. */
  dispose(): void {
    for (const [r, w] of this.watched) {
      if (r.render === w.wrapped) r.render = w.render;
      unhook();
    }
    this.watched.clear();
    for (const r of this.seen.keys()) r.removeEventListener('dispose', this.forget as never);
    this.seen.clear();
    this.drawn.clear();
  }
}

/** A data texture under 64 × 64 (a skeleton's bone texture): rebuilt every frame by whoever draws it. */
function small(t: THREE.Texture) {
  const img = t.image as { width?: number; height?: number } | undefined;
  return !!(t as THREE.DataTexture).isDataTexture && (img?.width ?? 0) * (img?.height ?? 0) < 4096;
}
