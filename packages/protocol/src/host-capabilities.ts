import { z } from "zod";

export const HostFeatureSchema = z.object({
  available: z.boolean(),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict();
export type HostFeature = z.infer<typeof HostFeatureSchema>;

const cloudEngine = z.enum(["phaser-2d", "three-3d"]);
const desktopEngine = z.enum([...cloudEngine.options, "godot"]);
export type HostEngine = z.infer<typeof desktopEngine>;
const unavailable = HostFeatureSchema.extend({ available: z.literal(false) });
const common = {
  version: z.literal(1),
  cloudWorkspace: HostFeatureSchema,
  managedBilling: HostFeatureSchema,
};
const unique = (ids: string[]) => new Set(ids).size === ids.length;
const desktop = z.object({
  ...common,
  surface: z.literal("desktop"),
  engines: z.array(desktopEngine).refine(unique, "Duplicate engine"),
  localProject: HostFeatureSchema,
  local3d: HostFeatureSchema,
  cliProvider: HostFeatureSchema,
  lanPreview: HostFeatureSchema,
}).strict();
const cloud = z.object({
  ...common,
  surface: z.literal("cloud"),
  engines: z.array(cloudEngine).refine(unique, "Duplicate engine"),
  localProject: unavailable,
  local3d: unavailable,
  cliProvider: unavailable,
  lanPreview: unavailable,
}).strict();

/** Discovery only. Each write still requires authorization by the implementing host. */
export const HostCapabilitiesSchema = z.discriminatedUnion("surface", [desktop, cloud]);
export type HostCapabilities = z.infer<typeof HostCapabilitiesSchema>;
export type HostSurface = HostCapabilities["surface"];

type Overrides<T> = Partial<Omit<T, "version" | "surface">>;
const on = { available: true };
const off = { available: false, reason: "Unavailable on this host" };

export function desktopHostCapabilities(overrides: Overrides<z.infer<typeof desktop>> = {}) {
  return desktop.parse({
    engines: desktopEngine.options, localProject: on, local3d: on, cliProvider: on,
    lanPreview: on, cloudWorkspace: off, managedBilling: off,
    ...overrides, version: 1, surface: "desktop",
  });
}

export function cloudHostCapabilities(overrides: Overrides<z.infer<typeof cloud>> = {}) {
  return cloud.parse({
    engines: cloudEngine.options, localProject: off, local3d: off, cliProvider: off,
    lanPreview: off, cloudWorkspace: on, managedBilling: on,
    ...overrides, version: 1, surface: "cloud",
  });
}
