import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  buildGameIframeAttributes,
  buildPortalPlayUrl,
  buildSandboxOrigin,
  type CloudPublishedRelease,
} from "@pressmake/cloud-contract";
import { describe, expect, it } from "vitest";
import { PORTAL_CLIENT_JS } from "./portal-client.js";
import {
  cinemaCss,
  cinemaCssPath,
  renderCommunitySquareHtml,
  renderDesktopAuthHtml,
  renderPlayEmbedHtml,
  renderPlayShellHtml,
  renderReleaseUnavailableHtml,
} from "./templates.js";

const releaseId = "k9m4p2x7q3n8v5r1";
const release: CloudPublishedRelease = {
  releaseId,
  title: "Air <Race> & Co",
  description: "Race the clock",
  tags: ["arcade"],
  engineId: "phaser-2d",
  servingProfile: "standard-static",
  visibility: "public",
  status: "active",
  entry: "index.html",
  totalBytes: 1024,
  fileCount: 1,
  artifactDigestHex: "a".repeat(64),
  requiresWasmEval: false,
  playUrl: buildPortalPlayUrl(releaseId),
  sandboxOrigin: buildSandboxOrigin(releaseId),
  author: { id: "usr_1", handle: "pilot", displayName: "Test Pilot" },
  publishedAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

// SHA-256 of the full UTF-8 responses before the style extraction (fe8652eb).
describe.each([
  {
    locale: "en-US",
    gallery: "ae44967e3be1ba193dec25fd205969365132bd78d0fa2f65c129ecda3c91f1ce",
    share: "861f73a1b61e986c0f5c8640085a4e10ff1265503c55bea342268470ea556259",
    embed: "8acb6eead1a6efd014585f231d3c9daf5f7a559d85985e697781296b78ef5103",
    unavailable: "856104d9ff282f83a7ecd2cea8ac1d42133ea9ab360e3c04815cdc842c67ee35",
  },
  {
    locale: "zh-CN",
    gallery: "2bc40a31567cc8adadd4de46831ef128d6c98e5bf3d414ac48870d396b4e71b6",
    share: "bfa7ed29af021b56e5e906d66011012fcc3be948460923f1369c808f92d2017f",
    embed: "3f18afa8c22916901c67a8612aba6b432e06012f87e811b4b3103c67d8f78f6f",
    unavailable: "f8600550d484901ab42ff5c003943f57ca6405965f848da0a920d22c9ec61de1",
  },
] as const)("portal templates ($locale)", ({ locale, gallery, share, embed, unavailable }) => {
  const english = locale === "en-US";
  const iframe = buildGameIframeAttributes({ releaseId, title: release.title, locale });

  it("preserves the gallery and unavailable pages with inline styles", () => {
    const html = renderCommunitySquareHtml({
      locale,
      items: [release],
      nextCursor: null,
      source: "d1",
      query: { limit: 12, sort: "latest" },
    });
    expect(sha256(html)).toBe(gallery);
    expect(sha256(renderReleaseUnavailableHtml({ status: "not_found", english, releaseId }))).toBe(unavailable);
  });

  it("preserves the share page and its chromeless embed", () => {
    const html = renderPlayShellHtml({ release, iframe, english, noindex: false });
    expect(sha256(html)).toBe(share);
    expect(sha256(renderPlayEmbedHtml({ release, iframe, locale }))).toBe(embed);

    // Same pre-R6-C HTML and client baselines as cloud-service.test.ts.
    const htmlBytes = gzipSync(html).byteLength;
    const coldBytes = htmlBytes + gzipSync(cinemaCss).byteLength + gzipSync(PORTAL_CLIENT_JS).byteLength;
    expect(htmlBytes).toBeLessThanOrEqual(5 * 1024);
    expect(coldBytes - (8876 + 5061)).toBeLessThanOrEqual(5 * 1024);
  });
});

it("preserves the external cinema stylesheet and path", () => {
  expect(cinemaCssPath).toBe("/assets/portal-play-v1.css");
  expect(sha256(cinemaCss)).toBe("8f5427658d18ba1a07809a00660e1a7f5e552b0ee0e9ca04d9389dc5cfa51f55");
});

it("preserves the desktop sign-in error page", () => {
  const html = renderDesktopAuthHtml({ valid: false, githubAvailable: false, emailAvailable: false });
  expect(sha256(html)).toBe("3cd8cf43c2ecbde7ff8705cc8dc5b5df7dc3197ee4946b5940452bf02f3f7f2f");
});
