import { describe, expect, it } from "vitest";
import { SyncEngine } from "../src/syncEngine";
import { DesktopLanTransport } from "../src/transport/desktopLanTransport";
import type { FileSummary, SyncPathFilter, SyncStorage, TransferredFile } from "../src/types";
import { arrayBufferToBase64, deriveWebKey, sha256Bytes } from "../src/webCrypto";

class MemoryStorage implements SyncStorage {
  readonly files = new Map<string, TransferredFile>();

  isIgnored(): boolean {
    return false;
  }

  getFilter(): SyncPathFilter {
    return { mode: "all", includedPaths: [], excludedPaths: [] };
  }

  async listFiles(): Promise<FileSummary[]> {
    return [...this.files.values()].map(({ path, size, mtime }) => ({ path, size, mtime }));
  }

  async readFile(path: string): Promise<TransferredFile | null> {
    return this.files.get(path) ?? null;
  }

  async writeFile(file: TransferredFile): Promise<void> {
    this.files.set(file.path, { ...file });
  }

  async quarantineFile(path: string): Promise<boolean> {
    return this.files.delete(path);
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
    if (performance.now() - started > timeoutMs) throw new Error("Timed out waiting for LAN sync state");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return performance.now() - started;
}

describe("two desktop peers", () => {
  it("auto-discovers and pushes a changed file within one second", async () => {
    const key = await deriveWebKey("integration shared key 1234");
    const discoveryPort = 45000 + (process.pid % 1000);
    const common = {
      key,
      vaultId: "integration-vault",
      tcpPort: 0,
      discoveryPort,
      multicastGroup: "239.255.77.77",
      discoveryIntervalMs: 500
    };
    const transportA = new DesktopLanTransport({ ...common, deviceId: "device-a", deviceName: "Mac" });
    const transportB = new DesktopLanTransport({ ...common, deviceId: "device-b", deviceName: "Windows" });
    const storageA = new MemoryStorage();
    const storageB = new MemoryStorage();
    const engineA = new SyncEngine(transportA, storageA, { deviceId: "device-a", debounceMs: 80, maxFileBytes: 1024 * 1024 });
    const engineB = new SyncEngine(transportB, storageB, { deviceId: "device-b", debounceMs: 80, maxFileBytes: 1024 * 1024 });

    try {
      await engineB.start();
      await engineA.start();
      const discoveryMs = await waitFor(() => transportA.peerCount === 1 && transportB.peerCount === 1);
      await storageA.setText("即時測試.md", "hello from Mac");
      const changedAt = performance.now();
      engineA.notifyLocalChange("即時測試.md");
      await waitFor(() => storageB.files.get("即時測試.md")?.sha256 === storageA.files.get("即時測試.md")?.sha256);
      const syncMs = performance.now() - changedAt;

      expect(discoveryMs).toBeLessThan(2000);
      expect(syncMs).toBeLessThan(1000);
      expect(transportA.metrics.discoveryPacketsSent).toBeGreaterThan(0);
      expect(transportA.metrics.tcpFramesSent).toBeGreaterThan(0);
      console.info(JSON.stringify({ discoveryMs, syncMs, transportA: transportA.metrics, transportB: transportB.metrics }));
    } finally {
      await Promise.all([engineA.stop(), engineB.stop()]);
    }
  }, 10_000);

  it("catches up a peer that joins with an empty vault", async () => {
    const key = await deriveWebKey("integration shared key 5678");
    const discoveryPort = 46000 + (process.pid % 1000);
    const common = {
      key,
      vaultId: "catch-up-vault",
      tcpPort: 0,
      discoveryPort,
      multicastGroup: "239.255.77.77",
      discoveryIntervalMs: 500
    };
    const transportA = new DesktopLanTransport({ ...common, deviceId: "device-a", deviceName: "Mac" });
    const transportB = new DesktopLanTransport({ ...common, deviceId: "device-b", deviceName: "Home PC" });
    const storageA = new MemoryStorage();
    const storageB = new MemoryStorage();
    await storageA.setText("history/older-note.md", "already present on the current device", Date.now() - 10_000);
    const engineA = new SyncEngine(transportA, storageA, { deviceId: "device-a", debounceMs: 80, maxFileBytes: 1024 * 1024 });
    const engineB = new SyncEngine(transportB, storageB, { deviceId: "device-b", debounceMs: 80, maxFileBytes: 1024 * 1024 });

    try {
      await engineB.start();
      await engineA.start();
      const catchUpMs = await waitFor(() => storageB.files.has("history/older-note.md"));
      expect(storageB.files.get("history/older-note.md")?.sha256).toBe(storageA.files.get("history/older-note.md")?.sha256);
      expect(catchUpMs).toBeLessThan(2000);
    } finally {
      await Promise.all([engineA.stop(), engineB.stop()]);
    }
  }, 10_000);
});
