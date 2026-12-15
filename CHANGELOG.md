# Changelog

## Unreleased

Fixes:

- `GpuSweeper` counts `scene.background` and `scene.environment` as in use. Before, a data texture there (an HDR map, say), or an image texture with `images: true`, was disposed every `idleSeconds` and uploaded again; an environment also had its PMREM map made again each time.
- `keepPrograms` with `keepShaderSources`: past `maxShaderSources`, the shader text disposed longest ago makes room for the new one (before, the first 64 texts were kept for good and later ones never). A kept `ShaderMaterial` is disposed for real once no material with its text has been disposed for `idleMs`, and by `releaseIdle()`; it no longer holds its uniforms and its program indefinitely.
- `singlePassGlows`: `forceSinglePass = true` set on a material that was already additive and depth-free stays true when its blending changes later. `toJSON()` writes only the value you set, not the rule's.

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
