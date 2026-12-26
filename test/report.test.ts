import { describe, expect, it } from "vitest";
import {
  CLOSED_BY_START_REASON,
  STOPPED_REPORT_ERROR,
  INTERRUPTED_REASON,
  MISSING_REPORT_REASON,
  applyReport,
  applyVerification,
  closeBatch,
  closeLeftovers,
  currentBatch,
  kickoffFailed,
  isLiveBatchSession,
  kickoffFailedReason,
  leftoverReason,
  markUnrecoverable,
  UNRECOVERABLE_REASON,
  unrecoverableReason,
  FROZEN_REPORT_ERROR,
  reportGate,
  reportResultText,
  revertBatch,
  startBatch,
  validateBatchMember,
  validateReport,
  withFailedBranch,
  type ChainReport,
  type ReportVerification,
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

describe("applyVerification", () => {
  const verified = (report: ChainReport, verification: ReportVerification, manualCheck = false) => {
    const outcome = applyVerification(inProgress(["A", "B"], 1), report, manualCheck, verification, NOW);
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome;
  };
  const rejection: ReportVerification = {
    kind: "failed",
    reason: "final review requested changes: missing test",
    findings: ["missing test", "wrong text"],
    failedBranch: "chain/failed/A-2",
  };

  it("records a passed item with its commit and one more attempt", () => {
    const outcome = verified(chainReport("A"), { kind: "passed", commit: "abc123" });

    expect(outcome.recorded).toBe("done");
    expect(outcome.state.items.A).toEqual({ status: "done", attempts: 2, updatedAt: NOW, commit: "abc123" });
  });

  it("keeps built_awaiting_check for a passed item with manual checks", () => {
    const outcome = verified(chainReport("A"), { kind: "passed", commit: "abc123" }, true);

    expect(outcome.recorded).toBe("built_awaiting_check");
    expect(outcome.state.items.A).toMatchObject({ status: "built_awaiting_check", commit: "abc123", attempts: 2 });
  });

  it("records a rejected item as failed with the reason, the findings and the branch", () => {
    const outcome = verified(chainReport("A", { status: "built_awaiting_check" }), rejection);

    expect(outcome.recorded).toBe("failed");
    expect(outcome.state.items.A).toEqual({
      status: "failed",
      reason: "final review requested changes: missing test",
      attempts: 2,
      updatedAt: NOW,
      findings: ["missing test", "wrong text"],
      failedBranch: "chain/failed/A-2",
    });
    expect(outcome.state.items.B?.status).toBe("in_progress");
  });

  it("records no branch when nothing was saved", () => {
    const outcome = verified(chainReport("A"), { kind: "failed", reason: "no changes to commit", findings: [] });

    expect(outcome.state.items.A).toEqual({ status: "failed", reason: "no changes to commit", attempts: 2, updatedAt: NOW, findings: [] });
  });

  it("refuses an item that is no longer in progress", () => {
    const outcome = applyVerification(stateWith({ A: "done" }), chainReport("A"), false, rejection, NOW);

    expect(outcome.ok).toBe(false);
  });
});

describe("withFailedBranch", () => {
  it("stores the branch on the given items only", () => {
    const state = withFailedBranch(stateWith({ A: "failed", B: "failed", C: "failed" }), ["A", "B", "X"], "chain/failed/A-1");

    expect(state.items.A?.failedBranch).toBe("chain/failed/A-1");
    expect(state.items.B?.failedBranch).toBe("chain/failed/A-1");
    expect(state.items.C?.failedBranch).toBeUndefined();
    expect(state.items.X).toBeUndefined();
  });
});

describe("reportResultText", () => {
  it("names the commit of a passed item", () => {
    expect(reportResultText(chainReport("A"), "done", { kind: "passed", commit: "0123456789abcdef" }, undefined)).toBe(
      "A passed verification: committed as 0123456789ab and recorded as done.",
    );
  });

  it("tells the agent that a rejected item is saved, reset and not to be retried", () => {
    const verification: ReportVerification = {
      kind: "failed",
      reason: "final review requested changes: missing test",
      findings: ["missing test", "wrong text"],
      failedBranch: "chain/failed/A-2",
    };

    expect(reportResultText(chainReport("A"), "failed", verification, undefined)).toBe(
      [
        "A was rejected and recorded as a failed attempt: final review requested changes: missing test",
        "Findings:",
        "- missing test",
        "- wrong text",
        "Its changes are saved on the branch chain/failed/A-2 and the working tree was reset to the last commit. Do not retry A in this session: move on to the next item.",
      ].join("\n"),
    );
  });

  it("says when a rejected item had nothing to save", () => {
    const text = reportResultText(chainReport("A"), "failed", { kind: "failed", reason: "no changes to commit", findings: [] }, undefined);

    expect(text).toBe(
      "A was rejected and recorded as a failed attempt: no changes to commit\nThere were no changes to save. Do not retry A in this session: move on to the next item.",
    );
  });

  it("records an unverified report and where its changes went", () => {
    const report = chainReport("A", { status: "blocked_decision" });

    expect(reportResultText(report, "blocked_decision", undefined, undefined)).toBe("Recorded A as blocked_decision.");
    expect(reportResultText(report, "blocked_decision", undefined, "chain/failed/A-1")).toBe(
      "Recorded A as blocked_decision. Its changes are saved on the branch chain/failed/A-1 and the working tree was reset to the last commit.",
    );
  });

  it("mentions pending manual checks", () => {
    expect(reportResultText(chainReport("A"), "built_awaiting_check", { kind: "passed", commit: "abc" }, undefined)).toBe(
      "A passed verification: committed as abc and recorded as built_awaiting_check (manual checks are pending).",
    );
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

describe("isLiveBatchSession", () => {
  it("is true for a session the chain has just opened or that was reloaded in the same Pi process", () => {
    expect(isLiveBatchSession("new")).toBe(true);
    expect(isLiveBatchSession("reload")).toBe(true);
  });

  it("is false for a session reopened at Pi's startup, through /resume or through /fork", () => {
    for (const reason of ["startup", "resume", "fork"]) expect(isLiveBatchSession(reason)).toBe(false);
  });
});

describe("reportGate", () => {
  it("accepts a report while the chain is active", () => {
    expect(reportGate({ live: true, chainActive: true })).toEqual({ ok: true });
  });

  it("refuses a report after the chain stopped on an error, telling the agent to end its turn", () => {
    const gate = reportGate({ live: true, chainActive: false, stopReason: "verification failed: tests did not run" });

    expect(gate).toEqual({
      ok: false,
      error: `${STOPPED_REPORT_ERROR} Reason: verification failed: tests did not run`,
    });
    expect(STOPPED_REPORT_ERROR).toContain("end your turn");
  });

  it("refuses a report after an error stop even if the chain flag is still set", () => {
    expect(reportGate({ live: true, chainActive: true, stopReason: "state write failed" }).ok).toBe(false);
  });

  it("accepts a report after a pause by Escape, which records no stop reason", () => {
    expect(reportGate({ live: true, chainActive: false })).toEqual({ ok: true });
  });

  it("accepts a report in a reopened (not live) session, as before", () => {
    expect(reportGate({ live: false, chainActive: false })).toEqual({ ok: true });
  });

  it("refuses every report while the chain is frozen, in any session, telling the agent to end its turn", () => {
    expect(reportGate({ live: true, chainActive: false, frozen: true })).toEqual({ ok: false, error: FROZEN_REPORT_ERROR });
    expect(reportGate({ live: false, chainActive: false, frozen: true }).ok).toBe(false);
    expect(FROZEN_REPORT_ERROR).toContain("end your turn");
    expect(FROZEN_REPORT_ERROR).toContain("/backlog-chain-thaw");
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

  it("charges no attempt to an item the chain stopped on for an unrecoverable error, and retries it at once", () => {
    const stopped = markUnrecoverable(inProgress(["A", "B"], 1), ["A"], "invalid x-api-key", T0);
    const result = closeLeftovers(stopped, undefined, NOW);

    const reason = "stopped by an unrecoverable error: invalid x-api-key";
    expect(result.closed).toEqual([
      { id: "A", reason: `${reason}; retried without counting an attempt` },
      { id: "B", reason: INTERRUPTED_REASON },
    ]);
    expect(result.state.items.A).toEqual({ status: "failed", reason, attempts: 1, updatedAt: NOW, retryAt: NOW });
    expect(result.state.items.B).toMatchObject({ status: "failed", attempts: 2 });
  });
});

describe("markUnrecoverable", () => {
  it("records the cause on the in_progress items only, without an attempt", () => {
    const state = setItemState(inProgress(["A"], 1), "B", { status: "done", attempts: 1, updatedAt: T0 });
    const next = markUnrecoverable(state, ["A", "B"], "Your credit balance is too low", NOW);

    expect(next.items.A).toEqual({
      status: "in_progress",
      attempts: 1,
      updatedAt: NOW,
      reason: unrecoverableReason("Your credit balance is too low"),
    });
    expect(next.items.B).toBe(state.items.B);
    expect(unrecoverableReason("x")).toBe(`${UNRECOVERABLE_REASON}: x`);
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
