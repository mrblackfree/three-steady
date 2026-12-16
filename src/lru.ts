/**
 * Why this exists
 * ---------------
 * Model caches in games are usually a `Map` that is never emptied. In a town where a hundred other players wear all
 * kinds of mounts, costumes and wings, that is a new model every few seconds. In the game this was taken from, an
 * iPhone-sized page grew about 3 MB a second that way, and iPhones of every model killed the page. Keeping only the
 * models used last fixed it; asking for a dropped one loads the file again (the browser usually has it cached).
 *
 * `touchRecent` turns any `Map` into such a cache without changing its type: a `Map` keeps insertion order, so the
 * entry just used is moved to the end and the oldest entries past `capacity` are dropped.
 */

/** Entries not done that one call passes over before it stops looking. */
const MAX_BUSY = 32;
/** Entries one call drops at most (what each costs is `onDrop`'s: a model's dispose); the rest go in the next calls. */
const MAX_DROP = 16;

/**
 * Marks `key` as just used and drops the oldest entries past `capacity`.
 *
 * The entry is moved to the end of the map, so do not call it for entries of the map while looping over that same map:
 * the loop would meet the moved entry again, forever. Loop over a copy (`[...map.keys()]`) instead.
 *
 * @param isDone  only entries for which this returns true are dropped (for example: skip models still loading). A call
 *                passes at most 32 entries that are not done (so it never walks a whole map of loading models), and moves
 *                those it passed to the end, just before `key`: the next call starts with the entries behind them.
 * @param onDrop  called for each dropped entry, to release what you made from it. A call drops at most 16 entries:
 *                when many loads finish at once, the cache gets back to `capacity` over the next calls.
 * @returns the entries dropped.
 */
export function touchRecent<K, V>(map: Map<K, V>, key: K, capacity: number, isDone?: (value: V) => boolean, onDrop?: (key: K, value: V) => void): number {
  const value = map.get(key);
  if (value === undefined && !map.has(key)) return 0;
  // to the end: O(1), where finding out whether it is already last would mean walking the whole map
  map.delete(key);
  map.set(key, value as V);
  let dropped = 0;
  if (map.size <= capacity) return 0;
  let busy: K[] | null = null;
  for (const [k, v] of map) {
    if (map.size <= capacity) break;
    if (k === key) continue;
    if (isDone && !isDone(v)) {
      (busy ??= []).push(k);
      if (busy.length >= MAX_BUSY) break;
      continue;
    }
    map.delete(k);
    dropped++;
    onDrop?.(k, v);
    if (dropped >= MAX_DROP) break;
  }
  // loading entries passed over go behind the others (a load is a use), so they do not hold the next call up
  // (only what is still there, as it is now: onDrop may have changed the map)
  if (busy) {
    for (const k of busy) {
      if (!map.has(k)) continue;
      const v = map.get(k) as V;
      map.delete(k);
      map.set(k, v);
    }
    if (map.has(key)) {
      const v = map.get(key) as V;
      map.delete(key);
      map.set(key, v);
    }
  }
  return dropped;
}
