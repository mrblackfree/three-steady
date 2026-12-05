/**
 * True on an iPhone, iPad or iPod, including iPads that report a desktop Mac user agent ("Request Desktop Website",
 * the default on iPadOS). Every browser on iOS runs on WebKit, so this is the check for WebKit's iOS memory and
 * shader-compile limits, whichever browser the player uses.
 */
export function isAppleTouch(): boolean {
  try {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  } catch {
    return false;
  }
}
