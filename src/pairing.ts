import { Modal, Notice, Platform, Setting, type App, type ObsidianProtocolData } from "obsidian";
import QRCode from "qrcode/lib/browser";
import type LanSyncPlugin from "./main";
import { isPrivateIpv4, physicalLanInterfaces, type LanInterface } from "./lanNetwork";

export interface PairingDetails {
  vault: string;
  host: string;
  port: number;
  key: string;
  mode: "receive-only";
  baseline: "desktop" | "mobile";
}

export function getDesktopLanInterfaces(): LanInterface[] {
  if (!Platform.isDesktop) return [];
  const os = require("node:os") as typeof import("node:os");
  return physicalLanInterfaces(os.networkInterfaces());
}

export function getDesktopLanAddresses(): string[] {
  return getDesktopLanInterfaces().map((entry) => entry.address);
}

export function createPairingUrl(details: PairingDetails): string {
  const query = new URLSearchParams({
    vault: details.vault,
    host: details.host,
    port: String(details.port),
    key: details.key,
    mode: details.mode,
    baseline: details.baseline,
    version: "1"
  });
  return `obsidian://mesh-sync-pair?${query.toString()}`;
}

export function parsePairingData(data: ObsidianProtocolData): PairingDetails {
  const port = Number.parseInt(data.port ?? "", 10);
  if (data.version !== "1") throw new Error("This pairing code uses an unsupported format.");
  if (!data.vault?.trim()) throw new Error("The pairing code does not contain a vault name.");
  if (!data.host || !isPrivateIpv4(data.host)) throw new Error("The pairing code does not contain a private LAN address.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("The pairing code contains an invalid port.");
  if (!data.key || data.key.length < 12) throw new Error("The pairing code contains an invalid sync key.");
  const baseline = data.baseline === "mobile" ? "mobile" : "desktop";
  return { vault: data.vault, host: data.host, port, key: data.key, mode: "receive-only", baseline };
}

export class PairingQrModal extends Modal {
  constructor(app: App, private readonly plugin: LanSyncPlugin) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Pair and start syncing" });
    contentEl.createEl("p", { text: "Preparing this computer's local pairing code…" });
    void this.renderPairing().catch((error: unknown) => {
      contentEl.empty();
      contentEl.createEl("h2", { text: "Pairing could not open" });
      contentEl.createDiv({ text: error instanceof Error ? error.message : String(error), cls: "mesh-sync-error" });
      contentEl.createEl("p", { text: "The sync service can keep running. Close this window, check the computer network, and try again." });
    });
  }

  private async renderPairing(): Promise<void> {
    const interfaces = getDesktopLanInterfaces();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Pair and start syncing" });
    contentEl.createEl("p", { text: "Connect both devices to the same local network. Scan this code with the phone camera, then approve the pairing in Obsidian." });
    contentEl.createDiv({ text: "The code contains your sync key. Show it only on a trusted network and close this window after pairing.", cls: "mesh-sync-warning" });
    if (interfaces.length === 0) {
      contentEl.createDiv({ text: "No physical private LAN address was found. Connect this computer to Wi-Fi or Ethernet, and allow local-network access.", cls: "mesh-sync-error" });
      return;
    }

    let selected = interfaces[0]!;
    let baseline: "desktop" | "mobile" = "desktop";
    const qrHost = contentEl.createDiv({ cls: "mesh-sync-qr-host" });
    const details = contentEl.createDiv({ cls: "mesh-sync-pair-details" });
    const render = async (): Promise<void> => {
      const url = createPairingUrl({ vault: this.plugin.app.vault.getName(), host: selected.address, port: this.plugin.settings.webSocketPort, key: this.plugin.settings.syncKey, mode: "receive-only", baseline });
      const svg = await QRCode.toString(url, { type: "svg", width: 320, margin: 2, errorCorrectionLevel: "M" });
      const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      qrHost.empty();
      qrHost.createEl("img", { attr: { src: dataUrl, alt: "MeshSync pairing QR code" } });
      details.setText(`Vault: ${this.plugin.app.vault.getName()} · Desktop: ${selected.address}:${this.plugin.settings.webSocketPort} via ${selected.name} · First-sync baseline: ${baseline === "desktop" ? "computer" : "phone"}`);
      const copy = contentEl.querySelector<HTMLButtonElement>(".mesh-sync-copy-pairing");
      if (copy) copy.onclick = () => void navigator.clipboard.writeText(url).then(() => new Notice("Pairing link copied."));
    };

    if (interfaces.length > 1) {
      new Setting(contentEl).setName("Computer address").setDesc("Physical LAN adapters are listed first; VPN and virtual adapters are excluded.").addDropdown((dropdown) => {
        for (const entry of interfaces) dropdown.addOption(entry.address, `${entry.address} (${entry.name})`);
        dropdown.setValue(selected.address).onChange(async (value) => {
          selected = interfaces.find((entry) => entry.address === value) ?? interfaces[0]!;
          await render();
        });
      });
    }
    new Setting(contentEl).setName("First-sync baseline").setDesc("Choose the device whose current vault is complete and should replace stale paths on the other device.").addDropdown((dropdown) => {
      dropdown.addOption("desktop", "This computer is latest");
      dropdown.addOption("mobile", "The phone is latest");
      dropdown.setValue(baseline).onChange(async (value) => {
        baseline = value === "mobile" ? "mobile" : "desktop";
        await render();
      });
    });
    const copy = contentEl.createEl("button", { text: "Copy pairing link", cls: "mesh-sync-copy-pairing" });
    copy.setAttribute("type", "button");
    await render();
  }
}

export class PairingApprovalModal extends Modal {
  constructor(app: App, private readonly plugin: LanSyncPlugin, private readonly details: PairingDetails) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Pair with this computer?" });
    contentEl.createEl("p", { text: `Vault: ${this.details.vault}` });
    contentEl.createEl("p", { text: `Computer: ${this.details.host}:${this.details.port}` });
    contentEl.createEl("p", { text: `First-sync baseline: ${this.details.baseline === "desktop" ? "computer" : "phone"}. Paths absent from that device are moved to a recovery quarantine on the other device.` });
    new Setting(contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => button.setCta().setButtonText("Pair safely").onClick(async () => {
        await this.plugin.applyPairing(this.details);
        this.close();
      }));
  }
}
