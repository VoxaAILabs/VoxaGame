---
name: game-playtest-qa
description: Verify real actions, state changes, visuals and recovery on desktop and touch.
---

# Playtest

Use the available host tools on this candidate. If `pressmake_verify` supports `play_session`, use `sessionAction` to `open`, `act`, `inspect`, `capture` and `close`. Close the session even after a failed action. On the legacy surface use its dedicated session action. A single viewport is useful for diagnosis.

- Start through player controls. Exercise the genre's main decision, confirm visible consequences against idle play and check cancellation or failure. Test later states, choices, endings and repeated restarts where applicable. Check held inputs, camera, state and collisions after reset.
- Inspect the action frame, a busy scene and transitions. Compare desktop 1280×720 and touch 390×844. Verify legibility, overlap, safe areas and reachable 44×44 CSS pixel controls. Inspect motion across frames and listen for missing or duplicated cues when audio is enabled.
- Resolve console and page errors, missing assets, blank or frozen frames, lost input and frame-time regressions. Confirm actual GPU submissions when required. Never synthesize measurements or claim hardware from a capability flag.
- For full verification run `playtest_candidate` without `viewports` so all host-selected targets run against unchanged files. Reverify after edits. Report failed checks, missing evidence and unsupported targets. A screenshot or successful build alone cannot prove playability.
