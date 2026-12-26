# Contributing to VoxaGame

Thank you for helping build VoxaGame! This guide explains the workspace layout, architectural invariants, and verification workflow.

## Development Setup

- **Node.js**: `>= 22.19.0` (built-in `node:sqlite` is required)
- **pnpm**: `10.33.0` (pinned in `package.json`)

```bash
pnpm install --frozen-lockfile
pnpm --filter @pressmake/playtest exec playwright-core install chromium
pnpm build && pnpm typecheck:after-build
pnpm test
```

MCP playtests, verified MCP edits, and browser-backed tests need a local Chromium browser. The install command above adds the Playwright-managed build.

For Workbench UI changes, run `pnpm check:workbench` after installing dependencies and Chromium. It builds the renderer and its workspace dependencies, checks official covers and exercises the built app in headless Chromium. See [fast feedback](docs/development/fast-feedback.md) for a short gallery check and the wider CLI and browser suites.

## Architectural & Security Invariants

Please preserve these core invariants in every contribution:

1. **No Unverified Stage Overwrites**: Every mutation to a project's game files must execute in an isolated candidate workspace, pass engine build + dual-viewport playtest validation, and commit atomically through `TurnOrchestrator` + `LocalLedger` + `LocalCasStore`.
2. **Browser-Safe `@pressmake/protocol`**: Never import `node:*` modules inside `@pressmake/protocol`'s browser entry (`packages/protocol/src/*.ts` except `node-hash.ts`).
3. **Strict Electron Boundary**:
   - Keep `apps/desktop/src/main/index.ts` CSP locked down (`connect-src 'none'`, `object-src 'none'`, sandboxed preview iframes).
   - Every IPC handler in `apps/desktop/src/main/ipc.ts` must validate arguments with strict Zod schemas and enforce top-level `pressmake://workbench` sender checks.
   - Keep `@pressmake/studio-host/main` free of `esbuild` and `playwright-core` so packaged `app.asar` never ships unbundled build tooling.
4. **Vendor-Agnostic Providers & Secret Redaction**:
   - Never hardcode vendor-specific UI assumptions; register providers and capabilities through `packages/agent/src/provider-registry.ts` and `media-adapters.ts`.
   - Never log, persist in plaintext, or leak API keys or tokens into diagnostics, error cards, or session snapshots.
5. **Cross-Platform Path Safety (macOS + Windows + Linux)**:
   - Use POSIX-normalized relative paths (`assertSafeRelativePosixPath`), reject symlinks (`assertNoSymlinkPath`), and handle case-insensitive filesystems and UNC/network paths carefully.

## Verification Checklist Before Opening a PR

1. `pnpm build` — all workspace packages compile cleanly.
2. Run `pnpm typecheck:after-build` immediately after the successful build, or `pnpm typecheck` for standalone checking against current dependencies. Both include the Electron preload.
3. `pnpm test` — run the Vitest and Node test suites.
4. For Electron desktop/preload/IPC/workbench changes, also run:
   ```bash
   pnpm build
   pnpm --filter @pressmake/desktop pack:dir
   pnpm --filter @pressmake/desktop smoke:packaged
   ```
