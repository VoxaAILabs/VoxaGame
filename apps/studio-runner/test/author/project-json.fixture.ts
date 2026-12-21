// Match the production issue histogram without storing any creator data.
export function brokenConstraints(original: string) {
  const { visualDirection: _, ...base } = JSON.parse(original);
  const probe = { scenario: "jump" };
  return JSON.stringify({
    ...base,
    lockedRules: Array(6).fill("keep the restart"),
    customInstructions: ["one jump"],
    artDirection: { "/Users/privateFixture/token": "hiddenValue" },
    experienceProbe: probe,
    regressionProbes: Array(6).fill(probe),
  });
}
