import { pathToFileURL } from "node:url";
export * from "./launcher.js";
export * from "./author/index.js";
export * from "./build/index.js";
export * from "./check/index.js";
export * from "./control-http.js";
export * from "./daemon.js";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { main } = await import("./main.js");
  await main();
}
