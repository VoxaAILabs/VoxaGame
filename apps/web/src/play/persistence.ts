import { PlayFeedCursorSchema, type PlayFeedCursor } from "@pressmake/cloud-contract";
import { PlayIdSchema, PlayReleaseIdSchema } from "@pressmake/protocol/play";
import type {
  PlayRecoveryCheckpoint,
  PlayDeviceProfile,
  PlayRemixReturnAnchor,
  PlayStateStorage,
  PlayTerminationCause,
} from "./types.js";

export const PLAY_CHECKPOINT_STORAGE_KEY = "voxa:play:recovery:v1" as const;
export const PLAY_REMIX_ANCHOR_STORAGE_KEY = "voxa:play:remix-anchor:v1" as const;
export const PLAY_AUDIO_PREF_STORAGE_KEY = "voxa:play:audio-pref:v1" as const;

const MAX_STORED_SEEN_PROJECTS = 200;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseOptionalCursor(value: unknown): PlayFeedCursor | null | undefined {
  if (value === null) return null;
  const parsed = PlayFeedCursorSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function parseRecoveryCheckpoint(raw: unknown): PlayRecoveryCheckpoint | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.version !== 1) return null;
  const release = PlayReleaseIdSchema.safeParse(raw.releaseId);
  if (!release.success) return null;
  const cursor = parseOptionalCursor(raw.cursor);
  if (cursor === undefined) return null;

  let batchId: string | null = null;
  if (raw.batchId !== null) {
    const parsedBatch = PlayIdSchema.safeParse(raw.batchId);
    if (!parsedBatch.success) return null;
    batchId = parsedBatch.data;
  }

  let projectIdentity: string | undefined;
  if (raw.projectIdentity !== undefined) {
    const parsedProj = PlayIdSchema.safeParse(raw.projectIdentity);
    if (!parsedProj.success) return null;
    projectIdentity = parsedProj.data;
  }

  if (
    typeof raw.catalogRevision !== "number" ||
    !Number.isInteger(raw.catalogRevision) ||
    raw.catalogRevision < 0
  ) {
    return null;
  }
  if (typeof raw.index !== "number" || !Number.isInteger(raw.index) || raw.index < 0) {
    return null;
  }
  if (
    typeof raw.generation !== "number" ||
    !Number.isInteger(raw.generation) ||
    raw.generation <= 0
  ) {
    return null;
  }
  if (typeof raw.audioPreferredUnmuted !== "boolean") return null;
  if (
    typeof raw.updatedAtMs !== "number" ||
    !Number.isFinite(raw.updatedAtMs) ||
    raw.updatedAtMs < 0
  ) {
    return null;
  }

  let checkpoint: string | undefined;
  if (raw.checkpoint !== undefined) {
    if (typeof raw.checkpoint !== "string" || raw.checkpoint.length === 0 || raw.checkpoint.length > 256) {
      return null;
    }
    checkpoint = raw.checkpoint;
  }

  if (!Array.isArray(raw.seenProjectIds) || raw.seenProjectIds.length > MAX_STORED_SEEN_PROJECTS) {
    return null;
  }
  const seenProjectIds: string[] = [];
  for (const item of raw.seenProjectIds) {
    const parsedId = PlayIdSchema.safeParse(item);
    if (!parsedId.success) return null;
    seenProjectIds.push(parsedId.data);
  }

  return {
    version: 1,
    releaseId: release.data,
    ...(projectIdentity !== undefined ? { projectIdentity } : {}),
    cursor,
    batchId,
    catalogRevision: raw.catalogRevision,
    index: raw.index,
    generation: raw.generation,
    ...(checkpoint !== undefined ? { checkpoint } : {}),
    audioPreferredUnmuted: raw.audioPreferredUnmuted,
    seenProjectIds,
    updatedAtMs: raw.updatedAtMs,
  };
}

function parseRemixReturnAnchor(raw: unknown): PlayRemixReturnAnchor | null {
  if (!isPlainRecord(raw)) return null;
  const release = PlayReleaseIdSchema.safeParse(raw.releaseId);
  const project = PlayIdSchema.safeParse(raw.projectIdentity);
  if (!release.success || !project.success) return null;
  const cursor = parseOptionalCursor(raw.cursor);
  if (cursor === undefined) return null;

  let batchId: string | null = null;
  if (raw.batchId !== null) {
    const parsedBatch = PlayIdSchema.safeParse(raw.batchId);
    if (!parsedBatch.success) return null;
    batchId = parsedBatch.data;
  }

  if (typeof raw.index !== "number" || !Number.isInteger(raw.index) || raw.index < 0) return null;
  if (typeof raw.returnUrl !== "string" || raw.returnUrl.length === 0 || raw.returnUrl.length > 1024) {
    return null;
  }
  if (typeof raw.savedAtMs !== "number" || !Number.isFinite(raw.savedAtMs) || raw.savedAtMs < 0) {
    return null;
  }

  return {
    releaseId: release.data,
    projectIdentity: project.data,
    cursor,
    batchId,
    index: raw.index,
    returnUrl: raw.returnUrl,
    savedAtMs: raw.savedAtMs,
  };
}

export interface PlayRecoveryPlan {
  readonly cause: PlayTerminationCause;
  readonly releaseId: string;
  readonly projectIdentity?: string;
  readonly cursor: PlayFeedCursor | null;
  readonly batchId: string | null;
  readonly index: number;
  readonly previousGeneration: number;
  readonly restoredGeneration: number;
  readonly checkpoint?: string;
  readonly muted: true;
  readonly prefetchEnabled: false;
  readonly recentlyRecovered: true;
  readonly seenProjectIds: readonly string[];
}

export function recoveryStorage(storage: PlayStateStorage | undefined, session: string,
  profile: PlayDeviceProfile, filters: string): PlayStateStorage | undefined {
  if (!storage) return;
  const suffix = JSON.stringify([session, profile, filters]);
  return {
    getItem: key => storage.getItem(key + suffix),
    setItem: (key, value) => storage.setItem(key + suffix, value),
    removeItem: key => storage.removeItem(key + suffix),
  };
}

export function createMemoryStorageAdapter(initial?: Record<string, string>): PlayStateStorage {
  const store = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

export function createBrowserStorageAdapter(win: Window): PlayStateStorage {
  try {
    const storage = win.sessionStorage;
    const probeKey = "voxa:play:probe";
    storage.setItem(probeKey, "1");
    storage.removeItem(probeKey);
    return {
      getItem: (key) => {
        try {
          return storage.getItem(key);
        } catch {
          return null;
        }
      },
      setItem: (key, value) => {
        try {
          storage.setItem(key, value);
        } catch {
          // Ignore quota/private-mode storage errors; recovery degrades gracefully.
        }
      },
      removeItem: (key) => {
        try {
          storage.removeItem(key);
        } catch {
          // Ignore storage errors.
        }
      },
    };
  } catch {
    return createMemoryStorageAdapter();
  }
}

export function saveRecoveryCheckpoint(
  storage: PlayStateStorage | undefined,
  checkpoint: PlayRecoveryCheckpoint,
): void {
  if (!storage) return;
  const trimmed: PlayRecoveryCheckpoint = {
    ...checkpoint,
    seenProjectIds: checkpoint.seenProjectIds.slice(-MAX_STORED_SEEN_PROJECTS),
  };
  const parsed = parseRecoveryCheckpoint(trimmed);
  if (!parsed) return;
  storage.setItem(PLAY_CHECKPOINT_STORAGE_KEY, JSON.stringify(parsed));
}

export function loadRecoveryCheckpoint(
  storage: PlayStateStorage | undefined,
): PlayRecoveryCheckpoint | null {
  if (!storage) return null;
  const raw = storage.getItem(PLAY_CHECKPOINT_STORAGE_KEY);
  if (!raw) return null;
  try {
    return parseRecoveryCheckpoint(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function clearRecoveryCheckpoint(storage: PlayStateStorage | undefined): void {
  storage?.removeItem(PLAY_CHECKPOINT_STORAGE_KEY);
}

export function createRecoveryPlanFromCheckpoint(
  checkpoint: PlayRecoveryCheckpoint,
  cause: PlayTerminationCause = "content_process_terminated",
): PlayRecoveryPlan {
  const previousGeneration = Math.max(1, checkpoint.generation);
  return {
    cause,
    releaseId: checkpoint.releaseId,
    ...(checkpoint.projectIdentity !== undefined
      ? { projectIdentity: checkpoint.projectIdentity }
      : {}),
    cursor: checkpoint.cursor,
    batchId: checkpoint.batchId,
    index: checkpoint.index,
    previousGeneration,
    restoredGeneration: previousGeneration + 1,
    ...(checkpoint.checkpoint !== undefined ? { checkpoint: checkpoint.checkpoint } : {}),
    muted: true,
    prefetchEnabled: false,
    recentlyRecovered: true,
    seenProjectIds: checkpoint.seenProjectIds,
  };
}

export function saveAudioPreference(
  storage: PlayStateStorage | undefined,
  preferredUnmuted: boolean,
): void {
  if (!storage) return;
  storage.setItem(PLAY_AUDIO_PREF_STORAGE_KEY, preferredUnmuted ? "unmuted" : "muted");
}

export function loadAudioPreference(storage: PlayStateStorage | undefined): boolean {
  if (!storage) return false;
  return storage.getItem(PLAY_AUDIO_PREF_STORAGE_KEY) === "unmuted";
}

export function saveRemixReturnAnchor(
  storage: PlayStateStorage | undefined,
  anchor: PlayRemixReturnAnchor,
): void {
  if (!storage) return;
  const parsed = parseRemixReturnAnchor(anchor);
  if (!parsed) return;
  storage.setItem(PLAY_REMIX_ANCHOR_STORAGE_KEY, JSON.stringify(parsed));
}

export function loadRemixReturnAnchor(
  storage: PlayStateStorage | undefined,
): PlayRemixReturnAnchor | null {
  if (!storage) return null;
  const raw = storage.getItem(PLAY_REMIX_ANCHOR_STORAGE_KEY);
  if (!raw) return null;
  try {
    return parseRemixReturnAnchor(JSON.parse(raw));
  } catch {
    return null;
  }
}
