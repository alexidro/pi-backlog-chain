import { describe, expect, it } from "vitest";
import { EMPTY_STATE, setItemState } from "../src/state.ts";
import { computeStatuses } from "../src/status.ts";
import { item, stateWith } from "./helpers.ts";

const NOW = "2026-12-11T20:00:00.000Z";

const statusMap = (statuses: ReturnType<typeof computeStatuses>) =>
  Object.fromEntries([...statuses].map(([id, { status }]) => [id, status]));

describe("computeStatuses", () => {
  it("marks items without dependencies as ready", () => {
    expect(statusMap(computeStatuses([item("A"), item("B")], [], EMPTY_STATE, NOW))).toEqual({ A: "ready", B: "ready" });
  });

  it("keeps stored states", () => {
    const state = stateWith({ A: "in_progress", B: "done", C: "failed" });
    const statuses = computeStatuses([item("A"), item("B"), item("C")], [], state, NOW);

    expect(statusMap(statuses)).toEqual({ A: "in_progress", B: "done", C: "failed" });
  });

  it("makes dependents ready once every dependency is done", () => {
    const items = [item("A"), item("B"), item("C", { deps: ["A", "B"] })];

    expect(computeStatuses(items, [], stateWith({ A: "done" }), NOW).get("C")).toEqual({
      status: "waiting",
      reason: "waiting for B",
      blockedBy: [],
    });
    expect(computeStatuses(items, [], stateWith({ A: "done", B: "done" }), NOW).get("C")?.status).toBe("ready");
  });

  it("keeps dependents of an in-progress item waiting", () => {
    const items = [item("A"), item("B", { deps: ["A"] })];
    expect(computeStatuses(items, [], stateWith({ A: "in_progress" }), NOW).get("B")?.status).toBe("waiting");
  });

  it.each(["built_awaiting_check", "blocked_decision", "failed"] as const)(
    "parks direct and indirect dependents of a %s item",
    (blocking) => {
      const items = [item("A"), item("B", { deps: ["A"] }), item("C", { deps: ["B"] }), item("D")];
      const statuses = computeStatuses(items, [], stateWith({ A: blocking }), NOW);

      expect(statusMap(statuses)).toEqual({ A: blocking, B: "parked_dependency", C: "parked_dependency", D: "ready" });
      expect(statuses.get("C")).toEqual({
        status: "parked_dependency",
        reason: `blocked by A (${blocking})`,
        blockedBy: ["A"],
      });
    },
  );

  it("unparks dependents automatically when the blocking item is closed", () => {
    const items = [item("A"), item("B", { deps: ["A"] }), item("C", { deps: ["B"] })];
    const statuses = computeStatuses(items, [], stateWith({ A: "done" }), NOW);

    expect(statusMap(statuses)).toEqual({ A: "done", B: "ready", C: "waiting" });
  });

  it("collects every root cause across dependency branches", () => {
    const items = [item("A"), item("B"), item("C", { deps: ["A"] }), item("D", { deps: ["C", "B"] })];
    const statuses = computeStatuses(items, [], stateWith({ A: "failed", B: "blocked_decision" }), NOW);

    expect(statuses.get("D")).toEqual({
      status: "parked_dependency",
      reason: "blocked by A (failed), B (blocked_decision)",
      blockedBy: ["A", "B"],
    });
  });

  it("marks unparsable specs invalid and parks their dependents", () => {
    const statuses = computeStatuses([item("B", { deps: ["A"] })], [{ id: "A", errors: ["size must be one of S, M, L"] }], EMPTY_STATE, NOW);

    expect(statuses.get("A")).toEqual({ status: "invalid", reason: "size must be one of S, M, L", blockedBy: [] });
    expect(statuses.get("B")?.status).toBe("parked_dependency");
  });

  it("marks items with unknown dependencies invalid", () => {
    expect(computeStatuses([item("A", { deps: ["X", "Y"] })], [], EMPTY_STATE, NOW).get("A")).toEqual({
      status: "invalid",
      reason: "unknown dependencies: X, Y",
      blockedBy: [],
    });
  });

  it("marks dependency cycles invalid and parks items depending on them", () => {
    const items = [item("A", { deps: ["C"] }), item("B", { deps: ["A"] }), item("C", { deps: ["B"] }), item("D", { deps: ["A"] })];
    const statuses = computeStatuses(items, [], EMPTY_STATE, NOW);

    expect(statusMap(statuses)).toEqual({ A: "invalid", B: "invalid", C: "invalid", D: "parked_dependency" });
    expect(statuses.get("A")?.reason).toBe("dependency cycle: A -> C -> B -> A");
  });

  it("lets a stored state win over an invalid spec", () => {
    const statuses = computeStatuses([], [{ id: "A", errors: ["broken"] }], stateWith({ A: "done" }), NOW);
    expect(statuses.get("A")?.status).toBe("done");
  });

  it("keeps the stored reason", () => {
    const statuses = computeStatuses([item("A")], [], stateWith({ A: "blocked_decision" }, "Which provider?"), NOW);
    expect(statuses.get("A")).toEqual({ status: "blocked_decision", reason: "Which provider?", blockedBy: [] });
  });

  describe("a failed item waiting to be retried", () => {
    const retrying = (retryAt: string) =>
      setItemState(EMPTY_STATE, "A", { status: "failed", reason: "tests failed", attempts: 1, updatedAt: NOW, retryAt });
    const items = [item("A"), item("B", { deps: ["A"] }), item("C", { deps: ["B"] })];

    it("is retry_wait before its retry time, and its dependents wait instead of being parked", () => {
      const statuses = computeStatuses(items, [], retrying("2026-12-11T20:05:00.000Z"), NOW);

      expect(statusMap(statuses)).toEqual({ A: "retry_wait", B: "waiting", C: "waiting" });
      expect(statuses.get("A")?.reason).toBe("retry after 2026-12-11 20:05 UTC (attempt 1 failed: tests failed)");
    });

    it("is ready again once its retry time has come", () => {
      const statuses = computeStatuses(items, [], retrying(NOW), NOW);

      expect(statuses.get("A")).toEqual({ status: "ready", reason: "retry (attempt 1 failed: tests failed)", blockedBy: [] });
      expect(statuses.get("B")?.status).toBe("waiting");
    });

    it("is computed from its spec when the time has come: a broken spec is invalid", () => {
      const statuses = computeStatuses([], [{ id: "A", errors: ["broken"] }], retrying(NOW), NOW);
      expect(statuses.get("A")?.status).toBe("invalid");
    });

    it("is final without a retry time, and parks its dependents", () => {
      const final = setItemState(EMPTY_STATE, "A", { status: "failed", reason: "tests failed", attempts: 3, updatedAt: NOW });
      expect(statusMap(computeStatuses(items, [], final, NOW))).toEqual({ A: "failed", B: "parked_dependency", C: "parked_dependency" });
    });
  });
});
