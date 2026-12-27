// Run after publishing a stable release, before handing off the static site.
import { readFileSync, writeFileSync } from "node:fs";

const [mode = "--check", ...rest] = process.argv.slice(2);
if (!["--check", "--write"].includes(mode) || rest.length) {
  throw new Error("Usage: node scripts/sync-website-release.mjs [--check|--write]");
}

const repo = "VoxaAILabs/VoxaGame";
const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
  signal: AbortSignal.timeout(15_000),
});
if (!response.ok) throw new Error(`Cannot read GitHub Releases (HTTP ${response.status})`);
const release = await response.json();
const tag = release.tag_name;
if (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(tag)) {
  throw new Error("Expected a published stable version tag");
}

const version = tag.slice(1);
const name = `VoxaGame-${version}-mac-arm64.dmg`;
const asset = release.assets.find((a) => a.name === name && a.state === "uploaded");
const url = `https://github.com/${repo}/releases/download/${tag}/${name}`;
if (asset?.browser_download_url !== url || !(asset.size > 0)) {
  throw new Error("No matching published Apple silicon DMG. Check " + release.html_url);
}
const otherInstaller = release.assets.find((a) =>
  a.name !== name && /\.(exe|msi|msix|dmg|pkg|deb|rpm|AppImage)$/i.test(a.name)
);
if (otherInstaller) {
  throw new Error(`Found ${otherInstaller.name}. Review the homepage and README platform notes first.`);
}
const download = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(15_000) });
if (!download.ok || Number(download.headers.get("content-length")) !== asset.size) {
  throw new Error("Could not verify the published DMG at " + url);
}

// Validate every edit before writing anything. Never advance to an unpublished package.json version.
const changes = new Map();
for (const file of ["website/config.js", "README.md", "README.zh-CN.md", "README.ja.md"]) {
  const path = new URL(`../${file}`, import.meta.url);
  const source = readFileSync(path, "utf8");
  const config = file === "website/config.js";
  const pattern = config
    ? /^  version: "[^"]+",\n  macArm64Url: "[^"]+",/gm
    : /<a href="https:\/\/github\.com\/VoxaAILabs\/VoxaGame\/releases\/download\/[^"]+\.dmg">([^<]+ DMG )v[\d.]+<\/a>/g;
  if (source.match(pattern)?.length !== 1) throw new Error("Check the download entry in " + file);
  const replacement = config
    ? `  version: "${version}",\n  macArm64Url: "${url}",`
    : `<a href="${url}">$1${tag}</a>`;
  const updated = source.replace(pattern, replacement);
  if (updated !== source) changes.set(path, updated);
}
if (changes.size && mode === "--check") {
  throw new Error(`Release links differ from ${tag}. Run with --write to refresh them.`);
}
for (const [file, text] of changes) writeFileSync(file, text);
console.log(`Verified ${url} (${asset.size} bytes). Updated ${changes.size} files.`);
