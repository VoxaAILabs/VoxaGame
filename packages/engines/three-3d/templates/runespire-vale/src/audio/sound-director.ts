/**
 * Runespire Vale (圣符峡谷) — AAA Dark-Fantasy MOBA Sound Director
 *
 * Bridges simulation `AudioEvent`s, match lifecycle, hero/skill archetypes,
 * multi-kill & First Blood streaks, bilingual announcer callouts, seamless
 * plucked-string BGM loop, and graceful fallback to the smoothed procedural `synth.ts`.
 */

import { HEROES } from "../data/heroes.ts";
import type { AudioEvent, AudioEventKind, Locale } from "../types.ts";
import {
  createGameAudioMixer,
  type AudioBusKind,
  type AudioMixerSettings,
  type AudioStorageLike,
  type BgmTrackConfig,
  type GameAudioMixer,
  type SfxCueConfig,
  type VoiceCueConfig,
} from "./game-audio-mixer.ts";
import {
  createRunespireAudioSynth,
  type RunespireAudioSynth,
  type RunespireAudioTelemetry,
} from "./synth.ts";

export const RUNESPIRE_SFX_CATALOG: readonly SfxCueConfig[] = [
  { id: "melee-slash", url: "./assets/audio/sfx/melee-slash.mp3", volume: 0.78, pitchJitter: 0.08, cooldownMs: 65, maxConcurrent: 3, reverbSend: 0.12 },
  { id: "heavy-cleave", url: "./assets/audio/sfx/heavy-cleave.mp3", volume: 0.88, pitchJitter: 0.07, cooldownMs: 75, maxConcurrent: 3, reverbSend: 0.16 },
  { id: "bow-release", url: "./assets/audio/sfx/bow-release.mp3", volume: 0.74, pitchJitter: 0.09, cooldownMs: 65, maxConcurrent: 3, reverbSend: 0.1 },
  { id: "arrow-hit", url: "./assets/audio/sfx/arrow-hit.mp3", volume: 0.72, pitchJitter: 0.09, cooldownMs: 60, maxConcurrent: 3, reverbSend: 0.1 },
  { id: "fire-cast", url: "./assets/audio/sfx/fire-cast.mp3", volume: 0.84, pitchJitter: 0.07, cooldownMs: 75, maxConcurrent: 3, reverbSend: 0.16 },
  { id: "fire-impact", url: "./assets/audio/sfx/fire-impact.mp3", volume: 0.92, pitchJitter: 0.07, cooldownMs: 85, maxConcurrent: 3, reverbSend: 0.2 },
  { id: "frost-cast", url: "./assets/audio/sfx/frost-cast.mp3", volume: 0.82, pitchJitter: 0.07, cooldownMs: 75, maxConcurrent: 3, reverbSend: 0.22 },
  { id: "arcane-cast", url: "./assets/audio/sfx/arcane-cast.mp3", volume: 0.8, pitchJitter: 0.08, cooldownMs: 75, maxConcurrent: 3, reverbSend: 0.2 },
  { id: "lightning-strike", url: "./assets/audio/sfx/lightning-strike.mp3", volume: 0.9, pitchJitter: 0.07, cooldownMs: 80, maxConcurrent: 3, reverbSend: 0.22 },
  { id: "heal-cast", url: "./assets/audio/sfx/heal-cast.mp3", volume: 0.82, pitchJitter: 0.05, cooldownMs: 110, maxConcurrent: 2, reverbSend: 0.24 },
  { id: "shield-guard", url: "./assets/audio/sfx/shield-guard.mp3", volume: 0.84, pitchJitter: 0.06, cooldownMs: 95, maxConcurrent: 2, reverbSend: 0.18 },
  { id: "flash-blink", url: "./assets/audio/sfx/flash-blink.mp3", volume: 0.86, pitchJitter: 0.06, cooldownMs: 90, maxConcurrent: 2, reverbSend: 0.18 },
  { id: "recall-channel", url: "./assets/audio/sfx/recall-channel.mp3", volume: 0.8, pitchJitter: 0.03, cooldownMs: 250, maxConcurrent: 1, reverbSend: 0.24 },
  { id: "gold-coin", url: "./assets/audio/sfx/gold-coin.mp3", volume: 0.72, pitchJitter: 0.08, cooldownMs: 70, maxConcurrent: 3, reverbSend: 0.1 },
  { id: "shop-buy", url: "./assets/audio/sfx/shop-buy.mp3", volume: 0.84, pitchJitter: 0.04, cooldownMs: 90, maxConcurrent: 2, reverbSend: 0.12 },
  { id: "level-up", url: "./assets/audio/sfx/level-up.mp3", volume: 0.94, pitchJitter: 0.02, cooldownMs: 300, maxConcurrent: 1, reverbSend: 0.26 },
  { id: "tower-fire", url: "./assets/audio/sfx/tower-fire.mp3", volume: 0.76, pitchJitter: 0.06, cooldownMs: 140, maxConcurrent: 2, reverbSend: 0.2 },
  { id: "tower-destroy", url: "./assets/audio/sfx/tower-destroy.mp3", volume: 1.0, pitchJitter: 0.04, cooldownMs: 350, maxConcurrent: 1, reverbSend: 0.28, duckBgmSec: 1.8 },
  { id: "dragon-roar", url: "./assets/audio/sfx/dragon-roar.mp3", volume: 1.0, pitchJitter: 0.03, cooldownMs: 500, maxConcurrent: 1, reverbSend: 0.3, duckBgmSec: 2.2 },
  { id: "rune-pickup", url: "./assets/audio/sfx/rune-pickup.mp3", volume: 0.86, pitchJitter: 0.05, cooldownMs: 160, maxConcurrent: 2, reverbSend: 0.22 },
  { id: "kill-stinger", url: "./assets/audio/sfx/kill-stinger.mp3", volume: 0.92, pitchJitter: 0.03, cooldownMs: 260, maxConcurrent: 2, reverbSend: 0.24, duckBgmSec: 1.0 },
  { id: "victory-fanfare", url: "./assets/audio/sfx/victory-fanfare.mp3", volume: 1.0, pitchJitter: 0, cooldownMs: 800, maxConcurrent: 1, reverbSend: 0.28, duckBgmSec: 3.6 },
  { id: "defeat-dirge", url: "./assets/audio/sfx/defeat-dirge.mp3", volume: 0.98, pitchJitter: 0, cooldownMs: 800, maxConcurrent: 1, reverbSend: 0.28, duckBgmSec: 3.4 },
  { id: "ui-click", url: "./assets/audio/sfx/ui-click.mp3", volume: 0.62, pitchJitter: 0.04, cooldownMs: 40, maxConcurrent: 2, reverbSend: 0.04 },
];

export const RUNESPIRE_BGM_CATALOG: readonly BgmTrackConfig[] = [
  {
    id: "arena-loop",
    url: "./assets/audio/bgm/arena-loop.mp3",
    volume: 0.82,
    loop: true,
    fadeInSec: 1.4,
    fadeOutSec: 0.6,
  },
];

function voiceEntry(
  id: string,
  priority: number,
  options?: { readonly clearQueue?: boolean; readonly expiresMs?: number; readonly volume?: number },
): VoiceCueConfig {
  return {
    id,
    priority,
    expiresMs: options?.expiresMs ?? 4000,
    volume: options?.volume ?? 1.0,
    ...(options?.clearQueue ? { clearQueue: true } : {}),
    urlByLocale: {
      "zh-CN": `./assets/audio/voice/zh/${id}.mp3`,
      en: `./assets/audio/voice/en/${id}.mp3`,
    },
  };
}

export const RUNESPIRE_VOICE_CATALOG: readonly VoiceCueConfig[] = [
  voiceEntry("victory", 100, { clearQueue: true, expiresMs: 6000, volume: 1.08 }),
  voiceEntry("defeat", 100, { clearQueue: true, expiresMs: 6000, volume: 1.05 }),
  voiceEntry("penta-kill", 92, { expiresMs: 4500, volume: 1.08 }),
  voiceEntry("quadra-kill", 88, { expiresMs: 4200, volume: 1.06 }),
  voiceEntry("triple-kill", 84, { expiresMs: 4000, volume: 1.04 }),
  voiceEntry("double-kill", 80, { expiresMs: 4000, volume: 1.02 }),
  voiceEntry("first-blood", 86, { expiresMs: 4200, volume: 1.06 }),
  voiceEntry("dragon-awake", 82, { expiresMs: 4200, volume: 1.02 }),
  voiceEntry("dragon-slain", 85, { expiresMs: 4200, volume: 1.04 }),
  voiceEntry("enemy-tower-down", 65, { expiresMs: 4000, volume: 0.98 }),
  voiceEntry("ally-tower-down", 65, { expiresMs: 4000, volume: 0.98 }),
  voiceEntry("shutdown", 72, { expiresMs: 4000, volume: 1.02 }),
  voiceEntry("welcome", 55, { expiresMs: 5000, volume: 1.0 }),
];

export interface RunespireSoundDirector extends RunespireAudioSynth {
  readonly mixer: GameAudioMixer;
  getAudioContexts(): AudioContext[];
  suspend(): Promise<void>;
  setLocale(locale: Locale): void;
  getLocale(): Locale;
  getSettings(): AudioMixerSettings;
  setBusEnabled(bus: AudioBusKind, enabled: boolean): void;
  setBusVolume(bus: AudioBusKind, volume: number): void;
  subscribeSettings(listener: (settings: AudioMixerSettings) => void): () => void;
  onMatchStart(): void;
  onMatchEnd(playerWon: boolean): void;
  onReturnToLobby(): void;
  playUiClick(): boolean;
  enqueueAnnouncer(voiceId: string): boolean;
  preloadCore(): Promise<number>;
}

const SFX_TO_SYNTH_FALLBACK: Readonly<Record<string, AudioEventKind>> = {
  "melee-slash": "attack_melee",
  "heavy-cleave": "crit",
  "bow-release": "attack_ranged",
  "arrow-hit": "hit",
  "fire-cast": "skill_cast",
  "fire-impact": "ult_cast",
  "frost-cast": "skill_cast",
  "arcane-cast": "skill_cast",
  "lightning-strike": "ult_cast",
  "heal-cast": "heal",
  "shield-guard": "item_use",
  "flash-blink": "skill_cast",
  "recall-channel": "recall",
  "gold-coin": "buy_item",
  "shop-buy": "buy_item",
  "level-up": "level_up",
  "tower-fire": "attack_ranged",
  "tower-destroy": "tower_fall",
  "dragon-roar": "boss_awaken",
  "rune-pickup": "rune_pickup",
  "kill-stinger": "kill",
  "victory-fanfare": "victory",
  "defeat-dirge": "defeat",
  "ui-click": "ui_click",
};

/**
 * Maps a hero index + skill slot to its most authentic acoustic Foley cue.
 */
export function resolveHeroSkillSfx(heroIndex: number | null | undefined, slotIndex: number | undefined): string {
  const hero = typeof heroIndex === "number" ? HEROES[((heroIndex % HEROES.length) + HEROES.length) % HEROES.length] : undefined;
  const skill = hero && typeof slotIndex === "number" ? hero.skills[slotIndex] : undefined;
  const effectKey = skill?.effectKey ?? "";

  if (effectKey.includes("frost") || effectKey.includes("blizzard")) return "frost-cast";
  if (effectKey.includes("lightning") || effectKey.includes("zap") || effectKey.includes("beam")) return "lightning-strike";
  if (effectKey.includes("heal") || effectKey.includes("sanctuary") || effectKey.includes("cleanse")) return "heal-cast";
  if (effectKey.includes("shield") || effectKey.includes("parry") || effectKey.includes("bark")) return "shield-guard";
  if (effectKey.includes("blink") || effectKey.includes("dash") || effectKey.includes("anchor") || effectKey.includes("mark")) return "flash-blink";
  if (effectKey.includes("magma") || effectKey.includes("bomb") || effectKey.includes("artillery") || effectKey.includes("solar")) {
    return slotIndex === 3 ? "fire-impact" : "fire-cast";
  }
  if (effectKey.includes("arrow") || effectKey.includes("chakram")) return "bow-release";
  if (effectKey.includes("slam") || effectKey.includes("seismic") || effectKey.includes("lance") || effectKey.includes("shockwave")) {
    return "heavy-cleave";
  }
  if (effectKey.includes("turret")) return "tower-fire";

  // Role-based fallback
  switch (hero?.role) {
    case "mage":
      return slotIndex === 3 ? "fire-impact" : "arcane-cast";
    case "marksman":
      return "bow-release";
    case "tank":
    case "warrior":
      return "heavy-cleave";
    case "assassin":
      return slotIndex === 3 ? "flash-blink" : "melee-slash";
    case "support":
      return slotIndex === 3 ? "heal-cast" : "arcane-cast";
    default:
      return slotIndex === 3 ? "fire-impact" : "arcane-cast";
  }
}

export function resolveBasicAttackSfx(ev: AudioEvent): string {
  if (ev.sourceKind === "tower" || ev.sourceKind === "core" || ev.sourceKind === "turret") {
    return "tower-fire";
  }
  const hero =
    typeof ev.heroIndex === "number"
      ? HEROES[((ev.heroIndex % HEROES.length) + HEROES.length) % HEROES.length]
      : undefined;
  if (hero) {
    const weapon = hero.visual.rig.weapon;
    if (weapon === "elven_longbow" || weapon === "sun_glaives") return "bow-release";
    if (weapon === "rune_handcannon") return "fire-cast";
    if (weapon === "frost_staff") return "frost-cast";
    if (weapon === "storm_scepter") return "lightning-strike";
    if (weapon === "tide_trident_orb" || weapon === "astral_astrolabe" || weapon === "seraphic_harp") {
      return "arcane-cast";
    }
    if (
      weapon === "dragon_greataxe" ||
      weapon === "paladin_hammer_shield" ||
      weapon === "oak_root_gauntlets" ||
      weapon === "iron_colossus_fists"
    ) {
      return "heavy-cleave";
    }
    return "melee-slash";
  }
  return ev.kind === "attack_ranged" ? "bow-release" : "melee-slash";
}

export function resolveHitSfx(ev: AudioEvent): string {
  if ((ev.absorbed ?? 0) > 0) return "shield-guard";
  if (ev.isCrit || (ev.amount ?? 0) >= 180) return "heavy-cleave";
  // These projectiles have no hero rig. Their release already played at
  // attack time, so use a dry impact instead of the melee swing fallback.
  if (ev.sourceKind === "ranged" || ev.sourceKind === "tower" || ev.sourceKind === "core" || ev.sourceKind === "turret") {
    return "arrow-hit";
  }
  const hero =
    typeof ev.heroIndex === "number"
      ? HEROES[((ev.heroIndex % HEROES.length) + HEROES.length) % HEROES.length]
      : undefined;
  if (hero && hero.stats.projectileSpeed > 0) {
    if (hero.visual.rig.weapon === "elven_longbow") return "arrow-hit";
    if (hero.visual.rig.weapon === "rune_handcannon") return "fire-impact";
    if (hero.visual.rig.weapon === "storm_scepter") return "lightning-strike";
    return "arrow-hit";
  }
  return "melee-slash";
}

export function resolveItemOrUtilitySfx(itemEffectKey: string | undefined): string {
  switch (itemEffectKey) {
    case "blink":
    case "shroud":
      return "flash-blink";
    case "heal":
    case "cleanse":
    case "bloom":
      return "heal-cast";
    case "guard":
    case "reflect":
      return "shield-guard";
    case "flame":
    case "meteor":
      return "fire-impact";
    case "freeze":
      return "frost-cast";
    case "shock":
      return "lightning-strike";
    case "execute":
      return "heavy-cleave";
    default:
      return "arcane-cast";
  }
}

export function createRunespireSoundDirector(options?: {
  readonly locale?: Locale;
  readonly initialMuted?: boolean;
  readonly storage?: AudioStorageLike | null;
  readonly storageKey?: string | null;
  readonly autoAttachUnlock?: boolean;
  readonly audioContextFactory?: () => AudioContext | null;
  readonly fetchImpl?: typeof fetch;
}): RunespireSoundDirector {
  let locale: Locale = options?.locale ?? "en";
  const seenEventIds = new Set<number>();

  // Multi-kill & First Blood tracker per match
  let matchFirstBloodDone = false;
  const killerMultiKill = new Map<string, { count: number; lastMs: number }>();
  let matchEndedAnnounced = false;

  // Short, dry cues while a sample is unavailable.
  const fallbackSynth = createRunespireAudioSynth({
    masterVolume: 0.72,
    muted: Boolean(options?.initialMuted),
    autoAttachUnlock: false,
  });

  const mixer = createGameAudioMixer({
    sfxCatalog: RUNESPIRE_SFX_CATALOG,
    bgmCatalog: RUNESPIRE_BGM_CATALOG,
    voiceCatalog: RUNESPIRE_VOICE_CATALOG,
    initialLocale: locale,
    ...(options?.initialMuted !== undefined ? { initialSettings: { masterMuted: options.initialMuted } } : {}),
    maxConcurrentSfx: 12,
    defaultMaxDistance: 36,
    duckLevel: 0.35,
    duckAttackSec: 0.12,
    duckReleaseSec: 0.6,
    storageKey: options?.storageKey ?? "runespire_audio_settings_v1",
    ...(options?.storage !== undefined ? { storage: options.storage } : {}),
    autoAttachUnlock: options?.autoAttachUnlock ?? true,
    ...(options?.audioContextFactory ? { audioContextFactory: options.audioContextFactory } : {}),
    ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    onFallbackSfx: (cueId, opts) => {
      const payload = opts.fallbackPayload as AudioEvent | undefined;
      if (payload) {
        return fallbackSynth.playEvent(payload);
      }
      const kind = SFX_TO_SYNTH_FALLBACK[cueId] ?? "skill_cast";
      return fallbackSynth.playKind(kind, opts.volume ?? 0.85, opts.pan ?? 0);
    },
  });

  // Sync fallback mute with mixer settings
  const syncFallbackSettings = (s: AudioMixerSettings): void => {
    fallbackSynth.setMuted(s.masterMuted || !s.sfxEnabled);
    fallbackSynth.setMasterVolume(s.sfxVolume * 0.8);
  };
  syncFallbackSettings(mixer.getSettings());
  mixer.subscribeSettings(syncFallbackSettings);

  function resetMatchTracking(): void {
    seenEventIds.clear();
    fallbackSynth.resetEventHistory();
    matchFirstBloodDone = false;
    killerMultiKill.clear();
    matchEndedAnnounced = false;
  }

  function handleKillAnnouncer(ev: AudioEvent): void {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const killerKey = `${ev.killerTeam ?? "any"}:${ev.heroIndex ?? "unit"}`;

    let multiCount = ev.multiKill ?? 0;
    if (multiCount <= 0) {
      const prev = killerMultiKill.get(killerKey);
      if (prev && now - prev.lastMs <= 11_000) {
        multiCount = prev.count + 1;
      } else {
        multiCount = 1;
      }
      killerMultiKill.set(killerKey, { count: multiCount, lastMs: now });
    }

    const isFirstBlood = ev.firstBlood ?? !matchFirstBloodDone;
    if (!matchFirstBloodDone) {
      matchFirstBloodDone = true;
    }

    // Priority order: Penta/Quadra/Triple/Double > First Blood > Shutdown
    // Stagger kill announcer by 150ms so kill-stinger punches cleanly at t=0ms without compressor masking.
    const killVoiceOpts = { delayMs: 150 };
    if (multiCount >= 5) {
      mixer.enqueueVoice("penta-kill", killVoiceOpts);
    } else if (multiCount === 4) {
      mixer.enqueueVoice("quadra-kill", killVoiceOpts);
    } else if (multiCount === 3) {
      mixer.enqueueVoice("triple-kill", killVoiceOpts);
    } else if (multiCount === 2) {
      mixer.enqueueVoice("double-kill", killVoiceOpts);
    } else if (isFirstBlood) {
      mixer.enqueueVoice("first-blood", killVoiceOpts);
    } else if (ev.isShutdown || ev.kind === "shutdown") {
      mixer.enqueueVoice("shutdown", killVoiceOpts);
    }
  }

  // stepOneTick can announce the result before the renderer drains the same
  // core-death event. Guard both orders, including the voice queue interrupt.
  function announceResult(won: boolean): boolean {
    if (matchEndedAnnounced) return false;
    matchEndedAnnounced = true;
    const played = mixer.playSfx(won ? "victory-fanfare" : "defeat-dirge", { isGlobal: true, volume: 1 });
    mixer.enqueueVoice(won ? "victory" : "defeat");
    return played;
  }

  function playEvent(ev: AudioEvent): boolean {
    if (seenEventIds.has(ev.id)) return false;
    seenEventIds.add(ev.id);
    if (seenEventIds.size > 480) {
      const oldest = seenEventIds.values().next().value;
      if (oldest !== undefined) seenEventIds.delete(oldest);
    }

    const boost = ev.own ? 1.05 : ev.incoming ? 0.94 : 0.78;
    const baseOpts = {
      volume: Math.min(1.25, Math.max(0.18, ev.intensity * boost)),
      worldX: ev.x,
      worldZ: ev.z,
      fallbackPayload: ev,
    };

    // High-impact global events & announcer triggers
    if (ev.kind === "victory" || ev.kind === "defeat") {
      return announceResult(ev.kind === "victory");
    }
    if (ev.kind === "boss_awaken") {
      const ok = mixer.playSfx("dragon-roar", { isGlobal: true, volume: 1.0, fallbackPayload: ev });
      mixer.enqueueVoice("dragon-awake");
      return ok;
    }
    if (ev.kind === "boss_slain") {
      const ok = mixer.playSfx("dragon-roar", { isGlobal: true, volume: 0.95, pitch: 0.92, fallbackPayload: ev });
      mixer.playSfx("kill-stinger", { isGlobal: true, volume: 0.9 });
      mixer.enqueueVoice("dragon-slain", { delayMs: 150 });
      return ok;
    }
    if (ev.kind === "tower_fall") {
      const ok = mixer.playSfx("tower-destroy", { isGlobal: true, volume: 1.0, fallbackPayload: ev });
      if (ev.victimTeam === "azure") {
        mixer.enqueueVoice("ally-tower-down");
      } else if (ev.victimTeam === "vermilion") {
        mixer.enqueueVoice("enemy-tower-down");
      } else {
        mixer.enqueueVoice("enemy-tower-down");
      }
      return ok;
    }
    if (ev.kind === "kill" || ev.kind === "shutdown") {
      const ok = mixer.playSfx("kill-stinger", { isGlobal: true, volume: 0.96, fallbackPayload: ev });
      handleKillAnnouncer(ev);
      return ok;
    }
    if (ev.kind === "gold_coin") {
      return mixer.playSfx("gold-coin", { isGlobal: true, volume: 0.85, fallbackPayload: ev });
    }
    if (ev.kind === "buy_item") {
      return mixer.playSfx("shop-buy", { isGlobal: true, volume: 0.92, fallbackPayload: ev });
    }
    if (ev.kind === "level_up") {
      return mixer.playSfx("level-up", { isGlobal: true, volume: 0.98, fallbackPayload: ev });
    }
    if (ev.kind === "rune_pickup") {
      return mixer.playSfx("rune-pickup", { isGlobal: true, volume: 0.92, fallbackPayload: ev });
    }
    if (ev.kind === "recall") {
      return mixer.playSfx("recall-channel", { isGlobal: ev.own, ...baseOpts });
    }
    if (ev.kind === "ward_place") {
      return mixer.playSfx("rune-pickup", { isGlobal: ev.own, pitch: 1.18, ...baseOpts });
    }
    if (ev.kind === "heal") {
      return mixer.playSfx("heal-cast", { isGlobal: ev.own || ev.incoming, ...baseOpts });
    }
    if (ev.kind === "ui_click") {
      return mixer.playSfx("ui-click", { isGlobal: true, volume: 0.65, fallbackPayload: ev });
    }

    // Combat attacks, hits, skills, items & boss slams
    if (ev.rawType === "slam") {
      return mixer.playSfx("fire-impact", { ...baseOpts, volume: Math.min(1.2, baseOpts.volume * 1.1), pitch: 0.82 });
    }
    if (ev.rawType === "item" || ev.rawType === "parry" || ev.kind === "item_use") {
      const cue = ev.rawType === "parry" ? "shield-guard" : resolveItemOrUtilitySfx(ev.itemEffectKey);
      return mixer.playSfx(cue, { isGlobal: ev.own, ...baseOpts });
    }
    if (ev.rawType === "frostTrail") {
      return mixer.playSfx("frost-cast", baseOpts);
    }
    if (ev.rawType === "beam") {
      return mixer.playSfx("lightning-strike", baseOpts);
    }
    if (ev.rawType === "echo") {
      return mixer.playSfx("arcane-cast", baseOpts);
    }
    if (ev.kind === "skill_cast" || ev.kind === "ult_cast" || ev.rawType === "cast") {
      const cue = resolveHeroSkillSfx(ev.heroIndex, ev.slotIndex);
      return mixer.playSfx(cue, {
        ...baseOpts,
        isGlobal: ev.own || ev.kind === "ult_cast",
        volume: ev.kind === "ult_cast" ? Math.min(1.25, baseOpts.volume * 1.12) : baseOpts.volume,
      });
    }
    if (ev.kind === "attack_melee" || ev.kind === "attack_ranged" || ev.rawType === "attack") {
      const cue = resolveBasicAttackSfx(ev);
      return mixer.playSfx(cue, baseOpts);
    }
    if (ev.kind === "hit" || ev.kind === "crit" || ev.rawType === "hit") {
      const cue = resolveHitSfx(ev);
      return mixer.playSfx(cue, baseOpts);
    }

    return playKind(ev.kind, baseOpts.volume, 0);
  }

  function playKind(kind: AudioEventKind, intensity = 1, pan = 0): boolean {
    switch (kind) {
      case "attack_melee":
        return mixer.playSfx("melee-slash", { volume: intensity, pan });
      case "attack_ranged":
        return mixer.playSfx("bow-release", { volume: intensity, pan });
      case "hit":
        return mixer.playSfx("arrow-hit", { volume: intensity, pan });
      case "crit":
        return mixer.playSfx("heavy-cleave", { volume: intensity, pan });
      case "skill_cast":
        return mixer.playSfx("arcane-cast", { volume: intensity, pan });
      case "ult_cast":
        return mixer.playSfx("fire-impact", { isGlobal: true, volume: intensity, pan });
      case "item_use":
        return mixer.playSfx("shield-guard", { isGlobal: true, volume: intensity, pan });
      case "heal":
        return mixer.playSfx("heal-cast", { isGlobal: true, volume: intensity, pan });
      case "level_up":
        return mixer.playSfx("level-up", { isGlobal: true, volume: intensity });
      case "kill":
      case "shutdown":
        return mixer.playSfx("kill-stinger", { isGlobal: true, volume: intensity });
      case "tower_fall":
        return mixer.playSfx("tower-destroy", { isGlobal: true, volume: intensity });
      case "boss_awaken":
      case "boss_slain":
        return mixer.playSfx("dragon-roar", { isGlobal: true, volume: intensity });
      case "rune_pickup":
      case "ward_place":
        return mixer.playSfx("rune-pickup", { isGlobal: true, volume: intensity });
      case "gold_coin":
        return mixer.playSfx("gold-coin", { isGlobal: true, volume: intensity });
      case "buy_item":
        return mixer.playSfx("shop-buy", { isGlobal: true, volume: intensity });
      case "recall":
        return mixer.playSfx("recall-channel", { isGlobal: true, volume: intensity });
      case "ui_click":
        return mixer.playSfx("ui-click", { isGlobal: true, volume: intensity });
      case "victory":
        return mixer.playSfx("victory-fanfare", { isGlobal: true, volume: intensity });
      case "defeat":
        return mixer.playSfx("defeat-dirge", { isGlobal: true, volume: intensity });
    }
  }

  return {
    mixer,
    unlock(): void {
      if (mixer.getSettings().masterMuted) return;
      mixer.unlock();
    },
    getContext(): AudioContext | null {
      return mixer.getContext();
    },
    getAudioContexts(): AudioContext[] {
      const out: AudioContext[] = [];
      const mixerCtx = mixer.getContext();
      if (mixerCtx && mixerCtx.state !== "closed") out.push(mixerCtx);
      const synthCtx = fallbackSynth.getContext?.() ?? null;
      if (synthCtx && synthCtx.state !== "closed" && synthCtx !== mixerCtx) out.push(synthCtx);
      return out;
    },
    async suspend(): Promise<void> {
      await Promise.all([mixer.suspend(), fallbackSynth.suspend?.() ?? Promise.resolve()]);
    },
    setMuted(muted: boolean): void {
      mixer.setMuted(muted);
      if (muted) {
        fallbackSynth.setMuted(true);
      }
    },
    isMuted(): boolean {
      return mixer.isMuted();
    },
    setMasterVolume(volume: number): void {
      mixer.setBusVolume("sfx", volume);
    },
    setListenerPosition(x: number, z: number): void {
      mixer.setListenerPosition(x, z);
      fallbackSynth.setListenerPosition(x, z);
    },
    setLocale(nextLocale: Locale): void {
      locale = nextLocale;
      mixer.setLocale(nextLocale);
    },
    getLocale(): Locale {
      return locale;
    },
    getSettings(): AudioMixerSettings {
      return mixer.getSettings();
    },
    setBusEnabled(bus: AudioBusKind, enabled: boolean): void {
      mixer.setBusEnabled(bus, enabled);
    },
    setBusVolume(bus: AudioBusKind, volume: number): void {
      mixer.setBusVolume(bus, volume);
    },
    subscribeSettings(listener: (settings: AudioMixerSettings) => void): () => void {
      return mixer.subscribeSettings(listener);
    },
    onMatchStart(): void {
      resetMatchTracking();
      mixer.resetTelemetryCounters();
      mixer.clearVoiceQueue();
      mixer.startBgm("arena-loop");
      mixer.enqueueVoice("welcome", { countInTelemetry: false });
    },
    onMatchEnd(playerWon: boolean): void {
      announceResult(playerWon);
    },
    onReturnToLobby(): void {
      resetMatchTracking();
      mixer.clearVoiceQueue();
      mixer.stopBgm(true);
    },
    playUiClick(): boolean {
      if (mixer.getSettings().masterMuted) return false;
      mixer.unlock();
      return mixer.playSfx("ui-click", { isGlobal: true, volume: 0.65 });
    },
    enqueueAnnouncer(voiceId: string): boolean {
      return mixer.enqueueVoice(voiceId);
    },
    preloadCore(): Promise<number> {
      return mixer.preloadCore({ includeBgm: true, includeVoices: true, locale });
    },
    playEvent,
    playKind,
    consumeEvents(events: readonly AudioEvent[]): void {
      for (let i = 0; i < events.length; i++) {
        playEvent(events[i]!);
      }
    },
    getAudioTelemetry(): RunespireAudioTelemetry {
      const mt = mixer.getTelemetry();
      const ft = fallbackSynth.getAudioTelemetry();
      const peak = Math.max(mt.audioOutputPeak, ft.audioOutputPeak);
      const peakDelta = Math.max(mt.audioPeakDelta, ft.audioPeakDelta);
      return {
        audioMuted: mt.audioMuted,
        audioUnlocked: mt.audioUnlocked || ft.audioUnlocked,
        audioContextState: mt.audioContextState !== "unavailable" ? mt.audioContextState : ft.audioContextState,
        audioCueCount: mt.audioCueCount,
        audioPeakDelta: Number(peakDelta.toFixed(6)),
        audioOutputPeak: Number(peak.toFixed(6)),
      };
    },
    dispose(): void {
      mixer.dispose();
      fallbackSynth.dispose();
    },
  };
}
