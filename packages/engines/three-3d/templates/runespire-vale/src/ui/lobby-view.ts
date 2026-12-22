/**
 * Runespire Vale (圣符峡谷) — Dark-Epic Eclipse Canyon Lobby & Champion Select
 *
 * Fullscreen dark-eclipse panorama (`./assets/ui/lobby-canyon.webp`) with
 * forged-iron & antique-bronze 9-slice scroll panels (`./assets/ui/panel-frame.webp`):
 *  - All 15 Western high-fantasy champions with role filter & Random Champion
 *  - Painted portrait medallions (`portraits-0..2.webp`) & 4 painted skills (`skills-0..2.webp`)
 *  - Dual Build Path switcher (all 30 builds live-selectable)
 *  - 3 Lanes, 3 Match Pace Presets, 4 AI Difficulty tiers, Auto-Learn & Mirror toggles
 *  - Prominent gilded-crimson Start Match CTA (`data-pressmake-start="true"` & `data-pm-control="start"`)
 *  - Strict zh-CN / en bilingual live updates via `subscribeLocaleChange`
 */

import { HEROES } from "../data/heroes.ts";
import { AI_DIFFICULTIES, LANE_PATHS, PACE_PRESETS } from "../data/map-topology.ts";
import {
  getUiStrings,
  pickText,
  resolveInitialLocale,
  subscribeLocaleChange,
} from "../i18n.ts";
import { buildThemeCssVariables, RUNESPIRE_THEME } from "../theme/runespire-theme.ts";
import type {
  AiDifficultyId,
  HeroDef,
  HeroRole,
  LaneId,
  Locale,
  MatchInitOptions,
  PacePresetId,
  RunespireTheme,
} from "../types.ts";
import {
  applyAtlasStyle,
  getHeroPortraitStyle,
  getSkillDefStyle,
  LOBBY_BG_URL,
} from "./atlas-style.ts";

export interface LobbyViewCallbacks {
  readonly onStartMatch: (options: MatchInitOptions) => void;
  readonly onSelectionChange?: (options: MatchInitOptions) => void;
  readonly onUiClick?: () => void;
}

const ROLE_FILTER_ORDER: readonly (HeroRole | "all")[] = [
  "all",
  "warrior",
  "assassin",
  "mage",
  "marksman",
  "tank",
  "support",
];

export class LobbyView {
  private shellEl: HTMLElement | null = null;
  private locale: Locale = resolveInitialLocale();
  private unsubscribeLocale: (() => void) | null = null;
  private callbacks: LobbyViewCallbacks | null = null;

  private roleFilter: HeroRole | "all" = "all";
  private selectedHeroId: string = HEROES[0]!.id;
  private selectedLane: LaneId = 1; // Mid lane default
  private selectedBuildIndex: 0 | 1 = 0;
  private selectedPaceId: PacePresetId = "blitz";
  private selectedDifficultyId: AiDifficultyId = "novice";
  private autoLearn = false;
  private mirrorMatch = false;
  private visible = true;

  constructor(callbacks?: LobbyViewCallbacks) {
    this.callbacks = callbacks ?? null;
  }

  public setCallbacks(callbacks: LobbyViewCallbacks): void {
    this.callbacks = callbacks;
  }

  public mount(
    rootEl: HTMLElement,
    theme: RunespireTheme = RUNESPIRE_THEME,
    locale?: Locale,
  ): void {
    this.dispose();
    this.locale = locale ?? resolveInitialLocale();

    const vars = buildThemeCssVariables(theme);
    for (const [k, v] of Object.entries(vars)) {
      rootEl.style.setProperty(k, v);
    }

    const shell = document.createElement("section");
    shell.className = "rs-lobby";
    shell.style.backgroundImage = `linear-gradient(180deg, rgba(11, 13, 18, 0.56) 0%, rgba(12, 15, 22, 0.72) 55%, rgba(10, 12, 17, 0.88) 100%), url("${LOBBY_BG_URL}")`;
    this.shellEl = shell;
    rootEl.appendChild(shell);

    this.applyDocumentLocale();
    this.render();

    this.unsubscribeLocale = subscribeLocaleChange((nextLocale) => {
      this.setLocale(nextLocale);
    });
  }

  public setLocale(locale: Locale): void {
    if (this.locale === locale) return;
    this.locale = locale;
    this.applyDocumentLocale();
    this.render();
  }

  public show(): void {
    this.visible = true;
    this.shellEl?.classList.remove("is-hidden");
  }

  public hide(): void {
    this.visible = false;
    this.shellEl?.classList.add("is-hidden");
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public setDifficultyId(difficultyId: AiDifficultyId): void {
    if (this.selectedDifficultyId === difficultyId) return;
    this.selectedDifficultyId = difficultyId;
    if (this.shellEl) {
      this.render();
    }
  }

  public getMatchOptions(): MatchInitOptions {
    return {
      playerHeroId: this.selectedHeroId,
      playerLane: this.selectedLane,
      playerBuildIndex: this.selectedBuildIndex,
      paceId: this.selectedPaceId,
      difficultyId: this.selectedDifficultyId,
      seed: (Date.now() & 0x7fffffff) || 1337,
      autoPlay: false,
      autoLearn: this.autoLearn,
      mirrorMatch: this.mirrorMatch,
      locale: this.locale,
    };
  }

  public dispose(): void {
    if (this.unsubscribeLocale) {
      this.unsubscribeLocale();
      this.unsubscribeLocale = null;
    }
    if (this.shellEl && this.shellEl.parentElement) {
      this.shellEl.parentElement.removeChild(this.shellEl);
    }
    this.shellEl = null;
  }

  public destroy(): void {
    this.dispose();
  }

  private applyDocumentLocale(): void {
    if (typeof document === "undefined") return;
    const ui = getUiStrings(this.locale);
    document.documentElement.lang = this.locale;
    document.title = ui.meta.docTitle;
  }

  private getSelectedHero(): HeroDef {
    return HEROES.find((h) => h.id === this.selectedHeroId) ?? HEROES[0]!;
  }

  private notifySelection(): void {
    this.callbacks?.onUiClick?.();
    this.callbacks?.onSelectionChange?.(this.getMatchOptions());
  }

  private render(): void {
    if (!this.shellEl) return;
    const shell = this.shellEl;
    const ui = getUiStrings(this.locale);
    const hero = this.getSelectedHero();
    const filteredHeroes =
      this.roleFilter === "all"
        ? HEROES
        : HEROES.filter((h) => h.role === this.roleFilter);

    shell.innerHTML = "";
    shell.classList.toggle("is-hidden", !this.visible);

    const container = document.createElement("div");
    container.className = "rs-lobby-shell";

    // ---- Top Banner ----
    const header = document.createElement("header");
    header.className = "rs-lobby-header";

    const titleWrap = document.createElement("div");
    titleWrap.className = "rs-lobby-brand";

    const titleEl = document.createElement("h1");
    titleEl.className = "rs-lobby-title";
    titleEl.textContent = ui.meta.title;

    const subtitleEl = document.createElement("p");
    subtitleEl.className = "rs-lobby-subtitle";
    subtitleEl.textContent = ui.meta.subtitle;

    const taglineEl = document.createElement("span");
    taglineEl.className = "rs-lobby-tagline";
    taglineEl.textContent = ui.meta.tagline;

    titleWrap.append(titleEl, subtitleEl, taglineEl);
    header.appendChild(titleWrap);
    container.appendChild(header);

    // ---- Main Two-Column Forged Scroll Workspace ----
    const body = document.createElement("div");
    body.className = "rs-lobby-main";

    // LEFT: Champion Roster Scroll
    const rosterPanel = document.createElement("section");
    rosterPanel.className = "rs-panel-frame rs-lobby-roster";

    const rosterTop = document.createElement("div");
    rosterTop.className = "rs-lobby-section-head";

    const rosterHeading = document.createElement("h2");
    rosterHeading.className = "rs-section-title";
    rosterHeading.textContent = `${ui.lobby.selectHero} (${HEROES.length})`;

    const randomBtn = document.createElement("button");
    randomBtn.type = "button";
    randomBtn.className = "rs-bronze-btn rs-bronze-btn--sm";
    randomBtn.textContent = ui.lobby.randomHero;
    randomBtn.addEventListener("click", () => {
      const pool = filteredHeroes.length > 0 ? filteredHeroes : HEROES;
      const pick = pool[Math.floor(Math.random() * pool.length)] ?? HEROES[0]!;
      this.selectedHeroId = pick.id;
      this.selectedBuildIndex = 0;
      this.notifySelection();
      this.render();
    });

    rosterTop.append(rosterHeading, randomBtn);

    // Role Filter Tabs
    const roleBar = document.createElement("div");
    roleBar.className = "rs-role-tabs";
    for (const role of ROLE_FILTER_ORDER) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = `rs-chip-btn${this.roleFilter === role ? " is-active" : ""}`;
      tab.textContent = ui.roles[role];
      tab.addEventListener("click", () => {
        this.roleFilter = role;
        this.callbacks?.onUiClick?.();
        this.render();
      });
      roleBar.appendChild(tab);
    }

    // 15-Champion Grid
    const heroGrid = document.createElement("div");
    heroGrid.className = "rs-hero-grid";
    for (const candidate of filteredHeroes) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = `rs-hero-card${candidate.id === hero.id ? " is-selected" : ""}`;
      card.dataset.heroId = candidate.id;

      const portrait = document.createElement("div");
      portrait.className = "rs-hero-card-portrait";
      applyAtlasStyle(portrait, getHeroPortraitStyle(candidate));

      const rolePip = document.createElement("span");
      rolePip.className = "rs-hero-card-role";
      rolePip.textContent = ui.roles[candidate.role];

      const nameEl = document.createElement("span");
      nameEl.className = "rs-hero-card-name";
      nameEl.textContent = pickText(candidate.nameZh, candidate.nameEn, this.locale);

      const titleTag = document.createElement("span");
      titleTag.className = "rs-hero-card-title";
      titleTag.textContent = pickText(candidate.titleZh, candidate.titleEn, this.locale);

      card.append(portrait, rolePip, nameEl, titleTag);
      card.addEventListener("click", () => {
        if (this.selectedHeroId !== candidate.id) {
          this.selectedHeroId = candidate.id;
          this.selectedBuildIndex = 0;
          this.notifySelection();
          this.render();
        }
      });
      heroGrid.appendChild(card);
    }

    rosterPanel.append(rosterTop, roleBar, heroGrid);

    // RIGHT: Selected Champion Detail & Match Setup Scroll
    const detailPanel = document.createElement("section");
    detailPanel.className = "rs-panel-frame rs-lobby-detail";

    // Hero Identity Row
    const heroHead = document.createElement("div");
    heroHead.className = "rs-detail-hero-head";

    const bigPortrait = document.createElement("div");
    bigPortrait.className = "rs-detail-portrait";
    applyAtlasStyle(bigPortrait, getHeroPortraitStyle(hero));

    const heroMeta = document.createElement("div");
    heroMeta.className = "rs-detail-meta";

    const heroNameRow = document.createElement("div");
    heroNameRow.className = "rs-detail-name-row";

    const hName = document.createElement("h2");
    hName.className = "rs-detail-name";
    hName.textContent = pickText(hero.nameZh, hero.nameEn, this.locale);

    const hTitle = document.createElement("span");
    hTitle.className = "rs-detail-title";
    hTitle.textContent = pickText(hero.titleZh, hero.titleEn, this.locale);

    const hTag = document.createElement("span");
    hTag.className = "rs-detail-role-tag";
    hTag.textContent = pickText(hero.roleTagZh, hero.roleTagEn, this.locale);

    heroNameRow.append(hName, hTitle, hTag);

    const motto = document.createElement("p");
    motto.className = "rs-detail-motto";
    motto.textContent = pickText(hero.mottoZh, hero.mottoEn, this.locale);

    // Compact 6-Stat Strip
    const statsStrip = document.createElement("div");
    statsStrip.className = "rs-detail-stats";
    const statItems: readonly [string, string][] = [
      [ui.lobby.statHp, String(hero.stats.hp)],
      [ui.lobby.statMp, String(hero.stats.mp)],
      [ui.lobby.statAttack, String(hero.stats.damage)],
      [ui.lobby.statArmor, String(hero.stats.armor)],
      [ui.lobby.statRange, hero.stats.attackRange > 4 ? ui.lobby.rangedTag : ui.lobby.meleeTag],
      [ui.lobby.statSpeed, hero.stats.moveSpeed.toFixed(1)],
    ];
    for (const [label, val] of statItems) {
      const chip = document.createElement("div");
      chip.className = "rs-stat-pill";
      const lEl = document.createElement("span");
      lEl.className = "rs-stat-pill-label";
      lEl.textContent = label;
      const vEl = document.createElement("strong");
      vEl.className = "rs-stat-pill-val";
      vEl.textContent = val;
      chip.append(lEl, vEl);
      statsStrip.appendChild(chip);
    }

    heroMeta.append(heroNameRow, motto, statsStrip);
    heroHead.append(bigPortrait, heroMeta);

    // 4 Painted Abilities Overview
    const skillsHeading = document.createElement("h3");
    skillsHeading.className = "rs-subsection-title";
    skillsHeading.textContent = ui.lobby.heroSkills;

    const skillsGrid = document.createElement("div");
    skillsGrid.className = "rs-lobby-skills";
    for (const skill of hero.skills) {
      const sCard = document.createElement("div");
      sCard.className = `rs-lobby-skill-item${skill.isUltimate ? " is-ult" : ""}`;

      const sIconWrap = document.createElement("div");
      sIconWrap.className = "rs-lobby-skill-icon-wrap";
      const sIcon = document.createElement("div");
      sIcon.className = "rs-lobby-skill-icon";
      applyAtlasStyle(sIcon, getSkillDefStyle(skill));
      const sKey = document.createElement("span");
      sKey.className = "rs-lobby-skill-key";
      sKey.textContent = skill.keyLabel;
      sIconWrap.append(sIcon, sKey);

      const sBody = document.createElement("div");
      sBody.className = "rs-lobby-skill-body";
      const sName = document.createElement("div");
      sName.className = "rs-lobby-skill-name";
      sName.textContent = pickText(skill.nameZh, skill.nameEn, this.locale);

      const sMeta = document.createElement("span");
      sMeta.className = "rs-lobby-skill-meta";
      sMeta.textContent = skill.isPassive
        ? ui.growth.passiveTag
        : `${ui.growth.cooldownLabel(skill.cooldownSec)} · ${ui.growth.manaCostLabel(skill.manaCost)}`;

      const sDesc = document.createElement("p");
      sDesc.className = "rs-lobby-skill-desc";
      sDesc.textContent = pickText(skill.descZh, skill.descEn, this.locale);

      sBody.append(sName, sMeta, sDesc);
      sCard.append(sIconWrap, sBody);
      skillsGrid.appendChild(sCard);
    }

    // 2-Choose-1 Build Specialization Switcher (all 30 builds)
    const buildHeading = document.createElement("h3");
    buildHeading.className = "rs-subsection-title";
    buildHeading.textContent = ui.lobby.heroBuilds;

    const buildRow = document.createElement("div");
    buildRow.className = "rs-build-grid";
    for (const build of hero.builds) {
      const active = this.selectedBuildIndex === build.index;
      const bBtn = document.createElement("button");
      bBtn.type = "button";
      bBtn.className = `rs-build-card${active ? " is-active" : ""}`;

      const bHead = document.createElement("div");
      bHead.className = "rs-build-head";
      const bName = document.createElement("strong");
      bName.textContent = pickText(build.nameZh, build.nameEn, this.locale);
      const bBadge = document.createElement("span");
      bBadge.className = "rs-build-badge";
      bBadge.textContent = active ? ui.growth.buildActiveBadge : `${ui.lobby.buildBadge} ${build.index + 1}`;
      bHead.append(bName, bBadge);

      const bDesc = document.createElement("p");
      bDesc.className = "rs-build-desc";
      bDesc.textContent = pickText(build.descZh, build.descEn, this.locale);

      bBtn.append(bHead, bDesc);
      bBtn.addEventListener("click", () => {
        this.selectedBuildIndex = build.index;
        this.notifySelection();
        this.render();
      });
      buildRow.appendChild(bBtn);
    }

    // Match Setup Strip: Lane, 3 Paces, 4 AI Difficulties, Toggles
    const setupGrid = document.createElement("div");
    setupGrid.className = "rs-setup-grid";

    // Lane
    const laneGroup = document.createElement("div");
    laneGroup.className = "rs-setup-group";
    const laneLbl = document.createElement("span");
    laneLbl.className = "rs-setup-label";
    laneLbl.textContent = ui.lobby.selectLane;
    const laneChips = document.createElement("div");
    laneChips.className = "rs-setup-chips";
    for (const lane of LANE_PATHS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `rs-chip-btn${this.selectedLane === lane.id ? " is-active" : ""}`;
      btn.textContent = pickText(lane.nameZh, lane.nameEn, this.locale);
      btn.addEventListener("click", () => {
        this.selectedLane = lane.id;
        this.notifySelection();
        this.render();
      });
      laneChips.appendChild(btn);
    }
    laneGroup.append(laneLbl, laneChips);

    // Match Pace (3 presets)
    const paceGroup = document.createElement("div");
    paceGroup.className = "rs-setup-group";
    const paceLbl = document.createElement("span");
    paceLbl.className = "rs-setup-label";
    paceLbl.textContent = ui.lobby.matchPace;
    const paceChips = document.createElement("div");
    paceChips.className = "rs-setup-chips";
    for (const pace of PACE_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `rs-chip-btn${this.selectedPaceId === pace.id ? " is-active" : ""}`;
      btn.textContent = `${pickText(pace.nameZh, pace.nameEn, this.locale)} · ${pickText(pace.lengthLabelZh, pace.lengthLabelEn, this.locale)}`;
      btn.addEventListener("click", () => {
        this.selectedPaceId = pace.id;
        this.notifySelection();
        this.render();
      });
      paceChips.appendChild(btn);
    }
    paceGroup.append(paceLbl, paceChips);

    // AI Difficulty (4 tiers)
    const diffGroup = document.createElement("div");
    diffGroup.className = "rs-setup-group";
    const diffLbl = document.createElement("span");
    diffLbl.className = "rs-setup-label";
    diffLbl.textContent = ui.lobby.aiDifficulty;
    const diffChips = document.createElement("div");
    diffChips.className = "rs-setup-chips";
    for (const diff of AI_DIFFICULTIES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `rs-chip-btn${this.selectedDifficultyId === diff.id ? " is-active" : ""}`;
      btn.title = pickText(diff.detailZh, diff.detailEn, this.locale);
      btn.textContent = pickText(diff.nameZh, diff.nameEn, this.locale);
      btn.addEventListener("click", () => {
        this.selectedDifficultyId = diff.id;
        this.notifySelection();
        this.render();
      });
      diffChips.appendChild(btn);
    }
    diffGroup.append(diffLbl, diffChips);

    // Quick toggles
    const toggleRow = document.createElement("div");
    toggleRow.className = "rs-setup-toggles";

    const autoLearnBtn = document.createElement("button");
    autoLearnBtn.type = "button";
    autoLearnBtn.className = `rs-chip-btn${this.autoLearn ? " is-active" : ""}`;
    autoLearnBtn.textContent = pickText(
      `${ui.lobby.autoLearn}：${this.autoLearn ? "开" : "关"}`,
      `${ui.lobby.autoLearn}: ${this.autoLearn ? "ON" : "OFF"}`,
      this.locale,
    );
    autoLearnBtn.addEventListener("click", () => {
      this.autoLearn = !this.autoLearn;
      this.notifySelection();
      this.render();
    });

    const mirrorBtn = document.createElement("button");
    mirrorBtn.type = "button";
    mirrorBtn.className = `rs-chip-btn${this.mirrorMatch ? " is-active" : ""}`;
    mirrorBtn.textContent = pickText(
      `${ui.lobby.mirrorMatch}：${this.mirrorMatch ? "开" : "关"}`,
      `${ui.lobby.mirrorMatch}: ${this.mirrorMatch ? "ON" : "OFF"}`,
      this.locale,
    );
    mirrorBtn.addEventListener("click", () => {
      this.mirrorMatch = !this.mirrorMatch;
      this.notifySelection();
      this.render();
    });

    toggleRow.append(autoLearnBtn, mirrorBtn);
    setupGrid.append(laneGroup, paceGroup, diffGroup, toggleRow);

    detailPanel.append(
      heroHead,
      skillsHeading,
      skillsGrid,
      buildHeading,
      buildRow,
      setupGrid,
    );

    body.append(rosterPanel, detailPanel);

    // ---- Sticky Footer Primary CTA (Always visible across 1280x720, 844x390, 390x844) ----
    const footer = document.createElement("footer");
    footer.className = "rs-lobby-footer";

    const summaryEl = document.createElement("div");
    summaryEl.className = "rs-lobby-selection-summary";
    const selectedBuild = hero.builds[this.selectedBuildIndex];
    const selectedLaneDef = LANE_PATHS[this.selectedLane]!;
    summaryEl.textContent = `${pickText(hero.nameZh, hero.nameEn, this.locale)} · ${pickText(selectedBuild.nameZh, selectedBuild.nameEn, this.locale)} · ${pickText(selectedLaneDef.nameZh, selectedLaneDef.nameEn, this.locale)}`;

    const startBtn = document.createElement("button");
    startBtn.id = "btn-start";
    startBtn.type = "button";
    startBtn.className = "rs-start-cta";
    startBtn.setAttribute("data-voxa-start", "true");
    startBtn.setAttribute("data-pressmake-start", "true");
    startBtn.setAttribute("data-pm-control", "start");
    startBtn.textContent = ui.lobby.startMatch;
    startBtn.addEventListener("click", () => {
      this.callbacks?.onUiClick?.();
      this.callbacks?.onStartMatch(this.getMatchOptions());
    });

    footer.append(summaryEl, startBtn);

    container.append(body, footer);
    shell.appendChild(container);
  }
}

export function createLobbyView(callbacks?: LobbyViewCallbacks): LobbyView {
  return new LobbyView(callbacks);
}
