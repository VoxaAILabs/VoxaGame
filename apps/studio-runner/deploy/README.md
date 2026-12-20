# Studio deployment

Leave both Worker flags at zero during provisioning. Deploy the Worker migrations and build the complete workspace with Node 22 or newer. The player has no dependency on a running author or compiler.

## Worker and catalog

Upload the contents of `apps/web/dist` to the operator-only R2 prefix `studio/portal/`. The Worker serves the trusted entry and hashed chunks, injects the enabled route at request time and owns the single-release CSP. Route the API, SSR and mount paths to the Worker when using a static asset binding. For standalone development only, set the two corresponding Vite build flags explicitly.

Run `node apps/studio-runner/dist/catalog.js /var/tmp/voxa-catalog` on a clean build host and review the eight immutable source snapshots. Upload the resulting `studio/templates/` tree under the same prefix in R2, with root pointers last. Never replace an existing version in place. To explicitly permit an editable snapshot, review its license and content separately, place the license identifier in `studio/approved/<sourceManifestDigest>` and opt in when publishing. No runtime bundle implies permission to access private sources.

Configure the portal, sandbox hosts and a dedicated preview domain by default. For the opt-in shared-site setup, follow the [Studio preview configuration](../../pressmake-cloud/src/studio/README.md#worker-integration) and deploy the matching Web bundle and Worker together. Set the Worker secrets and bindings below.

- Provision the same random 32-byte or stronger `STUDIO_RUNNER_TOKEN` on both sides. Keep it out of clients, images and build logs.
- Give a separate accounting process the Worker secret `STUDIO_RECONCILE_TOKEN`. After a provider lookup, use `ControlHttp.reconcile` with that credential, the original operation ID and request digest, and a usage or refund receipt. An optional recovered text reply must hash to the receipt digest. Leave ambiguous operations pending.
- Pin `STUDIO_CHECK_TOOLCHAIN` to the 64 lowercase hex digits of the checker image digest. Set matching `STUDIO_POLICY_VERSION` and `STUDIO_CHECKER_ID`.
- Generate separate Ed25519 key pairs for the supervisor and receipt signer. Install the private PEM files read-only to the trusted service account. Set `STUDIO_CHECK_PUBLIC_KEY` to the base64url raw public key (the receipt key's public JWK x value). Neither key enters a container.
- Provision balances via the trusted `openAccount` binding. Text uses tokens. Optional media uses one unit of its configured kind. Enable only models whose exact identifier and metering policy have been reviewed.

## Ubuntu 24.04

Use a dedicated unprivileged account, a delegated cgroup v2 user manager with CPU, memory and pids controllers, and rootless Podman with the systemd cgroup manager. Install the built workspace at `/opt/voxa`. Pre-pull both audited Linux images and use full immutable references ending in `@sha256:<digest>`. Images must contain a clean runtime with /usr/bin/node, /usr/bin/env, the built workspace and dependencies resolving from /app/dist, read-only /toolchain and empty /input and /out mount points. The checker requires its matching Playwright Chromium under /toolchain/browsers, working nested renderer sandboxing and unprivileged user namespaces. Missing sandbox observations withhold certification.

Install `check-seccomp.json` next to the deployed runner's `dist` directory at `/opt/voxa/apps/studio-runner/deploy/check-seccomp.json` (root-owned, mode 0640, readable by the service group). Keep the parent directories read-only for the service account. Only check jobs select this file. Builds inherit the stock Podman profile. A missing or invalid profile must fail the check.

The checker profile targets Linux x86-64. It starts from the unconditional allow list in Ubuntu 24.04's `golang-github-containers-common` version `0.57.4+ds1-2ubuntu0.2` (stock file SHA-256 `cc374cf23846ce1f62f4dc807a8e2b8673c783c6f56cb475467621035d281e6c`). Review the differences when updating Podman or Chromium.

- The zygote needs `chroot` in its nested user namespace. The runtime still drops all capabilities, runs as the non-root service UID and enforces no new privileges.
- The `clone` mask `0x0e020000` rejects new mount, cgroup, UTS and IPC namespaces. Only the user, PID and network namespace flags remain available. `unshare` accepts only `CLONE_NEWUSER`. The filter cannot inspect the flags behind a `clone3` pointer, so that call returns the default ENOSYS for libc fallback. Mount operations, `pivot_root`, `setns`, `ptrace` and `keyctl` stay denied.
- Sockets are restricted to Unix, IPv4, IPv6 and route netlink. The sealed artifact server binds only to loopback inside the networkless container. Never publish a port. Verify both the browser and host renderer observations and validate a signed boot receipt before enabling jobs.

Copy the three units to the dedicated account's `~/.config/systemd/user/` and the completed environment file to `~/.config/voxa/runner.env` with mode 0600. Enable lingering for this account. Run as this account after verifying the image digests and permissions.

```sh
systemctl --user daemon-reload
systemctl --user enable --now voxa-runner.service
systemctl --user show voxa.slice voxa-build.slice voxa-runner.service -p ControlGroup -p MemoryMax -p CPUQuotaPerSecUSec
journalctl --user -u voxa-runner.service
```

The runner polls over HTTPS and never listens for inbound traffic. One disposable build or check runs at a time. Verify the effective cgroups, outbound-only networking, cancellation, OOM cleanup and independent renderer observations on a staging host before enabling production. Keep a separate disk quota for the account's scratch storage. The memory limits leave headroom on a 2 GiB host but cannot guarantee capacity for unrelated services.
