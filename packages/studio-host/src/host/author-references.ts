import { probeImageBytes } from "@pressmake/core";
import type { AuthorReference } from "@pressmake/core/authoring";
import {
  creatorMediaPolicy, effectiveMediaRules, mediaBlocked, MAX_REFERENCE_IMAGE_RAW_BYTES, UserPromptImageAttachmentSchema,
  type CreatorMediaPolicy, type UserPromptImageAttachment,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";

export interface AuthorTarget {
  image: UserPromptImageAttachment;
  reference: AuthorReference;
}

/** A generation ban alone does not withdraw the creator's own local attachments. */
export function allowsCreatorImages(policy: CreatorMediaPolicy | undefined) {
  if (mediaBlocked(policy, "user")) return false;
  return !effectiveMediaRules(policy).some(rule => {
    if (rule.effect !== "deny") return false;
    if (rule.source === "reference" || rule.evidence === "strictZeroExternalAssets") return true;
    if (rule.provider || rule.slot) return false;
    const sources = creatorMediaPolicy(rule.evidence).rules.filter(r => r.effect === "deny").map(r => r.source);
    return sources.includes("downloads") && sources.includes("image") && sources.includes("model3d");
  });
}

export function creatorTargets(images: readonly UserPromptImageAttachment[] | undefined, policy?: CreatorMediaPolicy): AuthorTarget[] {
  if (!images?.length || !allowsCreatorImages(policy)) return [];
  return images.flatMap((raw, index) => {
    const parsed = UserPromptImageAttachmentSchema.safeParse(raw);
    if (!parsed.success) return [];
    const image = parsed.data;
    const encoded = image.dataUrl.split(",")[1]!.replace(/\s+/g, "");
    if (!image.dataUrl.trim().toLowerCase().startsWith("data:" + image.mediaType + ";base64,")) return [];
    try {
      const bytes = Buffer.from(encoded, "base64");
      const info = probeImageBytes(bytes, { maxBytes: MAX_REFERENCE_IMAGE_RAW_BYTES, stillOnly: true });
      if (info.mediaType !== image.mediaType || encoded.replace(/=+$/, "") !== bytes.toString("base64").replace(/=+$/, "")) return [];
      image.dataUrl = "data:" + info.mediaType + ";base64," + bytes.toString("base64");
      return [{ image, reference: { number: index + 1, width: info.width, height: info.height, source: "creator" as const, sha256Hex: sha256Hex(bytes),
        ...(image.name ? { name: image.name } : {}) } }];
    } catch {
      return [];
    }
  });
}
