import { normalizePath } from "obsidian";
import type { SyncPathFilter } from "./types";

function matchesPath(path: string, rule: string): boolean {
  const normalizedPath = normalizePath(path);
  const normalizedRule = normalizePath(rule);
  return normalizedPath === normalizedRule || normalizedPath.startsWith(`${normalizedRule}/`);
}

export function pathAllowed(path: string, filter: SyncPathFilter): boolean {
  if (filter.excludedPaths.some((rule) => matchesPath(path, rule))) return false;
  if (filter.mode === "include-only" && !filter.includedPaths.some((rule) => matchesPath(path, rule))) return false;
  return true;
}

export function normalizeFilter(filter: SyncPathFilter): SyncPathFilter {
  const unique = (paths: string[]): string[] => [...new Set(paths.map((path) => normalizePath(path)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  return { mode: filter.mode, includedPaths: unique(filter.includedPaths), excludedPaths: unique(filter.excludedPaths) };
}

const FORBIDDEN_PORTABLE_CHARACTERS = /[<>:"\\|?*]/u;
const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

export function portablePathIssue(path: string): string | null {
  for (const segment of normalizePath(path).split("/")) {
    const forbidden = segment.match(FORBIDDEN_PORTABLE_CHARACTERS)?.[0] ?? [...segment].find((character) => character.charCodeAt(0) < 32);
    if (forbidden) {
      const label = forbidden === '"' ? "an English double quote" : `the character ${JSON.stringify(forbidden)}`;
      return `Path cannot be created on every device because “${segment}” contains ${label}`;
    }
    if (segment.endsWith(" ") || segment.endsWith(".")) return `Path cannot be created on every device because “${segment}” ends with a space or dot`;
    if (RESERVED_WINDOWS_NAME.test(segment)) return `Path cannot be created on every device because “${segment}” is a reserved file name`;
  }
  return null;
}
