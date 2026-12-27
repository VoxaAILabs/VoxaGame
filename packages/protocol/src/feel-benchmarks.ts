export type FeelCapabilityPack = "action-driving" | "tactile-object-studio" | "rule-puzzle-mechanics";

export interface FeelBookmarkOption {
  readonly id: string;
  readonly label: string;
  readonly labelEn: string;
  readonly pack: FeelCapabilityPack;
}

export const FEEL_BOOKMARK_OPTIONS: readonly FeelBookmarkOption[] = [
  { id: "bm-core-action", label: "连续转向", labelEn: "Steering", pack: "action-driving" },
  { id: "bm-corner-drift", label: "弯道漂移", labelEn: "Corner drift", pack: "action-driving" },
  { id: "bm-brake-recovery", label: "制动回正", labelEn: "Braking and recovery", pack: "action-driving" },
  { id: "bm-orbit-settle", label: "展台拖拽", labelEn: "Turntable drag", pack: "tactile-object-studio" },
  { id: "bm-mechanism-recover", label: "机关恢复", labelEn: "Mechanism recovery", pack: "rule-puzzle-mechanics" },
];

const PARAM_ALIASES: Readonly<Record<FeelCapabilityPack, Readonly<Record<string, string>>>> = {
  "action-driving": {
    turnRate: "gripSteerRate",
    steerResponsiveness: "gripSteerRate",
    steerRate: "gripSteerRate",
    maxSpeed: "topSpeed",
    acceleration: "accelRate",
  },
  "tactile-object-studio": {},
  "rule-puzzle-mechanics": {},
};

// Both callers supply declarations from the runtime modules for this fixture.
// An alias only names a target. It cannot grant a capability on its own.
export function resolveFeelParameter<T extends { key: string; type: string; applyPolicy?: string }>(
  pack: FeelCapabilityPack,
  declarations: ReadonlyMap<string, T>,
  key: string,
  type: "number" | "boolean",
): T | undefined {
  const aliases = PARAM_ALIASES[pack];
  const target = declarations.get(key) ??
    (Object.hasOwn(aliases, key) ? declarations.get(aliases[key]!) : undefined);
  return target?.type === type && (target.applyPolicy ?? "live") === "live" ? target : undefined;
}
