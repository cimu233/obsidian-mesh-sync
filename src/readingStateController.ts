import { MarkdownView, type App, type EventRef } from "obsidian";
import { readingStateAdapter, type FoldAction } from "./readingStateAdapter";
import type { ReadingStateRecord, MarkdownViewMode } from "./types";
import type { SyncEngine } from "./syncEngine";

interface PendingCapture {
  timer: number;
  includeFolds: boolean;
  foldAction?: FoldAction;
}

interface RemoteSuppression {
  until: number;
  scrollByMode: Partial<Record<MarkdownViewMode, number>>;
  folds?: string;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      window.clearTimeout(fallback);
      resolve();
    };
    const fallback = window.setTimeout(finish, 120);
    if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(finish);
    else finish();
  });
}

function foldsFingerprint(state: ReadingStateRecord): string | undefined {
  return state.folds ? JSON.stringify(state.folds.value) : undefined;
}

export class ReadingStateController {
  private readonly bindings = new Map<MarkdownView, { target: HTMLElement; onScroll: () => void; onClick: (event: MouseEvent) => void }>();
  private readonly pending = new Map<MarkdownView, PendingCapture>();
  private readonly suppressions = new Map<string, RemoteSuppression>();
  private readonly workspaceEvents: EventRef[] = [];
  private started = false;

  private readonly onLayoutChange = (): void => this.refreshBindings();
  private readonly onActiveLeafChange = (): void => {
    this.refreshBindings();
    void this.applyStoredStateToActiveView();
  };

  constructor(
    private readonly app: App,
    private readonly engine: SyncEngine,
    private readonly deviceId: string,
    private readonly onNotice: (message: string) => void = () => undefined
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.workspaceEvents.push(this.app.workspace.on("layout-change", this.onLayoutChange));
    this.workspaceEvents.push(this.app.workspace.on("active-leaf-change", this.onActiveLeafChange));
    this.workspaceEvents.push(this.app.workspace.on("file-open", this.onActiveLeafChange));
    this.refreshBindings();
    void this.applyStoredStateToActiveView();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    for (const event of this.workspaceEvents) this.app.workspace.offref(event);
    this.workspaceEvents.length = 0;
    for (const [view, binding] of this.bindings) {
      binding.target.removeEventListener("scroll", binding.onScroll);
      binding.target.removeEventListener("click", binding.onClick, true);
      this.clearCapture(view);
    }
    this.bindings.clear();
    for (const pending of this.pending.values()) window.clearTimeout(pending.timer);
    this.pending.clear();
    this.suppressions.clear();
  }

  async applyRemoteState(state: ReadingStateRecord): Promise<void> {
    const views = this.viewsForPath(state.path);
    if (views.length === 0) return;
    for (const view of views) await this.applyStateToView(view, state);
  }

  private refreshBindings(): void {
    if (!this.started) return;
    const activeViews = new Set<MarkdownView>();
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file) return;
      activeViews.add(view);
      const target = this.scrollTarget(view);
      if (!target) return;
      const current = this.bindings.get(view);
      if (current?.target === target) return;
      if (current) {
        current.target.removeEventListener("scroll", current.onScroll);
        current.target.removeEventListener("click", current.onClick, true);
      }
      const onScroll = (): void => this.scheduleCapture(view, false);
      const onClick = (event: MouseEvent): void => {
        const targetElement = event.target instanceof Element ? event.target : null;
        if (targetElement?.closest(".cm-foldPlaceholder, .collapse-indicator")) {
          const foldAction = readingStateAdapter.captureFoldAction(view, targetElement);
          this.scheduleCapture(view, true, foldAction ?? undefined);
        }
      };
      target.addEventListener("scroll", onScroll, { passive: true });
      view.containerEl.addEventListener("click", onClick, true);
      this.bindings.set(view, { target, onScroll, onClick });
    });
    for (const [view, binding] of this.bindings) {
      if (activeViews.has(view)) continue;
      binding.target.removeEventListener("scroll", binding.onScroll);
      view.containerEl.removeEventListener("click", binding.onClick, true);
      this.clearCapture(view);
      this.bindings.delete(view);
    }
  }

  private scrollTarget(view: MarkdownView): HTMLElement | null {
    const container = view.containerEl;
    if (!container) return null;
    const selector = view.getMode() === "source" ? ".cm-scroller" : ".markdown-preview-view";
    return container.querySelector<HTMLElement>(selector) ?? container;
  }

  private scheduleCapture(view: MarkdownView, includeFolds: boolean, foldAction?: FoldAction): void {
    const pending = this.pending.get(view);
    if (pending) {
      pending.includeFolds ||= includeFolds;
      if (foldAction) pending.foldAction = foldAction;
      window.clearTimeout(pending.timer);
    }
    const timer = window.setTimeout(() => {
      this.pending.delete(view);
      void this.captureAndSend(view, pending?.includeFolds || includeFolds, pending?.foldAction ?? foldAction);
    }, includeFolds ? 120 : 300);
    this.pending.set(view, { timer, includeFolds: pending?.includeFolds || includeFolds, foldAction: pending?.foldAction ?? foldAction });
  }

  private async captureAndSend(view: MarkdownView, includeFolds: boolean, foldAction?: FoldAction): Promise<void> {
    const file = view.file;
    if (!file || !this.started) return;
    const mode: MarkdownViewMode = view.getMode();
    const native = view.currentMode?.getScroll();
    if (typeof native !== "number" || !Number.isFinite(native)) return;
    const now = Date.now();
    const existing = this.engine.getReadingState(file.path);
    const state: ReadingStateRecord = {
      path: file.path,
      scrollByMode: { ...(existing?.scrollByMode ?? {}), [mode]: { value: { mode, native }, updatedAt: now, deviceId: this.deviceId } },
      ...(existing?.folds ? { folds: existing.folds } : {}),
      lastAccessedAt: now
    };
    if (includeFolds) {
      if (foldAction) {
        const previous = existing?.folds?.value ?? [];
        const sameAnchor = (left: typeof foldAction.anchor, right: typeof foldAction.anchor): boolean => left.kind === right.kind && left.fingerprint === right.fingerprint && left.occurrence === right.occurrence;
        const folds = foldAction.collapsedBefore
          ? previous.filter((anchor) => !sameAnchor(anchor, foldAction.anchor))
          : [...previous.filter((anchor) => !sameAnchor(anchor, foldAction.anchor)), foldAction.anchor].sort((left, right) => left.lineHint - right.lineHint);
        state.folds = { value: folds, updatedAt: now, deviceId: this.deviceId };
      } else {
        this.onNotice("未取得明確的折疊操作；捲動位置仍會同步。");
      }
    }
    const suppression = this.suppressions.get(file.path);
    if (suppression && suppression.until >= now) {
      const expected = suppression.scrollByMode[mode];
      const foldsMatch = suppression.folds === undefined || suppression.folds === foldsFingerprint(state);
      if ((expected === undefined || Math.abs(expected - native) < 1) && foldsMatch) return;
    } else if (suppression) {
      this.suppressions.delete(file.path);
    }
    this.engine.notifyLocalReadingState(state);
  }

  private async applyStoredStateToActiveView(): Promise<void> {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view?.file) return;
    const state = this.engine.getReadingState(view.file.path);
    if (state) await this.applyStateToView(view, state);
  }

  private async applyStateToView(view: MarkdownView, state: ReadingStateRecord): Promise<void> {
    if (!view.file || view.file.path !== state.path) return;
    const mode: MarkdownViewMode = view.getMode();
    const scroll = state.scrollByMode[mode];
    const folds = mode === "source" ? state.folds : undefined;
    if (!scroll && !folds) return;
    await nextFrame();
    await nextFrame();
    if (!view.file || view.file.path !== state.path) return;
    const suppression: RemoteSuppression = {
      until: Date.now() + 750,
      scrollByMode: scroll ? { [mode]: scroll.value.native } : {}
    };
    if (folds) suppression.folds = JSON.stringify(folds.value);
    this.suppressions.set(state.path, suppression);
    if (scroll) view.currentMode.applyScroll(scroll.value.native);
    if (folds) {
      const result = await readingStateAdapter.applyFolds(view, folds.value);
      if (!result.supported) this.onNotice("目前閱讀模式無法套用折疊狀態；檔案與捲動同步不受影響。");
      else if (result.missing > 0 || result.failed > 0) this.onNotice(`折疊狀態已套用 ${result.applied} 項，跳過 ${result.missing + result.failed} 項無法定位的內容。`);
    }
  }

  private viewsForPath(path: string): MarkdownView[] {
    const views: MarkdownView[] = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === path) views.push(view);
    });
    return views;
  }

  private clearCapture(view: MarkdownView): void {
    const pending = this.pending.get(view);
    if (!pending) return;
    window.clearTimeout(pending.timer);
    this.pending.delete(view);
  }
}
