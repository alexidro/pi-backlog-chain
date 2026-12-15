/** `customType` of the session entry that marks a session opened by the chain. */
export const MARKER_TYPE = "backlog-chain";

/** Marker of a batch session: the items it was opened for. */
export interface BatchMarker {
  readonly kind: "batch";
  readonly items: readonly string[];
}

/** Marker of a listening session: opened when the chain starts with no ready items, to wait for changes in the specs. */
export interface ListeningMarker {
  readonly kind: "listening";
}

/** Marker of an analysis session: opened by `/backlog-chain-analysis`, it can read code and write specs only. */
export interface AnalysisMarker {
  readonly kind: "analysis";
}

export type SessionMarker = BatchMarker | ListeningMarker | AnalysisMarker;

/** The fields of a Pi session entry that the marker lookup reads. */
export interface MarkerEntry {
  readonly type: string;
  readonly customType?: string;
  readonly data?: unknown;
}

export function batchMarker(items: readonly string[]): BatchMarker {
  return { kind: "batch", items: [...items] };
}

export function listeningMarker(): ListeningMarker {
  return { kind: "listening" };
}

export function analysisMarker(): AnalysisMarker {
  return { kind: "analysis" };
}

const isItemList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string" && id.length > 0);

function parseMarker(data: unknown): SessionMarker | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { kind, items } = data as { kind?: unknown; items?: unknown };
  if (kind === "listening") return listeningMarker();
  if (kind === "analysis") return analysisMarker();
  return kind === "batch" && isItemList(items) ? batchMarker(items) : undefined;
}

/**
 * The marker of a session: the last valid `backlog-chain` custom entry, or undefined for an ordinary session.
 * An entry with malformed data does not mark the session.
 */
export function readMarker(entries: readonly MarkerEntry[]): SessionMarker | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== MARKER_TYPE) continue;
    const marker = parseMarker(entry.data);
    if (marker) return marker;
  }
  return undefined;
}
