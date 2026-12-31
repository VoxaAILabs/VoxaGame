import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseSkillMarkdown, parseReferenceMarkdown } from "../src/skill-markdown.ts";

// Never discover prompt inputs from a project, a plugin, or a directory listing.
const studio = [
  "game-studio", "game-playtest-qa", "game-ui-frontend", "game-juice-tuning", "visual-juice-vfx",
  "platformer-3c", "roguelike-balance", "playable-ad-9x16", "sprite-2d-pipeline", "3d-asset-pipeline",
];
const engines = { "phaser-2d": "phaser-2d", "three-3d-creator": "three-3d" };
const references = {
  "game-ui-frontend": ["in-game-diegetic-ui", "mobile-control-matrix"],
  "phaser-2d": ["live-growth-workflow"],
  "three-3d-creator": [
    "live-growth-workflow", "combat-and-telemetry", "custom-vfx-authoring", "driving-presets",
    "procedural-sculpt-and-foliage", "racing-audio", "three-runtime-api", "vib3-visual-kits",
  ],
};

function read(relative, slug, parse) {
  const path = fileURLToPath(new URL("../../" + relative, import.meta.url));
  if (realpathSync(path) !== path) throw new Error("Unexpected link in reviewed skill: " + relative);
  // A frozen line array preserves the original Markdown bytes across checkouts,
  // including the final newline. Hash the reconstructed source, not its container.
  const bytes = relative.endsWith(".json")
    ? Buffer.from(JSON.parse(readFileSync(path, "utf8")).join("\n"))
    : readFileSync(path);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return { slug, ...parse(text, slug), sha256Hex: createHash("sha256").update(bytes).digest("hex") };
}

const skills = [...studio, ...Object.keys(engines)].map(slug => {
  const engine = engines[slug];
  const dir = (engine ? "engines/" + engine : "agent") + "/skills/" + slug + "/";
  return {
    ...read(dir + "SKILL.md", slug, parseSkillMarkdown),
    // Sealed cloud jobs bind both the Markdown hash and its rendered text.
    // These two skill bodies changed after v0.3.12 (6cd6dd47).
    v0312: slug === "three-3d-creator" || slug === "3d-asset-pipeline"
      ? read("core/scripts/authoring-v0.3.12/" + slug + ".md", slug, parseSkillMarkdown) : null,
    // Both 0.3.13 policies used this asset guide. #352 changed the driving reference only.
    v0313: slug === "3d-asset-pipeline"
      ? read("core/scripts/authoring-v0.3.13/3d-asset-pipeline.json", slug, parseSkillMarkdown) : null,
    scope: engine ? "engine" : "studio",
    references: (references[slug] ?? []).map(ref => ({
      ...read(dir + "references/" + ref + ".md", ref, parseReferenceMarkdown),
      v0313: slug === "three-3d-creator" && ref === "driving-presets"
        ? read("core/scripts/authoring-v0.3.13/driving-presets.json", ref, parseReferenceMarkdown) : null,
      v0313Driving: slug === "three-3d-creator" && ref === "driving-presets"
        ? read("core/scripts/authoring-v0.3.13/driving-presets-352.json", ref, parseReferenceMarkdown) : null,
    })),
  };
});

// Source tests and packaged hosts share the same data when CI restores only dist.
const output = new URL(import.meta.resolve("#reviewed-skills"));
mkdirSync(new URL(".", output), { recursive: true });
writeFileSync(output, JSON.stringify(skills) + "\n");
