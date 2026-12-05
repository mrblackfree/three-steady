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

/**
 * Marks `key` as just used and drops the oldest entries past `capacity`.
 *
 * @param isDone  only entries for which this returns true are dropped (for example: skip models still loading).
 * @param onDrop  called for each dropped entry, to release what you made from it.
 * @returns the entries dropped.
 */
export function touchRecent<K, V>(map: Map<K, V>, key: K, capacity: number, isDone?: (value: V) => boolean, onDrop?: (key: K, value: V) => void): number {
  const value = map.get(key);
  if (value === undefined && !map.has(key)) return 0;
  // already the newest: nothing moves (the common case, a body asking for its own model again)
  let last: K | undefined;
  for (const k of map.keys()) last = k;
  if (last !== key) {
    map.delete(key);
    map.set(key, value as V);
  }
  let dropped = 0;
  if (map.size <= capacity) return 0;
  for (const [k, v] of map) {
    if (map.size <= capacity) break;
    if (k === key || (isDone && !isDone(v))) continue;
    map.delete(k);
    dropped++;
    onDrop?.(k, v);
  }
  return dropped;
}
