---
name: game-playtest-qa
description: Verify real actions, state changes, visuals and recovery on desktop and touch.
---

# Playtest

Use the available host tools on this candidate. If `pressmake_verify` supports `play_session`, use `sessionAction` to `open`, `act`, `inspect`, `capture` and `close`. Check `failedStep`, `firstError`, the resulting state and the attached frame together. Fix the earliest actionable fault. In refinement, an edit rebuilds the session on the next request. Use `replayOnRefresh: true` to repeat a completed input trace and continue with the returned session ID. Verify the new source and artifact identities. Close the session when finished.

- Start through player controls. Exercise the genre's main decision, confirm visible consequences against idle play and check cancellation or failure. Test later states, choices, endings and repeated restarts where applicable. Check held inputs, camera, state and collisions after reset.
- In refinement, match supplied scene references to gameplay composition, individual assets to their in-play silhouettes and UI to HUD frames. Treat uncalibrated 2D views as approximate. Fall back to the brief and numbered baseline when a reference is missing or disallowed. Recheck the most visible issue with the same seed, inputs, phase and viewport.
- Inspect the native frame at the closest normal view and during the interaction most likely to reveal a defect. Check selection edges, contact, clipping, small text and feedback against the idle view. Repeat the same action after each repair. Use `crop` in original pixels from the top left, checking `frameMetadata` for the delivered size and DPR. Use `screenshotMode: "compact"` for a quick scan.
- Compare desktop 1280×720, mobile 390×844 and mobile-landscape 844×390 as applicable. Verify legibility, overlap, safe areas and reachable 44×44 CSS pixel controls. Inspect motion across frames and listen for missing or duplicated cues when audio is enabled.
- Resolve console and page errors, missing assets, blank or frozen frames, lost input and frame-time regressions. Confirm actual GPU submissions when required. Never synthesize measurements or claim hardware from a capability flag.
- For full verification run `playtest_candidate` without `viewports` so all host-selected targets run against unchanged files. Reverify after edits. Report failed checks, missing evidence and unsupported targets. A screenshot or successful build alone cannot prove playability.
