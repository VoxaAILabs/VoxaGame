import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertNoSymlinkPathSync } from "@pressmake/core";
import type { PublishTarget } from "@pressmake/protocol";
import { PublishSettingsSchema, validSettings, type PublishSettings } from "../../shared/ipc-contract.js";

type Scope = { projectId: string; target: PublishTarget };
const hash = (key: string) => createHash("sha256").update(key).digest("hex");

export class PublishSettingsStore {
  private readonly dir: string;
  constructor(userData: string) {
    this.dir = path.join(userData, "platform-publish");
  }

  private file(scope: Scope) {
    return path.join(this.dir, hash(scope.projectId) + "-" + scope.target + ".json");
  }

  private async init() {
    await mkdir(this.dir, { mode: 0o700, recursive: true });
    assertNoSymlinkPathSync(this.dir, { leaf: "directory" });
  }

  async load(scope: Scope): Promise<PublishSettings> {
    const file = this.file(scope);
    try {
      assertNoSymlinkPathSync(file, { leaf: "file", allowMissing: true });
      const data = await readFile(file, "utf8");
      assertNoSymlinkPathSync(file, { leaf: "file" });
      const settings = PublishSettingsSchema.parse(JSON.parse(data));
      if (!validSettings(scope.target, settings)) throw new Error("Invalid settings");
      return settings;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  async save(scope: Scope, settings: PublishSettings, current: () => void) {
    const config = PublishSettingsSchema.parse(settings);
    if (!validSettings(scope.target, config)) throw new Error("Invalid settings");
    await this.init();
    const temp = path.join(this.dir, randomUUID());
    try {
      await writeFile(temp, JSON.stringify(config), { flag: "wx", mode: 0o600 });
      current();
      await rename(temp, this.file(scope));
    } finally {
      await rm(temp, { force: true });
    }
  }

  // Keep a durable tombstone even after an uncertain remote result or a restart.
  async claim(key: string) {
    await this.init();
    try {
      await writeFile(path.join(this.dir, hash(key) + ".sent"), "", { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }
}
