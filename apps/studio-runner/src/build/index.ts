import { pathToFileURL } from "node:url";
import type { LaunchRequest } from "../launcher.js";

export async function runBuild(_request: LaunchRequest): Promise<never> {
  throw new Error("Isolated build unavailable");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  throw new Error("ISOLATION_UNAVAILABLE");
}
