# Fast local feedback before full validation

This is the PressMake engineering loop, not the game-generation speed setting. Keep CI, packaging, installed-app smoke tests and shared-runtime checks intact.

## Before an edit: decide what evidence will prove the fix

Record the code base, affected package, a repro action and expected result. For a browser failure, record the exact saved artifact/simulation seed, viewport, controls, failure state, success state, restart, and screenshot if useful. Keep one owner per source area and one separate review/merge lane. Never share a writable worktree between independent agents.

## After an edit: get a first signal

```sh
node scripts/dev-check.mjs --base HEAD --plan
node scripts/dev-check.mjs --base HEAD --apply
```

Use `--base HEAD` for current uncommitted changes, or the agreed base commit for the whole feature. The planner reads committed, staged, unstaged and untracked paths. It returns `none`, `focused` or `full`. Known gallery and browser fixture edits use `check:workbench`. Standalone tools and the Cloudflare adapter have separate checks. Unknown, shared and structural changes go to `full`, which requires `--apply --allow-full`. Keep installer and release CI as separate acceptance steps.

## Check the built Workbench

From the root, install dependencies with `pnpm install --frozen-lockfile` and Chromium with `pnpm --filter @pressmake/playtest exec playwright-core install chromium`. For the gallery and creator journey, run the short check below.

```sh
pnpm check:workbench -t "Home showcase|completes a creator journey|renders borderless"
```

Expect **five passes** across three files. Look for two `Home showcase` unit tests in `apps/workbench/src/welcome-remix.test.ts` and three Chromium tests covering the creator journey, local drafts and references, and borderless galleries. The drafts test also matches `Home showcase`, so a green browser run alone can hide a renamed unit suite.

Run `pnpm check:workbench` without the filter for all Workbench browser files and the gallery unit suite. Both commands rebuild the pnpm dependency graph rooted at `@pressmake/workbench`, then verify the source cover hashes and test the resulting renderer. The browser tests intercept desktop IPC and preview routes. They exercise real Chromium, including image decoding. The tests for the complete template wall keep checking covers even when a template leaves the four featured slots.

Calling Vitest directly after a UI edit can exercise stale files in `apps/workbench/dist`. Rebuild after changing a package with `dist` exports, including protocol and engine adapters. The wider Workbench unit suite imports built Game SDK and Studio Host fixtures. Use a full build for those tests and the CI shard.

```sh
pnpm build && pnpm typecheck:after-build
pnpm exec vitest run apps/workbench/
pnpm test:ci:workbench-cli --no-file-parallelism
pnpm test:node
```

The build already runs TypeScript for most packages. The extra checks cover the broader Studio Host test config, the esbuild Workbench and the Electron preload. The preload gets a separate no-emit check so its CJS bundle stays unchanged. Use `pnpm typecheck` for all package checks when the source has changed since the build.

Both `pnpm test` and `pnpm test:unit` run the Node suites under `scripts/` and the generation measurement tests. The cloud seed and limit tests use local fixtures and loopback servers. The Vitest suite in `evals/generation/phase2-eval-harness.test.ts` already runs the matching Node file in the Workbench and CLI shard.

## Replay a frozen browser artifact

After building the repository toolchain:

```sh
node scripts/replay-receipt.mjs --receipt /absolute/closed-attempt/report.json
node scripts/replay-receipt.mjs --receipt /absolute/closed-attempt/report.json --run --out /absolute/existing-parent/new-replay-dir
```

The first command verifies the archive's binding without running a browser. The second verifies a committed gameplay receipt against the closed project ledger and file hashes, stages a read-only source copy of the artifact for the browser and writes fresh replay evidence only outside the archive. Default project path is the receipt's sibling `game` directory. Use `--project` for a separately archived location; use `--revision` only when needed to disambiguate a retained commit. A suite mismatch or open ledger is a guardrail, not a pass.

This goes directly to a known gameplay action without regenerating the game. It is useful for playback, browser QA and evidence-collection changes. A rendering/game runtime fix still needs the same original game sources **rebuilt with the candidate runtime**, then the original and candidate artifacts exercised under the same input; replaying the old digest alone cannot prove that the new code worked.

## Report useful numbers

Measure code-ready to first actionable feedback, code-ready to full acceptance, and accepted changes per day separately. Log warm versus cold and avoid concurrent compiler load during a performance measurement. Record human acceptance, regression escape and rollback as separate outcomes. A targeted suite may be faster because it intentionally excludes broad release checks; never label those two lanes equivalent coverage.
