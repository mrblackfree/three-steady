# three-steady

[![CI](https://github.com/mrblackfree/three-steady/actions/workflows/ci.yml/badge.svg)](https://github.com/mrblackfree/three-steady/actions/workflows/ci.yml)

**Keep three.js games steady on phones.** Fixes for iOS WebGL crashes, shader-compile hitches and GPU memory growth.

All of it comes from [You and Me Level Up](https://nrnrlv.com) (너랑나랑 레벨업), a 3D MMORPG built on three.js that runs in the browser and ships as iOS, Android and desktop apps. Every module solved a problem we measured in that game. The numbers below come from there.

![The demo: 400 glows in one draw call, one-pass portal rings, eight point lights in a loop, effects that never link a shader twice](docs/demo.png)

```sh
npm install three-steady
```

`three` is a peer dependency (r160 or newer; tested with r186 and r187). Importing the package does nothing by itself: every fix is a function you call.

## Quick start

```js
import * as THREE from 'three';
import {
  isAppleTouch, singlePassGlows, rollPointLights, fastBoneTransform,
  guardContextLoss, keepPrograms, GpuSweeper, preventPullToRefresh,
} from 'three-steady';

// Global patches: once, before you create materials.
singlePassGlows();
rollPointLights();
fastBoneTransform(); // does nothing on three r187+, which fixed it upstream

const renderer = new THREE.WebGLRenderer({ antialias: true });
guardContextLoss(renderer, { onGone: () => { saveGame(); location.reload(); } });
keepPrograms(renderer);
const sweeper = new GpuSweeper({ images: isAppleTouch() }).watch(renderer);
if (isAppleTouch()) preventPullToRefresh();

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  sweeper.update(scene, clock.getDelta());
  renderer.render(scene, camera);
});
```

## What is inside

| Module | Problem it solves | Measured in the game |
| --- | --- | --- |
| [`guardContextLoss`](#guardcontextloss) | A lost WebGL context throws inside `render()` before three.js notices, and the game freezes for good | Frozen title screen on iPhones |
| [`keepPrograms`](#keepprograms) | Disposing the last material of a shader deletes its program, so the next effect links it again mid-frame | A raid linked 186–249 programs every 40 s, 5–560 ms each |
| [`CompileBudget`](#compilebudget--warmscene) | A frame that compiles a dozen shaders can take seconds; iOS kills the page | 14 programs in the first frame of a level; iPhones lost the page about every other try |
| [`warmScene`](#compilebudget--warmscene) | A second renderer (portrait, minimap) compiles all its shaders in its first frame | 16 programs, 3.9 s in WebKit |
| [`GpuSweeper`](#gpusweeper) | Geometries and textures taken out of the scene stay on the GPU until `dispose()`, which games rarely call | About 250 MB that nothing drew any more on an iPhone-sized page |
| [`touchRecent`](#touchrecent) | Model caches that never forget anything | About 3 MB/s of growth in a busy town |
| [`SpriteBatch`](#spritebatch) | Every `THREE.Sprite` is its own draw call | Sprites were 49 of 122 draw calls in town |
| [`singlePassGlows`](#singlepassglows) | Transparent double-sided materials are drawn twice and look up their program twice | About 2,000 program look-ups a second, about 5 % of a phone frame |
| [`rollPointLights`](#rollpointlights) | three.js writes out the point-light loop once per light, so shaders compile slowly (on Windows the most) | Compile time halved: 179 → 91 ms for MeshStandardMaterial |
| [`fastBoneTransform`](#fastbonetransform) | `SkinnedMesh.applyBoneTransform` allocates on every call in r186 and earlier | WebKit page memory 572 MB → 1,180 MB while a town loaded |
| [`preventPullToRefresh`](#preventpulltorefresh) | iOS reloads the page when a swipe pulls the page down, even through panels | One iPhone reloaded the game 4 times in 16 minutes |

---

### guardContextLoss

```ts
guardContextLoss(renderer, {
  onGone?: () => boolean | void, // the context stayed lost: save and reload, say. Return false for "not now"
  onRestored?: () => void,
  waitMs = 4000,                 // how long it may stay lost while the page is visible
  retryMs = 2000,                // how often onGone is asked again after "not now"
}): { readonly lost: boolean; dispose(): void }
```

When the system takes the GPU away, `gl.isContextLost()` turns true at once, but three.js only learns about it from the `webglcontextlost` event a task later. A frame that needs a new shader program in between passes `null` to `gl.shaderSource`. Safari throws, the exception leaves your animation loop, and the game never draws again. The guard skips `render`, `compile` and `compileAsync` while the context is lost and swallows exceptions the loss caused. A render cut short that way gets back what three.js changes for a part of a render and puts back at its end: the render target it started with (three.js would otherwise go on drawing into a shadow map), the renderer's `toneMapping` and the camera's `viewport` (the transmission pass). When the context comes back it selects the render target again (so three.js makes its framebuffer on the new context) and asks for the shadow maps to be drawn again in the first render of each scene: each light's drawn on request only (`shadow.autoUpdate = false`), and the renderer's when `shadowMap.autoUpdate` is off. `CompileBudget` and `warmScene` see these requests, so a shadow they draw with casters held back is asked for again. If the context does not come back while the page is visible, it calls `onGone`. Two things it cannot put back: a transparent double-sided material that three.js was drawing in two passes when the loss threw keeps the `side` of that pass (three.js switches it around the two draws; set it back in `onRestored` if you use such materials), and each render the loss cut short leaves its render list on three.js's internal stack, holding that frame's objects until the renderer is disposed.

### keepPrograms

```ts
const keeper = keepPrograms(renderer, { maxIdle = 96, idleMs = 600_000, sweepMs = 2000, keepShaderSources = true, maxShaderSources = 64 });
keeper.stats();       // { on, held, idle, made, freed }
keeper.releaseIdle(); // let all unused programs go now, e.g. when leaving a level for good, behind a loading cover
keeper.dispose();
```

Every program gets one extra holder: a bare material that three.js's own bookkeeping lists as using it. A program therefore outlives the materials that used it, and the next material with the same shader picks it up instead of linking it again. Idle programs are released through three.js's normal path: the oldest first past `maxIdle`, or after `idleMs`. A program is idle from the moment its last material lets go of it, even between two sweeps. Deleting a program makes three.js walk its whole vertex-array table and all its geometries, so idle programs are let go one at a time, at most one per frame (all the renders of one `requestAnimationFrame` callback count as one frame); a game that makes new programs faster than that keeps more than `maxIdle` for a while. For `ShaderMaterial`, one drawn material of each shader text is kept alive when disposed, per renderer, because three.js finds those programs by ids of the shader text. At most `maxShaderSources` texts are kept: a new one makes room by letting go of the text disposed longest ago. A text no material has been disposed with for `idleMs` is let go too, since a kept material still holds its uniforms, textures included. `releaseIdle()` lets all of them go.

The keeper links no program of its own: it learns three.js's material dispose handler from the first material three.js compiles after the keeper starts, and holds programs from then on (those linked before are held as well). It uses three.js internals (`renderer.info.programs`, `renderer.properties`). If they are missing it turns itself off (`stats().on === false`).

### CompileBudget / warmScene

```ts
const budget = new CompileBudget({ perFrame = 2, slowFrameMs = 160, uploadBytesPerFrame = 4 MiB });
budget.start();                       // a level starts loading
// every frame, also while the budget is not running (it learns how the renderer marks uploaded geometries):
budget.before(renderer, scene, camera);
renderer.render(scene, camera);
budget.after();
budget.stop();                        // ends once nothing in view (or held back from a shadow) waits, in any scene drawn in the last second

await warmScene(portraitRenderer, portraitScene, portraitCamera); // resolves with how much renderer.info.programs grew
```

While the budget runs, a frame may draw only `perFrame` materials that need a new program, chosen among those on objects in the camera's view. That is a material with no program yet, and also one whose program three.js has to make again: after `needsUpdate`, when the number of lights changes (lit materials), when the shadow map type or the number of light probe grids changes (three.js makes every material's program again then), and for one object when it is the first of its kind with that material (skinned, instanced, batched, morphed) or the first in a scene whose fog or environment the material has not been drawn with. Each of those counts as one program (a transparent double-sided material as two, which waits for a frame with two left, or for a frame's start when `perFrame` is 1), and an object whose materials (groups) need several of those new kinds gets them in one frame or waits. New materials of one object (groups) can appear one after another. The others are hidden for that frame (`material.visible = false`, or the object's layers for a single object; neither changes a program) and get their turn in the next frames. Materials out of view are left alone (three.js does not draw them, and they keep casting shadows; but an object out of view whose material waits for its turn in view casts no shadow until then); when the camera turns to them, they come in `perFrame` at a time like the others. It also spreads first uploads: geometries, textures and an `InstancedMesh`'s instance buffers (with a colour buffer added later) going to the GPU for the first time, `uploadBytesPerFrame` a frame (a mesh's new geometry and instance buffers go together, also for a shadow caster out of view that three.js will draw into a shadow map, whose new textures for it (`displacementMap`, and `map` and `alphaMap` when alpha-tested or when its `customDepthMaterial` alpha-hashes) go ahead of it with `renderer.initTexture`; one held back casts no shadow until its turn, and a shadow drawn only on request (`needsUpdate`) is asked for again right before that scene's next render while anything is held back; a caster three.js turned out not to draw is counted again after 60 renders, then 120, then no more in that run; the first of each frame always goes; a material's turn brings its textures within the same limit, and a material whose new textures are over the limit together gets them uploaded ahead of its turn with `renderer.initTexture`, as many a frame as fit, at least one; a texture three turns out not to sample is not counted again for that material, and one whose image three cannot read yet is not counted until it changes). All the renders of one frame (those made in one go, as in one `requestAnimationFrame` callback: the world, a HUD, a minimap) share its limits; drawing the same scene again starts a new frame. After `stop()`, whether anything still waits is decided at the end of a frame, so a scene drawn later in it counts. A transparent double-sided material's version moves on twice each time any renderer draws it; the budget notes where each render it sees leaves it, so other renderers' draws alone do not count as a change, but one that draws it without the budget moves it on unseen, and that counts as a change (the material keeps getting turns): let every renderer that draws such materials go through the budget. Light counts are kept per scene, so one budget can serve several scenes (a material drawn under another scene's lights gets a turn when three.js may need a new program for this scene's), what it knows of programs and uploads is kept per renderer, so one budget can serve several renderers too, and a budgeted render inside another (to a target, from `onBeforeRender`) is left alone: what it draws compiles and uploads at once, and what the outer frame held back stays hidden in it. Use it around moments that bring many new materials at once, typically behind a loading cover. It looks at objects as three.js is about to draw them (world matrices of this frame, static children of a moved parent included, LOD levels, array materials through their groups); a material that had its turn but was not drawn waits behind the others, and after three such turns is let be. An `ArrayCamera` is culled as three.js culls it (r187 and later: with each of its cameras). In WebXR every object on the camera's layers counts as in view, since three.js sets the XR cameras up during the render. It does not spread the scene's `overrideMaterial`, a light change (a light probe grid added or baked included) in the very frame the budget starts, a program made under another scene's lights before the budget ran, in a scene whose lights it has not learned yet (it learns them from the frames it draws), a new program for a reason three.js keeps no record of (tone mapping or colour space of a different render target, clipping planes), an `InstancedMesh` colour buffer added before the budget first saw the mesh drawn, the depth programs three.js compiles for the shadow pass, textures in a `customDepthMaterial`'s (or `customDistanceMaterial`'s) own uniforms, objects only on a shadow camera's own layers, the index of a geometry that went up while its object's material waited for its turn (three.js uploads an index only when it draws the object), textures three.js makes for objects (bone textures, an `InstancedMesh`'s morph texture, a `BatchedMesh`'s), or, before the budget has seen a renderer upload its first geometry (or instanced mesh), new ones that already carry a dispose listener of your own. `warmScene` compiles a scene about one program per frame (a transparent double-sided material is two, and shadows or a background can bring their own) by drawing it into its renderer's canvas, one object at a time with only the material being compiled shown, so no other object's geometry is uploaded with it (objects added meanwhile are hidden too, and one removed meanwhile, or whose group was, is stood in for by another of its material and kind, also when another kind of that material already got its program; objects that share one `Layers` object are drawn together). It shows the object by putting it and the lights the camera sees on a layer no object of the scene is on and having the camera see only that layer (no walk through the scene each frame; without a free layer, or with an `ArrayCamera`, it hides every other object instead). Objects added while it warms are taken off that layer for each frame, even with `layers.enableAll()`: it notes them through `Object3D.prototype.add`, which it wraps while it runs. A shadow drawn only on request is asked for again after each warm-up frame, so the scene's first real frame draws it with every caster. Each kind of object a material without a program is on (plain, instanced, skinned, batched, morphed) is compiled in a frame of its own; a material that already has a program is left to the scene's first draws.

### GpuSweeper

```ts
const sweeper = new GpuSweeper({ everySeconds = 6, idleSeconds = 75, images = false, sweepable?, disposePerUpdate = 24 });
sweeper.watch(renderer);                      // also catch what is uploaded (initTexture included) and dropped between two looks, and count every drawn geometry as in use
sweeper.update(scene, deltaSeconds, extra?);  // every frame; extra = objects alive but out of the scene for now
sweeper.stats();                              // { tracked, disposed, pending }
```

Every few seconds the sweeper notes the geometries and textures the scene uses: those of meshes and materials (shader uniforms too, also arrays and structs of them), `scene.background`, `scene.environment` and `scene.overrideMaterial`, and the textures three.js keeps on objects (bone, instancing-morph and batching textures, a spot light's `map`). One that has not been seen for `idleSeconds` is disposed. This is safe even if it comes back: three.js uploads it again on its next draw, so the worst case is one upload. A look through a large scene is spread over several updates (1,000 objects each), and something counts as unseen only if the whole look missed it; one that is queued and then seen or drawn again before its turn is kept. A large batch (a whole level left behind) is disposed `disposePerUpdate` at a time, not in one frame, starting one update after it is found, so the frame drawn in between counts; while it goes, whatever is drawn counts as in use at once with `watch` (a texture set only in `onBeforeRender` included), and without it the scene is looked at again every quarter second, so something that comes back before its turn is kept. With `watch`, every geometry the renderer draws counts as in use (a material drawn many times in one render is read at its first draw, or at every draw when the object or material has an `onBeforeRender` of its own; after a draw by an object with its own `onAfterRender`, which may put another texture back, the next draw is read too), and meshes three.js draws outside the scene graph (the background's plane or box) are never swept. An attribute or index that several tracked geometries hold (a glTF accessor or interleaved buffer two primitives share) goes to the GPU's bin only with the last of them, since three.js would delete the buffer the others still draw from; one that a geometry of the same batch holds stays when that geometry comes back or is kept. Holders are counted when a batch is found, so a geometry first drawn after that is not taken into account.

It sweeps geometries, canvas textures and large data textures, plus image textures if `images: true` (a good choice on phones) and any texture marked `userData.sweep = true`. It never sweeps render targets (their depth textures included, whatever `sweepable` says) or cube textures, nor anything marked `userData.keep = true`.

### touchRecent

```ts
touchRecent(map, key, capacity, isDone?, onDrop?): number
```

Turns any `Map` into a most-recently-used cache without changing its type. Call it when you use an entry: the entry moves to the end, and the oldest entries past `capacity` are dropped. `isDone` can protect entries that are still loading: a call passes over at most 32 of them and moves those to the end (a load counts as a use), so a cache full of loading entries stays cheap and loads that never finish do not keep the others; while many entries are loading it can hold more than `capacity` for a while. A call drops at most 16 entries (each one's `onDrop` may dispose a model), so after many loads finish together the cache gets back to `capacity` over the next calls. Loop over a copy of the keys if you touch entries while looping over the map.

### SpriteBatch

```ts
const batch = new SpriteBatch(texture0, texture1?, { capacity = 64, blending = AdditiveBlending, renderOrder = 0 });
scene.add(batch);
const s = batch.addSprite(color, opacity, textureIndex /* 0 | 1 */);
s.position.set(x, y, z); s.scale.set(w, h, 1); s.center.set(0.5, 0); s.material.opacity = 0.5; s.visible = false;
s.removeFromParent();
```

All of a batch's sprites are drawn as one instanced quad, so the whole batch is one draw call. They look the way three.js draws a `Sprite`: the same billboarding, size (with the batch's world scale), centre, colour, opacity, blending, fog, logarithmic depth and texture `offset` / `repeat` / `rotation`. `BatchSprite` can stand in for `Sprite` in code that only moves and fades it. It does not support rotation, raycasting or parenting, and each batch can use at most two textures. The sprites are copied into the batch when `render()` updates the world matrices, before three.js uploads buffers, so each frame draws them where they are in that frame (with `scene.matrixWorldAutoUpdate` off, call `batch.copySprites()` before `render()`); a batch under a hidden parent is not read, except under a hidden LOD level (three.js picks the levels after that). The quads are drawn from both sides in one pass, so a mirrored parent (`scale.x = -1`) does not cull them as it would a mesh's. Only the changed part of each buffer is uploaded again (from the first changed sprite to the last; whole buffers once a second renderer has the batch on the GPU, even one that uploaded it without drawing it, since each keeps its own copy), and a batch with one texture reads one texture per pixel. Removing a sprite costs no search; the others keep their order.

### singlePassGlows

```ts
singlePassGlows(): boolean        // once, before creating materials
isOrderIndependent(material): boolean
```

three.js draws a transparent `DoubleSide` material twice: back faces, then front faces. When the material is additive and writes no depth, the two passes give exactly the pixels of one, because addition does not depend on order. With this patch, `forceSinglePass` defaults to true for exactly those materials. Every other material keeps three's two passes, and setting `forceSinglePass = true` yourself still works, whatever the blending becomes later. `clone()`, `copy()` and `toJSON()` carry only the value you set, so a copy follows the rule by its own blending.

### rollPointLights

```ts
rollPointLights(): boolean   // once, before the first shader compiles
unrollPointLights(): void    // for A/B comparisons
```

This rewrites three's `lights_fragment_begin` shader chunk so point lights are lit in a real loop instead of one written-out copy per light. The image is identical (the self-test compares pixels) and compiles in about half the time. Measured with 11 lights in headless Edge on Direct3D 11 with no shader cache: MeshStandardMaterial 179 → 91 ms, skinned 164 → 78 ms, MeshLambertMaterial 55 → 37 ms, with the same GPU time per frame. If any point light casts a shadow, the program keeps three's own code. If the chunk is not one it recognises, the function returns `false` and changes nothing.

### fastBoneTransform

```ts
fastBoneTransform(): boolean     // true when patched, false when three.js does not need it
boneTransformAllocates(): boolean
```

In r186 and earlier, `applyBoneTransform` spreads a `Vector3` (`_baseVector.set( ...target, 1 )`), which allocates an iterator on every call. Measuring or baking skinned meshes calls it once per vertex. three.js r187 fixed this upstream. The patch applies the same arithmetic without the spread, and only on versions that still have it.

### preventPullToRefresh

```ts
const remove = preventPullToRefresh({ onHold?, decidePx = 3 });
```

The guard holds back (`preventDefault`) any drag that nothing under the finger can scroll in that direction, so the page itself never moves. It reads the layout only once a touch starts to move, and only for elements styled to scroll, so taps and drags over the game canvas force no layout. Panels and lists that can scroll still scroll. Taps, joysticks, text fields and pointer handlers are not affected. Use it as `if (isAppleTouch()) preventPullToRefresh()`.

## Things to know

- Some functions patch three.js prototypes (`singlePassGlows`, which also wraps `Material.copy` and `toJSON`, `fastBoneTransform`, `keepPrograms` with `keepShaderSources`, and `warmScene`, which wraps `Object3D.prototype.add` while it runs) or wrap renderer methods (`guardContextLoss`, `keepPrograms`, `GpuSweeper.watch`). Each checks what it patches and does nothing if three.js differs from what it expects. Each can be undone, except the global patches, which are meant to be installed once at start-up.
- `keepPrograms`, `CompileBudget` and `GpuSweeper` read three.js internals that have been stable for many releases. Run the self-tests (below) after a three.js upgrade.
- WebGPU (`WebGPURenderer`) is not covered. Everything here targets `WebGLRenderer`.

## Development

```sh
npm install
npm test                                  # unit tests (Vitest)
THREE_PACKAGE=three186 npm test           # the same tests against three r186 (also for check:browser, add-ons in three/examples/jsm included)
npm run check:browser                     # WebGL self-tests in a headless Chrome or Edge installed on this machine
npm run demo                              # the visual demo; /selftest.html runs the self-tests in your browser
npm run build
```

The browser self-tests check each claim against a control. Without the keeper both programs are linked again; with it both are reused. Without the guard the loss gap throws a `TypeError`; with it nothing throws. Point lights in a loop give the same pixels as three's code. A batch of 100 sprites is 1 draw call while 100 `Sprite`s are 100. A double-sided glow is 1 draw while glass is 2. The budget compiles at most 2 programs a frame, also when a light is added or a material meets an instanced mesh, and uploads at most its byte limit of new geometries, textures and instance buffers, also with two renderers or a material drawn under another scene's lights. A mesh drawn and dropped between two looks is still freed when the sweeper watches the renderer, and one that comes back while its batch is disposed is kept.

## License

MIT
