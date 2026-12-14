---
name: combat-and-telemetry
description: Optional combat and locomotion helpers for clips, contact, pose and readable feedback.
triggers: [combat, fight, fighting, fighter, fighters, brawl, brawler, sword, swords, duel, melee, attack, attacks, enemy, enemies, boss, bosses, shooter, shoot, shooting, parry, hit-stop, hit stop, hitbox, hurtbox, flinch, knockback, humanoid, locomotion, character animation, walk cycle, run cycle, jumping, platformer, action rpg, soulslike, 战斗, 格斗, 打击, 敌人, 首领, 角色动画, 射击]
---

# three-3d-creator reference — Combat and character examples

## A. Character animation stack (bottom → top)
1. **Clips**: load GLBs through `loadActorWithContract` / `createHeroPresentation`; the loader keeps `gltf.animations` (`LoadedGlbAsset.animations`). Clone multi-instance skinned templates with `cloneCharacterVisual(template)` (`SkeletonUtils`) so each combatant owns an independent skeleton and `AnimationMixer`.
2. **Unified character controller & bone sockets** (fighters, ARPGs and MOBAs). Import from `@pressmake/three-runtime` or its `/actor-loader` entry.
   - `createCharacterAnimationController({ visualRoot, simulationRoot, clips, contract, clipMap, moves, contactBus, strictClipBinding: true })` runs a deterministic fixed-tick combat state machine (`ko` → `hit` → cancel-gated `light | heavy | special` → `block` → `idle | move | run`).
   - Drive each fixed step with `fighter.setLocomotion({ speed, guarding })`, `fighter.playAction({ kind, actionId })`, and `fighter.stepFixed({ tick, dt, hitStopped })`. With batched steps, supply an update at each hit-stop transition so elapsed time stays accurate. Active windows and `fighter.onMarker(...)` use simulation ticks. Publish confirmed hits via `fighter.confirmHit({ actionId, targetId, simTick })`; `ContactBus` receives the action ID, target ID and simulation tick once per action and target.
   - Three-tier automatic fidelity per slot reported by `fighter.getAnimationDiagnostics()`: `"clip"` (explicit `clipMap` / semantic match; `strictClipBinding: true` never guesses an arbitrary single clip as `idle`), `"procedural-rig"` (bounded bone poses for missing clips without overwriting active clip bones), and `"procedural-root"` (static GLB motion strictly on `presentationPivot` so `simulationRoot` physics/colliders stay untouched).
   - Unified sockets (`resolveActorSockets` / `fighter.attachToSocket("rightHand", weapon, localGrip)` / `fighter.getSocket("rightHand")`): resolves `"rightHand" | "leftHand" | "chest" | "head" | "leftFoot" | "rightFoot"` (explicit `socketMap`/`Socket_*` → unique bone → fixed rest local AABB anchor). `attachToSocket` returns an idempotent `detach()` handle without disposing shared assets; pass `fighter.getSocket("rightHand")` directly to `vfx.spawn/spawnCustom({ attachTo })`. Call `fighter.reset()` on round restart and `fighter.dispose()` on teardown.
3. **Low-level animation graph**: `createActorAnimationGraph(root, clips, options?)` binds semantic slots (`idle`, `walk`, `run`, `jump`, `fall`, `attack`, `hit`, `die`, `interact`; fuzzy names like `mixamo.com|Run`, `Walk_Loop`) for simpler non-combat actors.
4. **Procedural layer** (after the mixer): `createHumanoidPoseController` → `updateLocomotion(input, dt)` (stride-locked gait, zero drift when stationary), `enforceFootLock(left, right)`, `triggerHitStop(sec)`, `triggerHitFlinch(dir, intensity, sec)`; `solveTwoBoneIk` for hands on props; `createWeaponTrailRibbon` for swings.
5. Clip-less procedural heroes: `createStylizedArticulatedRig` + `createCharacterAnimationController` or pose controller.

## B. Optional hit feedback examples
| Tier | Hit-stop | Camera trauma | Flinch | Particles |
|---|---|---|---|---|
| Light (pickups, chip) | 45–60 ms | 0.12–0.2 | 0.3 | 6–10 |
| Medium (standard hit) | 70–90 ms | 0.3–0.45 | 0.6 | 12–16 |
| Heavy (finisher, boss) | 100–120 ms | 0.6–0.75 | 1.0 | 20–24 |
- Camera: `createFollowCamera3C(...).addTrauma(amount)` (squared falloff, exponential decay, respects `reducedMotion`). For on-foot/MOBA games prefer `createThirdPersonOrbitCamera` (spring-arm occlusion pull-in) or `createTopDownCamera` (look-ahead + bounds clamp; use `setDistance(d, { immediate: true })` / `reset(target, { distance })` to snap zoom with zero cold-start drift).
- Turnkey 3D combat juice (`@pressmake/three-runtime/combat-juice`): `createCombatJuicePack({ scene, fixedDt, seed })` bundles fixed-step-safe `CombatHitStopController`, pooled emissive hit-flash + elastic squash-stretch + knockback (`CombatActorFeedbackController`), 3-tier (`normal` / `heavy` / `ko`) instanced ground shockwave rings + spark pool + floating KO/damage stream (`CombatImpactVfxPool`), clamped `CombatCameraShake`, and 4-voice WebAudio SFX with built-in `AnalyserNode` (`getAudioTelemetry()`).
- Ground indicators & world-space HUD (`@pressmake/three-runtime/skill-indicators`, `@pressmake/three-runtime/world-hud-overlay`): `createGroundSkillIndicators(scene)` provides pooled line/circle/cone telegraphs, turret/hero range rings (`blue` / `gold` / `red`), and click-to-move ripples; `createWorldHudOverlay(container, camera)` projects segmented health/shield bars + status tags and directly consumes `combatJuice.getActiveFloatingFeedback()` while auto-hiding during `pressmake:capture-clean-cover`.
- Top-down arena/MOBA lighting & batching: pass `shellOptions: { lightingPreset: "arena-crisp" | "hero-daylight" | "twilight-clash" }` into `createOriginalThreeGame` / `createThreeGameShell` (or standalone `createArenaLightingRig` for custom shells), pair with single-draw-call `createContactShadowPool(scene)`, `applyCharacterRimReadability(material)`, and `mergeStaticProps(...)` (`/scene-dressing`) to eliminate duplicate light rigs and `PRIMITIVE_DRESSING_SPAM`.
- Freeze only combatants during hit-stop (not UI/camera); buffer inputs during the freeze and replay on resume.
- Trigger chosen cues from the same confirmed tick.

## C. Enemy readability
- Tune the wind-up to the reaction window and make different attack patterns distinguishable.
- Keep the hero unoccluded: register walls/props as camera `occluders`; use `createCutawayController` for interior/diorama shots.

See `three-runtime-api.md` for general telemetry, picking and audio. When using both combat feedback and a separate audio bridge, route an event through one audio owner and dispose both helpers on teardown.
