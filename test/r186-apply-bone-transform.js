// SkinnedMesh.prototype.applyBoneTransform as it reads in three.js r186 (MIT licence, copyright three.js authors),
// kept here so the tests can compare the patch with the original on a three.js that no longer has it.
import { Matrix4, Vector4 } from 'three';

const _baseVector = new Vector4();
const _skinIndex = new Vector4();
const _skinWeight = new Vector4();
const _matrix4 = new Matrix4();
const _vector4 = new Vector4();

export function r186ApplyBoneTransform(index, target) {
  const skeleton = this.skeleton;
  const geometry = this.geometry;
  _skinIndex.fromBufferAttribute(geometry.attributes.skinIndex, index);
  _skinWeight.fromBufferAttribute(geometry.attributes.skinWeight, index);
  if (target.isVector4) {
    _baseVector.copy(target);
    target.set(0, 0, 0, 0);
  } else {
    _baseVector.set(...target, 1);
    target.set(0, 0, 0);
  }
  _baseVector.applyMatrix4(this.bindMatrix);
  for (let i = 0; i < 4; i++) {
    const weight = _skinWeight.getComponent(i);
    if (weight !== 0) {
      const boneIndex = _skinIndex.getComponent(i);
      _matrix4.multiplyMatrices(skeleton.bones[boneIndex].matrixWorld, skeleton.boneInverses[boneIndex]);
      target.addScaledVector(_vector4.copy(_baseVector).applyMatrix4(_matrix4), weight);
    }
  }
  if (target.isVector4) {
    target.w = _baseVector.w;
  }
  return target.applyMatrix4(this.bindMatrixInverse);
}
