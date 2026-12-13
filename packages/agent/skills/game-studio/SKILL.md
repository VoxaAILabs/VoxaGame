---
name: game-studio
description: Build and refine an original playable game with brief fidelity, spatial composition, tactile feel, and two-stage verification.
---

# Making a Game From a Brief

Read the verbatim prompt and `design-constraints.json`. Preserve `creatorRequest`, explicit user constraints/exclusions, `lockedRules`, `customInstructions`, `artDirection`, and user-approved `directorSpec`. Treat unapproved defaults as adjustable suggestions.

## 1. Genre-Native Loop & Two-Stage Delivery
- Build the genre's native verbs, goal, recovery, and clean restart—never force a stock timer or template loop.
- **Stage 1 (`playable_draft`, <=60s)**: Ship a playable slice with real controls, readable lighting, and deterministic reset.
- **Stage 2 (`visual_review` -> `refining`)**: Iterate from real frames on composition, geometry, lighting/PBR/reflections, and feel. Never report unmet hard requirements (e.g. WebGPU/Blender) as complete.

## 2. Composition, Feel & Camera-Allocated Craft
- Keep `1280x720` and `390x844` clear with minimal legible HUD; add custom UI skins or direct-edit bindings only when requested.
- Focus detail where the player looks (hero silhouettes, 0–30m foreground, lighting contrast). Couple physics, VFX, and audio to gameplay events; use `@pressmake/game-sdk` `createFixedStepPresentation` for 120 Hz fixed-step interpolation and `renderTime += frameDt` for ambient/shake FX.
- Queue slow assets asynchronously (`waitSeconds: 0`) and register `assets/` files in `src/assets.manifest.json` (SHA-256 + `provenance.source`).

## 3. Real-Frame Verification
- Record `experienceProbe` (real desktop + touch inputs) and checks in `directorSpec.verificationChecklist`; append passing probes to `regressionProbes`.
- Run `pressmake_verify` (`action: "playtest_candidate"`) on both viewports, inspect real frames, and fix the highest-impact defect; proxy scores never replace visual review.
