import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { rollPointLights, unrollPointLights } from '../src/point-lights.js';

const chunks = THREE.ShaderChunk as Record<string, string>;
const original = chunks.lights_fragment_begin;
const ELIF = '#elif ( NUM_POINT_LIGHTS > 0 ) && defined( RE_Direct )';

afterEach(() => {
  unrollPointLights();
  chunks.lights_fragment_begin = original;
});

describe('rollPointLights', () => {
  it('puts the point lights in a loop and keeps three code for shadow-casting lights', () => {
    expect(rollPointLights()).toBe(true);
    const chunk = chunks.lights_fragment_begin;
    expect(chunk).toContain('for ( int i = 0; i < NUM_POINT_LIGHTS; i ++ )');
    expect(chunk).toContain('!( defined( USE_SHADOWMAP ) && NUM_POINT_LIGHT_SHADOWS > 0 )');
    // three's own unrolled point-light block is still there, as the #elif branch
    const rest = chunk.split(ELIF)[1];
    expect(rest).toBeDefined();
    expect(rest).toContain('#pragma unroll_loop_start');
    // spot lights are untouched
    expect(chunk).toContain('#if ( NUM_SPOT_LIGHTS > 0 ) && defined( RE_Direct )');
    // the #if / #endif pairs still balance
    const opens = (chunk.match(/^\s*#if/gm) ?? []).length, ends = (chunk.match(/^\s*#endif/gm) ?? []).length;
    expect(opens).toBe(ends);
  });

  it('is idempotent and can be undone', () => {
    expect(rollPointLights()).toBe(true);
    const once = chunks.lights_fragment_begin;
    expect(rollPointLights()).toBe(true);
    expect(chunks.lights_fragment_begin).toBe(once);
    unrollPointLights();
    expect(chunks.lights_fragment_begin).toBe(original);
  });

  it('changes nothing in a chunk it does not recognise', () => {
    chunks.lights_fragment_begin = '// some other three.js\n';
    expect(rollPointLights()).toBe(false);
    expect(chunks.lights_fragment_begin).toBe('// some other three.js\n');
  });
});
