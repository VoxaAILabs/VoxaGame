# Studio control plane

The existing Worker dispatches these handlers when `STUDIO_ENABLED=1`. The authenticated session supplies the owner of the personal workspace. Keep deployment credentials, runner credentials and checker verification out of the public HTTP API.

## Client transport

Use the cloud success and error envelopes for JSON. Paths below are relative to `/api/v1/studio`.

Clients can pin a known account with `x-studio-owner` on user requests. An authenticated session with a different user gets 403. This header grants no access. After an ambiguous creation response, query the same command in that account before offering to resend the original payload with the same ID. Request `x-studio-rule-checks: 1` on v2 workspace reads to receive private rule observations. Older readers keep their original message schema.

| Method and path | Request and result |
| --- | --- |
| `POST /projects` | Send a `StudioStart` and receive a `StudioJob` with root revision 1. An empty prompt queues the initial build. A prompt queues authoring. |
| `POST /forks` | Send a `StudioForkRequest` with the public Play card manifest digest. The response names the new project, revision and editable source digest. |
| `GET /projects`, `GET /projects/:id`, `GET /projects/:id/revisions/:revision` | Read the newest 100 projects, one project or one immutable revision. |
| `POST /commands` | Send a `StudioEdit` with command ID and base revision. Keep and restore finish atomically. A build, check or publish request uses the corresponding change kind. |
| `GET /commands/:commandId` | Returns only `commandId`, `projectId`, `jobId`, and `userId` for a current, non-archived project. An unknown command returns 404. |
| `GET /jobs/:id`, `GET /jobs/:id/snapshot` | Read a job or a `StudioProgress` snapshot. |
| `GET /jobs/:id/events?afterSeq=N` | Each SSE data line contains a `StudioProgress` event. Resume with the decimal SSE ID. `Last-Event-ID` takes priority. Reconnect after each bounded page and stop on terminal status. A gap returns a JSON snapshot. |
| `POST /jobs/:id/cancel` | Send `{commandId}` with a new stable cancellation command ID. |
| `GET /builds/:id`, `POST /builds/:id/preview` | Read a build or issue a five-minute private mount. Use the exact returned URL and relative asset paths. Exclude capability paths from logs. |
| `GET /previews/:mountId/:generation`, `DELETE /previews/:mountId/:generation` | Read owner-only metadata or revoke that mount. |
| `POST /diagnostics`, `POST /captures` | Send a device receipt or `{frame, bytes}` with base64 bytes. Evidence stays private. |
| `GET /accounts`, `GET /accounts/:id`, `GET /accounts/:id/ledger`, `GET /operations/:id` | Read accounts, the newest 100 entries or operation state. |

Use `POST /publish` with a project ID, revision, build ID, title and stable command ID. Setting `allowRemix` also requires an operator-approved snapshot. A verified boot permits sharing. Admission to Play additionally requires a live Play receipt and a valid cover.

## Worker integration

Apply migrations through 0013 before deploying this Worker. The job and renewal
probes name their indexes explicitly. Keep the indexes if rolling back the Worker.
Use the [read-only release guard](../../ops/release-guard.sql) for deployment and
rollback checks on schema 0012 or later. It keeps the full reconciliation in one
snapshot and uses the non-correction index even before 0013. Check all eleven
counts and investigate nonzero values before proceeding. Run it at release gates
only. Repeating a full audit as a liveness probe consumes the shared D1 budget.

Apply migration 0012 before deploying the authoring Worker. A text submission binds one usage statement
and one validated reply to the same operation. Their digests can differ, but the charged amount must agree.
The first receipt stays visible to old readers. An in-flight 0011 text operation can acquire its binding at first settlement if the original
request, route, active writer and checkpoint still agree. Closed operations without a binding
retain strict digest matching. Keep the table during rollback. Drain pending receipts before
switching writers because an older Worker cannot validate the second proof.

- Give the trusted supervisor a scoped job and owner binding. Call `claim`, `restoreInputs`, `heartbeat` and `commit` inside the Worker. A lease lasts 60 seconds. Reclaim expired work with `reclaimExpired` or another conditional claim. Only the Worker holds D1 and bucket access.
- Use `sealCatalogSource` during approved template ingestion or after the separate editable snapshot has passed review. The release publisher binds that snapshot digest and license to the release and mirrors the digest in `play_profiles`. The Play card manifest digest and the editable snapshot digest have different purposes. A runtime upload alone supplies no editable source.
- Call `sealBuild` for a build lease. Supply normalized protocol artifact bytes and the complete toolchain. Inject the independent verifier into `appendTrustedCheck` to authenticate the checker, challenge, receipt and build. Invoke `validateManagedPublish` at publish initiation, commit, visibility changes and restoration. Use the returned manifest and bindings, and compare the actual uploaded bytes against that manifest.
- Provision a unit with `openAccount`. Preserve the logical operation ID and request digest. Only the caller that succeeds at `beginSubmission` may contact the provider. On response loss, use `pendingReconciliation` and look up the original request. The frozen D1 status for pending reconciliation is `reconciling`. Supply a verified usage or refund receipt to `reconcile`.
- Set `STUDIO_ENABLED_PROVIDERS` to a comma-separated list of the text deployments enabled on the runner (for example `deepseek,gemini,codex`). Omit the setting for all four defaults in development. The public shell receives only recognized provider names. The runner independently enforces credentials and exact route bindings.
- Deploy the matching Web bundle to `studio/portal/` alongside the Worker. By default, configure a separate HTTPS `PREVIEW_DOMAIN` dedicated to previews. The default host prefix is `d`.
- For first-level sibling hosts, set `PREVIEW_ALLOW_SAME_SITE=1` and set `PREVIEW_DOMAIN` to the exact sandbox parent. Choose an unreserved `PREVIEW_HOST_PREFIX` of 1 to 12 lowercase letters or digits starting with a letter. Each grant adds a fresh 32-hex suffix. Keep portal cookies host-only and keep the existing origin checks on writes.
- In shared-site mode, route `/create/preview/` to the Worker. The signed-in owner loads a scriptless frame whose CSP allows only the active grant's exact origin. The web client assigns the capability URL directly to the child frame. The preview host rechecks the grant for each file.
- The supervisor polls `/api/v1/studio/supervisor/claim` with a service-only bearer token. Browser origins and cookies are rejected. See the runner deployment guide for key management, isolation and catalog provisioning.

## Static shares and poster launches

Apply migration 0010 as a single D1 batch before deploying readers. Both new flags default to zero. The generated channel derives from immutable bindings, including for inserts by the previous Worker. Existing signed projects and projects reserved in the comma-separated `UGC_SIGNED_PROJECT_IDS` keep the signed path. Explicit checks and signed renewal remain independent of static attestation.

Before enabling `UGC_STATIC_PUBLISH_ENABLED`, provision all of the following.

- Configure a separate registrable HTTPS site in `UGC_SANDBOX_HOST_PATTERN`, with one origin per release, separate DNS and certificates. The Worker denies the normal sandbox host for static releases. Verify all readers and the six signed heads on each device before allowing writes.
- Pin `UGC_BUILD_TOOLCHAIN` to the formal build image SHA-256 hex digest. Use the same `STUDIO_POLICY_VERSION` on runner and Worker. Provision a distinct Ed25519 private key file through `UGC_STATIC_KEY` on capable runners only, outside container mounts. Configure matching `UGC_STATIC_KID` on both sides and the raw base64url public key in `UGC_STATIC_PUBLIC_KEY` on the Worker. Withdrawing a verification key disables the affected shares. Record permanent withdrawals in `studio_static_revocations`.
- Bind a trusted moderation Worker as `UGC_MODERATION` and set `UGC_REVIEW_VERSION`. The request to `/review` carries the exact stripped cover as its body and canonical JSON in base64url `x-review-input`. Check the title, author, seal, consent and cover. Require bounded decoding, re-encoding validation and blank/near-duplicate screening. Return JSON with `state` equal to `approved`, `rejected` or `pending`, and `digest` equal to the SHA-256 hex digest of the decoded canonical input. Outages leave publication pending. Resume with the same Studio command.
- Publish via `POST /api/v1/studio/projects/:id/publish` with a revision-bound cover. Static results have `channel=static` and an empty signed feed list. They are unlisted, with remix disabled. The optional `recommend` field is explicit consent for subsequent review and allocation. The on-demand allocator requires migration 0011.
- Keep `UGC_TRIAL_FEED_ENABLED` off until budget controls, abuse checks, recovery drills and device acceptance pass. Version 2 feed requests use `v=2`. Only a server-reserved viewer/batch/device slot can return a poster. Its ticket cannot open a signed mount or report a signed impression. The separate share POST never counts as trial traffic. Redact launch query strings, POST bodies, credential headers and cookies from logs.

Disable trials first to withdraw poster launches while retaining reviewed shares. Disable the static flag to close all static routes. Keep the channel-aware Worker and 0010 installed once static rows exist. An older reader cannot enforce the new access rules. A browser navigation event supplies no evidence of playability or process isolation.

### Trial rollout after migration 0011

Keep `UGC_TRIAL_PERCENT=0` until opted-in releases have trusted moderation. Return stable opaque `coverCluster`, `templateCluster` and `authorCluster` identifiers from the review binding for visually similar covers, lightly modified templates and related authors. Use 1–128 ASCII letters, digits, underscores or hyphens. Missing grouping evidence leaves the release share-only. Reviewers must distinguish genuinely different works and assign a unique group for unrelated content. Exact graph and cover hashes are also charged directly.

With both UGC switches enabled, raise the percentage through 1, 5 and 10. The cap is 10. Only authenticated viewers with a matching play session can receive a trial. Each slot consumes the preceding confirmed unique project observations for that account across tabs and pages. The required counts are 99, 19 and 9 respectively within 24 hours. Missing inventory leaves the slot empty. One author or related cluster can trial one project per UTC day with a seven-day active window. The cumulative waves of 5, 20 and 50 visible slots include in-flight reservations. Expired unseen slots return capacity. Visible abandonments stay in the denominator.

The trusted host posts visibility and terminal events to `/api/v1/play/trial-event`. The click ticket is bound to the viewer and exact presentation. The standalone host retains the attempt ID while the child receives only a one-use entry permit. A settled navigation says nothing about rendered pixels or real gameplay. Two independent same-fault reports pause the device for review. Set `UGC_TRIAL_OUTAGE=1` during a known incident to stop new allocation and exclude correlated failures. Project cooldown lasts seven days across replacements. Confirmed integrity failures revoke the static seal. After 50 resolved impressions, 20 settled clicks from at least five networks without technical faults can qualify a poster for click ranking. This does not issue more trial slots, autoplay rights or official evidence.
