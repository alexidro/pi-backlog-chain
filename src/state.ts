import { isValidId } from "./item.ts";

/** States the extension records. `ready`, `waiting`, `retry_wait`, `parked_dependency` and `invalid` are computed, never stored. */
export const STORED_STATUSES = ["in_progress", "done", "built_awaiting_check", "blocked_decision", "failed"] as const;
export type StoredStatus = (typeof STORED_STATUSES)[number];

export interface ItemState {
  readonly status: StoredStatus;
  /** Why the item is awaiting the operator or failed; on an `in_progress` item, the error that stopped the chain on it. */
  readonly reason?: string;
  readonly attempts: number;
  /** ISO 8601 timestamp of the last change. */
  readonly updatedAt: string;
  /** Commit that closed the item. */
  readonly commit?: string;
  /** Branch holding the changes of the last attempt that did not end in a commit. */
  readonly failedBranch?: string;
  /** Findings of the final review (or the tests) that rejected the last attempt. */
  readonly findings?: readonly string[];
  /**
   * ISO 8601 time after which a `failed` item is tried again (RTY-01). A failed entry without it is final and parks
   * its dependents; one with it only makes them wait.
   */
  readonly retryAt?: string;
}

export interface ChainState {
  readonly version: 1;
  readonly items: Readonly<Record<string, ItemState>>;
}

export type StateResult =
  | { readonly ok: true; readonly state: ChainState }
  | { readonly ok: false; readonly errors: readonly string[] };

export const EMPTY_STATE: ChainState = { version: 1, items: {} };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function itemStateErrors(id: string, value: unknown): string[] {
  if (!isValidId(id)) return [`${id} is not a valid item id`];
  if (!isRecord(value)) return [`${id} must be an object`];
  const errors: string[] = [];
  if (!(STORED_STATUSES as readonly unknown[]).includes(value.status)) {
    errors.push(`${id}.status must be one of ${STORED_STATUSES.join(", ")}`);
  }
  if (!(Number.isInteger(value.attempts) && (value.attempts as number) >= 0)) {
    errors.push(`${id}.attempts must be a non-negative integer`);
  }
  if (typeof value.updatedAt !== "string" || Number.isNaN(Date.parse(value.updatedAt))) {
    errors.push(`${id}.updatedAt must be an ISO timestamp`);
  }
  if (value.retryAt !== undefined && (typeof value.retryAt !== "string" || Number.isNaN(Date.parse(value.retryAt)))) {
    errors.push(`${id}.retryAt must be an ISO timestamp`);
  }
  for (const key of ["reason", "commit", "failedBranch"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") errors.push(`${id}.${key} must be a string`);
  }
  const findings = value.findings;
  if (findings !== undefined && !(Array.isArray(findings) && findings.every((entry) => typeof entry === "string"))) {
    errors.push(`${id}.findings must be an array of strings`);
  }
  return errors;
}

/** Validates the parsed content of `.pi/chain/state.json`. `undefined` (missing file) is the empty state. */
export function parseState(raw: unknown): StateResult {
  if (raw === undefined) return { ok: true, state: EMPTY_STATE };
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.items)) {
    return { ok: false, errors: ["state must be an object with version 1 and an items object"] };
  }
  const errors = Object.entries(raw.items).flatMap(([id, value]) => itemStateErrors(id, value));
  return errors.length > 0 ? { ok: false, errors } : { ok: true, state: raw as unknown as ChainState };
}

/** Returns a new state with the item's entry replaced. */
export function setItemState(state: ChainState, id: string, entry: ItemState): ChainState {
  return { ...state, items: { ...state.items, [id]: entry } };
}

/** Returns a new state without the item's entry, so its status is computed again. */
export function clearItemState(state: ChainState, id: string): ChainState {
  const { [id]: _removed, ...items } = state.items;
  return { ...state, items };
}

/** Stable JSON with sorted item ids, so diffs stay small. */
export function serializeState(state: ChainState): string {
  const items = Object.fromEntries(Object.entries(state.items).sort(([a], [b]) => a.localeCompare(b)));
  return `${JSON.stringify({ version: state.version, items }, null, 2)}\n`;
}
