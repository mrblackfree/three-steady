# Changelog

## Unreleased

Fixes:

- `GpuSweeper` counts `scene.background` and `scene.environment` as in use. Before, a data texture there (an HDR map, say), or an image texture with `images: true`, was disposed every `idleSeconds` and uploaded again; an environment also had its PMREM map made again each time.
- `keepPrograms` with `keepShaderSources`: past `maxShaderSources`, the shader text disposed longest ago makes room for the new one (before, the first 64 texts were kept for good and later ones never). A kept `ShaderMaterial` is disposed for real once no material with its text has been disposed for `idleMs`, and by `releaseIdle()`; it no longer holds its uniforms and its program indefinitely.
- `singlePassGlows`: `forceSinglePass = true` set on a material that was already additive and depth-free stays true when its blending changes later. `toJSON()` writes only the value you set, not the rule's.

Lag fixes (found in two performance reviews with GPT-6.3 Astra, the second one of these fixes; each checked against three.js r186/r187 and in a browser):

- `GpuSweeper.watch` counts every geometry the renderer draws as in use, and never sweeps meshes three.js draws outside the scene graph. Before, three.js's own background plane or box (a `scene.background` texture) had its geometry disposed after `idleSeconds`, and since three.js uploads it only once, the background was not drawn again until the page reloaded.
- `GpuSweeper` disposes a large batch `disposePerUpdate` (default 24) per update instead of all in one frame; one that is drawn or seen again before its turn is skipped. It also counts `scene.overrideMaterial`, textures three.js keeps on objects (bone, instancing-morph and batching textures, a spot light's `map`) textures in uniform arrays (gaps included) and structs, and those of `customDepthMaterial` / `customDistanceMaterial` as in use, so they are no longer disposed and uploaded again over and over. `stats()` gains `pending`.
- `keepPrograms`: a program counts as idle from the moment its last material lets go of it. Before, it was checked only every `sweepMs`, so a program used and dropped between two sweeps looked idle all along and could be deleted, then linked again. Idle programs are let go one at a time, at most one per frame (three.js walks its whole vertex-array table and every geometry for each); `releaseIdle()` still lets all go. New programs are found without rescanning the whole list. Shader texts kept by `keepShaderSources` are kept per renderer: a text kept for one renderer no longer stops another from keeping its own, and one kept before a lost context is replaced by the next. `releaseIdle()` lets go of its own renderer's texts only.
- `CompileBudget` gives turns only to materials on objects in the camera's view. Before, a material out of view took a turn, compiled nothing and was then free for good, so turning the camera to many of them compiled them all in one frame. It looks at objects as three.js is about to draw them (world matrices of this frame, LOD levels, array materials through their groups, `scene.overrideMaterial`), and a material that had its turn but was not drawn waits behind the others, so it can no longer hold them up for good. With an `ArrayCamera` or in WebXR every material counts as in view. `waiting` counts materials in view.
- `warmScene` draws only the material being compiled in each warm-up frame, skips materials out of view (they compiled nothing and used up frames), and no longer rescans its list with `includes()` (quadratic in the number of materials).
- `SpriteBatch` copies its sprites when `render()` updates the world matrices, before three.js uploads buffers. Before, it copied them during the draw, after the upload, so every frame showed the sprites where they were the frame before and a new batch's first frame showed nothing. Only buffers whose values changed are uploaded, and a batch with one texture reads one texture per pixel.
- `touchRecent` moves an entry to the end without walking the whole map first. (Loop over a copy of the keys if you touch entries while looping.)
- `guardContextLoss`, `keepPrograms`: their `render` / `compile` wrappers no longer build an argument array per call, and a disposed guard that something else wrapped stays inert. `GpuSweeper` and `keepShaderSources` put prototype methods back only if nothing wrapped them since.

Remaining lag fixes:

- `CompileBudget` also spreads first uploads: geometries and textures going to the GPU for the first time, `uploadBytesPerFrame` (new option, default 4 MiB) a frame. It also spreads programs three.js makes again for a material that already has one: after `needsUpdate`, when the number of lights changes, when an object is the first skinned, instanced, batched or morphed one of a material, and when the material is first drawn with a scene's fog or environment. Each of those counts as one program (a transparent double-sided material as two), and a material's turn brings its new textures within the upload limit (shader uniforms, struct members included). Before, all of those came in one frame. Light counts are kept per scene, and a budgeted render inside another render keeps the outer frame's limits. Materials out of view are no longer hidden, so they keep casting shadows. Call `before()` / `after()` also while the budget is not running: that is how it learns which geometries the renderer has uploaded.
- `keepPrograms` no longer links a program of its own at start: it learns three.js's material dispose handler from the first materials three.js compiles (the listener on all of them, so the shadow map's listener on alpha-tested casters is never taken for it).
- `GpuSweeper` looks again before each part of a large batch it disposes (with `watch` at every draw, textures included; without it, every quarter second), so something that comes back while it waits is kept instead of disposed and uploaded again.
- `SpriteBatch` removes a sprite without searching its list (the others keep their order).
- `preventPullToRefresh` reads the layout only once a touch moves, and only for elements styled to scroll: taps and drags over the canvas force no layout.

More lag fixes (a third review with GPT-6.3 Astra):

- `CompileBudget`: all the renders of one frame (the world, a HUD, a minimap: one `requestAnimationFrame` callback) share `perFrame` and `uploadBytesPerFrame`; before, each render had its own, so two scenes compiled twice as much. After `stop()`, whether anything still waits is decided at the end of a frame, in every scene drawn in the last second (the frame's own scenes always count, however long it took): a scene with nothing new (the world or a HUD) no longer ends the budget while another one still waits. A transparent double-sided material (two programs) no longer takes a frame's last one.
- `CompileBudget`: a material whose new textures are over `uploadBytesPerFrame` together gets them uploaded ahead of its turn with `renderer.initTexture`, as many a frame as fit; before, they all went in the frame of its turn. A texture three.js turns out not to sample is not counted again for that material until the material changes (before, two materials sharing it could hold up a third for good, and a transparent double-sided material drawn twice a frame counted its own again every frame). A texture whose image three.js cannot read yet is not counted until it changes. `diffuseRoughnessMap` (three.js r187) counts as a texture slot here and in `GpuSweeper`.
- `CompileBudget` looks at each material once per render instead of once per object, updates the world matrix of an object it decides about only up to the first ancestor already updated this frame, and finds the newest light setup only when lights change. Static children (`matrixAutoUpdate = false`) of a moved parent are now seen where three.js will draw them; before, they could all compile in one frame. It no longer holds on to a scene's objects between frames, nor to scenes not drawn for a second.
- `warmScene` draws one object a frame with only the material being compiled: before, every object on that material was drawn, uploading their geometries in that frame. Each kind of object a material without a program is on (plain, instanced, skinned, batched, morphed) is compiled in a frame of its own; before, those were compiled together in the first frame. Objects added while it warms are hidden too, and every object is put back even if a render throws or objects share one `Layers` object.
- `keepPrograms` lets go of idle programs one at a time, at most one a frame, and also when over `maxIdle` between sweeps. The `releasePerSweep` option added after 0.1.0 is gone.
- `GpuSweeper` spreads a look through a large scene over several updates (1,000 objects each), waits one update before disposing the first part of a batch, so the frame drawn in between counts, and with `watch` no longer looks through the scene again every quarter second while a batch goes. Something queued and then seen or drawn again is kept, however long the next look takes, and new finds no longer hold back the disposal of older ones. With `watch`, textures uploaded by `renderer.initTexture` are noted too. While only geometries wait, a draw costs one map look-up as before; while textures wait, a draw reads only the texture slots its material has.
- `SpriteBatch` uploads only the changed part of each buffer, from the first changed sprite to the last (whole buffers once two renderers draw it).
- `touchRecent` passes over at most 32 loading entries per call and moves them behind the others: a cache full of them stays cheap, and loads that never finish no longer keep everything behind them.

## 0.1.0 (2026-12-05)

First version, taken from the three.js code of You and Me Level Up:

- `guardContextLoss`: survive a lost WebGL context instead of freezing.
- `keepPrograms` / `ProgramKeeper`: keep shader programs linked after their materials are disposed.
- `CompileBudget` and `warmScene`: spread shader compiles over frames.
- `GpuSweeper`: dispose geometries and textures the scene stopped using.
- `touchRecent`: most-recently-used eviction for any `Map`.
- `SpriteBatch` / `BatchSprite`: many sprites in one draw call.
- `singlePassGlows`: one pass for additive, depth-free double-sided materials.
- `rollPointLights`: point lights in a shader loop, about half the compile time.
- `fastBoneTransform`: allocation-free `SkinnedMesh.applyBoneTransform` for three.js r186 and earlier.
- `preventPullToRefresh`: stop iOS pull-to-refresh without stopping scrollable panels.
- `isAppleTouch`: iPhone / iPad detection, including iPads that report a Mac user agent.
