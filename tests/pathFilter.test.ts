import { describe, expect, it } from "vitest";
import { pathAllowed, portablePathIssue } from "../src/pathFilter";

describe("sync path filters", () => {
  it("supports a whitelist containing one exact file", () => {
    const filter = { mode: "include-only" as const, includedPaths: ["Notes/only.md"], excludedPaths: [] };
    expect(pathAllowed("Notes/only.md", filter)).toBe(true);
    expect(pathAllowed("Notes/other.md", filter)).toBe(false);
    expect(pathAllowed("Notes/only.md/child", filter)).toBe(true);
  });

  it("supports file and folder blacklist entries", () => {
    const filter = { mode: "all" as const, includedPaths: [], excludedPaths: ["Private", "Notes/secret.md"] };
    expect(pathAllowed("Public/note.md", filter)).toBe(true);
    expect(pathAllowed("Private/note.md", filter)).toBe(false);
    expect(pathAllowed("Notes/secret.md", filter)).toBe(false);
    expect(pathAllowed("Notes/visible.md", filter)).toBe(true);
  });

  it("lets the blacklist override a broader whitelist folder", () => {
    const filter = { mode: "include-only" as const, includedPaths: ["Notes"], excludedPaths: ["Notes/local.md"] };
    expect(pathAllowed("Notes/shared.md", filter)).toBe(true);
    expect(pathAllowed("Notes/local.md", filter)).toBe(false);
  });

  it("rejects English quotes while allowing Chinese quotes in portable paths", () => {
    expect(portablePathIssue('Notes/新时代视角下的"执行力"新解/笔记.md')).toContain("English double quote");
    expect(portablePathIssue("Notes/新时代视角下的“执行力”新解/笔记.md")).toBeNull();
  });
});
