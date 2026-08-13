import type dgram from "node:dgram";
import type net from "node:net";
import type { Buffer as NodeBuffer } from "node:buffer";
import { EncryptedCodec, signDiscovery, verifyDiscovery } from "../crypto";
import { SimpleEventEmitter } from "../events";
import { LineFrameDecoder } from "../protocol";
import { PROTOCOL_VERSION, type DiscoveryPacket, type SyncMessage, type SyncTransport, type TransportMetrics } from "../types";

declare const require: NodeJS.Require;
const dgramModule = require("node:dgram") as typeof import("node:dgram");
const netModule = require("node:net") as typeof import("node:net");
const { Buffer: DesktopBuffer } = require("node:buffer") as typeof import("node:buffer");

export interface DesktopTransportOptions {
  deviceId: string;
  deviceName: string;
  vaultId: string;
  key: NodeBuffer;
  tcpPort: number;
  discoveryPort: number;
  multicastGroup: string;
  discoveryIntervalMs?: number;
  logger?: (message: string, error?: unknown) => void;
}

interface PeerConnection {
  socket: net.Socket;
  deviceName: string;
}

export class DesktopLanTransport extends SimpleEventEmitter implements SyncTransport {
  private readonly codec: EncryptedCodec;
  private readonly peers = new Map<string, PeerConnection>();
  private readonly connecting = new Set<string>();
  private tcpServer: net.Server | null = null;
  private udpSocket: dgram.Socket | null = null;
  private discoveryTimer: ReturnType<typeof setInterval> | null = null;
  private startupTimers: ReturnType<typeof setTimeout>[] = [];
  private listeningTcpPort = 0;
  readonly metrics: TransportMetrics = {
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

  constructor(private readonly options: DesktopTransportOptions) {
    super();
    this.codec = new EncryptedCodec(options.key);
  }

  get tcpPort(): number {
    return this.listeningTcpPort;
  }

  get peerCount(): number {
    return this.peers.size;
  }

  async start(): Promise<void> {
    if (this.tcpServer || this.udpSocket) return;
    await this.startTcp();
    await this.startDiscovery();
  }

  async stop(): Promise<void> {
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.discoveryTimer = null;
    for (const timer of this.startupTimers) clearTimeout(timer);
    this.startupTimers = [];
    for (const peer of this.peers.values()) peer.socket.destroy();
    this.peers.clear();
    this.connecting.clear();

    const udp = this.udpSocket;
    this.udpSocket = null;
    if (udp) await new Promise<void>((resolve) => udp.close(() => resolve()));

    const server = this.tcpServer;
    this.tcpServer = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  send(peerId: string, message: SyncMessage): boolean {
    const peer = this.peers.get(peerId);
    if (!peer) return false;
    return this.writeMessage(peer.socket, message);
  }

  broadcast(message: SyncMessage): number {
    let sent = 0;
    for (const peer of this.peers.values()) if (this.writeMessage(peer.socket, message)) sent += 1;
    return sent;
  }

  connectToPeer(address: string, port: number, expectedDeviceId?: string): void {
    const connectionKey = expectedDeviceId ?? `${address}:${port}`;
    if (expectedDeviceId && this.peers.has(expectedDeviceId)) return;
    if (this.connecting.has(connectionKey)) return;
    this.connecting.add(connectionKey);
    const socket = netModule.createConnection({ host: address, port });
    this.attachSocket(socket, connectionKey);
    socket.once("connect", () => this.writeHello(socket));
  }

  private async startTcp(): Promise<void> {
    this.tcpServer = netModule.createServer((socket) => {
      this.attachSocket(socket);
      this.writeHello(socket);
    });
    this.tcpServer.on("error", (error) => this.report("TCP server error", error));
    await new Promise<void>((resolve, reject) => {
      this.tcpServer!.once("error", reject);
      this.tcpServer!.listen(this.options.tcpPort, "0.0.0.0", () => {
        this.tcpServer!.off("error", reject);
        const address = this.tcpServer!.address();
        this.listeningTcpPort = typeof address === "object" && address ? address.port : this.options.tcpPort;
        resolve();
      });
    });
  }

  private async startDiscovery(): Promise<void> {
    this.udpSocket = dgramModule.createSocket({ type: "udp4", reuseAddr: true });
    this.udpSocket.on("error", (error) => this.report("UDP discovery error", error));
    this.udpSocket.on("message", (message, remote) => this.handleDiscovery(message, remote.address));
    await new Promise<void>((resolve, reject) => {
      this.udpSocket!.once("error", reject);
      this.udpSocket!.bind(this.options.discoveryPort, () => {
        this.udpSocket!.off("error", reject);
        try {
          this.udpSocket!.addMembership(this.options.multicastGroup);
          this.udpSocket!.setMulticastTTL(1);
          this.udpSocket!.setMulticastLoopback(true);
          resolve();
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    for (const delay of [0, 250, 1000]) {
      this.startupTimers.push(setTimeout(() => this.announce(), delay));
    }
    this.discoveryTimer = setInterval(() => this.announce(), this.options.discoveryIntervalMs ?? 5000);
  }

  private announce(): void {
    if (!this.udpSocket) return;
    const body: Omit<DiscoveryPacket, "signature"> = {
      type: "cimu-lan-sync-discovery",
      protocol: PROTOCOL_VERSION,
      deviceId: this.options.deviceId,
      deviceName: this.options.deviceName,
      vaultId: this.options.vaultId,
      tcpPort: this.listeningTcpPort,
      sentAt: Date.now()
    };
    const bytes = DesktopBuffer.from(JSON.stringify(signDiscovery(body, this.options.key)), "utf8");
    this.udpSocket.send(bytes, this.options.discoveryPort, this.options.multicastGroup, (error) => {
      if (error) return this.report("Discovery send failed", error);
      this.metrics.discoveryPacketsSent += 1;
      this.metrics.discoveryBytesSent += bytes.length;
    });
  }

  private handleDiscovery(message: NodeBuffer, address: string): void {
    this.metrics.discoveryPacketsReceived += 1;
    this.metrics.discoveryBytesReceived += message.length;
    try {
      const packet = JSON.parse(message.toString("utf8")) as DiscoveryPacket;
      if (packet.type !== "cimu-lan-sync-discovery" || packet.protocol !== PROTOCOL_VERSION) return;
      if (packet.deviceId === this.options.deviceId || packet.vaultId !== this.options.vaultId) return;
      if (Math.abs(Date.now() - packet.sentAt) > 30_000 || !verifyDiscovery(packet, this.options.key)) return;
      if (this.options.deviceId < packet.deviceId) this.connectToPeer(address, packet.tcpPort, packet.deviceId);
    } catch (error) {
      this.report("Ignored invalid discovery packet", error);
    }
  }

  private attachSocket(socket: net.Socket, connectionKey?: string): void {
    const decoder = new LineFrameDecoder();
    let peerId: string | null = null;
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10_000);
    socket.on("data", (chunk) => {
      this.metrics.tcpBytesReceived += chunk.length;
      try {
        for (const frame of decoder.push(chunk)) {
          this.metrics.tcpFramesReceived += 1;
          const message = this.codec.decode(frame);
          if (message.type === "hello") {
            if (message.protocol !== PROTOCOL_VERSION || message.vaultId !== this.options.vaultId || message.deviceId === this.options.deviceId) {
              socket.destroy();
              return;
            }
            peerId = message.deviceId;
            if (!this.registerPeer(message.deviceId, message.deviceName, socket)) return;
          } else if (peerId) {
            this.emit("message", peerId, message);
          }
        }
      } catch (error) {
        this.report("Rejected invalid encrypted frame", error);
        socket.destroy();
      }
    });
    socket.on("error", (error) => this.report("Peer socket error", error));
    socket.on("close", () => {
      if (connectionKey) this.connecting.delete(connectionKey);
      if (peerId && this.peers.get(peerId)?.socket === socket) {
        this.peers.delete(peerId);
        this.emit("peerDisconnected", peerId);
      }
    });
  }

  private registerPeer(peerId: string, deviceName: string, socket: net.Socket): boolean {
    const existing = this.peers.get(peerId);
    if (existing && existing.socket !== socket) {
      socket.destroy();
      return false;
    }
    if (!existing) {
      this.peers.set(peerId, { socket, deviceName });
      this.connecting.delete(peerId);
      this.emit("peerConnected", peerId, deviceName);
    }
    return true;
  }

  private writeHello(socket: net.Socket): void {
    this.writeMessage(socket, {
      type: "hello",
      protocol: PROTOCOL_VERSION,
      deviceId: this.options.deviceId,
      deviceName: this.options.deviceName,
      vaultId: this.options.vaultId
    });
  }

  private writeMessage(socket: net.Socket, message: SyncMessage): boolean {
    if (socket.destroyed) return false;
    const frame = this.codec.encode(message);
    this.metrics.tcpFramesSent += 1;
    this.metrics.tcpBytesSent += frame.length;
    socket.write(frame);
    return true;
  }

  private report(message: string, error?: unknown): void {
    this.options.logger?.(message, error);
  }
}
