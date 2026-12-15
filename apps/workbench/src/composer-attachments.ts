import {
  MAX_REFERENCE_IMAGE_ATTACHMENTS,
  MAX_REFERENCE_IMAGE_DATA_URL_CHARS,
  MAX_REFERENCE_IMAGE_RAW_BYTES,
  type UserPromptImageAttachment,
} from "@pressmake/protocol";
import { tr } from "./i18n/runtime-locale.js";

export const MAX_COMPOSER_ATTACHMENTS = MAX_REFERENCE_IMAGE_ATTACHMENTS;

export const MAX_ATTACHMENT_RAW_BYTES = MAX_REFERENCE_IMAGE_RAW_BYTES;

export const MAX_ATTACHMENT_DATA_URL_LENGTH = MAX_REFERENCE_IMAGE_DATA_URL_CHARS;

export const ALLOWED_ATTACHMENT_MIME_TYPES = new Set<UserPromptImageAttachment["mediaType"]>([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

export function validateComposerAttachment(
  input: unknown,
): { ok: true; attachment: UserPromptImageAttachment } | { ok: false; reason: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: tr("附件格式无效", "Invalid attachment format") };
  }
  const obj = input as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id || id.length > 64) {
    return { ok: false, reason: tr("附件 ID 无效", "Invalid attachment ID") };
  }
  const mediaType = typeof obj.mediaType === "string" ? obj.mediaType.toLowerCase() : "";
  if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mediaType as UserPromptImageAttachment["mediaType"])) {
    return { ok: false, reason: tr("仅支持 PNG、JPEG 或 WebP 格式图片", "Only PNG, JPEG, or WebP images are supported") };
  }
  const dataUrl = typeof obj.dataUrl === "string" ? obj.dataUrl.trim() : "";
  if (dataUrl.length < 20 || dataUrl.length > MAX_ATTACHMENT_DATA_URL_LENGTH) {
    return { ok: false, reason: tr("图片大小超出限制", "Image size exceeds limit") };
  }
  const prefixMatch = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!prefixMatch) {
    return { ok: false, reason: tr("图片必须是有效的 base64 PNG/JPEG/WebP Data URL", "Image must be a valid base64 PNG/JPEG/WebP Data URL") };
  }
  if (prefixMatch[1]!.toLowerCase() !== mediaType) {
    return { ok: false, reason: tr("图片 MIME 类型与 Data URL 不一致", "Image MIME type does not match Data URL") };
  }
  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim().slice(0, 160) : undefined;
  return {
    ok: true,
    attachment: {
      id,
      ...(name ? { name } : {}),
      mediaType: mediaType as UserPromptImageAttachment["mediaType"],
      dataUrl,
    },
  };
}

export interface ComposerAttachmentCompressor {
  (input: {
    readonly dataUrl: string;
    readonly mediaType: UserPromptImageAttachment["mediaType"];
    readonly maxDataUrlLength: number;
  }): Promise<{
    readonly dataUrl: string;
    readonly mediaType: UserPromptImageAttachment["mediaType"];
  } | null>;
}

async function defaultBrowserCompressAttachment(input: {
  readonly dataUrl: string;
  readonly mediaType: UserPromptImageAttachment["mediaType"];
  readonly maxDataUrlLength: number;
}): Promise<{
  readonly dataUrl: string;
  readonly mediaType: UserPromptImageAttachment["mediaType"];
} | null> {
  if (typeof Image === "undefined" || typeof document === "undefined") return null;
  const img = await new Promise<HTMLImageElement | null>((resolve) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => resolve(null);
    el.src = input.dataUrl;
  });
  if (!img) return null;
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (w <= 0 || h <= 0) return null;
  const longest = Math.max(w, h);
  for (const edge of [2048, 1600, 1280, 960, 720]) {
    const scale = longest > edge ? edge / longest : 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const tries: Array<readonly [UserPromptImageAttachment["mediaType"], number | undefined]> =
      input.mediaType === "image/png"
        ? [["image/png", undefined], ["image/webp", 0.9], ["image/jpeg", 0.88]]
        : [[input.mediaType, 0.88], [input.mediaType, 0.78], ["image/jpeg", 0.78]];
    for (const [mime, quality] of tries) {
      try {
        const encoded = quality !== undefined ? canvas.toDataURL(mime, quality) : canvas.toDataURL(mime);
        if (encoded.startsWith(`data:${mime};base64,`) && encoded.length <= input.maxDataUrlLength) {
          return { dataUrl: encoded, mediaType: mime };
        }
      } catch {
        // Try next encoding format
      }
    }
  }
  return null;
}

/**
 * Validates an attachment candidate; when the image data URL exceeds the unified contract
 * budget, attempts automatic downscaling/compression before rejecting.
 */
export async function prepareComposerAttachment(
  candidate: unknown,
  opts?: { readonly compress?: ComposerAttachmentCompressor; readonly maxDataUrlLength?: number },
): Promise<{ ok: true; attachment: UserPromptImageAttachment; compressed: boolean } | { ok: false; reason: string }> {
  const direct = validateComposerAttachment(candidate);
  if (direct.ok) return { ok: true, attachment: direct.attachment, compressed: false };
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return direct;
  const obj = candidate as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const mediaType = typeof obj.mediaType === "string" ? obj.mediaType.toLowerCase() : "";
  const dataUrl = typeof obj.dataUrl === "string" ? obj.dataUrl.trim() : "";
  const maxDataUrlLength = opts?.maxDataUrlLength ?? MAX_ATTACHMENT_DATA_URL_LENGTH;
  if (
    !id ||
    id.length > 64 ||
    !ALLOWED_ATTACHMENT_MIME_TYPES.has(mediaType as UserPromptImageAttachment["mediaType"]) ||
    dataUrl.length <= maxDataUrlLength
  ) {
    return direct;
  }
  const prefixMatch = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!prefixMatch || prefixMatch[1]!.toLowerCase() !== mediaType) return direct;
  const compressor = opts?.compress ?? defaultBrowserCompressAttachment;
  const compressed = await compressor({
    dataUrl,
    mediaType: mediaType as UserPromptImageAttachment["mediaType"],
    maxDataUrlLength,
  });
  if (!compressed) return direct;
  const revalidated = validateComposerAttachment({
    ...obj,
    mediaType: compressed.mediaType,
    dataUrl: compressed.dataUrl,
  });
  if (!revalidated.ok) return revalidated;
  return { ok: true, attachment: revalidated.attachment, compressed: true };
}

export function appendComposerAttachment(
  list: readonly UserPromptImageAttachment[],
  candidate: unknown,
): { ok: true; next: UserPromptImageAttachment[] } | { ok: false; reason: string } {
  if (list.length >= MAX_COMPOSER_ATTACHMENTS) {
    return { ok: false, reason: tr(`最多附带 ${MAX_COMPOSER_ATTACHMENTS} 张参考图片`, `Up to ${MAX_COMPOSER_ATTACHMENTS} reference images allowed`) };
  }
  const validated = validateComposerAttachment(candidate);
  if (!validated.ok) return validated;
  return { ok: true, next: [...list, validated.attachment] };
}

export const WELCOME_ATTACHMENT_STORE_DB = "pressmake-welcome-attachments-v1";
export const WELCOME_ATTACHMENT_STORE_NAME = "drafts";
export const WELCOME_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;

export interface StoredWelcomeAttachmentsRecord {
  readonly key: string;
  readonly attachments: readonly UserPromptImageAttachment[];
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export type LoadWelcomeAttachmentsResult =
  | { ok: true; attachments: UserPromptImageAttachment[] }
  | { ok: false; reason: "unavailable" | "not_found" | "expired" | "corrupt" };

export function createWelcomeAttachmentDraftKey(): string {
  const random = globalThis.crypto;
  if (typeof random?.randomUUID === "function") return `wa-${random.randomUUID()}`;
  return `wa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function getIndexedDbFactory(override?: IDBFactory | null): IDBFactory | null {
  if (override !== undefined) return override;
  try {
    return typeof globalThis !== "undefined" && "indexedDB" in globalThis
      ? (globalThis.indexedDB ?? null)
      : null;
  } catch {
    return null;
  }
}

function openWelcomeAttachmentsDb(factoryOverride?: IDBFactory | null): Promise<IDBDatabase | null> {
  const idb = getIndexedDbFactory(factoryOverride);
  if (!idb || typeof idb.open !== "function") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = idb.open(WELCOME_ATTACHMENT_STORE_DB, 1);
      let blocked = false;
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(WELCOME_ATTACHMENT_STORE_NAME)) {
          db.createObjectStore(WELCOME_ATTACHMENT_STORE_NAME, { keyPath: "key" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (blocked) {
          db.close();
          return;
        }
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => {
        blocked = true;
        resolve(null);
      };
    } catch {
      resolve(null);
    }
  });
}

export async function saveWelcomeDraftAttachments(
  key: string,
  attachments: readonly UserPromptImageAttachment[],
  opts?: { nowMs?: number; expiresAtMs?: number; indexedDB?: IDBFactory | null },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const cleanKey = key.trim();
  if (!cleanKey || cleanKey.length > 128) {
    return { ok: false, reason: tr("附件草稿标识无效", "Invalid attachment draft key") };
  }
  const validated: UserPromptImageAttachment[] = [];
  for (const item of attachments.slice(0, MAX_COMPOSER_ATTACHMENTS)) {
    const check = validateComposerAttachment(item);
    if (!check.ok) return check;
    validated.push(check.attachment);
  }
  if (validated.length === 0) {
    return { ok: false, reason: tr("没有可保存的参考图", "No reference images to save") };
  }
  const db = await openWelcomeAttachmentsDb(opts?.indexedDB);
  if (!db) {
    return { ok: false, reason: tr("本地图片暂存不可用", "Local image staging unavailable") };
  }
  const now = opts?.nowMs ?? Date.now();
  const record: StoredWelcomeAttachmentsRecord = {
    key: cleanKey,
    attachments: validated,
    createdAtMs: now,
    expiresAtMs: opts?.expiresAtMs ?? now + WELCOME_ATTACHMENT_TTL_MS,
  };
  return await new Promise((resolve) => {
    try {
      const tx = db.transaction(WELCOME_ATTACHMENT_STORE_NAME, "readwrite");
      tx.objectStore(WELCOME_ATTACHMENT_STORE_NAME).put(record);
      tx.oncomplete = () => {
        db.close();
        resolve({ ok: true });
      };
      tx.onerror = () => {
        db.close();
        resolve({ ok: false, reason: tr("保存参考图草稿失败", "Failed to save reference image draft") });
      };
      tx.onabort = () => {
        db.close();
        resolve({ ok: false, reason: tr("保存参考图草稿被中断", "Reference image draft save aborted") });
      };
    } catch {
      db.close();
      resolve({ ok: false, reason: tr("保存参考图草稿异常", "Error saving reference image draft") });
    }
  });
}

export async function loadWelcomeDraftAttachments(
  key: string,
  opts?: { nowMs?: number; expectedCount?: number; indexedDB?: IDBFactory | null },
): Promise<LoadWelcomeAttachmentsResult> {
  const cleanKey = key.trim();
  if (!cleanKey) return { ok: false, reason: "not_found" };
  const db = await openWelcomeAttachmentsDb(opts?.indexedDB);
  if (!db) return { ok: false, reason: "unavailable" };
  const now = opts?.nowMs ?? Date.now();
  return await new Promise((resolve) => {
    try {
      const tx = db.transaction(WELCOME_ATTACHMENT_STORE_NAME, "readonly");
      const req = tx.objectStore(WELCOME_ATTACHMENT_STORE_NAME).get(cleanKey);
      req.onsuccess = () => {
        const raw = req.result as Partial<StoredWelcomeAttachmentsRecord> | undefined;
        db.close();
        if (!raw || typeof raw !== "object") {
          resolve({ ok: false, reason: "not_found" });
          return;
        }
        if (typeof raw.expiresAtMs !== "number" || !Number.isFinite(raw.expiresAtMs)) {
          resolve({ ok: false, reason: "corrupt" });
          return;
        }
        if (now >= raw.expiresAtMs) {
          void deleteWelcomeDraftAttachments(
            cleanKey,
            opts?.indexedDB !== undefined ? { indexedDB: opts.indexedDB } : undefined,
          );
          resolve({ ok: false, reason: "expired" });
          return;
        }
        if (!Array.isArray(raw.attachments) || raw.attachments.length === 0 || raw.attachments.length > MAX_COMPOSER_ATTACHMENTS) {
          resolve({ ok: false, reason: "corrupt" });
          return;
        }
        const validated: UserPromptImageAttachment[] = [];
        for (const item of raw.attachments) {
          const check = validateComposerAttachment(item);
          if (!check.ok) {
            resolve({ ok: false, reason: "corrupt" });
            return;
          }
          validated.push(check.attachment);
        }
        if (opts?.expectedCount !== undefined && validated.length !== opts.expectedCount) {
          resolve({ ok: false, reason: "corrupt" });
          return;
        }
        resolve({ ok: true, attachments: validated });
      };
      req.onerror = () => {
        db.close();
        resolve({ ok: false, reason: "unavailable" });
      };
    } catch {
      db.close();
      resolve({ ok: false, reason: "unavailable" });
    }
  });
}

export async function deleteWelcomeDraftAttachments(
  key: string,
  opts?: { indexedDB?: IDBFactory | null },
): Promise<void> {
  const cleanKey = key.trim();
  if (!cleanKey) return;
  const db = await openWelcomeAttachmentsDb(opts?.indexedDB);
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(WELCOME_ATTACHMENT_STORE_NAME, "readwrite");
      tx.objectStore(WELCOME_ATTACHMENT_STORE_NAME).delete(cleanKey);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); resolve(); };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function pruneWelcomeDraftAttachments(
  keepKey?: string | null,
  opts?: { nowMs?: number; indexedDB?: IDBFactory | null },
): Promise<void> {
  const db = await openWelcomeAttachmentsDb(opts?.indexedDB);
  if (!db) return;
  const now = opts?.nowMs ?? Date.now();
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(WELCOME_ATTACHMENT_STORE_NAME, "readwrite");
      const store = tx.objectStore(WELCOME_ATTACHMENT_STORE_NAME);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const val = cursor.value as Partial<StoredWelcomeAttachmentsRecord> | undefined;
        const entryKey = typeof val?.key === "string" ? val.key : String(cursor.key);
        const expired = typeof val?.expiresAtMs !== "number" || now >= val.expiresAtMs;
        if (expired || (keepKey !== undefined && entryKey !== keepKey)) {
          cursor.delete();
        }
        cursor.continue();
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); resolve(); };
    } catch {
      db.close();
      resolve();
    }
  });
}
