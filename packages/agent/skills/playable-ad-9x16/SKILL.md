---
name: playable-ad-9x16
description: "9:16 vertical mobile playable-ad craft: instant 3-second hook, one-thumb drag steering, bold numeric gates/affordances, and lightweight offline HTML hygiene."
---

# 9:16 Portrait & Playable Ad Craft

Use the requested aspect ratio and delivery budget. Make the main action obvious and reachable, test the payoff and recovery, and keep active touch areas clear of the player's sightline.

## Offline Playable Bundle Hygiene
- Check the target network’s size limit. Consider compact sprites and procedural WebAudio/WAV synth via `pressmake_audio` (`action: "procedural"`). On the legacy surface use `pressmake_generate_audio` for the same WAV synthesis.
- Never load external CDNs, remote fonts, or third-party scripts; all assets must resolve cleanly from relative `./assets/` paths so single-file offline HTML export works identically under `file://` and MRAID containers.
- Clear active pointer/drag state cleanly on `pointercancel`, `pointerup`, `blur`, and restart so mobile touch gestures never stick.
