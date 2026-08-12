import { normalizePath, type TFile, type Vault } from "obsidian";
import { sha256 } from "./crypto";
import type { FileSummary, SyncStorage, TransferredFile } from "./types";

export class ObsidianStorage implements SyncStorage {
  constructor(
    private readonly vault: Vault,
    private readonly ignoredPrefixes: string[],
    private readonly maxFileBytes: number
  ) {}

  isIgnored(path: string): boolean {
    const normalized = normalizePath(path);
    return this.ignoredPrefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
  }

  async listFiles(): Promise<FileSummary[]> {
    return this.vault.getFiles()
      .filter((file) => !this.isIgnored(file.path) && file.stat.size <= this.maxFileBytes)
      .map((file) => ({ path: file.path, size: file.stat.size, mtime: file.stat.mtime }));
  }

  async readFile(path: string): Promise<TransferredFile | null> {
    if (this.isIgnored(path)) return null;
    const abstract = this.vault.getAbstractFileByPath(normalizePath(path));
    if (!abstract || !this.isFile(abstract) || abstract.stat.size > this.maxFileBytes) return null;
    const content = Buffer.from(await this.vault.readBinary(abstract));
    return {
      path: abstract.path,
      size: content.length,
      mtime: abstract.stat.mtime,
      sha256: sha256(content),
      contentBase64: content.toString("base64")
    };
  }

  async writeFile(file: TransferredFile): Promise<void> {
    if (this.isIgnored(file.path)) return;
    const path = normalizePath(file.path);
    await this.ensureParentFolders(path);
    const content = Buffer.from(file.contentBase64, "base64");
    const arrayBuffer = content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength);
    const existing = this.vault.getAbstractFileByPath(path);
    if (existing && this.isFile(existing)) {
      await this.vault.modifyBinary(existing, arrayBuffer, { mtime: file.mtime });
    } else if (!existing) {
      await this.vault.createBinary(path, arrayBuffer, { mtime: file.mtime });
    }
  }

  private async ensureParentFolders(path: string): Promise<void> {
    const parts = path.split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.vault.getAbstractFileByPath(current)) {
        try {
          await this.vault.createFolder(current);
        } catch {
          // A concurrent peer or Obsidian may have created it already.
        }
      }
    }
  }

  private isFile(value: unknown): value is TFile {
    return Boolean(value && typeof value === "object" && "stat" in value && "extension" in value);
  }
}
