/**
 * Shared by the modules of this library, not part of its API.
 */
import type * as THREE from 'three';

/**
 * What must happen before a renderer draws a scene, run by whoever is first to know a render is coming: the context
 * guard asks for shadows again after a restore, and `CompileBudget.before()` / `warmScene` run it before they note what
 * is asked of the shadow pass (the guard's own `render` runs it too).
 */
const preRenders = new WeakMap<object, (scene: object) => void>();
export function setPreRender(renderer: object, fn: ((scene: object) => void) | null): void {
  if (fn) preRenders.set(renderer, fn);
  else preRenders.delete(renderer);
}
export function preRender(renderer: object, scene: object): void {
  preRenders.get(renderer)?.(scene);
}

/** 'dispose' listeners this library itself puts on three objects: never taken for three's own. */
export const ownListeners = new WeakSet<object>();

type Add = (this: object, type: string, listener: unknown) => void;
type Record = [object, unknown][];

/** One spy per prototype, shared by everyone recording on it (so recordings that overlap in any order never stack). */
const taps = new Map<object, { subs: Map<Record, ((o: object) => boolean) | undefined>; spy: Add; had: PropertyDescriptor | undefined }>();

/**
 * Records, until the returned function is called, the 'dispose' listeners added to instances of the class whose
 * prototype is `proto` (three adds its own when it first uploads a geometry or compiles a material: that is how this
 * library learns a renderer's handlers without making anything of its own). Recordings may overlap in any order.
 * `keep`, if given, is asked at the moment of the call whether to record it (the object's state before three's call).
 */
export function recordDisposeListeners(proto: object, out: Record, keep?: (o: object) => boolean): () => void {
  const p = proto as { addEventListener: Add };
  let tap = taps.get(proto);
  if (!tap) {
    const had = Object.getOwnPropertyDescriptor(proto, 'addEventListener');
    const up = Object.getPrototypeOf(proto) as { addEventListener: Add } | null;
    const subs = new Map<Record, ((o: object) => boolean) | undefined>();
    const spy: Add = function (this: object, type: string, listener: unknown) {
      if (subs.size && type === 'dispose' && !ownListeners.has(listener as object)) {
        for (const [r, k] of subs) if (!k || k(this)) r.push([this, listener]);
      }
      // the inherited method as it is now, so a hook put on EventDispatcher later (GpuSweeper.watch) still runs
      return ((had?.value as Add | undefined) ?? up!.addEventListener).call(this, type, listener);
    };
    try {
      Object.defineProperty(proto, 'addEventListener', { value: spy, writable: true, configurable: true });
    } catch {
      // a prototype made non-extensible (or frozen): nothing is recorded, and the caller learns nothing
      return () => {};
    }
    taps.set(proto, (tap = { subs, spy, had }));
  }
  const t = tap;
  t.subs.set(out, keep);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    t.subs.delete(out);
    // put back only if nothing replaced it since; otherwise the spy stays (passing straight through) for the next recording
    if (t.subs.size || p.addEventListener !== t.spy) return;
    taps.delete(proto);
    if (t.had) Object.defineProperty(proto, 'addEventListener', t.had);
    else delete (proto as { addEventListener?: Add }).addEventListener;
  };
}

/**
 * The listener that is on every object of `record` passing `counts` (checked after the recording), if exactly one is;
 * else null. three's own handler is put on everything it starts managing, while its other listeners (the shadow map's
 * on alpha-tested materials, the morph textures' on morphed geometries) are put only on some.
 */
export function listenerOnAll(record: Record, counts: (o: object) => boolean): ((e: unknown) => void) | null {
  const all = listenersOnAll(record, counts);
  return all.length === 1 ? all[0] : null;
}

/** Every listener of `record` that is on every object of it passing `counts` (checked after the recording). */
export function listenersOnAll(record: Record, counts: (o: object) => boolean): ((e: unknown) => void)[] {
  const objs = new Set<object>();
  for (const [o] of record) if (counts(o)) objs.add(o);
  const found: ((e: unknown) => void)[] = [];
  if (!objs.size) return found;
  const tried = new Set<unknown>();
  for (const [, fn] of record) {
    if (typeof fn !== 'function' || tried.has(fn)) continue;
    tried.add(fn);
    let all = true;
    for (const o of objs) {
      if (!(o as THREE.EventDispatcher<{ dispose: object }>).hasEventListener('dispose', fn as never)) {
        all = false;
        break;
      }
    }
    if (all) found.push(fn as (e: unknown) => void);
  }
  return found;
}

/** Texture slots that three's built-in materials keep textures in. */
export const TEXTURE_SLOTS = ['map', 'normalMap', 'emissiveMap', 'alphaMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'bumpMap', 'specularMap', 'gradientMap', 'lightMap', 'displacementMap', 'envMap', 'matcap',
  'clearcoatMap', 'clearcoatNormalMap', 'clearcoatRoughnessMap', 'sheenColorMap', 'sheenRoughnessMap', 'transmissionMap', 'thicknessMap', 'specularIntensityMap', 'specularColorMap', 'iridescenceMap', 'iridescenceThicknessMap', 'anisotropyMap',
  // three r187+
  'diffuseRoughnessMap'] as const;

const slotsOf = new WeakMap<object, readonly string[]>();
/**
 * The texture slots a material has (its class defines them, `null` when empty), looked up once per material: reading
 * only these is much cheaper than all of TEXTURE_SLOTS, most of which miss on any one material. A slot that was not on
 * the material when first asked is not read.
 */
export function slotsOfMaterial(m: object): readonly string[] {
  let s = slotsOf.get(m);
  if (!s) slotsOf.set(m, (s = TEXTURE_SLOTS.filter((k) => k in m)));
  return s;
}
