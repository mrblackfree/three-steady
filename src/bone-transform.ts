import * as THREE from 'three';

/**
 * Why this exists
 * ---------------
 * In three.js r186 and earlier, `SkinnedMesh.applyBoneTransform` begins with `_baseVector.set( ...target, 1 )`.
 * Spreading a `Vector3` runs its iterator, so every call allocates a generator and its step results. The method runs
 * once per vertex wherever a skinned mesh is measured or baked (`getVertexPosition`, `computeBoundingBox`,
 * `computeBoundingSphere`, raycasts against skinned meshes), tens of thousands of times per body. In the game this was
 * taken from, that garbage piled up by hundreds of megabytes while a town full of players loaded (a WebKit page went
 * from 572 MB to 1,180 MB at the peak) and iPhones killed the page.
 *
 * three.js r187 fixed it upstream (`_baseVector.set( target.x, target.y, target.z, 1 )`). This patch is for projects
 * that cannot upgrade yet: it replaces the method with the same arithmetic without the spread, and only when the
 * installed three.js still has the spread.
 */

const _base = new THREE.Vector4();
const _si = new THREE.Vector4();
const _sw = new THREE.Vector4();
const _m = new THREE.Matrix4();
const _v = new THREE.Vector4();

/** True when this three.js still builds its base vector with a spread (r186 and earlier). */
export function boneTransformAllocates(): boolean {
  try {
    return /\.\.\.\s*[\w$]+\s*,\s*1\s*\)/.test(String(THREE.SkinnedMesh.prototype.applyBoneTransform));
  } catch {
    return false;
  }
}

/** The same arithmetic as three's applyBoneTransform, without the spread. */
const fastApplyBoneTransform = function <T extends THREE.Vector3 | THREE.Vector4>(this: THREE.SkinnedMesh, index: number, target: T): T {
  const skeleton = this.skeleton;
  const geometry = this.geometry;
  _si.fromBufferAttribute(geometry.attributes.skinIndex as THREE.BufferAttribute, index);
  _sw.fromBufferAttribute(geometry.attributes.skinWeight as THREE.BufferAttribute, index);
  const v4 = (target as THREE.Vector4).isVector4 === true;
  if (v4) {
    _base.copy(target as THREE.Vector4);
    (target as THREE.Vector4).set(0, 0, 0, 0);
  } else {
    _base.set(target.x, target.y, target.z, 1);
    (target as THREE.Vector3).set(0, 0, 0);
  }
  _base.applyMatrix4(this.bindMatrix);
  for (let i = 0; i < 4; i++) {
    const weight = _sw.getComponent(i);
    if (weight !== 0) {
      const boneIndex = _si.getComponent(i);
      _m.multiplyMatrices(skeleton.bones[boneIndex].matrixWorld, skeleton.boneInverses[boneIndex]);
      // A Vector3 target takes x, y and z of the Vector4, as three's own addScaledVector call does.
      (target as THREE.Vector3).addScaledVector(_v.copy(_base).applyMatrix4(_m) as unknown as THREE.Vector3, weight);
    }
  }
  if (v4) (target as THREE.Vector4).w = _base.w;
  return target.applyMatrix4(this.bindMatrixInverse) as T;
};

/**
 * Replaces `SkinnedMesh.prototype.applyBoneTransform` with an allocation-free version of the same arithmetic, if the
 * installed three.js needs it. Returns true when the patch is in place, false when three.js does not need it.
 */
export function fastBoneTransform(): boolean {
  const P = THREE.SkinnedMesh.prototype as { applyBoneTransform: unknown };
  if (P.applyBoneTransform === fastApplyBoneTransform) return true;
  if (!boneTransformAllocates()) return false;
  P.applyBoneTransform = fastApplyBoneTransform;
  return true;
}
