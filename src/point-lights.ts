import * as THREE from 'three';

/**
 * Why this exists
 * ---------------
 * Every lit material's program carries the scene's whole point-light count, and three.js writes the point-light loop
 * out once per light (`#pragma unroll_loop_start`). On Windows, browsers turn each WebGL program into Direct3D code
 * with Microsoft's shader compiler, which then works through one copy of the lighting per light. On a browser with no
 * shader cache yet (a new player, or the first visit after you changed shaders), that is what keeps scenes waiting for
 * their programs, for seconds when dozens queue up.
 *
 * Here the point lights are gone through in a real loop instead: the same lights and the same result on every surface,
 * in about half the compile time. Measured in the game this was taken from (headless Edge, Direct3D 11, RTX 4060, no
 * shader cache, 11 point lights): MeshStandardMaterial 179 → 91 ms, skinned 164 → 78 ms, MeshLambertMaterial
 * 55 → 37 ms; GPU time per frame unchanged.
 *
 * A point light that casts a shadow needs the written-out loop (its shadow map is picked with a constant index), so a
 * program with any shadow-casting point light keeps three's own code.
 */

const POINT = '#if ( NUM_POINT_LIGHTS > 0 ) && defined( RE_Direct )';
const SPOT = '#if ( NUM_SPOT_LIGHTS > 0 ) && defined( RE_Direct )';

/** The point lights in a loop the shader compiler keeps as a loop, when none of them casts a shadow. */
const ROLLED = `#if ( NUM_POINT_LIGHTS > 0 ) && defined( RE_Direct ) && !( defined( USE_SHADOWMAP ) && NUM_POINT_LIGHT_SHADOWS > 0 )

	PointLight pointLight;

	for ( int i = 0; i < NUM_POINT_LIGHTS; i ++ ) {

		pointLight = pointLights[ i ];

		getPointLightInfo( pointLight, geometryPosition, directLight );

		RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );

	}

#elif ( NUM_POINT_LIGHTS > 0 ) && defined( RE_Direct )`;

let original: string | null = null;

/**
 * Rewrites three's `lights_fragment_begin` shader chunk so point lights are lit in a loop. Call it once, before the
 * first program is compiled (programs compiled earlier keep their code). Returns false, and changes nothing, when the
 * installed three.js has a chunk this function does not recognise.
 */
export function rollPointLights(): boolean {
  if (original !== null) return true;
  const chunk = THREE.ShaderChunk.lights_fragment_begin;
  const a = chunk.indexOf(POINT), b = chunk.indexOf(SPOT);
  if (a < 0 || b < a || chunk.indexOf(POINT, a + 1) >= 0 || !chunk.slice(a, b).includes('#pragma unroll_loop_start')) return false;
  // three's own block stays as the #elif branch: everything after its #if line
  (THREE.ShaderChunk as Record<string, string>).lights_fragment_begin = chunk.slice(0, a) + ROLLED + chunk.slice(a + POINT.length);
  original = chunk;
  return true;
}

/** Puts three's own chunk back (for A/B comparisons). Programs compiled meanwhile keep the rolled loop. */
export function unrollPointLights(): void {
  if (original === null) return;
  (THREE.ShaderChunk as Record<string, string>).lights_fragment_begin = original;
  original = null;
}
