import type { WebSocket as NodeWebSocket, WebSocketServer as NodeWebSocketServer } from "ws";
import { SimpleEventEmitter } from "../events";
import { PROTOCOL_VERSION, type SyncMessage, type SyncTransport, type TransportMetrics } from "../types";
import { WebEncryptedCodec } from "../webCrypto";

export interface WebSocketTransportOptions {
  deviceId: string;
  deviceName: string;
  vaultId: string;
  key: CryptoKey;
  port: number;
  host?: string;
  listenHost?: string;
  reconnectMs?: number;
  logger?: (message: string, error?: unknown) => void;
}

function createMetrics(): TransportMetrics {
  return {
    discoveryPacketsSent: 0,
    discoveryPacketsReceived: 0,
    discoveryBytesSent: 0,
    discoveryBytesReceived: 0,
    tcpFramesSent: 0,
    tcpFramesReceived: 0,
    tcpBytesSent: 0,
    tcpBytesReceived: 0,
    webSocketFramesSent: 0,
    webSocketFramesReceived: 0,
    webSocketBytesSent: 0,
    webSocketBytesReceived: 0
  };
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function decodeNodeFrame(data: Uint8Array | ArrayBuffer | Uint8Array[]): string {
  if (Array.isArray(data)) {
    const length = data.reduce((total, item) => total + item.byteLength, 0);
    const combined = new Uint8Array(length);
    let offset = 0;
    for (const item of data) {
      combined.set(item, offset);
      offset += item.byteLength;
    }
    return new TextDecoder().decode(combined);
  }
  return new TextDecoder().decode(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
}

function hello(options: WebSocketTransportOptions): SyncMessage {
  return {
    type: "hello",
    protocol: PROTOCOL_VERSION,
    deviceId: options.deviceId,
    deviceName: options.deviceName,
    vaultId: options.vaultId
  };
}

export class DesktopWebSocketTransport extends SimpleEventEmitter implements SyncTransport {
  readonly metrics = createMetrics();
  private readonly codec: WebEncryptedCodec;
  private readonly peers = new Map<string, { socket: NodeWebSocket; deviceName: string }>();
  private readonly writeQueues = new WeakMap<NodeWebSocket, Promise<void>>();
  private server: NodeWebSocketServer | null = null;
  private listeningPort = 0;

  constructor(private readonly options: WebSocketTransportOptions) {
    super();
    this.codec = new WebEncryptedCodec(options.key);
  }

  get port(): number {
    return this.listeningPort;
  }

  get peerCount(): number {
    return this.peers.size;
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.emit("state", { id: "mobile-bridge", label: "Mobile bridge", phase: "starting", detail: `Opening port ${this.options.port}` });
    const { WebSocketServer } = await import("ws");
    this.server = new WebSocketServer({
      host: this.options.listenHost ?? "0.0.0.0",
      port: this.options.port,
      maxPayload: 64 * 1024 * 1024,
      perMessageDeflate: false
    });
    this.server.on("connection", (socket, request) => {
      let peerId: string | null = null;
      const remoteAddress = request.socket.remoteAddress;
      this.emit("state", { id: "mobile-bridge", label: "Mobile bridge", phase: "authenticating", detail: "Mobile connection opened; verifying sync key and vault", address: remoteAddress });
      void this.write(socket, hello(this.options));
      socket.on("message", (data, isBinary) => {
        if (isBinary) return socket.close(1003, "Text frames required");
        const frame = decodeNodeFrame(data);
        this.metrics.webSocketFramesReceived += 1;
        this.metrics.webSocketBytesReceived += byteLength(frame);
        void this.codec.decode(frame).then((message) => {
          if (message.type === "hello") {
            const rejection = this.helloRejection(message);
            if (rejection) {
              this.emit("state", { id: "mobile-bridge", label: "Mobile bridge", phase: "error", detail: rejection, address: remoteAddress });
              return socket.close(1008, rejection);
            }
            peerId = message.deviceId;
            const existing = this.peers.get(peerId);
            if (existing && existing.socket !== socket) existing.socket.close(1000, "Reconnected");
            this.peers.set(peerId, { socket, deviceName: message.deviceName });
            this.emit("peerConnected", peerId, message.deviceName, { transport: "mobile-bridge", address: remoteAddress });
            this.emit("state", { id: "mobile-bridge", label: "Mobile bridge", phase: "connected", detail: `Connected to ${message.deviceName}`, address: remoteAddress });
          } else if (peerId) {
            this.emit("message", peerId, message);
          }
        }).catch((error: unknown) => {
          this.report("Rejected invalid mobile frame", error);
          socket.close(1008, "Encrypted frame rejected");
        });
      });
      socket.on("close", (code, reason) => {
        if (peerId && this.peers.get(peerId)?.socket === socket) {
          this.peers.delete(peerId);
          this.emit("peerDisconnected", peerId);
          if (this.peers.size === 0) this.emit("state", { id: "mobile-bridge", label: "Mobile bridge", phase: "listening", detail: `Waiting for mobile devices on port ${this.listeningPort}` });
        } else if (!peerId) {
          const detail = reason.length > 0 ? `Pairing handshake closed: ${reason.toString()}` : `Pairing handshake closed before authentication (code ${code})`;
          this.emit("state", { id: "mobile-bridge", label: "Mobile bridge", phase: "error", detail, address: remoteAddress });
        }
      });
      socket.on("error", (error) => this.report("Mobile WebSocket error", error));
    });
    this.server.on("error", (error) => this.report("Mobile bridge error", error));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("listening", resolve);
      this.server!.once("error", reject);
    });
    const address = this.server.address();
    this.listeningPort = typeof address === "object" && address ? address.port : this.options.port;
    const listenAddress = this.options.listenHost ?? "all local interfaces";
    this.emit("state", { id: "mobile-bridge", label: "Mobile bridge", phase: "listening", detail: `Waiting on ${listenAddress}:${this.listeningPort}` });
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const peer of this.peers.values()) peer.socket.close(1001, "Plugin stopped");
    this.peers.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    this.emit("state", { id: "mobile-bridge", label: "Mobile bridge", phase: "stopped", detail: "Mobile bridge stopped" });
  }

  send(peerId: string, message: SyncMessage): boolean {
    const peer = this.peers.get(peerId);
    if (!peer || peer.socket.readyState !== peer.socket.OPEN) return false;
    const previous = this.writeQueues.get(peer.socket) ?? Promise.resolve();
    const next = previous.then(async () => this.write(peer.socket, message)).catch((error: unknown) => this.report("Could not send mobile frame", error));
    this.writeQueues.set(peer.socket, next);
    return true;
  }

  async waitForDrain(peerId: string): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    await this.writeQueues.get(peer.socket);
    while (peer.socket.readyState === peer.socket.OPEN && peer.socket.bufferedAmount > 512 * 1024) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 10));
    }
  }

  broadcast(message: SyncMessage): number {
    let count = 0;
    for (const peerId of this.peers.keys()) if (this.send(peerId, message)) count += 1;
    return count;
  }

  private helloRejection(message: Extract<SyncMessage, { type: "hello" }>): string | null {
    if (message.protocol !== PROTOCOL_VERSION) return `Plugin versions are incompatible (phone protocol ${message.protocol}, computer protocol ${PROTOCOL_VERSION})`;
    if (message.vaultId !== this.options.vaultId) return "Sync key or vault name does not match this computer";
    if (message.deviceId === this.options.deviceId) return "Both devices are using the same device identity";
    return null;
  }

  private async write(socket: NodeWebSocket, message: SyncMessage): Promise<void> {
    if (socket.readyState !== socket.OPEN) return;
    const frame = await this.codec.encode(message);
    if (socket.readyState !== socket.OPEN) return;
    await new Promise<void>((resolve, reject) => socket.send(frame, (error) => error ? reject(error) : resolve()));
    this.metrics.webSocketFramesSent += 1;
    this.metrics.webSocketBytesSent += byteLength(frame);
  }

  private report(message: string, error?: unknown): void {
    this.options.logger?.(message, error);
    const detail = error instanceof Error ? `${message}: ${error.message}` : message;
    this.emit("state", { id: "mobile-bridge", label: "Mobile bridge", phase: "error", detail });
  }
}

export class MobileWebSocketTransport extends SimpleEventEmitter implements SyncTransport {
  readonly metrics = createMetrics();
  private readonly codec: WebEncryptedCodec;
  private socket: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private reconnectDelayMs: number;
  private active = false;
  private peerId: string | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private lastFailure = "";

  constructor(private readonly options: WebSocketTransportOptions) {
    super();
    this.codec = new WebEncryptedCodec(options.key);
    this.reconnectDelayMs = options.reconnectMs ?? 1500;
  }

  get peerCount(): number {
    return this.peerId ? 1 : 0;
  }

  async start(): Promise<void> {
    this.active = true;
    if (!this.options.host?.trim()) {
      this.emit("state", { id: "mobile-client", label: "Desktop connection", phase: "error", detail: "Enter the desktop LAN address in MeshSync settings" });
    }
    this.connectNow();
  }

  async stop(): Promise<void> {
    this.active = false;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, "Plugin stopped");
    this.clearPeer();
    this.emit("state", { id: "mobile-client", label: "Desktop connection", phase: "stopped", detail: "Mobile connection stopped" });
  }

  reconnectNow(): void {
    if (!this.active || this.socket?.readyState === WebSocket.OPEN || this.socket?.readyState === WebSocket.CONNECTING) return;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.connectNow();
  }

  send(peerId: string, message: SyncMessage): boolean {
    if (peerId !== this.peerId || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.writeQueue = this.writeQueue.then(async () => this.write(message)).catch((error: unknown) => this.report("Could not send desktop frame", error));
    return true;
  }

  async waitForDrain(peerId: string): Promise<void> {
    if (peerId !== this.peerId) return;
    await this.writeQueue;
    const socket = this.socket;
    while (socket?.readyState === WebSocket.OPEN && socket.bufferedAmount > 512 * 1024) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 10));
    }
  }

  broadcast(message: SyncMessage): number {
    return this.peerId && this.send(this.peerId, message) ? 1 : 0;
  }

  private connectNow(): void {
    const host = this.options.host?.trim();
    if (!this.active || !host || this.socket?.readyState === WebSocket.OPEN || this.socket?.readyState === WebSocket.CONNECTING) return;
    this.emit("state", { id: "mobile-client", label: "Desktop connection", phase: "connecting", detail: `Connecting to ${host}:${this.options.port}`, address: host });
    const socket = new WebSocket(`ws://${host}:${this.options.port}`);
    this.socket = socket;
    socket.addEventListener("open", () => {
      this.reconnectDelayMs = this.options.reconnectMs ?? 1500;
      this.lastFailure = "";
      this.emit("state", { id: "mobile-client", label: "Desktop connection", phase: "authenticating", detail: "TCP connected; verifying sync key and vault", address: host });
      void this.write(hello(this.options));
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      this.metrics.webSocketFramesReceived += 1;
      this.metrics.webSocketBytesReceived += byteLength(event.data);
      void this.codec.decode(event.data).then((message) => {
        if (message.type === "hello") {
          const rejection = this.helloRejection(message);
          if (rejection) {
            this.lastFailure = rejection;
            this.emit("state", { id: "mobile-client", label: "Desktop connection", phase: "error", detail: rejection, address: host });
            return socket.close(1008, rejection);
          }
          const firstConnection = this.peerId !== message.deviceId;
          this.peerId = message.deviceId;
          if (firstConnection) this.emit("peerConnected", message.deviceId, message.deviceName, { transport: "mobile-client", address: host });
          this.emit("state", { id: "mobile-client", label: "Desktop connection", phase: "connected", detail: `Connected to ${message.deviceName}`, address: host });
        } else if (this.peerId) {
          this.emit("message", this.peerId, message);
        }
      }).catch((error: unknown) => {
        this.report("Rejected invalid desktop frame", error);
        socket.close(1008, "Encrypted frame rejected");
      });
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearPeer();
      const reason = this.lastFailure ? `${this.lastFailure}. ` : "";
      this.emit("state", { id: "mobile-client", label: "Desktop connection", phase: "reconnecting", detail: `${reason}Retrying in ${Math.round(this.reconnectDelayMs / 1000)} seconds. If a VPN is active, allow local-network traffic.`, address: host });
      this.scheduleReconnect();
    });
    socket.addEventListener("error", () => socket.close());
  }

  private scheduleReconnect(): void {
    if (!this.active || this.reconnectTimer) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connectNow();
    }, this.reconnectDelayMs);
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
  }

  private clearPeer(): void {
    if (!this.peerId) return;
    const previous = this.peerId;
    this.peerId = null;
    this.emit("peerDisconnected", previous);
  }

  private helloRejection(message: Extract<SyncMessage, { type: "hello" }>): string | null {
    if (message.protocol !== PROTOCOL_VERSION) return `Plugin versions are incompatible (computer protocol ${message.protocol}, phone protocol ${PROTOCOL_VERSION})`;
    if (message.vaultId !== this.options.vaultId) return "Sync key or vault name does not match the computer";
    if (message.deviceId === this.options.deviceId) return "Both devices are using the same device identity";
    return null;
  }

  private async write(message: SyncMessage): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const frame = await this.codec.encode(message);
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(frame);
    this.metrics.webSocketFramesSent += 1;
    this.metrics.webSocketBytesSent += byteLength(frame);
  }

  private report(message: string, error?: unknown): void {
    this.options.logger?.(message, error);
    this.emit("state", { id: "mobile-client", label: "Desktop connection", phase: "error", detail: message, address: this.options.host });
  }
}
