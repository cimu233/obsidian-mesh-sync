import { SimpleEventEmitter } from "../events";
import { Platform } from "obsidian";
import { LineFrameDecoder } from "../protocol";
import { PROTOCOL_VERSION, type DiscoveryPacket, type SyncMessage, type SyncTransport, type TransportMetrics } from "../types";
import { signText, verifyText, WebEncryptedCodec } from "../webCrypto";
import { physicalLanInterfaces, sameIpv4Subnet, type LanInterface } from "../lanNetwork";

async function loadDesktopModules() {
  if (!Platform.isDesktop) throw new Error("Desktop LAN transport is unavailable on mobile");
  const dgram = require("node:dgram") as typeof import("node:dgram");
  const net = require("node:net") as typeof import("node:net");
  const os = require("node:os") as typeof import("node:os");
  return { dgram, net, os };
}

type DesktopModules = Awaited<ReturnType<typeof loadDesktopModules>>;
type TcpSocket = ReturnType<DesktopModules["net"]["createConnection"]>;
type TcpServer = ReturnType<DesktopModules["net"]["createServer"]>;
type UdpSocket = ReturnType<DesktopModules["dgram"]["createSocket"]>;

export interface DesktopTransportOptions {
  deviceId: string;
  deviceName: string;
  vaultId: string;
  key: CryptoKey;
  tcpPort: number;
  discoveryPort: number;
  multicastGroup: string;
  lanInterface?: LanInterface;
  discoveryIntervalMs?: number;
  logger?: (message: string, error?: unknown) => void;
}

interface PeerConnection {
  socket: TcpSocket;
  deviceName: string;
}

function discoveryBody(packet: Omit<DiscoveryPacket, "signature">): string {
  return [packet.type, packet.protocol, packet.deviceId, packet.deviceName, packet.vaultId, packet.tcpPort, packet.sentAt].join("|");
}

export class DesktopLanTransport extends SimpleEventEmitter implements SyncTransport {
  private readonly codec: WebEncryptedCodec;
  private readonly peers = new Map<string, PeerConnection>();
  private readonly connecting = new Set<string>();
  private readonly writeQueues = new WeakMap<TcpSocket, Promise<void>>();
  private modules: DesktopModules | null = null;
  private tcpServer: TcpServer | null = null;
  private udpSocket: UdpSocket | null = null;
  private discoveryTimer: number | null = null;
  private startupTimers: number[] = [];
  private listeningTcpPort = 0;
  private directedBroadcastAddress: string | null = null;
  private activeLanInterface: LanInterface | null = null;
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
    this.codec = new WebEncryptedCodec(options.key);
  }

  get tcpPort(): number {
    return this.listeningTcpPort;
  }

  get peerCount(): number {
    return this.peers.size;
  }

  async start(): Promise<void> {
    if (this.tcpServer || this.udpSocket) return;
    this.emit("state", { id: "desktop-lan", label: "Desktop LAN discovery", phase: "starting", detail: "Opening TCP transfer and UDP discovery ports" });
    this.modules = await loadDesktopModules();
    await this.startTcp();
    await this.startDiscovery();
    this.emit("state", { id: "desktop-lan", label: "Desktop LAN discovery", phase: "scanning", detail: `Scanning on UDP ${this.options.discoveryPort}; transfers use TCP ${this.listeningTcpPort}` });
  }

  async stop(): Promise<void> {
    if (this.discoveryTimer) window.clearInterval(this.discoveryTimer);
    this.discoveryTimer = null;
    for (const timer of this.startupTimers) window.clearTimeout(timer);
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
    this.modules = null;
    this.activeLanInterface = null;
    this.directedBroadcastAddress = null;
    this.emit("state", { id: "desktop-lan", label: "Desktop LAN discovery", phase: "stopped", detail: "Desktop discovery stopped" });
  }

  send(peerId: string, message: SyncMessage): boolean {
    const peer = this.peers.get(peerId);
    if (!peer) return false;
    return this.writeMessage(peer.socket, message);
  }

  async waitForDrain(peerId: string): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    await this.writeQueues.get(peer.socket);
    if (!peer.socket.destroyed && peer.socket.writableNeedDrain) {
      await new Promise<void>((resolve) => peer.socket.once("drain", resolve));
    }
  }

  broadcast(message: SyncMessage): number {
    let sent = 0;
    for (const peer of this.peers.values()) if (this.writeMessage(peer.socket, message)) sent += 1;
    return sent;
  }

  connectToPeer(address: string, port: number, expectedDeviceId?: string): void {
    if (!this.modules) return;
    const connectionKey = expectedDeviceId ?? `${address}:${port}`;
    if (expectedDeviceId && this.peers.has(expectedDeviceId)) return;
    if (this.connecting.has(connectionKey)) return;
    this.connecting.add(connectionKey);
    if (this.activeLanInterface && !sameIpv4Subnet(this.activeLanInterface.address, address, this.activeLanInterface.netmask)) return;
    const socket = this.modules.net.createConnection({ host: address, port, family: 4, localAddress: this.activeLanInterface?.address });
    this.attachSocket(socket, connectionKey);
    socket.once("connect", () => this.writeHello(socket));
  }

  private async startTcp(): Promise<void> {
    if (!this.modules) throw new Error("Desktop network modules are unavailable");
    this.tcpServer = this.modules.net.createServer((socket) => {
      this.attachSocket(socket);
      this.writeHello(socket);
    });
    this.tcpServer.on("error", (error) => this.report("TCP server error", error));
    await new Promise<void>((resolve, reject) => {
      this.tcpServer!.once("error", reject);
      this.tcpServer!.listen(this.options.tcpPort, this.options.lanInterface?.address ?? "0.0.0.0", () => {
        this.tcpServer!.off("error", reject);
        const address = this.tcpServer!.address();
        this.listeningTcpPort = typeof address === "object" && address ? address.port : this.options.tcpPort;
        resolve();
      });
    });
  }

  private async startDiscovery(): Promise<void> {
    if (!this.modules) throw new Error("Desktop network modules are unavailable");
    this.udpSocket = this.modules.dgram.createSocket({ type: "udp4", reuseAddr: true });
    this.udpSocket.on("error", (error) => this.report("UDP discovery error", error));
    this.udpSocket.on("message", (message, remote) => void this.handleDiscovery(message, remote.address));
    await new Promise<void>((resolve, reject) => {
      this.udpSocket!.once("error", reject);
      this.udpSocket!.bind(this.options.discoveryPort, () => {
        this.udpSocket!.off("error", reject);
        try {
          const localInterface = this.options.lanInterface ?? this.localLanInterface();
          if (localInterface) {
            this.activeLanInterface = localInterface;
            this.directedBroadcastAddress = localInterface.broadcast;
            this.udpSocket!.setBroadcast(true);
            this.udpSocket!.setMulticastInterface(localInterface.address);
            this.udpSocket!.addMembership(this.options.multicastGroup, localInterface.address);
          } else {
            this.udpSocket!.addMembership(this.options.multicastGroup);
          }
          this.udpSocket!.setMulticastTTL(1);
          this.udpSocket!.setMulticastLoopback(true);
          resolve();
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    for (const delay of [0, 250, 1000]) {
      this.startupTimers.push(window.setTimeout(() => void this.announce(), delay));
    }
    this.discoveryTimer = window.setInterval(() => void this.announce(), this.options.discoveryIntervalMs ?? 5000);
  }

  private localLanInterface(): LanInterface | null {
    if (!this.modules) return null;
    return physicalLanInterfaces(this.modules.os.networkInterfaces())[0] ?? null;
  }

  private async announce(): Promise<void> {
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
    const packet: DiscoveryPacket = { ...body, signature: await signText(this.options.key, discoveryBody(body)) };
    const bytes = new TextEncoder().encode(JSON.stringify(packet));
    this.sendDiscoveryPacket(bytes, this.options.multicastGroup, true);
  }

  private sendDiscoveryPacket(bytes: Uint8Array, address: string, allowBroadcastFallback: boolean): void {
    this.udpSocket?.send(bytes, this.options.discoveryPort, address, (error) => {
      if (error && allowBroadcastFallback && this.directedBroadcastAddress) {
        this.sendDiscoveryPacket(bytes, this.directedBroadcastAddress, false);
        return;
      }
      if (error) return this.report("Discovery send failed", error);
      this.metrics.discoveryPacketsSent += 1;
      this.metrics.discoveryBytesSent += bytes.length;
    });
  }

  private async handleDiscovery(message: Uint8Array, address: string): Promise<void> {
    this.metrics.discoveryPacketsReceived += 1;
    this.metrics.discoveryBytesReceived += message.length;
    try {
      if (this.activeLanInterface && !sameIpv4Subnet(this.activeLanInterface.address, address, this.activeLanInterface.netmask)) return;
      const packet = JSON.parse(new TextDecoder().decode(message)) as DiscoveryPacket;
      if (packet.type !== "cimu-lan-sync-discovery" || packet.protocol !== PROTOCOL_VERSION) return;
      if (packet.deviceId === this.options.deviceId || packet.vaultId !== this.options.vaultId) return;
      const { signature, ...body } = packet;
      if (Math.abs(Date.now() - packet.sentAt) > 30_000 || !await verifyText(this.options.key, discoveryBody(body), signature)) return;
      if (this.options.deviceId < packet.deviceId) this.connectToPeer(address, packet.tcpPort, packet.deviceId);
    } catch (error) {
      this.options.logger?.("Ignored invalid discovery packet", error);
    }
  }

  private attachSocket(socket: TcpSocket, connectionKey?: string): void {
    const decoder = new LineFrameDecoder();
    let peerId: string | null = null;
    let decodeQueue = Promise.resolve();
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 10_000);
    socket.on("data", (chunk) => {
      this.metrics.tcpBytesReceived += chunk.length;
      for (const frame of decoder.push(chunk)) {
        decodeQueue = decodeQueue.then(async () => {
          this.metrics.tcpFramesReceived += 1;
          const message = await this.codec.decode(new TextDecoder().decode(frame));
          if (message.type === "hello") {
            if (message.protocol !== PROTOCOL_VERSION || message.vaultId !== this.options.vaultId || message.deviceId === this.options.deviceId) {
              socket.destroy();
              return;
            }
            peerId = message.deviceId;
            this.registerPeer(message.deviceId, message.deviceName, socket);
          } else if (peerId) {
            this.emit("message", peerId, message);
          }
        }).catch((error: unknown) => {
          this.report("Rejected invalid encrypted frame", error);
          socket.destroy();
        });
      }
    });
    socket.on("error", (error) => this.report("Peer socket error", error));
    socket.on("close", () => {
      if (connectionKey) this.connecting.delete(connectionKey);
      if (peerId && this.peers.get(peerId)?.socket === socket) {
        this.peers.delete(peerId);
        this.emit("peerDisconnected", peerId);
        if (this.peers.size === 0) this.emit("state", { id: "desktop-lan", label: "Desktop LAN discovery", phase: "scanning", detail: `Scanning on UDP ${this.options.discoveryPort}; transfers use TCP ${this.listeningTcpPort}` });
      }
    });
  }

  private registerPeer(peerId: string, deviceName: string, socket: TcpSocket): void {
    const existing = this.peers.get(peerId);
    if (existing && existing.socket !== socket) {
      socket.destroy();
      return;
    }
    if (!existing) {
      this.peers.set(peerId, { socket, deviceName });
      this.connecting.delete(peerId);
      this.emit("peerConnected", peerId, deviceName, { transport: "desktop-lan", address: socket.remoteAddress });
      this.emit("state", { id: "desktop-lan", label: "Desktop LAN discovery", phase: "connected", detail: `Connected to ${deviceName}`, address: socket.remoteAddress });
    }
  }

  private writeHello(socket: TcpSocket): void {
    this.writeMessage(socket, {
      type: "hello",
      protocol: PROTOCOL_VERSION,
      deviceId: this.options.deviceId,
      deviceName: this.options.deviceName,
      vaultId: this.options.vaultId
    });
  }

  private writeMessage(socket: TcpSocket, message: SyncMessage): boolean {
    if (socket.destroyed) return false;
    const previous = this.writeQueues.get(socket) ?? Promise.resolve();
    const next = previous.then(async () => {
      const frame = new TextEncoder().encode(`${await this.codec.encode(message)}\n`);
      if (socket.destroyed) return;
      this.metrics.tcpFramesSent += 1;
      this.metrics.tcpBytesSent += frame.length;
      socket.write(frame);
    }).catch((error: unknown) => this.report("Could not write encrypted frame", error));
    this.writeQueues.set(socket, next);
    return true;
  }

  private report(message: string, error?: unknown): void {
    this.options.logger?.(message, error);
    const detail = error instanceof Error ? `${message}: ${error.message}` : message;
    this.emit("state", { id: "desktop-lan", label: "Desktop LAN discovery", phase: "error", detail });
  }
}
