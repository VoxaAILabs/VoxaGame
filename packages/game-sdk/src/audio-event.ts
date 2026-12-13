import type { AudioDirector } from "./audio-director.js";

interface EventSlot {
  readonly kind: string;
  readonly adoptedHash: string;
  readonly adoptedPath: string;
  readonly audioEvent?: {
    readonly cue: string;
    readonly bus: string;
    readonly encoding: string;
    readonly defaultHash: string;
  } | undefined;
}

/** Bind a manifest replacement separately from the original variation pool.
 * Call unlock in the gesture that unlocks the engine. A first cue arriving
 * during decode waits for that clip instead of mixing it with a default.
 */
export function bindAudioEvent(director: AudioDirector, slots: readonly EventSlot[], cue: string) {
  const slot = slots.find(s => s.kind === "audio" && s.audioEvent?.cue === cue);
  const spec = slot?.audioEvent;
  if (!slot || !spec || spec.encoding !== "pcm16-wav" || slot.adoptedHash === spec.defaultHash ||
      !/^[\da-f]{64}$/i.test(slot.adoptedHash) || !/^assets\/(?:[\w@.-]+\/)*[\w@.-]+\.wav$/i.test(slot.adoptedPath) ||
      slot.adoptedPath.split("/").some(part => part === "." || part === "..")) return null;
  const bus = spec.bus;
  if (bus !== "sfx" && bus !== "ui") return null;
  const key = "event:" + cue + ":" + slot.adoptedHash;
  let ready: Promise<boolean> | undefined;
  let generation = 0;
  return {
    unlock() {
      const unlocked = director.unlock();
      ready ??= director.loadUrl(key, "./" + slot.adoptedPath, { bus, pitchJitter: 0, expectedSha256: slot.adoptedHash });
      return unlocked;
    },
    cancelPending() { generation++; },
    play(fallback: () => void) {
      const active = director.effectEpoch;
      // Only a cue triggered after this gesture may wait for its resume.
      // A cue from before suspension must never attach to a later gesture.
      const resume = active === null ? director.pendingEffectUnlock : null;
      const epoch = resume?.epoch ?? active;
      if (epoch === null || !ready) return;
      const current = generation;
      const play = () => {
        if (generation !== current || director.effectEpoch !== epoch) return;
        if (director.has(key)) director.play(key, { bus });
        else fallback();
      };
      if (resume) void Promise.all([resume.ready, ready]).then(([ok]) => { if (ok) play(); });
      else if (director.has(key)) play();
      else void ready.then(play);
    },
    provenance: () => director.getAudioProvenanceSnapshot().cues[key],
  };
}
