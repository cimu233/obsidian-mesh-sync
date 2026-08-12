import { EventEmitter } from "node:events";
import { sha256 } from "./crypto";
import type { DesktopLanTransport } from "./transport/desktopLanTransport";
import type { FileSummary, SyncMessage, SyncStorage, TransferredFile } from "./types";

export interface SyncEngineOptions {
  deviceId: string;
  debounceMs: number;
  maxFileBytes: number;
  logger?: (message: string, error?: unknown) => void;
}

export class SyncEngine extends EventEmitter {
  private readonly pending = new Map<string, NodeJS.Timeout>();
  private readonly suppressNextHash = new Map<string, string>();
  private started = false;

  constructor(
    private readonly transport: DesktopLanTransport,
    private readonly storage: SyncStorage,
    private readonly options: SyncEngineOptions
  ) {
    super();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.transport.on("peerConnected", this.onPeerConnected);
    this.transport.on("peerDisconnected", this.onPeerDisconnected);
    this.transport.on("message", this.onMessage);
    await this.transport.start();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.transport.off("peerConnected", this.onPeerConnected);
    this.transport.off("peerDisconnected", this.onPeerDisconnected);
    this.transport.off("message", this.onMessage);
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    await this.transport.stop();
  }

  notifyLocalChange(path: string): void {
    const previous = this.pending.get(path);
    if (previous) clearTimeout(previous);
    this.pending.set(path, setTimeout(() => {
      this.pending.delete(path);
      void this.pushLocalFile(path);
    }, this.options.debounceMs));
  }

  private readonly onPeerConnected = (peerId: string, deviceName: string): void => {
    this.emit("peerCount", this.transport.peerCount);
    this.emit("status", `Connected to ${deviceName}`);
    void this.sendManifest(peerId);
  };

  private readonly onPeerDisconnected = (): void => {
    this.emit("peerCount", this.transport.peerCount);
  };

  private readonly onMessage = (peerId: string, message: SyncMessage): void => {
    if (message.type === "manifest") void this.reconcileManifest(peerId, message.files);
    if (message.type === "put") void this.applyRemoteFile(message.file);
  };

  private async sendManifest(peerId: string): Promise<void> {
    try {
      this.transport.send(peerId, { type: "manifest", files: await this.storage.listFiles() });
    } catch (error) {
      this.report("Could not create local manifest", error);
    }
  }

  private async reconcileManifest(peerId: string, remoteFiles: FileSummary[]): Promise<void> {
    try {
      const remote = new Map(remoteFiles.map((file) => [file.path, file]));
      for (const local of await this.storage.listFiles()) {
        const other = remote.get(local.path);
        if (!other || this.localWins(local, other, peerId)) await this.sendFile(peerId, local.path);
      }
    } catch (error) {
      this.report("Manifest reconciliation failed", error);
    }
  }

  private localWins(local: FileSummary, remote: FileSummary, peerId: string): boolean {
    if (local.mtime > remote.mtime + 1) return true;
    if (local.mtime < remote.mtime - 1) return false;
    return (local.size !== remote.size) && this.options.deviceId > peerId;
  }

  private async pushLocalFile(path: string): Promise<void> {
    try {
      const file = await this.storage.readFile(path);
      if (!file || file.size > this.options.maxFileBytes) return;
      const suppressed = this.suppressNextHash.get(path);
      if (suppressed === file.sha256) {
        this.suppressNextHash.delete(path);
        return;
      }
      this.transport.broadcast({ type: "put", file });
      this.emit("fileSent", path);
    } catch (error) {
      this.report(`Could not push ${path}`, error);
    }
  }

  private async sendFile(peerId: string, path: string): Promise<void> {
    const file = await this.storage.readFile(path);
    if (!file || file.size > this.options.maxFileBytes) return;
    this.transport.send(peerId, { type: "put", file });
  }

  private async applyRemoteFile(file: TransferredFile): Promise<void> {
    try {
      const content = Buffer.from(file.contentBase64, "base64");
      if (content.length !== file.size || file.size > this.options.maxFileBytes || sha256(content) !== file.sha256) {
        throw new Error("Remote file integrity check failed");
      }
      const current = await this.storage.readFile(file.path);
      if (current?.sha256 === file.sha256) return;
      if (current && current.mtime > file.mtime + 1) return;
      this.suppressNextHash.set(file.path, file.sha256);
      await this.storage.writeFile(file);
      this.emit("fileReceived", file.path);
    } catch (error) {
      this.report(`Could not apply ${file.path}`, error);
    }
  }

  private report(message: string, error?: unknown): void {
    this.options.logger?.(message, error);
    this.emit("errorMessage", message);
  }
}
