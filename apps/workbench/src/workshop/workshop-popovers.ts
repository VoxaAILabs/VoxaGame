/**
 * Lightweight popover & native-style menu coordinator for the 3D Workshop.
 * Supports WAI-ARIA role="menu" keyboard navigation (ArrowUp/ArrowDown/Home/End/Enter/Space/Escape),
 * trigger focus restoration, disabled-trigger protection, and viewport-safe edge clamping.
 */

export type Studio3dPopoverId =
  | "studio3d-ref-popover"
  | "studio3d-task-id-popover"
  | "studio3d-import-popover"
  | "studio3d-engine-popover"
  | "studio3d-intent-popover"
  | "studio3d-local3d-params-popover"
  | "studio3d-more-popover"
  | "studio3d-preview-more-popover";

interface PopoverEntry {
  readonly popoverId: Studio3dPopoverId;
  readonly triggerId: string;
  readonly isMenu?: boolean;
  readonly anchorToTrigger?: boolean;
  readonly allowProgrammaticOpen?: boolean;
  readonly onOpen?: () => void;
  readonly onClose?: () => void;
}

export interface Studio3dPopoverController {
  open(id: Studio3dPopoverId, opts?: { readonly focusItem?: "checked" | "first" | "last" | "none" }): void;
  close(id?: Studio3dPopoverId, opts?: { readonly restoreFocus?: boolean }): void;
  toggle(id: Studio3dPopoverId): boolean;
  isOpen(id: Studio3dPopoverId): boolean;
  bind(): void;
}

const MENU_ITEM_SELECTOR = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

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

  function isTriggerDisabled(trigger: HTMLElement | null): boolean {
    if (!trigger) return true;
    if ((trigger as HTMLButtonElement).disabled) return true;
    if (trigger.getAttribute("aria-disabled") === "true") return true;
    if (trigger.classList.contains("is-static")) return true;
    return false;
  }

  function getEnabledMenuItems(pop: HTMLElement | null): HTMLElement[] {
    if (!pop || typeof pop.querySelectorAll !== "function") return [];
    return [...pop.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)].filter((el) => {
      if (el.classList.contains("hidden") || el.hidden) return false;
      if ((el as HTMLButtonElement).disabled) return false;
      if (el.getAttribute("aria-disabled") === "true") return false;
      return true;
    });
  }

  function focusMenuItem(pop: HTMLElement | null, target: "checked" | "first" | "last" | "none"): void {
    if (target === "none") return;
    const items = getEnabledMenuItems(pop);
    if (items.length === 0) return;
    if (target === "last") {
      items.at(-1)?.focus();
      return;
    }
    if (target === "checked") {
      const checked = items.find((el) => el.getAttribute("aria-checked") === "true");
      (checked ?? items[0])?.focus();
      return;
    }
    items[0]?.focus();
  }

  function positionAnchoredMenu(entry: PopoverEntry): void {
    if (!entry.anchorToTrigger) return;
    const pop = getById(entry.popoverId);
    const trigger = getById(entry.triggerId);
    const parent = pop?.offsetParent as HTMLElement | null;
    if (
      !pop ||
      !trigger ||
      !parent ||
      typeof trigger.getBoundingClientRect !== "function" ||
      typeof parent.getBoundingClientRect !== "function" ||
      typeof pop.getBoundingClientRect !== "function"
    ) {
      return;
    }
    const tRect = trigger.getBoundingClientRect();
    const pRect = parent.getBoundingClientRect();
    if (pRect.width <= 0) return;

    const menuWidth = Math.max(pop.offsetWidth || 0, 200);
    const rawLeft = tRect.left - pRect.left;
    const maxLeft = Math.max(12, pRect.width - menuWidth - 12);
    const clampedLeft = Math.max(12, Math.min(rawLeft, maxLeft));

    pop.style.left = `${Math.round(clampedLeft)}px`;
    pop.style.right = "auto";

    const spaceAbove = tRect.top - 16;
    const bottomOffset = Math.max(8, pRect.bottom - tRect.top + 6);
    if (spaceAbove >= 110 || typeof window === "undefined") {
      pop.style.top = "auto";
      pop.style.bottom = `${Math.round(bottomOffset)}px`;
      if (spaceAbove > 0) {
        pop.style.maxHeight = `${Math.round(Math.min(320, spaceAbove))}px`;
      }
    } else {
      const topOffset = tRect.bottom - pRect.top + 6;
      const spaceBelow = window.innerHeight - tRect.bottom - 16;
      pop.style.bottom = "auto";
      pop.style.top = `${Math.round(topOffset)}px`;
      if (spaceBelow > 0) {
        pop.style.maxHeight = `${Math.round(Math.min(320, spaceBelow))}px`;
      }
    }
  }

  function syncEntryDom(entry: PopoverEntry, open: boolean): void {
    const pop = getById(entry.popoverId);
    const trigger = getById(entry.triggerId);
    pop?.classList.toggle("hidden", !open);
    pop?.classList.toggle("is-open", open);
    trigger?.setAttribute("aria-expanded", String(open));
    trigger?.classList.toggle("is-popover-open", open);
  }

  function close(id?: Studio3dPopoverId, opts?: { readonly restoreFocus?: boolean }): void {
    if (id) {
      const entry = findEntry(id);
      if (!entry) return;
      const wasOpen = activeId === id;
      if (wasOpen) activeId = null;
      syncEntryDom(entry, false);
      if (wasOpen) {
        entry.onClose?.();
        if (opts?.restoreFocus) {
          getById(entry.triggerId)?.focus();
        }
      }
      return;
    }
    const prev = activeId;
    activeId = null;
    for (const entry of entries) {
      syncEntryDom(entry, false);
    }
    if (prev) {
      const prevEntry = findEntry(prev);
      prevEntry?.onClose?.();
      if (opts?.restoreFocus && prevEntry) {
        getById(prevEntry.triggerId)?.focus();
      }
    }
  }

  function open(
    id: Studio3dPopoverId,
    opts?: { readonly focusItem?: "checked" | "first" | "last" | "none" },
  ): void {
    const entry = findEntry(id);
    if (!entry) return;
    if (!entry.allowProgrammaticOpen && isTriggerDisabled(getById(entry.triggerId))) return;
    if (activeId && activeId !== id) {
      close(activeId);
    }
    activeId = id;
    syncEntryDom(entry, true);
    entry.onOpen?.();
    positionAnchoredMenu(entry);
    if (entry.isMenu) {
      focusMenuItem(getById(entry.popoverId), opts?.focusItem ?? "checked");
    }
  }

  function toggle(id: Studio3dPopoverId): boolean {
    if (activeId === id) {
      close(id);
      return false;
    }
    const entry = findEntry(id);
    if (!entry || isTriggerDisabled(getById(entry.triggerId))) return false;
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
        if (isTriggerDisabled(trigger)) return;
        toggle(entry.popoverId);
      });

      if (entry.isMenu) {
        trigger?.addEventListener("keydown", (ev) => {
          if (isTriggerDisabled(trigger)) return;
          if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
            ev.preventDefault();
            open(entry.popoverId, { focusItem: ev.key === "ArrowUp" ? "last" : "first" });
          } else if ((ev.key === "Enter" || ev.key === " ") && activeId !== entry.popoverId) {
            ev.preventDefault();
            open(entry.popoverId, { focusItem: "checked" });
          }
        });
      }

      const pop = getById(entry.popoverId);
      pop?.querySelectorAll<HTMLButtonElement>("[data-popover-close]").forEach((btn) => {
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          close(entry.popoverId, { restoreFocus: true });
        });
      });

      if (entry.isMenu) {
        pop?.addEventListener("keydown", (ev) => {
          if (activeId !== entry.popoverId) return;
          const items = getEnabledMenuItems(pop);
          if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            close(entry.popoverId, { restoreFocus: true });
            return;
          }
          if (ev.key === "Tab") {
            close(entry.popoverId);
            return;
          }
          if (items.length === 0) return;
          const activeEl = typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
          const currentIdx = activeEl ? items.indexOf(activeEl) : -1;
          if (ev.key === "ArrowDown") {
            ev.preventDefault();
            const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
            items[nextIdx]?.focus();
          } else if (ev.key === "ArrowUp") {
            ev.preventDefault();
            const prevIdx = currentIdx <= 0 ? items.length - 1 : currentIdx - 1;
            items[prevIdx]?.focus();
          } else if (ev.key === "Home") {
            ev.preventDefault();
            items[0]?.focus();
          } else if (ev.key === "End") {
            ev.preventDefault();
            items.at(-1)?.focus();
          } else if (ev.key === "Enter" || ev.key === " ") {
            if (activeEl && items.includes(activeEl)) {
              ev.preventDefault();
              activeEl.click();
            }
          }
        });
      }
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
        ev.preventDefault();
        close(undefined, { restoreFocus: true });
      }
    });
  }

  return { open, close, toggle, isOpen, bind };
}
