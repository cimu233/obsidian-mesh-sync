import { Notice, Platform, Plugin, type TAbstractFile, type TFile } from "obsidian";
import { ObsidianStorage } from "./obsidianStorage";
import { LanSyncSettingTab } from "./settings";
import { SyncEngine } from "./syncEngine";
import { MobileWebSocketTransport, DesktopWebSocketTransport } from "./transport/webSocketTransport";
import { TransportHub } from "./transport/transportHub";
import type { LanSyncSettings, SyncTransport } from "./types";
import { deriveWebKey, deriveWebVaultId } from "./webCrypto";

const DEFAULT_SETTINGS: LanSyncSettings = {
  enabled: true,
  deviceId: "",
  deviceName: "",
  syncKey: "",
  desktopHost: "",
  webSocketPort: 42179,
  tcpPort: 42178,
  discoveryPort: 42177,
  multicastGroup: "239.255.77.77",
  debounceMs: 80,
  maxFileBytes: 32 * 1024 * 1024,
  ignoredPrefixes: [".trash", ".git", ".cimu-lan-sync"]
};

export default class LanSyncPlugin extends Plugin {
  declare settings: LanSyncSettings;
  private engine: SyncEngine | null = null;
  private storage: ObsidianStorage | null = null;
  private mobileTransport: MobileWebSocketTransport | null = null;
  private statusEl: HTMLElement | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.statusEl = this.addStatusBarItem();
    this.statusEl.setText("LAN sync: starting");
    this.addSettingTab(new LanSyncSettingTab(this.app, this));
    this.addCommand({ id: "restart-lan-sync", name: "Restart LAN sync", callback: () => void this.restartSync() });

    const onChanged = (file: TAbstractFile): void => {
      if (this.isTFile(file) && !this.storage?.isIgnored(file.path)) this.engine?.notifyLocalChange(file.path);
    };
    this.registerEvent(this.app.vault.on("create", onChanged));
    this.registerEvent(this.app.vault.on("modify", onChanged));
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") this.mobileTransport?.reconnectNow();
    });
    if (this.settings.enabled) await this.startSync();
    else this.statusEl.setText("LAN sync: off");
  }

  onunload(): void {
    void this.stopSync();
  }

  async loadSettings(): Promise<void> {
    const stored = (await this.loadData()) as Partial<LanSyncSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...stored,
      ignoredPrefixes: stored?.ignoredPrefixes ?? DEFAULT_SETTINGS.ignoredPrefixes
    };
    if (!this.settings.deviceId) this.settings.deviceId = crypto.randomUUID();
    if (!this.settings.deviceName) this.settings.deviceName = Platform.isMobile ? "Mobile device" : "Desktop device";
    if (!this.settings.syncKey) {
      const random = crypto.getRandomValues(new Uint8Array(24));
      this.settings.syncKey = Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    await this.saveSettings();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async saveAndRestart(): Promise<void> {
    await this.saveSettings();
    await this.restartSync();
  }

  async restartSync(): Promise<void> {
    await this.stopSync();
    if (this.settings.enabled) await this.startSync();
    else this.statusEl?.setText("LAN sync: off");
  }

  private async startSync(): Promise<void> {
    try {
      const vaultName = this.app.vault.getName();
      const ignoredPrefixes = [this.app.vault.configDir, ...this.settings.ignoredPrefixes];
      this.storage = new ObsidianStorage(this.app.vault, ignoredPrefixes, this.settings.maxFileBytes);
      const transport = await this.createTransport(vaultName);
      this.engine = new SyncEngine(transport, this.storage, {
        deviceId: this.settings.deviceId,
        debounceMs: this.settings.debounceMs,
        maxFileBytes: this.settings.maxFileBytes,
        logger: (message, error) => console.warn(`[Cimu LAN Sync] ${message}`, error ?? "")
      });
      this.engine.on("peerCount", (count: number) => this.statusEl?.setText(`LAN sync: ${count} peer${count === 1 ? "" : "s"}`));
      this.engine.on("fileReceived", (path: string) => this.statusEl?.setText(`LAN sync: received ${path}`));
      this.engine.on("errorMessage", (message: string) => this.statusEl?.setText(`LAN sync: ${message}`));
      await this.engine.start();
      this.statusEl?.setText(Platform.isDesktopApp ? "LAN sync: scanning" : "LAN sync: connecting");
    } catch (error) {
      this.engine = null;
      this.storage = null;
      this.statusEl?.setText("LAN sync: failed");
      console.error("[Cimu LAN Sync] Startup failed", error);
      new Notice(`LAN Sync failed to start: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async stopSync(): Promise<void> {
    const engine = this.engine;
    this.engine = null;
    this.storage = null;
    this.mobileTransport = null;
    if (engine) await engine.stop();
  }

  private isTFile(value: TAbstractFile): value is TFile {
    return "stat" in value && "extension" in value;
  }

  private async createTransport(vaultName: string): Promise<SyncTransport> {
    const logger = (message: string, error?: unknown): void => console.warn(`[MeshSync] ${message}`, error ?? "");
    const webKey = await deriveWebKey(this.settings.syncKey);
    const common = {
      deviceId: this.settings.deviceId,
      deviceName: this.settings.deviceName,
      vaultId: await deriveWebVaultId(webKey, vaultName),
      key: webKey,
      port: this.settings.webSocketPort,
      logger
    };
    if (!Platform.isDesktopApp) {
      this.mobileTransport = new MobileWebSocketTransport({ ...common, host: this.settings.desktopHost });
      return this.mobileTransport;
    }

    const [{ deriveKey, deriveVaultId }, { DesktopLanTransport }] = await Promise.all([
      import("./crypto"),
      import("./transport/desktopLanTransport")
    ]);
    const desktopKey = deriveKey(this.settings.syncKey);
    const desktopTransport = new DesktopLanTransport({
      deviceId: this.settings.deviceId,
      deviceName: this.settings.deviceName,
      vaultId: deriveVaultId(desktopKey, vaultName),
      key: desktopKey,
      tcpPort: this.settings.tcpPort,
      discoveryPort: this.settings.discoveryPort,
      multicastGroup: this.settings.multicastGroup,
      logger
    });
    const mobileBridge = new DesktopWebSocketTransport(common);
    return new TransportHub([desktopTransport, mobileBridge]);
  }
}
