import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Use a single platform no-replace operation. In particular, never use an
// ordinary rename after an existence check, or a public link followed by unlink.
export function moveSlotExclusive(from: string, to: string) {
  const name = "pressmake-slot-move" + (process.platform === "win32" ? ".exe" : "");
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const executable = resources && import.meta.url.includes("app.asar/")
    ? path.join(resources, "pressmake-runtime", "bin", name)
    : fileURLToPath(new URL(import.meta.url.includes("/pressmake-runtime/") ? "../bin/" + name : "../dist/bin/" + name, import.meta.url));
  const result = spawnSync(executable, [], {
    encoding: "utf8", windowsHide: true, shell: false,
    env: { SystemRoot: process.env.SystemRoot, VOXA_MOVE_FROM: path.toNamespacedPath(from), VOXA_MOVE_TO: path.toNamespacedPath(to) },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const code = result.status === 17 ? "EEXIST" : result.status === 2 ? "ENOENT" : "EXCLUSIVE_MOVE_FAILED";
    throw Object.assign(new Error(code + " moving " + from + " to " + to + ": " + result.stderr.trim()), { code });
  }
}
