import { describe, expect, it } from "vitest";
import { NumberTuningParamSpecSchema } from "@pressmake/protocol";
import { namedControl } from "./tuning-choices.js";

const spec = NumberTuningParamSpecSchema.parse({
  type: "number", key: "surface", label: "饰面", labelEn: "Finish", defaultValue: 0,
  min: 0, max: 1, step: 1, category: "presentation",
});

describe("numeric control display hints", () => {
  it("keeps actual numeric values and uses the supplied palette in either locale", () => {
    const control = NumberTuningParamSpecSchema.parse({ ...spec, choices: [
      { value: 0, label: "蓝", labelEn: "Blue", color: "#0354d0" },
      { value: 1, label: "灰", color: "url(unknown)" },
    ] });
    expect(namedControl(control, "Finish", true)).toEqual({
      title: "Finish", options: [{ value: 0, label: "Blue", color: "#0354d0" }, { value: 1, label: "灰" }],
    });
    expect(namedControl(control, "饰面", false)?.options[0]?.label).toBe("蓝");
  });

  it("recognizes existing numbered choices without interpreting ordinary numeric labels", () => {
    const pace = { ...spec, label: "节奏（0极速/1标准）", labelEn: "Pace (0 Fast / 1 Normal)" };
    expect(namedControl(pace, pace.labelEn, true)).toEqual({
      title: "Pace", options: [{ value: 0, label: "Fast" }, { value: 1, label: "Normal" }],
    });
    const paint = { ...spec, label: "外观 · 0 深蓝 / 1 朱红" };
    expect(namedControl(paint, paint.label, false)?.options.map(c => c.color)).toEqual(["#3b82f6", "#ef4444"]);
    expect(namedControl(spec, "Speed (km/h)", true)).toBeUndefined();
  });

  it("keeps sliders usable when hints are incomplete, ambiguous or malformed", () => {
    const hints = [{ label: "A", value: 0 }, { label: "B", value: 1 }];
    expect(namedControl({ ...spec, step: .5, choices: hints }, spec.label, false)).toBeUndefined();
    expect(namedControl({ ...spec, choices: [hints[0]!, hints[0]!] }, spec.label, false)).toBeUndefined();
    expect(NumberTuningParamSpecSchema.parse({ ...spec, choices: "legacy" }).choices).toBeUndefined();
  });
});
