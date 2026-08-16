import { ItemView, Platform, WorkspaceLeaf } from "obsidian";
import type LanSyncPlugin from "./main";
import type { ActivityStatus, SyncStatusSnapshot, TransferSessionStatus } from "./syncStatus";

export const MESHSYNC_STATUS_VIEW = "mesh-sync-status";

function formatTime(value: number): string {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

function directionLabel(item: Pick<ActivityStatus, "direction" | "peerName">): string {
  return item.direction === "incoming" ? `${item.peerName} → this device` : `This device → ${item.peerName}`;
}

function transferLabel(item: TransferSessionStatus): string {
  return item.direction === "incoming" ? `${item.peerName} → this device` : `This device → ${item.peerName}`;
}

export class MeshSyncStatusView extends ItemView {
  private renderTimer: number | null = null;
  private readonly onStatusChanged = (): void => this.scheduleRender();

  constructor(leaf: WorkspaceLeaf, private readonly plugin: LanSyncPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return MESHSYNC_STATUS_VIEW;
  }

  getDisplayText(): string {
    return "MeshSync status";
  }

  getIcon(): string {
    return "radio-tower";
  }

  async onOpen(): Promise<void> {
    this.plugin.statusStore.on("change", this.onStatusChanged);
    this.renderPanel();
  }

  async onClose(): Promise<void> {
    this.plugin.statusStore.off("change", this.onStatusChanged);
    if (this.renderTimer) window.clearTimeout(this.renderTimer);
    this.renderTimer = null;
  }

  private scheduleRender(): void {
    if (this.renderTimer) return;
    this.renderTimer = window.setTimeout(() => {
      this.renderTimer = null;
      this.renderPanel();
    }, 100);
  }

  private renderPanel(): void {
    const snapshot = this.plugin.statusStore.getSnapshot();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("mesh-sync-panel");

    const header = contentEl.createDiv({ cls: "mesh-sync-header" });
    const title = header.createDiv();
    title.createEl("h2", { text: "MeshSync" });
    title.createDiv({ text: Platform.isMobile ? "Mobile connection monitor" : "LAN connection monitor", cls: "mesh-sync-muted" });
    header.createSpan({ text: snapshot.phase, cls: `mesh-sync-badge is-${snapshot.phase}` });

    const current = contentEl.createDiv({ cls: "mesh-sync-card mesh-sync-current" });
    current.createEl("h3", { text: snapshot.summary });
    current.createEl("p", { text: snapshot.hint });
    if (snapshot.lastError) current.createDiv({ text: snapshot.lastError, cls: "mesh-sync-error" });

    const actions = current.createDiv({ cls: "mesh-sync-actions" });
    if (Platform.isDesktopApp) {
      const pair = actions.createEl("button", { text: "Pair mobile" });
      pair.addEventListener("click", () => this.plugin.openPairingQr());
    }
    const restart = actions.createEl("button", { text: snapshot.phase === "restarting" ? "Restarting…" : "Restart sync" });
    restart.disabled = snapshot.phase === "restarting" || snapshot.phase === "starting" || snapshot.phase === "stopping";
    restart.addEventListener("click", () => void this.plugin.restartSync());
    current.createDiv({
      text: this.plugin.settings.bootstrapPending
        ? `Initial catch-up baseline: ${this.plugin.settings.bootstrapSource === "desktop" ? "computer → phone" : "phone → computer"}. Two-way sync starts automatically when it finishes.`
        : "Direction: automatic two-way. The newest file or deletion timestamp wins.",
      cls: this.plugin.settings.bootstrapPending ? "mesh-sync-mode-safe" : "mesh-sync-muted"
    });

    this.renderConnections(contentEl, snapshot);
    this.renderTransfers(contentEl, snapshot);
    this.renderActivity(contentEl, snapshot);
    this.renderReadingActivity(contentEl, snapshot);
    this.renderTransports(contentEl, snapshot);

    const warning = contentEl.createDiv({ cls: "mesh-sync-warning" });
    warning.createEl("strong", { text: "Deletion safety" });
    warning.createEl("p", { text: "Timestamped deletion history is synchronized. A newer deletion moves an older counterpart into the recovery quarantine so it can be restored if needed." });
  }

  private renderConnections(container: HTMLElement, snapshot: SyncStatusSnapshot): void {
    const section = this.createSection(container, "Connected devices", `${snapshot.peers.length} authenticated`);
    if (snapshot.peers.length === 0) {
      section.createDiv({ text: "No authenticated device yet. A TCP connection can still be opening or verifying the sync key and vault.", cls: "mesh-sync-empty" });
      return;
    }
    for (const peer of snapshot.peers) {
      const row = section.createDiv({ cls: "mesh-sync-row" });
      const main = row.createDiv();
      main.createEl("strong", { text: peer.name });
      main.createDiv({ text: `${peer.transport}${peer.address ? ` · ${peer.address}` : ""}`, cls: "mesh-sync-muted" });
      row.createSpan({ text: `Connected ${formatTime(peer.connectedAt)}`, cls: "mesh-sync-ok" });
    }
  }

  private renderTransfers(container: HTMLElement, snapshot: SyncStatusSnapshot): void {
    const active = snapshot.transfers.filter((item) => !item.finishedAt || Date.now() - item.finishedAt < 60_000);
    const section = this.createSection(container, "Synchronization progress", `${active.length} recent session${active.length === 1 ? "" : "s"}`);
    if (active.length === 0) {
      section.createDiv({ text: "No catch-up transfer is active.", cls: "mesh-sync-empty" });
      return;
    }
    for (const transfer of active) {
      const card = section.createDiv({ cls: "mesh-sync-transfer" });
      const done = transfer.alreadyResolved + transfer.completed + transfer.skipped + transfer.failed;
      card.createEl("strong", { text: transferLabel(transfer) });
      card.createDiv({ text: `${done} / ${transfer.total} processed · ${transfer.alreadyResolved} already resolved · ${transfer.completed} updated · ${transfer.skipped} kept · ${transfer.failed} failed`, cls: "mesh-sync-muted" });
      const progress = card.createEl("progress");
      progress.max = Math.max(transfer.total, 1);
      progress.value = Math.min(done, progress.max);
      if (transfer.currentPath) card.createDiv({ text: transfer.currentPath, cls: "mesh-sync-path" });
    }
  }

  private renderActivity(container: HTMLElement, snapshot: SyncStatusSnapshot): void {
    const section = this.createSection(container, "Recent file decisions", `${snapshot.activities.length} shown`);
    if (snapshot.activities.length === 0) {
      section.createDiv({ text: "File directions and version decisions will appear here.", cls: "mesh-sync-empty" });
      return;
    }
    for (const activity of snapshot.activities.slice(0, 12)) {
      const row = section.createDiv({ cls: "mesh-sync-activity" });
      const line = row.createDiv({ cls: "mesh-sync-activity-label" });
      line.createEl("strong", { text: directionLabel(activity) });
      line.createSpan({ text: ` · ${activity.result}`, cls: "mesh-sync-muted" });
      row.createDiv({ text: activity.path, cls: "mesh-sync-path" });
      row.createSpan({ text: formatTime(activity.at), cls: "mesh-sync-time" });
    }
  }

  private renderTransports(container: HTMLElement, snapshot: SyncStatusSnapshot): void {
    const section = this.createSection(container, "Connection stages", `${snapshot.transports.length} transport${snapshot.transports.length === 1 ? "" : "s"}`);
    for (const transport of snapshot.transports) {
      const row = section.createDiv({ cls: "mesh-sync-row" });
      const main = row.createDiv();
      main.createEl("strong", { text: transport.label });
      main.createDiv({ text: transport.detail, cls: "mesh-sync-muted" });
      row.createSpan({ text: transport.phase, cls: `mesh-sync-badge is-${transport.phase}` });
    }
    if (snapshot.transports.length === 0) section.createDiv({ text: "Transport services have not started.", cls: "mesh-sync-empty" });
  }

  private renderReadingActivity(container: HTMLElement, snapshot: SyncStatusSnapshot): void {
    const section = this.createSection(container, "Reading state", `${snapshot.readingActivities.length} recent`);
    if (snapshot.readingActivities.length === 0) {
      section.createDiv({ text: "Scroll and fold-state directions will appear here.", cls: "mesh-sync-empty" });
      return;
    }
    for (const activity of snapshot.readingActivities.slice(0, 12)) {
      const row = section.createDiv({ cls: "mesh-sync-activity" });
      const line = row.createDiv({ cls: "mesh-sync-activity-label" });
      line.createEl("strong", { text: directionLabel(activity) });
      line.createSpan({ text: ` · ${activity.result}`, cls: "mesh-sync-muted" });
      row.createDiv({ text: activity.path, cls: "mesh-sync-path" });
      row.createSpan({ text: formatTime(activity.at), cls: "mesh-sync-time" });
    }
  }

  private createSection(container: HTMLElement, title: string, meta: string): HTMLElement {
    const section = container.createDiv({ cls: "mesh-sync-section" });
    const heading = section.createDiv({ cls: "mesh-sync-section-heading" });
    heading.createEl("h3", { text: title });
    heading.createSpan({ text: meta, cls: "mesh-sync-muted" });
    return section;
  }
}
