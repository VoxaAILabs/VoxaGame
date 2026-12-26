import type { Me, Page, Summary } from "@pressmake/cloud-contract";
import { mergeProjects, StudioTransportError, type StudioRuntimeController } from "@pressmake/studio-ui/runtime";
import type { CreateTranslator } from "./i18n.js";
import { localizedTemplate, templateCovers, type OfficialStudioTemplate } from "./templates.js";

export function node<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, cls = "", text = "") {
  const el = doc.createElement(tag);
  if (cls) el.setAttribute("class", cls);
  if (text) el.textContent = text;
  return el;
}
export function button(doc: Document, label: string, run: () => void, cls = "vs-btn", test?: string) {
  const el = node(doc, "button", cls, label);
  el.type = "button";
  if (test) el.setAttribute("data-testid", test);
  el.addEventListener("click", run);
  return el;
}
export function visible(el: HTMLElement, show: boolean) {
  if (show) el.removeAttribute("hidden");
  else el.setAttribute("hidden", "");
}
export function showDialog(el: HTMLDialogElement) {
  if (el.showModal) {
    if (!el.open) el.showModal();
  } else el.setAttribute("open", "");
}
export function closeDialog(el: HTMLDialogElement) {
  if (el.close) el.close();
  else el.removeAttribute("open");
}
function artwork(doc: Document, src: string | undefined, fallback: string, eager = false) {
  const frame = node(doc, "span", "vs-art");
  frame.style.background = fallback;
  if (src) {
    const img = node(doc, "img");
    img.width = 1280;
    img.height = 720;
    img.alt = "";
    img.loading = eager ? "eager" : "lazy";
    img.addEventListener("error", () => visible(img, false));
    img.src = src;
    frame.appendChild(img);
  }
  return frame;
}
function relative(date: string, tr: CreateTranslator) {
  const mins = Math.floor((Date.now() - Date.parse(date)) / 60000);
  if (mins < 1) return tr.t("home.now");
  const unit = mins < 60 ? "minute" : mins < 1440 ? "hour" : "day";
  const value = new Intl.RelativeTimeFormat(tr.locale, { numeric: "auto" }).format(
    -Math.floor(mins / (unit === "day" ? 1440 : unit === "hour" ? 60 : 1)),
    unit,
  );
  return value.replace(/^[a-z]/, first => first.toUpperCase());
}

// SPA navigation replaces the shell, but keeps the same root. Only restore
// unsent text after this tab has verified both the owner and project again.
const drafts = new WeakMap<HTMLElement, { userId: string; text: Map<string, string> }>();

export function workspaceView(options: {
  root: HTMLElement;
  shell: HTMLElement;
  workspace: HTMLElement;
  left: HTMLElement;
  actions: HTMLElement;
  runtime: StudioRuntimeController;
  tr: () => CreateTranslator;
  templates: readonly OfficialStudioTemplate[];
  compose: HTMLTextAreaElement;
  navigate: (href: string) => void;
  start: (tpl: OfficialStudioTemplate) => void;
  preview: (revision: number) => void;
  loginTo: string;
  projectId?: string;
  onAccessLost: () => void;
  report: (error: unknown) => void;
}) {
  const { shell, workspace, left, actions, runtime, tr, compose, navigate } = options;
  const doc = shell.ownerDocument,
    win = doc.defaultView;
  const session = runtime.session;
  const rail = node(doc, "aside", "vs-rail"),
    list = node(doc, "div", "vs-projects");
  const gallery = node(doc, "section", "vs-gallery"),
    grid = node(doc, "div", "vs-grid"),
    heading = node(doc, "h2");
  const modal = node(doc, "dialog", "vs-dialog");
  const toggle = button(doc, "", () => setRail(shell.getAttribute("data-rail") !== "open"), "vs-toggle");
  const newGame = button(doc, "", () => navigate("/create"), "vs-new");
  const mine = node(doc, "h2");
  const tabs = node(doc, "div", "vs-tabs");
  let historyOpen = false;
  const history = node(doc, "div", "vs-popover vs-history");
  visible(history, false);
  let historyTrigger: HTMLButtonElement;
  function toggleHistory(trigger: HTMLButtonElement) {
    historyTrigger = trigger;
    historyOpen = !historyOpen;
    renderHistory();
    if (historyOpen) history.querySelector<HTMLButtonElement>("button:enabled")?.focus();
  }
  const historyBtn = button(doc, "", () => toggleHistory(historyBtn), "vs-history-btn");
  const mobileHistory = button(doc, "", () => toggleHistory(mobileHistory));
  const chat = button(doc, "", () => setTab("chat")),
    play = button(doc, "", () => setTab("play"));
  const mobileProjects = button(doc, "", () => setRail(true));
  const scrim = button(doc, "", () => setRail(false), "vs-scrim");
  for (const el of [mobileProjects, chat, play, mobileHistory]) tabs.appendChild(el);
  for (const el of [newGame, mine, list]) rail.appendChild(el);
  left.appendChild(toggle);
  actions.appendChild(historyBtn);
  for (const el of [tabs, scrim, rail, modal, history]) shell.appendChild(el);
  gallery.appendChild(heading);
  gallery.appendChild(grid);
  let page: Page<Summary> = { items: [], nextCursor: null },
    me: Me | undefined,
    loading = !!session,
    failed = false,
    disposed = false,
    serial = 0;
  let active = options.projectId;
  let edited = false;
  compose.addEventListener("input", () => { edited = true; });
  function forgetProject(projectId: string) {
    drafts.get(options.root)?.text.delete(projectId);
    if (projectId === active) edited = false;
  }
  const bus = win && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("vg-workspace") : null;
  if (bus)
    bus.onmessage = (ev) => {
      if (ev.data?.archived) forgetProject(ev.data.archived);
      if (ev.data?.archived === active && active) navigate("/create");
      else if (ev.data?.archived) void refresh();
      if (ev.data?.logout) options.onAccessLost();
    };
  function dialogHeader(title: string) {
    modal.textContent = "";
    const heading = node(doc, "h2", "", title);
    const close = button(doc, "×", () => closeDialog(modal), "vs-close");
    close.setAttribute("aria-label", tr().t("compare.close"));
    modal.setAttribute("aria-label", title);
    modal.appendChild(heading);
    modal.appendChild(close);
  }
  function dialogActions(action: HTMLElement) {
    const footer = node(doc, "div", "vs-dialog-actions");
    footer.appendChild(button(doc, tr().t("home.cancel"), () => closeDialog(modal)));
    footer.appendChild(action);
    modal.appendChild(footer);
  }
  const login = () => {
    if (me?.authenticated || !me || disposed) return;
    dialogHeader(tr().t("home.loginTitle"));
    const link = node(doc, "a", "vs-primary", tr().t("home.signIn"));
    link.href = me.loginUrl;
    saveDraft();
    link.addEventListener("click", saveDraft);
    modal.appendChild(node(doc, "p", "", tr().t("home.signInHint")));
    dialogActions(link);
    showDialog(modal);
  };
  function saveDraft() {
    try {
      win?.sessionStorage.setItem("vg-draft:" + options.loginTo, compose.value);
    } catch {}
  }
  function allow() {
    if (!session || me?.authenticated) return true;
    if (me) login();
    else if (!loading) void refresh();
    return false;
  }
  async function refresh(cursor?: string) {
    if (!session || disposed) return;
    const own = ++serial;
    loading = true;
    failed = false;
    renderProjects();
    try {
      const user = await session.transport.fetchMe(session.signal, options.loginTo);
      if (disposed || serial !== own) return;
      if (me?.authenticated && user.user?.id !== me.user.id) {
        options.onAccessLost();
        return;
      }
      me = user;
      if (!me.authenticated || drafts.get(options.root)?.userId !== me.user.id) drafts.delete(options.root);
      if (!me.authenticated) {
        const signIn = doc.querySelector?.<HTMLAnchorElement>(".vg-login");
        if (signIn) signIn.href = me.loginUrl;
      }
      if (!me.authenticated) {
        page = { items: [], nextCursor: null };
        if (active) login();
        return;
      }
      if (active && !runtime.getSnapshot().projectId) {
        await runtime.hydrate(active);
        if (disposed || serial !== own || runtime.getSnapshot().projectId !== active) return;
        void session.transport.markOpened(active, session.signal).catch(() => {});
      }
      const next = await session.transport.listProjects(session.signal, cursor);
      if (!disposed && own === serial) page = mergeProjects(cursor ? page.items : [], next);
    } catch (e) {
      if (disposed || serial !== own) return;
      failed = true;
      if (active && e instanceof StudioTransportError && [401, 403, 404].includes(e.status)) options.onAccessLost();
      else options.report(e);
    } finally {
      if (!disposed && own === serial) {
        loading = false;
        renderProjects();
      }
    }
  }
  function archive(p: Summary) {
    dialogHeader(tr().t("home.archive"));
    modal.appendChild(node(doc, "p", "", tr().t("home.confirm", { title: p.title })));
    const confirm = button(
      doc,
      tr().t("home.archive"),
      async () => {
        if (!session) return;
        confirm.disabled = true;
        try {
          await session.transport.archiveProject(p.projectId, session.signal);
          if (disposed) return;
          forgetProject(p.projectId);
          bus?.postMessage({ archived: p.projectId });
          closeDialog(modal);
          if (p.projectId === active) navigate("/create");
          else await refresh();
        } catch (e) {
          confirm.disabled = false;
          closeDialog(modal);
          options.report(e);
        }
      },
      "vs-danger",
    );
    dialogActions(confirm);
    showDialog(modal);
  }
  function setRail(open: boolean) {
    shell.setAttribute("data-rail", open ? "open" : "closed");
    toggle.setAttribute("aria-expanded", String(open));
    if (open && win && win.innerWidth <= 900) newGame.focus?.();
  }
  function setTab(tab: string) {
    shell.setAttribute("data-tab", tab);
    chat.setAttribute("aria-pressed", String(tab === "chat"));
    play.setAttribute("aria-pressed", String(tab === "play"));
    setRail(false);
  }
  function renderProjects() {
    const { t } = tr();
    list.textContent = "";
    for (const p of page.items) {
      const row = node(doc, "div", "vs-project");
      const open = button(
        doc,
        "",
        () => {
          if (active === p.projectId) setRail(false);
          else navigate("/create/" + p.projectId);
        },
        "vs-open",
      );
      if (active === p.projectId) open.setAttribute("aria-current", "page");
      open.appendChild(artwork(doc, p.coverUrl ?? undefined, "linear-gradient(140deg,#494f5d,#22252e)"));
      const meta = node(doc, "span");
      meta.appendChild(node(doc, "strong", "", p.title || t("title.placeholder")));
      meta.appendChild(
        node(
          doc,
          "small",
          "",
          (p.currentRevision ? "v" + p.currentRevision + " · " : "") + relative(p.updatedAt, tr()),
        ),
      );
      open.appendChild(meta);
      row.appendChild(open);
      const remove = button(doc, "⋯", () => archive(p), "vs-archive");
      remove.setAttribute("aria-label", t("home.archive") + " " + p.title);
      row.appendChild(remove);
      list.appendChild(row);
    }
    if (loading) list.appendChild(node(doc, "p", "", t("home.loading")));
    else if (failed) list.appendChild(button(doc, t("home.retry"), () => void refresh()));
    else if (me && !me.authenticated) list.appendChild(button(doc, t("home.signIn"), login));
    else if (!page.items.length) list.appendChild(node(doc, "p", "", t("home.empty")));
    else if (page.nextCursor) list.appendChild(button(doc, t("home.more"), () => void refresh(page.nextCursor!)));
  }
  function renderHistory() {
    const snap = runtime.getSnapshot();
    visible(history, historyOpen);
    historyBtn.setAttribute("aria-expanded", String(historyOpen));
    mobileHistory.setAttribute("aria-expanded", String(historyOpen));
    if (!historyOpen) return;
    history.textContent = "";
    for (const r of Object.values(snap.revisions).reverse()) {
      const item = button(doc, "v" + r.revision + " · " + relative(r.createdAt, tr()), () => {
        historyOpen = false;
        renderHistory();
        historyTrigger?.focus?.();
        if (r.buildId) options.preview(r.revision);
      });
      item.disabled = !r.buildId;
      history.appendChild(item);
    }
    const beforeRevision = snap.workspace?.revisions.nextCursor;
    if (beforeRevision && snap.projectId)
      history.appendChild(
        button(doc, tr().t("home.more"), () => {
          void runtime.hydrate(snap.projectId!, { beforeRevision }).then(renderHistory).catch(options.report);
        }),
      );
    if (!history.childNodes.length) history.appendChild(node(doc, "p", "", tr().t("publish.noRevision")));
  }
  const close = (e: Event) => {
    if (e.type === "keydown" && (e as KeyboardEvent).key !== "Escape") return;
    if (historyOpen && (e.type === "keydown" ||
        (!history.contains(e.target as Node) && e.target !== historyBtn && e.target !== mobileHistory))) {
      historyOpen = false;
      renderHistory();
      if (e.type === "keydown") historyTrigger?.focus?.();
      return;
    }
    if (e.type === "keydown" && !modal.open && shell.getAttribute("data-rail") === "open") {
      setRail(false);
      (toggle.offsetWidth ? toggle : mobileProjects).focus?.();
    }
  };
  doc.addEventListener("click", close);
  doc.addEventListener("keydown", close);
  function translate() {
    const { t, locale } = tr();
    toggle.setAttribute("aria-label", t("home.toggle"));
    scrim.setAttribute("aria-label", t("home.cancel"));
    newGame.textContent = "＋  " + t("home.new");
    mine.textContent = t("home.projects");
    chat.textContent = t("home.chat");
    play.textContent = t("home.play");
    mobileProjects.textContent = t("home.projects");
    mobileHistory.textContent = t("home.history");
    historyBtn.textContent = t("home.history") + "  ⌄";
    heading.textContent = t("entry.templatesHeading");
    grid.textContent = "";
    const order = Object.keys(templateCovers);
    for (const original of [...options.templates].sort(
      (a, b) => order.indexOf(a.templateId) - order.indexOf(b.templateId),
    )) {
      const tpl = localizedTemplate(original, locale);
      const tile = button(doc, "", () => options.start(tpl), "vs-tile", "template-card-" + tpl.templateId);
      const digest = templateCovers[tpl.templateId];
      tile.appendChild(
        artwork(
          doc,
          digest ? "/studio-assets/covers/" + digest + ".webp" : undefined,
          tpl.gradient,
          grid.childNodes.length < 3,
        ),
      );
      tile.appendChild(node(doc, "strong", "", tpl.title));
      tile.appendChild(node(doc, "small", "", tpl.description));
      grid.appendChild(tile);
    }
    renderProjects();
    renderHistory();
  }
  function sync() {
    const snap = runtime.getSnapshot();
    const next = snap.projectId ?? options.projectId;
    if (me?.authenticated && next && next === active && snap.workspace && !edited && !compose.value) {
      const owner = drafts.get(options.root);
      if (owner?.userId === me.user.id) {
        const prior = owner.text.get(next);
        if (prior) {
          owner.text.delete(next);
          compose.value = prior;
          edited = true;
        }
      }
    }
    if (next !== active) {
      active = next;
      setRail(false);
      if (session && active) {
        void session.transport.markOpened(active, session.signal).catch(() => {});
        void refresh();
      }
    }
    visible(tabs, !!active);
    visible(historyBtn, !!active);
    visible(gallery, !active);
    workspace.setAttribute("data-home", String(!active));
    shell.setAttribute("data-home", String(!active));
    if (historyOpen) renderHistory();
  }
  setTab("chat");
  setRail(!active && (!win || win.innerWidth > 900));
  translate();
  sync();
  void refresh();
  const logout = () => {
    bus?.postMessage({ logout: true });
    options.onAccessLost();
  };
  win?.addEventListener("vg-logout", logout);
  const signInLink = doc.querySelector?.(".vg-login");
  signInLink?.addEventListener("click", saveDraft);
  return {
    sync,
    translate,
    allow,
    refresh,
    gallery,
    play: () => setTab("play"),
    dispose(discard = false) {
      disposed = true;
      if (discard) drafts.delete(options.root);
      else if (edited && me?.authenticated && active && runtime.getSnapshot().projectId === active) {
        const owner = drafts.get(options.root) ?? { userId: me.user.id, text: new Map<string, string>() };
        if (owner.userId === me.user.id) {
          if (compose.value.trim()) owner.text.set(active, compose.value);
          else owner.text.delete(active);
          drafts.set(options.root, owner);
        }
      }
      bus?.close();
      win?.removeEventListener("vg-logout", logout);
      signInLink?.removeEventListener("click", saveDraft);
      doc.removeEventListener("click", close);
      doc.removeEventListener("keydown", close);
    },
  };
}
