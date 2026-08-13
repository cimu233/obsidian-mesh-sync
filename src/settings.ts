import { App, PluginSettingTab, Setting, type SettingDefinitionItem } from "obsidian";
import type LanSyncPlugin from "./main";

type SearchableSettingKey = "enabled" | "deviceName" | "desktopHost" | "tcpPort" | "webSocketPort";

export class LanSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: LanSyncPlugin) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem<SearchableSettingKey>[] {
    return [
      {
        name: "Enable LAN sync",
        desc: "Discover and synchronize this vault with peers on the current local network.",
        control: { type: "toggle", key: "enabled" }
      },
      {
        name: "Device name",
        desc: "Shown to other devices that use the same sync key.",
        control: { type: "text", key: "deviceName" }
      },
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
        name: "Desktop LAN address",
        desc: "On mobile, enter the desktop address on the current network, for example 192.168.1.20.",
        control: { type: "text", key: "desktopHost" }
      },
      {
        name: "Mobile bridge port",
        desc: "Use the same port on the desktop and mobile devices.",
        control: {
          type: "number", key: "webSocketPort", min: 1, max: 65535, step: 1,
          validate: (value) => Number.isInteger(value) && value > 0 && value < 65536 ? undefined : "Enter a port from 1 to 65535."
        }
      },
      {
        name: "TCP port",
        desc: "Desktop-to-desktop transfer port.",
        control: {
          type: "number",
          key: "tcpPort",
          min: 1,
          max: 65535,
          step: 1,
          validate: (value) => Number.isInteger(value) && value > 0 && value < 65536 ? undefined : "Enter a port from 1 to 65535."
        }
      },
      {
        name: "Restart sync",
        desc: "Apply changed settings and scan for peers immediately.",
        action: () => void this.plugin.restartSync()
      }
    ];
  }

  getControlValue(key: string): unknown {
    switch (key) {
      case "enabled": return this.plugin.settings.enabled;
      case "deviceName": return this.plugin.settings.deviceName;
      case "desktopHost": return this.plugin.settings.desktopHost;
      case "webSocketPort": return this.plugin.settings.webSocketPort;
      case "tcpPort": return this.plugin.settings.tcpPort;
      default: return undefined;
    }
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    if (key === "enabled" && typeof value === "boolean") {
      this.plugin.settings.enabled = value;
      await this.plugin.saveAndRestart();
      return;
    }
    if (key === "deviceName" && typeof value === "string") {
      this.plugin.settings.deviceName = value.trim() || "Obsidian device";
    } else if (key === "desktopHost" && typeof value === "string") {
      this.plugin.settings.desktopHost = value.trim();
    } else if ((key === "tcpPort" || key === "webSocketPort") && typeof value === "number" && Number.isInteger(value) && value > 0 && value < 65536) {
      this.plugin.settings[key] = value;
    } else {
      return;
    }
    await this.plugin.saveSettings();
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Enable LAN sync")
      .setDesc("Discover and synchronize this vault with peers on the current local network.")
      .addToggle((toggle) => toggle.setValue(this.plugin.settings.enabled).onChange(async (value) => {
        this.plugin.settings.enabled = value;
        await this.plugin.saveAndRestart();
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
      .setDesc("Use the same key on every device. File contents are encrypted with this key.")
      .addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("At least 12 characters").setValue(this.plugin.settings.syncKey).onChange(async (value) => {
          this.plugin.settings.syncKey = value.trim();
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Desktop LAN address")
      .setDesc("On mobile, enter the desktop address on the current network, for example 192.168.1.20.")
      .addText((text) => text.setPlaceholder("192.168.1.20").setValue(this.plugin.settings.desktopHost).onChange(async (value) => {
        this.plugin.settings.desktopHost = value.trim();
        await this.plugin.saveSettings();
      }));

    new Setting(containerEl)
      .setName("Mobile bridge port")
      .setDesc("Use the same port on the desktop and mobile devices.")
      .addText((text) => text.setValue(String(this.plugin.settings.webSocketPort)).onChange(async (value) => {
        const port = Number.parseInt(value, 10);
        if (port > 0 && port < 65536) {
          this.plugin.settings.webSocketPort = port;
          await this.plugin.saveSettings();
        }
      }));

    new Setting(containerEl)
      .setName("TCP port")
      .setDesc("Desktop-to-desktop transfer port.")
      .addText((text) => text.setValue(String(this.plugin.settings.tcpPort)).onChange(async (value) => {
        const port = Number.parseInt(value, 10);
        if (port > 0 && port < 65536) {
          this.plugin.settings.tcpPort = port;
          await this.plugin.saveSettings();
        }
      }));

    new Setting(containerEl)
      .setName("Restart sync")
      .setDesc("Apply changed settings and scan for peers immediately.")
      .addButton((button) => button.setButtonText("Restart").onClick(async () => this.plugin.restartSync()));
  }
}
