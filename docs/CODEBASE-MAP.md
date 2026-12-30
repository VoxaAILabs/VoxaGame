# VoxaGame codebase map

Pick the behavior you want to change. Follow each arrow to the single owner of that decision.
Paths and commands start at the repository root. Use [the setup guide](../CONTRIBUTING.md) for Node, pnpm and Chromium.
Run `pnpm build` on a fresh checkout or after changing a dependency that exports built files.
Use the first check to reproduce the issue, then follow [fast feedback](development/fast-feedback.md) for wider validation.

## Workbench and desktop

| Task | Entry → single owner | Hidden invariant or cross-package contract | First targeted check |
| --- | --- | --- | --- |
| Change a Home tile | `apps/workbench/src/welcome-remix.ts` → `HOME_FEATURES` | Match each template ID, engine, localized name and poster. Check decoded images in the built gallery. | `pnpm check:workbench` |
| Switch projects | `apps/workbench/src/projects-workspace.ts` → `createProjectsWorkspace` | Start the preview independently of chat history. Discard late replies from the previous project. | `pnpm exec vitest run apps/workbench/src/projects-workspace.test.ts` |
| Resume a project from Home | `apps/workbench/src/session/resume-project.ts` → `createResumeProjectController` | Verify the live desktop session. Never reopen over an active write or a newer navigation choice. | `pnpm exec vitest run apps/workbench/src/session/resume-project.test.ts` |
| Queue a prompt | `apps/workbench/src/turns.ts` → `apps/workbench/src/prompt-queue.ts` → `PromptQueueController` | Keep the prompt, attachments, selection and mode queued until the host confirms the turn started. | `pnpm exec vitest run apps/workbench/src/prompt-queue.test.ts` |
| Switch a draft preview | `apps/workbench/src/preview-stage.ts` → `createPreviewStage` | Settle the deferred mount before replacing the last playable frame. Discard a pending mount on project switch. | `pnpm exec vitest run apps/workbench/src/preview-stage.test.ts` |
| Publish a revision | `apps/workbench/src/cloud-publish/cloud-publish-panel.ts` → `CloudPublishPanel` | Bind preview, cover and receipt to the same project and revision. Reuse the operation ID on an uncertain commit. | `pnpm exec vitest run apps/workbench/src/cloud-publish/cloud-publish-panel.test.ts` |
| Add a desktop IPC channel | `apps/desktop/src/shared/ipc-contract.ts` → `IPC_CHANNELS` | The 192-key IPC contract spans 170 desktop and 22 cloud keys. Match the 184 requests and 8 pushes by key and direction across main and preload. | `pnpm exec vitest run apps/desktop/src/main/ipc.test.ts` |
| Extend cloud IPC | `packages/cloud-contract/src/desktop-bridge.ts` → `CLOUD_IPC_CHANNELS` | Use `registerCloudPublishIpc` in `apps/desktop/src/main/cloud-publish-ipc.ts` with the same sender checks as local requests. | `pnpm exec vitest run apps/desktop/src/main/cloud-publish.test.ts` |
| Validate a renderer request | `apps/desktop/src/preload/index.ts` → `apps/desktop/src/main/ipc.ts` → `registerDesktopIpc` | Check the top frame, origin and schema before dispatch. Include loop registrations when comparing channel sets. | `pnpm exec vitest run apps/desktop/src/main/ipc.test.ts` |

## Editing, verification and agents

| Task | Entry → single owner | Hidden invariant or cross-package contract | First targeted check |
| --- | --- | --- | --- |
| Edit or undo | `apps/workbench/src/session/creator-session-client.ts` → `apps/desktop/src/main/ipc.ts` → `packages/studio-host/src/session/creator-session.ts` → `CreatorSession` | Bind commands to the current project, session and revision. A commit and a stage acknowledgement are separate events. | `pnpm exec vitest run apps/workbench/src/session/creator-session-client.test.ts packages/studio-host/src/session/creator-session-fault.test.ts` |
| Adopt an asset | `packages/studio-host/src/host/asset-ops.ts` → `adoptVerifiedAssetToSessionOp` | Verify the candidate and destination slot before handing the write to the session. Preserve undo history. | `pnpm exec vitest run packages/studio-host/src/session/host-asset-adoption.test.ts` |
| Reuse in-turn evidence | `packages/studio-host/src/host.ts` → `packages/studio-host/src/host/turn-helpers/agent-turn.ts` → `submitAgentTurnOp` | Recheck the artifact, viewport coverage and copied evidence. Run a fresh playtest if any binding fails. | `pnpm exec vitest run packages/studio-host/src/turn-speed-reuse.test.ts` |
| Inspect an agent candidate | `packages/studio-host/src/host/turn-helpers/candidate-build.ts` → `buildCandidateInspectionOp` | Distinguish the author revision from the prepared build. Reject a receipt for different bytes. | `pnpm exec vitest run packages/studio-host/src/host/turn-helpers/candidate-build.test.ts` |
| Freeze the first playable | `packages/core/src/orchestrator.ts` → `TurnOrchestrator` | Require desktop and mobile evidence, including restart. Keep the sealed checkpoint intact while the agent continues in isolation. | `pnpm exec vitest run packages/core/src/orchestrator.test.ts` |
| Commit a verified revision | `packages/core/src/ledger.ts` → `LocalLedger.commitVerifiedRevision` | Check that `LocalCasStore` in `packages/core/src/store.ts` can restore the source. Recheck policy, revision and writer before commit. | `pnpm exec vitest run packages/core/src/core.test.ts -t commitVerifiedRevision` |
| Decide which version is playing | `packages/core/src/authoring/versions.ts` → `projectVersionDecision` | Report the acknowledged mount. A visual win alone cannot switch the active, best or published revision. | `pnpm exec vitest run packages/core/src/authoring/versions.test.ts` |
| Change provider routing | `packages/agent/src/provider-registry.ts` → `selectBestProviderForStage` | Match configured models to stage capabilities. A text-only model cannot review images. | `pnpm exec vitest run packages/agent/src/provider-registry.test.ts` |
| Expose an agent tool | `packages/agent/src/operation-registry.ts` → `CANONICAL_CORE_OPERATIONS` | Advertise only wired operations for the current engine. Keep tool schemas and dispatch in sync. | `pnpm exec vitest run packages/agent/src/unified-tools.test.ts` |
| Change an MCP command | `cli/src/mcp-core.ts` → `dispatchMcpStudioTool` | Validate arguments before opening project state. Keep exports inside the authorized destination. | `pnpm exec vitest run cli/src/mcp-server.test.ts` |

## Templates, engines and playback

| Task | Entry → single owner | Hidden invariant or cross-package contract | First targeted check |
| --- | --- | --- | --- |
| Change the web catalog or covers | `packages/protocol/src/official-templates.ts` → `OFFICIAL_WEB_TEMPLATES` | Keep one bundled WebP per ID. `pnpm templates:sync` generates `packages/cloud-contract/src/official-cover-hashes.ts` without compiling games. | `pnpm templates:sync --check` |
| Refresh flagship build pins | `scripts/web-studio/sync-official-templates.mjs` → `updatePins` | A shared runtime change can alter sealed bytes across templates. Follow the [refresh guide](../scripts/web-studio/official-templates.md) to preserve historical bindings in `packages/playtest/src/voxa-play/flagship-digests.json`. | `pnpm templates:sync --check --digests` |
| Select reviewed controls | `packages/playtest/src/voxa-play/plans.ts` → `probePlan` | Match the exact artifact digest, policy and device. A template name alone cannot select a reviewed plan. | `pnpm exec vitest run packages/playtest/src/voxa-play/policy.test.ts` |
| Bundle Three.js modules | `packages/engines/three-3d/src/adapter.ts` → `Three3DEngineAdapter` | Resolve modules and workers against the locked graph. Even a blank project needs a renderer. | `pnpm exec vitest run packages/engines/three-3d/src/adapter.test.ts` |
| Resize a Phaser game | `packages/engines/phaser-2d/src/adapter.ts` → `Phaser2DEngineAdapter` | Synchronize the scale manager on parent resize as well as rotation. | `pnpm exec vitest run packages/engines/phaser-2d/src/adapter.test.ts` |
| Validate a Godot project | `packages/engines/godot-4/src/adapter.ts` → `Godot4EngineAdapter` | Accept native settings alone and validate platform metadata when supplied. | `pnpm exec vitest run packages/engines/godot-4/src/adapter.test.ts` |
| Change Three.js audio | `packages/three-runtime/src/audio-bridge.ts` → `createThreeAudioBridge` | Preserve external context ownership. Distinguish decoded, unlocked, muted and fallback playback. | `pnpm exec vitest run packages/three-runtime/src/audio-bridge.test.ts` |
| Accept a player message | `packages/protocol/src/play/index.ts` → `acceptsPlayMessage` | Check mount identity, payload and sequence. Keep the browser entry free of Node imports. | `pnpm exec vitest run packages/protocol/src/play/contract.test.ts` |
| Pause or dispose a game | `packages/game-sdk/src/voxa-play/runtime.ts` → `createVoxaPlayRuntime` | A late resume must never restart audio after pause, context loss or teardown. | `pnpm exec vitest run packages/game-sdk/src/voxa-play/lifecycle-races.test.ts` |
| Measure gameplay input | `packages/playtest/src/voxa-play/policy.ts` → `verifyEvidence` | Compare against a no-input run. Keep pause, audio and teardown checks independent of boot. | `pnpm exec vitest run packages/playtest/src/voxa-play/policy.test.ts` |

## Web Studio, cloud and runner

| Task | Entry → single owner | Hidden invariant or cross-package contract | First targeted check |
| --- | --- | --- | --- |
| Restore a creation draft | `apps/web/src/create/creation-flow.ts` → `creationFlow` | Preserve guest and account drafts until the user chooses. Recover pending commands by lookup without resubmitting. | `pnpm exec vitest run apps/web/test/create/creation-flow.test.ts` |
| Resume Studio progress | `packages/studio-ui/src/runtime/studio-runtime.ts` → `StudioRuntimeController` | Ignore duplicate event IDs after reconnecting. Fall back to snapshots if the stream fails. | `pnpm exec vitest run packages/studio-ui/test/runtime.test.ts` |
| Start a cloud project | `apps/pressmake-cloud/src/studio/commands.ts` → `start` | Scope retries to the authenticated owner and command ID. Create one immutable root with the full brief. | `pnpm exec vitest run apps/pressmake-cloud/test/studio/commands.test.ts` |
| Change reviewed skills | `packages/core/scripts/build-authoring.mjs` → `packages/core/src/authoring/context.ts` → `composeAuthorContext` | Core reads allowlisted Agent and engine Markdown at build time. Rebuild before testing policy recovery below. | `pnpm exec vitest run packages/core/src/authoring/parity.test.ts` |
| Resume a sealed author job | `apps/studio-runner/src/author/context.ts` → `defaultComposeContext` | `policyDigest` seals the initial and repair contexts, host instructions, media policy and license. `runAuthorLease` in `apps/studio-runner/src/author/engine.ts` rejects unknown fingerprints. | `pnpm exec vitest run apps/studio-runner/test/author/` |
| Reuse a check receipt | `apps/studio-runner/src/check/receipt.ts` → `canReuseReceipt` | Require an unexpired signed pass for the same artifact, toolchain, checker, device, purpose and policy. | `pnpm exec vitest run apps/studio-runner/test/check/receipt.test.ts` |
| Swipe through the play feed | `apps/web/src/play/feed-controller.ts` → `PlayFeedController` | Allow one active mount. Ignore messages and telemetry from obsolete generations. | `pnpm exec vitest run apps/web/test/play/mount-lifecycle.test.ts` |
| Change the shared game page | `apps/pressmake-cloud/src/routes/portal-router.ts` → `apps/pressmake-cloud/src/web/templates.ts` → `renderPlayShellHtml` | Keep the CSP and stylesheet order. Check both the compressed HTML limit and cold-load increase, including CSS. | `pnpm exec vitest run apps/pressmake-cloud/src/cloud-service.test.ts` |

## Release and evaluation

| Task | Entry → single owner | Hidden invariant or cross-package contract | First targeted check |
| --- | --- | --- | --- |
| Prepare a desktop version | `apps/desktop/package.json` → `version` | Check 14-file release version parity in two steps. Sync the desktop manifest, root `package.json` and eight app fallback files first. Update the four public files after release. | `git grep -lF "$(node -p 'require("./apps/desktop/package.json").version')"` |
| Update public downloads | `scripts/sync-website-release.mjs` → `release.tag_name` | Wait for the published stable installer before updating `website/config.js`, `README.md`, `README.ja.md` and `README.zh-CN.md`. | `node scripts/sync-website-release.mjs --check` |
| Replay archived evidence | `scripts/replay-receipt.mjs` → `replayReceipt` | Verify the closed ledger and artifact hashes. Write new evidence outside the archive. | `pnpm exec vitest run evals/generation/replay-receipt.test.ts` |
| Compare generation runs | `evals/generation/phase2-eval-harness.mjs` → `aggregatePhase2Reports` | Keep generation lanes and external media modes separate when aggregating results. | `pnpm exec vitest run evals/generation/phase2-eval-harness.test.ts` |

## Workspace layer map

Use `pnpm-workspace.yaml` for membership. The root orchestrates checks.

- **Clients** — `apps/desktop` hosts `apps/workbench`. `apps/web` serves browser flows. `packages/studio-ui` shares Studio state and transports.
- **Services** — `packages/studio-host` coordinates local projects. `apps/pressmake-cloud` handles requests and `apps/studio-runner` executes leased work.
- **Contracts and decisions** — `packages/protocol` and `packages/cloud-contract` define boundaries. `packages/core` owns persistence and `packages/agent` adapts providers.
- **Games** — adapters in `packages/engines` build games. `packages/game-sdk` and `packages/three-runtime` run inside them.
- **Tools** — `cli` exposes local commands, `packages/playtest` gathers evidence and `evals` compares outcomes.

## Selective file-header comment policy

Add a short header only when a reader must connect several functions to understand a contract.
Name the owner, the boundary and the failure to prevent, such as a late feed callback reviving a disposed mount.
Keep local reasoning beside the code. Skip caller lists, line numbers and headers that repeat the filename.
