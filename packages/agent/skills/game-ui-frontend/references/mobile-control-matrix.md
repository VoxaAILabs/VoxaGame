---
name: mobile-control-matrix
description: Examples of thumb reach, gesture recognizers and orientation-specific controls.
triggers: [mobile, touch, gesture, portrait, landscape, hud, controls, thumbstick, 触控, 手势, 摇杆]
---

# Mobile control options

## Genre × Orientation Matrix
| Genre / Mechanic | Portrait (`390×844`) | Landscape (`844×390`) |
|---|---|---|
| Puzzle, Cozy, Builder | `direct-manipulation` (tap/drag on board, tap-select/place alt) | `direct-manipulation` + slim contextual tool tray |
| Cards, Turn Tactics | `direct-manipulation` (bottom hand drag to target + tap alt) | `direct-manipulation` (wide hand, target preview past finger) |
| 3D Fighter / Duelist | `one-thumb-gesture` (0 stick, max 1 charged Special orb) | `split-gesture-fighter` (left guard/evade/dash, right combo/heavy, <= 2 specials) |
| Racer / Lane Runner | `one-thumb-drag-steer` (relative drag from origin) | `steer-zones` (left/right hold zones + contextual boost/brake) |
| 360° Action RPG / Shooter | `one-thumb-drag-steer` or `direct-manipulation` | `floating-stick-minimal-arc` (ephemeral stick + <= 3 aimable arc buttons) |
| Platformer / Rhythm | `one-thumb-gesture` or direct lane targets | `steer-zones` + jump or direct lane targets |

## Recognizer Tuning Defaults
- Swipe travel threshold: `18–28` CSS px (default `22px`).
- Hold delay threshold: `140–180` ms (default `160ms`).
- Drag-back-to-cancel dead-zone: `14px` around origin or invalid drop target.
- Cross-up safety: sample fighter facing direction ONCE at `pointerdown` and lock it for that `pointerId`.
- Fixed-tick safety: queue complete down+up pulses in `drainTickActions()` so rapid taps between simulation steps are never dropped.

## Check the selected controls

Test each supported orientation at its actual size. Keep critical targets visible under the finger. Check reach, focus, cancellation and multi-touch conflicts. For a declared stricter profile such as `fighting-ui-v1`, verify its specific HUD, motion and occlusion checks on real frames.
