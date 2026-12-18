import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { CODEX_NO_DELEGATION } from "./app-server.js";

// Renders the local tool manifest only. No thread, credentials, network or model.
const binary = "/opt/homebrew/bin/codex";
it.skipIf(process.platform !== "darwin" || !existsSync(binary))("checks the 0.178 delegation switches against visible tools", async ctx => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "codex-tools-"));
  try {
    const run = (...args: string[]) => execFileSync("/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)(deny network*)", binary, ...args], {
        cwd, encoding: "utf8", env: { HOME: cwd, CODEX_HOME: cwd, TMPDIR: cwd, PATH: "/opt/homebrew/bin:/usr/bin:/bin" },
      });
    if (!/\b0\.178\.0\b/.test(run("--version"))) return ctx.skip();
    const tools = (settings: Record<string, boolean>) => {
      const manifest: { type: string; tools?: { name: string; tools?: { name: string }[] }[] }[] = JSON.parse(
        run("debug", "prompt-input", ...Object.entries(settings).flatMap(([key, value]) => ["-c", key + "=" + value]), "offline"));
      return manifest.filter(m => m.type === "additional_tools").flatMap(m => m.tools ?? [])
        .flatMap(group => [group.name, ...group.tools?.map(t => t.name) ?? []]);
    };
    expect(tools({ "features.multi_agent": false, "features.multi_agent_v2": false })).toContain("spawn_agent");
    expect(tools({ ...CODEX_NO_DELEGATION, "features.multi_agent_v2": true })).toContain("spawn_agent");
    const closed = tools(CODEX_NO_DELEGATION);
    expect(closed.length).toBeGreaterThan(0);
    expect(closed).not.toContain("spawn_agent");
    expect(closed).not.toContain("collaboration");
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
