import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DEPLOY_CREDENTIAL_PROVIDER_IDS } from "@pressmake/protocol";

const WINDOWS_RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

async function atomicRenameFile(src: string, dst: string): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 6 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rename(src, dst);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (
        process.platform === "win32" &&
        code &&
        WINDOWS_RETRYABLE_RENAME_CODES.has(code) &&
        attempt < maxAttempts
      ) {
        await new Promise((r) => setTimeout(r, 25 * attempt));
        continue;
      }
      throw err;
    }
  }
}

export interface SecretCipherBackend {
  isAvailable(): Promise<boolean> | boolean;
  encryptString(plaintext: string): Promise<Buffer>;
  decryptString(ciphertext: Buffer): Promise<string>;
}

export class SecretDecryptionError extends Error {
  readonly code = "SECRET_DECRYPTION_FAILED" as const;
  readonly providerId: string;

  constructor(providerId: string) {
    super(
      `Saved API key for "${providerId}" can no longer be decrypted by the OS Keychain/DPAPI (for example after an app rename, signing change, or OS restore). Please re-enter and save it in Settings.`,
    );
    this.name = "SecretDecryptionError";
    this.providerId = providerId;
  }
}

/**
 * Narrow async credential store boundary.
 * Settings UI ONLY reads `listConfiguredProviders()` / `listUnreadableProviders()` (never raw API keys);
 * raw secrets are passed strictly in-memory to the chosen Provider client.
 */
export interface SecretStore {
  isEncryptionAvailable(): Promise<boolean> | boolean;
  setSecret(providerId: string, secret: string): Promise<void>;
  getSecret(providerId: string): Promise<string | null>;
  deleteSecret(providerId: string): Promise<void>;
  listConfiguredProviders(): Promise<string[]>;
  /**
   * Optional: returns sorted provider IDs whose encrypted ciphertext exists on disk
   * but cannot currently be decrypted by the OS Keychain / DPAPI backend.
   * Never returns raw secret values.
   */
  listUnreadableProviders?(): Promise<string[]>;
}

const VALID_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function isValidCredentialId(id: string): boolean {
  return VALID_PROVIDER_ID_RE.test(id) || DEPLOY_CREDENTIAL_PROVIDER_IDS.some((provider) => id === `deploy:${provider}`);
}

function assertValidProviderId(providerId: string): string {
  const trimmed = providerId.trim().toLowerCase();
  if (!isValidCredentialId(trimmed)) {
    throw new Error(`Invalid credential providerId: ${JSON.stringify(providerId)}`);
  }
  return trimmed;
}

export class InMemorySecretStore implements SecretStore {
  private readonly secrets = new Map<string, string>();

  isEncryptionAvailable(): boolean {
    return true;
  }

  async setSecret(providerId: string, secret: string): Promise<void> {
    const id = assertValidProviderId(providerId);
    if (!secret || secret.trim().length === 0) {
      throw new Error("Secret value must be non-empty");
    }
    this.secrets.set(id, secret);
  }

  async getSecret(providerId: string): Promise<string | null> {
    return this.secrets.get(assertValidProviderId(providerId)) ?? null;
  }

  async deleteSecret(providerId: string): Promise<void> {
    this.secrets.delete(assertValidProviderId(providerId));
  }

  async listConfiguredProviders(): Promise<string[]> {
    return [...this.secrets.keys()].sort();
  }

  async listUnreadableProviders(): Promise<string[]> {
    return [];
  }
}

interface EncryptedSecretsEnvelope {
  schemaVersion: 1;
  entries: Record<string, string>; // providerId -> base64(ciphertext)
}

/**
 * Encrypted at-rest secret store backed by OS encryption (`electron.safeStorage` ->
 * macOS Keychain / Windows DPAPI). Stores ciphertext strictly inside the app's userData
 * directory — NEVER inside any game project directory!
 */
export class EncryptedFileSecretStore implements SecretStore {
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly secretsFilePath: string,
    private readonly backend: SecretCipherBackend,
  ) {}

  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeChain;
    let release!: () => void;
    this.writeChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  isEncryptionAvailable(): Promise<boolean> | boolean {
    return this.backend.isAvailable();
  }

  private async readEnvelope(): Promise<EncryptedSecretsEnvelope> {
    try {
      const raw = await readFile(this.secretsFilePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<EncryptedSecretsEnvelope>;
      if (parsed.schemaVersion !== 1 || !parsed.entries || typeof parsed.entries !== "object") {
        return { schemaVersion: 1, entries: {} };
      }
      const clean: Record<string, string> = Object.create(null);
      for (const [k, v] of Object.entries(parsed.entries)) {
        if (isValidCredentialId(k) && typeof v === "string") {
          clean[k] = v;
        }
      }
      return { schemaVersion: 1, entries: clean };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { schemaVersion: 1, entries: {} };
      }
      throw err;
    }
  }

  private async writeEnvelope(env: EncryptedSecretsEnvelope): Promise<void> {
    const dir = path.dirname(this.secretsFilePath);
    await mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.secrets-${randomUUID()}.tmp`);
    try {
      const fh = await open(tmp, "w", 0o600);
      try {
        await fh.writeFile(`${JSON.stringify(env, null, 2)}\n`, "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      await atomicRenameFile(tmp, this.secretsFilePath);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async setSecret(providerId: string, secret: string): Promise<void> {
    return this.withWriteLock(async () => {
      if (!(await this.backend.isAvailable())) {
        throw new Error("OS secret encryption (Keychain/DPAPI) is unavailable on this session");
      }
      const id = assertValidProviderId(providerId);
      if (!secret || secret.trim().length === 0) {
        throw new Error("Secret value must be non-empty");
      }
      const cipher = await this.backend.encryptString(secret);
      const env = await this.readEnvelope();
      env.entries[id] = cipher.toString("base64");
      await this.writeEnvelope(env);
    });
  }

  async getSecret(providerId: string): Promise<string | null> {
    await this.writeChain.catch(() => {});
    if (!(await this.backend.isAvailable())) return null;
    const id = assertValidProviderId(providerId);
    const env = await this.readEnvelope();
    const b64 = env.entries[id];
    if (!b64) return null;
    try {
      const plaintext = await this.backend.decryptString(Buffer.from(b64, "base64"));
      if (typeof plaintext !== "string" || plaintext.trim().length === 0) {
        throw new SecretDecryptionError(id);
      }
      return plaintext;
    } catch (err) {
      if (err instanceof SecretDecryptionError) throw err;
      throw new SecretDecryptionError(id);
    }
  }

  async deleteSecret(providerId: string): Promise<void> {
    return this.withWriteLock(async () => {
      const id = assertValidProviderId(providerId);
      const env = await this.readEnvelope();
      if (id in env.entries) {
        delete env.entries[id];
        await this.writeEnvelope(env);
      }
    });
  }

  private async inspectStoredEntries(): Promise<{ configured: string[]; unreadable: string[] }> {
    await this.writeChain.catch(() => {});
    const env = await this.readEnvelope();
    const ids = Object.keys(env.entries).sort();
    if (ids.length === 0) {
      return { configured: [], unreadable: [] };
    }
    let available = false;
    try {
      available = Boolean(await this.backend.isAvailable());
    } catch {
      available = false;
    }
    if (!available) {
      return { configured: [], unreadable: ids };
    }
    const configured: string[] = [];
    const unreadable: string[] = [];
    for (const id of ids) {
      const b64 = env.entries[id];
      if (!b64) {
        unreadable.push(id);
        continue;
      }
      try {
        // Verify decryptability only; never return or retain raw plaintext.
        const plaintext = await this.backend.decryptString(Buffer.from(b64, "base64"));
        if (typeof plaintext === "string" && plaintext.trim().length > 0) {
          configured.push(id);
        } else {
          unreadable.push(id);
        }
      } catch {
        unreadable.push(id);
      }
    }
    return { configured, unreadable };
  }

  async listConfiguredProviders(): Promise<string[]> {
    return (await this.inspectStoredEntries()).configured;
  }

  async listUnreadableProviders(): Promise<string[]> {
    return (await this.inspectStoredEntries()).unreadable;
  }
}
