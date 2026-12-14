---
name: platformer-3c
description: "Platformer 3C craft (Character, Controls, Camera): coyote time, jump buffering, variable jump height, air dash feel, and fair platform geometry."
---

# Platformer 3C Feel & Level Craft

Consider a brief jump buffer before landing, grace after leaving a ledge and variable jump height. Tune them to the intended difficulty. Check edge cases at the real simulation step and clear buffered actions on cancellation, blur and restart.

Test gaps against actual reachable arcs, including any optional dash. Reveal landing areas early enough to make a decision. Keep controls and important ledges visible on desktop and 390×844 touch screens.
