import { expect, it } from "vitest";
import { type BootObservation, type PlaytestProfile } from "@pressmake/protocol";
import { evaluateCreatorBoot } from "./creator-boot.js";

const profile: PlaytestProfile = {
  engineId: "three-3d", defaultSceneId: "menu", defaultSeed: 0,
  requiresFourWheelRotation: true, uiCraftProfile: "fighting-ui-v1", requiresWebGL: true,
  requiresPressMakeHook: true, bootTimeoutMs: 5000, mandatoryAssertions: ["boot_no_errors"],
  viewports: [{ id: "desktop", width: 1280, height: 720, hasTouch: false, isMobile: false }],
};
const clean: BootObservation = {
  artifactDigestHex: "a".repeat(64), testSuiteVersion: "1.1.0", seed: 0, startSceneId: "menu",
  hookDetected: true, navigationSucceeded: true, sceneMatched: true, rendered: true, contextLost: false,
  pageErrors: [], consoleErrors: [], missingAssets: [], waivedConsoleErrors: [],
  screenshotPath: "evidence/abc/frame.png", screenshotSha256Hex: "b".repeat(64),
  environment: { browserName: "chromium", browserVersion: "136", gpuBackend: "angle",
    renderMode: "hardware", webgl2Available: true, viewportId: "desktop", viewportWidth: 1280, viewportHeight: 720 },
};

it("item339 accepts a strict profile's first frame without gameplay, category or visual telemetry", () => {
  expect(evaluateCreatorBoot(clean, profile, clean)).toBe(true);
});
it.each([
  { navigationSucceeded: false }, { sceneMatched: false }, { contextLost: true }, { rendered: false },
  { startSceneId: "wrong" }, { seed: 1 }, { hookDetected: false }, { screenshotSha256Hex: "" },
  { consoleErrors: ["blocked egress"] }, { pageErrors: ["uncaught rejection"] }, { missingAssets: ["main.js"] },
  { waivedConsoleErrors: ["unauthorized"] }, { artifactDigestHex: "b".repeat(64) }, { testSuiteVersion: "old" },
  { environment: { ...clean.environment, webgl2Available: false } },
])("item339 rejects unsafe or unbound startup %j", (change) => {
  expect(evaluateCreatorBoot({ ...clean, ...change }, profile, clean)).toBe(false);
});
