/**
 * Lightweight upward-anchored popover coordinator for the 3D Workshop dock
 * (Reference Image picker, Developer Task ID lookup, and Local .blend Import/Convert).
 * Prevents bottom-edge clipping on 1280x760 / 1280x800 laptop viewports.
 */

export type Studio3dPopoverId =
  | "studio3d-ref-popover"
  | "studio3d-task-id-popover"
  | "studio3d-import-popover"
  | "studio3d-engine-popover"
  | "studio3d-local3d-params-popover";

interface PopoverEntry {
  readonly popoverId: Studio3dPopoverId;
  readonly triggerId: string;
  readonly onOpen?: () => void;
  readonly onClose?: () => void;
}

export interface Studio3dPopoverController {
  open(id: Studio3dPopoverId): void;
  close(id?: Studio3dPopoverId): void;
  toggle(id: Studio3dPopoverId): boolean;
  isOpen(id: Studio3dPopoverId): boolean;
  bind(): void;
}

export function createStudio3dPopoverController(
  entries: readonly PopoverEntry[],
): Studio3dPopoverController {
  let activeId: Studio3dPopoverId | null = null;
  let bound = false;

  const getById = (id: string): HTMLElement | null =>
    typeof document !== "undefined" && typeof document.getElementById === "function"
      ? document.getElementById(id)
      : null;

  const findEntry = (id: Studio3dPopoverId) => entries.find((e) => e.popoverId === id);

  function syncEntryDom(entry: PopoverEntry, open: boolean): void {
    const pop = getById(entry.popoverId);
    const trigger = getById(entry.triggerId);
    pop?.classList.toggle("hidden", !open);
    pop?.classList.toggle("is-open", open);
    trigger?.setAttribute("aria-expanded", String(open));
    trigger?.classList.toggle("is-popover-open", open);
  }

  function close(id?: Studio3dPopoverId): void {
    if (id) {
      const entry = findEntry(id);
      if (!entry) return;
      const wasOpen = activeId === id;
      if (wasOpen) activeId = null;
      syncEntryDom(entry, false);
      if (wasOpen) entry.onClose?.();
      return;
    }
    const prev = activeId;
    activeId = null;
    for (const entry of entries) {
      syncEntryDom(entry, false);
    }
    if (prev) findEntry(prev)?.onClose?.();
  }

  function open(id: Studio3dPopoverId): void {
    const entry = findEntry(id);
    if (!entry) return;
    if (activeId && activeId !== id) {
      close(activeId);
    }
    activeId = id;
    syncEntryDom(entry, true);
    entry.onOpen?.();
  }

  function toggle(id: Studio3dPopoverId): boolean {
    if (activeId === id) {
      close(id);
      return false;
    }
    open(id);
    return true;
  }

  function isOpen(id: Studio3dPopoverId): boolean {
    return activeId === id;
  }

  function bind(): void {
    if (bound || typeof document === "undefined") return;
    bound = true;

    for (const entry of entries) {
      const trigger = getById(entry.triggerId);
      trigger?.addEventListener("click", (ev) => {
        ev.stopPropagation();
        toggle(entry.popoverId);
      });

      const pop = getById(entry.popoverId);
      pop?.querySelectorAll<HTMLButtonElement>("[data-popover-close]").forEach((btn) => {
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          close(entry.popoverId);
        });
      });
    }

    document.addEventListener("click", (ev) => {
      if (!activeId) return;
      const target = ev.target as Node | null;
      if (!target) return;
      const entry = findEntry(activeId);
      if (!entry) return;
      const pop = getById(entry.popoverId);
      const trigger = getById(entry.triggerId);
      if (pop?.contains(target) || trigger?.contains(target)) return;
      close();
    });

    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && activeId) {
        close();
      }
    });
  }

  return { open, close, toggle, isOpen, bind };
}
