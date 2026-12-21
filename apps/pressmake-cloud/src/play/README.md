# Play distribution integration

The existing Worker switch is `PLAY_FEED_ENABLED=1`. The flag stays off by default. Ordinary immutable release links and the community home have their own admission rules. A public share alone never enters Play.

## Publication

After sealing and independent verification, persist the public `PlayManifest` as compact UTF-8 JSON in `play_profiles.declarations_json`. Put its lowercase SHA-256 in `manifest_digest`. The manifest project ID is the public `projects.project_id`, or null for a project-less release. Copy the manifest input groups and graphics into their matching JSON columns. Keep the formal verified build, matching trusted Play or Featured check, release file graph and poster consistent. The promoted R2 files and cover carry `sha256Hex` custom metadata. Only the trusted publication flow writes these records.

Use `eligible` for checked feed admission. Editorial `featured` requires the stronger receipt. The server projects current remix permissions and hashes the projected manifest if they have changed. The existing migration owns catalog revision triggers. The scheduled handler refreshes bounded, ordered R2 slates. A cursor pins its original slate, with fresh eligibility and session checks on every page.

## Device eligibility and renewal

Install `0009_play_profile_checks_and_renewal.sql` before switching the Worker. Legacy inserts into `play_profiles` produce one compatibility row. A managed publication attaches all verified devices to one release in the commit batch. The public manifest and the remix grant remain on the parent. Feed admission reads only the matching row in `play_profile_checks` and verifies the current build, checker, policy, key and toolchain. Migrated checks without a trust fingerprint require the retained signed envelope. Restoring visibility can bind a fresh boot on the same build. The committed session retains the original boot ID.

With both Studio and Play enabled, the 15-minute cron queues at most eight latest public targets per pass. A platform operator may provision `platform/play/curated.json` in R2 as a JSON array of stable managed project IDs (up to 64 IDs and 8 KiB) to prioritize official works. An empty or absent list gives all public targets the same priority. The six-hour lookahead includes pending checks. Dispatch spreads across the next 15 minutes, with immediate scheduling inside the last hour. Look for structured `play_receipt_expiring` warnings. Each lease lasts ten minutes. During long checks the runner refreshes its current lease every four minutes. Transient failures retry after 15, 30, then 60 minutes. Receipts expire on their signed deadline.

### Runner HTTP contract

Import `PlayRenewalSupervisor`, `PlayRenewalClaimSchema`, `ReadRenewalArtifactSchema` and `CompleteRenewalSchema` from `@pressmake/cloud-contract`. POST JSON to `/api/v1/studio/supervisor/{action}` using `Authorization: Bearer <STUDIO_RUNNER_TOKEN>` without Cookie or Origin. JSON success responses wrap the value in `{ok:true,data:...}`. Binary success is raw octets.

```ts
claimRenewal(input: Record<string, never>): Promise<PlayRenewalClaim | null>
heartbeatRenewal(lease: PlayRenewalLease): Promise<PlayRenewalLease>
readRenewalArtifact(input: ReadRenewalArtifact): Promise<Uint8Array>
completeRenewal(input: CompleteRenewal): Promise<PlayRenewalResult>
```

1. Use `claim({includeRenewal:true})`. Only a response of `{renewalDue:true}` permits a single `claimRenewal({})`. Legacy `claim({})` still returns a writer or null. The Worker checks writer priority again atomically. A non-null result supplies `lease`, `targetBuildId`, `targetRevision`, `build`, `play`, `manifestDigest`, `purpose`, `checkerId`, `toolchainDigest` and `challenge`. Use `lease.deviceProfile` and `build.policyVersion`. Echo the latest lease unchanged. Use distinct output directories per lease and device.
2. Send `{lease,digest}` to `readRenewalArtifact` for a digest in `play.files` or `play.splash.poster`. Assemble the exact sealed graph read-only. The lease grants no source, writer, job, account or billing access. No rebuild is needed.
3. Run the matching independent checker. Send the current lease to `heartbeatRenewal` while the check runs. The response replaces only the expiry. Await any pending refresh before completion. A lost refresh aborts the attempt and leaves recovery to the scheduler. This release certifies Play on desktop and portrait touch. Unsupported policies such as Featured must return an error code without issuing a weaker receipt. Send `{lease,signed}` to `completeRenewal` with the existing `studio-check-receipt-v1` Ed25519 envelope and `check.challengeDigest = sha256Hex(challenge)`. The signed lifetime is at most 86,400,000 ms. Success returns `{status:"renewed",checkId}`. Only a separately signed failed check can return `{status:"revoked",checkId}`. Send `{lease,errorCode}` for an unsigned or unverifiable outcome to receive `{status:"retry",nextAttemptAt}`. A consumed, expired or fenced lease returns 409. Signature and challenge mismatches return 403.
4. For ordinary authoring checks use `challenge({lease,buildId,purpose,deviceProfile})` and the existing `receipt({lease,signed})`. Legacy callers default to desktop for boot and portrait touch for Play. Each challenge includes the sealed manifest digest, policy and unique lease owner plus generation.

## Portal and web player

- Bare `/play` uses a valid explicit profile, the 15-minute client-only `__Host-pm_play_profile` cookie, a mobile hint or conservative mobile user agent, then desktop. Invalid explicit profiles return 400. The shell and inert payload carry `data-profile`, `data-filters` and `data-session-id` even when empty.
- The SSR shell contains the first poster, a share link, the session ID on `#app` and a `PlayFeedPage` in `document.querySelector("#voxa-play-initial-feed").textContent`. Hydrate with the web player during integration. Loading the shell does not start a game.
- The feed and manifest use the cloud success envelope. Read `data`. Send `profile` on the feed request. Optional filters are `featured=1`, `width`, `height`, `touchPoints`, `graphics` and `features`. The last two accept comma-separated values. Echo the same filters and session with each opaque `cursor`. A page with zero cards and a non-null cursor can still have more results.
- The feed issues a host-only session cookie and returns `X-Play-Session-Id`. The player can supply the ID explicitly in the same header or the `sessionId` query parameter. Echo it in `PlayObservationBatch.sessionId`. Submit batches from the exact portal origin. Report cumulative active foreground milliseconds and monotonic per-project sequences. A seen sample suppresses future recommendations. A valid play requires 3,000 active milliseconds within a 15-minute ticket. The legacy counter retains its 1,800-second viewer window.
- A direct Remix link reads only public attribution and current fork permission from `GET /api/v1/play/releases/{releaseId}/remix`. The fork authorization is checked again on submission.
- Both manifest and mount GETs require the host-only session cookie and the exact `profile`, `batchId`, `candidateId`, `projectIdentity` and `ticket` from the matching feed presentation. Pass `mountId`, `generation`, `artifactDigest` and `challenge` to the mount route for a parent-selected identity. The game receives a URL-encoded `PlayMountConfig` in the `#voxaPlay=` fragment. The trusted mount forwards a matching HELLO to the same-origin parent. The parent validates the mount window, origin and protocol envelope, then sends READY with the matching request ID, challenge and one transferred port. The endpoints own per-sender sequence checks after handoff.

## Runtime and cache

`provisionRuntime` is an internal platform operation for signed JS and WASM. The existing portal router requires `RUNTIME_DOMAIN` to equal the portal hostname. The public path is `/_runtime/{sha256}/{path}`. The Worker checks both the upload checksum and the signature. Signing keys for runtime files, cursors and tickets are domain-separated derivatives of `SECRET_HASH_PEPPER`. Rotating this secret invalidates outstanding tickets, cursors and runtime signatures.

Game assets use identity encoding. Only full responses up to 1 MiB are copied for background edge storage. The legacy root entry holds a purge pointer with no game bytes. User releases always return browser `no-store`. Single byte ranges use R2 directly. Unknown range units and multi-range requests fall back to a full response. Only a strong matching ETag satisfies If-Range.
