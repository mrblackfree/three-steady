import type { SkinnedMesh, Vector3, Vector4 } from 'three';
export function r186ApplyBoneTransform<T extends Vector3 | Vector4>(this: SkinnedMesh, index: number, target: T): T;
