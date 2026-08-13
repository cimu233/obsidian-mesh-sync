export const PROTOCOL_VERSION = 1;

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
}

export interface FileSummary {
  path: string;
  size: number;
  mtime: number;
}

export interface TransferredFile extends FileSummary {
  sha256: string;
  contentBase64: string;
}

export type SyncMessage =
  | { type: "hello"; protocol: number; deviceId: string; deviceName: string; vaultId: string }
  | { type: "manifest"; files: FileSummary[] }
  | { type: "put"; file: TransferredFile }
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
  listFiles(): Promise<FileSummary[]>;
  readFile(path: string): Promise<TransferredFile | null>;
  writeFile(file: TransferredFile): Promise<void>;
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

export type TransportEvent = "peerConnected" | "peerDisconnected" | "message";

export interface SyncTransport {
  readonly metrics: TransportMetrics;
  readonly peerCount: number;
  start(): Promise<void>;
  stop(): Promise<void>;
  send(peerId: string, message: SyncMessage): boolean;
  broadcast(message: SyncMessage): number;
  on(event: "peerConnected", listener: (peerId: string, deviceName: string) => void): this;
  on(event: "peerDisconnected", listener: (peerId: string) => void): this;
  on(event: "message", listener: (peerId: string, message: SyncMessage) => void): this;
  off(event: TransportEvent, listener: (...args: never[]) => void): this;
}
