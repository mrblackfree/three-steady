import * as THREE from 'three';

/**
 * Why this exists
 * ---------------
 * three.js draws a material that is `transparent` and `side: DoubleSide` twice per frame (back faces, then front
 * faces), so a closed see-through shape blends its far side under its near side. Each of the two passes also sets
 * `material.needsUpdate`, so the program is looked up again and every uniform is sent again. In the game this was taken
 * from, 13 such meshes were on screen in town, 18 in a raid and about 40 in a siege: around 2,000 program look-ups a
 * second, about 5 % of a phone's frame, and twice the draw calls.
 *
 * Nearly all of them were glows: additive blending with `depthWrite: false` (rings, beams, ground marks, wing light).
 * For those, the two passes add up to exactly the same pixels as one: addition does not depend on the order of its
 * terms, and with no depth written nothing in the mesh hides anything else. So for an additive, depth-free material,
 * `forceSinglePass` can safely be true.
 */

/** True when drawing `m` in one pass gives the same pixels as three's two passes (additive and writing no depth). */
export function isOrderIndependent(m: THREE.Material): boolean {
  return m.blending === THREE.AdditiveBlending && m.depthWrite === false;
}

let installed = false;

/**
 * Makes `forceSinglePass` default to true for every material that {@link isOrderIndependent} accepts, now and
 * whenever its blending or depthWrite changes. Other materials (normal blending, or writing depth: cloth, glass,
 * foliage) keep three's two passes, and setting `forceSinglePass = true` yourself still works on any material.
 *
 * Call it once, before you create materials: materials created earlier keep their own `forceSinglePass`.
 * Returns false if it could not be installed (already installed counts as true).
 */
export function singlePassGlows(): boolean {
  if (installed) return true;
  const P = THREE.Material.prototype as unknown as Record<string, unknown>;
  if (Object.getOwnPropertyDescriptor(P, 'forceSinglePass')) return false;
  // three's constructor and copy() assign forceSinglePass; with an accessor on the prototype those assignments go
  // through the setter, which keeps only an explicit `true` that the rule would not give anyway.
  Object.defineProperty(P, 'forceSinglePass', {
    configurable: true,
    get(this: THREE.Material & { _threeSteadySinglePass?: boolean }) {
      return this._threeSteadySinglePass === true || isOrderIndependent(this);
    },
    set(this: THREE.Material & { _threeSteadySinglePass?: boolean }, v: boolean) {
      this._threeSteadySinglePass = v === true && !isOrderIndependent(this);
    },
  });
  installed = true;
  return true;
}
