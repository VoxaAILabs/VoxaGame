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
const guestLifetime = 15 * 60 * 1000;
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

function sameIdea(a: CreationDraft, b: CreationDraft) {
  const x = a.model, y = b.model;
  return a.text === b.text && a.engine === b.engine && a.templateId === b.templateId &&
    x.effort === y.effort && (x.mode === "auto"
      ? y.mode === "auto" && x.allowedProviders.join() === y.allowedProviders.join()
      : y.mode === "explicit" && x.provider === y.provider && x.model === y.model);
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
  function read(id: string, store: Storage | undefined) {
    try { return fallback!.get(id) ?? store?.getItem(id) ?? null; } catch { return fallback!.get(id) ?? null; }
  }
  function write(id: string, store: Storage | undefined, value: string | null) {
    if (value === null) fallback!.delete(id);
    else fallback!.set(id, value);
    try {
      if (value === null) store?.removeItem(id);
      else store?.setItem(id, value);
      if (store) fallback!.delete(id);
    } catch { /* Private storage may be disabled. Keep the current window usable. */ }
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
  function record(id: string, user: string | null, projectId?: string) {
    const store = storage(user);
    let prior = read(id, store);
    const saved = prior === null ? null : parse(prior, projectId);
    if (prior !== null && !saved && prior === read(id, store)) {
      write(id, store, null);
      prior = null;
    }
    let redacted = false;
    const current = () => {
      if (prior !== read(id, store)) return false;
      if (prior === null || parse(prior, projectId)) return true;
      write(id, store, null);
      return false;
    };
    return {
      saved, current,
      get redacted() { return redacted; },
      save(draft: CreationDraft | null, login = false, expires = Date.now() + (user ? lifetime : guestLifetime)) {
        const safe = draft && storable(draft);
        const sensitive = draft !== safe && !!draft &&
          (!!scanTextForSecrets(draft.text).length || !draft.markedRevision);
        const next = safe ? JSON.stringify({ draft: safe, expires, login: login && !sensitive,
          version: crypto.randomUUID() }) : null;
        if (!current()) return false;
        redacted = sensitive;
        prior = next;
        write(id, store, prior);
        return true;
      },
    };
  }
  return {
    open(user: string | null, route: string, projectId?: string, typed?: CreationDraft) {
      const own = record(key(user, route), user, projectId);
      let draft = own.saved?.draft;
      const incoming: { draft: CreationDraft; current: () => boolean; remove: () => boolean }[] = [];
      if (user && !projectId) {
        // Multiple ideas can arrive together: login redirect, then typing while
        // identity resolves. Each has its own tab-only version and expiry.
        const start = key(user, route).slice(0, -1) + ',"incoming",';
        const ids = new Set(fallback!.keys());
        try { for (const id of Object.keys(storage(null) ?? {})) ids.add(id); } catch { /* Disabled storage. */ }
        function stage(idea: CreationDraft, expires: number, existing?: ReturnType<typeof record>) {
          if (idea.pending || (!idea.text.trim() && !idea.templateId)) return;
          if ((draft && !draft.pending && sameIdea(draft, idea) && own.current()) ||
              incoming.some(item => sameIdea(item.draft, idea) && item.current())) {
            existing?.save(null);
            return;
          }
          // Sensitive pre-auth typing can stay in this live composer only.
          if (storable(idea) !== idea) {
            incoming.push({draft: idea, current: () => Date.now() < expires, remove: () => true});
            return;
          }
          const item = existing ?? record(start + JSON.stringify(crypto.randomUUID()) + "]", null);
          if (!existing) item.save(idea, false, expires);
          incoming.push({draft: idea, current: item.current, remove: () => item.save(null)});
        }
        for (const id of ids) {
          if (!id.startsWith(start)) continue;
          const item = record(id, null);
          if (item.saved) stage(item.saved.draft, item.saved.expires, item);
        }
        const guest = record(key(null, route), null);
        if (guest.saved?.login === true) stage(guest.saved.draft, guest.saved.expires);
        if (guest.saved) guest.save(null);
        if (typed) stage(typed, Date.now() + guestLifetime);
      }
      function choose(useIncoming: boolean) {
        const item = incoming[0];
        if (!item || !item.current() || !own.current()) return false;
        if (useIncoming) {
          if (!own.save(item.draft)) return false;
          draft = item.draft;
        }
        if (!item.remove()) return false;
        incoming.shift();
        return true;
      }
      const transfer = !!incoming.length && !draft && choose(true);
      return {
        transfer, choose, current: own.current,
        save(next: CreationDraft | null, login = false) {
          return !incoming.length && own.save(next, login);
        },
        get draft() { return draft; },
        get incoming() { return incoming[0]?.draft; },
        get redacted() { return own.redacted; },
      };
    },
    clearMemory(user: string | null) {
      const start = prefix + "[" + JSON.stringify(user) + ",";
      for (const id of fallback!.keys()) if (id.startsWith(start)) fallback!.delete(id);
    },
    forget(user: string, projectId: string) {
      write(key(user, "/create/" + projectId), storage(user), null);
    },
  };
}
