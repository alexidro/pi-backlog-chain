import { ITEM_DEFAULTS, type Item } from "../src/item.ts";
import { EMPTY_STATE, setItemState, type ChainState, type StoredStatus } from "../src/state.ts";

export const item = (id: string, overrides: Partial<Omit<Item, "id">> = {}): Item => ({
  id,
  ...ITEM_DEFAULTS,
  ...overrides,
});

export const stateWith = (entries: Readonly<Record<string, StoredStatus>>, reason?: string): ChainState =>
  Object.entries(entries).reduce(
    (state, [id, status]) =>
      setItemState(state, id, { status, attempts: 1, updatedAt: "2026-12-11T19:30:00.000Z", ...(reason ? { reason } : {}) }),
    EMPTY_STATE,
  );
