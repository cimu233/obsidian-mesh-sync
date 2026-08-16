import type { Editor, EditorSelection, MarkdownView } from "obsidian";
import type { FoldAnchor } from "./types";

export interface ApplyFoldResult {
  supported: boolean;
  applied: number;
  missing: number;
  failed: number;
}

export interface FoldAction {
  anchor: FoldAnchor;
  collapsedBefore: boolean;
}

export interface ReadingStateAdapter {
  captureFolds(view: MarkdownView): FoldAnchor[] | null;
  captureFoldAction(view: MarkdownView, marker: Element): FoldAction | null;
  applyFolds(view: MarkdownView, folds: FoldAnchor[]): Promise<ApplyFoldResult>;
  supportsFolds(view: MarkdownView): boolean;
}

const FOLD_MARKER_SELECTOR = ".cm-foldPlaceholder, .collapse-indicator.is-collapsed, .collapse-indicator[aria-expanded='false']";

function normalizeFingerprint(value: string): string {
  return value.replace(/\s+/gu, " ").trim().slice(0, 512);
}

function lineDescriptor(line: string): { kind: FoldAnchor["kind"]; fingerprint: string } | null {
  const heading = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u);
  if (heading?.[1]) return { kind: "heading", fingerprint: normalizeFingerprint(heading[1]) };
  const list = line.match(/^\s*(?:[-+*]|\d+[.)])\s+(.+?)\s*$/u);
  if (list?.[1]) return { kind: "list", fingerprint: normalizeFingerprint(list[1]) };
  return null;
}

function lines(editor: Editor): string[] {
  const result: string[] = [];
  for (let index = 0; index < editor.lineCount(); index += 1) result.push(editor.getLine(index));
  return result;
}

function locateAnchor(editor: Editor, anchor: FoldAnchor): number | null {
  const allLines = lines(editor);
  const matches: number[] = [];
  for (let index = 0; index < allLines.length; index += 1) {
    const line = allLines[index];
    if (line === undefined) continue;
    const descriptor = lineDescriptor(line);
    if (descriptor?.kind === anchor.kind && descriptor.fingerprint === anchor.fingerprint) matches.push(index);
  }
  const occurrenceMatch = matches[anchor.occurrence];
  if (occurrenceMatch !== undefined && Math.abs(occurrenceMatch - anchor.lineHint) <= 30) return occurrenceMatch;
  return matches.reduce<number | null>((best, candidate) => {
    if (best === null) return candidate;
    return Math.abs(candidate - anchor.lineHint) < Math.abs(best - anchor.lineHint) ? candidate : best;
  }, null);
}

function findLineFromMarker(editor: Editor, marker: HTMLElement): { line: number; descriptor: { kind: FoldAnchor["kind"]; fingerprint: string } } | null {
  const lineEl = marker.closest<HTMLElement>(".cm-line");
  const markerText = normalizeFingerprint(lineEl?.textContent ?? marker.textContent ?? "");
  if (!markerText) return null;
  const allLines = lines(editor);
  for (let index = 0; index < allLines.length; index += 1) {
    const line = allLines[index];
    if (line === undefined) continue;
    const descriptor = lineDescriptor(line);
    if (!descriptor) continue;
    if (markerText.includes(descriptor.fingerprint) || descriptor.fingerprint.includes(markerText)) {
      return { line: index, descriptor };
    }
  }
  return null;
}

function anchorFromMarker(editor: Editor, marker: Element): FoldAnchor | null {
  const found = findLineFromMarker(editor, marker as HTMLElement);
  if (!found) return null;
  const allLines = lines(editor);
  let occurrence = 0;
  for (let index = 0; index < found.line; index += 1) {
    const line = allLines[index];
    if (!line) continue;
    const descriptor = lineDescriptor(line);
    if (descriptor?.kind === found.descriptor.kind && descriptor.fingerprint === found.descriptor.fingerprint) occurrence += 1;
  }
  return {
    kind: found.descriptor.kind,
    fingerprint: found.descriptor.fingerprint,
    occurrence,
    lineHint: found.line
  };
}

class SafeReadingStateAdapter implements ReadingStateAdapter {
  supportsFolds(view: MarkdownView): boolean {
    return view.getMode() === "source" && typeof view.editor?.exec === "function" && typeof view.editor?.lineCount === "function";
  }

  captureFolds(view: MarkdownView): FoldAnchor[] | null {
    if (!this.supportsFolds(view)) return null;
    try {
      const markers = [...new Set(Array.from(view.containerEl.querySelectorAll<HTMLElement>(FOLD_MARKER_SELECTOR)))];
      if (markers.length === 0) return [];
      const editor = view.editor;
      const anchors: FoldAnchor[] = [];
      const seen = new Map<string, number>();
      for (const marker of markers) {
        const found = findLineFromMarker(editor, marker);
        if (!found) continue;
        const key = `${found.descriptor.kind}\u0000${found.descriptor.fingerprint}`;
        const occurrence = seen.get(key) ?? 0;
        seen.set(key, occurrence + 1);
        anchors.push({
          kind: found.descriptor.kind,
          fingerprint: found.descriptor.fingerprint,
          occurrence,
          lineHint: found.line
        });
      }
      return anchors.sort((a, b) => a.lineHint - b.lineHint);
    } catch {
      return null;
    }
  }

  captureFoldAction(view: MarkdownView, marker: Element): FoldAction | null {
    if (!this.supportsFolds(view)) return null;
    const foldMarker = marker.closest<HTMLElement>(".cm-foldPlaceholder, .collapse-indicator");
    if (!foldMarker) return null;
    const anchor = anchorFromMarker(view.editor, foldMarker);
    if (!anchor) return null;
    const collapsedBefore = foldMarker.classList.contains("cm-foldPlaceholder")
      || foldMarker.classList.contains("is-collapsed")
      || foldMarker.getAttribute("aria-expanded") === "false";
    return { anchor, collapsedBefore };
  }

  async applyFolds(view: MarkdownView, folds: FoldAnchor[]): Promise<ApplyFoldResult> {
    if (!this.supportsFolds(view)) return { supported: false, applied: 0, missing: folds.length, failed: 0 };
    const editor = view.editor;
    const selections = this.safeSelections(editor);
    try {
      editor.exec("unfoldAll");
      let applied = 0;
      let missing = 0;
      let failed = 0;
      for (const anchor of [...folds].sort((left, right) => right.lineHint - left.lineHint)) {
        const line = locateAnchor(editor, anchor);
        if (line === null) {
          missing += 1;
          continue;
        }
        try {
          editor.setCursor({ line, ch: 0 });
          editor.exec("toggleFold");
          applied += 1;
        } catch {
          failed += 1;
        }
      }
      this.restoreSelections(editor, selections);
      return { supported: true, applied, missing, failed };
    } catch {
      this.restoreSelections(editor, selections);
      return { supported: true, applied: 0, missing: folds.length, failed: 1 };
    }
  }

  private safeSelections(editor: Editor): EditorSelection[] {
    try {
      return editor.listSelections().map((selection) => ({
        anchor: { ...selection.anchor },
        head: { ...selection.head }
      }));
    } catch {
      return [];
    }
  }

  private restoreSelections(editor: Editor, selections: EditorSelection[]): void {
    if (selections.length === 0) return;
    try {
      editor.setSelections(selections);
    } catch {
      const first = selections[0]?.head ?? selections[0]?.anchor;
      if (first) editor.setCursor(first);
    }
  }
}

export const readingStateAdapter: ReadingStateAdapter = new SafeReadingStateAdapter();

export { normalizeFingerprint, lineDescriptor, locateAnchor };
