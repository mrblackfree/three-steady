import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { isOrderIndependent, singlePassGlows } from '../src/single-pass.js';

describe('singlePassGlows', () => {
  it('draws additive, depth-free materials in one pass and leaves the rest alone', () => {
    expect(singlePassGlows()).toBe(true);
    expect(singlePassGlows()).toBe(true);
    const glow = new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false });
    const glass = new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, opacity: 0.5 });
    const additiveWithDepth = new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide, blending: THREE.AdditiveBlending });
    expect(isOrderIndependent(glow)).toBe(true);
    expect(glow.forceSinglePass).toBe(true);
    expect(glass.forceSinglePass).toBe(false);
    expect(additiveWithDepth.forceSinglePass).toBe(false);
  });

  it('follows later changes and keeps an explicit true', () => {
    const m = new THREE.MeshBasicMaterial({ transparent: true, side: THREE.DoubleSide });
    expect(m.forceSinglePass).toBe(false);
    m.blending = THREE.AdditiveBlending;
    m.depthWrite = false;
    expect(m.forceSinglePass).toBe(true);
    m.blending = THREE.NormalBlending;
    expect(m.forceSinglePass).toBe(false);
    m.forceSinglePass = true;
    expect(m.forceSinglePass).toBe(true);
    const leaf = new THREE.MeshStandardMaterial({ transparent: true, side: THREE.DoubleSide, forceSinglePass: true });
    expect(leaf.forceSinglePass).toBe(true);
  });

  it('survives clone() and toJSON()', () => {
    const glow = new THREE.SpriteMaterial({ blending: THREE.AdditiveBlending, depthWrite: false });
    expect(glow.clone().forceSinglePass).toBe(true);
    const leaf = new THREE.MeshBasicMaterial({ forceSinglePass: true });
    expect(leaf.clone().forceSinglePass).toBe(true);
    expect(leaf.toJSON().forceSinglePass).toBe(true);
    expect(new THREE.MeshBasicMaterial().toJSON().forceSinglePass).toBe(false);
  });
});
