import * as THREE from 'three';
import { ownListeners } from './internal.js';

/**
 * Why this exists
 * ---------------
 * Every `THREE.Sprite` is a draw call of its own. Glows add up fast: in the game this was taken from, the town kept
 * about fifty sprites on screen (a fountain show's lights and jets, braziers' flames), 49 of the town's 122 draw calls
 * on a phone. A `SpriteBatch` draws all of its sprites as one instanced quad, one draw call for the lot, looking the
 * way three draws a `Sprite`: same billboard, size (the batch's own world scale included), centre, colour, opacity,
 * blending, fog, logarithmic depth and texture `offset` / `repeat` / `rotation`. A batch can use up to two textures.
 *
 * A `BatchSprite` can stand in for a `Sprite` in code that only moves it, scales it and changes its centre, colour,
 * opacity and visibility (`sprite.material.opacity` and `sprite.material.color` read and write the instance's own
 * values). Not supported: rotation, per-sprite textures beyond the batch's two, raycasting, and parenting (a batch
 * sprite's position is in the batch's space; keep the batch itself at the origin of its parent or move the batch).
 *
 * The batch copies its sprites into its buffers when `render()` updates the scene's world matrices, before three
 * uploads buffers, so every frame draws the sprites where they are in that frame (with `scene.matrixWorldAutoUpdate`
 * off, call {@link SpriteBatch.copySprites} before `render()`). Only the buffers whose values changed are uploaded
 * again: still sprites cost no upload, and a batch under a hidden parent is not read at all.
 */

/** What code that drives a glow needs from it. A `THREE.Sprite` and a `BatchSprite` both fit. */
export interface SpriteLike {
  position: THREE.Vector3;
  scale: THREE.Vector3;
  visible: boolean;
  material: { opacity: number; color: THREE.Color };
}

export class BatchSprite implements SpriteLike {
  readonly position = new THREE.Vector3();
  readonly scale = new THREE.Vector3(1, 1, 1);
  readonly center = new THREE.Vector2(0.5, 0.5);
  visible = true;
  /** @internal In its batch's list (false before it got a place, and once removed). */
  _listed = false;
  /** The instance's own colour and opacity, named like a SpriteMaterial's so code that set those keeps working. */
  readonly material: { opacity: number; color: THREE.Color; dispose(): void };
  constructor(readonly batch: SpriteBatch, readonly texture: 0 | 1, color: THREE.ColorRepresentation, opacity: number) {
    this.material = { opacity, color: new THREE.Color(color), dispose() {} };
  }
  /** Takes the sprite out of its batch for good. */
  removeFromParent(): this {
    this.batch.removeSprite(this);
    return this;
  }
}

const VERT = /* glsl */ `
attribute vec3 iPos;
attribute vec2 iScale;
attribute vec3 iMisc;
attribute vec4 iCol;
uniform mat3 uvTransform0;
uniform mat3 uvTransform1;
varying vec2 vUv0;
varying vec2 vUv1;
varying vec4 vCol;
varying float vPic;
#include <common>
#include <fog_pars_vertex>
#include <logdepthbuf_pars_vertex>
void main() {
  // the texture's offset, repeat and rotation, as three applies a SpriteMaterial's map
  vUv0 = (uvTransform0 * vec3(uv, 1.0)).xy;
  #ifndef STEADY_ONE_MAP
  vUv1 = (uvTransform1 * vec3(uv, 1.0)).xy;
  #endif
  vCol = iCol;
  vPic = iMisc.z;
  vec4 mvPosition = modelViewMatrix * vec4(iPos, 1.0);
  // a sprite's size takes its parent's world scale, as a THREE.Sprite's does
  vec2 worldScale = vec2(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz));
  mvPosition.xy += (position.xy - (iMisc.xy - vec2(0.5))) * iScale * worldScale;
  gl_Position = projectionMatrix * mvPosition;
  #include <logdepthbuf_vertex>
  #include <fog_vertex>
}`;
const FRAG = /* glsl */ `
uniform sampler2D map0;
uniform sampler2D map1;
varying vec2 vUv0;
varying vec2 vUv1;
varying vec4 vCol;
varying float vPic;
#include <common>
#include <fog_pars_fragment>
#include <logdepthbuf_pars_fragment>
void main() {
  #include <logdepthbuf_fragment>
  #ifdef STEADY_ONE_MAP
  vec4 diffuseColor = vCol * texture2D(map0, vUv0);
  #else
  vec4 diffuseColor = vCol * mix(texture2D(map0, vUv0), texture2D(map1, vUv1), vPic);
  #endif
  vec3 outgoingLight = diffuseColor.rgb;
  #include <opaque_fragment>
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

/** Writes `v` (as a 32-bit float) at `i`; 1 when that changed the value there. */
function put(a: Float32Array, i: number, v: number): number {
  const f = Math.fround(v);
  if (a[i] === f) return 0;
  a[i] = f;
  return 1;
}

export interface SpriteBatchOptions {
  /** Most sprites the batch draws. Default 64. Sprites added past it are returned but not drawn. */
  capacity?: number;
  /** Default `THREE.AdditiveBlending`, the usual choice for glows. */
  blending?: THREE.Blending;
  renderOrder?: number;
}

/** Sets `m` to the texture's uv transform (offset, repeat, rotation, centre), as three does for a material's map. */
function uvTransform(t: THREE.Texture | null, m: THREE.Matrix3) {
  if (!t) return;
  if (t.matrixAutoUpdate) t.updateMatrix();
  m.copy(t.matrix);
}

/** How many renderers have the geometry on the GPU: each adds its own dispose listener when it first uploads it. */
function renderersOf(g: THREE.BufferGeometry): number {
  const ls = (g as unknown as { _listeners?: { dispose?: unknown[] } })._listeners?.dispose;
  let n = 0;
  // a dispose listener of yours counts too (then whole buffers are uploaded, which is only slower)
  if (ls) for (const fn of ls) if (!ownListeners.has(fn as object)) n++;
  return n;
}

/** Small ids for renderers (a batch notes which one draws it). */
const rendererIds = new WeakMap<object, number>();
let nextRendererId = 0;
const rendererId = (r: object) => {
  let id = rendererIds.get(r);
  if (id === undefined) rendererIds.set(r, (id = ++nextRendererId));
  return id;
};

/**
 * Many sprites, one draw call. Add the batch to your scene (or to a group in it) and get sprites from {@link SpriteBatch.addSprite}.
 * The batch reads its sprites once per frame, just before it is drawn.
 */
export class SpriteBatch extends THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> {
  readonly capacity: number;
  private list: BatchSprite[] = [];
  /** Sprites removed but still in `list`: the next copy packs the list (removing one costs no search). */
  private removed = 0;
  private pos: THREE.InstancedBufferAttribute;
  private scl: THREE.InstancedBufferAttribute;
  private misc: THREE.InstancedBufferAttribute;
  private col: THREE.InstancedBufferAttribute;
  private readonly attrs: THREE.InstancedBufferAttribute[];
  /** One update range per buffer, reused every frame. */
  private readonly ranges: { start: number; count: number }[];
  /** Sprites drawn at the last copy. */
  private drawnN = 0;
  /** Per buffer, the first and last sprite whose values changed in this copy (reused every frame). */
  private readonly lo = new Int32Array(4);
  private readonly hi = new Int32Array(4);
  /** Copied this render by updateMatrixWorld(); onBeforeRender then has nothing to do. */
  private synced = false;
  /** The renderer that draws the batch (id), and whether another one does too. */
  private drawer = 0;
  private shared = false;

  /** `texture0` is used by sprites added with texture 0, `texture1` (default: `texture0`) by sprites added with texture 1. */
  constructor(texture0: THREE.Texture, texture1: THREE.Texture | null = null, options: SpriteBatchOptions = {}) {
    const capacity = options.capacity ?? 64;
    const geo = new THREE.InstancedBufferGeometry();
    const quad = new THREE.PlaneGeometry(1, 1);
    geo.index = quad.index;
    geo.setAttribute('position', quad.getAttribute('position'));
    geo.setAttribute('uv', quad.getAttribute('uv'));
    const make = (n: number) => new THREE.InstancedBufferAttribute(new Float32Array(capacity * n), n).setUsage(THREE.DynamicDrawUsage);
    const pos = make(3), scl = make(2), misc = make(3), col = make(4);
    geo.setAttribute('iPos', pos);
    geo.setAttribute('iScale', scl);
    geo.setAttribute('iMisc', misc);
    geo.setAttribute('iCol', col);
    geo.instanceCount = 0;
    const mat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([
        THREE.UniformsLib.fog,
        { map0: { value: null }, map1: { value: null }, uvTransform0: { value: new THREE.Matrix3() }, uvTransform1: { value: new THREE.Matrix3() } },
      ]),
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: options.blending ?? THREE.AdditiveBlending,
      fog: true,
      // the quads always face the camera, but three turns a mesh's winding under a mirrored parent (a Sprite's it
      // does not): drawn from both sides, in one pass
      side: THREE.DoubleSide,
      forceSinglePass: true,
    });
    // one texture: one texture read per pixel instead of two
    if (!texture1 || texture1 === texture0) mat.defines = { STEADY_ONE_MAP: '' };
    // set after the merge, because UniformsUtils.merge clones textures
    mat.uniforms.map0.value = texture0;
    mat.uniforms.map1.value = texture1 ?? texture0;
    super(geo, mat);
    this.capacity = capacity;
    this.pos = pos;
    this.scl = scl;
    this.misc = misc;
    this.col = col;
    this.attrs = [pos, scl, misc, col];
    this.ranges = this.attrs.map(() => ({ start: 0, count: 0 }));
    // a second renderer can upload the buffers without drawing the batch (its material hidden for a frame): seen here
    const uploaded = () => {
      if (!this.shared && renderersOf(geo) > 1) this.share();
    };
    for (const a of this.attrs) a.onUpload(uploaded);
    // the sprites can be anywhere: the quad's own bounds say nothing about them
    this.frustumCulled = false;
    this.renderOrder = options.renderOrder ?? 0;
    // the late copy, for a scene whose world matrices are not updated by render() (matrixWorldAutoUpdate = false):
    // there the sprites are a frame late
    this.onBeforeRender = (renderer) => {
      // each renderer has its own copy of the buffers, but the update ranges are one: with two renderers, a range one
      // of them uploaded and cleared would never reach the other, so from then on whole buffers are uploaded
      if (renderer && !this.shared) {
        const id = rendererId(renderer);
        if (!this.drawer) this.drawer = id;
        // the new one may have uploaded earlier without drawing (a hidden material): every buffer goes again, whole
        else if (id !== this.drawer) this.share();
      }
      if (!this.synced) this.sync();
      this.synced = false;
      const u = this.material.uniforms;
      uvTransform(u.map0.value as THREE.Texture | null, u.uvTransform0.value as THREE.Matrix3);
      uvTransform(u.map1.value as THREE.Texture | null, u.uvTransform1.value as THREE.Matrix3);
    };
  }

  /** From now on whole buffers are uploaded, starting with all of them. */
  private share() {
    this.shared = true;
    for (const a of this.attrs) {
      a.updateRanges.length = 0;
      a.needsUpdate = true;
    }
  }

  /**
   * Copies the sprites into the batch's buffers now. `render()` does it when it updates the scene's world matrices;
   * call this before `render()` when the scene's `matrixWorldAutoUpdate` is off, or the sprites are drawn a frame late.
   */
  copySprites(): void {
    this.sync();
    this.synced = true;
  }

  /**
   * three calls this at the start of `render()`, before it uploads any buffer: the sprites are copied here so the
   * frame draws them where they are now.
   */
  override updateMatrixWorld(force?: boolean): void {
    super.updateMatrixWorld(force);
    // three updates the matrices of hidden objects too: a batch under a hidden parent is not read (it is read again in
    // the update of the frame it shows in), but under a hidden LOD level it is: three picks the levels after this
    for (let o: THREE.Object3D | null = this; o; o = o.parent) if (!o.visible && !(o.parent as THREE.LOD | null)?.isLOD) return;
    this.sync();
    this.synced = true;
  }

  /** A new sprite in this batch, 1 × 1 in size like a new `THREE.Sprite`. */
  addSprite(color: THREE.ColorRepresentation = 0xffffff, opacity = 1, texture: 0 | 1 = 0): BatchSprite {
    const s = new BatchSprite(this, texture, color, opacity);
    if (this.size < this.capacity) {
      if (this.removed > 64 && this.removed * 2 > this.list.length) this.pack();
      this.list.push(s);
      s._listed = true;
    }
    return s;
  }

  /** Takes a sprite out of the batch (same as `sprite.removeFromParent()`). The others keep their order. */
  removeSprite(sprite: BatchSprite): void {
    if (sprite.batch !== this || !sprite._listed) return;
    sprite._listed = false;
    this.removed++;
  }

  /** Sprites in the batch (shown or not). */
  get size(): number {
    return this.list.length - this.removed;
  }

  /** Drops removed sprites from the list, keeping the order of the others. */
  private pack() {
    const list = this.list;
    let w = 0;
    for (let i = 0; i < list.length; i++) if (list[i]._listed) list[w++] = list[i];
    list.length = w;
    this.removed = 0;
  }

  /**
   * Copies the sprites into the instance buffers: only those shown and not faded out, packed from the start. A buffer
   * is uploaded again only when one of its values changed, and then only from its first changed sprite to its last; all
   * of them when more sprites are shown than at the last upload.
   */
  private sync() {
    const P = this.pos.array as Float32Array, S = this.scl.array as Float32Array, M = this.misc.array as Float32Array, C = this.col.array as Float32Array;
    const lo = this.lo, hi = this.hi;
    let n = 0;
    // bit per buffer: 1 position, 2 scale, 4 centre and texture, 8 colour and opacity
    let dirty = 0;
    if (this.removed) this.pack();
    for (const s of this.list) {
      const m = s.material;
      if (!s.visible || m.opacity <= 0.002) continue;
      const i3 = n * 3, i2 = n * 2, i4 = n * 4;
      let d = 0;
      if (put(P, i3, s.position.x) | put(P, i3 + 1, s.position.y) | put(P, i3 + 2, s.position.z)) d = 1;
      if (put(S, i2, s.scale.x) | put(S, i2 + 1, s.scale.y)) d |= 2;
      if (put(M, i3, s.center.x) | put(M, i3 + 1, s.center.y) | put(M, i3 + 2, s.texture)) d |= 4;
      if (put(C, i4, m.color.r) | put(C, i4 + 1, m.color.g) | put(C, i4 + 2, m.color.b) | put(C, i4 + 3, m.opacity)) d |= 8;
      if (d) {
        // sprites are visited in order: the first change of a buffer is its low end, the latest its high end
        for (let b = 0; b < 4; b++) {
          if (!(d & (1 << b))) continue;
          if (!(dirty & (1 << b))) lo[b] = n;
          hi[b] = n;
        }
        dirty |= d;
      }
      n++;
    }
    // sprites past the last upload: their values may have been written then hidden again, so upload all buffers
    const all = n > this.drawnN;
    this.geometry.instanceCount = n;
    this.drawnN = n;
    if (!n || (!dirty && !all)) return;
    for (let i = 0; i < 4; i++) {
      if (!all && !(dirty & (1 << i))) continue;
      const a = this.attrs[i], r = this.ranges[i];
      if (this.shared) {
        a.updateRanges.length = 0;
        a.needsUpdate = true;
        continue;
      }
      let from = all ? 0 : lo[i], to = all ? n - 1 : hi[i];
      // three clears the ranges when it uploads: one still there was not uploaded (the batch was not drawn), so it is kept
      if (a.updateRanges.length) {
        from = Math.min(from, r.start / a.itemSize);
        to = Math.max(to, (r.start + r.count) / a.itemSize - 1);
      }
      r.start = from * a.itemSize;
      r.count = (to - from + 1) * a.itemSize;
      a.updateRanges.length = 0;
      a.updateRanges.push(r);
      a.needsUpdate = true;
    }
  }

  /** Frees the batch's geometry and material (not the textures, which you own). */
  override dispose(): void {
    for (const sprite of this.list) sprite._listed = false;
    this.list = [];
    this.removed = 0;
    this.geometry.dispose();
    this.material.dispose();
    // three r187+ has Object3D.dispose (it fires a 'dispose' event); older versions do not
    (THREE.Object3D.prototype as { dispose?: () => void }).dispose?.call(this);
  }
}
