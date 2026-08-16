import { SimpleEventEmitter } from "./events";
import type { PeerConnectionInfo, TransportStateUpdate } from "./types";

export type OverallSyncPhase = "off" | "starting" | "scanning" | "connecting" | "connected" | "restarting" | "stopping" | "failed";
export type TransferDirection = "incoming" | "outgoing";

export interface PeerStatus {
  id: string;
  name: string;
  transport: PeerConnectionInfo["transport"];
  address?: string;
  connectedAt: number;
}

export interface TransferSessionStatus {
  id: string;
  peerId: string;
  peerName: string;
  direction: TransferDirection;
  total: number;
  alreadyResolved: number;
  completed: number;
  skipped: number;
  failed: number;
  currentPath?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface ActivityStatus {
  id: string;
  direction: TransferDirection;
  peerName: string;
  path: string;
  result: string;
  at: number;
}

export interface ReadingActivityStatus {
  id: string;
  direction: TransferDirection;
  peerName: string;
  path: string;
  result: string;
  at: number;
}

export interface SyncStatusSnapshot {
  phase: OverallSyncPhase;
  summary: string;
  hint: string;
  peers: PeerStatus[];
  transports: TransportStateUpdate[];
  transfers: TransferSessionStatus[];
  activities: ActivityStatus[];
  readingActivities: ReadingActivityStatus[];
  lastError?: string;
}

export class SyncStatusStore extends SimpleEventEmitter {
  private phase: OverallSyncPhase = "off";
  private summary = "Sync is off";
  private hint = "Enable LAN sync when you are ready to connect devices.";
  private readonly peers = new Map<string, PeerStatus>();
  private readonly transports = new Map<string, TransportStateUpdate>();
  private readonly transfers = new Map<string, TransferSessionStatus>();
  private activities: ActivityStatus[] = [];
  private readingActivities: ReadingActivityStatus[] = [];
  private lastError?: string;

  getSnapshot(): SyncStatusSnapshot {
    return {
      phase: this.phase,
      summary: this.summary,
      hint: this.hint,
      peers: [...this.peers.values()],
      transports: [...this.transports.values()],
      transfers: [...this.transfers.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, 8),
      activities: [...this.activities],
      readingActivities: [...this.readingActivities],
      lastError: this.lastError
    };
  }

  setOverall(phase: OverallSyncPhase, summary: string, hint: string): void {
    this.phase = phase;
    this.summary = summary;
    this.hint = hint;
    if (phase !== "failed") this.lastError = undefined;
    this.changed();
  }

  setError(message: string): void {
    this.phase = "failed";
    this.summary = "Sync failed";
    this.hint = "Open the connection details below, correct the setting, then restart once.";
    this.lastError = message;
    this.changed();
  }

  updateTransport(update: TransportStateUpdate): void {
    this.transports.set(update.id, update);
    this.changed();
  }

  connectPeer(peerId: string, name: string, info?: PeerConnectionInfo): void {
    this.peers.set(peerId, {
      id: peerId,
      name,
      transport: info?.transport ?? "desktop-lan",
      address: info?.address,
      connectedAt: Date.now()
    });
    this.setOverall("connected", `${this.peers.size} device${this.peers.size === 1 ? "" : "s"} connected`, "Changes can now move in both directions.");
  }

  disconnectPeer(peerId: string, fallbackPhase: OverallSyncPhase, fallbackSummary: string, fallbackHint: string): void {
    this.peers.delete(peerId);
    if (this.peers.size === 0) this.setOverall(fallbackPhase, fallbackSummary, fallbackHint);
    else this.setOverall("connected", `${this.peers.size} devices connected`, "Changes can now move in both directions.");
  }

  clearRuntime(): void {
    this.peers.clear();
    this.transports.clear();
    this.transfers.clear();
    this.readingActivities = [];
    this.changed();
  }

  startTransfer(peerId: string, peerName: string, direction: TransferDirection, total: number, alreadyResolved = 0): void {
    const id = `${direction}:${peerId}`;
    const now = Date.now();
    this.transfers.set(id, { id, peerId, peerName, direction, total, alreadyResolved, completed: 0, skipped: 0, failed: 0, startedAt: now, finishedAt: alreadyResolved >= total ? now : undefined });
    this.changed();
  }

  advanceTransfer(peerId: string, peerName: string, direction: TransferDirection, path: string, result: string, outcome: "completed" | "skipped" | "failed" = "completed"): void {
    const id = `${direction}:${peerId}`;
    const existing = this.transfers.get(id);
    const session = !existing || existing.finishedAt
      ? { id, peerId, peerName, direction, total: 1, alreadyResolved: 0, completed: 0, skipped: 0, failed: 0, startedAt: Date.now() }
      : existing;
    session.currentPath = path;
    session[outcome] += 1;
    if (session.alreadyResolved + session.completed + session.skipped + session.failed >= session.total) session.finishedAt = Date.now();
    this.transfers.set(id, session);
    this.activities = [{ id: `${Date.now()}:${direction}:${path}`, direction, peerName, path, result, at: Date.now() }, ...this.activities].slice(0, 20);
    this.changed();
  }

  recordReadingActivity(direction: TransferDirection, peerName: string, path: string, result: string): void {
    this.readingActivities = [{
      id: `${Date.now()}:reading:${direction}:${path}`,
      direction,
      peerName,
      path,
      result,
      at: Date.now()
    }, ...this.readingActivities].slice(0, 20);
    this.changed();
  }

  private changed(): void {
    this.emit("change", this.getSnapshot());
  }
}
