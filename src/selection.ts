import type { Item, Size } from "./item.ts";
import type { ItemStatus } from "./status.ts";

/** Estimate of the context the orchestrator carries for an item. */
export const SIZE_POINTS: Readonly<Record<Size, number>> = { S: 1, M: 3, L: 8 };

/** Most urgent first; ties broken by id so the order is deterministic. */
export const byPriority = (a: Item, b: Item): number => a.priority - b.priority || a.id.localeCompare(b.id);

/**
 * Picks the items for the next session.
 * The most urgent ready item is always included, even over budget. Other ready items join only with the
 * same mode and area, in priority order, while the total stays within the budget. `heavy` items always go alone.
 */
export function selectBatch(
  items: readonly Item[],
  statuses: ReadonlyMap<string, ItemStatus>,
  pointBudget: number,
): Item[] {
  const ready = items.filter((item) => statuses.get(item.id)?.status === "ready").sort(byPriority);
  const [first, ...rest] = ready;
  if (!first) return [];
  if (first.mode === "heavy") return [first];

  const batch = [first];
  let points = SIZE_POINTS[first.size];
  for (const item of rest) {
    if (item.mode !== first.mode || item.area !== first.area) continue;
    const next = points + SIZE_POINTS[item.size];
    if (next > pointBudget) continue;
    batch.push(item);
    points = next;
  }
  return batch;
}
