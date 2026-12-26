# Official template updates

Run from the repository root on Node 22.19+ with workspace dependencies installed. These commands only build, check or stage local files.

## Update the catalog

Edit `packages/protocol/src/official-templates.ts` once for web membership, engine, English card text, version and featured rank. Give changed source a fresh immutable version. The desktop catalog keeps its gameplay metadata and the Gatefront Legion desktop name. For a new game, add its engine source, catalog gameplay metadata, translations and reviewed input strokes. Keep old probe paths available for historical seals.

For artwork, replace the 1280 by 720 WebP named `tpl-<id>.webp` under `apps/workbench/src/rail-templates-craft/covers/` or its existing `apps/workbench/src/media/` location. Keep one bundled copy. Run `pnpm templates:sync` and commit the generated cloud-contract cover hashes alongside the art. Both Create and the Worker read that manifest. `pnpm templates:sync --check` detects drift without writing or compiling games.

Before finalizing a rank or cover change, run the [built Workbench gallery check](../../docs/development/fast-feedback.md#check-the-built-workbench). It exercises both the four featured slots and the full template wall in Chromium.

## Refresh a changed game

Build the adapter dependencies with `pnpm build` on a fresh checkout or after toolchain changes. Review the game and its controls, then run `pnpm templates:sync --digests`. This also syncs covers. It compiles the real adapter output for every flagship, verifies the PlayManifest digest, and moves superseded or retired pins to the historical lookup in `packages/playtest/src/voxa-play/flagship-digests.json`. Review every pin change before committing. A digest change alone cannot certify gameplay.

Rebuild so the runner picks up the generated files. Verify the pins and exercise both device profiles.

```sh
pnpm build && pnpm typecheck:after-build
pnpm templates:sync --check --digests
VOXA_CHECK_FLAGSHIPS=1 pnpm exec vitest run apps/studio-runner/test/check/templates.test.ts
```

## Stage for review

```sh
stage="$(mktemp -d)"
node scripts/web-studio/template-covers.mjs "$stage"
node apps/studio-runner/dist/catalog.js "$stage"
```

Review `template-covers/manifest.json`, the addressed WebPs and `studio/templates/` under the staging directory. Keep blank roots unchanged. Follow the [runner deployment guide](../../apps/studio-runner/deploy/README.md) for separately authorized publication. The production checker still requires the exact sealed bytes and signed execution and permit proofs. A local run issues no receipt.
