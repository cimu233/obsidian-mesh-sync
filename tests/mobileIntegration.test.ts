import { describe, expect, it } from "vitest";
import { SyncEngine } from "../src/syncEngine";
import { DesktopWebSocketTransport, MobileWebSocketTransport } from "../src/transport/webSocketTransport";
import type { FileSummary, SyncStorage, TransferredFile } from "../src/types";
import { arrayBufferToBase64, deriveWebKey, deriveWebVaultId, sha256Bytes } from "../src/webCrypto";

class MemoryStorage implements SyncStorage {
  readonly files = new Map<string, TransferredFile>();

  async listFiles(): Promise<FileSummary[]> {
    return [...this.files.values()].map(({ path, size, mtime }) => ({ path, size, mtime }));
  }

  async readFile(path: string): Promise<TransferredFile | null> {
    return this.files.get(path) ?? null;
  }

  async writeFile(file: TransferredFile): Promise<void> {
    this.files.set(file.path, { ...file });
  }

  async setText(path: string, text: string, mtime = Date.now()): Promise<void> {
    const content = new TextEncoder().encode(text);
    this.files.set(path, {
      path,
      size: content.length,
      mtime,
      sha256: await sha256Bytes(content),
      contentBase64: arrayBufferToBase64(content.buffer)
    });
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<number> {
  const started = performance.now();
  while (!predicate()) {
    if (performance.now() - started > timeoutMs) throw new Error("Timed out waiting for mobile sync state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return performance.now() - started;
}

describe("mobile to desktop LAN bridge", () => {
  it("syncs live changes and catches up phone edits after reconnect", async () => {
    const key = await deriveWebKey("mobile integration shared key 1234");
    const vaultId = await deriveWebVaultId(key, "Integration vault");
    const desktopTransport = new DesktopWebSocketTransport({
      deviceId: "desktop-a", deviceName: "Mac", vaultId, key, port: 0
    });
    const desktopStorage = new MemoryStorage();
    const phoneStorage = new MemoryStorage();
    const desktopEngine = new SyncEngine(desktopTransport, desktopStorage, {
      deviceId: "desktop-a", debounceMs: 80, maxFileBytes: 1024 * 1024
    });
    let mobileTransport: MobileWebSocketTransport | null = null;
    let mobileEngine: SyncEngine | null = null;

    try {
      await desktopEngine.start();
      mobileTransport = new MobileWebSocketTransport({
        deviceId: "phone-a", deviceName: "Phone", vaultId, key,
        host: "127.0.0.1", port: desktopTransport.port, reconnectMs: 100
      });
      mobileEngine = new SyncEngine(mobileTransport, phoneStorage, {
        deviceId: "phone-a", debounceMs: 80, maxFileBytes: 1024 * 1024
      });
      await mobileEngine.start();
      await waitFor(() => desktopTransport.peerCount === 1 && mobileTransport?.peerCount === 1);

      await phoneStorage.setText("phone-live.md", "saved on phone");
      const liveStarted = performance.now();
      mobileEngine.notifyLocalChange("phone-live.md");
      await waitFor(() => desktopStorage.files.get("phone-live.md")?.sha256 === phoneStorage.files.get("phone-live.md")?.sha256);
      const liveSyncMs = performance.now() - liveStarted;
      expect(liveSyncMs).toBeLessThan(1000);

      await desktopStorage.setText("desktop-live.md", "saved on desktop");
      desktopEngine.notifyLocalChange("desktop-live.md");
      await waitFor(() => phoneStorage.files.get("desktop-live.md")?.sha256 === desktopStorage.files.get("desktop-live.md")?.sha256);

      await mobileEngine.stop();
      await phoneStorage.setText("phone-live.md", "edited away from home", Date.now() + 1000);
      expect(desktopStorage.files.get("phone-live.md")?.sha256).not.toBe(phoneStorage.files.get("phone-live.md")?.sha256);
      const reconnectStarted = performance.now();
      await mobileEngine.start();
      const reconnectCatchUpMs = await waitFor(() => desktopStorage.files.get("phone-live.md")?.sha256 === phoneStorage.files.get("phone-live.md")?.sha256);
      expect(reconnectCatchUpMs).toBeLessThan(2000);
      expect(desktopTransport.metrics.webSocketFramesReceived).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const idleFrames = desktopTransport.metrics.webSocketFramesReceived + desktopTransport.metrics.webSocketFramesSent;
      const idleBytes = desktopTransport.metrics.webSocketBytesReceived + desktopTransport.metrics.webSocketBytesSent;
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(desktopTransport.metrics.webSocketFramesReceived + desktopTransport.metrics.webSocketFramesSent).toBe(idleFrames);
      expect(desktopTransport.metrics.webSocketBytesReceived + desktopTransport.metrics.webSocketBytesSent).toBe(idleBytes);
      console.info(JSON.stringify({ liveSyncMs, reconnectCatchUpMs, desktop: desktopTransport.metrics, mobile: mobileTransport.metrics }));
    } finally {
      if (mobileEngine) await mobileEngine.stop();
      await desktopEngine.stop();
    }
  }, 15_000);
});
