import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { boneTransformAllocates, fastBoneTransform } from '../src/bone-transform.js';
import { r186ApplyBoneTransform } from './r186-apply-bone-transform.js';

/** A small skinned body with three bones, posed, every vertex weighted to all three. */
function makeBody(seed = 1) {
  let s = seed;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const n = 64;
  const pos = new Float32Array(n * 3), idx = new Uint16Array(n * 4), wts = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    pos.set([rnd() * 2 - 1, rnd() * 3, rnd() * 2 - 1], i * 3);
    const w = [rnd(), rnd(), rnd()];
    const sum = w[0] + w[1] + w[2];
    idx.set([0, 1, 2, 0], i * 4);
    wts.set([w[0] / sum, w[1] / sum, w[2] / sum, 0], i * 4);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(idx, 4));
  geo.setAttribute('skinWeight', new THREE.BufferAttribute(wts, 4));
  const bones = [new THREE.Bone(), new THREE.Bone(), new THREE.Bone()];
  bones[1].position.y = 1;
  bones[2].position.y = 1;
  bones[0].add(bones[1]);
  bones[1].add(bones[2]);
  const mesh = new THREE.SkinnedMesh(geo, new THREE.MeshBasicMaterial());
  mesh.add(bones[0]);
  mesh.bind(new THREE.Skeleton(bones));
  bones[1].rotation.z = 0.7;
  bones[2].rotation.x = -0.4;
  bones[0].position.x = 0.3;
  mesh.updateMatrixWorld(true);
  return mesh;
}

describe('fastBoneTransform', () => {
  it('patches only a three.js that still allocates (r186 and earlier)', () => {
    const old = Number(THREE.REVISION) <= 186;
    expect(boneTransformAllocates()).toBe(old);
    expect(fastBoneTransform()).toBe(old);
    expect(boneTransformAllocates()).toBe(false);
  });

  it('gives the same result as r186 for Vector3 and Vector4 targets', () => {
    const P = THREE.SkinnedMesh.prototype;
    const own = P.applyBoneTransform;
    P.applyBoneTransform = r186ApplyBoneTransform;
    try {
      expect(boneTransformAllocates()).toBe(true);
      const mesh = makeBody();
      const n = mesh.geometry.attributes.position.count;
      const before3: THREE.Vector3[] = [], before4: THREE.Vector4[] = [];
      for (let i = 0; i < n; i++) {
        before3.push(mesh.getVertexPosition(i, new THREE.Vector3()));
        before4.push(mesh.applyBoneTransform(i, new THREE.Vector4(0.2, -0.5, 0.9, 1)));
      }
      expect(fastBoneTransform()).toBe(true);
      expect(P.applyBoneTransform).not.toBe(r186ApplyBoneTransform);
      for (let i = 0; i < n; i++) {
        const a = mesh.getVertexPosition(i, new THREE.Vector3());
        const b = mesh.applyBoneTransform(i, new THREE.Vector4(0.2, -0.5, 0.9, 1));
        expect(a.distanceTo(before3[i])).toBeLessThan(1e-6);
        expect(b.clone().sub(before4[i]).length()).toBeLessThan(1e-6);
      }
      // the bones really moved the vertices
      const rest = mesh.geometry.attributes.position as THREE.BufferAttribute;
      expect(before3.some((v, i) => v.distanceTo(new THREE.Vector3().fromBufferAttribute(rest, i)) > 0.1)).toBe(true);
      // calling it again keeps the patch
      expect(fastBoneTransform()).toBe(true);
    } finally {
      P.applyBoneTransform = own;
    }
  });
});
