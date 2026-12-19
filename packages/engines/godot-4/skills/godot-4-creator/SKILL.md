---
name: godot-4-creator
description: Build and verify Godot 4 games for Web and desktop with GDScript.
---

# Press Make Godot 4 Creator

## 1. Project contract
- Read `project.godot` and `scripts/main.gd` or `Main.gd`. Keep Web `variant/thread_support=false`. Preserve `.uid`. Never edit `.godot/`.
- Keep gameplay in `scripts/*.gd`, tunables in `src/config.json`, root and mounts in `.tscn`. Originals use scene `main`.

## 2. Renderer profiles
| | Web / mobile (`gl_compatibility`) | Desktop (`forward_plus`, 4.7+) |
|---|---|---|
| Lighting | 1 shadowed `DirectionalLight3D`, ≤8 omni/spot, baked `LightmapGI` or ambient | SDFGI/VoxelGI, many shadowed lights |
| Post | `WorldEnvironment` glow + tonemap + fog only | SSR, SSAO, SSIL, volumetric fog, TAA |
| Reflections | `ReflectionProbe` / cubemap, fake planar via flipped camera only if cheap | Planar `SubViewport` mirrors, SSR |
- Lightweight projects (`lantern-hopper`, `puzzle-room-3d`, `blank`): `renderer/rendering_method="gl_compatibility"`.
- `forward-plus-3d`: desktop `forward_plus` (`msaa_3d=2`, `use_taa=true`, `use_debanding=true`) AND `rendering_method.web="gl_compatibility"` + `rendering_method.mobile="gl_compatibility"`.
- Gate SSR, SSAO, SSIL, SDFGI, volumetric fog and mirror `SubViewport` via `EnvironmentPresets.is_forward_plus_active()`. Preserve Web contrast via emission, fog color, rim light or `ReflectionProbe`.
- Shader kit (`templates/forward-plus-3d/shaders/`): `wet_asphalt`, `building_window`, `headlight_beam` (intensity 0.16–0.22), `nitro_flame`. Keep shaders compatibility-safe (no compute, no `hint_screen_texture` loops on Web).

## 3. WASM size awareness
- Budget ≈17 MB base, ≤96 kbps OGG music, WAV for short SFX, ≤1024² textures (VRAM compression on desktop, WebP on Web). Remove unused fonts/addons.
- Exclude `art-source/`, `*.blend` and docs. Prefer equivalent procedural assets over large GLBs.

## 4. Web bridge (zero eval)
Never `JavaScriptBridge.eval(...)`. Use `var bridge = JavaScriptBridge.get_interface("__PRESSMAKE_GODOT__")`: `getInitialSeedStr()`, `getTouchMask()`, `setTouchControlsVisible(visible)`, `getSelectedObjectId()`, `publishSnapshot(json_str)` each physics tick, `consumePendingPatch()`, `consumePendingCommand()`. The export already provides start/restart buttons; keep native state authoritative.
- Pointer/sandbox/puzzle games: `"touchControls": "none"` in `src/config.json` (or `bridge.setTouchControlsVisible(false)`) and verify real canvas click/drag changes — no fake action metrics.

## 5. Audio & scene contract
- Buses: `Master` → `Music` (-18 dB), `SFX` (-10 dB), `UI` (-12 dB); `AudioEffectCompressor` + `AudioEffectLimiter` on Master. Duck Music by 6–9 dB on big hits via tween.
- Web audio starts only after first input: defer `play()` until the first `InputEvent`, report `audioUnlocked` / `audioCueCount` in the snapshot.
- Snapshot `{schemaVersion:1, phase, sceneId, tick, seed, metrics, recentEvents, objects}`; phases `menu|playing|paused|upgrade|cleared|failed`; stable `objectId`s; deterministic restart.
- Juice: hit-stop via `Engine.time_scale` is global — prefer pausing only combatants (`process_mode`) for 45–120 ms; camera shake on `Camera2D.offset` / `Camera3D.h_offset` with trauma decay.

## 6. Verify
- Use `pressmake_godot` with `run_headless` and `export_web` or legacy `godot_run_headless` and `godot_export_web`. Raw `godot` requires `HOME` and `XDG_DATA_HOME` under `$TMPDIR`. Fix every `SCRIPT ERROR` and `Parse Error`.
- Native frames: `-- --capture-native-frames <outDir>` reports `[PRESSMAKE_GPU]`; host side `runGodotNativeGpuCapture` from `@pressmake/engine-godot-4` with `{ godotPath, projectDir, outputDir }` outside the project.
- Track the mouse mask independently of keys and touch. Clear on cancel, blur and restart. Test both release orders in `play_session` with `chord`, physical codes, MouseLeft/MouseRight/MouseMiddle, normalized `at`, `downMs`, `upMs` and held samples. Reuse in `experienceProbe.desktop` without samples. For supported pairs set `experienceProbe.concurrent` with `heldCode`, `actionCode`, reversible `heldMetric` and mouse `at`. Expose the independent result in `experienceProbe.metric`.
- `experienceProbe` coordinates are viewport-relative; supply a separate portrait touch sequence. Compare the Web frame against the Forward+ intent and fix fallbacks that lose the focal read.
