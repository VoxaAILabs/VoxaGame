import { readFile, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { chromium, errors, type Browser } from "playwright-core";
import { sha256Hex } from "@pressmake/protocol/node";
import { checkCapabilities, collectVoxaPlayEvidence, voxaPlayChromiumArgs, ProbeFailure, Unverifiable } from "@pressmake/playtest/voxa-play";
import { launchPlan } from "../launcher.js";
import { CheckJobSchema, OutputSchema, checkRejection, probeInput, sealedArtifact, type CheckEnvironment } from "./contract.js";
import { confirmRenderer, unsafeFlags } from "./sandbox.js";
import { observeRule } from "./device-rule.js";
import { digest } from "../author/tools.js";
export { rendererIsSandboxed } from "./sandbox.js";

async function inspectBrowser(browser: Browser): Promise<CheckEnvironment> {
  const session = await browser.newBrowserCDPSession();
  try {
    const { arguments: flags } = await session.send("Browser.getBrowserCommandLine");
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    const renderers = processInfo.filter(info => info.type === "renderer");
    const parent = await readFile("/proc/self/status", "utf8");
    const verified = await Promise.all(renderers.map(info => confirmRenderer(String(info.id), parent)));
    const browserSandboxActive = !unsafeFlags(flags) && verified.length > 0 && verified.every(Boolean);
    const { gpu } = await session.send("SystemInfo.getInfo");
    const software = /swiftshader|llvmpipe|softpipe|software rasterizer/i.test(JSON.stringify(gpu.devices)
      + String(gpu.auxAttributes?.["glRenderer"]));
    return { browserVersion: browser.version(), environmentClass: "headless_chromium", gpuBackend: software ? "software" : "unknown", browserSandboxActive };
  } finally {
    await session.detach();
  }
}

// Playwright errors include URLs, console text and host paths. Emit only a
// fixed diagnostic code, even for an unrecognized timeout or browser exit.
export function browserRejection(error: unknown) {
  if (error instanceof ProbeFailure) return checkRejection("failed", error.message);
  if (error instanceof Unverifiable) return checkRejection("unverifiable", error.message);
  if (error instanceof errors.TimeoutError) {
    const reason = error.message.startsWith("page.screenshot:") ? "TIMEOUT_CAPTURE"
      : error.message.startsWith("frame.waitForLoadState:") ? "TIMEOUT_ASSETS"
      : error.message.startsWith("browserType.launch:") ? "TIMEOUT_LAUNCH" : "TIMEOUT_BROWSER";
    return checkRejection("unverifiable", reason);
  }
  const message = error instanceof Error ? error.message : "";
  const reason = /Chromium sandboxing failed|No usable sandbox/.test(message) ? "BROWSER_SANDBOX_INACTIVE"
    : /Target page, context or browser has been closed|Browser closed/.test(message) ? "BROWSER_CLOSED"
    : "EXECUTION_UNAVAILABLE";
  return checkRejection("unverifiable", reason);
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
      args: [...voxaPlayChromiumArgs, "--enable-automation", "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
    });
    const sentinel = await browser.newPage();
    environment = await inspectBrowser(browser);
    if (!environment.browserSandboxActive) throw new Unverifiable("BROWSER_SANDBOX_INACTIVE");
    await sentinel.close();
    checkCapabilities(input);
    const probe = { ...input, softwareRendering: environment.gpuBackend === "software" };
    const inspect = async () => {
      environment = await inspectBrowser(browser!);
      if (!environment.browserSandboxActive) throw new Unverifiable("BROWSER_SANDBOX_INACTIVE");
    };
    const evidence = await collectVoxaPlayEvidence(browser, artifact, probe, inspect);
    if (job.rule && probe.policy !== "publish_boot") {
      // Private observations are supplemental. They cannot satisfy, fail or
      // replace any public input check. Keep sandbox loss a hard stop.
      const observation = await observeRule(browser, artifact, probe, job.rule, inspect).catch(() => null);
      if (!environment.browserSandboxActive) throw new Unverifiable("BROWSER_SANDBOX_INACTIVE");
      if (observation) environment.rule = {...observation, planDigest: digest(job.rule),
        sourceManifestDigest: job.build.sourceManifestDigest};
    }
    output = { ...binding, environment, result: "passed", evidence };
  } catch (error) {
    output = { ...binding, environment, ...browserRejection(error) };
  } finally {
    await browser?.close();
  }
  await writeFile("/out/check.json", JSON.stringify(OutputSchema.parse(output)), { flag: "wx", mode: 0o600 });
}
