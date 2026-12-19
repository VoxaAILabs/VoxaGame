---
name: phaser-2d-game
description: Create original Phaser games with consistent simulation, responsive presentation and real input.
---

# Phaser 2D

Preserve the creator's constraints and existing game contracts. Choose procedural drawing, sprites, shaders or a combination to fit the world. Separate game state from rendering. Keep seeded decisions and collisions independent of display cadence. Drive audiovisual cues from real outcomes and clear transient state on restart.

## Presentation and interaction

Choose depth, camera movement and anchors for the action. Check silhouettes, frame alignment, transparent edges and collision fairness at play scale. For sprite swaps keep stable `assetSlotId` bindings and verify the previous version can be restored. See `references/live-growth-workflow.md` for optional async updates, exposure by action, layered sprite sockets and simulation markers.

Keep text separate from art. Place controls inside safe areas, with 44×44 CSS pixel touch targets and no overflow at 390×844 or 1280×720. Match keyboard, pointer and touch behavior. Clear held state on release, cancellation, blur and restart. Honor reduced motion and flash settings.

## Simultaneous controls

When controls can overlap, track them independently. A mouse emits pointerdown only on its first press and pointerup on its last release. Track `buttons` on pointermove too (left 1, right 2, middle 4), or use `bindMouseButtons(canvas, (buttons, pressed, released) => …)` from `@pressmake/game-sdk`. Clear on restart, cancel, blur and lock loss. Preserve independent touch IDs and keyboard aliases. Dispose listeners on teardown.

Test both release orders in `play_session`. For example, `{"type":"chord","codes":["MouseRight","MouseLeft"],"at":{"x":0.5,"y":0.5},"downMs":[0,250],"upMs":[900,700],"holdMs":900}` also works in `experienceProbe.desktop`. Mix key codes as needed. In the session add held samples before, during and after overlap, then sample release. Compare actual outcomes against each single control. For a supported pair add e.g. `"concurrent":{"heldCode":"MouseRight","actionCode":"MouseLeft","heldMetric":"bracing","at":{"x":0.5,"y":0.5}}` to `experienceProbe`. Expose a reversible held state and a separate `metric` for the action's result, such as a completed placement. Avoid substituting animation or a keyboard shortcut for that test.

## Optional helpers

Use `createJuice2D` for event effects or `createAudioDirector` for audio unlock, mute and measurement. With `createStageDirectEditBridge`, project live bounds, preserve stable IDs and acknowledge applied changes. Keep `src/config.json` valid and the existing `window.__PRESSMAKE__` bridge observable.

Exercise real start, input, consequences and restart on both viewports. Inspect the action frame and later states. Fix missing media, errors, blocked controls and visual regressions before rechecking.

## Offline modules

Prefer engine, SDK and relative imports. In `voxa.project.json` preserve entries, workers and style. New projects can start with `{"version":1,"entry":"src/main.ts","style":"src/style.css"}`. Map names to exact versions in `dependencyRequests` for host review. Only use approved, licensed SHA-256 locks in `dependencies`, including transitive imports. Never install or load parent or network packages.
