import type { IsolatedLauncher } from "../launcher.js";
import type { AuthorRuntime } from "./control.js";
import { runAuthorLease } from "./engine.js";

export * from "./control.js";
export * from "./engine.js";
export * from "./media.js";
export * from "./providers.js";
export * from "./quality.js";
export * from "./router.js";
export * from "./tools.js";
export * from "./vfs.js";

// The deployment supplies the control plane and trusted adapters explicitly.
// Drain available leases without holding a session across a checkpoint wait.
export async function runAuthor(launcher: IsolatedLauncher, runtime?: AuthorRuntime): Promise<void> {
  if (!runtime) throw Error("Studio control plane unavailable");
  for (;;) {
    runtime.signal.throwIfAborted();
    const lease = await runtime.control.claim(runtime.signal);
    if (!lease) return;
    await runAuthorLease(launcher, runtime, lease);
  }
}
