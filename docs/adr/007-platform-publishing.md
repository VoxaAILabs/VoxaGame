# ADR 007. Opt-in platform publishing

Accepted for item 581. This narrowly amends the [ADR 006 extension freeze](006-web-mainline-and-extension-policy.md).
Creators need a portable H5 upload and importable MiniGame projects for the same sealed work.
Keep the three default Web actions, all 15 legacy profiles (including scaffold warnings),
Godot and deployment providers unchanged. Require an explicit `kind: "platform-v1"` request.

| Target | Local scope | Owner and ongoing cost |
| --- | --- | --- |
| TapTap H5 | Three and Phaser static Web builds, root-entry game ZIP and separate store kit | Studio Host maintains archive, image and offline checks |
| WeChat MiniGame | Opt-in compiled JS subset only after adapter acceptance | Studio Host maintains bridge, compiler, quotas and fixtures |
| Douyin MiniGame | Independently gated compiled JS subset | Studio Host maintains package rules, bridge and fixtures |
| All targets | Session-bound native grants, tools and receipts | Desktop maintains trusted IPC, tool discovery and version probes |
| All targets | Optional actions and separate readiness states | Workbench maintains accessibility, localization and interaction tests |

## Trust and evidence

Inspection reads the seal without building, repairing, writing, launching tools or acquiring credentials.
Bind project, session, revision, CAS, digest, target, adapter and policy versions, configuration
(including selected images) and sorted file hashes. Reject stale plans. Only explicitly registered
pure adapters see verified bytes. Reject ambiguous paths, links, local configuration and secrets.
Restrict writes to a fresh directory under a native grant. Recheck creator distribution, lease
and revision under lock before committing verified bytes. Keep credentials in trusted tools or Main.

Require legacy regression and digest checks, reproducible bytes, and nested offline Chromium
playback with visible frames and real input on Pixel Dash and Reedlight Post for H5.
MiniGames additionally require package boundary, runtime and IDE tests. Repeat the affected
iOS and Android matrix on major tool changes. Until verified, label local output experimental.
Keep handoff, preview, upload, submission and live status separate. Require explicit consent,
newly verified private staging and corresponding receipts for remote actions. Formal submission
also requires the existing full publication gate. Local export never advances the published pointer.

Disable the affected target or engine on stale evidence, integrity failure, Web regression,
incompatible tool changes or loss of maintenance coverage. Withdraw its registration or entry
point while preserving existing releases, seals and legacy actions.
