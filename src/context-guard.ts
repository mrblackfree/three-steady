import type { Material, WebGLRenderer } from 'three';

/**
 * Why this exists
 * ---------------
 * The system can take the GPU away from a page at any time: iOS does it when an app goes to the background or memory
 * runs short, and any browser does it when too many WebGL canvases are open. From that moment `gl.isContextLost()` is
 * true and `createShader` / `createProgram` return null, but three.js only learns about it from the
 * `webglcontextlost` event, one task later. A frame that needs a new shader program in between hands that null to
 * `gl.shaderSource`, Safari throws ("Argument 1 ('shader') to WebGL2RenderingContext.shaderSource must be an instance
 * of WebGLShader"), the exception leaves your animation loop before it asks for the next frame, and the game freezes
 * for good. In the game this was taken from, that was a frozen title screen on iPhones.
 *
 * What the guard does
 * -------------------
 * - `render`, `compile` and `compileAsync` do nothing while the context is lost, and an exception that the loss caused
 *   in the middle of one is swallowed, so your loop keeps running.
 * - When the browser gives the context back, three.js re-uploads everything by itself; the guard also asks for the
 *   shadow maps to be drawn again and calls `onRestored`.
 * - When the context has not come back after `waitMs` while the page is visible, `onGone` runs. A typical handler
 *   saves the player's progress and reloads the page. Time spent in the background does not count: iOS usually gives
 *   the context back when the app returns.
 */

export interface ContextGuardOptions {
  /**
   * Runs when the context has stayed lost for `waitMs` while the page is visible (for example: save, then reload).
   * Return `false` for "not now" (a payment sheet is open, say) and it is asked again every `retryMs` while the
   * context is still lost.
   */
  onGone?: () => boolean | void;
  /** Runs after the browser has given the context back and three.js has reset its state. */
  onRestored?: () => void;
  /** How long the context may stay lost while the page is visible before `onGone` runs, in ms. Default 4000. */
  waitMs?: number;
  /** How often `onGone` is asked again after it answered `false`, in ms. Default 2000. */
  retryMs?: number;
}

export interface ContextGuard {
  /** True while the WebGL context is lost. */
  readonly lost: boolean;
  /** Removes the listeners and puts the renderer's own methods back (unless something else wrapped them since). */
  dispose(): void;
}

type Render = WebGLRenderer['render'];
type Compile = WebGLRenderer['compile'];
type CompileAsync = WebGLRenderer['compileAsync'];

/** Makes `renderer` survive a lost WebGL context instead of freezing the page. See the notes at the top of this file. */
export function guardContextLoss(renderer: WebGLRenderer, options: ContextGuardOptions = {}): ContextGuard {
  const { onGone, onRestored, waitMs = 4000, retryMs = 2000 } = options;
  const gl = renderer.getContext();
  const canvas = renderer.domElement;
  const hasDocument = typeof document !== 'undefined';
  let lost = false;
  /** False after dispose(): wrappers that something else wrapped since stay in the chain, doing nothing. */
  let live = true;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stopTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  // The wait only counts while the page is visible.
  const arm = () => {
    stopTimer();
    if (!lost || !onGone || (hasDocument && document.hidden)) return;
    timer = setTimeout(function check() {
      timer = undefined;
      if (lost && gl.isContextLost() && onGone() === false) timer = setTimeout(check, retryMs);
    }, waitMs);
  };
  const isLost = (): boolean => {
    if (!live) return false;
    if (!gl.isContextLost()) {
      lost = false;
      return false;
    }
    if (!lost) {
      lost = true;
      arm();
    }
    return true;
  };
  const onLost = () => void isLost();
  const onBack = () => {
    lost = false;
    stopTimer();
    renderer.shadowMap.needsUpdate = true;
    onRestored?.();
  };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onBack);
  if (hasDocument) document.addEventListener('visibilitychange', arm);

  const render = renderer.render, compile = renderer.compile, compileAsync = renderer.compileAsync;
  // fixed parameters rather than ...rest: no array per call
  const guardedRender = function (this: WebGLRenderer, scene: Parameters<Render>[0], camera: Parameters<Render>[1]) {
    if (isLost()) return;
    try {
      render.call(this, scene, camera);
    } catch (e) {
      if (!isLost()) throw e;
    }
  } as Render;
  const guardedCompile = function (this: WebGLRenderer, scene: Parameters<Compile>[0], camera: Parameters<Compile>[1], target?: Parameters<Compile>[2]) {
    if (isLost()) return new Set<Material>();
    try {
      return compile.call(this, scene, camera, target);
    } catch (e) {
      if (!isLost()) throw e;
      return new Set<Material>();
    }
  } as Compile;
  const guardedCompileAsync = function (this: WebGLRenderer, ...a: Parameters<CompileAsync>) {
    if (isLost()) return Promise.resolve(a[0]);
    return compileAsync.apply(this, a);
  } as CompileAsync;
  renderer.render = guardedRender;
  renderer.compile = guardedCompile;
  renderer.compileAsync = guardedCompileAsync;

  return {
    get lost() {
      return isLost();
    },
    dispose() {
      live = false;
      lost = false;
      stopTimer();
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onBack);
      if (hasDocument) document.removeEventListener('visibilitychange', arm);
      if (renderer.render === guardedRender) renderer.render = render;
      if (renderer.compile === guardedCompile) renderer.compile = compile;
      if (renderer.compileAsync === guardedCompileAsync) renderer.compileAsync = compileAsync;
    },
  };
}
