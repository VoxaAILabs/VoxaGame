# Web Studio and Play contract freeze

Start every implementation branch from the **same merged Wave 0 commit**. Pass its SHA as `W0_SHA`. The guard checks committed changes from the merge base, including both sides of renames. Run it from the repository root after committing.

```sh
pnpm test:web-studio-owners
node scripts/web-studio/check-owners.mjs --lane A --base "$W0_SHA"
```

Replace A with the assigned lane from [lanes.json](lanes.json). A missing path needs an integration change. Shared exports, migrations, feature switches, build settings and routing belong to the integrator.

## Interfaces

- Use `@pressmake/protocol/play` for the game envelope and `@pressmake/protocol/studio` for commands, HTTP snapshots, SSE events and device diagnostics. Match the window, exact origin, challenge and version before handing off the port. Track the last sequence per sender and mount.
- Use `@pressmake/cloud-contract` for the wire schemas and security policies. Check cursor signatures and bindings on the server. A parsed cursor alone carries no authority. Recheck the current grant for every preview file and the current release state before any cache lookup.
- Import `starterManifests`, `studioStarts`, `lifecycleTrace` and `failureFixtures` from `@pressmake/cloud-contract/fixtures/web-studio-fixtures`. File digests and lengths come from sealed builds at `7a2fc94a`. Device declarations, identities and traces are test inputs. Only an independent checker can issue a trusted receipt.
- The Worker owns durable writes. Feature modules receive scoped entry points in `src/feature-routes.ts`. Incremental event consumers resume after the last sequence and recover from an HTTP snapshot after pruning. Reuse the logical operation ID across retries and reconcile unknown outcomes before resubmission.
- The web and workbench adapters share `StudioTransport` from `@pressmake/studio-ui`. Server switches `STUDIO_ENABLED` and `PLAY_FEED_ENABLED` default to zero. The Vite equivalents use the `VITE_` prefix. The initial handlers fail closed even when enabled.

## Runner images

```sh
docker build -f apps/studio-runner/Dockerfile -t voxa-studio-runner:local .
docker build --build-arg RUNNER_IMAGE=voxa-studio-runner:local -t voxa-studio-check:local - < apps/studio-runner/Dockerfile.check
```

Use matching immutable images for deployment. Only the checker image installs a browser. Wave 0 deliberately has no executor with authority to run builds or checks. A trusted supervisor must enforce the fixed launch plan, resource limits, read-only inputs, isolated writable directories, no external network or inherited secrets, and the browser sandbox before accepting work.
