import { describe, expect, it } from "vitest";
import { DesktopLanTransport } from "../src/transport/desktopLanTransport";
import { deriveWebKey } from "../src/webCrypto";

describe("idle network traffic", () => {
  it("uses a small startup burst followed by one discovery packet every five seconds", async () => {
    const key = await deriveWebKey("traffic check shared key 1234");
    const discoveryPort = 47000 + (process.pid % 1000);
    const common = {
      key,
      vaultId: "traffic-vault",
      tcpPort: 0,
      discoveryPort,
      multicastGroup: "239.255.77.77"
    };
    const transportA = new DesktopLanTransport({ ...common, deviceId: "traffic-a", deviceName: "Mac" });
    const transportB = new DesktopLanTransport({ ...common, deviceId: "traffic-b", deviceName: "Windows" });
    try {
      await transportA.start();
      await transportB.start();
      await new Promise((resolve) => setTimeout(resolve, 5200));
      expect(transportA.peerCount).toBe(1);
      expect(transportB.peerCount).toBe(1);
      expect(transportA.metrics.discoveryPacketsSent).toBe(4);
      expect(transportB.metrics.discoveryPacketsSent).toBe(4);
      expect(transportA.metrics.discoveryBytesSent).toBeLessThan(1024);
      expect(transportB.metrics.discoveryBytesSent).toBeLessThan(1024);
      console.info(JSON.stringify({ idleSeconds: 5.2, transportA: transportA.metrics, transportB: transportB.metrics }));
    } finally {
      await Promise.all([transportA.stop(), transportB.stop()]);
    }
  }, 10_000);
});
