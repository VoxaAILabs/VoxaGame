import { getAlpineCopy, type Locale } from "./locale.js";
import { DEFAULT_RIDERS, type RiderId, type RiderManifestEntry } from "./types.js";

const STORAGE_KEY = "pm_rider";
const LEGACY_KEY = "pm_alpine_drift_rider_v1";

export function findUi<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing Alpine Drift UI element #${id}`);
  return element as T;
}

export function isRiderId(id: unknown): id is RiderId {
  return DEFAULT_RIDERS.some((rider) => rider.id === id);
}

export function resolveInitialRider(): RiderId {
  const fromUrl = new URLSearchParams(location.search).get("rider");
  if (isRiderId(fromUrl)) return fromUrl;
  try {
    const saved = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(LEGACY_KEY);
    if (isRiderId(saved)) return saved;
  } catch {
    // Embedded previews can disable storage.
  }
  return "corvus-x";
}

export function riderArt(id: RiderId, kind: "rider" | "board"): string {
  return `./assets/fb/riders/${id}/${kind}-studio.webp`;
}

export function createRosterUi(onSelect: (id: RiderId) => void, initialLocale: Locale = "zh-CN") {
  const shell = findUi("game-shell");
  const titleDock = findUi("title-roster-dock");
  const runDock = findUi("run-roster");
  const drawer = findUi<HTMLDialogElement>("roster-drawer");
  const toggle = findUi<HTMLButtonElement>("btn-roster-toggle");
  const close = findUi<HTMLButtonElement>("btn-roster-close");
  const portrait = findUi<HTMLImageElement>("rider-render");
  const board = findUi<HTMLImageElement>("board-render");
  const avatar = findUi<HTMLImageElement>("hud-hero-avatar");
  const name = findUi("rider-name");
  const callsign = findUi("rider-callsign");
  const boardName = findUi("rider-board-name");
  const packName = findUi("rider-pack-name");
  const chip = findUi("hud-hero-chip");
  const cards = new Map<RiderId, { buttons: HTMLButtonElement[]; labels: HTMLElement[] }>();
  let locale: Locale = initialLocale;
  let activeId: RiderId = "corvus-x";

  function makeCard(entry: RiderManifestEntry, inRun: boolean): { button: HTMLButtonElement; label: HTMLElement } {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "roster-card";
    button.dataset.riderId = entry.id;
    button.style.setProperty("--rider-color", entry.accent);
    button.setAttribute("aria-keyshortcuts", entry.key);
    const art = document.createElement("img");
    art.src = riderArt(entry.id, "rider");
    art.alt = "";
    art.decoding = "async";
    const info = document.createElement("span");
    info.className = "roster-card-info";
    const key = document.createElement("kbd");
    key.textContent = entry.key;
    const label = document.createElement("strong");
    label.textContent = getAlpineCopy(locale).riders[entry.id].displayName;
    info.append(key, label);
    button.append(art, info);
    button.addEventListener("click", () => {
      onSelect(entry.id);
      if (inRun) drawer.close();
    });
    return { button, label };
  }

  for (const entry of DEFAULT_RIDERS) {
    const menuCard = makeCard(entry, false);
    const runCard = makeCard(entry, true);
    titleDock.append(menuCard.button);
    runDock.append(runCard.button);
    cards.set(entry.id, {
      buttons: [menuCard.button, runCard.button],
      labels: [menuCard.label, runCard.label],
    });
  }

  function applyActiveRiderText(id: RiderId): void {
    const riderCopy = getAlpineCopy(locale).riders[id];
    name.textContent = riderCopy.displayName;
    callsign.textContent = riderCopy.callsign;
    boardName.textContent = riderCopy.rideName;
    packName.textContent = riderCopy.packName;
    chip.textContent = riderCopy.displayName;
  }

  function setActive(id: RiderId, loading = false): void {
    const entry = DEFAULT_RIDERS.find((rider) => rider.id === id)!;
    activeId = id;
    if (shell.dataset.rider !== id) {
      shell.dataset.rider = id;
      shell.style.setProperty("--rider-color", entry.accent);
      portrait.src = avatar.src = riderArt(id, "rider");
      board.src = riderArt(id, "board");
    }
    applyActiveRiderText(id);
    for (const [cardId, group] of cards) {
      for (const button of group.buttons) {
        button.setAttribute("aria-pressed", String(cardId === id));
        button.toggleAttribute("data-loading", loading && cardId === id);
      }
    }
  }

  function setLocale(nextLocale: Locale): void {
    locale = nextLocale;
    const copy = getAlpineCopy(locale);
    for (const [cardId, group] of cards) {
      const displayName = copy.riders[cardId].displayName;
      for (const label of group.labels) label.textContent = displayName;
    }
    applyActiveRiderText(activeId);
  }

  function toggleDrawer(): void {
    if (drawer.open) {
      drawer.close();
      return;
    }
    document.exitPointerLock?.();
    drawer.showModal();
    toggle.setAttribute("aria-expanded", "true");
    runDock.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
  }

  toggle.addEventListener("click", toggleDrawer);
  close.addEventListener("click", () => drawer.close());
  drawer.addEventListener("close", () => toggle.setAttribute("aria-expanded", "false"));
  drawer.addEventListener("click", (event) => {
    if (event.target === drawer) drawer.close();
  });

  return {
    setActive,
    setLocale,
    toggleDrawer,
    isDrawerOpen: () => drawer.open,
    closeDrawer: () => drawer.close(),
  };
}

export function saveRider(id: RiderId): void {
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Selection still works without storage.
  }
}
