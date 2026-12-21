import { ART_DIRECTION_PRESETS, type ArtDirection } from "@pressmake/protocol";
import { AdaptiveGlbViewer, GlbViewerBudgetError, type GlbLightingPreset } from "../glb-viewer.js";
import { SpriteSheetPlayer } from "../sprite-animator.js";
import { makeTurnToken } from "../state.js";
import type { PressMakeDesktopBridge, StudioProjectSnapshot } from "../types.js";
import {
  parseAvoidListInput,
  refreshArtBibleDraft,
  type ArtBibleDraft,
} from "../workshop-helpers.js";
import type { AssetsWorkshopContext, AssetsWorkshopLocalState } from "./types.js";
import { tr } from "../i18n/runtime-locale.js";

const ART_PRESET_EN: Readonly<Record<string, { label: string; tagline: string }>> = {
  "pixel-retro": { label: "Retro Pixel", tagline: "Crisp 16-bit outlines, high-contrast blocks & arcade charm" },
  "cozy-watercolor": { label: "Hand-Painted", tagline: "Warm storybook brushwork, soft sunlight & gentle palette" },
  "neon-cyber": { label: "Neon Cyber", tagline: "Midnight navy backdrop with glowing cyan & magenta arcade energy" },
  "cel-anime": { label: "Cel Anime", tagline: "Clean anime cel shading, crisp ink lines & vibrant highlights" },
  "lowpoly-3d": { label: "Low-Poly 3D", tagline: "Faceted geometric planes, matte toy-like PBR & soft sky light" },
  "ink-handdrawn": { label: "Ink Wash", tagline: "Rice-paper negative space, ink wash brushwork & vermilion accents" },
};

const SUGGESTED_PALETTE_COLORS: readonly string[] = ["#1A1C2C", "#E07A5F", "#F2CC8F", "#3D9970"];
const MAX_PALETTE_COLORS = 8;

export interface LightboxAndArtBibleCallbacks {
  resetWorkspaceMedia(): void;
  renderAssetsPanel(): void;
  refreshWorkspaceMediaSection(): Promise<void>;
}

export function createLightboxAndArtBibleController(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  callbacks: LightboxAndArtBibleCallbacks,
) {
  const { dom, desktop, stage, shell, state } = context;
  const { project: projectState, turn: turnState } = state;

  let spritePlayer: SpriteSheetPlayer | null = null;
  let glbViewer: AdaptiveGlbViewer | null = null;
  let lightboxImageLoad: AbortController | null = null;
  let inspectionTrigger: HTMLElement | null = null;

  function setLightboxFrameStatus(status: string, hasFrame = false): void {
    dom.lightboxFrameStatus.textContent = status;
    dom.btnLightboxPlayToggle.disabled = !hasFrame;
    dom.btnLightboxPrevFrame.disabled = !hasFrame;
    dom.btnLightboxNextFrame.disabled = !hasFrame;
  }

  function initLightboxViewers(): void {
    spritePlayer = new SpriteSheetPlayer(dom.lightboxSpriteCanvas, {
      onFrameRendered: (rect) => {
        setLightboxFrameStatus(tr(`帧 ${rect.index + 1} / ${rect.totalFrames} (${rect.sw}×${rect.sh})`, `Frame ${rect.index + 1} / ${rect.totalFrames} (${rect.sw}×${rect.sh})`), true);
      },
      onInvalidGrid: ({ imageWidth, imageHeight, cols, rows }) => {
        setLightboxFrameStatus(tr(`图片 ${imageWidth}×${imageHeight} 无法按 ${cols}×${rows} 等分，请调整行列。`, `Image ${imageWidth}×${imageHeight} cannot divide evenly into ${cols}×${rows}. Adjust columns/rows.`));
      },
      onPlayStateChange: (playing) => {
        dom.btnLightboxPlayToggle.textContent = playing ? tr("暂停", "Pause") : tr("播放", "Play");
      },
    });
    const softbox = document.createElement("option");
    softbox.value = "studio-softbox";
    glbViewer = new AdaptiveGlbViewer(dom.lightboxGlbCanvas, {
      onSceneLoaded: (scene) => {
        if (scene.renderer === "webgl") {
          softbox.textContent = tr("柔光箱", "Softbox");
          dom.lightboxGlbLightingSelect.appendChild(softbox);
        } else {
          softbox.remove();
        }
        const dims = scene.bounds.size.map((n) => n.toFixed(1)).join("×");
        const modeTag = scene.renderer === "webgl" ? "WebGL PBR" : "Canvas2D";
        const texPart = scene.textureCount > 0 ? tr(` · ${scene.textureCount} 贴图`, ` · ${scene.textureCount} textures`) : "";
        const animPart = scene.animations.length > 0 ? tr(` · ${scene.animations.length} 动画`, ` · ${scene.animations.length} anims`) : "";
        dom.lightboxGlbStats.textContent = tr(
          `${modeTag} · ${scene.totalTriangles.toLocaleString()} 三角面${scene.truncated ? "（已抽稀显示）" : ""} · ${scene.materialCount} 材质${texPart}${animPart} · 包围盒 ${dims}`,
          `${modeTag} · ${scene.totalTriangles.toLocaleString()} tris${scene.truncated ? " (decimated)" : ""} · ${scene.materialCount} mats${texPart}${animPart} · Bounds ${dims}`,
        );
        if (scene.animations.length > 0) {
          dom.lightboxGlbClipSelect.replaceChildren();
          for (const clip of scene.animations) {
            const opt = document.createElement("option");
            opt.value = String(clip.index);
            opt.textContent = `${clip.name} (${clip.durationSec.toFixed(1)}s)`;
            dom.lightboxGlbClipSelect.appendChild(opt);
          }
          dom.lightboxGlbAnimControls.classList.remove("hidden");
          dom.btnLightboxGlbAnimToggle.textContent = tr("暂停动画", "Pause Anim");
          localState.glbAnimPlaying = true;
        } else {
          dom.lightboxGlbAnimControls.classList.add("hidden");
        }
      },
      onError: (err) => {
        dom.lightboxGlbCanvas.classList.add("hidden");
        dom.lightboxGlbButtons.classList.add("hidden");
        dom.lightboxGlbAnimControls.classList.add("hidden");
        const reason = err instanceof GlbViewerBudgetError
          ? tr("模型超出交互预览预算", "Model exceeds interactive preview budget")
          : tr("无法显示交互预览", "Cannot render interactive preview");
        dom.lightboxGlbStats.textContent = tr(
          `${reason} · 已显示模型体检信息（${err.message}）`,
          `${reason} · Showing inspection stats (${err.message})`,
        );
      },
    });
  }

  function setLightboxMode(mode: "static" | "anim"): void {
    lightboxImageLoad?.abort();
    lightboxImageLoad = null;
    localState.lightboxMode = mode;
    const isAnim = mode === "anim";
    dom.btnLightboxModeStatic.classList.toggle("active", !isAnim);
    dom.btnLightboxModeStatic.setAttribute("aria-selected", String(!isAnim));
    dom.btnLightboxModeAnim.classList.toggle("active", isAnim);
    dom.btnLightboxModeAnim.setAttribute("aria-selected", String(isAnim));
    dom.lightboxImg.classList.toggle("hidden", isAnim);
    dom.lightboxAnimWrap.classList.toggle("hidden", !isAnim);

    if (isAnim && spritePlayer) {
      const img = dom.lightboxImg;
      const applyFromLoadedImage = () => {
        if (!spritePlayer) return;
        const guessed = spritePlayer.setImage(img, true);
        dom.lightboxColsInput.value = String(guessed.cols);
        dom.lightboxRowsInput.value = String(guessed.rows);
        const fps = Number(dom.lightboxFpsInput.value) || 8;
        spritePlayer.setFps(fps);
        if (guessed.cols * guessed.rows > 1) {
          spritePlayer.play();
        }
      };
      const showLoadError = () => {
        spritePlayer?.dispose();
        setLightboxFrameStatus(tr("无法加载雪碧图", "Failed to load spritesheet"));
      };
      if (img.complete) {
        if (img.naturalWidth > 0) applyFromLoadedImage();
        else showLoadError();
      } else {
        setLightboxFrameStatus(tr("正在加载雪碧图…", "Loading spritesheet…"));
        const loading = new AbortController();
        lightboxImageLoad = loading;
        const complete = (apply: () => void) => () => {
          loading.abort();
          lightboxImageLoad = null;
          apply();
        };
        img.addEventListener("load", complete(applyFromLoadedImage), { signal: loading.signal });
        img.addEventListener("error", complete(showLoadError), { signal: loading.signal });
      }
    } else {
      spritePlayer?.dispose();
      setLightboxFrameStatus("");
      dom.btnLightboxPlayToggle.textContent = tr("播放", "Play");
    }
  }

  function setInspectionFeedback(action?: () => void): void {
    dom.btnLightboxFeedback.classList.toggle("hidden", !action);
    dom.btnLightboxFeedback.onclick = action ?? null;
  }

  function openAssetLightbox(title: string, meta: string, dataUrl: string): void {
    setInspectionFeedback();
    glbViewer?.clear();
    dom.lightboxGlbWrap.classList.add("hidden");
    dom.lightboxModeRow.classList.remove("hidden");
    dom.lightboxTitle.textContent = title;
    dom.lightboxMeta.textContent = meta;
    dom.lightboxImg.alt = title;
    setLightboxMode("static");
    dom.lightboxImg.src = dataUrl;
    dom.assetLightboxModal.classList.add("open");
    dom.assetLightboxModal.setAttribute("aria-hidden", "false");
  }

  function openInspectionLightbox(title: string, meta: string, dataUrl: string, trigger: HTMLElement, feedback?: () => void): void {
    openAssetLightbox(title, meta, dataUrl);
    inspectionTrigger = trigger;
    dom.lightboxModeRow.classList.add("hidden");
    setInspectionFeedback(feedback);
    dom.btnCloseLightbox.focus();
  }

  function openGlbLightbox(title: string, meta: string, glbSource: string | Uint8Array): void {
    setInspectionFeedback();
    lightboxImageLoad?.abort();
    lightboxImageLoad = null;
    spritePlayer?.dispose();
    localState.lightboxMode = "glb";
    dom.lightboxTitle.textContent = title;
    dom.lightboxMeta.textContent = meta;
    dom.lightboxModeRow.classList.add("hidden");
    dom.lightboxImg.classList.add("hidden");
    dom.lightboxImg.removeAttribute("src");
    dom.lightboxAnimWrap.classList.add("hidden");
    dom.lightboxGlbWrap.classList.remove("hidden");
    dom.lightboxGlbCanvas.classList.remove("hidden");
    dom.lightboxGlbButtons.classList.remove("hidden");
    dom.lightboxGlbAnimControls.classList.add("hidden");
    dom.lightboxGlbLightingSelect.value = "studio";
    dom.lightboxGlbStats.textContent = tr("正在加载 WebGL PBR / glTF 2.0 预览…", "Loading WebGL PBR / glTF 2.0 preview…");
    dom.assetLightboxModal.classList.add("open");
    dom.assetLightboxModal.setAttribute("aria-hidden", "false");
    if (glbViewer) {
      glbViewer.setAutoSpin(false);
      glbViewer.setWireframe(false);
      glbViewer.setLightingPreset("studio");
      dom.btnLightboxGlbSpin.classList.remove("active");
      dom.btnLightboxGlbWire.classList.remove("active");
      if (glbSource instanceof Uint8Array) {
        void glbViewer.loadGlbBytes(glbSource);
      } else {
        void glbViewer.loadGlbDataUrl(glbSource);
      }
    }
  }

  function closeAssetLightbox(): void {
    setInspectionFeedback();
    glbViewer?.clear();
    dom.lightboxGlbWrap.classList.add("hidden");
    dom.lightboxGlbAnimControls.classList.add("hidden");
    dom.lightboxModeRow.classList.remove("hidden");
    setLightboxMode("static");
    dom.assetLightboxModal.classList.remove("open");
    dom.assetLightboxModal.setAttribute("aria-hidden", "true");
    dom.lightboxImg.removeAttribute("src");
    const trigger = inspectionTrigger;
    inspectionTrigger = null;
    if (trigger?.isConnected) trigger.focus();
  }

  function bindLightboxEvents(): void {
    dom.btnCloseLightbox.addEventListener("click", () => closeAssetLightbox());
    dom.assetLightboxModal.addEventListener("click", (e) => {
      if (e.target === dom.assetLightboxModal) closeAssetLightbox();
    });
    dom.btnLightboxModeStatic.addEventListener("click", () => setLightboxMode("static"));
    dom.btnLightboxModeAnim.addEventListener("click", () => setLightboxMode("anim"));
    const syncLightboxGrid = () => {
      if (!spritePlayer) return;
      const cols = Math.max(1, Math.min(32, Math.round(Number(dom.lightboxColsInput.value) || 1)));
      const rows = Math.max(1, Math.min(32, Math.round(Number(dom.lightboxRowsInput.value) || 1)));
      spritePlayer.setGrid(cols, rows);
    };
    dom.lightboxColsInput.addEventListener("change", syncLightboxGrid);
    dom.lightboxRowsInput.addEventListener("change", syncLightboxGrid);
    dom.lightboxFpsInput.addEventListener("change", () => {
      spritePlayer?.setFps(Number(dom.lightboxFpsInput.value) || 8);
    });
    dom.btnLightboxPlayToggle.addEventListener("click", () => spritePlayer?.toggle());
    dom.btnLightboxPrevFrame.addEventListener("click", () => spritePlayer?.step(-1));
    dom.btnLightboxNextFrame.addEventListener("click", () => spritePlayer?.step(1));
    dom.btnLightboxGlbSpin.addEventListener("click", () => {
      if (!glbViewer) return;
      const next = !glbViewer.getAutoSpin();
      glbViewer.setAutoSpin(next);
      dom.btnLightboxGlbSpin.classList.toggle("active", next);
    });
    dom.btnLightboxGlbWire.addEventListener("click", () => {
      if (!glbViewer) return;
      const next = !glbViewer.getWireframe();
      glbViewer.setWireframe(next);
      dom.btnLightboxGlbWire.classList.toggle("active", next);
    });
    dom.btnLightboxGlbReset.addEventListener("click", () => glbViewer?.resetView());
    dom.lightboxGlbLightingSelect.addEventListener("change", () => {
      if (!glbViewer) return;
      const val = dom.lightboxGlbLightingSelect.value;
      if (val !== "studio" && val !== "warm" && val !== "neutral" && val !== "studio-softbox") return;
      const previous = glbViewer.getLightingPreset();
      try {
        // The adaptive viewer forwards the additional key to the lazy WebGL bundle.
        glbViewer.setLightingPreset(val as GlbLightingPreset);
      } catch {
        // The adaptive viewer records the requested key before the environment is ready.
        dom.lightboxGlbLightingSelect.value = previous;
        glbViewer.setLightingPreset(previous);
        shell.showToast(tr("灯光切换失败，已保留原灯光", "Lighting change failed. Previous lighting kept."));
      }
    });
    dom.lightboxGlbClipSelect.addEventListener("change", () => {
      const idx = Number(dom.lightboxGlbClipSelect.value);
      if (Number.isInteger(idx) && idx >= 0) {
        glbViewer?.setAnimationClip(idx);
        glbViewer?.setAnimationPlaying(true);
        localState.glbAnimPlaying = true;
        dom.btnLightboxGlbAnimToggle.textContent = tr("暂停动画", "Pause Anim");
      }
    });
    dom.btnLightboxGlbAnimToggle.addEventListener("click", () => {
      localState.glbAnimPlaying = !localState.glbAnimPlaying;
      glbViewer?.setAnimationPlaying(localState.glbAnimPlaying);
      dom.btnLightboxGlbAnimToggle.textContent = localState.glbAnimPlaying ? tr("暂停动画", "Pause Anim") : tr("播放动画", "Play Anim");
    });
  }

  async function handleCheckPixelArt(relPath: string): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || typeof desktop.checkWorkspacePixelArt !== "function") return;
    const seq = ++localState.pixelArtCheckSeq;
    const isCurrent = () => seq === localState.pixelArtCheckSeq && shell.isCurrentWorkspaceRevision(snap);
    localState.pixelArtCheckingPath = relPath;
    callbacks.renderAssetsPanel();
    try {
      const report = await desktop.checkWorkspacePixelArt({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        relPath,
      });
      if (!isCurrent()) return;
      localState.pixelArtCheckByPath.set(relPath, report);
      shell.showToast(
        report.passed
          ? tr(
              `像素画体检通过（逻辑网格 ${report.logicalWidth}×${report.logicalHeight}，${report.paletteSize} 色）`,
              `Pixel art check passed (logical grid ${report.logicalWidth}×${report.logicalHeight}, ${report.paletteSize} colors)`,
            )
          : tr(
              `发现像素画问题：${report.items.filter((i) => i.status === "fail").map((i) => i.labelZh).join("、")}`,
              `Pixel art issues found: ${report.items.filter((i) => i.status === "fail").map((i) => i.labelZh).join(", ")}`,
            ),
        3600,
      );
    } catch (err) {
      if (isCurrent()) {
        shell.showToast(tr(`像素画体检失败：${err instanceof Error ? err.message : String(err)}`, `Pixel art check failed: ${err instanceof Error ? err.message : String(err)}`), 4000);
      }
    } finally {
      if (seq === localState.pixelArtCheckSeq) localState.pixelArtCheckingPath = null;
      if (isCurrent()) callbacks.renderAssetsPanel();
    }
  }

  async function handleWorkshopProcess(
    inputPath: string,
    params: Omit<
      Parameters<PressMakeDesktopBridge["processWorkspaceImage"]>[0],
      "projectId" | "projectSessionId" | "inputPath" | "expectedRevision" | "expectedCasVersion" | "turnToken"
    >,
    actionLabel: string,
  ): Promise<void> {
    const initialSnap = projectState.snapshot;
    if (!initialSnap) {
      shell.showToast(tr("请先打开或创建一个项目", "Open or create a project first"));
      return;
    }
    if (typeof desktop.processWorkspaceImage !== "function") {
      shell.showToast(tr("当前宿主暂不支持图片工坊处理", "Image workshop processing is unavailable in this host"));
      return;
    }
    if (shell.isAnyWriteRunning()) {
      shell.showToast(tr("当前有其他写入任务正在运行，请稍候", "Another write operation is running. Please wait."));
      return;
    }
    let snap = initialSnap;
    if (snap.pointers.previewRev === null) {
      if (snap.project.skeletonId === "blank") {
        shell.showToast(tr("请先生成首版游戏后再处理图片", "Create an initial version of your game before processing images"));
        return;
      }
      const ensured = typeof context.projects.ensureTemplateV1ForAction === "function"
        ? await context.projects.ensureTemplateV1ForAction(snap)
        : null;
      if (!ensured?.ok || ensured.snapshot.pointers.previewRev === null) return;
      snap = ensured.snapshot;
      if (projectState.snapshot?.projectSessionId !== initialSnap.projectSessionId || projectState.projectSwitching || shell.isAnyWriteRunning()) {
        return;
      }
    }
    const targetRev = snap.pointers.previewRev;
    if (targetRev === null) return;
    const origSessionId = snap.projectSessionId;
    const turnToken = makeTurnToken("img-op");
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = tr(`图片工坊：${actionLabel}`, `Image Workshop: ${actionLabel}`);
    shell.updateStatusChrome();
    callbacks.renderAssetsPanel();

    try {
      const res = await desktop.processWorkspaceImage({
        projectId: snap.project.projectId,
        projectSessionId: origSessionId,
        inputPath,
        ...params,
        expectedRevision: targetRev,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
      });
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      const latest = await context.projects.refreshSnapshot(origSessionId);
      if (projectState.snapshot?.projectSessionId !== origSessionId) return;
      const syncPending = Boolean(res.committed && (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)));
      if (syncPending) projectState.workspaceSyncPending = true;
      callbacks.resetWorkspaceMedia();
      callbacks.renderAssetsPanel();
      context.revisions.renderVersionPopover();
      void callbacks.refreshWorkspaceMediaSection();
      if (res.committed && res.revision) {
        if (syncPending) {
          context.stream.addNote("agent", tr(
            `图片工坊「${actionLabel}」已随 v${res.revision.revision} 写入账本，重新打开项目可恢复工作区同步。`,
            `Image Workshop "${actionLabel}" saved with v${res.revision.revision}. Reopen the project to restore workspace sync.`,
          ));
          shell.showToast(tr("图片版本已保存，工作区待恢复同步", "Image version saved; workspace sync pending"), 4200);
        } else {
          context.stream.addNote("agent", tr(
            `图片工坊「${actionLabel}」已完成（${inputPath}，保存为 v${res.revision.revision}）。`,
            `Image Workshop "${actionLabel}" completed (${inputPath}, saved as v${res.revision.revision}).`,
          ));
          await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
          if (projectState.snapshot?.projectSessionId === origSessionId) {
            shell.showToast(tr(`已${actionLabel}并提交新版本（v${res.revision.revision}）`, `Completed "${actionLabel}" and saved v${res.revision.revision}`));
          }
        }
      } else {
        shell.showToast(tr(`${actionLabel}未通过验证门禁：${res.errorMessage ?? "已保留旧版"}`, `"${actionLabel}" did not pass verification: ${res.errorMessage ?? "kept previous version"}`), 4200);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        shell.showToast(tr(`${actionLabel}失败：${err instanceof Error ? err.message : String(err)}`, `"${actionLabel}" failed: ${err instanceof Error ? err.message : String(err)}`), 4200);
      }
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      shell.updateStatusChrome();
      if (projectState.snapshot?.projectSessionId === origSessionId) {
        callbacks.renderAssetsPanel();
      }
    }
  }

  function buildSpriteWorkshopDrawer(
    relPath: string,
    actionsDisabled: boolean,
    defaultW?: number,
    defaultH?: number,
  ): HTMLDivElement {
    const box = document.createElement("div");
    box.className = "sprite-workshop-box";

    const quickRow = document.createElement("div");
    quickRow.className = "sprite-workshop-actions";

    const tolLabel = document.createElement("label");
    tolLabel.style.display = "inline-flex";
    tolLabel.style.alignItems = "center";
    tolLabel.style.gap = "4px";
    tolLabel.style.fontSize = "11px";
    tolLabel.style.color = "var(--pm-text-2)";
    const tolSpan = document.createElement("span");
    tolSpan.textContent = tr("容差", "Tolerance");
    const tolInput = document.createElement("input");
    tolInput.type = "number";
    tolInput.min = "0";
    tolInput.max = "120";
    tolInput.value = "28";
    tolInput.className = "text-field sprite-workshop-num";
    tolLabel.append(tolSpan, tolInput);

    const btnBgRemove = document.createElement("button");
    btnBgRemove.type = "button";
    btnBgRemove.className = "outline-btn";
    btnBgRemove.textContent = tr("抠图去背景", "Remove BG");
    btnBgRemove.disabled = actionsDisabled;
    btnBgRemove.addEventListener("click", () => {
      const tol = Math.max(0, Math.min(255, Number(tolInput.value) || 28));
      void handleWorkshopProcess(relPath, { op: "bg_remove", tolerance: tol, feather: 6 }, tr("抠图去背景", "Remove Background"));
    });

    const btnTrim = document.createElement("button");
    btnTrim.type = "button";
    btnTrim.className = "outline-btn";
    btnTrim.textContent = tr("自动裁边", "Auto Trim");
    btnTrim.disabled = actionsDisabled;
    btnTrim.addEventListener("click", () => {
      void handleWorkshopProcess(relPath, { op: "trim", padding: 2 }, tr("自动裁边", "Auto Trim"));
    });

    const pixelGridSelect = document.createElement("select");
    pixelGridSelect.className = "text-field";
    pixelGridSelect.style.height = "25px";
    pixelGridSelect.style.fontSize = "11px";
    pixelGridSelect.style.width = "auto";
    for (const [val, label] of [
      ["auto", tr("网格:自动", "Grid: Auto")],
      ["16", "16×16"],
      ["32", "32×32"],
      ["64", "64×64"],
    ] as const) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      pixelGridSelect.appendChild(opt);
    }

    const btnFixPixel = document.createElement("button");
    btnFixPixel.type = "button";
    btnFixPixel.className = "vg-btn-subtle vg-btn-xs";
    btnFixPixel.textContent = tr("像素画修复", "Fix Pixel Art");
    btnFixPixel.disabled = actionsDisabled;
    btnFixPixel.addEventListener("click", () => {
      const chosen = pixelGridSelect.value;
      const dim = chosen === "auto" ? undefined : Number(chosen);
      void handleWorkshopProcess(
        relPath,
        {
          op: "fix_pixel_art",
          ...(dim ? { targetWidth: dim, targetHeight: dim } : {}),
          preserveScale: true,
        },
        tr("像素画修复", "Fix Pixel Art"),
      );
    });

    const btnCheckPixel = document.createElement("button");
    btnCheckPixel.type = "button";
    btnCheckPixel.className = "outline-btn";
    btnCheckPixel.textContent = localState.pixelArtCheckingPath === relPath
      ? tr("体检中…", "Checking…")
      : tr("像素画体检", "Check Pixel Art");
    btnCheckPixel.disabled = !projectState.snapshot || localState.pixelArtCheckingPath === relPath;
    btnCheckPixel.addEventListener("click", () => {
      void handleCheckPixelArt(relPath);
    });

    quickRow.append(tolLabel, btnBgRemove, btnTrim, pixelGridSelect, btnFixPixel, btnCheckPixel);

    const row2 = document.createElement("div");
    row2.className = "sprite-workshop-row";

    const colsInput = document.createElement("input");
    colsInput.type = "number";
    colsInput.min = "1";
    colsInput.max = "32";
    colsInput.value = "4";
    colsInput.className = "text-field sprite-workshop-num";
    const rowsInput = document.createElement("input");
    rowsInput.type = "number";
    rowsInput.min = "1";
    rowsInput.max = "32";
    rowsInput.value = "1";
    rowsInput.className = "text-field sprite-workshop-num";
    const splitLabel = document.createElement("label");
    splitLabel.append(tr("切帧 ", "Slice "), colsInput, "×", rowsInput);

    const btnSplit = document.createElement("button");
    btnSplit.type = "button";
    btnSplit.className = "outline-btn";
    btnSplit.style.height = "24px";
    btnSplit.style.fontSize = "11px";
    btnSplit.textContent = tr("雪碧图切帧", "Slice Sheet");
    btnSplit.disabled = actionsDisabled;
    btnSplit.addEventListener("click", () => {
      const cols = Math.max(1, Math.min(32, Math.round(Number(colsInput.value) || 4)));
      const rows = Math.max(1, Math.min(32, Math.round(Number(rowsInput.value) || 1)));
      void handleWorkshopProcess(
        relPath,
        { op: "grid_split", cols, rows, skipEmpty: true, emitAtlasJson: true },
        tr(`雪碧图切帧与图集 (${cols}×${rows})`, `Slice Spritesheet & Atlas (${cols}×${rows})`),
      );
    });

    const wInput = document.createElement("input");
    wInput.type = "number";
    wInput.min = "4";
    wInput.max = "2048";
    wInput.value = String(defaultW && defaultW > 0 ? defaultW : 64);
    wInput.className = "text-field sprite-workshop-num";
    const hInput = document.createElement("input");
    hInput.type = "number";
    hInput.min = "4";
    hInput.max = "2048";
    hInput.value = String(defaultH && defaultH > 0 ? defaultH : 64);
    hInput.className = "text-field sprite-workshop-num";
    const interpSelect = document.createElement("select");
    interpSelect.className = "text-field";
    interpSelect.style.height = "24px";
    interpSelect.style.fontSize = "11px";
    interpSelect.style.width = "auto";
    for (const [val, lbl] of [
      ["nearest", tr("像素清晰", "Crisp Pixels")],
      ["bilinear", tr("平滑缩放", "Smooth Scale")],
    ] as const) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = lbl;
      interpSelect.appendChild(o);
    }
    const resizeLabel = document.createElement("label");
    resizeLabel.append(tr("缩放 ", "Resize "), wInput, "×", hInput);

    const btnResize = document.createElement("button");
    btnResize.type = "button";
    btnResize.className = "outline-btn";
    btnResize.style.height = "24px";
    btnResize.style.fontSize = "11px";
    btnResize.textContent = tr("应用缩放", "Apply Resize");
    btnResize.disabled = actionsDisabled;
    btnResize.addEventListener("click", () => {
      const width = Math.max(4, Math.min(2048, Math.round(Number(wInput.value) || 64)));
      const height = Math.max(4, Math.min(2048, Math.round(Number(hInput.value) || 64)));
      const interpolation = interpSelect.value === "bilinear" ? "bilinear" : "nearest";
      void handleWorkshopProcess(relPath, { op: "resize", width, height, interpolation }, tr(`缩放至 ${width}×${height}`, `Resize to ${width}×${height}`));
    });

    row2.append(splitLabel, btnSplit, resizeLabel, interpSelect, btnResize);
    box.append(quickRow, row2);

    const report = localState.pixelArtCheckByPath.get(relPath);
    if (report) {
      const reportEl = document.createElement("div");
      reportEl.className = "pixel-check-report";
      const head = document.createElement("div");
      head.className = "pixel-check-head";
      const summary = document.createElement("strong");
      summary.textContent = tr(
        `${report.passed ? "✓ 像素画体检通过" : "⚠ 检测到像素画瑕疵"} · 像素网格 ${report.logicalWidth}×${report.logicalHeight} · ${report.scale}x · ${report.paletteSize} 色`,
        `${report.passed ? "✓ Pixel Art Check Passed" : "⚠ Pixel Art Issues Found"} · Grid ${report.logicalWidth}×${report.logicalHeight} · ${report.scale}x · ${report.paletteSize} colors`,
      );
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "outline-btn";
      clearBtn.style.height = "20px";
      clearBtn.style.fontSize = "11px";
      clearBtn.textContent = tr("收起报告", "Dismiss");
      clearBtn.addEventListener("click", () => {
        localState.pixelArtCheckByPath.delete(relPath);
        callbacks.renderAssetsPanel();
      });
      head.append(summary, clearBtn);

      const grid = document.createElement("div");
      grid.className = "pixel-check-grid";
      for (const item of report.items) {
        const pill = document.createElement("div");
        const statusCls = item.status === "fail" ? "is-fail" : item.status === "pass" ? "is-pass" : "";
        const icon = item.status === "fail" ? "✕" : item.status === "pass" ? "✓" : "•";
        pill.className = `pixel-check-pill ${statusCls}`.trim();
        const nameEl = document.createElement("strong");
        nameEl.textContent = `${icon} ${item.labelZh}`;
        const detailEl = document.createElement("span");
        detailEl.textContent = item.expected
          ? tr(`${item.value}（期望 ${item.expected}）`, `${item.value} (expected ${item.expected})`)
          : item.value;
        pill.append(nameEl, detailEl);
        grid.appendChild(pill);
      }
      reportEl.append(head, grid);
      box.appendChild(reportEl);
    }

    return box;
  }

  function setArtStyleDrawerOpen(open: boolean): void {
    localState.artBibleDrawerOpen = open;
    dom.artBibleDrawer.classList.toggle("hidden", !open);
    dom.btnToggleArtStyle.querySelector(".vg-chevron")?.classList.toggle("open", open);
    dom.btnToggleArtStyle.setAttribute("aria-expanded", String(open));
  }

  function normalizePaletteHex(hex: string): string | null {
    const clean = hex.trim().toUpperCase();
    return /^#[0-9A-F]{6}$/.test(clean) ? clean : null;
  }

  function renderArtBiblePaletteSwatches(): void {
    const canEdit = canEditArtBible(projectState.snapshot);
    const activeColors = localState.artBiblePaletteColors;
    const isSuggested = activeColors.length === 0;
    const displayColors = isSuggested ? SUGGESTED_PALETTE_COLORS : activeColors;

    dom.artBiblePaletteSwatches.replaceChildren();

    displayColors.forEach((hex, index) => {
      const wrap = document.createElement("span");
      wrap.className = "vg-swatch-wrap";

      const swatch = document.createElement("label");
      swatch.className = `vg-swatch${isSuggested ? " is-suggested" : ""}`;
      swatch.style.background = hex;
      swatch.title = isSuggested
        ? tr(`点击选择主色（当前示例 ${hex}）`, `Click to pick palette color (${hex})`)
        : tr(`点击修改颜色（${hex}）`, `Click to edit color (${hex})`);

      const picker = document.createElement("input");
      picker.type = "color";
      picker.className = "vg-swatch-picker";
      picker.value = hex.toLowerCase();
      picker.disabled = !canEdit;
      picker.dataset.paletteIndex = String(index);
      picker.setAttribute("aria-label", tr(`选择色板颜色 ${index + 1}`, `Pick palette color ${index + 1}`));
      picker.addEventListener("input", () => {
        const nextHex = normalizePaletteHex(picker.value);
        if (!nextHex) return;
        swatch.style.background = nextHex;
        swatch.title = nextHex;
        if (localState.artBiblePaletteColors.length === 0) {
          localState.artBiblePaletteColors = [...SUGGESTED_PALETTE_COLORS];
        }
        localState.artBiblePaletteColors[index] = nextHex;
        localState.artBiblePresetId = "custom";
      });
      picker.addEventListener("change", () => {
        renderArtBiblePaletteSwatches();
      });

      swatch.appendChild(picker);
      wrap.appendChild(swatch);

      if (!isSuggested && canEdit) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "vg-swatch-remove";
        removeBtn.textContent = "×";
        removeBtn.setAttribute("aria-label", tr(`移除颜色 ${hex}`, `Remove color ${hex}`));
        removeBtn.title = tr("移除此颜色", "Remove color");
        removeBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          localState.artBiblePaletteColors = localState.artBiblePaletteColors.filter((_, i) => i !== index);
          localState.artBiblePresetId = "custom";
          renderArtBiblePaletteSwatches();
        });
        wrap.appendChild(removeBtn);
      }

      dom.artBiblePaletteSwatches.appendChild(wrap);
    });

    if (activeColors.length < MAX_PALETTE_COLORS) {
      const addLabel = document.createElement("label");
      addLabel.className = `vg-swatch-add${canEdit ? "" : " is-disabled"}`;
      addLabel.title = tr("添加颜色", "Add color");
      addLabel.append("+");

      const addPicker = document.createElement("input");
      addPicker.type = "color";
      addPicker.className = "vg-swatch-picker";
      addPicker.value = "#38bdf8";
      addPicker.disabled = !canEdit;
      addPicker.dataset.paletteAdd = "true";
      addPicker.setAttribute("aria-label", tr("添加参考主色", "Add palette color"));
      addPicker.addEventListener("change", () => {
        const nextHex = normalizePaletteHex(addPicker.value);
        if (!nextHex) return;
        if (localState.artBiblePaletteColors.length >= MAX_PALETTE_COLORS) return;
        if (!localState.artBiblePaletteColors.includes(nextHex)) {
          localState.artBiblePaletteColors = [...localState.artBiblePaletteColors, nextHex];
          localState.artBiblePresetId = "custom";
        }
        renderArtBiblePaletteSwatches();
      });

      addLabel.appendChild(addPicker);
      dom.artBiblePaletteSwatches.appendChild(addLabel);
    }
  }

  function loadArtBibleDraft(draft: ArtBibleDraft | null): void {
    localState.artBibleDraft = draft;
    const art = draft?.artDirection;
    localState.artBiblePresetId = art?.presetId ?? "custom";
    localState.artBiblePaletteColors = art?.paletteHex ? [...art.paletteHex] : [];
    dom.artBibleStyleInput.value = art?.stylePrompt ?? "";
    dom.artBibleLightingInput.value = art?.lighting ?? "";
    dom.artBibleCameraInput.value = art?.cameraStyle ?? "";
    dom.artBibleAvoidInput.value = art?.avoidList?.join(", ") ?? "";
    renderArtBiblePaletteSwatches();
  }

  function artBibleDraftForSnapshot(snap: StudioProjectSnapshot | null): ArtBibleDraft | null {
    const pending = snap && snap.syncState.syncedCasVersion < snap.pointers.casVersion;
    const previouslySaved = localState.artBibleDraft?.projectSessionId === snap?.projectSessionId &&
      localState.artBibleDraft?.waitingForCasVersion === snap?.pointers.casVersion ? localState.artBibleDraft?.artDirection : null;
    return snap && {
      projectSessionId: snap.projectSessionId,
      revision: snap.pointers.previewRev,
      casVersion: snap.pointers.casVersion,
      artDirection: (pending ? previouslySaved : snap.constraints?.artDirection) ?? null,
    };
  }

  function holdArtBibleForSnapshot(snap: StudioProjectSnapshot, artDirection: ArtDirection | null): void {
    if (projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
        projectState.snapshot.pointers.casVersion > snap.pointers.casVersion) return;
    loadArtBibleDraft({ ...artBibleDraftForSnapshot(snap)!, artDirection, waitingForCasVersion: snap.pointers.casVersion + 1 });
  }

  function canEditArtBible(snap: StudioProjectSnapshot | null): boolean {
    const draft = localState.artBibleDraft;
    return Boolean(snap && draft?.projectSessionId === snap.projectSessionId &&
      draft.revision === snap.pointers.previewRev && draft.casVersion === snap.pointers.casVersion &&
      draft.waitingForCasVersion === undefined && !projectState.projectSwitching && !shell.isAnyWriteRunning() &&
      !stage.getAbState()?.active && !shell.isSyncPendingSnapshot(snap) && !snap.needsRepair);
  }

  function formatDefaultArtStyleHint(): string {
    const savedArt = localState.artBibleDraft?.artDirection;
    if (savedArt) {
      const presetMeta = ART_DIRECTION_PRESETS.find((p) => p.id === savedArt.presetId);
      if (presetMeta) {
        const label = tr(presetMeta.labelZh, ART_PRESET_EN[presetMeta.id]?.label ?? presetMeta.id);
        return tr(`当前已应用「${label}」画风`, `Active style: "${label}"`);
      }
      return tr("当前已应用自定义画风，新生成的图片会保持一致风格", "Custom art style active — new images will match this style");
    }
    return tr("点选预设即自动生效，所有新生成的图片都会保持一致风格", "Presets apply immediately and guide every generated image");
  }

  function renderArtBibleCard(): void {
    const snap = projectState.snapshot;
    const savedArt = localState.artBibleDraft?.artDirection;
    const canEdit = canEditArtBible(snap);
    const activePresetId = savedArt ? savedArt.presetId : null;

    dom.artBiblePresetChips.replaceChildren();

    // 1. Auto chip (default when no custom art style is set)
    const autoBtn = document.createElement("button");
    autoBtn.type = "button";
    autoBtn.className = `vg-chip${!savedArt ? " active" : ""}`;
    autoBtn.dataset.preset = "auto";
    autoBtn.textContent = tr("自动", "Auto");
    autoBtn.disabled = !canEdit || !desktop.updateArtDirection;
    autoBtn.addEventListener("click", () => {
      if (!canEditArtBible(projectState.snapshot)) return;
      if (localState.artBibleDraft?.artDirection) {
        void handleSaveArtBible(true);
      } else {
        localState.artBiblePresetId = "custom";
        localState.artBiblePaletteColors = [];
        dom.artBibleStyleInput.value = "";
        dom.artBibleLightingInput.value = "";
        dom.artBibleCameraInput.value = "";
        dom.artBibleAvoidInput.value = "";
        renderArtBibleCard();
      }
    });
    dom.artBiblePresetChips.appendChild(autoBtn);

    // 2. Six 1-click Art Style preset chips (clicking applies & persists immediately)
    for (const preset of ART_DIRECTION_PRESETS) {
      const label = tr(preset.labelZh, ART_PRESET_EN[preset.id]?.label ?? preset.id);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `vg-chip${activePresetId === preset.id ? " active" : ""}`;
      btn.dataset.preset = preset.id;
      btn.textContent = label;
      btn.title = tr(preset.taglineZh, ART_PRESET_EN[preset.id]?.tagline ?? preset.stylePrompt);
      btn.disabled = !canEdit || !desktop.updateArtDirection;
      btn.addEventListener("click", () => {
        if (!canEditArtBible(projectState.snapshot)) return;
        localState.artBiblePresetId = preset.id;
        localState.artBiblePaletteColors = [...preset.paletteHex];
        dom.artBibleStyleInput.value = preset.stylePrompt;
        dom.artBibleLightingInput.value = preset.lighting;
        dom.artBibleCameraInput.value = preset.cameraStyle;
        dom.artBibleAvoidInput.value = preset.avoidList.join(", ");
        renderArtBiblePaletteSwatches();
        void handleSaveArtBible(false, label);
      });
      dom.artBiblePresetChips.appendChild(btn);
    }

    setArtStyleDrawerOpen(localState.artBibleDrawerOpen);
    dom.artBibleStyleInput.disabled = !canEdit;
    dom.artBibleLightingInput.disabled = !canEdit;
    dom.artBibleCameraInput.disabled = !canEdit;
    dom.artBibleAvoidInput.disabled = !canEdit;
    dom.btnArtBibleSave.disabled = !canEdit || !desktop.updateArtDirection;
    dom.btnArtBibleClear.disabled = !canEdit || (!savedArt && !dom.artBibleStyleInput.value.trim() && localState.artBiblePaletteColors.length === 0) || !desktop.updateArtDirection;
    dom.artBibleFootHint.textContent = formatDefaultArtStyleHint();
    renderArtBiblePaletteSwatches();
  }

  async function handleSaveArtBible(clear = false, presetLabel?: string): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !canEditArtBible(snap) || !desktop.updateArtDirection) return;
    if (clear && !localState.artBibleDraft?.artDirection) {
      localState.artBiblePresetId = "custom";
      localState.artBiblePaletteColors = [];
      dom.artBibleStyleInput.value = "";
      dom.artBibleLightingInput.value = "";
      dom.artBibleCameraInput.value = "";
      dom.artBibleAvoidInput.value = "";
      renderArtBibleCard();
      return;
    }

    let payload: ArtDirection | null = null;
    if (!clear) {
      const colors = localState.artBiblePaletteColors
        .map((c) => normalizePaletteHex(c))
        .filter((c): c is string => Boolean(c))
        .slice(0, MAX_PALETTE_COLORS);
      const stylePrompt = dom.artBibleStyleInput.value.trim();
      const lighting = dom.artBibleLightingInput.value.trim();
      const cameraStyle = dom.artBibleCameraInput.value.trim();
      const avoidList = parseAvoidListInput(dom.artBibleAvoidInput.value);
      if (!stylePrompt && colors.length === 0 && !lighting && !cameraStyle && avoidList.length === 0) {
        shell.showToast(tr("请先选择预设或填写画风描述、参考主色", "Pick a style preset or add a style note or color first"));
        return;
      }
      payload = {
        presetId: localState.artBiblePresetId,
        stylePrompt,
        paletteHex: colors,
        lighting,
        cameraStyle,
        avoidList,
      };
    }

    const sessionId = snap.projectSessionId;
    const turnToken = `artbible-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = clear
      ? tr("恢复自动画风", "Resetting Art Style")
      : tr("应用游戏画风", "Applying Art Style");
    shell.updateStatusChrome();
    renderArtBibleCard();

    try {
      const res = await desktop.updateArtDirection({
        projectId: snap.project.projectId,
        projectSessionId: sessionId,
        artDirection: payload,
        expectedRevision: snap.pointers.previewRev ?? 0,
        expectedCasVersion: snap.pointers.casVersion,
        turnToken,
      });
      if (projectState.snapshot?.projectSessionId !== sessionId) return;
      if (res.committed) {
        holdArtBibleForSnapshot(snap, payload);
        const latest = await context.projects.refreshSnapshot(sessionId);
        if (projectState.snapshot?.projectSessionId !== sessionId) return;
        callbacks.renderAssetsPanel();
        context.revisions.renderVersionPopover();
        if (latest && latest.pointers.casVersion > snap.pointers.casVersion && latest.pointers.previewRev !== null) {
          context.stream.addNote(
            "agent",
            clear
              ? tr(`已恢复自动画风（v${latest.pointers.previewRev}）。`, `Reset art style to Auto (v${latest.pointers.previewRev}).`)
              : presetLabel
                ? tr(`已应用「${presetLabel}」画风（v${latest.pointers.previewRev}）。`, `Applied "${presetLabel}" art style (v${latest.pointers.previewRev}).`)
                : tr(`已应用自定义画风细节（v${latest.pointers.previewRev}）。`, `Applied custom art style details (v${latest.pointers.previewRev}).`),
          );
        }
        if (res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest)) {
          shell.showToast(tr("画风已更新，重新打开项目可恢复同步。", "Art style updated. Reopen the project to restore sync."));
        } else {
          const toastMsg = clear
            ? tr("已恢复自动画风", "Reset to Auto style")
            : presetLabel
              ? tr(`已应用「${presetLabel}」画风`, `Applied "${presetLabel}" style`)
              : tr("已应用画风细节", "Art style details applied");
          dom.artBibleFootHint.textContent = toastMsg;
          shell.showToast(toastMsg);
        }
      } else {
        shell.showToast(tr(`画风更新未完成：${res.errorMessage ?? "请稍后重试"}`, `Failed to update art style: ${res.errorMessage ?? "Please try again"}`), 4000);
      }
    } catch (err) {
      if (projectState.snapshot?.projectSessionId === sessionId) {
        shell.showToast(tr(`画风更新失败：${err instanceof Error ? err.message : String(err)}`, `Failed to update art style: ${err instanceof Error ? err.message : String(err)}`), 4000);
      }
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
      }
      shell.updateStatusChrome();
      renderArtBibleCard();
    }
  }

  function syncArtBibleSnapshot(snap: StudioProjectSnapshot | null, syncChanged: boolean): void {
    const artBibleDraft = refreshArtBibleDraft(localState.artBibleDraft, artBibleDraftForSnapshot(snap));
    if (artBibleDraft !== localState.artBibleDraft || syncChanged) {
      loadArtBibleDraft(syncChanged && artBibleDraft?.waitingForCasVersion === undefined
        ? artBibleDraftForSnapshot(snap) : artBibleDraft);
      renderArtBibleCard();
    }
  }

  return {
    bindLightboxEvents,
    buildSpriteWorkshopDrawer,
    closeAssetLightbox,
    handleSaveArtBible,
    holdArtBibleForSnapshot,
    initLightboxViewers,
    openArtStyleDrawer: () => setArtStyleDrawerOpen(true),
    openAssetLightbox,
    openGlbLightbox,
    openInspectionLightbox,
    renderArtBibleCard,
    renderArtBiblePaletteSwatches,
    setArtStyleDrawerOpen,
    syncArtBibleSnapshot,
  };
}
