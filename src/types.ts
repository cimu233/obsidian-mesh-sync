export const PROTOCOL_VERSION = 1;

export interface LanSyncSettings {
  enabled: boolean;
  deviceId: string;
  deviceName: string;
  syncKey: string;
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
}
