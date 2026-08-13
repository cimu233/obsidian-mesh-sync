export const PROTOCOL_VERSION = 5;

export interface LanSyncSettings {
  enabled: boolean;
  deviceId: string;
  deviceName: string;
  syncKey: string;
  desktopHost: string;
  webSocketPort: number;
  tcpPort: number;
  discoveryPort: number;
  multicastGroup: string;
  debounceMs: number;
  maxFileBytes: number;
  ignoredPrefixes: string[];
  syncFilter: SyncPathFilter;
  syncMode: "receive-only" | "two-way";
  bootstrapPending: boolean;
  bootstrapSource: "desktop" | "mobile";
  tombstones: DeleteTombstone[];
}

export interface FileSummary {
  path: string;
  size: number;
  mtime: number;
}

export interface SyncPathFilter {
  mode: "all" | "include-only";
  includedPaths: string[];
  excludedPaths: string[];
}

export type FileAckStatus = "completed" | "skipped" | "failed";

export interface TransferredFile extends FileSummary {
  sha256: string;
  contentBase64: string;
}

export interface DeleteTombstone {
  path: string;
  deletedAt: number;
  deviceId: string;
}

export type SyncMessage =
  | { type: "hello"; protocol: number; deviceId: string; deviceName: string; vaultId: string }
  | { type: "manifest"; files: FileSummary[]; tombstones: DeleteTombstone[]; filter: SyncPathFilter; requestAuthoritativeSnapshot?: boolean; authoritativeSnapshot?: boolean }
  | { type: "syncPlan"; transferId: string; totalFiles: number; totalUniverse: number; alreadyResolved: number }
  | { type: "put"; file: TransferredFile; authoritative?: boolean; transferId?: string; liveChange?: boolean }
  | { type: "fileAck"; transferId: string; path: string; sha256: string; status: FileAckStatus; result: string }
  | { type: "delete"; tombstone: DeleteTombstone }
  | { type: "ping"; at: number };

export interface DiscoveryPacket {
  type: "cimu-lan-sync-discovery";
  protocol: number;
  deviceId: string;
  deviceName: string;
  vaultId: string;
  tcpPort: number;
  sentAt: number;
  signature: string;
}

export interface SyncStorage {
  isIgnored(path: string): boolean;
  getFilter(): SyncPathFilter;
  listFiles(): Promise<FileSummary[]>;
  readFile(path: string): Promise<TransferredFile | null>;
  writeFile(file: TransferredFile): Promise<void>;
  quarantineFile(path: string, reason: string): Promise<boolean>;
}

export interface TransportMetrics {
  discoveryPacketsSent: number;
  discoveryPacketsReceived: number;
  discoveryBytesSent: number;
  discoveryBytesReceived: number;
  tcpFramesSent: number;
  tcpFramesReceived: number;
  tcpBytesSent: number;
  tcpBytesReceived: number;
  webSocketFramesSent: number;
  webSocketFramesReceived: number;
  webSocketBytesSent: number;
  webSocketBytesReceived: number;
}

export type TransportKind = "desktop-lan" | "mobile-bridge" | "mobile-client";
export type TransportPhase = "starting" | "listening" | "scanning" | "connecting" | "authenticating" | "connected" | "reconnecting" | "stopped" | "error";

export interface PeerConnectionInfo {
  transport: TransportKind;
  address?: string;
}

export interface TransportStateUpdate {
  id: TransportKind;
  label: string;
  phase: TransportPhase;
  detail: string;
  address?: string;
}

export type TransportEvent = "peerConnected" | "peerDisconnected" | "message" | "state";

export interface SyncTransport {
  readonly metrics: TransportMetrics;
  readonly peerCount: number;
  start(): Promise<void>;
  stop(): Promise<void>;
  send(peerId: string, message: SyncMessage): boolean;
  waitForDrain(peerId: string): Promise<void>;
  broadcast(message: SyncMessage): number;
  on(event: "peerConnected", listener: (peerId: string, deviceName: string, info?: PeerConnectionInfo) => void): this;
  on(event: "peerDisconnected", listener: (peerId: string) => void): this;
  on(event: "message", listener: (peerId: string, message: SyncMessage) => void): this;
  on(event: "state", listener: (update: TransportStateUpdate) => void): this;
  off(event: TransportEvent, listener: (...args: never[]) => void): this;
}
