import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import { Notice, Platform, Plugin, type TAbstractFile, type TFile } from "obsidian";
import { deriveKey, deriveVaultId } from "./crypto";
import { ObsidianStorage } from "./obsidianStorage";
import { LanSyncSettingTab } from "./settings";
import { SyncEngine } from "./syncEngine";
import { DesktopLanTransport } from "./transport/desktopLanTransport";
import type { LanSyncSettings } from "./types";

const DEFAULT_SETTINGS: LanSyncSettings = {
  enabled: true,
  deviceId: "",
  deviceName: "",
  syncKey: "",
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

    if (!Platform.isDesktopApp) {
      this.statusEl.setText("LAN sync: desktop required");
      return;
    }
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
    if (!this.settings.deviceId) this.settings.deviceId = randomUUID();
    if (!this.settings.deviceName) this.settings.deviceName = os.hostname();
    if (!this.settings.syncKey) this.settings.syncKey = randomBytes(24).toString("base64url");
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
      const key = deriveKey(this.settings.syncKey);
      const vaultName = this.app.vault.getName();
      const ignoredPrefixes = [this.app.vault.configDir, ...this.settings.ignoredPrefixes];
      this.storage = new ObsidianStorage(this.app.vault, ignoredPrefixes, this.settings.maxFileBytes);
      const transport = new DesktopLanTransport({
        deviceId: this.settings.deviceId,
        deviceName: this.settings.deviceName,
        vaultId: deriveVaultId(key, vaultName),
        key,
        tcpPort: this.settings.tcpPort,
        discoveryPort: this.settings.discoveryPort,
        multicastGroup: this.settings.multicastGroup,
        logger: (message, error) => console.warn(`[Cimu LAN Sync] ${message}`, error ?? "")
      });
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
      this.statusEl?.setText("LAN sync: scanning");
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
    if (engine) await engine.stop();
  }

  private isTFile(value: TAbstractFile): value is TFile {
    return "stat" in value && "extension" in value;
  }
}
