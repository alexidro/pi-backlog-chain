import { describe, expect, it } from "vitest";
import type { Item } from "../src/item.ts";
import { selectBatch } from "../src/selection.ts";
import { EMPTY_STATE, setItemState } from "../src/state.ts";
import { computeStatuses } from "../src/status.ts";
import { item, stateWith } from "./helpers.ts";

const NOW = "2026-12-11T20:00:00.000Z";

const select = (items: Item[], budget = 6, state = EMPTY_STATE) =>
  selectBatch(items, computeStatuses(items, [], state, NOW), budget).map((selected) => selected.id);

describe("selectBatch", () => {
  it("returns nothing when no item is ready", () => {
    expect(select([])).toEqual([]);
    expect(select([item("A")], 6, stateWith({ A: "in_progress" }))).toEqual([]);
  });

  it("starts from the most urgent ready item, ties broken by id", () => {
    expect(select([item("B", { priority: 1, size: "L" }), item("A", { priority: 2 })])).toEqual(["B"]);
    expect(select([item("B", { size: "L" }), item("A", { size: "L" })])).toEqual(["A"]);
  });

  it("always includes the first item, even over budget", () => {
    expect(select([item("A", { size: "L" }), item("B", { size: "S" })])).toEqual(["A"]);
  });

  it("groups two M items but not three with budget 6", () => {
    expect(select([item("A"), item("B"), item("C")])).toEqual(["A", "B"]);
  });

  it("groups up to six S items of the same area", () => {
    const items = ["A", "B", "C", "D", "E", "F", "G"].map((id) => item(id, { size: "S" }));
    expect(select(items)).toEqual(["A", "B", "C", "D", "E", "F"]);
  });

  it("skips items that do not fit and keeps filling with smaller ones", () => {
    const items = [item("A"), item("B", { priority: 4 }), item("C", { priority: 5, size: "S" }), item("D", { priority: 5, size: "S" })];
    expect(select(items, 5)).toEqual(["A", "C", "D"]);
  });

  it("never mixes areas or modes", () => {
    const items = [
      item("A", { size: "S", area: "auth" }),
      item("B", { size: "S", area: "billing" }),
      item("C", { size: "S", area: "auth", mode: "direct" }),
      item("D", { size: "S", area: "auth" }),
    ];
    expect(select(items)).toEqual(["A", "D"]);
  });

  it("runs heavy items alone", () => {
    const items = [item("A", { size: "S", mode: "heavy" }), item("B", { size: "S", mode: "heavy" })];
    expect(select(items)).toEqual(["A"]);
  });

  it("ignores items that are waiting or parked", () => {
    const items = [item("A"), item("B", { size: "S", priority: 1, deps: ["A"] }), item("C", { size: "S", deps: ["X"] }), item("X")];
    const state = stateWith({ X: "failed" });
    expect(select(items, 6, state)).toEqual(["A"]);
  });

  it("takes a failed item again once its retry time has come, and not before", () => {
    const retrying = (retryAt: string) =>
      setItemState(EMPTY_STATE, "A", { status: "failed", reason: "tests failed", attempts: 1, updatedAt: NOW, retryAt });

    expect(select([item("A"), item("B", { priority: 4 })], 6, retrying(NOW))).toEqual(["A", "B"]);
    expect(select([item("A"), item("B", { priority: 4 })], 6, retrying("2026-12-11T20:01:00.000Z"))).toEqual(["B"]);
  });
});
