import { App, FuzzySuggestModal, normalizePath, Platform, PluginSettingTab, Setting, TFolder, type SettingDefinitionItem, type TAbstractFile } from "obsidian";
import type LanSyncPlugin from "./main";

type SettingKey = "enabled" | "deviceName" | "desktopHost" | "tcpPort" | "webSocketPort" | "syncFilterMode";
type FilterPathKey = "includedPaths" | "excludedPaths";

class PathSuggestModal extends FuzzySuggestModal<TAbstractFile> {
  constructor(app: App, private readonly selected: Set<string>, private readonly onChoose: (item: TAbstractFile) => void) {
    super(app);
    this.setPlaceholder("Choose a file or folder");
  }

  getItems(): TAbstractFile[] {
    return this.app.vault.getAllLoadedFiles()
      .filter((item) => !(item instanceof TFolder && item.isRoot()))
      .filter((item) => !this.selected.has(item.path))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  getItemText(item: TAbstractFile): string {
    return `${item instanceof TFolder ? "Folder" : "File"}: ${item.path}`;
  }

  onChooseItem(item: TAbstractFile): void {
    this.onChoose(item);
  }
}

export class LanSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: LanSyncPlugin) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem<SettingKey>[] {
    const whitelist = this.plugin.settings.syncFilter.includedPaths;
    const blacklist = this.plugin.settings.syncFilter.excludedPaths;
    return [
      {
        type: "group",
        heading: "Connection",
        items: [
          { name: "Enable LAN sync", desc: "Discover and synchronize this vault with peers on the current local network.", control: { type: "toggle", key: "enabled" } },
          { name: "Device name", desc: "Shown to other devices that use the same sync key.", control: { type: "text", key: "deviceName" } },
          {
            name: "Sync key",
            desc: "Use the same key on every device. File contents are encrypted with this key.",
            render: (setting) => {
              setting.addText((text) => {
                text.inputEl.type = "password";
                text.setPlaceholder("At least 12 characters").setValue(this.plugin.settings.syncKey).onChange(async (value) => {
                  this.plugin.settings.syncKey = value.trim();
                  await this.plugin.saveSettings();
                });
              });
            }
          },
          {
            name: "Sync direction",
            desc: this.plugin.settings.bootstrapPending
              ? `Initial catch-up uses the ${this.plugin.settings.bootstrapSource === "desktop" ? "computer" : "phone"} as the baseline. Two-way sync starts automatically when it finishes.`
              : "Automatic two-way sync. Each file or deletion is resolved using its latest timestamp."
          },
          {
            name: "Pair mobile device",
            desc: "Open a QR code immediately. Device discovery is not required.",
            visible: () => Platform.isDesktopApp,
            render: (setting) => {
              setting.addButton((button) => button.setCta().setButtonText("Show QR code").onClick(() => this.plugin.openPairingQr()));
            }
          }
        ]
      },
      {
        type: "group",
        heading: "Files to sync",
        items: [
          {
            name: "Sync scope",
            desc: "Sync everything, or use a whitelist that contains only selected files and folders.",
            aliases: ["Whitelist", "白名單", "白名单"],
            control: { type: "dropdown", key: "syncFilterMode", options: { all: "Sync all files", "include-only": "Whitelist only" } }
          }
        ]
      },
      {
        type: "list",
        heading: "Whitelist",
        emptyState: this.plugin.settings.syncFilter.mode === "include-only"
          ? "The whitelist is empty. No vault files will sync."
          : "Inactive while Sync all files is selected.",
        items: whitelist.map((path) => ({ name: path, desc: "Included in sync" })),
        addItem: { name: "Add file or folder", action: () => this.openPathPicker("includedPaths") },
        onDelete: (index) => void this.removeFilterPath("includedPaths", index)
      },
      {
        type: "list",
        heading: "Blacklist",
        emptyState: "The blacklist is empty.",
        items: blacklist.map((path) => ({ name: path, desc: "Excluded from sync. Blacklist rules override the whitelist." })),
        addItem: { name: "Add file or folder", action: () => this.openPathPicker("excludedPaths") },
        onDelete: (index) => void this.removeFilterPath("excludedPaths", index)
      },
      {
        type: "group",
        heading: "Network",
        items: [
          { name: "Desktop LAN address", desc: "On mobile, enter the desktop address on the current network.", control: { type: "text", key: "desktopHost" } },
          { name: "Mobile bridge port", desc: "Use the same port on desktop and mobile.", control: { type: "number", key: "webSocketPort", min: 1, max: 65535, step: 1 } },
          { name: "TCP port", desc: "Desktop-to-desktop transfer port.", control: { type: "number", key: "tcpPort", min: 1, max: 65535, step: 1 } },
          { name: "Restart sync", desc: "Apply settings and reconnect immediately.", action: () => void this.plugin.restartSync() }
        ]
      }
    ];
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName("Enable LAN sync")
      .setDesc("Discover and synchronize this vault with peers on the current local network.")
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.enabled).onChange(async (value) => {
        this.plugin.settings.enabled = value;
        await this.saveRestartRefresh();
      }));
    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Shown to other devices that use the same sync key.")
      .addText((text) => text.setValue(this.plugin.settings.deviceName).onChange(async (value) => {
        this.plugin.settings.deviceName = value.trim() || "Obsidian device";
        await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName("Sync key")
      .setDesc("Use the same key on every device.")
      .addText((text) => {
        text.inputEl.type = "password";
        text.setValue(this.plugin.settings.syncKey).onChange(async (value) => {
          this.plugin.settings.syncKey = value.trim();
          await this.plugin.saveSettings();
        });
      });
    new Setting(containerEl)
      .setName("Sync scope")
      .setDesc("Sync everything, or use a whitelist that contains only selected files and folders.")
      .addDropdown((dropdown) => dropdown
        .addOption("all", "Sync all files")
        .addOption("include-only", "Whitelist only")
        .setValue(this.plugin.settings.syncFilter.mode)
        .onChange(async (value) => {
          this.plugin.settings.syncFilter.mode = value === "include-only" ? "include-only" : "all";
          await this.saveRestartRefresh();
        }));
    this.renderLegacyFilter(containerEl, "Whitelist", "includedPaths");
    this.renderLegacyFilter(containerEl, "Blacklist", "excludedPaths");
    if (Platform.isDesktopApp) {
      new Setting(containerEl).setName("Pair mobile device").addButton((button) => button.setCta().setButtonText("Show QR code").onClick(() => this.plugin.openPairingQr()));
    }
    new Setting(containerEl).setName("Desktop LAN address").addText((text) => text.setValue(this.plugin.settings.desktopHost).onChange(async (value) => {
      this.plugin.settings.desktopHost = value.trim();
      await this.plugin.saveSettings();
    }));
    new Setting(containerEl).setName("Mobile bridge port").addText((text) => text.setValue(String(this.plugin.settings.webSocketPort)).onChange(async (value) => {
      const port = Number.parseInt(value, 10);
      if (port > 0 && port < 65536) this.plugin.settings.webSocketPort = port;
      await this.plugin.saveSettings();
    }));
    new Setting(containerEl).setName("TCP port").addText((text) => text.setValue(String(this.plugin.settings.tcpPort)).onChange(async (value) => {
      const port = Number.parseInt(value, 10);
      if (port > 0 && port < 65536) this.plugin.settings.tcpPort = port;
      await this.plugin.saveSettings();
    }));
    new Setting(containerEl).setName("Restart sync").addButton((button) => button.setButtonText("Restart").onClick(async () => this.plugin.restartSync()));
  }

  getControlValue(key: string): unknown {
    switch (key) {
      case "enabled": return this.plugin.settings.enabled;
      case "deviceName": return this.plugin.settings.deviceName;
      case "desktopHost": return this.plugin.settings.desktopHost;
      case "webSocketPort": return this.plugin.settings.webSocketPort;
      case "tcpPort": return this.plugin.settings.tcpPort;
      case "syncFilterMode": return this.plugin.settings.syncFilter.mode;
      default: return undefined;
    }
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    if (key === "enabled" && typeof value === "boolean") this.plugin.settings.enabled = value;
    else if (key === "deviceName" && typeof value === "string") this.plugin.settings.deviceName = value.trim() || "Obsidian device";
    else if (key === "desktopHost" && typeof value === "string") this.plugin.settings.desktopHost = value.trim();
    else if ((key === "tcpPort" || key === "webSocketPort") && typeof value === "number" && Number.isInteger(value) && value > 0 && value < 65536) this.plugin.settings[key] = value;
    else if (key === "syncFilterMode" && (value === "all" || value === "include-only")) this.plugin.settings.syncFilter.mode = value;
    else return;
    await this.plugin.saveAndRestart();
    this.refreshSettings();
  }

  private openPathPicker(key: FilterPathKey): void {
    new PathSuggestModal(this.app, new Set(this.plugin.settings.syncFilter[key]), (item) => void this.addFilterPath(key, item.path)).open();
  }

  private async addFilterPath(key: FilterPathKey, path: string): Promise<void> {
    const normalized = normalizePath(path);
    if (!normalized || this.plugin.settings.syncFilter[key].includes(normalized)) return;
    this.plugin.settings.syncFilter[key] = [...this.plugin.settings.syncFilter[key], normalized].sort((a, b) => a.localeCompare(b));
    await this.plugin.saveAndRestart();
    this.refreshSettings();
  }

  private async removeFilterPath(key: FilterPathKey, index: number): Promise<void> {
    this.plugin.settings.syncFilter[key] = this.plugin.settings.syncFilter[key].filter((_path, itemIndex) => itemIndex !== index);
    await this.plugin.saveAndRestart();
    this.refreshSettings();
  }

  private renderLegacyFilter(container: HTMLElement, heading: string, key: FilterPathKey): void {
    const description = key === "includedPaths"
      ? (this.plugin.settings.syncFilter.mode === "include-only" ? "Only these files and folders synchronize." : "Inactive while Sync all files is selected.")
      : "These files and folders always stay local.";
    new Setting(container).setName(heading).setDesc(description)
      .addButton((button) => button.setButtonText("Add file or folder").onClick(() => this.openPathPicker(key)));
    for (const path of this.plugin.settings.syncFilter[key]) {
      new Setting(container).setName(path).addExtraButton((button) => button.setIcon("x").setTooltip("Remove path").onClick(() => {
        const index = this.plugin.settings.syncFilter[key].indexOf(path);
        if (index >= 0) void this.removeFilterPath(key, index);
      }));
    }
  }

  private async saveRestartRefresh(): Promise<void> {
    await this.plugin.saveAndRestart();
    this.refreshSettings();
  }

  private refreshSettings(): void {
    const update = Reflect.get(this, "update");
    if (typeof update === "function") update.call(this);
    else {
      const display = Reflect.get(this, "display");
      if (typeof display === "function") display.call(this);
    }
  }
}
