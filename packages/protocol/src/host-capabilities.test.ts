import { describe, expect, it } from "vitest";
import { cloudHostCapabilities, desktopHostCapabilities, HostCapabilitiesSchema } from "./host-capabilities.js";

describe("HostCapabilities v1", () => {
  it("builds independent strict presets and accepts degraded hosts", () => {
    const local3d = { available: false, reason: "Unavailable in this runtime" };
    const desktop = desktopHostCapabilities({ local3d });
    expect(HostCapabilitiesSchema.parse(desktop).local3d).toEqual(local3d);
    expect(desktop.engines).toEqual(["phaser-2d", "three-3d", "godot"]);
    desktop.engines.pop();
    expect(desktopHostCapabilities().engines).toContain("godot");
    expect(cloudHostCapabilities().engines).toEqual(["phaser-2d", "three-3d"]);
  });

  it.each(["localProject", "local3d", "cliProvider", "lanPreview"])("refuses cloud %s", feature => {
    expect(HostCapabilitiesSchema.safeParse({ ...cloudHostCapabilities(), [feature]: { available: true } }).success).toBe(false);
  });

  it.each([
    { version: 2 }, { surface: "web" }, { engines: ["godot"] }, { engines: ["three-3d", "three-3d"] },
    { engines: ["other"] }, { local3d: { available: false, command: "run" } }, { managedBilling: true },
    { localProject: { available: false, reason: " " } }, { unexpected: true },
  ])("fails closed on invalid declarations %o", patch => {
    expect(HostCapabilitiesSchema.safeParse({ ...cloudHostCapabilities(), ...patch }).success).toBe(false);
  });
});
