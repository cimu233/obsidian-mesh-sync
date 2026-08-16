import type {
  FoldAnchor,
  MarkdownViewMode,
  ReadingStateRecord,
  ReadingStateSummary,
  VersionedValue,
  VersionStamp
} from "./types";

export const MAX_READING_STATES = 500;
export const MAX_FOLD_ANCHORS = 256;
export const MAX_FINGERPRINT_LENGTH = 512;

export type ReadingStateField = "sourceScroll" | "previewScroll" | "folds";

export interface ReadingStateMergeResult {
  record: ReadingStateRecord;
  changed: boolean;
  adopted: ReadingStateField[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096 || value.includes("\u0000")) return false;
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value)) return false;
  return !value.split(/[\\/]/u).some((part) => part === "..");
}

function validateStamp(value: unknown): VersionStamp | null {
  if (!isRecord(value) || !isFiniteTimestamp(value.updatedAt)) return null;
  if (typeof value.deviceId !== "string" || value.deviceId.length === 0 || value.deviceId.length > 256) return null;
  return { updatedAt: value.updatedAt, deviceId: value.deviceId };
}

function validateScroll(value: unknown, mode: MarkdownViewMode): VersionedValue<{ mode: MarkdownViewMode; native: number }> | null {
  const stamp = validateStamp(value);
  if (!stamp || !isRecord(value) || !isRecord(value.value)) return null;
  if (value.value.mode !== mode || typeof value.value.native !== "number" || !Number.isFinite(value.value.native)) return null;
  return { ...stamp, value: { mode, native: value.value.native } };
}

function validateFoldAnchor(value: unknown): FoldAnchor | null {
  if (!isRecord(value) || (value.kind !== "heading" && value.kind !== "list")) return null;
  if (typeof value.fingerprint !== "string" || value.fingerprint.length === 0 || value.fingerprint.length > MAX_FINGERPRINT_LENGTH) return null;
  if (!Number.isInteger(value.occurrence) || (value.occurrence as number) < 0) return null;
  if (!Number.isInteger(value.lineHint) || (value.lineHint as number) < 0) return null;
  return {
    kind: value.kind,
    fingerprint: value.fingerprint,
    occurrence: value.occurrence as number,
    lineHint: value.lineHint as number
  };
}

function validateFolds(value: unknown): VersionedValue<FoldAnchor[]> | null {
  const stamp = validateStamp(value);
  if (!stamp || !isRecord(value) || !Array.isArray(value.value) || value.value.length > MAX_FOLD_ANCHORS) return null;
  const anchors: FoldAnchor[] = [];
  for (const item of value.value) {
    const anchor = validateFoldAnchor(item);
    if (!anchor) return null;
    anchors.push(anchor);
  }
  return { ...stamp, value: anchors };
}

export function validateReadingStateRecord(value: unknown): ReadingStateRecord | null {
  if (!isRecord(value) || !validPath(value.path) || !isRecord(value.scrollByMode) || !isFiniteTimestamp(value.lastAccessedAt)) return null;
  const source = value.scrollByMode.source === undefined ? undefined : validateScroll(value.scrollByMode.source, "source");
  const preview = value.scrollByMode.preview === undefined ? undefined : validateScroll(value.scrollByMode.preview, "preview");
  const folds = value.folds === undefined ? undefined : validateFolds(value.folds);
  if ((value.scrollByMode.source !== undefined && !source) || (value.scrollByMode.preview !== undefined && !preview) || (value.folds !== undefined && !folds)) return null;
  if (!source && !preview && !folds) return null;
  return {
    path: value.path,
    scrollByMode: {
      ...(source ? { source } : {}),
      ...(preview ? { preview } : {})
    },
    ...(folds ? { folds } : {}),
    lastAccessedAt: value.lastAccessedAt
  };
}

export function newer(a: VersionStamp | undefined, b: VersionStamp | undefined): "a" | "b" | "equal" {
  if (!a && !b) return "equal";
  if (a && !b) return "a";
  if (!a && b) return "b";
  if (a!.updatedAt > b!.updatedAt) return "a";
  if (a!.updatedAt < b!.updatedAt) return "b";
  if (a!.deviceId > b!.deviceId) return "a";
  if (a!.deviceId < b!.deviceId) return "b";
  return "equal";
}

function cloneRecord(record: ReadingStateRecord): ReadingStateRecord {
  return {
    path: record.path,
    scrollByMode: {
      ...(record.scrollByMode.source ? { source: { ...record.scrollByMode.source, value: { ...record.scrollByMode.source.value } } } : {}),
      ...(record.scrollByMode.preview ? { preview: { ...record.scrollByMode.preview, value: { ...record.scrollByMode.preview.value } } } : {})
    },
    ...(record.folds ? { folds: { ...record.folds, value: record.folds.value.map((anchor) => ({ ...anchor })) } } : {}),
    lastAccessedAt: record.lastAccessedAt
  };
}

export function mergeReadingState(local: ReadingStateRecord | undefined, incoming: ReadingStateRecord): ReadingStateMergeResult {
  if (!local) {
    const record = cloneRecord(incoming);
    return {
      record,
      changed: true,
      adopted: [
        ...(record.scrollByMode.source ? ["sourceScroll" as const] : []),
        ...(record.scrollByMode.preview ? ["previewScroll" as const] : []),
        ...(record.folds ? ["folds" as const] : [])
      ]
    };
  }
  if (local.path !== incoming.path) return { record: cloneRecord(local), changed: false, adopted: [] };
  const record = cloneRecord(local);
  const adopted: ReadingStateField[] = [];
  if (newer(incoming.scrollByMode.source, local.scrollByMode.source) === "a") {
    record.scrollByMode.source = incoming.scrollByMode.source
      ? { ...incoming.scrollByMode.source, value: { ...incoming.scrollByMode.source.value } }
      : undefined;
    adopted.push("sourceScroll");
  }
  if (newer(incoming.scrollByMode.preview, local.scrollByMode.preview) === "a") {
    record.scrollByMode.preview = incoming.scrollByMode.preview
      ? { ...incoming.scrollByMode.preview, value: { ...incoming.scrollByMode.preview.value } }
      : undefined;
    adopted.push("previewScroll");
  }
  if (newer(incoming.folds, local.folds) === "a") {
    record.folds = incoming.folds ? { ...incoming.folds, value: incoming.folds.value.map((anchor) => ({ ...anchor })) } : undefined;
    adopted.push("folds");
  }
  const lastAccessedAt = Math.max(local.lastAccessedAt, incoming.lastAccessedAt);
  const accessedChanged = lastAccessedAt !== local.lastAccessedAt;
  record.lastAccessedAt = lastAccessedAt;
  return { record, changed: adopted.length > 0 || accessedChanged, adopted };
}

export function summarizeReadingState(record: ReadingStateRecord): ReadingStateSummary {
  const source = record.scrollByMode.source;
  const preview = record.scrollByMode.preview;
  return {
    path: record.path,
    ...(source ? { sourceScroll: { updatedAt: source.updatedAt, deviceId: source.deviceId } } : {}),
    ...(preview ? { previewScroll: { updatedAt: preview.updatedAt, deviceId: preview.deviceId } } : {}),
    ...(record.folds ? { folds: { updatedAt: record.folds.updatedAt, deviceId: record.folds.deviceId } } : {})
  };
}

export function validateReadingStateSummary(value: unknown): ReadingStateSummary | null {
  if (!isRecord(value) || !validPath(value.path)) return null;
  const sourceScroll = value.sourceScroll === undefined ? undefined : validateStamp(value.sourceScroll);
  const previewScroll = value.previewScroll === undefined ? undefined : validateStamp(value.previewScroll);
  const folds = value.folds === undefined ? undefined : validateStamp(value.folds);
  if ((value.sourceScroll !== undefined && !sourceScroll) || (value.previewScroll !== undefined && !previewScroll) || (value.folds !== undefined && !folds)) return null;
  if (!sourceScroll && !previewScroll && !folds) return null;
  return {
    path: value.path,
    ...(sourceScroll ? { sourceScroll } : {}),
    ...(previewScroll ? { previewScroll } : {}),
    ...(folds ? { folds } : {})
  };
}

export function recordNewerThanSummary(record: ReadingStateRecord, summary: ReadingStateSummary | undefined): ReadingStateRecord | null {
  const source = newer(record.scrollByMode.source, summary?.sourceScroll) === "a" ? record.scrollByMode.source : undefined;
  const preview = newer(record.scrollByMode.preview, summary?.previewScroll) === "a" ? record.scrollByMode.preview : undefined;
  const folds = newer(record.folds, summary?.folds) === "a" ? record.folds : undefined;
  if (!source && !preview && !folds) return null;
  return cloneRecord({
    path: record.path,
    scrollByMode: { ...(source ? { source } : {}), ...(preview ? { preview } : {}) },
    ...(folds ? { folds } : {}),
    lastAccessedAt: record.lastAccessedAt
  });
}

export function pruneReadingStates(records: Iterable<unknown>, limit = MAX_READING_STATES): ReadingStateRecord[] {
  const valid: ReadingStateRecord[] = [];
  for (const record of records) {
    const checked = validateReadingStateRecord(record);
    if (checked) valid.push(checked);
  }
  return valid
    .sort((a, b) => b.lastAccessedAt - a.lastAccessedAt || a.path.localeCompare(b.path))
    .slice(0, Math.max(0, limit));
}

export function readingStateFieldsLabel(fields: ReadingStateField[]): string {
  const labels = fields.map((field) => field === "folds" ? "folds" : field === "sourceScroll" ? "source scroll" : "preview scroll");
  return labels.join(" and ");
}
