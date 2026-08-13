import { normalizePath, type TFile, type Vault } from "obsidian";
import { arrayBufferToBase64, base64ToBytes, sha256Bytes } from "./webCrypto";
import type { FileSummary, SyncStorage, TransferredFile } from "./types";
import { normalizeFilter, pathAllowed } from "./pathFilter";
import type { SyncPathFilter } from "./types";

export class ObsidianStorage implements SyncStorage {
  constructor(
    private readonly vault: Vault,
    private readonly alwaysIgnoredPrefixes: string[],
    filter: SyncPathFilter,
    private readonly maxFileBytes: number
  ) {
    this.filter = normalizeFilter(filter);
  }

  private readonly filter: SyncPathFilter;

  isIgnored(path: string): boolean {
    const normalized = normalizePath(path);
    if (this.alwaysIgnoredPrefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`))) return true;
    return !pathAllowed(normalized, this.filter);
  }

  getFilter(): SyncPathFilter {
    return { ...this.filter, includedPaths: [...this.filter.includedPaths], excludedPaths: [...this.filter.excludedPaths] };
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
    const content = await this.vault.readBinary(abstract);
    return {
      path: abstract.path,
      size: content.byteLength,
      mtime: abstract.stat.mtime,
      sha256: await sha256Bytes(content),
      contentBase64: arrayBufferToBase64(content)
    };
  }

  async writeFile(file: TransferredFile): Promise<void> {
    if (this.isIgnored(file.path)) return;
    const path = normalizePath(file.path);
    await this.ensureParentFolders(path);
    const content = base64ToBytes(file.contentBase64);
    const arrayBuffer = content.buffer;
    const existing = this.vault.getAbstractFileByPath(path);
    if (existing && this.isFile(existing)) {
      await this.vault.modifyBinary(existing, arrayBuffer, { mtime: file.mtime });
    } else if (!existing) {
      await this.vault.createBinary(path, arrayBuffer, { mtime: file.mtime });
    }
  }

  async quarantineFile(path: string, reason: string): Promise<boolean> {
    if (this.isIgnored(path)) return false;
    const normalized = normalizePath(path);
    const existing = this.vault.getAbstractFileByPath(normalized);
    if (!existing || !this.isFile(existing)) return false;
    const safeReason = reason.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
    const destination = normalizePath(`.cimu-lan-sync/quarantine/${Date.now()}-${safeReason}/${normalized}`);
    await this.ensureParentFolders(destination);
    await this.vault.rename(existing, destination);
    return true;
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
