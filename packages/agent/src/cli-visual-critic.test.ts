import { describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CLI_VISUAL_CRITIC_TIMEOUT_MS,
  runCliVisualCritic,
} from "./cli-visual-critic.js";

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
    ).rejects.toMatchObject({ diagnostic: { phase: "cancelled" } });
  });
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
      "    send({id,result:{turn:{id:'t'}}});",
      "    if (read('late')) fs.writeFileSync(base+'/AGENTS.md','LATE');",
      "    const delta=JSON.stringify({files:files(),policy:read('requirements.toml'),effort:p.effort});",
      "    send({method:'item/agentMessage/delta',params:{threadId:'review',turnId:'t',delta}});",
      "    return send({method:'turn/completed',params:{threadId:'review',turn:{id:'t',status:'completed'}}});",
      "  } send({id,result:{}});",
      "});",
    ].join("\n"), { mode: 0o700 });
    const review = () => runCliVisualCritic({providerId:"codex-cli", modelId:"local", binaryPath, effort:"xhigh"},
      {systemPrompt:"Only this rubric",userPrompt:"Only this task",frames:[{mimeType:"image/png",base64:"iVBORw0KGgo="}]},
      AbortSignal.timeout(10_000));
    expect(JSON.parse(await review())).toEqual({ files: [], policy: "REQUIRED_POLICY", effort: "xhigh" });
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
