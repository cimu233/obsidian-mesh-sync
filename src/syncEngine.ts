import { SimpleEventEmitter } from "./events";
import { pathAllowed, portablePathIssue } from "./pathFilter";
import {
  mergeReadingState,
  pruneReadingStates,
  readingStateFieldsLabel,
  recordNewerThanSummary,
  summarizeReadingState,
  validateReadingStateRecord,
  validateReadingStateSummary,
  type ReadingStateField
} from "./readingState";
import { base64ToBytes, sha256Bytes } from "./webCrypto";
import type { DeleteTombstone, FileAckStatus, FileSummary, PeerConnectionInfo, ReadingStateRecord, SyncMessage, SyncStorage, SyncTransport, TransferredFile, TransportStateUpdate } from "./types";

export interface SyncEngineOptions {
  deviceId: string;
  debounceMs: number;
  maxFileBytes: number;
  logger?: (message: string, error?: unknown) => void;
  allowOutgoingChanges?: boolean;
  bootstrapPending?: boolean;
  bootstrapSource?: "desktop" | "mobile";
  tombstones?: DeleteTombstone[];
  onTombstonesChanged?: (tombstones: DeleteTombstone[]) => void;
  readingStates?: ReadingStateRecord[];
  onReadingStatesChanged?: (states: ReadingStateRecord[]) => void;
  ackTimeoutMs?: number;
}

export class SyncEngine extends SimpleEventEmitter {
  private readonly pending = new Map<string, number>();
  private readonly suppressNextHash = new Map<string, string>();
  private readonly lastBroadcastHash = new Map<string, string>();
  private readonly peers = new Map<string, string>();
  private readonly tombstones = new Map<string, DeleteTombstone>();
  private readonly readingStates = new Map<string, ReadingStateRecord>();
  private readonly incomingPlans = new Map<string, { peerId: string; remaining: number }>();
  private readonly receivedTransferItems = new Set<string>();
  private readonly ackWaiters = new Map<string, { peerId: string; timer: number; resolve: (ack: Extract<SyncMessage, { type: "fileAck" }> | null) => void }>();
  private started = false;

  constructor(
    private readonly transport: SyncTransport,
    private readonly storage: SyncStorage,
    private readonly options: SyncEngineOptions
  ) {
    super();
    for (const tombstone of options.tombstones ?? []) {
      if (!storage.isIgnored(tombstone.path)) this.tombstones.set(tombstone.path, tombstone);
    }
    for (const state of pruneReadingStates(options.readingStates ?? [])) {
      if (!storage.isIgnored(state.path)) this.readingStates.set(state.path, state);
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.transport.on("peerConnected", this.onPeerConnected);
    this.transport.on("peerDisconnected", this.onPeerDisconnected);
    this.transport.on("message", this.onMessage);
    this.transport.on("state", this.onTransportState);
    await this.transport.start();
  }

  async stop(): Promise<void> {
    this.started = false;
    this.transport.off("peerConnected", this.onPeerConnected);
    this.transport.off("peerDisconnected", this.onPeerDisconnected);
    this.transport.off("message", this.onMessage);
    this.transport.off("state", this.onTransportState);
    for (const timer of this.pending.values()) window.clearTimeout(timer);
    this.pending.clear();
    this.lastBroadcastHash.clear();
    this.peers.clear();
    for (const waiter of this.ackWaiters.values()) {
      window.clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    this.ackWaiters.clear();
    this.incomingPlans.clear();
    this.receivedTransferItems.clear();
    await this.transport.stop();
  }

  notifyLocalChange(path: string): void {
    if (this.options.allowOutgoingChanges === false || this.storage.isIgnored(path)) return;
    if (this.tombstones.delete(path)) this.persistTombstones();
    const previous = this.pending.get(path);
    if (previous) window.clearTimeout(previous);
    this.pending.set(path, window.setTimeout(() => {
      this.pending.delete(path);
      void this.pushLocalFile(path);
    }, this.options.debounceMs));
  }

  notifyLocalDelete(path: string): void {
    if (this.options.allowOutgoingChanges === false || this.storage.isIgnored(path)) return;
    this.removeReadingState(path);
    const tombstone: DeleteTombstone = { path, deletedAt: Date.now(), deviceId: this.options.deviceId };
    this.tombstones.set(path, tombstone);
    this.persistTombstones();
    for (const [peerId, peerName] of this.peers) {
      const sent = this.transport.send(peerId, { type: "delete", tombstone });
      this.emit("fileSent", path, peerId, peerName, sent ? "Deleted on this device; deletion sent" : "Deletion send failed", sent ? "completed" : "failed");
    }
  }

  notifyLocalReadingState(value: ReadingStateRecord): void {
    const incoming = validateReadingStateRecord(value);
    if (!incoming) {
      this.emit("readingStateSkipped", value.path ?? "Unknown note", "", "", "Invalid local reading state", "outgoing");
      return;
    }
    if (this.storage.isIgnored(incoming.path)) {
      this.emit("readingStateSkipped", incoming.path, "", "", "Note is excluded on this device", "outgoing");
      return;
    }
    const merged = mergeReadingState(this.readingStates.get(incoming.path), incoming);
    if (!merged.changed) return;
    this.readingStates.set(incoming.path, merged.record);
    this.persistReadingStates();
    if (merged.adopted.length === 0) return;
    const delta = this.pickReadingStateFields(incoming, merged.adopted);
    for (const [peerId, peerName] of this.peers) {
      const sent = this.transport.send(peerId, { type: "readingStatePut", state: delta, liveChange: true });
      if (sent) this.emit("readingStateSent", incoming.path, peerId, peerName, merged.adopted, readingStateFieldsLabel(merged.adopted));
      else this.emit("readingStateSkipped", incoming.path, peerId, peerName, "Reading-state send failed; reconnect will retry", "outgoing");
    }
  }

  getReadingState(path: string): ReadingStateRecord | undefined {
    const state = this.readingStates.get(path);
    return state ? validateReadingStateRecord(state) ?? undefined : undefined;
  }

  removeReadingState(path: string): void {
    if (!this.readingStates.delete(path)) return;
    this.persistReadingStates();
  }

  private readonly onPeerConnected = (peerId: string, deviceName: string, info?: PeerConnectionInfo): void => {
    this.peers.set(peerId, deviceName);
    this.emit("peerCount", this.transport.peerCount);
    this.emit("status", `Connected to ${deviceName}`);
    this.emit("peerConnected", peerId, deviceName, info);
    void this.sendManifest(peerId);
    this.sendReadingStateManifest(peerId);
  };

  private readonly onPeerDisconnected = (peerId: string): void => {
    const name = this.peers.get(peerId) ?? "Device";
    this.peers.delete(peerId);
    for (const [key, waiter] of this.ackWaiters) {
      if (waiter.peerId !== peerId) continue;
      window.clearTimeout(waiter.timer);
      waiter.resolve(null);
      this.ackWaiters.delete(key);
    }
    this.emit("peerCount", this.transport.peerCount);
    this.emit("peerDisconnected", peerId, name);
  };

  private readonly onTransportState = (update: TransportStateUpdate): void => this.emit("transportState", update);

  private readonly onMessage = (peerId: string, message: SyncMessage): void => {
    if (message.type === "manifest") void this.reconcileManifest(peerId, message);
    if (message.type === "syncPlan") {
      this.incomingPlans.set(message.transferId, { peerId, remaining: message.totalFiles });
      this.emit("transferStart", peerId, this.peers.get(peerId) ?? "Device", "incoming", message.totalUniverse, message.alreadyResolved);
      if (message.totalFiles === 0 && this.options.bootstrapSource !== "mobile") this.completeBootstrapIfNeeded();
    }
    if (message.type === "put") void this.receiveRemoteFile(peerId, message.file, message.authoritative === true, message.transferId, message.liveChange === true);
    if (message.type === "fileAck") this.resolveFileAck(peerId, message);
    if (message.type === "delete") void this.applyRemoteDelete(peerId, message.tombstone);
    if (message.type === "readingStateManifest") this.reconcileReadingStateManifest(peerId, message);
    if (message.type === "readingStatePut") this.receiveRemoteReadingState(peerId, message.state, message.liveChange === true);
  };

  private sendReadingStateManifest(peerId: string): void {
    const states = [...this.readingStates.values()]
      .filter((state) => !this.storage.isIgnored(state.path))
      .map(summarizeReadingState);
    if (!this.transport.send(peerId, { type: "readingStateManifest", states, filter: this.storage.getFilter() })) {
      this.report("Could not send reading-state manifest");
    }
  }

  private reconcileReadingStateManifest(peerId: string, message: Extract<SyncMessage, { type: "readingStateManifest" }>): void {
    const remote = new Map<string, ReturnType<typeof validateReadingStateSummary>>();
    for (const value of message.states.slice(0, 5_000)) {
      const summary = validateReadingStateSummary(value);
      if (summary) remote.set(summary.path, summary);
    }
    const peerName = this.peers.get(peerId) ?? "Device";
    for (const local of this.readingStates.values()) {
      if (this.storage.isIgnored(local.path) || (message.filter && !pathAllowed(local.path, message.filter))) continue;
      const delta = recordNewerThanSummary(local, remote.get(local.path) ?? undefined);
      if (!delta) continue;
      const fields = this.fieldsInReadingState(delta);
      if (this.transport.send(peerId, { type: "readingStatePut", state: delta })) {
        this.emit("readingStateSent", local.path, peerId, peerName, fields, readingStateFieldsLabel(fields));
      } else {
        this.emit("readingStateSkipped", local.path, peerId, peerName, "Catch-up send failed; reconnect will retry", "outgoing");
        break;
      }
    }
  }

  private receiveRemoteReadingState(peerId: string, value: ReadingStateRecord, liveChange: boolean): void {
    const peerName = this.peers.get(peerId) ?? "Device";
    const incoming = validateReadingStateRecord(value);
    if (!incoming) {
      this.emit("readingStateSkipped", value.path ?? "Unknown note", peerId, peerName, "Rejected invalid reading state", "incoming");
      return;
    }
    if (this.storage.isIgnored(incoming.path)) {
      this.emit("readingStateSkipped", incoming.path, peerId, peerName, "Note is excluded on this device", "incoming");
      return;
    }
    const merged = mergeReadingState(this.readingStates.get(incoming.path), incoming);
    if (!merged.changed || merged.adopted.length === 0) {
      this.emit("readingStateSkipped", incoming.path, peerId, peerName, "This device already has the same or newer reading state", "incoming");
      return;
    }
    this.readingStates.set(incoming.path, merged.record);
    this.persistReadingStates();
    this.emit("readingStateReceived", merged.record, peerId, peerName, merged.adopted, liveChange);
  }

  private async sendManifest(peerId: string): Promise<void> {
    try {
      this.transport.send(peerId, {
        type: "manifest",
        files: await this.storage.listFiles(),
        tombstones: [...this.tombstones.values()],
        filter: this.storage.getFilter(),
        requestAuthoritativeSnapshot: this.options.bootstrapPending === true && this.options.bootstrapSource !== "mobile",
        authoritativeSnapshot: this.options.bootstrapPending === true && this.options.bootstrapSource === "mobile"
      });
    } catch (error) {
      this.report("Could not create local manifest", error);
    }
  }

  private async reconcileManifest(peerId: string, message: Extract<SyncMessage, { type: "manifest" }>): Promise<void> {
    try {
      const localIsSelectedBaseline = message.requestAuthoritativeSnapshot === true || (this.options.bootstrapPending === true && this.options.bootstrapSource === "mobile");
      if (!localIsSelectedBaseline) await this.applyManifestTombstones(peerId, message.tombstones);
      if ((this.options.bootstrapPending && this.options.bootstrapSource !== "mobile" && !message.requestAuthoritativeSnapshot) || message.authoritativeSnapshot) {
        await this.quarantineBootstrapExtras(peerId, message.files);
      }
      if (message.authoritativeSnapshot) {
        this.transport.send(peerId, { type: "syncPlan", transferId: crypto.randomUUID(), totalFiles: 0, totalUniverse: 0, alreadyResolved: 0 });
        this.emit("transferStart", peerId, this.peers.get(peerId) ?? "Device", "outgoing", 0);
        return;
      }
      if (this.options.allowOutgoingChanges === false && !message.requestAuthoritativeSnapshot) {
        this.transport.send(peerId, { type: "syncPlan", transferId: crypto.randomUUID(), totalFiles: 0, totalUniverse: 0, alreadyResolved: 0 });
        this.emit("transferStart", peerId, this.peers.get(peerId) ?? "Device", "outgoing", 0);
        return;
      }
      const remote = new Map(message.files.map((file) => [file.path, file]));
      const planned: { path: string; reason: string }[] = [];
      const eligible = (await this.storage.listFiles()).filter((file) => pathAllowed(file.path, message.filter));
      for (const local of eligible) {
        const deletion = this.tombstones.get(local.path);
        if (deletion && deletion.deletedAt >= local.mtime) continue;
        const other = remote.get(local.path);
        if (localIsSelectedBaseline && (!other || !this.sameSummary(local, other))) planned.push({ path: local.path, reason: "Selected baseline source sent current version" });
        else if (!other) planned.push({ path: local.path, reason: "Missing on receiving device; sent local copy" });
        else if (this.localWins(local, other, peerId)) planned.push({ path: local.path, reason: "Local version is newer; sent local copy" });
      }
      const peerName = this.peers.get(peerId) ?? "Device";
      const transferId = crypto.randomUUID();
      const alreadyResolved = eligible.length - planned.length;
      const blocked = planned.map((item) => ({ ...item, issue: portablePathIssue(item.path) })).filter((item) => item.issue !== null);
      const transferable = planned.filter((item) => portablePathIssue(item.path) === null);
      this.transport.send(peerId, {
        type: "syncPlan",
        transferId,
        totalFiles: transferable.length,
        totalUniverse: eligible.length,
        alreadyResolved: eligible.length - transferable.length
      });
      this.emit("transferStart", peerId, peerName, "outgoing", eligible.length, alreadyResolved);
      for (const item of blocked) this.emit("fileSent", item.path, peerId, peerName, item.issue, "failed");
      const allSent = await this.runTransferWindow(peerId, peerName, transferId, transferable, localIsSelectedBaseline);
      if (allSent) {
        for (const tombstone of this.tombstones.values()) {
          if (!this.transport.send(peerId, { type: "delete", tombstone })) break;
          await this.transport.waitForDrain(peerId);
        }
      }
      if (allSent && this.options.bootstrapPending && this.options.bootstrapSource === "mobile") this.completeBootstrapIfNeeded();
    } catch (error) {
      this.report("Manifest reconciliation failed", error);
    }
  }

  private localWins(local: FileSummary, remote: FileSummary, peerId: string): boolean {
    if (local.mtime > remote.mtime + 1) return true;
    if (local.mtime < remote.mtime - 1) return false;
    return (local.size !== remote.size) && this.options.deviceId > peerId;
  }

  private sameSummary(local: FileSummary, remote: FileSummary): boolean {
    return local.size === remote.size && Math.abs(local.mtime - remote.mtime) <= 1;
  }

  private async pushLocalFile(path: string): Promise<void> {
    try {
      const issue = portablePathIssue(path);
      if (issue) {
        for (const [peerId, peerName] of this.peers) this.emit("fileSent", path, peerId, peerName, issue, "failed");
        return;
      }
      const firstRead = await this.storage.readFile(path);
      if (!firstRead || firstRead.size > this.options.maxFileBytes) return;
      await new Promise<void>((resolve) => window.setTimeout(resolve, 250));
      const file = await this.storage.readFile(path);
      if (!file || file.size > this.options.maxFileBytes) return;
      if (firstRead.size !== file.size || firstRead.mtime !== file.mtime || firstRead.sha256 !== file.sha256) {
        this.notifyLocalChange(path);
        return;
      }
      const suppressed = this.suppressNextHash.get(path);
      if (suppressed === file.sha256) {
        this.suppressNextHash.delete(path);
        this.lastBroadcastHash.set(path, file.sha256);
        return;
      }
      if (this.lastBroadcastHash.get(path) === file.sha256) return;
      for (const [peerId, peerName] of this.peers) {
        const transferId = crypto.randomUUID();
        const outcome = await this.sendFileWithAck(peerId, transferId, file, false, true);
        if (outcome.status !== "failed") this.lastBroadcastHash.set(path, file.sha256);
        this.emit("fileSent", path, peerId, peerName, outcome.status === "failed" ? outcome.result : "Live local change acknowledged by receiving device", outcome.status);
      }
    } catch (error) {
      this.report(`Could not push ${path}`, error);
    }
  }

  private async runTransferWindow(peerId: string, peerName: string, transferId: string, planned: { path: string; reason: string }[], authoritative: boolean): Promise<boolean> {
    let cursor = 0;
    let failed = false;
    let connectionUnavailable = false;
    const worker = async (): Promise<void> => {
      while (!connectionUnavailable) {
        const index = cursor++;
        const item = planned[index];
        if (!item) return;
        const file = await this.storage.readFile(item.path);
        if (!file || file.size > this.options.maxFileBytes) {
          failed = true;
          this.emit("fileSent", item.path, peerId, peerName, "File became unavailable before transfer", "failed");
          await this.yieldToInterface();
          continue;
        }
        const outcome = await this.sendFileWithAck(peerId, transferId, file, authoritative);
        this.emit("fileSent", item.path, peerId, peerName, outcome.status === "completed" ? item.reason : outcome.result, outcome.status);
        if (outcome.status === "failed") failed = true;
        if (outcome.connectionUnavailable) connectionUnavailable = true;
        await this.yieldToInterface();
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, planned.length) }, async () => worker()));
    return !failed;
  }

  private async sendFileWithAck(peerId: string, transferId: string, file: TransferredFile, authoritative: boolean, liveChange = false): Promise<{ status: FileAckStatus; result: string; connectionUnavailable?: boolean }> {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const ackPromise = this.createAckWaiter(peerId, transferId, file);
      if (!this.transport.send(peerId, { type: "put", file, authoritative, transferId, liveChange })) {
        this.cancelAckWaiter(transferId, file);
        return { status: "failed", result: "Connection closed; remaining files will resume after reconnect", connectionUnavailable: true };
      }
      await this.transport.waitForDrain(peerId);
      const ack = await ackPromise;
      if (ack) return { status: ack.status, result: ack.result };
      if (attempt === 3) return { status: "failed", result: "No receiving-device acknowledgement after 3 attempts", connectionUnavailable: true };
    }
    return { status: "failed", result: "Transfer retry limit reached" };
  }

  private async yieldToInterface(): Promise<void> {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
  }

  private async receiveRemoteFile(peerId: string, file: TransferredFile, authoritative: boolean, transferId?: string, liveChange = false): Promise<void> {
    const outcome = await this.applyRemoteFile(peerId, file, authoritative, liveChange);
    if (transferId) {
      this.transport.send(peerId, { type: "fileAck", transferId, path: file.path, sha256: file.sha256, status: outcome.status, result: outcome.result });
      if (outcome.status !== "failed") this.advanceIncomingPlan(transferId, `${transferId}:${file.path}:${file.sha256}`);
    }
  }

  private async applyRemoteFile(peerId: string, file: TransferredFile, authoritative: boolean, liveChange: boolean): Promise<{ status: FileAckStatus; result: string }> {
    const peerName = this.peers.get(peerId) ?? "Device";
    try {
      if (this.storage.isIgnored(file.path)) {
        this.emit("fileReceived", file.path, peerId, peerName, "Folder is excluded on this device", "skipped");
        return { status: "skipped", result: "File is excluded on receiving device" };
      }
      const content = base64ToBytes(file.contentBase64);
      if (content.length !== file.size || file.size > this.options.maxFileBytes || await sha256Bytes(content) !== file.sha256) {
        throw new Error("Remote file integrity check failed");
      }
      const current = await this.storage.readFile(file.path);
      const deletion = this.tombstones.get(file.path);
      if (deletion && !authoritative && !this.options.bootstrapPending && deletion.deletedAt >= file.mtime) {
        this.transport.send(peerId, { type: "delete", tombstone: deletion });
        this.emit("fileReceived", file.path, peerId, peerName, "Deletion is newer than the incoming file; kept deleted and returned the deletion", "skipped");
        return { status: "skipped", result: "Newer deletion kept on receiving device" };
      }
      if (current?.sha256 === file.sha256) {
        this.emit("fileReceived", file.path, peerId, peerName, "Same version already present on this device", "skipped");
        return { status: "skipped", result: "Same version already present on receiving device" };
      }
      if (current && current.size > 0 && file.size === 0 && !authoritative && !liveChange) {
        const result = "Rejected an empty catch-up version so it could not replace a non-empty local file";
        this.emit("fileReceived", file.path, peerId, peerName, result, "failed");
        return { status: "failed", result };
      }
      if (current && !authoritative && current.mtime > file.mtime + 1) {
        this.emit("fileReceived", file.path, peerId, peerName, "This device is newer; kept this version", "skipped");
        return { status: "skipped", result: "Receiving device kept its newer version" };
      }
      this.suppressNextHash.set(file.path, file.sha256);
      await this.storage.writeFile(file);
      if (deletion) {
        this.tombstones.delete(file.path);
        this.persistTombstones();
      }
      const result = authoritative ? "Selected baseline replaced this device version" : current ? "Remote version is newer; updated this device" : "Added to this device";
      this.emit("fileReceived", file.path, peerId, peerName, result, "completed");
      return { status: "completed", result };
    } catch (error) {
      this.emit("fileReceived", file.path, peerId, peerName, "Transfer failed", "failed");
      this.report(`Could not apply ${file.path}`, error);
      return { status: "failed", result: error instanceof Error ? error.message : "Receiving device could not apply file" };
    }
  }

  private async applyManifestTombstones(peerId: string, remote: DeleteTombstone[]): Promise<void> {
    for (const tombstone of remote) await this.applyRemoteDelete(peerId, tombstone);
  }

  private async applyRemoteDelete(peerId: string, tombstone: DeleteTombstone): Promise<void> {
    const peerName = this.peers.get(peerId) ?? "Device";
    if (this.storage.isIgnored(tombstone.path)) {
      this.emit("fileReceived", tombstone.path, peerId, peerName, "Folder is excluded on this device", "skipped");
      return;
    }
    const known = this.tombstones.get(tombstone.path);
    if (known && (known.deletedAt > tombstone.deletedAt || (known.deletedAt === tombstone.deletedAt && known.deviceId >= tombstone.deviceId))) return;
    const current = await this.storage.readFile(tombstone.path);
    if (current && current.mtime > tombstone.deletedAt) {
      this.emit("fileReceived", tombstone.path, peerId, peerName, "This device changed the file after deletion; kept this version", "skipped");
      return;
    }
    const moved = await this.storage.quarantineFile(tombstone.path, "remote-delete");
    this.tombstones.set(tombstone.path, tombstone);
    this.removeReadingState(tombstone.path);
    this.persistTombstones();
    this.emit("fileReceived", tombstone.path, peerId, peerName, moved ? "Remote deletion is newer; moved to recovery quarantine" : "Remote deletion recorded; file already absent", moved ? "completed" : "skipped");
  }

  private async quarantineBootstrapExtras(peerId: string, remoteFiles: FileSummary[]): Promise<void> {
    const peerName = this.peers.get(peerId) ?? "Baseline device";
    const remotePaths = new Set(remoteFiles.map((file) => file.path));
    for (const local of await this.storage.listFiles()) {
      if (remotePaths.has(local.path)) continue;
      const moved = await this.storage.quarantineFile(local.path, "pre-pair-extra");
      if (moved) this.emit("fileReceived", local.path, peerId, peerName, "Absent from baseline; moved to recovery quarantine", "completed");
    }
  }

  private advanceIncomingPlan(transferId: string, itemKey: string): void {
    if (this.receivedTransferItems.has(itemKey)) return;
    this.receivedTransferItems.add(itemKey);
    const plan = this.incomingPlans.get(transferId);
    if (!plan || plan.remaining <= 0) return;
    const next = plan.remaining - 1;
    this.incomingPlans.set(transferId, { ...plan, remaining: next });
    if (next === 0) this.completeBootstrapIfNeeded();
  }

  private ackKey(transferId: string, path: string, sha256: string): string {
    return `${transferId}\u0000${path}\u0000${sha256}`;
  }

  private createAckWaiter(peerId: string, transferId: string, file: TransferredFile): Promise<Extract<SyncMessage, { type: "fileAck" }> | null> {
    const key = this.ackKey(transferId, file.path, file.sha256);
    this.cancelAckWaiter(transferId, file);
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.ackWaiters.delete(key);
        resolve(null);
      }, this.options.ackTimeoutMs ?? 30_000);
      this.ackWaiters.set(key, { peerId, timer, resolve });
    });
  }

  private cancelAckWaiter(transferId: string, file: TransferredFile): void {
    const key = this.ackKey(transferId, file.path, file.sha256);
    const waiter = this.ackWaiters.get(key);
    if (!waiter) return;
    window.clearTimeout(waiter.timer);
    waiter.resolve(null);
    this.ackWaiters.delete(key);
  }

  private resolveFileAck(peerId: string, ack: Extract<SyncMessage, { type: "fileAck" }>): void {
    const key = this.ackKey(ack.transferId, ack.path, ack.sha256);
    const waiter = this.ackWaiters.get(key);
    if (!waiter || waiter.peerId !== peerId) return;
    window.clearTimeout(waiter.timer);
    this.ackWaiters.delete(key);
    waiter.resolve(ack);
  }

  private completeBootstrapIfNeeded(): void {
    if (!this.options.bootstrapPending) return;
    this.options.bootstrapPending = false;
    this.options.allowOutgoingChanges = true;
    this.emit("bootstrapComplete");
  }

  private persistTombstones(): void {
    this.options.onTombstonesChanged?.([...this.tombstones.values()]);
  }

  private persistReadingStates(): void {
    const kept = pruneReadingStates(this.readingStates.values());
    this.readingStates.clear();
    for (const state of kept) this.readingStates.set(state.path, state);
    this.options.onReadingStatesChanged?.(kept);
  }

  private fieldsInReadingState(state: ReadingStateRecord): ReadingStateField[] {
    return [
      ...(state.scrollByMode.source ? ["sourceScroll" as const] : []),
      ...(state.scrollByMode.preview ? ["previewScroll" as const] : []),
      ...(state.folds ? ["folds" as const] : [])
    ];
  }

  private pickReadingStateFields(state: ReadingStateRecord, fields: ReadingStateField[]): ReadingStateRecord {
    return {
      path: state.path,
      scrollByMode: {
        ...(fields.includes("sourceScroll") && state.scrollByMode.source ? { source: state.scrollByMode.source } : {}),
        ...(fields.includes("previewScroll") && state.scrollByMode.preview ? { preview: state.scrollByMode.preview } : {})
      },
      ...(fields.includes("folds") && state.folds ? { folds: state.folds } : {}),
      lastAccessedAt: state.lastAccessedAt
    };
  }

  private report(message: string, error?: unknown): void {
    this.options.logger?.(message, error);
    this.emit("errorMessage", message);
  }
}
