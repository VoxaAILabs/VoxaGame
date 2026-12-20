# Play distribution integration

The existing Worker switch is `PLAY_FEED_ENABLED=1`. The flag stays off by default. Ordinary immutable release links and the community home have their own admission rules. A public share alone never enters Play.

## Publication

After sealing and independent verification, persist the public `PlayManifest` as compact UTF-8 JSON in `play_profiles.declarations_json`. Put its lowercase SHA-256 in `manifest_digest`. The manifest project ID is the public `projects.project_id`, or null for a project-less release. Copy the manifest input groups and graphics into their matching JSON columns. Keep the formal verified build, matching trusted Play or Featured check, release file graph and poster consistent. The promoted R2 files and cover carry `sha256Hex` custom metadata. Only the trusted publication flow writes these records.

Use `eligible` for checked feed admission. Editorial `featured` requires the stronger receipt. The server projects current remix permissions and hashes the projected manifest if they have changed. The existing migration owns catalog revision triggers. The scheduled handler refreshes bounded, ordered R2 slates. A cursor pins its original slate, with fresh eligibility and session checks on every page.

## Portal and web player

- The SSR shell contains the first poster, a share link, the session ID on `#app` and a `PlayFeedPage` in `document.querySelector("#voxa-play-initial-feed").textContent`. Hydrate with the web player during integration. Loading the shell does not start a game.
- The feed and manifest use the cloud success envelope. Read `data`. Send `profile` on the feed request. Optional filters are `featured=1`, `width`, `height`, `touchPoints`, `graphics` and `features`. The last two accept comma-separated values. Echo the same filters and session with each opaque `cursor`. A page with zero cards and a non-null cursor can still have more results.
- The feed issues a host-only session cookie and returns `X-Play-Session-Id`. The player can supply the ID explicitly in the same header or the `sessionId` query parameter. Echo it in `PlayObservationBatch.sessionId`. Submit batches from the exact portal origin. Report cumulative active foreground milliseconds and monotonic per-project sequences. A seen sample suppresses future recommendations. A valid play requires 3,000 active milliseconds within a 15-minute ticket. The legacy counter retains its 1,800-second viewer window.
- Pass `mountId`, `generation`, `artifactDigest` and `challenge` to the mount route for a parent-selected identity. The game receives a URL-encoded `PlayMountConfig` in the `#voxaPlay=` fragment. The trusted mount forwards a matching HELLO to the same-origin parent. The parent validates the mount window, origin and protocol envelope, then sends READY with the matching request ID, challenge and one transferred port. The endpoints own per-sender sequence checks after handoff.

## Runtime and cache

`provisionRuntime` is an internal platform operation for signed JS and WASM. The existing portal router requires `RUNTIME_DOMAIN` to equal the portal hostname. The public path is `/_runtime/{sha256}/{path}`. The Worker checks both the upload checksum and the signature. Signing keys for runtime files, cursors and tickets are domain-separated derivatives of `SECRET_HASH_PEPPER`. Rotating this secret invalidates outstanding tickets, cursors and runtime signatures.

Game assets use identity encoding. Only full responses up to 1 MiB are copied for background edge storage. The legacy root entry holds a purge pointer with no game bytes. User releases always return browser `no-store`. Single byte ranges use R2 directly. Unknown range units and multi-range requests fall back to a full response. Only a strong matching ETag satisfies If-Range.
