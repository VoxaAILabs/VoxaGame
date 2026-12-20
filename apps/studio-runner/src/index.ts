import { pathToFileURL } from "node:url";
import { runAuthor } from "./author/index.js";
import { unavailableLauncher } from "./launcher.js";

export * from "./launcher.js";
export { runAuthor };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runAuthor(unavailableLauncher);
}
