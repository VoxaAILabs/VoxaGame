import { scanTextForSecrets } from "@pressmake/cloud-contract";
import { PlayIdSchema } from "@pressmake/protocol/play";
import { StudioForkRequestSchema, StudioModelChoiceSchema, StudioStartSchema,
  type PreviewMoment, type StudioModelChoice, type StudioStart } from "@pressmake/protocol/studio";

export type Engine = "phaser-2d" | "three-3d";
type Command = { kind: "lookup"; commandId: string; projectId?: string; remix: boolean } |
  (StudioStart & { modelChoice: StudioModelChoice }) |
  { kind: "fork"; commandId: string; releaseId: string; expectedManifestDigest: string } |
  { kind: "edit"; moment?: PreviewMoment; commandId: string; projectId: string; baseRevision: number; prompt: string; modelChoice: StudioModelChoice } |
  { kind: "answer"; commandId: string; projectId: string; jobId: string; decisionSeq?: number; answer: string };

export type Pending = {
  command: Command;
  // Only this exact input generation may be consumed by the acknowledgement.
  submitted: string | null;
};
export type CreationDraft = {
  text: string;
  generation: string;
  engine: Engine;
  model: StudioModelChoice;
  templateId: string | null;
  pending: Pending | null;
  replyTo?: string | null;
  // Persist a reminder only. An expired mount can never be replayed from disk.
  markedRevision?: number;
};

const prefix = "vg-create-v1:";
const lifetime = 24 * 60 * 60 * 1000;
const memory = new WeakMap<HTMLElement, Map<string, string>>();
type Envelope = { draft: CreationDraft; expires: number; login: boolean };

function valid(command: Command, projectId?: string): boolean {
  if (!command || !PlayIdSchema.safeParse(command.commandId).success) return false;
  if (command.kind === "lookup") return command.projectId === projectId && typeof command.remix === "boolean";
  if (command.kind === "edit" || command.kind === "answer") {
    if (!projectId || command.projectId !== projectId) return false;
    return command.kind === "edit"
      ? !("moment" in command) && Number.isSafeInteger(command.baseRevision) && command.baseRevision > 0 &&
        typeof command.prompt === "string" && StudioModelChoiceSchema.safeParse(command.modelChoice).success
      : PlayIdSchema.safeParse(command.jobId).success && typeof command.answer === "string" &&
          (command.decisionSeq === undefined || (Number.isSafeInteger(command.decisionSeq) && command.decisionSeq >= 0));
  }
  if (projectId) return false;
  if (command.kind === "fork") {
    const { kind, ...source } = command;
    return StudioForkRequestSchema.safeParse(source).success;
  }
  return !!command.modelChoice && StudioStartSchema.safeParse(command).success;
}

function parse(raw: string, projectId?: string): Envelope | null {
  try {
    const envelope = JSON.parse(raw) as Envelope;
    const { draft, expires } = envelope;
    if (!Number.isFinite(expires) || expires <= Date.now() || expires > Date.now() + lifetime ||
        (draft.markedRevision !== undefined && (!Number.isSafeInteger(draft.markedRevision) || draft.markedRevision < 1)) ||
        typeof draft.text !== "string" || typeof draft.generation !== "string" ||
        !["phaser-2d", "three-3d"].includes(draft.engine) ||
        !StudioModelChoiceSchema.safeParse(draft.model).success ||
        !(draft.templateId === null || PlayIdSchema.safeParse(draft.templateId).success) ||
        (draft.pending !== null && !valid(draft.pending.command, projectId))) return null;
    return envelope;
  } catch {
    return null;
  }
}

// Never persist likely credentials, including the frozen copy of a request.
// Preserve an unrelated safe pending command when later typing is sensitive.
function storable(draft: CreationDraft): CreationDraft {
  const command = draft.pending?.command;
  const request = command && ("answer" in command ? command.answer : "prompt" in command ? command.prompt : "");
  const privateText = scanTextForSecrets(draft.text).length > 0;
  let pending = draft.pending;
  if (command && pending && ((command.kind === "edit" && command.moment) ||
      (request && scanTextForSecrets(request).length))) {
    // Keep only enough metadata for the authenticated GET. No empty or
    // redacted payload may be replayed under the original command ID.
    pending = { submitted: pending.submitted, command: {
      kind: "lookup", commandId: command.commandId, remix: command.kind === "remix",
      ...("projectId" in command && command.projectId ? {projectId: command.projectId} : {}),
    } };
  }
  return privateText || pending !== draft.pending
    ? { ...draft, text: privateText ? "" : draft.text, pending } : draft;
}

// Guests may hand off an idea only in the tab that explicitly started login.
// Signed-in drafts survive closing the tab. A stale tab cannot consume a newer write.
export function creationDrafts(root: HTMLElement, win: Window | null) {
  let fallback = memory.get(root);
  if (!fallback) memory.set(root, fallback = new Map());
  function storage(user: string | null) {
    try { return user ? win?.localStorage : win?.sessionStorage; } catch { return undefined; }
  }
  function key(user: string | null, route: string) {
    return prefix + JSON.stringify([user, route]);
  }
  function read(user: string | null, route: string) {
    const id = key(user, route);
    const store = storage(user);
    try { return fallback!.get(id) ?? store?.getItem(id) ?? null; } catch { return fallback!.get(id) ?? null; }
  }
  function write(user: string | null, route: string, value: string | null) {
    const id = key(user, route);
    const store = storage(user);
    if (value === null) fallback!.delete(id);
    else fallback!.set(id, value);
    try {
      if (value === null) store?.removeItem(id);
      else store?.setItem(id, value);
      if (store) fallback!.delete(id);
    } catch { /* Private storage may be disabled. Keep the current window usable. */ }
  }
  function removeStored(id: string, store: Storage | undefined) {
    fallback!.delete(id);
    try { store?.removeItem(id); } catch { /* Storage disabled. */ }
  }
  for (const store of [storage(null), storage("owner"), fallback]) {
    if (!store) continue;
    try {
      const keys = store instanceof Map ? [...store.keys()] : Object.keys(store);
      for (const id of keys) {
        if (!id.startsWith(prefix)) continue;
        try {
          const value = JSON.parse(store instanceof Map ? store.get(id)! : store.getItem(id)!);
          if (value?.expires > Date.now() && value.expires <= Date.now() + lifetime && value.draft) {
            const draft = storable(value.draft);
            if (draft !== value.draft) {
              const safe = JSON.stringify({ ...value, draft, login: false });
              if (store instanceof Map) store.set(id, safe);
              else store.setItem(id, safe);
            }
            continue;
          }
        } catch { /* Corrupt or obsolete record. */ }
        if (store instanceof Map) store.delete(id);
        else store.removeItem(id);
      }
    } catch { /* Storage unavailable. */ }
  }
  return {
    open(user: string | null, route: string, projectId?: string) {
      let prior = read(user, route);
      let redacted = false;
      const current = () => {
        if (prior !== read(user, route)) return false;
        if (prior !== null && !parse(prior, projectId)) {
          removeStored(key(user, route), storage(user));
          return false;
        }
        return true;
      };
      const guest = user && !projectId ? parse(read(null, route) ?? "") : null;
      const own = parse(prior ?? "", projectId);
      if (prior !== null && !own) {
        removeStored(key(user, route), storage(user));
        prior = null;
      }
      const transfer = guest?.login === true && !guest.draft.pending;
      if (user && guest) write(null, route, null);
      return {
        transfer, current,
        get redacted() { return redacted; },
        draft: transfer ? { ...guest.draft, pending: own?.draft.pending ?? null } : own?.draft,
        save(draft: CreationDraft | null, login = false) {
          if (!current()) return false;
          const expires = Date.now() + (user ? lifetime : 15 * 60 * 1000);
          const safe = draft && storable(draft);
          redacted = draft !== safe && !!draft &&
            (!!scanTextForSecrets(draft.text).length || !draft.markedRevision);
          prior = safe ? JSON.stringify({ draft: safe, expires, login: login && !redacted }) : null;
          write(user, route, prior);
          return true;
        },
      };
    },
    clearMemory(user: string | null) {
      const start = prefix + "[" + JSON.stringify(user) + ",";
      for (const id of fallback!.keys()) if (id.startsWith(start)) fallback!.delete(id);
    },
    forget(user: string, projectId: string) {
      write(user, "/create/" + projectId, null);
    },
  };
}
