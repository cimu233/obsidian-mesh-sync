import { SimpleEventEmitter } from "../events";
import type { SyncMessage, SyncTransport, TransportMetrics } from "../types";

function emptyMetrics(): TransportMetrics {
  return {
    discoveryPacketsSent: 0, discoveryPacketsReceived: 0, discoveryBytesSent: 0, discoveryBytesReceived: 0,
    tcpFramesSent: 0, tcpFramesReceived: 0, tcpBytesSent: 0, tcpBytesReceived: 0,
    webSocketFramesSent: 0, webSocketFramesReceived: 0, webSocketBytesSent: 0, webSocketBytesReceived: 0
  };
}

export class TransportHub extends SimpleEventEmitter implements SyncTransport {
  private readonly routes = new Map<string, SyncTransport>();

  constructor(private readonly transports: SyncTransport[]) {
    super();
  }

  get metrics(): TransportMetrics {
    const total = emptyMetrics();
    for (const transport of this.transports) {
      for (const key of Object.keys(total) as (keyof TransportMetrics)[]) total[key] += transport.metrics[key];
    }
    return total;
  }

  get peerCount(): number {
    return this.routes.size;
  }

  async start(): Promise<void> {
    for (const transport of this.transports) {
      transport.on("peerConnected", (peerId: string, deviceName: string) => {
        this.routes.set(peerId, transport);
        this.emit("peerConnected", peerId, deviceName);
      });
      transport.on("peerDisconnected", (peerId: string) => {
        if (this.routes.get(peerId) === transport) this.routes.delete(peerId);
        this.emit("peerDisconnected", peerId);
      });
      transport.on("message", (peerId: string, message: SyncMessage) => this.emit("message", peerId, message));
    }
    await Promise.all(this.transports.map(async (transport) => transport.start()));
  }

  async stop(): Promise<void> {
    this.routes.clear();
    await Promise.all(this.transports.map(async (transport) => transport.stop()));
  }

  send(peerId: string, message: SyncMessage): boolean {
    return this.routes.get(peerId)?.send(peerId, message) ?? false;
  }

  broadcast(message: SyncMessage): number {
    return this.transports.reduce((count, transport) => count + transport.broadcast(message), 0);
  }
}
