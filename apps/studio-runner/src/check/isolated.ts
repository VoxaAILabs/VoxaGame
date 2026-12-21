import { readFile, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { chromium, type Browser } from "playwright-core";
import { sha256Hex } from "@pressmake/protocol/node";
import { collectVoxaPlayEvidence, ProbeFailure, Unverifiable } from "@pressmake/playtest/voxa-play";
import { launchPlan } from "../launcher.js";
import { CheckJobSchema, OutputSchema, checkRejection, probeInput, sealedArtifact, type CheckEnvironment } from "./contract.js";

export function rendererIsSandboxed(status: string, parent: string): boolean {
  const filters = (value: string) => Number(/^Seccomp_filters:\s+(\d+)$/m.exec(value)?.[1]);
  // The container can already have a seccomp filter. Require another filter
  // installed by Chromium in the renderer, not just the inherited host policy.
  return /^NoNewPrivs:\s+1$/m.test(status) && /^Seccomp:\s+2$/m.test(status)
    && filters(status) > filters(parent);
}

async function inspectBrowser(browser: Browser): Promise<CheckEnvironment> {
  const session = await browser.newBrowserCDPSession();
  try {
    const { arguments: flags } = await session.send("Browser.getBrowserCommandLine");
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    const renderers = processInfo.filter(info => info.type === "renderer");
    const parent = await readFile("/proc/self/status", "utf8");
    const statuses = await Promise.all(renderers.map(info => readFile("/proc/" + info.id + "/status", "utf8")));
    const browserSandboxActive = !flags.some(flag => /^--(?:no-sandbox|disable-.*sandbox|single-process)(?:=|$)/.test(flag))
      && statuses.length > 0 && statuses.every(status => rendererIsSandboxed(status, parent));
    const { gpu } = await session.send("SystemInfo.getInfo");
    const software = /swiftshader|llvmpipe|softpipe|software rasterizer/i.test(JSON.stringify(gpu.devices)
      + String(gpu.auxAttributes?.["glRenderer"]));
    return { environmentClass: "headless_chromium", gpuBackend: software ? "software" : "unknown", browserSandboxActive };
  } finally {
    await session.detach();
  }
}

// Fixed image entry point only. The authenticated supervisor enforces the launch
// plan and independently attests to its execution. Local execution cannot sign.
export async function runIsolatedCheck() {
  const plan = launchPlan("check", JSON.parse(await readFile("/input/request.json", "utf8")));
  if (process.argv[1] !== plan.command || process.platform !== "linux" || !process.getuid?.()
    || Object.values(networkInterfaces()).flat().some(address => address && !address.internal)) {
    throw new Error("ISOLATION_UNAVAILABLE");
  }
  const bytes = await readFile("/input/check.json");
  if (sha256Hex(bytes) !== plan.request.manifestDigest) throw new Error("CHECK_INPUT_MISMATCH");
  const job = CheckJobSchema.parse(JSON.parse(bytes.toString("utf8")));
  if (job.jobId !== plan.request.jobId || job.toolchainDigest !== plan.request.toolchainDigest) {
    throw new Error("CHECK_REQUEST_MISMATCH");
  }
  const input = probeInput(job);
  const binding = {
    request: plan.request, checkerIdentity: job.checkerIdentity, challenge: job.challenge,
    artifactDigest: input.artifactDigest, policy: job.policy, policyVersion: job.policyVersion,
  };
  let environment: CheckEnvironment = {
    environmentClass: "headless_chromium", gpuBackend: "unknown", browserSandboxActive: false,
  };
  let output;
  let browser: Browser | undefined;
  try {
    const artifact = sealedArtifact(job.manifest);
    // Playwright creates a disposable profile for each non-persistent launch.
    browser = await chromium.launch({
      headless: true, chromiumSandbox: true, env: { HOME: "/tmp", TMPDIR: "/tmp" },
      args: ["--enable-automation", "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });
    const sentinel = await browser.newPage();
    environment = await inspectBrowser(browser);
    if (!environment.browserSandboxActive) throw new Unverifiable("BROWSER_SANDBOX_INACTIVE");
    await sentinel.close();
    const evidence = await collectVoxaPlayEvidence(browser, artifact, input, async () => {
      environment = await inspectBrowser(browser!);
      if (!environment.browserSandboxActive) throw new Unverifiable("BROWSER_SANDBOX_INACTIVE");
    });
    output = { ...binding, environment, result: "passed", evidence };
  } catch (error) {
    const reason = error instanceof ProbeFailure || error instanceof Unverifiable ? error.message
      : error instanceof Error && /Chromium sandboxing failed|No usable sandbox/.test(error.message)
        ? "BROWSER_SANDBOX_INACTIVE" : "EXECUTION_UNAVAILABLE";
    output = { ...binding, environment, ...checkRejection(error instanceof ProbeFailure ? "failed" : "unverifiable", reason) };
  } finally {
    await browser?.close();
  }
  await writeFile("/out/check.json", JSON.stringify(OutputSchema.parse(output)), { flag: "wx", mode: 0o600 });
}
