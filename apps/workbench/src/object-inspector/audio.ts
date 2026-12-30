import type { WorkbenchAppContext } from "../app-context.js";
import type { ProjectedStageObject, StudioProjectSnapshot } from "../types.js";
import { formatAudioStudioDisplayName } from "../workshop-helpers.js";
import { button, element, icon } from "./elements.js";

export async function renderAudio(
  ctx: WorkbenchAppContext, snap: StudioProjectSnapshot, object: ProjectedStageObject,
  body: HTMLElement, signal: AbortSignal, suggest: () => void,
) {
  const { t } = ctx.settings;
  const owner = { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId };
  const sounds = new Map<string, string>();
  for (const slot of snap.assetsManifest?.slots ?? []) {
    if (slot.kind !== "audio") continue;
    const path = slot.adoptedPath;
    const name = ctx.settings.getLocale() === "en-US" && /\p{Script=Han}/u.test(slot.label)
      ? undefined : slot.label;
    sounds.set(path, formatAudioStudioDisplayName(path, name));
  }
  const audio = object.props?.["pm:audio"];
  const synthesis = audio === "active" || audio === "declared" || audio === "muted";
  const hasAudioControl = snap.config?.specs.some(spec =>
    /^(?:(?:master|music|sfx|audio|sound)?volume|mixLevel|mute|audioEnabled)$/i.test(spec.key));
  if (synthesis) {
    const label = audio === "active" ? "inspect.audioActive" : audio === "muted" ? "inspect.audioMuted" : "inspect.audioDeclared";
    body.append(element("strong", "oi-asset", t(label)));
    const swap = button(t("inspect.swapSound"), "sound");
    swap.onclick = suggest;
    body.append(swap);
  }
  const status = element("p", "oi-note", t("inspect.loading"));
  status.role = "status";
  body.append(status);
  let failed = false;
  try {
    for (const file of await ctx.desktop.listWorkspaceFiles(owner)) {
      if (file.kind === "audio" && !sounds.has(file.path)) {
        sounds.set(file.path, formatAudioStudioDisplayName(file.path));
      }
    }
  } catch {
    failed = true;
  }
  if (signal.aborted) return;
  if (!sounds.size) {
    if (failed) status.textContent = t("inspect.soundError");
    else if (synthesis) status.remove();
    else status.textContent = t(hasAudioControl ? "inspect.audioHook" : "inspect.emptyAudio");
    return;
  }
  status.textContent = t("inspect.sounds");
  let stop: (() => void) | undefined;
  signal.addEventListener("abort", () => stop?.(), { once: true });
  const relevant = (path: string) => Number(path.includes(object.objectId) || path === object.props?.audioPath);
  for (const [path, label] of [...sounds].sort(([a], [b]) => relevant(b) - relevant(a))) {
    const row = element("div", "oi-row");
    const title = element("span", "oi-clip", label);
    title.title = path;
    const play = button(t("inspect.preview"), "play");
    row.append(icon("sound"), title, play);
    body.append(row);
    play.onclick = async () => {
      const playing = play.getAttribute("aria-pressed") === "true";
      stop?.();
      if (playing || signal.aborted) return;
      const audio = new Audio();
      const release = () => {
        if (stop !== release) return;
        stop = undefined;
        audio.pause();
        audio.removeAttribute("src");
        play.setAttribute("aria-pressed", "false");
        play.replaceChildren(icon("play"), t("inspect.preview"));
      };
      stop = release;
      play.setAttribute("aria-pressed", "true");
      play.replaceChildren(icon("stop"), t("inspect.stop"));
      status.textContent = t("inspect.sounds");
      try {
        const media = await ctx.desktop.readWorkspaceMediaAsset({ ...owner, relPath: path });
        if (stop !== release) return;
        if (media.kind !== "audio" || !media.dataUrl?.startsWith("data:audio/")) throw new Error("Missing audio");
        audio.onended = release;
        audio.src = media.dataUrl;
        await audio.play();
      } catch {
        if (stop === release) {
          release();
          status.textContent = t("inspect.soundError");
        }
      }
    };
  }
}
