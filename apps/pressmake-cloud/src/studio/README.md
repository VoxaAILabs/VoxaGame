# Studio control plane

The existing Worker dispatches these handlers when `STUDIO_ENABLED=1`. The authenticated session supplies the owner of the personal workspace. Keep deployment credentials, runner credentials and checker verification out of the public HTTP API.

## Client transport

Use the cloud success and error envelopes for JSON. Paths below are relative to `/api/v1/studio`.

| Method and path | Request and result |
| --- | --- |
| `POST /projects` | Send a `StudioStart` and receive a `StudioJob` with root revision 1. An empty prompt queues the initial build. A prompt queues authoring. |
| `POST /forks` | Send a `StudioForkRequest` with the public Play card manifest digest. The response names the new project, revision and editable source digest. |
| `GET /projects`, `GET /projects/:id`, `GET /projects/:id/revisions/:revision` | Read the newest 100 projects, one project or one immutable revision. |
| `POST /commands` | Send a `StudioEdit` with command ID and base revision. Keep and restore finish atomically. A build, check or publish request uses the corresponding change kind. |
| `GET /jobs/:id`, `GET /jobs/:id/snapshot` | Read a job or a `StudioProgress` snapshot. |
| `GET /jobs/:id/events?afterSeq=N` | Each SSE data line contains a `StudioProgress` event. Resume with the decimal SSE ID. `Last-Event-ID` takes priority. Reconnect after each bounded page and stop on terminal status. A gap returns a JSON snapshot. |
| `POST /jobs/:id/cancel` | Send `{commandId}` with a new stable cancellation command ID. |
| `GET /builds/:id`, `POST /builds/:id/preview` | Read a build or issue a five-minute private mount. Use the exact returned URL and relative asset paths. Exclude capability paths from logs. |
| `GET /previews/:mountId/:generation`, `DELETE /previews/:mountId/:generation` | Read owner-only metadata or revoke that mount. |
| `POST /diagnostics`, `POST /captures` | Send a device receipt or `{frame, bytes}` with base64 bytes. Evidence stays private. |
| `GET /accounts`, `GET /accounts/:id`, `GET /accounts/:id/ledger`, `GET /operations/:id` | Read accounts, the newest 100 entries or operation state. |

Use `POST /publish` with a project ID, revision, build ID, title and stable command ID. Setting `allowRemix` also requires an operator-approved snapshot. A verified boot permits sharing. Admission to Play additionally requires a live Play receipt and a valid cover.

## Worker integration

- Give the trusted supervisor a scoped job and owner binding. Call `claim`, `restoreInputs`, `heartbeat` and `commit` inside the Worker. A lease lasts 60 seconds. Reclaim expired work with `reclaimExpired` or another conditional claim. Only the Worker holds D1 and bucket access.
- Use `sealCatalogSource` during approved template ingestion or after the separate editable snapshot has passed review. The release publisher binds that snapshot digest and license to the release and mirrors the digest in `play_profiles`. The Play card manifest digest and the editable snapshot digest have different purposes. A runtime upload alone supplies no editable source.
- Call `sealBuild` for a build lease. Supply normalized protocol artifact bytes and the complete toolchain. Inject the independent verifier into `appendTrustedCheck` to authenticate the checker, challenge, receipt and build. Invoke `validateManagedPublish` at publish initiation, commit, visibility changes and restoration. Use the returned manifest and bindings, and compare the actual uploaded bytes against that manifest.
- Provision a unit with `openAccount`. Preserve the logical operation ID and request digest. Only the caller that succeeds at `beginSubmission` may contact the provider. On response loss, use `pendingReconciliation` and look up the original request. The frozen D1 status for pending reconciliation is `reconciling`. Supply a verified usage or refund receipt to `reconcile`.
- Set `STUDIO_ENABLED_PROVIDERS` to a comma-separated list of the text deployments enabled on the runner (for example `deepseek,gemini,codex`). Omit the setting for all four defaults in development. The public shell receives only recognized provider names. The runner independently enforces credentials and exact route bindings.
- Deploy the matching Web bundle to `studio/portal/` alongside the Worker. By default, configure a separate HTTPS `PREVIEW_DOMAIN` dedicated to previews. The default host prefix is `d`.
- For first-level sibling hosts, set `PREVIEW_ALLOW_SAME_SITE=1` and set `PREVIEW_DOMAIN` to the exact sandbox parent. Choose an unreserved `PREVIEW_HOST_PREFIX` of 1 to 12 lowercase letters or digits starting with a letter. Each grant adds a fresh 32-hex suffix. Keep portal cookies host-only and keep the existing origin checks on writes.
- In shared-site mode, route `/create/preview/` to the Worker. The signed-in owner loads a scriptless frame whose CSP allows only the active grant's exact origin. The web client assigns the capability URL directly to the child frame. The preview host rechecks the grant for each file.
- The supervisor polls `/api/v1/studio/supervisor/claim` with a service-only bearer token. Browser origins and cookies are rejected. See the runner deployment guide for key management, isolation and catalog provisioning.
