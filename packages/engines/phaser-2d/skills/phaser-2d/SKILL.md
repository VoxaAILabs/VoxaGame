---
name: phaser-2d-game
description: Create original Phaser games with consistent simulation, responsive presentation and real input.
---

# Phaser 2D

Preserve the creator's constraints and existing game contracts. Choose procedural drawing, sprites, shaders or a combination to fit the world. Separate game state from rendering. Keep seeded decisions and collisions independent of display cadence. Drive audiovisual cues from real outcomes and clear transient state on restart.

## Presentation and interaction

Choose depth, camera movement and anchors for the action. Check silhouettes, frame alignment, transparent edges and collision fairness at play scale. For sprite swaps keep stable `assetSlotId` bindings and verify the previous version can be restored. See `references/live-growth-workflow.md` for optional async updates, measured exposure, sprite sockets and simulation markers.

Keep text separate from art. Place controls inside safe areas, with 44×44 CSS pixel touch targets and no overflow at 390×844 or 1280×720. Match keyboard, pointer and touch behavior. Clear held state on release, cancellation, blur and restart. Honor reduced motion and flash settings.

## Optional helpers

Use `createJuice2D` for event effects or `createAudioDirector` for audio unlock, mute and measurement. With `createStageDirectEditBridge`, project live bounds, preserve stable IDs and acknowledge applied changes. Keep `src/config.json` valid and the existing `window.__PRESSMAKE__` bridge observable.

Exercise real start, input, consequences and restart on both viewports. Inspect the action frame and later states. Fix missing media, errors, blocked controls and visual regressions before rechecking.

## Offline modules

Prefer engine, SDK and relative imports. In `voxa.project.json` preserve entries, workers and style. New projects can start with `{"version":1,"entry":"src/main.ts","style":"src/style.css"}`. Map names to exact versions in `dependencyRequests` for host review. Only use approved, licensed SHA-256 locks in `dependencies`, including transitive imports. Never install or load parent or network packages.
