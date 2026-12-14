import { describe, expect, it } from "vitest";
import {
  CLOSED_BY_START_REASON,
  INTERRUPTED_REASON,
  MISSING_REPORT_REASON,
  applyReport,
  batchInProgress,
  closeBatch,
  closeLeftovers,
  currentBatch,
  kickoffFailed,
  kickoffFailedReason,
  leftoverMarker,
  leftoverReason,
  revertBatch,
  startBatch,
  validateBatchMember,
  validateReport,
  type ChainReport,
} from "../src/report.ts";
import { batchMarker } from "../src/marker.ts";
import { EMPTY_STATE, setItemState } from "../src/state.ts";
import { chainReport, stateWith } from "./helpers.ts";

const NOW = "2026-12-12T08:00:00.000Z";
const T0 = "2026-12-11T19:30:00.000Z";

const inProgress = (ids: readonly string[], attempts = 0) =>
  ids.reduce((state, id) => setItemState(state, id, { status: "in_progress", attempts, updatedAt: T0 }), EMPTY_STATE);

describe("currentBatch", () => {
  it("lists the in_progress items, sorted", () => {
    const state = stateWith({ C: "in_progress", A: "in_progress", B: "done", D: "failed" });

    expect(currentBatch(state)).toEqual(["A", "C"]);
  });

  it("is empty without in_progress items", () => {
    expect(currentBatch(stateWith({ A: "done" }))).toEqual([]);
  });
});

describe("startBatch", () => {
  it("marks the items in_progress with zero attempts when they have no entry", () => {
    expect(startBatch(EMPTY_STATE, ["A", "B"], NOW).items).toEqual({
      A: { status: "in_progress", attempts: 0, updatedAt: NOW },
      B: { status: "in_progress", attempts: 0, updatedAt: NOW },
    });
  });

  it("keeps the previous attempts and drops the old reason", () => {
    const state = setItemState(EMPTY_STATE, "A", { status: "failed", reason: "boom", attempts: 2, updatedAt: T0 });

    expect(startBatch(state, ["A"], NOW).items.A).toEqual({ status: "in_progress", attempts: 2, updatedAt: NOW });
  });

  it("leaves other items untouched", () => {
    const state = stateWith({ Z: "done" });

    expect(startBatch(state, ["A"], NOW).items.Z).toEqual(state.items.Z);
  });
});

describe("revertBatch", () => {
  it("restores previous entries and removes entries the items did not have", () => {
    const previous = stateWith({ B: "failed", Z: "done" });
    const started = startBatch(previous, ["A", "B"], NOW);

    expect(revertBatch(started, ["A", "B"], previous)).toEqual(previous);
  });
});

describe("validateBatchMember", () => {
  it("accepts an item of the session's batch", () => {
    expect(validateBatchMember(["A", "B"], "B")).toEqual({ ok: true });
  });

  it("rejects an item outside the session's batch, naming the batch", () => {
    expect(validateBatchMember(["A", "B"], "C")).toEqual({
      ok: false,
      error: "C is not an item of this session's batch (A, B)",
    });
  });
});

describe("validateReport", () => {
  it("accepts a report for an unreported batch item", () => {
    expect(validateReport(inProgress(["A", "B"]), chainReport("A"))).toEqual({ ok: true });
  });

  it("rejects an item outside the batch, naming the batch", () => {
    expect(validateReport(inProgress(["A", "B"]), chainReport("C"))).toEqual({
      ok: false,
      error: "C is not an unreported item of the current batch (current batch: A, B)",
    });
  });

  it("rejects a second report for the same item", () => {
    const first = applyReport(inProgress(["A", "B"]), chainReport("A"), false, NOW);
    if (!first.ok) throw new Error(first.error);

    expect(validateReport(first.state, chainReport("A"))).toEqual({
      ok: false,
      error: "A is not an unreported item of the current batch (current batch: B)",
    });
  });

  it("says when no batch is in progress", () => {
    expect(validateReport(EMPTY_STATE, chainReport("A"))).toEqual({
      ok: false,
      error: "A is not an unreported item of the current batch (no batch is in progress)",
    });
  });

  it("rejects in_progress and unknown statuses", () => {
    for (const status of ["in_progress", "ready"]) {
      const report = { ...chainReport("A"), status } as unknown as ChainReport;
      expect(validateReport(inProgress(["A"]), report)).toEqual({
        ok: false,
        error: "status must be one of done, built_awaiting_check, blocked_decision, failed",
      });
    }
  });
});

describe("applyReport", () => {
  const recorded = (report: ChainReport, manualCheck = false, attempts = 0) => {
    const outcome = applyReport(inProgress(["A", "B"], attempts), report, manualCheck, NOW);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome;
  };

  it("records done without a reason and counts the attempt", () => {
    const outcome = recorded(chainReport("A", { status: "done" }));

    expect(outcome.recorded).toBe("done");
    expect(outcome.state.items.A).toEqual({ status: "done", attempts: 1, updatedAt: NOW });
    expect(outcome.state.items.B?.status).toBe("in_progress");
  });

  it("adds one to the previous attempts", () => {
    expect(recorded(chainReport("A"), false, 2).state.items.A?.attempts).toBe(3);
  });

  it("records done as built_awaiting_check when the spec requires a manual check", () => {
    const outcome = recorded(chainReport("A", { status: "done", manual_checks: ["open the TUI"] }), true);

    expect(outcome.recorded).toBe("built_awaiting_check");
    expect(outcome.state.items.A).toEqual({
      status: "built_awaiting_check",
      reason: "open the TUI",
      attempts: 1,
      updatedAt: NOW,
    });
  });

  it("records done as built_awaiting_check when the report lists manual checks", () => {
    const outcome = recorded(chainReport("A", { status: "done", manual_checks: ["x"] }), false);

    expect(outcome.recorded).toBe("built_awaiting_check");
    expect(outcome.state.items.A).toEqual({ status: "built_awaiting_check", reason: "x", attempts: 1, updatedAt: NOW });
  });

  it("stores the manual checks as the reason of built_awaiting_check", () => {
    const report = chainReport("A", { status: "built_awaiting_check", manual_checks: ["check one", "check two"] });

    expect(recorded(report).state.items.A?.reason).toBe("check one; check two");
  });

  it("stores the open questions as the reason of blocked_decision", () => {
    const report = chainReport("A", { status: "blocked_decision", open_questions: ["Which API?", "Which name?"] });

    expect(recorded(report).state.items.A).toEqual({
      status: "blocked_decision",
      reason: "Which API?; Which name?",
      attempts: 1,
      updatedAt: NOW,
    });
  });

  it("falls back to the summary when the list for the reason is empty", () => {
    const report = chainReport("A", { status: "blocked_decision", summary: "needs a decision", open_questions: [] });

    expect(recorded(report).state.items.A?.reason).toBe("needs a decision");
  });

  it("stores the summary as the reason of failed", () => {
    const report = chainReport("A", { status: "failed", summary: "tests keep failing" });

    expect(recorded(report).state.items.A?.reason).toBe("tests keep failing");
  });

  it("returns the validation error and leaves the state alone", () => {
    expect(applyReport(inProgress(["A"]), chainReport("B"), false, NOW)).toEqual({
      ok: false,
      error: "B is not an unreported item of the current batch (current batch: A)",
    });
  });
});

describe("closeBatch", () => {
  it("closes unreported items as failed attempts and leaves reported ones alone", () => {
    const reported = applyReport(inProgress(["A", "B"], 1), chainReport("A"), false, NOW);
    if (!reported.ok) throw new Error(reported.error);

    const { state, closed } = closeBatch(reported.state, ["A", "B"], MISSING_REPORT_REASON, NOW);

    expect(closed).toEqual(["B"]);
    expect(state.items.A).toEqual(reported.state.items.A);
    expect(state.items.B).toEqual({ status: "failed", reason: MISSING_REPORT_REASON, attempts: 2, updatedAt: NOW });
  });

  it("touches only the given items", () => {
    const state = inProgress(["A", "B"]);

    const result = closeBatch(state, ["A"], "interrupted", NOW);

    expect(result.closed).toEqual(["A"]);
    expect(result.state.items.B).toEqual(state.items.B);
  });

  it("stores the reason it is given, distinct per cause", () => {
    const { state } = closeBatch(inProgress(["A"]), ["A"], CLOSED_BY_START_REASON, NOW);

    expect(state.items.A?.reason).toBe("batch closed by /backlog-chain-start before the item was reported");
    expect(CLOSED_BY_START_REASON).not.toBe(MISSING_REPORT_REASON);
  });

  it("changes nothing when every item is reported", () => {
    const state = stateWith({ A: "done" });

    expect(closeBatch(state, ["A", "Z"], MISSING_REPORT_REASON, NOW)).toEqual({ state, closed: [] });
  });
});

describe("batchInProgress", () => {
  it("is true while one of the items is still in_progress", () => {
    expect(batchInProgress(stateWith({ A: "done", B: "in_progress" }), ["A", "B"])).toBe(true);
  });

  it("is false once every item is reported or closed, and for an empty batch", () => {
    const state = stateWith({ A: "done", B: "failed", C: "in_progress" });

    expect(batchInProgress(state, ["A", "B"])).toBe(false);
    expect(batchInProgress(state, ["Z"])).toBe(false);
    expect(batchInProgress(state, [])).toBe(false);
  });
});

describe("leftoverReason", () => {
  it("closes the items of the current batch session as closed by /backlog-chain-start", () => {
    expect(leftoverReason(batchMarker(["A", "B"]), "B")).toBe(
      "batch closed by /backlog-chain-start before the item was reported",
    );
  });

  it("closes items as interrupted in an unmarked session or a session of another batch", () => {
    expect(leftoverReason(undefined, "A")).toBe("interrupted: the chain stopped before the item was reported");
    expect(leftoverReason(batchMarker(["B"]), "A")).toBe(INTERRUPTED_REASON);
  });
});

describe("leftoverMarker", () => {
  it("drops the marker of a session opened at Pi's startup, so its leftovers count as interrupted", () => {
    const marker = batchMarker(["A"]);

    expect(leftoverMarker(marker, "startup")).toBeUndefined();
    expect(leftoverReason(leftoverMarker(marker, "startup"), "A")).toBe(INTERRUPTED_REASON);
  });

  it("keeps the session marker after any other session start", () => {
    const marker = batchMarker(["A"]);

    for (const reason of ["new", "reload", "resume", "fork"]) expect(leftoverMarker(marker, reason)).toBe(marker);
    expect(leftoverMarker(undefined, "new")).toBeUndefined();
  });
});

describe("closeLeftovers", () => {
  it("closes every in_progress item as a failed attempt with its own reason", () => {
    const state = setItemState(inProgress(["A", "B"], 1), "Z", { status: "done", attempts: 1, updatedAt: T0 });
    const result = closeLeftovers(state, batchMarker(["B"]), NOW);

    expect(result.closed).toEqual([
      { id: "A", reason: INTERRUPTED_REASON },
      { id: "B", reason: CLOSED_BY_START_REASON },
    ]);
    expect(result.state.items.A).toEqual({ status: "failed", reason: INTERRUPTED_REASON, attempts: 2, updatedAt: NOW });
    expect(result.state.items.B).toEqual({ status: "failed", reason: CLOSED_BY_START_REASON, attempts: 2, updatedAt: NOW });
    expect(result.state.items.Z).toEqual(state.items.Z);
  });

  it("changes nothing without in_progress items", () => {
    const state = stateWith({ A: "done" });

    expect(closeLeftovers(state, undefined, NOW)).toEqual({ state, closed: [] });
  });
});

describe("kickoffFailed", () => {
  const closedByKickoff = (ids: readonly string[]) =>
    closeBatch(inProgress(ids), ids, kickoffFailedReason("No model selected"), NOW).state;

  it("is true when every batch item was closed because the kickoff could not be sent", () => {
    const state = closedByKickoff(["A", "B"]);

    expect(state.items.A?.reason).toBe("could not send the kickoff: No model selected");
    expect(kickoffFailed(state, ["A", "B"])).toBe(true);
  });

  it("is false when an item was closed for another reason", () => {
    const state = setItemState(closedByKickoff(["A"]), "B", {
      status: "failed",
      reason: MISSING_REPORT_REASON,
      attempts: 1,
      updatedAt: NOW,
    });

    expect(kickoffFailed(state, ["A", "B"])).toBe(false);
  });

  it("is false for reported or still in_progress items and for an empty batch", () => {
    expect(kickoffFailed(stateWith({ A: "done" }), ["A"])).toBe(false);
    expect(kickoffFailed(inProgress(["A"]), ["A"])).toBe(false);
    expect(kickoffFailed(EMPTY_STATE, [])).toBe(false);
  });
});
