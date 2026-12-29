import { STUDIO_MODEL_PRESETS, StudioTransportError, type StudioRuntimeController } from "@pressmake/studio-ui/runtime";
import type { PreviewMoment, StudioModelChoice } from "@pressmake/protocol/studio";
import { localizedTemplate, type OfficialStudioTemplate } from "./templates.js";
import { creationDrafts, type CreationDraft, type Engine, type Pending } from "./creation-drafts.js";
import { showDraftChoice } from "./draft-choice.js";
import { node, button } from "./workspace-view.js";
import type { CreateTranslator } from "./i18n.js";

export function creationFlow(options: {
  root: HTMLElement;
  runtime: StudioRuntimeController;
  input: HTMLTextAreaElement;
  banner: HTMLElement;
  notice: HTMLElement;
  templates: readonly OfficialStudioTemplate[];
  loginTo: string;
  tr: () => CreateTranslator;
  templateId?: string;
  remixReleaseId?: string;
  projectId?: string;
  engine: () => Engine;
  select: (engine: Engine) => void;
  sync: () => void;
  run: (op: () => Promise<unknown>) => Promise<boolean>;
  beforeEdit: () => void;
  currentMoment: (moment: PreviewMoment) => boolean;
  report: (error: unknown) => void;
  refresh: () => Promise<void>;
}) {
  const { root, input, runtime, banner, tr } = options;
  const session = runtime.session;
  const doc = root.ownerDocument;
  const bar = input.parentNode?.querySelector(".vs-bar");
  const drafts = creationDrafts(root, doc.defaultView);
  let owner: string | null | undefined;
  let project = options.projectId;
  let slot: ReturnType<typeof drafts.open> | undefined;
  let pending: Pending | null = null;
  let confirmed: { item: Pending; projectId: string } | undefined;
  let replyTo: string | null = null;
  let moment: PreviewMoment | undefined, markedRevision: number | undefined;
  const expired = () => !!markedRevision && (!moment || !options.currentMoment(moment));
  function question() {
    const job = runtime.getSnapshot().workspace?.activeJob;
    return job?.stage === "waiting_decision" && job.status === "waiting" && job.question
      ? job.jobId + ":" + job.lastSeq : null;
  }
  function differentVersion() {
    const s = runtime.getSnapshot();
    return !!session && !!s.activePreview && !!s.draftRevision && s.draftRevision !== s.activePreview.revision && !question();
  }
  const answerChanged = () => !!project && !!input.value.trim() && replyTo !== question();
  let template = options.templateId ?? null;
  let unavailable: StudioModelChoice | undefined;
  let generation: string = crypto.randomUUID();
  let touched = false, checking = false, submitting = false, stale = false;
  const active = () => !session?.signal.aborted;
  const source = () => runtime.getSnapshot().remixProvenance;
  const isRemix = () => !project && !!(options.remixReleaseId || source());
  const templateFor = (id: string | null) => options.templates.find(item => item.templateId === id);
  const templateTitle = (tpl: OfficialStudioTemplate) => localizedTemplate(tpl, options.tr().locale).title;
  const scope = () => project ? "/create/" + project : options.loginTo;

  function snapshot(): CreationDraft {
    return { text: input.value, engine: options.engine(), generation, templateId: template,
      ...(markedRevision ? {markedRevision} : {}),
      model: unavailable ?? runtime.getSnapshot().modelChoice, pending, replyTo };
  }
  function save(login = false) {
    if (!slot || slot.incoming || !active()) return;
    if (!slot.save(snapshot(), login)) stale = true;
  }
  function changed() {
    if (slot?.incoming) {
      if (slot.draft) restore(slot.draft);
      return;
    }
    touched = true;
    generation = crypto.randomUUID();
    save();
    render();
  }
  function allowed(model: StudioModelChoice) {
    const preset = STUDIO_MODEL_PRESETS.find(item => model.mode === "explicit"
      ? item.provider === model.provider && item.model === model.model : item.id === "auto");
    const check = runtime.checkModelChoice(model);
    return preset?.supportedEfforts.includes(model.effort) && check.ok &&
      (model.mode === "explicit" || (check.choice.mode === "auto" &&
        check.choice.allowedProviders.join() === model.allowedProviders.join()));
  }
  function restore(draft: CreationDraft) {
    pending = draft.pending;
    input.value = draft.text;
    replyTo = draft.replyTo ?? null;
    markedRevision = draft.markedRevision;
    generation = draft.generation;
    template = draft.templateId;
    options.select(draft.engine);
    unavailable = allowed(draft.model) ? undefined : draft.model;
    if (!unavailable) runtime.setModelChoice(draft.model);
  }
  function identify(id: string | null) {
    if (owner === id || !active()) return;
    if (owner !== undefined && owner !== null) return;
    const typed = owner === undefined && touched && id && !project ? snapshot() : undefined;
    owner = id;
    slot = drafts.open(owner, scope(), project, typed);
    if (touched && (!id || project)) {
      pending = slot.draft?.pending ?? null;
      save();
    } else if (slot.draft) restore(slot.draft);
    else if (slot.incoming) stale = true;
    options.sync();
    render();
    if (id && pending) void reconcile(pending).catch(options.report);
  }
  function retryFromComposer() {
    return !slot?.incoming && !!pending && pending.command.kind !== "fork" && pending.command.kind !== "lookup" && pending.submitted === generation;
  }
  function render() {
    const { t } = tr();
    banner.textContent = "";
    const incoming = slot?.incoming;
    input.readOnly = !!incoming;
    banner.style.paddingInline = incoming ? "0" : "";
    if (incoming) bar?.setAttribute("inert", "");
    else bar?.removeAttribute("inert");
    if (stale) {
      banner.appendChild(node(doc, "span", "", t("draft.stale")));
      return;
    }
    if (slot?.redacted) banner.appendChild(node(doc, "span", "", t("draft.sensitive")));
    if (incoming) {
      const tpl = templateFor(incoming.templateId);
      const item = pending;
      const receipt = item && confirmed?.item === item ? confirmed : undefined;
      const check = item ? () => {
        if (slot?.incoming === incoming && pending === item) void reconcile(item).catch(options.report);
      } : undefined;
      showDraftChoice(banner, tr(), incoming, tpl ? templateTitle(tpl) : undefined, use => {
        if (!active() || checking || stale || slot?.incoming !== incoming) return;
        if (!slot.choose(use) || !slot.draft) stale = true;
        else {
          options.notice.textContent = "";
          restore(slot.draft);
          if (use) confirmed = undefined;
          else if (receipt && !slot.incoming) {
            void recover(receipt.item, receipt.projectId).catch(options.report);
            return;
          }
        }
        render();
        options.sync();
      }, checking ? "checking" : receipt ? "confirmed" : check);
      return;
    }
    if (answerChanged()) banner.appendChild(node(doc, "span", "", t("draft.questionChanged")));
    if (unavailable) banner.appendChild(node(doc, "span", "", t("draft.model")));
    if (pending && (!submitting || checking)) {
      const lookup = pending.command.kind === "lookup";
      if (checking || lookup || !options.notice.textContent)
        banner.appendChild(node(doc, "span", "", t(checking ? "draft.checking" : lookup ? markedRevision ? "moment.lookup" : "draft.lookupOnly" : "draft.uncertain")));
      if (!checking) {
        const item = pending;
        if (item.command.kind === "template") {
          const tpl = templateFor(item.command.templateId);
          if (tpl) banner.appendChild(node(doc, "span", "", t("draft.template", { title: templateTitle(tpl) })));
        }
        if (!retryFromComposer()) {
          const label = lookup ? "draft.lookup" : item.command.kind === "fork" ? "draft.retryCopy" : "draft.replay";
          banner.appendChild(button(doc, t(label), () => {
            if (pending !== item) return;
            if (lookup) void reconcile(item).catch(options.report);
            else void send(item);
          }, "vs-btn", "retry-command"));
        }
        banner.appendChild(button(doc, t(project ? "draft.edit" : "draft.separate"), () => {
          if (pending !== item || submitting || checking) return;
          pending = null;
          options.notice.textContent = "";
          changed();
          options.sync();
        }, "vs-muted", "new-command"));
      }
    } else if (!project && template) {
      const tpl = templateFor(template);
      banner.appendChild(node(doc, "span", "", tpl ? t("draft.template", { title: templateTitle(tpl) }) : t("draft.source")));
      banner.appendChild(button(doc, t("draft.clear"), () => {
        template = null;
        changed();
        options.sync();
      }, "vs-muted"));
    } else if (isRemix() && !source()) banner.appendChild(node(doc, "span", "", t("remix.unavailable")));
  }
  function complete(item: Pending, projectId: string) {
    if (!active() || pending !== item || slot?.incoming) return;
    pending = null;
    if ((item.command.kind === "edit" && item.command.moment) || item.command.kind === "lookup") {
      moment = undefined;
      markedRevision = undefined;
    }
    if (item.submitted === generation) {
      input.value = "";
      replyTo = null;
    }
    if (!project && projectId) {
      slot?.save(null);
      project = projectId;
      template = null;
      if (owner) {
        slot = drafts.open(owner, scope(), project);
        // A different tab may already have recovered and edited this project.
        if (slot.draft) {
          stale = true;
          render();
          options.sync();
          return;
        }
      }
    }
    save();
    render();
    options.sync();
  }
  async function recover(item: Pending, projectId: string) {
    const cmd = item.command;
    confirmed = undefined;
    complete(item, projectId);
    await runtime.recoverCommand(projectId, cmd.kind === "remix" || cmd.kind === "fork" || (cmd.kind === "lookup" && cmd.remix));
  }
  async function reconcile(item: Pending) {
    if (!session?.transport.findCommand || !owner || checking || !active()) return false;
    checking = true;
    options.sync();
    render();
    try {
      const cmd = item.command;
      const job = await session.transport.findCommand(cmd.commandId,
        AbortSignal.any([session.signal, AbortSignal.timeout(8000)]));
      if (!active() || item !== pending) return false;
      if (!job) {
        if (cmd.kind === "answer" && (cmd.decisionSeq === undefined || question() !== cmd.jobId + ":" + cmd.decisionSeq)) {
          pending = null;
          save();
        }
        return false;
      }
      if (job.userId !== owner || job.commandId !== cmd.commandId || (project && project !== job.projectId))
        throw Error("Command scope mismatch");
      if (slot && !slot.current()) {
        stale = true;
        return false;
      }
      // A successful lookup must not navigate away or consume either draft
      // while the creator is still deciding which one to use.
      if (slot?.incoming) confirmed = {item, projectId: job.projectId};
      else await recover(item, job.projectId);
      return true;
    } finally {
      checking = false;
      if (active()) { render(); options.sync(); }
    }
  }

  async function dispatch(item: Pending) {
    const c = item.command;
    if ("modelChoice" in c && c.modelChoice && !allowed(c.modelChoice)) {
      unavailable = c.modelChoice;
      return;
    }
    if (c.kind === "fork" || c.kind === "remix") {
      const p = source();
      if (!p?.allowed || !p.editableSnapshot || p.releaseId !== c.releaseId ||
          p.expectedManifestDigest !== c.expectedManifestDigest) throw Error("Source changed");
    }
    if ("projectId" in c && runtime.getSnapshot().projectId !== c.projectId) throw Error("Project changed");
    switch (c.kind) {
      case "answer":
        // A pre-upgrade draft can recover a committed command, but cannot
        // safely send an unbound answer to a later question.
        if (c.decisionSeq === undefined || question() !== c.jobId + ":" + c.decisionSeq)
          throw new StudioTransportError("Question changed", { status: 409, code: "REVISION_CONFLICT" });
        await session!.transport.answerDecision(c.jobId, c.answer, c.commandId, session!.signal, c.decisionSeq);
        await runtime.refreshWorkspace();
        return c.projectId;
      case "edit":
        if (c.moment && (!options.currentMoment(c.moment) || question()))
          throw new StudioTransportError("Preview changed", {status: 409, code: "REVISION_CONFLICT"});
        if (!c.moment) options.beforeEdit();
        await runtime.submitPrompt(c.prompt, c);
        return c.projectId;
      case "fork":
        return (await runtime.confirmRemixFork({ commandId: c.commandId })).projectId;
      case "remix":
        return (await runtime.startRemix(c)).projectId;
      case "template":
        return (await runtime.startTemplate({ ...templateFor(c.templateId), ...c })).projectId;
      case "blank":
        return (await runtime.startBlank(c)).projectId;
    }
  }

  async function send(item: Pending) {
    if (item.command.kind === "lookup") return;
    if (slot?.incoming || submitting || checking || stale || unavailable || !active()) return;
    await options.run(async () => {
      submitting = true;
      try {
        if (pending) {
          if (item !== pending) return;
          try { if (await reconcile(item)) return; }
          catch (e) {
            if (e instanceof StudioTransportError && [401, 403].includes(e.status)) throw e;
            // An explicit retry remains safe even when the lookup is unavailable.
          }
          if (!active() || item !== pending) return;
          const frozen = item.command;
          if (frozen.kind === "edit" && frozen.moment && (!options.currentMoment(frozen.moment) || question())) {
            // A failed lookup cannot prove that an expired submission was
            // rejected. Preserve its receipt handle, never rebind the mark.
            pending = {submitted: item.submitted, command: {kind: "lookup", commandId: frozen.commandId,
              projectId: frozen.projectId, remix: false}};
            save();
            return;
          }
          // The read may have taken seconds. Another tab could have abandoned
          // this intent meanwhile, or the stored request may have expired.
          if (slot && !slot.current()) {
            stale = true;
            return;
          }
        } else {
          pending = item;
          save();
          if (stale) return;
        }
        try {
          const selected = runtime.getSnapshot().modelChoice;
          const dispatched = dispatch(item);
          // Replaying a frozen request must not change the next draft's model.
          if (item.submitted !== generation && runtime.getSnapshot().modelChoice !== selected)
            runtime.setModelChoice(selected);
          const projectId = await dispatched;
          if (projectId) complete(item, projectId);
        } catch (error) {
          if (!active()) return;
          if (error instanceof StudioTransportError && error.status < 500 &&
              ![408, 429].includes(error.status)) {
            pending = null;
            save();
            if (error.status === 409 && item.command.kind === "answer") {
              await runtime.refreshWorkspace();
              if (answerChanged()) return;
            }
            throw error;
          }
          // A dropped response may already have committed. Never infer success
          // from the title, list position or current revision.
          try {
            if (await reconcile(item)) return;
          } catch (lookupError) {
            if (lookupError instanceof StudioTransportError && [401, 403].includes(lookupError.status)) throw lookupError;
          }
          if (active()) void options.refresh();
          throw error;
        }
      } finally {
        submitting = false;
        if (active()) { render(); options.sync(); }
      }
    });
  }
  function submit(action: "prompt" | "template" | "fork" = "prompt") {
    if (slot?.incoming) return;
    if (pending) {
      if (action === "prompt" && retryFromComposer())
        void send(pending);
      else render();
      return;
    }
    if (differentVersion() || expired() || (markedRevision && question())) return;
    const s = runtime.getSnapshot();
    const commandId = crypto.randomUUID(), modelChoice = s.modelChoice;
    const prompt = action === "prompt" ? input.value.trim() : "";
    const submitted = prompt || (action === "template" && !input.value) ? generation : null;
    const common = { commandId, modelChoice, prompt, constraints: [] };
    if (s.projectId) {
      const job = s.workspace?.activeJob;
      if (job?.stage === "waiting_decision" && session) {
        if (!question() || answerChanged()) return;
        void send({ submitted, command: { kind: "answer", projectId: s.projectId, jobId: job.jobId,
          decisionSeq: job.lastSeq, commandId, answer: prompt } });
      } else {
        void send({ submitted, command: { kind: "edit", projectId: s.projectId,
          ...(moment ? {moment} : {}), baseRevision: s.draftRevision ?? s.bestRevisionId ?? 1, prompt, commandId, modelChoice } });
      }
    } else if (isRemix()) {
      const p = source();
      if (!p?.allowed || !p.editableSnapshot) return;
      const origin = { releaseId: p.releaseId, expectedManifestDigest: p.expectedManifestDigest };
      void send({ submitted, command: action === "fork" ? { kind: "fork", commandId, ...origin }
        : { kind: "remix", ...common, ...origin } });
    } else if (template) {
      const tpl = templateFor(template);
      if (tpl) void send({ submitted, command: { kind: "template", ...common,
        templateId: tpl.templateId, templateVersion: tpl.templateVersion } });
    } else void send({ submitted, command: { kind: "blank", engine: options.engine(), ...common } });
  }
  return {
    submit, identify, render, changed,
    get moment() { return moment; },
    get differentVersion() { return differentVersion() && !pending; },
    get markedRevision() { return markedRevision; },
    get expired() { return expired(); },
    attach(next?: PreviewMoment) {
      if (pending || submitting || checking || (next && (question() || !options.currentMoment(next)))) return;
      moment = next;
      markedRevision = next?.revision;
      changed();
      options.sync();
    },
    typed() { replyTo = question(); changed(); },
    get uncertain() { return !!pending; },
    get lookupOnly() { return pending?.command.kind === "lookup"; },
    get retry() { return retryFromComposer() && !checking && !submitting && !stale; },
    logout() { drafts.clearMemory(owner ?? null); },
    get choosingModel() { return !!unavailable; },
    accepted(projectId: string) {
      if (pending && !project) complete(pending, projectId);
    },
    get template() { return !!template && !runtime.getSnapshot().projectId; },
    get remix() { return isRemix(); },
    get locked() { return !!slot?.incoming || (!pending && (expired() || (!!markedRevision && !!question()))) || checking || !!unavailable || stale || answerChanged() ||
      (!!pending && !retryFromComposer()) ||
      (!!template && !templateFor(template)) ||
      (!!session && owner === undefined) || (isRemix() && (!source()?.allowed || !source()?.editableSnapshot)); },
    saveLogin() { if (owner === null && (input.value.trim() || (touched && template))) save(true); },
    modelSelected() { unavailable = undefined; changed(); },
    selectTemplate(tpl: OfficialStudioTemplate) {
      if (slot?.incoming || isRemix() || submitting || checking) return;
      if (pending) {
        if (pending.command.kind === "template" && pending.command.templateId === tpl.templateId &&
            retryFromComposer()) void send(pending);
        return;
      }
      template = tpl.templateId;
      options.select(tpl.engine);
      changed();
      submit("template");
    },
    forget(id: string) { if (owner) drafts.forget(owner, id); },
  };
}
