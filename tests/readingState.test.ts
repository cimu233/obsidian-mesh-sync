import { describe, expect, it } from "vitest";
import {
  MAX_READING_STATES,
  mergeReadingState,
  newer,
  pruneReadingStates,
  recordNewerThanSummary,
  summarizeReadingState,
  validateReadingStateRecord
} from "../src/readingState";
import type { FoldAnchor, MarkdownViewMode, ReadingStateRecord } from "../src/types";

function scrollState(path: string, mode: MarkdownViewMode, native: number, updatedAt: number, deviceId: string): ReadingStateRecord {
  return {
    path,
    scrollByMode: { [mode]: { value: { mode, native }, updatedAt, deviceId } },
    lastAccessedAt: updatedAt
  };
}

function foldState(path: string, value: FoldAnchor[], updatedAt: number, deviceId: string): ReadingStateRecord {
  return {
    path,
    scrollByMode: {},
    folds: { value, updatedAt, deviceId },
    lastAccessedAt: updatedAt
  };
}

describe("reading state data model", () => {
  it("uses timestamp then device id for deterministic LWW", () => {
    expect(newer({ updatedAt: 2, deviceId: "a" }, { updatedAt: 1, deviceId: "z" })).toBe("a");
    expect(newer({ updatedAt: 1, deviceId: "z" }, { updatedAt: 2, deviceId: "a" })).toBe("b");
    expect(newer({ updatedAt: 2, deviceId: "z" }, { updatedAt: 2, deviceId: "a" })).toBe("a");
    expect(newer({ updatedAt: 2, deviceId: "a" }, { updatedAt: 2, deviceId: "a" })).toBe("equal");
  });

  it("merges source scroll, preview scroll and folds independently", () => {
    const source = scrollState("note.md", "source", 10, 100, "mac");
    const preview = scrollState("note.md", "preview", 20, 110, "phone");
    const folded = foldState("note.md", [{ kind: "heading", fingerprint: "section", occurrence: 0, lineHint: 4 }], 105, "phone");
    const first = mergeReadingState(source, preview);
    const second = mergeReadingState(first.record, folded);
    expect(second.record.scrollByMode.source?.value.native).toBe(10);
    expect(second.record.scrollByMode.preview?.value.native).toBe(20);
    expect(second.record.folds?.value).toHaveLength(1);

    const olderSource = scrollState("note.md", "source", 99, 90, "phone");
    const unchanged = mergeReadingState(second.record, olderSource);
    expect(unchanged.adopted).toEqual([]);
    expect(unchanged.record.scrollByMode.source?.value.native).toBe(10);
  });

  it("creates field-level catch-up deltas and is idempotent", () => {
    const source = scrollState("note.md", "source", 10, 100, "mac");
    const withFolds = mergeReadingState(source, foldState("note.md", [], 200, "phone")).record;
    const summary = summarizeReadingState(source);
    const delta = recordNewerThanSummary(withFolds, summary);
    expect(delta?.scrollByMode.source).toBeUndefined();
    expect(delta?.folds?.updatedAt).toBe(200);
    const first = mergeReadingState(source, delta!);
    const duplicate = mergeReadingState(first.record, delta!);
    expect(first.adopted).toEqual(["folds"]);
    expect(duplicate.changed).toBe(false);
  });

  it("rejects corrupt paths, scroll values and oversized folds", () => {
    expect(validateReadingStateRecord({ ...scrollState("../outside.md", "source", 1, 1, "a") })).toBeNull();
    expect(validateReadingStateRecord(scrollState("note.md", "source", Number.NaN, 1, "a"))).toBeNull();
    const huge = foldState("note.md", Array.from({ length: 257 }, (_, lineHint) => ({ kind: "heading", fingerprint: `h-${lineHint}`, occurrence: 0, lineHint })), 1, "a");
    expect(validateReadingStateRecord(huge)).toBeNull();
    expect(validateReadingStateRecord(foldState("note.md", [{ kind: "heading", fingerprint: "x".repeat(513), occurrence: 0, lineHint: 0 }], 1, "a"))).toBeNull();
  });

  it("keeps only the 500 most recently accessed notes", () => {
    const records = Array.from({ length: MAX_READING_STATES + 20 }, (_, index) => scrollState(`note-${index}.md`, "source", index, index, "a"));
    const kept = pruneReadingStates(records);
    expect(kept).toHaveLength(MAX_READING_STATES);
    expect(kept[0]?.path).toBe("note-519.md");
    expect(kept.some((state) => state.path === "note-0.md")).toBe(false);
    expect(kept.some((state) => state.path === "note-20.md")).toBe(true);
  });
});
