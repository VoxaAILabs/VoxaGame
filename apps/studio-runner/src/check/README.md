# Studio check integration

Call `runCheck(request, { supervisor, trust, input }, signal)` from the trusted runner. Resolve the formal build, PlayManifest, device policy, input path, checker identity and pinned toolchain on the server. The incoming manifest digest is SHA-256 of the parsed PlayManifest in protocol canonical JSON. The runner also recomputes the sealed build digest from the file graph. Abort the signal on cancellation or loss of lease.

## Supervisor boundary

1. `stageCheck` receives the fixed launch plan and canonical job bytes. The plan's manifest digest addresses those bytes, including a fresh job challenge. Mount the plan's request JSON at `/input/request.json`, the exact job bytes at `/input/check.json` and the sealed files alone at `/input/artifact`. Keep all three read-only.
2. Enforce every field of `launchPlan("check", request)`, including a non-root disposable Linux namespace, no external network, a pinned checker image, resource limits, cancellation and process-tree cleanup. Run the fixed Node entry point. Chromium must be able to create sandboxed renderers. The checker inspects their Linux seccomp filters and no-new-privileges state. An unavailable sandbox cannot yield a passing check.
3. Collect only the bounded regular file `/out/check.json`. Return its SHA-256 as `outputDigest`. Independently observe the launch identity and sandbox state. Sign `attestationBytes({ task: "check", request, outputDigest, checkerIdentity, browserSandboxActive })` with the supervisor's Ed25519 key and encode the signature as unpadded base64url. Supply that attestation, signature and output bytes through `readAttestedOutput`. Never copy a game or job claim into a supervisor observation.
4. Keep the supervisor key and the separate receipt key outside the isolated job. Passing results and deterministic observed failures can have signed receipts. Only a passing receipt can qualify a release. The control plane persists `receipt.check` using the frozen StudioCheck schema and keeps the signed envelope for `canReuseReceipt`. Include the build ID for managed publication. Recheck publication permissions and current release state independently.

## Private rule diagnostics

Ship the shared gameplay rule contract, runner and its check image together before enabling authored contrasts. A fresh formal build can pass a schema-validated primary and contrast plan from its sealed design file. After ordinary play succeeds, the checker can use two fresh contexts in the same sandbox to deliver the declared key or tap sequences and compare scalar game metrics. Missing state, unsupported input, unavailable evidence and an unbound declaration leave the rule unverified. Artifact-only renewals never load private source.

The signed environment binds the plan digest, source manifest and device to the existing build, challenge and artifact. The Worker recomputes the plan from the sealed source before projecting a private result. This observation never grants or revokes boot, sharing or feed eligibility. New workspace clients request the optional summary with `x-studio-rule-checks: 1`. Keep the existing explicit repair confirmation and one-hour expiry.

## Browser probes

The local parent mounts the entry with `#voxaPlay=` followed by URI-encoded JSON containing the PlayMountConfig fields and `parentOrigin`. The child sends HELLO to that exact origin. READY transfers the port and echoes the HELLO request ID. Each independent control gets a new mount and challenge. The job challenge remains outside the game.

Feed input targets are normalized CSS coordinates in [0, 1). The default targets are `[data-voxa-start]`, a visible Start button or canvas, then `[data-voxa-action]` or canvas. A trusted action can specify a key, drag endpoint or second touch. Unsupported paths are unverifiable. Feed simulation observations read `__PRESSMAKE__.getSnapshot()` with tick, optional score and optional dtMs. Missing timing evidence cannot qualify for the feed. The checker hides the actual iframe and emulates the document visibility event with clocks running. It checks paused pixels, simulation counters, browser audio contexts and media elements. Headless results provide no physical GPU or device qualification.

Run the opt-in local fixture smoke after building the runner dependencies.

```sh
VOXA_CHECK_BROWSER_SMOKE=1 pnpm exec vitest run apps/studio-runner/test/check/browser.test.ts
```

## Reviewed feed plans

Policy `v1` selects a plan by sealed artifact SHA-256 and device profile. Review the controls before refreshing pins with [the official template runbook](../../../../scripts/web-studio/official-templates.md). Generic inputs remain available for supported capabilities. The checker never interprets manifest prose as code.

Keep three cold feed visits. The first withholds Start, the second starts but withholds the action, and the third delivers both inputs and runs the lifecycle. Boot alone takes one visit. Comparing unrelated visits after a different input history would hide no-op controls.

The checker retains the raw frame digests. Baseline and pause comparisons skip pixels with no RGB channel change above four. The baseline must stay below 0.5% of the viewport. Both the treatment motion and its difference from the no-input control must exceed an RGB sum of 32 per counted pixel, beat baseline by at least 16 pixels and reach twice its size. Pause requires unchanged tick and score, fewer than 0.25% changed pixels and no solid 8 by 8 high-contrast patch. The latter catches small HUD updates. The attested evidence schema requires all measurements. Upgrade checker and runner together with a fresh toolchain pin.

Use distinct challenges for boot on desktop and play on each of desktop and
portrait. Pass `profile` alongside `purpose` to the Linux worker. Only a
successful play receipt for that profile qualifies it for the feed.

Run the real adapter and headless Chromium matrix after building dependencies.
The optional diagnostics directory contains local pause state, pixel bounds,
frame hashes and animation state. Its contents are excluded from signed outputs.

```sh
VOXA_CHECK_FLAGSHIPS=1 VOXA_CHECK_PAUSE_STABILITY=1 \
  VOXA_CHECK_DIAGNOSTICS="$(mktemp -d)" \
  pnpm exec vitest run apps/studio-runner/test/check/templates.test.ts
```
