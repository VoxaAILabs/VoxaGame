# Studio deployment

Leave both Worker flags at zero during provisioning. Deploy the Worker migrations and build the complete workspace with Node 22 or newer. The player has no dependency on a running author or compiler.

## Worker and catalog

Upload the contents of `apps/web/dist` to the operator-only R2 prefix `studio/portal/`. The Worker serves the trusted entry and hashed chunks, injects the enabled route at request time and owns the single-release CSP. Route the API, SSR and mount paths to the Worker when using a static asset binding. For standalone development only, set the two corresponding Vite build flags explicitly.

Run `node apps/studio-runner/dist/catalog.js /var/tmp/voxa-catalog` on a clean build host and review the versioned flagships and two blank starters using the [official template runbook](../../../scripts/web-studio/official-templates.md). Keep the existing `7a2fc94a` blank roots unchanged. Upload the resulting `studio/templates/` tree under the same prefix in R2, with root pointers last. Never replace an existing version in place. To explicitly permit an editable snapshot, review its license and content separately, place the license identifier in `studio/approved/<sourceManifestDigest>` and opt in when publishing. No runtime bundle implies permission to access private sources.

Upload `studio/templates/blank-three-3d/round-input-v1/` and verify it alongside the existing `studio/templates/blank-phaser-2d/round-input-v1/` before switching the Worker. Each engine falls back to its own `7a2fc94a` root only when its new pointer is absent. A corrupt pointer or invalid manifest fails the request.

Configure the portal, sandbox hosts and a dedicated preview domain by default. For the opt-in shared-site setup, follow the [Studio preview configuration](../../pressmake-cloud/src/studio/README.md#worker-integration) and deploy the matching Web bundle and Worker together. Set the Worker secrets and bindings below.

- Provision the same random 32-byte or stronger `STUDIO_RUNNER_TOKEN` on both sides. Keep it out of clients, images and build logs.
- Give a separate accounting process the Worker secret `STUDIO_RECONCILE_TOKEN`. After a provider lookup, use `ControlHttp.reconcile` with that credential, the original operation ID and request digest, and a usage or refund receipt. An optional recovered text reply must hash to the receipt digest. Leave ambiguous operations pending.
- Pin `STUDIO_CHECK_TOOLCHAIN` to the 64 lowercase hex digits of the checker image digest. Set matching `STUDIO_POLICY_VERSION` and `STUDIO_CHECKER_ID`.
- Generate separate Ed25519 key pairs for the supervisor and receipt signer. Install the private PEM files read-only to the trusted service account. Set `STUDIO_CHECK_PUBLIC_KEY` to the base64url raw public key (the receipt key's public JWK x value). Neither key enters a container.
- Provision balances via the trusted `openAccount` binding. Text uses tokens. Optional media uses one unit of its configured kind per generation or distinct animation action. Enable only models whose exact identifier and metering policy have been reviewed.

## Private draft pipeline

Enable Voxa3D only with a service key and a reviewed model identifier for each supported operation. Set `VOXA3D_MODEL`, `VOXA3D_RIG_MODEL` and `VOXA3D_ANIMATION_MODEL` independently. The three identifiers may match. Provision separate `model3d`, `rig` and `animation` accounts. Set `STUDIO_MEDIA_LICENSE_ID` only for an approved generated-asset license covering the enabled deployments. Without it, generated assets stay staged. Remix sources also require live source authorization.

Set `VOXA3D_API_KEY` and a valid model ID for each enabled route. Missing, blank or invalid model IDs disable only their own route. Without a key all three routes are disabled. An unavailable request fails with `ROUTE_UNAVAILABLE` before reservation. `ELEVENLABS_API_KEY` enables only configured `ELEVENLABS_SFX_MODEL` and `ELEVENLABS_MUSIC_MODEL` routes. An absent or invalid `STUDIO_MEDIA_LICENSE_ID` confers no license. Use a 1–128 character identifier starting with a letter or digit and containing only ASCII letters, digits, underscores or hyphens.

Build core before the runner. The core build embeds the twelve approved skills and eleven references in `dist/authoring/reviewed.generated.json`. Ship the compiled runner with its production dependencies, including the core and protocol package manifests and entire dist directories. The authoring entry needs neither a source checkout nor a runtime Markdown scan.

A sealed preview can precede paid media or the independent formal build. It has no checker privileges. Media polling yields the runner for five seconds between claims. Preserve tenant CAS, operation journals and part receipts across restarts. Never delete an effect marker to force a retry.

### Stalled provider requests

The single consumer watches each text or critic submission separately. The initial and subsequent idle windows in seconds are operational defaults, independent of lease heartbeats, control HTTP deadlines and build/check timeouts.

| Model family | medium | high | xhigh |
| --- | --- | --- | --- |
| DeepSeek and Claude presets | 120 / 60 | 240 / 120 | 360 / 180 |
| Gemini, Codex and unrecognized model IDs | 180 / 90 | 360 / 180 | 540 / 270 |

Reasoning, text and tool deltas reset the gap timer. Comments, empty updates and keepalives do not. A progressing turn has no total deadline. Watch for `FIRST_OUTPUT_STALLED` and `OUTPUT_STALLED` in sanitized diagnostics. Tune against measured first-output and inter-event latency for each model. A timeout aborts the provider request only. The leased author parks the same operation for reconciliation. Do not issue a replacement request or assume a refund. A cancelled writer remains cancelled even if a receipt arrives later.

Only acknowledged file hashes are reusable during a single job lease. A formal build still compiles independently and verifies the sealed graph. The Worker may return `missing` for a subset of the proposed reused hashes before sealing. The runner checks those local bytes again and uploads them once.

Only the private preview prelude installs the optional render hooks. Call `window.__VOXA_REVIEW_FRAME__?.(canvas, sample)` immediately after rendering each deterministic sample. Use `FrameSampleSchema` metadata, excluding width, height and rendered paths which come from the prelude. Report an independent no-input replay at the peak tick. For loaded meshes call `window.__VOXA_REVIEW_DRAW__?.(path, mesh, scene, renderer)` in onAfterRender. Missing evidence stays inconclusive. The portal uploads one bounded PNG per phase. Only matching formal baseline and candidate evidence can schedule a metered, anonymous comparison using the authorized vision model. Its advice is private. Only an owner keep command changes best.

## Ubuntu 24.04

Use a dedicated unprivileged account, a delegated cgroup v2 user manager with CPU, cpuset, memory and pids controllers, and rootless Podman with the systemd cgroup manager. Install the built workspace at `/opt/voxa`. Pre-pull both audited Linux images and use full immutable references ending in `@sha256:<digest>`. Images must contain a clean runtime with /usr/bin/node, /usr/bin/env, the built workspace and dependencies resolving from /app/dist, read-only /toolchain and empty /input and /out mount points. The checker requires its matching Playwright Chromium under /toolchain/browsers, working nested renderer sandboxing and unprivileged user namespaces. Missing sandbox observations withhold certification.

Install `check-seccomp.json` next to the deployed runner's `dist` directory at `/opt/voxa/apps/studio-runner/deploy/check-seccomp.json` (root-owned, mode 0640, readable by the service group). Keep the parent directories read-only for the service account. Only check jobs select this file. Builds inherit the stock Podman profile. A missing or invalid profile must fail the check.

The checker profile targets Linux x86-64. It starts from the unconditional allow list in Ubuntu 24.04's `golang-github-containers-common` version `0.57.4+ds1-2ubuntu0.2` (stock file SHA-256 `cc374cf23846ce1f62f4dc807a8e2b8673c783c6f56cb475467621035d281e6c`). Review the differences when updating Podman or Chromium.

- The zygote needs `chroot` in its nested user namespace. The runtime still drops all capabilities, runs as the non-root service UID and enforces no new privileges.
- The `clone` mask `0x0e020000` rejects new mount, cgroup, UTS and IPC namespaces. Only the user, PID and network namespace flags remain available. `unshare` accepts only `CLONE_NEWUSER`. The filter cannot inspect the flags behind a `clone3` pointer, so that call returns the default ENOSYS for libc fallback. Mount operations, `pivot_root`, `setns`, `ptrace` and `keyctl` stay denied.
- Sockets are restricted to Unix, IPv4, IPv6 and route netlink. The sealed artifact server binds only to loopback inside the networkless container. Never publish a port. Verify both the browser and host renderer observations and validate a signed boot receipt before enabling jobs.

Copy the three units to the dedicated account's `~/.config/systemd/user/` and the completed environment file to `~/.config/voxa/runner.env` with mode 0600. Enable lingering for this account. Run as this account after verifying the image digests and permissions.

```sh
systemctl --user daemon-reload
systemctl --user enable --now voxa-runner.service
systemctl --user show voxa.slice voxa-build.slice voxa-runner.service -p ControlGroup -p MemoryHigh -p MemoryMax -p CPUQuotaPerSecUSec
journalctl --user -u voxa-runner.service
```

The runner polls over HTTPS and never listens for inbound traffic. One disposable build or check runs at a time. Verify the effective cgroups, outbound-only networking, cancellation, OOM cleanup and independent renderer observations on a staging host before enabling production. Keep a separate disk quota for the account's scratch storage. The memory limits leave headroom on a 2 GiB host but cannot guarantee capacity for unrelated services.

### CPU-only Chromium on a 2 vCPU, 2 GiB host

Keep exactly one runner and one disposable slot. The supplied `voxa-build.slice` uses `MemoryHigh=960M`, `MemoryMax=1150M` and zero swap. Check effective limits on every ancestor and remove stale overrides during the maintenance window. A lower `MemoryHigh` can stall Chromium in direct reclaim even with free host RAM and zero OOM kills. Monitor the slot's `memory.pressure`, `memory.events` and `memory.peak` alongside host available memory. Leave room for the supervisor and unrelated services under the parent and host limits.

| Runner setting | Default | Inclusive range |
| --- | ---: | ---: |
| `STUDIO_CHECK_MEMORY_MB` (MiB) | 960 | 600–1536 |
| `STUDIO_CHECK_TIMEOUT_MS` | 1500000 | 180000–1800000 |

Use unsigned decimal integers. Invalid settings stop startup. Reassess the host and slice budgets before increasing memory beyond 960 MiB. Podman sets memory and memory-plus-swap equal. The checker has a one-CPU quota and affinity to one allowed CPU so Chromium sizes its thread pools accordingly. Builds keep 600 MiB and 180 seconds.

Each check has its own deadline. A complete 1280×720 SwiftShader run of Brasswind took about 19 minutes on a single Linux arm64 CPU in local testing. The 25-minute default includes headroom for that three-visit probe. Measure on the target host before tuning it. With a software renderer, cold startup, asset loading and the first interactive render have a 30-second floor. Raster captures, snapshot reads and transition waits allow up to 60 seconds. After resume the verifier captures the software frame before timing teardown. Mute, pause, resume and disposal commands and acknowledgements allow at most five extra seconds for scheduling. Polling never advances simulation beyond the declared lifecycle budget. The player still uses the original declarations. The viewport, control visits, real input, exact pause pixels, audio, resume and disposal checks all remain mandatory. A container deadline is `TIMEOUT_CONTAINER`. Distinguish it from `TIMEOUT_HELLO`, `TIMEOUT_CAPTURE`, `TIMEOUT_SNAPSHOT` and the individual command and acknowledgement timeouts. No raw exception text is published.

Upgrade the Worker before the runner so it accepts the new reason codes and `heartbeatRenewal`. Update both image pins and the trusted checker digest together. Confirm independent sandbox evidence and real signed receipts on staging.

## Compiler diagnostics and repair

Upgrade the supervisor and pinned build image together after the Worker accepts the fields below. Each attempt uses a fresh directory. A clean build container exit hands off exactly one regular, single-link file created exclusively with mode 0600. Only `/out/build.json` can lead to a sealed artifact. The supervisor checks its toolchain, project, release identity and file graph before uploading. It discards the entire attempt on rejection.

`/out/diagnostics.json` contains either a single `code` field (`OFFICIAL_BUILD_FAILED` or `LOCK_MISMATCH`) or a request-bound compiler report. The latter is limited to 4096 UTF-8 bytes, eight sorted unique positions, 200 bytes per file and 320 per message. Positions are one-based. Both sides restrict paths to editable manifest entries and sanitize compiler text. Never use stderr as a repair prompt.

```ts
type Diagnostic = {
  kind: "tsc" | "esbuild"
  diagnostics: { file: string, line: number, col: number, code: string, message: string }[]
}
type CompilerReport = {
  code: "BUILD_DIAGNOSTICS", jobId: string, manifestDigest: string, toolchainDigest: string, detail: Diagnostic
}
```

Only an author job can use a report to return to editing. Checkpoint v1 persists the last rejected manifest, diagnostic hash, repair count and text request count. The entire job allows three repair cycles and nine repair text requests, including retries after confirmed non-execution. Each paid turn uses the original route policy and ledger. No new media submissions are allowed. An unchanged retry or exhausted allowance ends the job before promotion. Unknown submissions await reconciliation.

Keep `voxa-build.slice` exclusively for the single disposable slot. The supervisor uses Podman OOM evidence or an increase in the kernel's `oom_kill` counter on that same slice during the attempt. Exit 137 alone is a crash. Abort takes precedence, followed by the applicable container deadline. A missing launch runtime or image, timeout, OOM, crash, invalid output or lock mismatch cannot trigger author spending.

## Supervisor wire

All actions use the existing authenticated POST endpoints. JSON responses use the existing `{ok:true,data}` wrapper. The `read` response is binary.

```ts
type Lease = { jobId: string, generation: number, leaseOwner: string }
type Target = { targetRevision: number, targetBuildId: string }
type Sealed = { build: StudioBuild, play: PlayManifest }
type Claim = null | {
  job: StudioJob, project: StudioProject, command: object, start: StudioStart,
  source: SourceManifest, sourceManifestDigest: string, checkpoint: Checkpoint | null,
  resume?: Resume, checkTarget?: Target & Sealed
}
type CheckSummary = {
  purpose: "boot" | "play", profile: "desktop_pointer" | "touch_portrait",
  result: "passed" | "failed" | "unverifiable", reason: string | null
}
type Complete = { lease: Lease, checks?: CheckSummary[] } & (
  | { buildId: string, checkId?: string }
  | { errorCode: string, diagnostic?: Diagnostic }
)
```

- `claim({})` returns `Claim`. For targeted check-only jobs the Worker resolves the private command's `checkTarget` pair and inlines both sealed records in the top-level `checkTarget`. The Worker must authorize the target against the claimed job, owner and project, and bind the play manifest to the sealed build.
- `claim({includeRenewal:true})` additionally allows an idle response of `{renewalDue:true}`. Only that response permits one `claimRenewal({})`. The Worker checks writer priority again during lease assignment. See the [renewal contract](../../pressmake-cloud/src/play/README.md) for the read-only scope, 24-hour checks and optional curated IDs.
- `read({lease,digest})` returns one verified file. On a targeted check the Worker restricts access to that exact sealed graph. Selected checks never compile, upload or replace the current revision. The lease remains bound to the current writer. Challenge, receipt and completion validate against the selected revision and build.
- `challenge({lease,buildId,purpose,deviceProfile})` and `receipt({lease,signed})` bind a fresh challenge to each of boot/desktop_pointer, play/touch_portrait and play/desktop_pointer. Each device qualifies independently. Only independently verified passes qualify. Signed failures support private diagnosis, while unavailable or timed out checks cannot authorize a repair. `complete` includes `checkId` only for a successful check-only job, using the boot receipt. Missing boot certification on such a job returns `CHECK_REQUIRED` with the failure in `checks`. A play failure can coexist with a passed boot. A regular build can finish sealed without certification.
- A `passed` summary has `reason:null` and is added only after the Worker accepts the signed receipt. For example, `{purpose:"boot",profile:"desktop_pointer",result:"failed",reason:"BLANK_FRAME"}` indicates an observed defect. `{purpose:"play",profile:"touch_portrait",result:"unverifiable",reason:"UNSUPPORTED_INPUT_PATH"}` indicates missing evidence. See `src/check/contract.ts` for the reason lists. Project codes to localized messages on the Worker. Never infer a pass from absence of a failure.
- Offer explicit repair for `BUILD_DIAGNOSTICS` and `REPAIR_EXHAUSTED` with a sanitized `diagnostic`, or for a confirmed gameplay failure such as `BLANK_FRAME`. For example, the first diagnostic can carry `{file:"src/main.ts",line:42,col:17,code:"TS2339",message:"Property 'speed' does not exist on type 'Player'."}`. Infrastructure codes `ISOLATION_UNAVAILABLE`, `TIMEOUT`, `OOM`, `CRASH`, `INVALID_OUTPUT`, `LOCK_MISMATCH` and generic `OFFICIAL_BUILD_FAILED` carry no compiler text. Retry or investigate these separately.

On a disposable Linux runner with the delegated slice and an audited local image, run the following from a built checkout. This uses the production rootless launcher for the candidate attempts, a scripted text provider, a local Worker ledger and simulated browser evidence. It prints job IDs, diagnostic codes, attempt counts, settled test usage and artifact digests. The tests exercise Three TS2339 followed by TS2352 and a Phaser esbuild syntax error. They do not certify browser isolation or real provider billing.

```sh
VOXA_TEST_PODMAN_IMAGE="$PINNED_BUILD_IMAGE" pnpm exec vitest run apps/studio-runner/test/integration.test.ts -t 'repairs real' --reporter=verbose
```
