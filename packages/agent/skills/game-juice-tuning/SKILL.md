---
name: game-juice-tuning
description: Tune responsive input, motion and sound with replay comparisons.
---

# Feedback tuning

Choose one action and identify when the player should perceive its outcome. Compare the same input, seed, scene and viewport before and after a change. Check `behaviorSummaries` against idle and read `behaviorDeltas` as candidate minus baseline. Confirm the first sampled state change on a native action frame. Distinguish browser frame intervals from renderer submission times. Missing samples leave a gap in the comparison. Measure response delay, duration and recovery. Preserve input buffering and cancellation during transitions.

- Try animation, sound, particles or a change in the interface. Use shake, hit-stop or an acceleration curve only if it improves the intended rhythm. Keep essential information visible under reduced motion and reduced flash.
- For discrete simulation steps, interpolate related moving elements at the same presentation time and clear interpolation history on restart.
- When using sound, unlock on a gesture, respect mute, avoid clipping and release nodes. Keep temporary effects bounded.
- Expose useful tuning values with valid ranges and steps. Keep run-specific changes separate. Compare desktop and touch frames and replay after restart.
