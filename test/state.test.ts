import { describe, expect, it } from "vitest";
import { EMPTY_STATE, clearItemState, parseState, serializeState, setItemState } from "../src/state.ts";

const entry = { status: "done", attempts: 1, updatedAt: "2026-12-11T19:30:00.000Z", commit: "a1b2c3d" } as const;

describe("parseState", () => {
  it("returns the empty state when the file is missing", () => {
    expect(parseState(undefined)).toEqual({ ok: true, state: EMPTY_STATE });
  });

  it("accepts a valid state", () => {
    const raw = { version: 1, items: { "AUTH-1": entry } };
    expect(parseState(raw)).toEqual({ ok: true, state: raw });
  });

  it("accepts the branch and findings of a rejected attempt", () => {
    const failed = {
      status: "failed",
      attempts: 2,
      updatedAt: "2026-12-11T19:30:00.000Z",
      reason: "final review requested changes",
      failedBranch: "chain/failed/AUTH-1-2",
      findings: ["missing test", "wrong error message"],
    };
    const raw = { version: 1, items: { "AUTH-1": failed } };

    expect(parseState(raw)).toEqual({ ok: true, state: raw });
  });

  it("rejects a malformed branch or findings", () => {
    const base = { status: "failed", attempts: 1, updatedAt: "2026-12-11T19:30:00.000Z" };
    const raw = {
      version: 1,
      items: { A: { ...base, failedBranch: 1, findings: "one" }, B: { ...base, findings: ["ok", 2] } },
    };

    expect(parseState(raw)).toEqual({
      ok: false,
      errors: ["A.failedBranch must be a string", "A.findings must be an array of strings", "B.findings must be an array of strings"],
    });
  });

  it("accepts the retry time of a failed item and rejects one that is not a timestamp", () => {
    const base = { status: "failed", attempts: 1, updatedAt: "2026-12-11T19:30:00.000Z" };
    const raw = { version: 1, items: { A: { ...base, retryAt: "2026-12-11T19:31:00.000Z" } } };

    expect(parseState(raw)).toEqual({ ok: true, state: raw });
    expect(parseState({ version: 1, items: { A: { ...base, retryAt: "soon" }, B: { ...base, retryAt: 5 } } })).toEqual({
      ok: false,
      errors: ["A.retryAt must be an ISO timestamp", "B.retryAt must be an ISO timestamp"],
    });
  });

  it.each([null, [], { version: 2, items: {} }, { version: 1 }, { version: 1, items: [] }])(
    "rejects a malformed root: %j",
    (raw) => {
      expect(parseState(raw)).toEqual({
        ok: false,
        errors: ["state must be an object with version 1 and an items object"],
      });
    },
  );

  it("reports every invalid entry field", () => {
    const raw = {
      version: 1,
      items: {
        A: { status: "ready", attempts: -1, updatedAt: "yesterday", reason: 3 },
        "../x": entry,
        B: "done",
      },
    };

    expect(parseState(raw)).toEqual({
      ok: false,
      errors: [
        "A.status must be one of in_progress, done, built_awaiting_check, blocked_decision, failed",
        "A.attempts must be a non-negative integer",
        "A.updatedAt must be an ISO timestamp",
        "A.reason must be a string",
        "../x is not a valid item id",
        "B must be an object",
      ],
    });
  });
});

describe("state updates", () => {
  it("sets and clears entries without mutating the original", () => {
    const withA = setItemState(EMPTY_STATE, "A", entry);

    expect(EMPTY_STATE.items).toEqual({});
    expect(withA.items).toEqual({ A: entry });
    expect(clearItemState(withA, "A").items).toEqual({});
    expect(withA.items).toEqual({ A: entry });
  });

  it("serializes with sorted ids and a trailing newline", () => {
    const state = setItemState(setItemState(EMPTY_STATE, "B", entry), "A", entry);
    const text = serializeState(state);

    expect(Object.keys(JSON.parse(text).items)).toEqual(["A", "B"]);
    expect(text.endsWith("}\n")).toBe(true);
    expect(parseState(JSON.parse(text))).toEqual({ ok: true, state: JSON.parse(text) });
  });
});
