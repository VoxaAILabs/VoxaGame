import { z } from "zod";
import { PlayIdSchema as id } from "@pressmake/protocol/play";
import { scanTextForSecrets, validateSafeRelativeArtifactPath } from "../manifest-security.js";

// Both the runner and the accounting recovery path persist these values.
export const sourcePath = z.string().refine(path => validateSafeRelativeArtifactPath(path).ok &&
  !path.split("/").some(part => part.startsWith(".") || /^(node_modules|vendor_modules)$/i.test(part)));
const text = z.string().max(512_000).refine(value => !scanTextForSecrets(value).length);
const parentRevision = z.number().int().safe().nonnegative();
const mutation = { path: sourcePath, parentRevision };
const replacement = { ...mutation, find: z.string().min(1).max(512_000), replace: text };
const scalar = z.union([z.number().finite(), z.boolean()]);
const prompt = z.string().trim().min(1).max(8000);

export const MediaSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("image"), prompt, reference: sourcePath.optional() }).strict(),
  z.object({ kind: z.literal("speech"), prompt, voice: id }).strict(),
  z.object({ kind: z.literal("sfx"), prompt, seconds: z.number().min(0.5).max(30) }).strict(),
  z.object({ kind: z.literal("music"), prompt, seconds: z.number().min(3).max(600) }).strict(),
  z.object({ kind: z.literal("model3d"), prompt, reference: sourcePath.optional(),
    humanoid: z.boolean(), triangles: z.number().int().min(100).max(300_000) }).strict(),
  z.object({ kind: z.literal("rig"), source: sourcePath, triangles: z.number().int().min(100).max(200_000) }).strict(),
  z.object({ kind: z.literal("animation"), source: sourcePath,
    actions: z.array(z.object({ slot: id, motion: z.string().trim().min(1).max(1024) }).strict()).min(1).max(5) }).strict(),
]);
export type Media = z.infer<typeof MediaSchema>;

export const AuthorToolSchema = z.discriminatedUnion("name", [
  z.object({ name: z.literal("list_dir"), path: sourcePath.optional() }).strict(),
  z.object({ name: z.literal("read_file"), path: sourcePath,
    offset: z.number().int().safe().nonnegative().optional() }).strict(),
  z.object({ name: z.literal("search_files"), query: z.string().min(1).max(256) }).strict(),
  z.object({ name: z.literal("write_file"), ...mutation, content: text }).strict(),
  z.object({ name: z.literal("edit_file"), ...replacement }).strict(),
  z.object({ name: z.literal("patch_file"), ...replacement }).strict(),
  z.object({ name: z.literal("delete_file"), ...mutation }).strict(),
  z.object({ name: z.literal("apply_tuning_patch"), ...mutation,
    key: id.refine(k => !["constructor", "prototype", "__proto__"].includes(k)), value: scalar }).strict(),
  z.object({ name: z.literal("read_scene_context") }).strict(),
  z.object({ name: z.literal("request_media"), ...mutation, media: MediaSchema }).strict(),
  z.object({ name: z.literal("request_playtest"), parentRevision, actionId: id, seed: id }).strict(),
  z.object({ name: z.literal("request_decision"), question: prompt }).strict(),
]);
export type AuthorTool = z.infer<typeof AuthorToolSchema>;
export type TuningPatch = Extract<AuthorTool, { name: "apply_tuning_patch" }>;
export type MediaTool = Extract<AuthorTool, { name: "request_media" }>;
export type PlaytestTool = Extract<AuthorTool, { name: "request_playtest" }>;

const usage = z.number().int().safe().nonnegative();
export const TextResultSchema = z.union([
  // Keep reading paid single-call checkpoints written by previous versions.
  z.object({ tool: AuthorToolSchema, usage }).strict(),
  z.object({ tools: z.array(AuthorToolSchema).min(1), usage }).strict(),
  z.object({ repair: z.enum(["INVALID_ARGUMENTS", "INVALID_TOOL", "NO_TOOL", "MAX_TOKENS", "INVALID_STREAM", "UNSAFE_PAYLOAD"]), usage }).strict(),
  z.object({ rejected: z.enum(["INVALID_ADAPTER", "PROVIDER_REQUEST_BLOCKED", "PROVIDER_REQUEST_REJECTED"]),
    status: z.number().int().min(400).max(499).optional(), usage: z.literal(0) }).strict(),
]);
export type TextResult = z.infer<typeof TextResultSchema>;
