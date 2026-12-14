---
name: visual-juice-vfx
description: Optional event-driven visual and audio feedback with reduced-motion support.
---

# Visual Juice & Event-Driven Contact VFX

## Drive feedback from gameplay contacts

When using contact effects, emit each meaningful contact once from the simulation and let presentation systems consume it. The fixed-step tick, position, normal, velocity, and intensity give effects and audio the information they need to synchronize and replay.

```ts
const landingContact = {
  kind: "land",
  tick: 240,
  position: [14, 0, -8],
  normal: [0, 1, 0],
  velocity: [6, -4.5, 0],
  speed: 7.5,
  surface: "snow",
  intensity: 0.6,
} as const;
```

Use the example only for an actual landing after leaving the ground. For a different interaction choose its own event or direct state change. A pose, surface response, particle system, sound or HUD change can communicate an outcome. Decide which channels suit the work. Camera motion and pauses are optional.

Reuse bounded pools for particles and trails. Reset state on restart, detach subscriptions, and strictly dispose GPU resources and Web Audio nodes when a scene ends.

## Inspect the action frame

Run `pressmake_verify` with `action: "playtest_candidate"` and compare the before and after frames at desktop and portrait sizes. Check the subject silhouette, the active goal, hazard telegraphs, and the sightline through the center of the screen. Adjust placement, timing, and size until effects read at the gameplay camera. Keep background and effect contrast subordinate to interactive objects.

Match the creator's art direction. Honor reduced-motion settings by removing camera roll, rapid field-of-view changes, motion blur, and screen shake. Honor reduced-flash settings and preserve essential feedback through color, shape, position, and sound.
