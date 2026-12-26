import type { Item } from "./item.ts";
import { displayTime } from "./retry.ts";
import type { ChainState, ItemState, StoredStatus } from "./state.ts";

/**
 * Computed states, on top of the stored ones. `retry_wait` is a failed item whose retry time has not come yet: its
 * dependents wait instead of being parked.
 */
export type Status = StoredStatus | "ready" | "waiting" | "retry_wait" | "parked_dependency" | "invalid";

export interface ItemStatus {
  readonly status: Status;
  readonly reason?: string;
  /** For `parked_dependency`: the items, directly or indirectly depended on, that cause the parking. */
  readonly blockedBy: readonly string[];
}

/** A spec file that could not be parsed into an item. */
export interface InvalidItem {
  readonly id: string;
  readonly errors: readonly string[];
}

/** States that park every dependent until the operator acts. */
export const BLOCKING_STATUSES: ReadonlySet<Status> = new Set<Status>([
  "built_awaiting_check",
  "blocked_decision",
  "failed",
  "parked_dependency",
  "invalid",
]);

/** Ids of every item that is part of a dependency cycle among known items. */
function findCycleMembers(items: ReadonlyMap<string, Item>): Map<string, string> {
  const members = new Map<string, string>();
  const done = new Set<string>();
  const stack: string[] = [];
  const onStack = new Set<string>();

  const visit = (id: string): void => {
    if (done.has(id)) return;
    if (onStack.has(id)) {
      const cycle = [...stack.slice(stack.indexOf(id)), id];
      for (const member of cycle) members.set(member, `dependency cycle: ${cycle.join(" -> ")}`);
      return;
    }
    stack.push(id);
    onStack.add(id);
    for (const dep of items.get(id)?.deps ?? []) if (items.has(dep)) visit(dep);
    stack.pop();
    onStack.delete(id);
    done.add(id);
  };

  for (const id of [...items.keys()].sort()) visit(id);
  return members;
}

const failedAttemptText = (entry: ItemState) =>
  `attempt ${entry.attempts} failed${entry.reason ? `: ${entry.reason}` : ""}`;

/**
 * Computes the status of every item from specs and stored state, at `now` (ISO 8601).
 * Stored states win, except a failed item with a retry time (see `ItemState.retryAt`): before that time it is
 * `retry_wait`, after it it is computed like an item without a stored state. Otherwise an item is `invalid`,
 * `parked_dependency` (some ancestor needs the operator), `ready` (all dependencies done) or `waiting` (dependencies
 * still open).
 */
export function computeStatuses(
  items: readonly Item[],
  invalid: readonly InvalidItem[],
  state: ChainState,
  now: string,
): Map<string, ItemStatus> {
  const byId = new Map(items.map((item) => [item.id, item]));
  const invalidById = new Map(invalid.map((entry) => [entry.id, entry]));
  const cycles = findCycleMembers(byId);
  const result = new Map<string, ItemStatus>();

  const statusOf = (id: string): ItemStatus => {
    const cached = result.get(id);
    if (cached) return cached;
    const computed = compute(id);
    result.set(id, computed);
    return computed;
  };

  const compute = (id: string): ItemStatus => {
    const stored = state.items[id];
    const retryAt = stored?.status === "failed" ? stored.retryAt : undefined;
    if (stored && retryAt === undefined) return { status: stored.status, reason: stored.reason, blockedBy: [] };
    if (stored && retryAt !== undefined && Date.parse(retryAt) > Date.parse(now)) {
      return { status: "retry_wait", reason: `retry after ${displayTime(retryAt)} (${failedAttemptText(stored)})`, blockedBy: [] };
    }
    const computed = computeFromSpecs(id);
    return stored && computed.status === "ready" ? { ...computed, reason: `retry (${failedAttemptText(stored)})` } : computed;
  };

  const computeFromSpecs = (id: string): ItemStatus => {
    const parseErrors = invalidById.get(id);
    if (parseErrors) return { status: "invalid", reason: parseErrors.errors.join("; "), blockedBy: [] };

    const cycle = cycles.get(id);
    if (cycle) return { status: "invalid", reason: cycle, blockedBy: [] };

    const item = byId.get(id) as Item;
    const unknown = item.deps.filter((dep) => !byId.has(dep) && !invalidById.has(dep));
    if (unknown.length > 0) return { status: "invalid", reason: `unknown dependencies: ${unknown.join(", ")}`, blockedBy: [] };

    const roots = new Set<string>();
    for (const dep of item.deps) {
      const depStatus = statusOf(dep);
      if (!BLOCKING_STATUSES.has(depStatus.status)) continue;
      if (depStatus.status === "parked_dependency") depStatus.blockedBy.forEach((root) => roots.add(root));
      else roots.add(dep);
    }
    if (roots.size > 0) {
      const blockedBy = [...roots].sort();
      const details = blockedBy.map((root) => `${root} (${statusOf(root).status})`).join(", ");
      return { status: "parked_dependency", reason: `blocked by ${details}`, blockedBy };
    }

    const open = item.deps.filter((dep) => statusOf(dep).status !== "done");
    if (open.length > 0) return { status: "waiting", reason: `waiting for ${open.join(", ")}`, blockedBy: [] };
    return { status: "ready", blockedBy: [] };
  };

  for (const id of [...byId.keys(), ...invalidById.keys()].sort()) statusOf(id);
  return result;
}
