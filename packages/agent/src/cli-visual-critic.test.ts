import { describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS,
  runCliVisualCritic,
  type CliVisualCriticUsage,
} from "./cli-visual-critic.js";
import { CodexCodingSession } from "./codex/codex-session.js";
import { AcpCodingSession } from "./acp/acp-session.js";

describe("cli-visual-critic (Y1)", () => {
  it("sets default blind visual critic timeout to 300_000 ms (5 minutes)", () => {
    expect(DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS).toBe(300_000);
  });

  it("rejects empty frame lists and pre-aborted signals without launching a CLI session", async () => {
    const active = new AbortController();
    await expect(
      runCliVisualCritic(
        { providerId: "codex-cli", modelId: "default" },
        { systemPrompt: "sys", userPrompt: "user", frames: [] },
        active.signal,
      ),
    ).rejects.toMatchObject({ diagnostic: { phase: "input" } });

    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    await expect(
      runCliVisualCritic(
        { providerId: "codex-cli", modelId: "default" },
        {
          systemPrompt: "sys",
          userPrompt: "user",
          frames: [{ mimeType: "image/png", base64: "iVBORw0KGgo=" }],
        },
        aborted.signal,
      ),
    ).rejects.toMatchObject({ diagnostic: { phase: "cancelled", errno: "UNKNOWN", retryable: false } });
  });

  it.each(["codex-cli", "antigravity-cli"] as const)(
    "distinguishes progressing >300s reviews, silent stalls, disconnects, and real cancellation for %s",
    async providerId => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const proto = providerId === "codex-cli" ? CodexCodingSession.prototype : AcpCodingSession.prototype;
      const frameInput = {
        systemPrompt: "sys",
        userPrompt: "user",
        frames: [{ mimeType: "image/png" as const, base64: "iVBORw0KGgo=" }],
      };
      try {
        let onDispatched: (() => void) | undefined;
        let onActivity: (() => void) | undefined;
        let finish!: (res?: Partial<Awaited<ReturnType<CodexCodingSession["run"]>>>) => void;
        let started!: () => void;
        let launched = new Promise<void>(ok => { started = ok; });
        const runImpl = function (
          this: { options: { onReviewDispatched?: () => void; onReviewActivity?: () => void } },
          request: Parameters<CodexCodingSession["run"]>[0],
        ) {
          onDispatched = this.options.onReviewDispatched;
          onActivity = this.options.onReviewActivity;
          return new Promise<Awaited<ReturnType<CodexCodingSession["run"]>>>(resolve => {
            let done = false;
            const settle = (patch?: Partial<Awaited<ReturnType<CodexCodingSession["run"]>>>) => {
              if (done) return;
              done = true;
              resolve({
                attemptId: request.attemptId,
                disposition: "settled",
                settled: true,
                cancelled: false,
                finalText: '{"ok":true}',
                modelId: "local-critic",
                inputTokens: 420,
                outputTokens: 88,
                costUsd: 0,
                provider: providerId,
                snapshot: { formatVersion: 1, adapterKind: "mock", provider: providerId, modelId: "local-critic",
                  headerJson: "{}", entriesJson: "[]", activeLeafId: null, savedAt: new Date().toISOString() },
                ...patch,
              } as Awaited<ReturnType<CodexCodingSession["run"]>>);
            };
            finish = settle;
            request.signal?.addEventListener("abort", () => settle({
              disposition: "cancelled", settled: false, cancelled: true, finalText: "",
            }), { once: true });
            started();
          });
        };
        const runSpy = vi.spyOn(proto, "run").mockImplementation(runImpl as never);

        // 1. Progressing review outlives 600s (runs 650s total with periodic activity) and reports usage.
        const heartbeats: number[] = [];
        const usages: CliVisualCriticUsage[] = [];
        const slow = runCliVisualCritic({
          providerId,
          modelId: "local-critic",
          onActivity: () => heartbeats.push(Date.now()),
          onUsage: u => usages.push(u),
        }, frameInput, new AbortController().signal);
        await launched;
        onDispatched?.();
        await vi.advanceTimersByTimeAsync(200_000);
        onActivity?.();
        await vi.advanceTimersByTimeAsync(200_000);
        onActivity?.();
        await vi.advanceTimersByTimeAsync(250_000);
        finish();
        expect(await slow).toBe('{"ok":true}');
        expect(heartbeats.length).toBeGreaterThanOrEqual(3);
        expect(usages).toEqual([{
          providerId, modelId: "local-critic", inputTokens: 420, outputTokens: 88, costUsd: 0,
        }]);

        // 2. Silent stall stops at 300s as provider/ETIMEDOUT (NEVER phase=cancelled, NEVER retryable).
        launched = new Promise<void>(ok => { started = ok; });
        const stalled = runCliVisualCritic({ providerId, modelId: "local-critic" }, frameInput, new AbortController().signal)
          .catch(err => err.diagnostic);
        await launched;
        onDispatched?.();
        await vi.advanceTimersByTimeAsync(300_001);
        expect(await stalled).toMatchObject({ phase: "provider", errno: "ETIMEDOUT", retryable: false });

        // 3. Real user cancellation reports phase=cancelled.
        launched = new Promise<void>(ok => { started = ok; });
        const userAbort = new AbortController();
        const cancelled = runCliVisualCritic({ providerId, modelId: "local-critic" }, frameInput, userAbort.signal)
          .catch(err => err.diagnostic);
        await launched;
        onDispatched?.();
        await vi.advanceTimersByTimeAsync(10_000);
        userAbort.abort(new Error("user stopped"));
        expect(await cancelled).toMatchObject({ phase: "cancelled", errno: "UNKNOWN", retryable: false });

        // 4. Mid-turn CLI disconnect reports phase=provider, errno=ECONNRESET, retryable=false.
        launched = new Promise<void>(ok => { started = ok; });
        const dropped = runCliVisualCritic({ providerId, modelId: "local-critic" }, frameInput, new AbortController().signal)
          .catch(err => err.diagnostic);
        await launched;
        onDispatched?.();
        finish({
          disposition: "failed",
          settled: false,
          cancelled: false,
          finalText: "",
          errorMessage: "Codex app-server protocol stdout closed unexpectedly",
        });
        expect(await dropped).toMatchObject({ phase: "provider", errno: "ECONNRESET", retryable: false });
        launched = new Promise<void>(ok => { started = ok; });
        const quota = runCliVisualCritic({ providerId, modelId: "local-critic",
          onActivity: () => heartbeats.push(Date.now()) }, frameInput, new AbortController().signal)
          .catch(err => err.diagnostic);
        await launched;
        onDispatched?.();
        finish({ disposition: "failed", settled: false, cancelled: false, finalText: "", errorMessage: "Usage limit reached" });
        expect(await quota).toMatchObject({ phase: "provider", errno: "QUOTA_EXCEEDED", retryable: false });
        const beats = heartbeats.length;
        onActivity?.();
        expect(heartbeats).toHaveLength(beats);
        expect(vi.getTimerCount()).toBe(0);
        expect(runSpy).toHaveBeenCalledTimes(5);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    },
  );
});

it.runIf(process.platform === "darwin")("keeps personal prompts out of an isolated CLI without switching homes or masking policy", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "review-scope-"));
  const home = path.join(dir, "home (review) #1");
  const binaryPath = path.join(dir, "fixture");
  try {
    await mkdir(home);
    vi.stubEnv("CODEX_HOME", home);
    const primary = path.join(home, "AGENTS.md");
    const override = path.join(home, "AGENTS.override.md");
    await writeFile(primary, "PRIVATE_USER");
    await writeFile(override, "PRIVATE_OVERRIDE");
    await writeFile(path.join(home, "requirements.toml"), "REQUIRED_POLICY");
    await writeFile(binaryPath, [
      "#!" + process.execPath,
      "const fs = require('node:fs'), base = process.env.CODEX_HOME;",
      "if (process.argv.includes('--version')) { console.log('codex-cli 0.178.0'); process.exit(0) }",
      "const read = name => { try {return fs.readFileSync(base+'/'+name, 'utf8')} catch {return null} };",
      "const files = () => ['AGENTS.md','AGENTS.override.md'].filter(read);",
      "const send = x => console.log(JSON.stringify(x));",
      "require('node:readline').createInterface({input:process.stdin}).on('line', line => {",
      "  const {method,id,params:p}=JSON.parse(line); if (!id) return;",
      "  if (method==='model/list') return send({id,result:{data:[{id:'local',inputModalities:['image']}]}});",
      "  if (method==='config/read') return send({id,result:{config:{}}});",
      "  if (method==='skills/list' && read('unsupported')) return send({id,error:{message:'Unsupported'}});",
      "  if (method==='skills/list') return send({id,result:{data:[{cwd:p.cwds[0],skills:[],errors:[]}]}});",
      "  if (method==='thread/start') return send({id,result:{instructionSources:read('managed')?['managed']:files(),runtimeWorkspaceRoots:[],",
      "    activePermissionProfile:{id:p.permissions},sandbox:{type:'readOnly',networkAccess:!!read('network')},",
      "    thread:{id:'review',environments:[],ephemeral:true}}});",
      "  if (method==='turn/start') {",
      "    const acknowledge = () => send({id,result:{turn:{id:'t'}}});",
      "    if (!read('early')) acknowledge();",
      "    send({method:'thread/tokenUsage/updated',params:{threadId:'other',tokenUsage:{last:{inputTokens:999}}}});",
      "    if (read('late')) fs.writeFileSync(base+'/AGENTS.md','LATE');",
      "    send({method:'turn/started',params:{threadId:'review',turn:{id:'t'}}});",
      "    send({method:'item/reasoning/summaryTextDelta',params:{threadId:'review',turnId:'t',delta:'thinking'}});",
      "    const series=read('cumulative');",
      "    const usage=n=>({inputTokens:31*n,outputTokens:7*n,cachedInputTokens:5*n,reasoningOutputTokens:2*n,totalTokens:38*n});",
      "    if (series) for (const n of JSON.parse(series)) {",
      "      send({method:'thread/tokenUsage/updated',params:{threadId:'review',turnId:'t',tokenUsage:{last:usage(1),total:usage(n)}}});",
      "    } else send({method:'thread/tokenUsage/updated',params:{threadId:'review',tokenUsage:{last:{inputTokens:321,outputTokens:65}}}});",
      "    send({method:'thread/status/changed',params:{threadId:'review',status:{type:'active'}}});",
      "    send({method:'item/reasoning/textDelta',params:{threadId:'review',turnId:'t',delta:''}});",
      "    if (!series) send({method:'thread/tokenUsage/updated',params:{threadId:'review',tokenUsage:{last:{inputTokens:321,outputTokens:65}}}});",
      "    const delta=JSON.stringify({files:files(),policy:read('requirements.toml'),effort:p.effort});",
      "    send({method:'item/agentMessage/delta',params:{threadId:'review',turnId:'t',delta}});",
      "    send({method:'turn/completed',params:{threadId:'review',turn:{id:'t',status:'completed'}}});",
      "    if (read('early')) acknowledge();",
      "    return;",
      "  } send({id,result:{}});",
      "});",
    ].join("\n"), { mode: 0o700 });
    const activities: number[] = [];
    const usages: CliVisualCriticUsage[] = [];
    const review = () => runCliVisualCritic({
      providerId:"codex-cli", modelId:"local", binaryPath, effort:"xhigh",
      onActivity: () => activities.push(Date.now()),
      onUsage: u => usages.push(u),
    },
      {systemPrompt:"Only this rubric",userPrompt:"Only this task",frames:[{mimeType:"image/png",base64:"iVBORw0KGgo="}]},
      AbortSignal.timeout(10_000));
    expect(JSON.parse(await review())).toEqual({ files: [], policy: "REQUIRED_POLICY", effort: "xhigh" });
    // Dispatch, turn ID, turn start, reasoning, usage, answer, completion at most once each.
    expect(activities.length).toBeGreaterThanOrEqual(4);
    expect(activities.length).toBeLessThanOrEqual(7);
    expect(usages[0]).toMatchObject({ providerId: "codex-cli", inputTokens: 321, outputTokens: 65, costUsd: 0 });
    // Force the entire notification batch ahead of the turn/start response.
    activities.length = usages.length = 0;
    await writeFile(path.join(home, "early"), "1");
    expect(JSON.parse(await review())).toEqual({ files: [], policy: "REQUIRED_POLICY", effort: "xhigh" });
    expect(activities).toHaveLength(7);
    expect(usages).toHaveLength(1);
    expect(usages[0]).toMatchObject({ inputTokens: 321, outputTokens: 65, costUsd: 0 });
    // Equal per-call usage counts on new totals and across independent reviews.
    // Replaying an older cumulative snapshot never adds usage or progress.
    for (const series of [[1, 2, 1], [1, 2, 1, 3]]) {
      activities.length = usages.length = 0;
      await writeFile(path.join(home, "cumulative"), JSON.stringify(series));
      await review();
      const count = new Set(series).size;
      expect(activities).toHaveLength(6 + count);
      expect(usages).toHaveLength(1);
      expect(usages[0]).toMatchObject({ inputTokens: 31 * count, outputTokens: 7 * count, cachedInputTokens: 5 * count });
    }
    await rm(path.join(home, "cumulative"));
    await rm(path.join(home, "early"));
    expect(await readFile(primary, "utf8")).toBe("PRIVATE_USER");
    expect(await readFile(override, "utf8")).toBe("PRIVATE_OVERRIDE");
    for (const marker of ["managed", "network", "unsupported"]) {
      const flag = path.join(home, marker);
      await writeFile(flag, "1");
      await expect(review()).rejects.toMatchObject({
        diagnostic: { phase: "launch", errno: marker === "managed" ? "REVIEW_INSTRUCTIONS" : "REVIEW_ISOLATION", retryable: false },
      });
      await rm(flag);
    }
    await rm(override);
    await rm(primary);
    await writeFile(path.join(home, "late"), "create");
    expect(JSON.parse(await review()).files).toEqual([]);
    expect(await readFile(primary, "utf8")).toBe("LATE");
    await symlink("AGENTS.md", override);
    await expect(review()).rejects.toMatchObject({ diagnostic: { errno: "REVIEW_INSTRUCTIONS", retryable: false } });
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
