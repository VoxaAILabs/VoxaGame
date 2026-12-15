import { describe, expect, it, vi } from "vitest";
import {
  MAX_REFERENCE_IMAGE_ATTACHMENTS,
  MAX_REFERENCE_IMAGE_DATA_URL_CHARS,
  MAX_REFERENCE_IMAGE_RAW_BYTES,
  UserPromptImageAttachmentSchema,
} from "@pressmake/protocol";
import {
  MAX_ATTACHMENT_DATA_URL_LENGTH,
  MAX_ATTACHMENT_RAW_BYTES,
  MAX_COMPOSER_ATTACHMENTS,
  appendComposerAttachment,
  prepareComposerAttachment,
  validateComposerAttachment,
} from "./composer-attachments.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("composer-attachments unified L8 reference-image contract", () => {
  it("exports unified constants aligned with @pressmake/protocol (16 MiB raw, ~22 MiB DataURL, 6 attachments)", () => {
    expect(MAX_ATTACHMENT_RAW_BYTES).toBe(16 * 1024 * 1024);
    expect(MAX_ATTACHMENT_RAW_BYTES).toBe(MAX_REFERENCE_IMAGE_RAW_BYTES);
    expect(MAX_ATTACHMENT_DATA_URL_LENGTH).toBe(MAX_REFERENCE_IMAGE_DATA_URL_CHARS);
    expect(MAX_COMPOSER_ATTACHMENTS).toBe(6);
    expect(MAX_COMPOSER_ATTACHMENTS).toBe(MAX_REFERENCE_IMAGE_ATTACHMENTS);
  });

  it("accepts a 15 MiB raw PNG (~20 MiB base64 DataURL) across both composer validation and protocol schema", () => {
    const raw15MiB = Buffer.alloc(15 * 1024 * 1024, 0x42);
    const dataUrl = `data:image/png;base64,${raw15MiB.toString("base64")}`;
    // Previously rejected by the old 12 MiB DataURL cap!
    expect(dataUrl.length).toBeGreaterThan(12 * 1024 * 1024);
    expect(dataUrl.length).toBeLessThanOrEqual(MAX_ATTACHMENT_DATA_URL_LENGTH);

    const candidate = {
      id: "att-15mb",
      name: "4k-concept.png",
      mediaType: "image/png" as const,
      dataUrl,
    };
    const checked = validateComposerAttachment(candidate);
    expect(checked.ok).toBe(true);
    expect(() => UserPromptImageAttachmentSchema.parse(candidate)).not.toThrow();
  });

  it("enforces the unified 6-attachment cap cleanly", () => {
    let list: Array<{ id: string; mediaType: "image/png"; dataUrl: string }> = [];
    for (let i = 0; i < MAX_COMPOSER_ATTACHMENTS; i++) {
      const res = appendComposerAttachment(list, {
        id: `att-${i + 1}`,
        mediaType: "image/png",
        dataUrl: TINY_PNG_DATA_URL,
      });
      expect(res.ok).toBe(true);
      if (res.ok) list = res.next as typeof list;
    }
    expect(list).toHaveLength(6);
    const overflow = appendComposerAttachment(list, {
      id: "att-7",
      mediaType: "image/png",
      dataUrl: TINY_PNG_DATA_URL,
    });
    expect(overflow.ok).toBe(false);
  });

  it("auto-compresses oversized attachments via prepareComposerAttachment instead of rejecting upfront", async () => {
    const oversizedDataUrl = `data:image/png;base64,${"A".repeat(MAX_ATTACHMENT_DATA_URL_LENGTH + 1024)}`;
    const compress = vi.fn(async () => ({
      mediaType: "image/webp" as const,
      dataUrl: "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
    }));

    const prepared = await prepareComposerAttachment(
      {
        id: "att-huge",
        name: "huge-render.png",
        mediaType: "image/png",
        dataUrl: oversizedDataUrl,
      },
      { compress },
    );
    expect(compress).toHaveBeenCalledOnce();
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(prepared.compressed).toBe(true);
      expect(prepared.attachment.mediaType).toBe("image/webp");
    }

    // If compression cannot shrink it enough, still fails cleanly
    const failed = await prepareComposerAttachment(
      {
        id: "att-huge-2",
        mediaType: "image/png",
        dataUrl: oversizedDataUrl,
      },
      { compress: async () => null },
    );
    expect(failed.ok).toBe(false);
  });
});
