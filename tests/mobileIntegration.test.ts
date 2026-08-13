import { describe, expect, it } from "vitest";
import { SyncEngine } from "../src/syncEngine";
import { DesktopWebSocketTransport, MobileWebSocketTransport } from "../src/transport/webSocketTransport";
import type { FileSummary, SyncMessage, SyncPathFilter, SyncStorage, TransferredFile } from "../src/types";
import { arrayBufferToBase64, deriveWebKey, deriveWebVaultId, sha256Bytes } from "../src/webCrypto";

class MemoryStorage implements SyncStorage {
  readonly files = new Map<string, TransferredFile>();
  readonly ignoredPrefixes = new Set<string>();

  isIgnored(path: string): boolean {
    return [...this.ignoredPrefixes].some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  }

  getFilter(): SyncPathFilter {
    return { mode: "all", includedPaths: [], excludedPaths: [...this.ignoredPrefixes] };
  }

  async listFiles(): Promise<FileSummary[]> {
    return [...this.files.values()].filter((file) => !this.isIgnored(file.path)).map(({ path, size, mtime }) => ({ path, size, mtime }));
  }

  async readFile(path: string): Promise<TransferredFile | null> {
    return this.isIgnored(path) ? null : this.files.get(path) ?? null;
  }

  async writeFile(file: TransferredFile): Promise<void> {
    if (!this.isIgnored(file.path)) this.files.set(file.path, { ...file });
  }

  async quarantineFile(path: string): Promise<boolean> {
    return this.isIgnored(path) ? false : this.files.delete(path);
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

class DropFirstAckMobileTransport extends MobileWebSocketTransport {
  droppedAcks = 0;

  override send(peerId: string, message: SyncMessage): boolean {
    if (message.type === "fileAck" && this.droppedAcks === 0) {
      this.droppedAcks += 1;
      return true;
    }
    return super.send(peerId, message);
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
  it("lets a newly paired phone receive desktop files without uploading old phone paths", async () => {
    const key = await deriveWebKey("safe pairing shared key 1234");
    const vaultId = await deriveWebVaultId(key, "Safe vault");
    const desktopTransport = new DesktopWebSocketTransport({ deviceId: "desktop-safe", deviceName: "Mac", vaultId, key, port: 0 });
    const desktopStorage = new MemoryStorage();
    const phoneStorage = new MemoryStorage();
    phoneStorage.ignoredPrefixes.add("Desktop-only");
    await desktopStorage.setText("Desktop-only/private.md", "must remain off the phone");
    await desktopStorage.setText("current/mac-note.md", "current desktop version", Date.now() + 1000);
    await phoneStorage.setText("old-phone-folder/legacy.md", "old phone path", Date.now() + 2000);
    const desktopEngine = new SyncEngine(desktopTransport, desktopStorage, { deviceId: "desktop-safe", debounceMs: 80, maxFileBytes: 1024 * 1024 });
    let mobileEngine: SyncEngine | null = null;
    try {
      await desktopEngine.start();
      const mobileTransport = new MobileWebSocketTransport({ deviceId: "phone-safe", deviceName: "Phone", vaultId, key, host: "127.0.0.1", port: desktopTransport.port, reconnectMs: 100 });
      let bootstrapComplete = false;
      mobileEngine = new SyncEngine(mobileTransport, phoneStorage, { deviceId: "phone-safe", debounceMs: 80, maxFileBytes: 1024 * 1024, allowOutgoingChanges: false, bootstrapPending: true });
      mobileEngine.on("bootstrapComplete", () => { bootstrapComplete = true; });
      await mobileEngine.start();
      await waitFor(() => phoneStorage.files.has("current/mac-note.md"));
      await waitFor(() => bootstrapComplete);
      expect(desktopStorage.files.has("old-phone-folder/legacy.md")).toBe(false);
      expect(phoneStorage.files.has("old-phone-folder/legacy.md")).toBe(false);
      expect(phoneStorage.files.has("current/mac-note.md")).toBe(true);
      expect(phoneStorage.files.has("Desktop-only/private.md")).toBe(false);

      await phoneStorage.setText("future/phone-note.md", "new work created on phone", Date.now() - 1000);
      mobileEngine.notifyLocalChange("future/phone-note.md");
      await waitFor(() => desktopStorage.files.has("future/phone-note.md"));
      phoneStorage.files.delete("future/phone-note.md");
      mobileEngine.notifyLocalDelete("future/phone-note.md");
      await waitFor(() => !desktopStorage.files.has("future/phone-note.md"));

      await phoneStorage.setText("future/phone-note.md", "stale copy from before deletion", Date.now() - 10_000);
      mobileEngine.notifyLocalChange("future/phone-note.md");
      await waitFor(() => !phoneStorage.files.has("future/phone-note.md"));
      expect(desktopStorage.files.has("future/phone-note.md")).toBe(false);
    } finally {
      if (mobileEngine) await mobileEngine.stop();
      await desktopEngine.stop();
    }
  }, 10_000);

  it("lets the user select the phone as the authoritative first-sync baseline", async () => {
    const key = await deriveWebKey("phone baseline shared key 1234");
    const vaultId = await deriveWebVaultId(key, "Phone baseline vault");
    const desktopTransport = new DesktopWebSocketTransport({ deviceId: "desktop-phone-base", deviceName: "Mac", vaultId, key, port: 0 });
    const desktopStorage = new MemoryStorage();
    const phoneStorage = new MemoryStorage();
    const path = "notes/shared.md";
    await desktopStorage.setText(path, "stale Mac copy with a misleading newer timestamp", Date.now() + 20_000);
    await desktopStorage.setText("old-mac-only/legacy.md", "not present on selected phone baseline", Date.now() + 30_000);
    await phoneStorage.setText(path, "selected phone baseline", Date.now() - 20_000);
    await phoneStorage.setText("phone-only/current.md", "current phone path", Date.now() - 10_000);
    const desktopEngine = new SyncEngine(desktopTransport, desktopStorage, { deviceId: "desktop-phone-base", debounceMs: 80, maxFileBytes: 1024 * 1024 });
    let mobileEngine: SyncEngine | null = null;
    try {
      await desktopEngine.start();
      const mobileTransport = new MobileWebSocketTransport({ deviceId: "phone-base", deviceName: "Phone", vaultId, key, host: "127.0.0.1", port: desktopTransport.port, reconnectMs: 100 });
      let bootstrapComplete = false;
      mobileEngine = new SyncEngine(mobileTransport, phoneStorage, {
        deviceId: "phone-base", debounceMs: 80, maxFileBytes: 1024 * 1024,
        allowOutgoingChanges: true, bootstrapPending: true, bootstrapSource: "mobile"
      });
      mobileEngine.on("bootstrapComplete", () => { bootstrapComplete = true; });
      await mobileEngine.start();
      await waitFor(() => desktopStorage.files.get(path)?.sha256 === phoneStorage.files.get(path)?.sha256);
      await waitFor(() => desktopStorage.files.has("phone-only/current.md"));
      await waitFor(() => bootstrapComplete);
      expect(desktopStorage.files.has("old-mac-only/legacy.md")).toBe(false);
    } finally {
      if (mobileEngine) await mobileEngine.stop();
      await desktopEngine.stop();
    }
  }, 10_000);

  it("resumes progress from files already present instead of restarting at one", async () => {
    const key = await deriveWebKey("resume progress shared key 1234");
    const vaultId = await deriveWebVaultId(key, "Resume vault");
    const desktopTransport = new DesktopWebSocketTransport({ deviceId: "resume-desktop", deviceName: "Mac", vaultId, key, port: 0 });
    const desktopStorage = new MemoryStorage();
    const phoneStorage = new MemoryStorage();
    const mtime = Date.now() - 10_000;
    for (let index = 0; index < 10; index += 1) {
      const path = `resume/file-${index}.md`;
      await desktopStorage.setText(path, `content-${index}`, mtime + index);
      if (index < 4) await phoneStorage.setText(path, `content-${index}`, mtime + index);
    }
    const desktopEngine = new SyncEngine(desktopTransport, desktopStorage, { deviceId: "resume-desktop", debounceMs: 80, maxFileBytes: 1024 * 1024 });
    let mobileEngine: SyncEngine | null = null;
    let progress: { total: number; alreadyResolved: number } | null = null;
    desktopEngine.on("transferStart", (_peerId: string, _name: string, direction: string, total: number, alreadyResolved: number) => {
      if (direction === "outgoing") progress = { total, alreadyResolved };
    });
    try {
      await desktopEngine.start();
      const mobileTransport = new MobileWebSocketTransport({ deviceId: "resume-phone", deviceName: "Phone", vaultId, key, host: "127.0.0.1", port: desktopTransport.port, reconnectMs: 100 });
      mobileEngine = new SyncEngine(mobileTransport, phoneStorage, { deviceId: "resume-phone", debounceMs: 80, maxFileBytes: 1024 * 1024 });
      await mobileEngine.start();
      await waitFor(() => phoneStorage.files.size === 10);
      expect(progress).toEqual({ total: 10, alreadyResolved: 4 });
    } finally {
      if (mobileEngine) await mobileEngine.stop();
      await desktopEngine.stop();
    }
  }, 10_000);

  it("honors a receiving-device whitelist containing one file", async () => {
    const key = await deriveWebKey("whitelist shared key 1234");
    const vaultId = await deriveWebVaultId(key, "Whitelist vault");
    const desktopTransport = new DesktopWebSocketTransport({ deviceId: "filter-desktop", deviceName: "Mac", vaultId, key, port: 0 });
    const desktopStorage = new MemoryStorage();
    const phoneStorage = new MemoryStorage();
    phoneStorage.getFilter = () => ({ mode: "include-only", includedPaths: ["sync-this.md"], excludedPaths: [] });
    phoneStorage.isIgnored = (path: string) => path !== "sync-this.md";
    await desktopStorage.setText("sync-this.md", "included");
    await desktopStorage.setText("skip-this.md", "excluded");
    const desktopEngine = new SyncEngine(desktopTransport, desktopStorage, { deviceId: "filter-desktop", debounceMs: 80, maxFileBytes: 1024 * 1024 });
    let mobileEngine: SyncEngine | null = null;
    try {
      await desktopEngine.start();
      const mobileTransport = new MobileWebSocketTransport({ deviceId: "filter-phone", deviceName: "Phone", vaultId, key, host: "127.0.0.1", port: desktopTransport.port, reconnectMs: 100 });
      mobileEngine = new SyncEngine(mobileTransport, phoneStorage, { deviceId: "filter-phone", debounceMs: 80, maxFileBytes: 1024 * 1024 });
      await mobileEngine.start();
      await waitFor(() => phoneStorage.files.has("sync-this.md"));
      expect(phoneStorage.files.has("skip-this.md")).toBe(false);
    } finally {
      if (mobileEngine) await mobileEngine.stop();
      await desktopEngine.stop();
    }
  }, 10_000);

  it("reports a non-portable path and continues with later files", async () => {
    const key = await deriveWebKey("portable path shared key 1234");
    const vaultId = await deriveWebVaultId(key, "Portable path vault");
    const desktopTransport = new DesktopWebSocketTransport({ deviceId: "portable-desktop", deviceName: "Mac", vaultId, key, port: 0 });
    const desktopStorage = new MemoryStorage();
    const phoneStorage = new MemoryStorage();
    const blockedPath = 'notes/"blocked"/first.md';
    await desktopStorage.setText(blockedPath, "cannot be created on mobile");
    await desktopStorage.setText("notes/valid/second.md", "must still arrive");
    const desktopEngine = new SyncEngine(desktopTransport, desktopStorage, { deviceId: "portable-desktop", debounceMs: 80, maxFileBytes: 1024 * 1024 });
    const failures: string[] = [];
    desktopEngine.on("fileSent", (path: string, _peerId: string, _name: string, _result: string, status: string) => {
      if (status === "failed") failures.push(path);
    });
    let mobileEngine: SyncEngine | null = null;
    let bootstrapComplete = false;
    try {
      await desktopEngine.start();
      const mobileTransport = new MobileWebSocketTransport({ deviceId: "portable-phone", deviceName: "Phone", vaultId, key, host: "127.0.0.1", port: desktopTransport.port, reconnectMs: 100 });
      mobileEngine = new SyncEngine(mobileTransport, phoneStorage, {
        deviceId: "portable-phone", debounceMs: 80, maxFileBytes: 1024 * 1024,
        allowOutgoingChanges: false, bootstrapPending: true, bootstrapSource: "desktop"
      });
      mobileEngine.on("bootstrapComplete", () => { bootstrapComplete = true; });
      await mobileEngine.start();
      await waitFor(() => phoneStorage.files.has("notes/valid/second.md"));
      await waitFor(() => bootstrapComplete);
      expect(phoneStorage.files.has(blockedPath)).toBe(false);
      expect(failures).toContain(blockedPath);
    } finally {
      if (mobileEngine) await mobileEngine.stop();
      await desktopEngine.stop();
    }
  }, 10_000);

  it("blocks an empty catch-up overwrite, continues, and still allows a live clear", async () => {
    const key = await deriveWebKey("empty overwrite shared key 1234");
    const vaultId = await deriveWebVaultId(key, "Empty overwrite vault");
    const desktopTransport = new DesktopWebSocketTransport({ deviceId: "empty-desktop", deviceName: "Mac", vaultId, key, port: 0 });
    const desktopStorage = new MemoryStorage();
    const phoneStorage = new MemoryStorage();
    const baseTime = Date.now() - 10_000;
    await desktopStorage.setText("notes/suspicious.md", "", baseTime + 2000);
    await desktopStorage.setText("notes/after.md", "new version", baseTime + 2000);
    await phoneStorage.setText("notes/suspicious.md", "important existing content", baseTime);
    await phoneStorage.setText("notes/after.md", "old version", baseTime);
    const desktopEngine = new SyncEngine(desktopTransport, desktopStorage, { deviceId: "empty-desktop", debounceMs: 20, maxFileBytes: 1024 * 1024 });
    const failures: string[] = [];
    desktopEngine.on("fileSent", (path: string, _peerId: string, _name: string, _result: string, status: string) => {
      if (status === "failed") failures.push(path);
    });
    let mobileEngine: SyncEngine | null = null;
    try {
      await desktopEngine.start();
      const mobileTransport = new MobileWebSocketTransport({ deviceId: "empty-phone", deviceName: "Phone", vaultId, key, host: "127.0.0.1", port: desktopTransport.port, reconnectMs: 100 });
      mobileEngine = new SyncEngine(mobileTransport, phoneStorage, { deviceId: "empty-phone", debounceMs: 20, maxFileBytes: 1024 * 1024 });
      await mobileEngine.start();
      await waitFor(() => phoneStorage.files.get("notes/after.md")?.sha256 === desktopStorage.files.get("notes/after.md")?.sha256);
      await waitFor(() => failures.includes("notes/suspicious.md"));
      expect(phoneStorage.files.get("notes/suspicious.md")?.size).toBeGreaterThan(0);

      desktopEngine.notifyLocalChange("notes/suspicious.md");
      await waitFor(() => phoneStorage.files.get("notes/suspicious.md")?.size === 0);
    } finally {
      if (mobileEngine) await mobileEngine.stop();
      await desktopEngine.stop();
    }
  }, 10_000);

  it("waits for a copied file to become stable and ignores a later mtime-only event", async () => {
    const key = await deriveWebKey("stable copy shared key 1234");
    const vaultId = await deriveWebVaultId(key, "Stable copy vault");
    const desktopTransport = new DesktopWebSocketTransport({ deviceId: "stable-desktop", deviceName: "Mac", vaultId, key, port: 0 });
    const desktopStorage = new MemoryStorage();
    const phoneStorage = new MemoryStorage();
    const desktopEngine = new SyncEngine(desktopTransport, desktopStorage, { deviceId: "stable-desktop", debounceMs: 20, maxFileBytes: 1024 * 1024 });
    let sentEvents = 0;
    desktopEngine.on("fileSent", (path: string) => {
      if (path === "copied.md") sentEvents += 1;
    });
    let mobileEngine: SyncEngine | null = null;
    try {
      await desktopEngine.start();
      const mobileTransport = new MobileWebSocketTransport({ deviceId: "stable-phone", deviceName: "Phone", vaultId, key, host: "127.0.0.1", port: desktopTransport.port, reconnectMs: 100 });
      mobileEngine = new SyncEngine(mobileTransport, phoneStorage, { deviceId: "stable-phone", debounceMs: 20, maxFileBytes: 1024 * 1024 });
      await mobileEngine.start();
      await waitFor(() => desktopTransport.peerCount === 1);

      await desktopStorage.setText("copied.md", "");
      desktopEngine.notifyLocalChange("copied.md");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await desktopStorage.setText("copied.md", "finished copy");
      desktopEngine.notifyLocalChange("copied.md");
      await waitFor(() => phoneStorage.files.get("copied.md")?.size === "finished copy".length);
      await waitFor(() => sentEvents > 0);
      expect(phoneStorage.files.get("copied.md")?.size).toBe("finished copy".length);

      const before = sentEvents;
      await desktopStorage.setText("copied.md", "finished copy", Date.now() + 1000);
      desktopEngine.notifyLocalChange("copied.md");
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(sentEvents).toBe(before);
    } finally {
      if (mobileEngine) await mobileEngine.stop();
      await desktopEngine.stop();
    }
  }, 10_000);

  it("retries a file when the receiving acknowledgement is lost", async () => {
    const key = await deriveWebKey("ack retry shared key 1234");
    const vaultId = await deriveWebVaultId(key, "Ack retry vault");
    const desktopTransport = new DesktopWebSocketTransport({ deviceId: "ack-desktop", deviceName: "Mac", vaultId, key, port: 0 });
    const desktopStorage = new MemoryStorage();
    const phoneStorage = new MemoryStorage();
    await desktopStorage.setText("retry.md", "retry me once");
    const desktopEngine = new SyncEngine(desktopTransport, desktopStorage, { deviceId: "ack-desktop", debounceMs: 80, maxFileBytes: 1024 * 1024, ackTimeoutMs: 50 });
    let acknowledged = false;
    desktopEngine.on("fileSent", (path: string, _peerId: string, _name: string, _result: string, status: string) => {
      if (path === "retry.md" && status !== "failed") acknowledged = true;
    });
    let mobileEngine: SyncEngine | null = null;
    try {
      await desktopEngine.start();
      const mobileTransport = new DropFirstAckMobileTransport({ deviceId: "ack-phone", deviceName: "Phone", vaultId, key, host: "127.0.0.1", port: desktopTransport.port, reconnectMs: 100 });
      mobileEngine = new SyncEngine(mobileTransport, phoneStorage, { deviceId: "ack-phone", debounceMs: 80, maxFileBytes: 1024 * 1024 });
      await mobileEngine.start();
      await waitFor(() => acknowledged);
      expect(mobileTransport.droppedAcks).toBe(1);
      expect(phoneStorage.files.get("retry.md")?.sha256).toBe(desktopStorage.files.get("retry.md")?.sha256);
    } finally {
      if (mobileEngine) await mobileEngine.stop();
      await desktopEngine.stop();
    }
  }, 10_000);

  it("transfers a 100-file catch-up through the acknowledgement window", async () => {
    const key = await deriveWebKey("bulk window shared key 1234");
    const vaultId = await deriveWebVaultId(key, "Bulk window vault");
    const desktopTransport = new DesktopWebSocketTransport({ deviceId: "bulk-desktop", deviceName: "Mac", vaultId, key, port: 0 });
    const desktopStorage = new MemoryStorage();
    const phoneStorage = new MemoryStorage();
    for (let index = 0; index < 100; index += 1) await desktopStorage.setText(`bulk/file-${index}.md`, `content-${index}`);
    const desktopEngine = new SyncEngine(desktopTransport, desktopStorage, { deviceId: "bulk-desktop", debounceMs: 80, maxFileBytes: 1024 * 1024 });
    let mobileEngine: SyncEngine | null = null;
    try {
      await desktopEngine.start();
      const mobileTransport = new MobileWebSocketTransport({ deviceId: "bulk-phone", deviceName: "Phone", vaultId, key, host: "127.0.0.1", port: desktopTransport.port, reconnectMs: 100 });
      mobileEngine = new SyncEngine(mobileTransport, phoneStorage, { deviceId: "bulk-phone", debounceMs: 80, maxFileBytes: 1024 * 1024 });
      const started = performance.now();
      await mobileEngine.start();
      const elapsedMs = await waitFor(() => phoneStorage.files.size === 100);
      expect(elapsedMs).toBeLessThan(1500);
      console.info(JSON.stringify({ bulkFiles: 100, elapsedMs: performance.now() - started, desktop: desktopTransport.metrics, mobile: mobileTransport.metrics }));
    } finally {
      if (mobileEngine) await mobileEngine.stop();
      await desktopEngine.stop();
    }
  }, 10_000);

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
