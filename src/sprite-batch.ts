import * as THREE from 'three';

/**
 * Why this exists
 * ---------------
 * Every `THREE.Sprite` is a draw call of its own. Glows add up fast: in the game this was taken from, the town kept
 * about fifty sprites on screen (a fountain show's lights and jets, braziers' flames), 49 of the town's 122 draw calls
 * on a phone. A `SpriteBatch` draws all of its sprites as one instanced quad, one draw call for the lot, looking the
 * way three draws a `Sprite`: same billboard, size, centre, colour, opacity, blending and fog. A batch can use up to
 * two textures.
 *
 * A `BatchSprite` can stand in for a `Sprite` in code that only moves it, scales it and changes its centre, colour,
 * opacity and visibility (`sprite.material.opacity` and `sprite.material.color` read and write the instance's own
 * values). Not supported: rotation, per-sprite textures beyond the batch's two, raycasting, and parenting (a batch
 * sprite's position is in the batch's space; keep the batch itself at the origin of its parent or move the batch).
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
varying vec2 vUv;
varying vec4 vCol;
varying float vPic;
#include <common>
#include <fog_pars_vertex>
void main() {
  vUv = uv;
  vCol = iCol;
  vPic = iMisc.z;
  vec4 mvPosition = modelViewMatrix * vec4(iPos, 1.0);
  mvPosition.xy += (position.xy - (iMisc.xy - vec2(0.5))) * iScale;
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;
const FRAG = /* glsl */ `
uniform sampler2D map0;
uniform sampler2D map1;
varying vec2 vUv;
varying vec4 vCol;
varying float vPic;
#include <common>
#include <fog_pars_fragment>
void main() {
  vec4 diffuseColor = vCol * mix(texture2D(map0, vUv), texture2D(map1, vUv), vPic);
  vec3 outgoingLight = diffuseColor.rgb;
  #include <opaque_fragment>
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}`;

export interface SpriteBatchOptions {
  /** Most sprites the batch draws. Default 64. Sprites added past it are returned but not drawn. */
  capacity?: number;
  /** Default `THREE.AdditiveBlending`, the usual choice for glows. */
  blending?: THREE.Blending;
  renderOrder?: number;
}

/**
 * Many sprites, one draw call. Add the batch to your scene (or to a group in it) and get sprites from {@link SpriteBatch.addSprite}.
 * The batch reads its sprites once per frame, just before it is drawn.
 */
export class SpriteBatch extends THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> {
  readonly capacity: number;
  private list: BatchSprite[] = [];
  private pos: THREE.InstancedBufferAttribute;
  private scl: THREE.InstancedBufferAttribute;
  private misc: THREE.InstancedBufferAttribute;
  private col: THREE.InstancedBufferAttribute;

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
      uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog, { map0: { value: null }, map1: { value: null } }]),
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: options.blending ?? THREE.AdditiveBlending,
      fog: true,
    });
    // set after the merge, because UniformsUtils.merge clones textures
    mat.uniforms.map0.value = texture0;
    mat.uniforms.map1.value = texture1 ?? texture0;
    super(geo, mat);
    this.capacity = capacity;
    this.pos = pos;
    this.scl = scl;
    this.misc = misc;
    this.col = col;
    // the sprites can be anywhere: the quad's own bounds say nothing about them
    this.frustumCulled = false;
    this.renderOrder = options.renderOrder ?? 0;
    this.onBeforeRender = () => this.sync();
  }

  /** A new sprite in this batch, 1 × 1 in size like a new `THREE.Sprite`. */
  addSprite(color: THREE.ColorRepresentation = 0xffffff, opacity = 1, texture: 0 | 1 = 0): BatchSprite {
    const s = new BatchSprite(this, texture, color, opacity);
    if (this.list.length < this.capacity) this.list.push(s);
    return s;
  }

  /** Takes a sprite out of the batch (same as `sprite.removeFromParent()`). */
  removeSprite(sprite: BatchSprite): void {
    const i = this.list.indexOf(sprite);
    if (i >= 0) this.list.splice(i, 1);
  }

  /** Sprites in the batch (shown or not). */
  get size(): number {
    return this.list.length;
  }

  /** Copies the sprites into the instance buffers: only those shown and not faded out, packed from the start. */
  private sync() {
    const P = this.pos.array as Float32Array, S = this.scl.array as Float32Array, M = this.misc.array as Float32Array, C = this.col.array as Float32Array;
    let n = 0;
    for (const s of this.list) {
      const m = s.material;
      if (!s.visible || m.opacity <= 0.002) continue;
      const i3 = n * 3, i2 = n * 2, i4 = n * 4;
      P[i3] = s.position.x;
      P[i3 + 1] = s.position.y;
      P[i3 + 2] = s.position.z;
      S[i2] = s.scale.x;
      S[i2 + 1] = s.scale.y;
      M[i3] = s.center.x;
      M[i3 + 1] = s.center.y;
      M[i3 + 2] = s.texture;
      C[i4] = m.color.r;
      C[i4 + 1] = m.color.g;
      C[i4 + 2] = m.color.b;
      C[i4 + 3] = m.opacity;
      n++;
    }
    this.geometry.instanceCount = n;
    if (!n) return;
    for (const a of [this.pos, this.scl, this.misc, this.col]) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, n * a.itemSize);
      a.needsUpdate = true;
    }
  }

  /** Frees the batch's geometry and material (not the textures, which you own). */
  override dispose(): void {
    this.list = [];
    this.geometry.dispose();
    this.material.dispose();
    // three r187+ has Object3D.dispose (it fires a 'dispose' event); older versions do not
    (THREE.Object3D.prototype as { dispose?: () => void }).dispose?.call(this);
  }
}
