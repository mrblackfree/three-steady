# Changelog

## Unreleased (0.1.0)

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
