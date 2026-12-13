import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EncryptedFileSecretStore,
  InMemorySecretStore,
  SecretDecryptionError,
  type SecretCipherBackend,
} from "./credentials.js";

function createVersionedCipher(activePrefix: string): SecretCipherBackend {
  return {
    isAvailable: () => true,
    encryptString: async (plaintext) =>
      Buffer.from(`${activePrefix}:${Buffer.from(plaintext, "utf8").toString("base64")}`, "utf8"),
    decryptString: async (ciphertext) => {
      const raw = ciphertext.toString("utf8");
      if (!raw.startsWith(`${activePrefix}:`)) {
        throw new Error(
          `Error while decrypting the ciphertext provided to safeStorage.decryptString (wrong prefix for ${raw})`,
        );
      }
      return Buffer.from(raw.slice(activePrefix.length + 1), "base64").toString("utf8");
    },
  };
}

describe("EncryptedFileSecretStore decryptability and recovery", () => {
  let tmpDir: string;
  let secretsPath: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "pm-credentials-test-"));
    secretsPath = path.join(tmpDir, "credentials.enc.json");
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("excludes undecryptable entries from listConfiguredProviders, reports them as unreadable, and recovers cleanly on overwrite", async () => {
    // 1. Simulate secrets originally encrypted under an older Keychain service (e.g. "Press Make Safe Storage").
    const oldStore = new EncryptedFileSecretStore(secretsPath, createVersionedCipher("OLD_KEYCHAIN"));
    await oldStore.setSecret("openai", "sk-old-openai-secret-canary-12345");
    await oldStore.setSecret("voxa3d", "voxa-old-secret-canary-67890");

    // 2. Reopen the same credentials file under the new Keychain service ("VoxaGame Safe Storage"),
    //    and save one fresh provider ("google").
    const newStore = new EncryptedFileSecretStore(secretsPath, createVersionedCipher("NEW_KEYCHAIN"));
    await newStore.setSecret("google", "AIza-new-google-secret-canary-abcde");

    // listConfiguredProviders() must ONLY return genuinely decryptable providers (never crash, never return secrets).
    const configured = await newStore.listConfiguredProviders();
    expect(configured).toEqual(["google"]);
    expect(JSON.stringify(configured)).not.toContain("AIza-new-google-secret-canary-abcde");

    // listUnreadableProviders() accurately reports entries whose ciphertext failed decryption.
    await expect(newStore.listUnreadableProviders()).resolves.toEqual(["openai", "voxa3d"]);

    // Healthy provider still decrypts normally.
    await expect(newStore.getSecret("google")).resolves.toBe("AIza-new-google-secret-canary-abcde");

    // Unreadable provider throws a friendly, actionable SecretDecryptionError without leaking raw Electron errors or ciphertext.
    let caught: unknown;
    try {
      await newStore.getSecret("openai");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SecretDecryptionError);
    const errMsg = (caught as Error).message;
    expect(errMsg).toContain("openai");
    expect(errMsg).toContain("Keychain");
    expect(errMsg).toContain("Settings");
    expect(errMsg).not.toContain("safeStorage.decryptString");
    expect(errMsg).not.toContain("OLD_KEYCHAIN");
    expect(errMsg).not.toContain("sk-old-openai-secret-canary-12345");

    // Overwriting an unreadable provider succeeds without needing to decrypt any other unreadable entry.
    await newStore.setSecret("openai", "sk-fresh-openai-key-99999");
    await expect(newStore.listConfiguredProviders()).resolves.toEqual(["google", "openai"]);
    await expect(newStore.listUnreadableProviders()).resolves.toEqual(["voxa3d"]);
    await expect(newStore.getSecret("openai")).resolves.toBe("sk-fresh-openai-key-99999");

    // Deleting the remaining unreadable entry cleans it out cleanly.
    await newStore.deleteSecret("voxa3d");
    await expect(newStore.listConfiguredProviders()).resolves.toEqual(["google", "openai"]);
    await expect(newStore.listUnreadableProviders()).resolves.toEqual([]);
    await expect(newStore.getSecret("voxa3d")).resolves.toBeNull();

    // Disk file never contains plaintext secrets.
    const onDisk = await readFile(secretsPath, "utf8");
    expect(onDisk).not.toContain("sk-fresh-openai-key-99999");
    expect(onDisk).not.toContain("AIza-new-google-secret-canary-abcde");
  });

  it("treats all on-disk entries as unreadable when OS encryption backend is unavailable", async () => {
    const writableStore = new EncryptedFileSecretStore(secretsPath, createVersionedCipher("KEY"));
    await writableStore.setSecret("anthropic", "sk-ant-canary-111");

    const unavailableBackend: SecretCipherBackend = {
      isAvailable: () => false,
      encryptString: async () => {
        throw new Error("unavailable");
      },
      decryptString: async () => {
        throw new Error("unavailable");
      },
    };
    const lockedStore = new EncryptedFileSecretStore(secretsPath, unavailableBackend);
    await expect(lockedStore.listConfiguredProviders()).resolves.toEqual([]);
    await expect(lockedStore.listUnreadableProviders()).resolves.toEqual(["anthropic"]);
    await expect(lockedStore.getSecret("anthropic")).resolves.toBeNull();
  });

  it("treats decrypted blank strings as unreadable and supports InMemorySecretStore.listUnreadableProviders", async () => {
    const blankCipher: SecretCipherBackend = {
      isAvailable: () => true,
      encryptString: async (p) => Buffer.from(p, "utf8"),
      decryptString: async () => "   ",
    };
    const store = new EncryptedFileSecretStore(secretsPath, blankCipher);
    await store.setSecret("deepseek", "sk-valid-input");
    await expect(store.listConfiguredProviders()).resolves.toEqual([]);
    await expect(store.listUnreadableProviders()).resolves.toEqual(["deepseek"]);
    await expect(store.getSecret("deepseek")).rejects.toBeInstanceOf(SecretDecryptionError);

    const mem = new InMemorySecretStore();
    await mem.setSecret("openai", "sk-mem");
    await expect(mem.listConfiguredProviders()).resolves.toEqual(["openai"]);
    await expect(mem.listUnreadableProviders()).resolves.toEqual([]);
  });
});
