import { PlayMountConfigSchema, type PlayMountConfig } from "@pressmake/cloud-contract";
import {
  acceptsPlayMessage,
  PlayChallengeSchema,
  PlayIdSchema,
  VOXA_PLAY_VERSION,
  VoxaPlayEnvelopeSchema,
  type PlayDeclarations,
  type VoxaPlayEnvelope,
  type VoxaPlayMessageType,
} from "@pressmake/protocol/play";
import type { PlayReleaseMountIdentity } from "./types.js";

export const PLAY_MOUNT_INIT_EVENT = "voxa:play:mount-init" as const;
export const PLAY_MOUNT_ACK_EVENT = "voxa:play:mount-ack" as const;
export const PLAY_MOUNT_DESTROY_EVENT = "voxa:play:mount-destroy" as const;
export const PLAY_GAME_HANDSHAKE_EVENT = "voxa:play:handshake" as const;

export interface PlayMountInitMessage {
  readonly kind: typeof PLAY_MOUNT_INIT_EVENT;
  readonly config: PlayMountConfig;
  readonly entryPath: string;
  readonly title: string;
  readonly sandboxOrigin: string;
}

export interface PlayMountAckMessage extends PlayReleaseMountIdentity {
  readonly kind: typeof PLAY_MOUNT_ACK_EVENT;
  readonly challenge: string;
  readonly status: "ready" | "error";
  readonly code?: string;
}

export interface PlayMountDestroyMessage {
  readonly kind: typeof PLAY_MOUNT_DESTROY_EVENT;
  readonly mountId: string;
  readonly generation: number;
  readonly reason: string;
}

export interface PlayGameHandshakeMessage {
  readonly kind: typeof PLAY_GAME_HANDSHAKE_EVENT;
  readonly config: PlayMountConfig;
}

export type PayloadForMessageType<T extends VoxaPlayMessageType> = Extract<
  VoxaPlayEnvelope,
  { readonly type: T }
>["payload"];

let localIdCounter = 0;

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function createPlayChallenge(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = (Date.now() + i * 37 + localIdCounter * 13) & 0xff;
    }
  }
  return PlayChallengeSchema.parse(encodeBase64Url(bytes));
}

export function createPlayId(prefix: string): string {
  localIdCounter += 1;
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "id";
  const randBytes = new Uint8Array(6);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(randBytes);
  } else {
    for (let i = 0; i < randBytes.length; i += 1) {
      randBytes[i] = (localIdCounter * 17 + i * 31) & 0xff;
    }
  }
  const suffix = Array.from(randBytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return PlayIdSchema.parse(`${cleanPrefix}_${localIdCounter}_${suffix}`);
}

export function matchesMountIdentity(
  a: PlayReleaseMountIdentity | null | undefined,
  b: PlayReleaseMountIdentity | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.releaseId === b.releaseId &&
    a.artifactDigest === b.artifactDigest &&
    a.mountId === b.mountId &&
    a.generation === b.generation
  );
}

export function createPlayMountConfig(
  identity: PlayReleaseMountIdentity,
  challenge: string = createPlayChallenge(),
): PlayMountConfig {
  return PlayMountConfigSchema.parse({
    identity,
    contractVersion: VOXA_PLAY_VERSION,
    challenge,
    muted: true,
    inputOwner: false,
  });
}

export function verifyWindowMessageOrigin(
  event: Pick<MessageEvent, "origin" | "source">,
  expectedOrigin: string,
  expectedSource: MessageEventSource | null | undefined,
): boolean {
  if (!expectedOrigin || expectedOrigin === "null" || expectedOrigin === "*") return false;
  if (!expectedSource) return false;
  return event.origin === expectedOrigin && event.source === expectedSource;
}

export function isPlayMountInitMessage(value: unknown): value is PlayMountInitMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec.kind !== PLAY_MOUNT_INIT_EVENT) return false;
  if (typeof rec.entryPath !== "string" || rec.entryPath.length === 0) return false;
  if (typeof rec.title !== "string" || rec.title.length === 0) return false;
  if (typeof rec.sandboxOrigin !== "string" || !rec.sandboxOrigin.startsWith("http")) return false;
  return PlayMountConfigSchema.safeParse(rec.config).success;
}

export function isPlayMountAckMessage(value: unknown): value is PlayMountAckMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  if (rec.kind !== PLAY_MOUNT_ACK_EVENT) return false;
  if (typeof rec.releaseId !== "string" || typeof rec.artifactDigest !== "string") return false;
  if (typeof rec.mountId !== "string" || typeof rec.generation !== "number") return false;
  if (typeof rec.challenge !== "string") return false;
  return rec.status === "ready" || rec.status === "error";
}

export function isPlayMountDestroyMessage(value: unknown): value is PlayMountDestroyMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.kind === PLAY_MOUNT_DESTROY_EVENT &&
    typeof rec.mountId === "string" &&
    typeof rec.generation === "number" &&
    typeof rec.reason === "string"
  );
}

export class PlayEnvelopeSession {
  readonly identity: PlayReleaseMountIdentity;
  readonly challenge: string;
  private outboundSeq = 0;
  private lastInboundSeq = 0;
  private handshakeCompleted = false;
  private declarations: PlayDeclarations | null = null;

  constructor(identity: PlayReleaseMountIdentity, challenge: string) {
    this.identity = identity;
    this.challenge = PlayChallengeSchema.parse(challenge);
  }

  get currentOutboundSeq(): number {
    return this.outboundSeq;
  }

  get currentInboundSeq(): number {
    return this.lastInboundSeq;
  }

  get isHandshakeCompleted(): boolean {
    return this.handshakeCompleted;
  }

  get currentDeclarations(): PlayDeclarations | null {
    return this.declarations;
  }

  createOutbound<T extends VoxaPlayMessageType>(
    type: T,
    payload: PayloadForMessageType<T>,
    requestId: string = createPlayId(type.toLowerCase()),
  ): VoxaPlayEnvelope {
    this.outboundSeq += 1;
    return VoxaPlayEnvelopeSchema.parse({
      version: VOXA_PLAY_VERSION,
      releaseId: this.identity.releaseId,
      artifactDigest: this.identity.artifactDigest,
      mountId: this.identity.mountId,
      generation: this.identity.generation,
      seq: this.outboundSeq,
      requestId,
      type,
      payload,
    });
  }

  acceptInbound(raw: unknown): VoxaPlayEnvelope | null {
    if (!acceptsPlayMessage(raw, this.identity, this.lastInboundSeq)) {
      return null;
    }
    const parsed = VoxaPlayEnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      return null;
    }
    const envelope = parsed.data;
    if (envelope.type === "HELLO") {
      if (envelope.payload.challenge !== this.challenge) {
        return null;
      }
      this.declarations = envelope.payload.declarations;
      this.handshakeCompleted = true;
    } else if (envelope.type === "READY") {
      if (envelope.payload.challenge !== this.challenge) {
        return null;
      }
      this.handshakeCompleted = true;
    }
    this.lastInboundSeq = envelope.seq;
    return envelope;
  }
}
