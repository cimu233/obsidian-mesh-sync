import { Notice, Platform, Plugin, type TAbstractFile, type TFile } from "obsidian";
import { ObsidianStorage } from "./obsidianStorage";
import { getDesktopLanInterfaces, PairingApprovalModal, PairingQrModal, parsePairingData, type PairingDetails } from "./pairing";
import { LanSyncSettingTab } from "./settings";
import { MESHSYNC_STATUS_VIEW, MeshSyncStatusView } from "./statusView";
import { SyncEngine } from "./syncEngine";
import { SyncStatusStore, type OverallSyncPhase, type TransferDirection } from "./syncStatus";
import { MobileWebSocketTransport, DesktopWebSocketTransport } from "./transport/webSocketTransport";
import { TransportHub } from "./transport/transportHub";
import type { LanSyncSettings, ReadingStateRecord, SyncTransport } from "./types";
import { deriveWebKey, deriveWebVaultId } from "./webCrypto";
import { pruneReadingStates } from "./readingState";
import { ReadingStateController } from "./readingStateController";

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
  ignoredPrefixes: [".trash", ".git", ".cimu-lan-sync"],
  syncFilter: { mode: "all", includedPaths: [], excludedPaths: [] },
  syncMode: "two-way",
  bootstrapPending: false,
  bootstrapSource: "desktop",
  tombstones: [],
  readingStates: []
};

export default class LanSyncPlugin extends Plugin {
  declare settings: LanSyncSettings;
  readonly statusStore = new SyncStatusStore();
  private engine: SyncEngine | null = null;
  private storage: ObsidianStorage | null = null;
  private mobileTransport: MobileWebSocketTransport | null = null;
  private statusEl: HTMLElement | null = null;
  private restartPromise: Promise<void> | null = null;
  private startupTimer: number | null = null;
  private readingStateSaveTimer: number | null = null;
  private runtimeEventsRegistered = false;
  private activeDesktopAddress = "";
  private readonly knownPaths = new Set<string>();
  private readingStateController: ReadingStateController | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.statusEl = this.addStatusBarItem();
    this.statusEl.setAttribute("aria-label", "Open MeshSync status");
    this.statusEl.addClass("mod-clickable");
    this.registerView(MESHSYNC_STATUS_VIEW, (leaf) => new MeshSyncStatusView(leaf, this));
    this.addRibbonIcon("radio-tower", "Open MeshSync status", () => void this.openStatusPanel());
    if (Platform.isDesktopApp) this.addRibbonIcon("qr-code", "Pair mobile device", () => this.openPairingQr());
    this.addSettingTab(new LanSyncSettingTab(this.app, this));
    this.addCommand({ id: "restart-lan-sync", name: "Restart LAN sync", callback: () => void this.restartSync() });
    this.addCommand({ id: "open-status", name: "Open status panel", callback: () => void this.openStatusPanel() });
    this.addCommand({ id: "pair-mobile", name: "Pair mobile device", callback: () => this.openPairingQr() });
    this.registerObsidianProtocolHandler("mesh-sync-pair", (data) => {
      try {
        const details = parsePairingData(data);
        if (details.vault !== this.app.vault.getName()) {
          new Notice(`Open the “${details.vault}” vault, then scan the pairing code again.`);
          return;
        }
        new PairingApprovalModal(this.app, this, details).open();
      } catch (error) {
        new Notice(error instanceof Error ? error.message : String(error));
      }
    });
    const onStatusChanged = (): void => this.refreshStatusBar();
    this.statusStore.on("change", onStatusChanged);
    this.register(() => this.statusStore.off("change", onStatusChanged));
    this.registerDomEvent(this.statusEl, "click", () => void this.openStatusPanel());

    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") this.mobileTransport?.reconnectNow();
    });
    let pluginActive = true;
    this.register(() => {
      pluginActive = false;
      this.cancelDeferredStartup();
    });
    this.statusStore.setOverall("starting", "Waiting for workspace", "MeshSync will connect after Obsidian finishes opening the workspace.");
    this.app.workspace.onLayoutReady(() => {
      if (!pluginActive) return;
      this.registerRuntimeEvents();
      this.queueDeferredStartup();
    });
    if (Platform.isDesktopApp) this.registerInterval(window.setInterval(() => void this.checkDesktopNetwork(), 5_000));
  }

  onunload(): void {
    this.cancelDeferredStartup();
    void this.stopSync();
  }

  async loadSettings(): Promise<void> {
    const stored = (await this.loadData()) as (Partial<LanSyncSettings> & { excludedFolders?: string[] }) | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...stored,
      ignoredPrefixes: stored?.ignoredPrefixes ?? DEFAULT_SETTINGS.ignoredPrefixes,
      syncFilter: stored?.syncFilter ?? {
        mode: "all",
        includedPaths: [],
        excludedPaths: stored?.excludedFolders ?? []
      },
      readingStates: pruneReadingStates(Array.isArray(stored?.readingStates) ? stored.readingStates : DEFAULT_SETTINGS.readingStates)
    };
    if (!stored?.syncMode) {
      this.settings.syncMode = Platform.isMobile ? "receive-only" : "two-way";
      this.settings.bootstrapPending = Platform.isMobile;
      this.settings.bootstrapSource = "desktop";
    }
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
    this.cancelDeferredStartup();
    if (this.restartPromise) {
      new Notice("MeshSync restart is already in progress.");
      return this.restartPromise;
    }
    const operation = this.performRestart();
    this.restartPromise = operation;
    try {
      await operation;
    } finally {
      if (this.restartPromise === operation) this.restartPromise = null;
    }
  }

  private async startSync(): Promise<void> {
    if (this.engine) return;
    let nextEngine: SyncEngine | null = null;
    this.statusStore.setOverall("starting", "Starting sync", "Opening local transports and preparing the encrypted vault identity.");
    try {
      const vaultName = this.app.vault.getName();
      const ignoredPrefixes = [this.app.vault.configDir, ...this.settings.ignoredPrefixes];
      this.storage = new ObsidianStorage(this.app.vault, ignoredPrefixes, this.settings.syncFilter, this.settings.maxFileBytes);
      this.knownPaths.clear();
      for (const file of await this.storage.listFiles()) this.knownPaths.add(file.path);
      const transport = await this.createTransport(vaultName);
      nextEngine = new SyncEngine(transport, this.storage, {
        deviceId: this.settings.deviceId,
        debounceMs: this.settings.debounceMs,
        maxFileBytes: this.settings.maxFileBytes,
        allowOutgoingChanges: this.settings.syncMode === "two-way" || (this.settings.bootstrapPending && this.settings.bootstrapSource === "mobile"),
        bootstrapPending: this.settings.bootstrapPending,
        bootstrapSource: this.settings.bootstrapSource,
        tombstones: this.settings.tombstones.filter((tombstone) => !this.storage?.isIgnored(tombstone.path)),
        onTombstonesChanged: (tombstones) => {
          this.settings.tombstones = tombstones;
          void this.saveSettings();
        },
        readingStates: this.settings.readingStates,
        onReadingStatesChanged: (readingStates) => {
          this.settings.readingStates = readingStates;
          this.scheduleReadingStateSave();
        },
        logger: (message, error) => console.warn(`[Cimu LAN Sync] ${message}`, error ?? "")
      });
      this.engine = nextEngine;
      this.readingStateController = new ReadingStateController(this.app, nextEngine, this.settings.deviceId, (message) => {
        this.statusStore.recordReadingActivity("incoming", "Local adapter", "Reading state", message);
      });
      this.readingStateController.start();
      this.bindEngineEvents(nextEngine);
      await nextEngine.start();
      if (Platform.isDesktopApp) this.statusStore.setOverall("scanning", "Scanning for devices", "Desktop discovery and the mobile bridge are active. Waiting for an authenticated peer.");
      else this.statusStore.setOverall("connecting", "Connecting to desktop", "Opening the configured desktop address and verifying the sync key and vault.");
    } catch (error) {
      if (nextEngine) {
        try {
          await nextEngine.stop();
        } catch (stopError) {
          console.error("[MeshSync] Failed to clean up after startup error", stopError);
        }
      }
      this.readingStateController?.stop();
      this.readingStateController = null;
      if (this.engine === nextEngine) this.engine = null;
      this.storage = null;
      const message = error instanceof Error ? error.message : String(error);
      this.statusStore.setError(message);
      console.error("[MeshSync] Startup failed", error);
      new Notice(`MeshSync failed to start: ${message}`);
    }
  }

  private async stopSync(): Promise<void> {
    this.statusStore.setOverall("stopping", "Stopping sync", "Closing active peer connections and local listeners.");
    const engine = this.engine;
    this.engine = null;
    this.readingStateController?.stop();
    this.readingStateController = null;
    this.storage = null;
    this.mobileTransport = null;
    this.activeDesktopAddress = "";
    this.knownPaths.clear();
    await this.flushReadingStateSave();
    if (engine) await engine.stop();
    this.statusStore.clearRuntime();
  }

  private isTFile(value: TAbstractFile): value is TFile {
    return "stat" in value && "extension" in value;
  }

  private registerRuntimeEvents(): void {
    if (this.runtimeEventsRegistered) return;
    this.runtimeEventsRegistered = true;
    const onChanged = (file: TAbstractFile): void => {
      if (this.isTFile(file) && !this.storage?.isIgnored(file.path)) {
        this.knownPaths.add(file.path);
        this.engine?.notifyLocalChange(file.path);
      }
    };
    this.registerEvent(this.app.vault.on("create", onChanged));
    this.registerEvent(this.app.vault.on("modify", onChanged));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      if (this.isTFile(file)) {
        if (this.knownPaths.delete(file.path) && !this.storage?.isIgnored(file.path)) this.engine?.notifyLocalDelete(file.path);
        return;
      }
      const prefix = `${file.path}/`;
      for (const path of [...this.knownPaths]) {
        if (!path.startsWith(prefix)) continue;
        this.knownPaths.delete(path);
        if (!this.storage?.isIgnored(path)) this.engine?.notifyLocalDelete(path);
      }
    }));
  }

  private queueDeferredStartup(): void {
    this.cancelDeferredStartup();
    this.startupTimer = window.setTimeout(() => {
      this.startupTimer = null;
      if (this.settings.enabled) void this.startSync();
      else this.statusStore.setOverall("off", "Sync is off", "Enable LAN sync when you are ready to connect devices.");
    }, 500);
  }

  private cancelDeferredStartup(): void {
    if (this.startupTimer === null) return;
    window.clearTimeout(this.startupTimer);
    this.startupTimer = null;
  }

  private async checkDesktopNetwork(): Promise<void> {
    if (!this.engine || this.restartPromise || !this.settings.enabled) return;
    const currentAddress = getDesktopLanInterfaces()[0]?.address ?? "";
    if (currentAddress === this.activeDesktopAddress) return;
    this.statusStore.setOverall("restarting", "Local network changed", "Rebinding MeshSync to the current physical LAN adapter and bypassing VPN adapters.");
    await this.restartSync();
  }

  async openStatusPanel(): Promise<void> {
    let leaf = this.app.workspace.getLeavesOfType(MESHSYNC_STATUS_VIEW)[0];
    if (!leaf) {
      leaf = this.app.workspace.getRightLeaf(false) ?? undefined;
      if (leaf) await leaf.setViewState({ type: MESHSYNC_STATUS_VIEW, active: true });
    }
    if (leaf) await this.app.workspace.revealLeaf(leaf);
  }

  openPairingQr(): void {
    if (!Platform.isDesktopApp) {
      new Notice("Open the pairing QR code on the desktop device.");
      return;
    }
    new PairingQrModal(this.app, this).open();
  }

  async applyPairing(details: PairingDetails): Promise<void> {
    if (Platform.isMobile) this.settings.deviceId = crypto.randomUUID();
    this.settings.desktopHost = details.host;
    this.settings.webSocketPort = details.port;
    this.settings.syncKey = details.key;
    this.settings.syncMode = "receive-only";
    this.settings.bootstrapPending = true;
    this.settings.bootstrapSource = details.baseline;
    this.settings.enabled = true;
    await this.saveAndRestart();
    await this.openStatusPanel();
    new Notice(`MeshSync paired. ${details.baseline === "desktop" ? "Computer" : "Phone"} is the first-sync baseline; two-way sync starts automatically afterward.`);
  }

  private async performRestart(): Promise<void> {
    this.statusStore.setOverall("restarting", "Restarting sync", "Closing the previous session before opening one replacement session.");
    await this.stopSync();
    if (this.settings.enabled) await this.startSync();
    else this.statusStore.setOverall("off", "Sync is off", "Enable LAN sync when you are ready to connect devices.");
  }

  private bindEngineEvents(engine: SyncEngine): void {
    const fallback = (): [OverallSyncPhase, string, string] => Platform.isDesktopApp
      ? ["scanning", "Scanning for devices", "Waiting for a desktop discovery packet or an authenticated mobile connection."]
      : ["connecting", "Connecting to desktop", "Check the desktop address, port, local-network permission, sync key, and vault name."];
    engine.on("transportState", (update) => this.statusStore.updateTransport(update));
    engine.on("peerConnected", (peerId: string, name: string, info) => this.statusStore.connectPeer(peerId, name, info));
    engine.on("peerDisconnected", (peerId: string) => this.statusStore.disconnectPeer(peerId, ...fallback()));
    engine.on("transferStart", (peerId: string, name: string, direction: TransferDirection, total: number, alreadyResolved = 0) => this.statusStore.startTransfer(peerId, name, direction, total, alreadyResolved));
    engine.on("fileSent", (path: string, peerId: string, name: string, result: string, outcome: "completed" | "skipped" | "failed") => {
      this.statusStore.advanceTransfer(peerId, name, "outgoing", path, result, outcome);
    });
    engine.on("fileReceived", (path: string, peerId: string, name: string, result: string, outcome: "completed" | "skipped" | "failed") => {
      this.statusStore.advanceTransfer(peerId, name, "incoming", path, result, outcome);
    });
    engine.on("readingStateSent", (path: string, peerId: string, name: string, _fields: unknown, label: string) => {
      this.statusStore.recordReadingActivity("outgoing", name, path, `Sent ${label}`);
    });
    engine.on("readingStateReceived", (state: ReadingStateRecord, peerId: string, name: string, _fields: unknown, _liveChange: boolean) => {
      this.statusStore.recordReadingActivity("incoming", name, state.path, "Reading state received");
      void this.readingStateController?.applyRemoteState(state);
    });
    engine.on("readingStateSkipped", (path: string, peerId: string, name: string, reason: string, direction: TransferDirection) => {
      this.statusStore.recordReadingActivity(direction, name || "MeshSync", path, reason);
    });
    engine.on("errorMessage", (message: string) => this.statusStore.setError(message));
    engine.on("bootstrapComplete", () => {
      this.settings.bootstrapPending = false;
      this.settings.syncMode = "two-way";
      void this.saveSettings();
      new Notice("Initial catch-up finished. MeshSync switched to automatic two-way sync.");
    });
  }

  private refreshStatusBar(): void {
    const snapshot = this.statusStore.getSnapshot();
    this.statusEl?.setText(`MeshSync: ${snapshot.summary}`);
    this.statusEl?.setAttribute("title", `${snapshot.summary}. Click to open connection details.`);
  }

  private scheduleReadingStateSave(): void {
    if (this.readingStateSaveTimer !== null) window.clearTimeout(this.readingStateSaveTimer);
    this.readingStateSaveTimer = window.setTimeout(() => {
      this.readingStateSaveTimer = null;
      void this.saveSettings();
    }, 1_000);
  }

  private async flushReadingStateSave(): Promise<void> {
    if (this.readingStateSaveTimer === null) return;
    window.clearTimeout(this.readingStateSaveTimer);
    this.readingStateSaveTimer = null;
    await this.saveSettings();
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

    const { DesktopLanTransport } = await import("./transport/desktopLanTransport");
    const lanInterface = getDesktopLanInterfaces()[0];
    if (!lanInterface) throw new Error("No physical private LAN address found. Connect Wi-Fi or Ethernet and allow local-network access.");
    this.activeDesktopAddress = lanInterface.address;
    const desktopTransport = new DesktopLanTransport({
      deviceId: this.settings.deviceId,
      deviceName: this.settings.deviceName,
      vaultId: common.vaultId,
      key: webKey,
      tcpPort: this.settings.tcpPort,
      discoveryPort: this.settings.discoveryPort,
      multicastGroup: this.settings.multicastGroup,
      lanInterface,
      logger
    });
    const mobileBridge = new DesktopWebSocketTransport({ ...common, listenHost: lanInterface.address });
    return new TransportHub([desktopTransport, mobileBridge]);
  }
}
