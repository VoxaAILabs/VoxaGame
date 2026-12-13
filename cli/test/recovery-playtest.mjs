// Offline fixture for the compiled CLI in recovery-commands.test.ts.
// Use the same deterministic playtest as the in-process publication tests.
import fs, { readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { TurnOrchestrator } from "@pressmake/core";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { makePassingPlaytest } from "../../packages/studio-host/dist/session/handoff-playtest.fixture.js";

const offline = makePassingPlaytest(new PlaywrightPlaytestRunner().suiteVersion);
PlaywrightPlaytestRunner.prototype.run = input => offline.run(input);
const savePoint = process.env.PM_TEST_SAVE;
if (savePoint) {
  const execute = TurnOrchestrator.prototype.execute;
  TurnOrchestrator.prototype.execute = function (...args) {
    const hook = this.deps.onPhaseHook;
    this.deps.onPhaseHook = async phase => {
      await hook?.(phase);
      if (phase !== "after_sql_commit") return;
      const file = path.join(this.deps.workspaceDir, "src/config.json");
      const rename = fs.rename;
      const save = async speed => {
        const config = JSON.parse(await readFile(file, "utf8"));
        config.values.runSpeed = speed;
        await writeFile(file + ".saving", JSON.stringify(config) + "\n", { flag: "wx" });
        await rename(file + ".saving", file);
      };
      if (savePoint === "sql") await save(350);
      else {
        fs.rename = async (from, to) => {
          const backup = from === file ? path.dirname(path.dirname(to)) : path.dirname(to);
          if ((from === file || from === path.dirname(file)) && path.basename(backup) === "backup") await save(390);
          return rename(from, to);
        };
        syncBuiltinESMExports();
      }
    };
    return execute.apply(this, args);
  };
}
