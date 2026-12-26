import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, type RetryConfig } from "../src/config.ts";
import type { QuotaWeeklyReset } from "../src/global-config.ts";
import {
  MAX_TIMER_MS,
  backoffMinutes,
  classifyError,
  displayTime,
  earliestRetry,
  nextWeeklyReset,
  MAX_QUOTA_THAWS_WITHOUT_REPORT,
  quotaLoopReason,
  quotaWakeAt,
  retryAtFor,
  retrySummary,
  scheduleRetries,
  timerDelayMs,
} from "../src/retry.ts";
import { EMPTY_STATE, setItemState, type ItemState } from "../src/state.ts";
import { stateWith } from "./helpers.ts";

const RETRY: RetryConfig = DEFAULT_CONFIG.retry;
const NOW = "2026-05-04T08:00:00.000Z";
const failed = (attempts: number, extra: Partial<ItemState> = {}): ItemState => ({
  status: "failed",
  reason: "tests failed",
  attempts,
  updatedAt: NOW,
  ...extra,
});

describe("backoffMinutes", () => {
  it("waits each listed value in turn, then repeats the last", () => {
    expect([1, 2, 3, 4, 9].map((attempts) => backoffMinutes(RETRY, attempts))).toEqual([1, 5, 15, 15, 15]);
  });

  it("uses the single value of a one-value list for every retry", () => {
    expect([1, 2, 5].map((attempts) => backoffMinutes({ ...RETRY, backoffMinutes: [10] }, attempts))).toEqual([10, 10, 10]);
  });
});

describe("retryAtFor", () => {
  it("is now plus the backoff while attempts are left", () => {
    expect(retryAtFor(failed(1), RETRY, NOW)).toBe("2026-05-04T08:01:00.000Z");
    expect(retryAtFor(failed(2), RETRY, NOW)).toBe("2026-05-04T08:05:00.000Z");
  });

  it("is undefined once maxAttempts is used: the failure is final", () => {
    expect(retryAtFor(failed(3), RETRY, NOW)).toBeUndefined();
    expect(retryAtFor(failed(1), { ...RETRY, maxAttempts: 1 }, NOW)).toBeUndefined();
  });
});

describe("scheduleRetries", () => {
  it("gives the failed items a retry time and leaves the others alone", () => {
    const state = setItemState(setItemState(stateWith({ B: "done", C: "blocked_decision" }), "A", failed(1)), "D", failed(3));

    const next = scheduleRetries(state, ["A", "B", "C", "D", "X"], RETRY, NOW);

    expect(next.items.A).toEqual(failed(1, { retryAt: "2026-05-04T08:01:00.000Z" }));
    expect(next.items.B).toBe(state.items.B);
    expect(next.items.C).toBe(state.items.C);
    expect(next.items.D).toEqual(failed(3));
  });

  it("keeps a retry time already set", () => {
    const state = setItemState(EMPTY_STATE, "A", failed(1, { retryAt: NOW }));
    expect(scheduleRetries(state, ["A"], RETRY, "2026-05-04T09:00:00.000Z").items.A?.retryAt).toBe(NOW);
  });
});

describe("earliestRetry", () => {
  it("is the earliest future retry time of a failed item", () => {
    let state = setItemState(EMPTY_STATE, "A", failed(1, { retryAt: "2026-05-04T08:15:00.000Z" }));
    state = setItemState(state, "B", failed(1, { retryAt: "2026-05-04T08:05:00.000Z" }));
    state = setItemState(state, "C", failed(1, { retryAt: "2026-05-04T07:00:00.000Z" }));
    state = setItemState(state, "D", failed(3));

    expect(earliestRetry(state, NOW)).toBe("2026-05-04T08:05:00.000Z");
    expect(earliestRetry(EMPTY_STATE, NOW)).toBeUndefined();
  });
});

describe("retrySummary", () => {
  it("says when each item is tried again, and which failed for good", () => {
    let state = setItemState(EMPTY_STATE, "A", failed(1, { retryAt: "2026-05-04T08:01:00.000Z" }));
    state = setItemState(state, "B", failed(3));

    expect(retrySummary(state, ["A", "B"])).toBe("A is tried again after 2026-05-04 08:01 UTC; B failed for good (no attempts left)");
  });
});

describe("displayTime", () => {
  it("shows minutes in UTC", () => {
    expect(displayTime("2026-05-04T10:20:30.000+02:00")).toBe("2026-05-04 08:20 UTC");
  });
});

describe("classifyError", () => {
  it.each([
    [
      "Anthropic rate limit",
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}',
      { kind: "quota", weekly: false },
    ],
    ["ChatGPT usage limit", "You have hit your ChatGPT usage limit (plus plan). Try again in ~45 min.", { kind: "quota", weekly: false, resetAt: "2026-05-04T08:45:00.000Z" }],
    ["reset in hours and minutes", "Allowance reached. Resets in 3h 20m.", { kind: "quota", weekly: false, resetAt: "2026-05-04T11:20:00.000Z" }],
    ["reset as epoch seconds", "Claude AI usage limit reached|1777888800", { kind: "quota", weekly: false, resetAt: "2026-05-04T10:00:00.000Z" }],
    [
      "reset as a timestamp",
      "Rate limit reached for requests. Limit resets at 2026-05-04T15:00:00Z",
      { kind: "quota", weekly: false, resetAt: "2026-05-04T15:00:00.000Z" },
    ],
    ["weekly limit", "You have reached your weekly usage limit.", { kind: "quota", weekly: true }],
    ["a reset time already past", "Usage limit reached|1777860000", { kind: "quota", weekly: false }],
    ["low credit", "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.", { kind: "unrecoverable" }],
    ["quota that is billing", "You exceeded your current quota, please check your plan and billing details. (insufficient_quota)", { kind: "unrecoverable" }],
    ["bad key", '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', { kind: "unrecoverable" }],
    ["no key", "No API key found for anthropic", { kind: "unrecoverable" }],
    ["expired login", "OAuth token has expired. Run /login to sign in again.", { kind: "unrecoverable" }],
    ["network", "socket hang up", { kind: "other" }],
    ["server error", "500 Internal server error", { kind: "other" }],
    ["overload", '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', { kind: "other" }],
  ])("%s", (_name, message, expected) => {
    expect(classifyError(message, undefined, NOW)).toEqual(expected);
  });

  it("trusts the HTTP status Pi reported", () => {
    expect(classifyError("Request failed", { status: 401, headers: {} }, NOW)).toEqual({ kind: "unrecoverable" });
    expect(classifyError("Request failed", { status: 403, headers: {} }, NOW)).toEqual({ kind: "unrecoverable" });
    expect(classifyError("Request failed", { status: 429, headers: {} }, NOW)).toEqual({ kind: "quota", weekly: false });
    expect(classifyError("billing hard limit reached", { status: 429, headers: {} }, NOW)).toEqual({ kind: "unrecoverable" });
    expect(classifyError("authentication with the gateway is rate limited", { status: 429, headers: {} }, NOW)).toEqual({
      kind: "quota",
      weekly: false,
    });
  });

  it("takes the reset time from retry-after, in seconds or as a date", () => {
    expect(classifyError("Too many requests", { status: 429, headers: { "Retry-After": "120" } }, NOW)).toEqual({
      kind: "quota",
      weekly: false,
      resetAt: "2026-05-04T08:02:00.000Z",
    });
    const date = { status: 429, headers: { "retry-after": "Mon, 04 May 2026 09:30:00 GMT" } };
    expect(classifyError("Too many requests", date, NOW)).toMatchObject({ resetAt: "2026-05-04T09:30:00.000Z" });
    expect(classifyError("Too many requests", { status: 429, headers: { "retry-after-ms": "1500" } }, NOW)).toMatchObject({
      resetAt: "2026-05-04T08:00:01.500Z",
    });
  });

  it("prefers retry-after, then the text, then the earliest future reset header", () => {
    const headers = {
      "anthropic-ratelimit-unified-7d-reset": "1778320800",
      "anthropic-ratelimit-unified-5h-reset": "1777888800",
      "anthropic-ratelimit-unified-old-reset": "1777000000",
    };
    expect(classifyError("rate_limit_error", { status: 429, headers }, NOW)).toMatchObject({ resetAt: "2026-05-04T10:00:00.000Z" });
    expect(classifyError("rate_limit_error. Try again in 5 minutes", { status: 429, headers }, NOW)).toMatchObject({
      resetAt: "2026-05-04T08:05:00.000Z",
    });
    expect(classifyError("Try again in 5 minutes", { status: 429, headers: { ...headers, "retry-after": "60" } }, NOW)).toMatchObject({
      resetAt: "2026-05-04T08:01:00.000Z",
    });
  });
});

const ROME_MONDAY: QuotaWeeklyReset = { day: "monday", time: "09:00", timezone: "Europe/Rome" };

describe("nextWeeklyReset", () => {
  it("finds the reset later the same day", () => {
    expect(nextWeeklyReset(ROME_MONDAY, "2026-03-23T07:59:00.000Z")).toBe("2026-03-23T08:00:00.000Z");
  });

  it("moves to the next week once the reset time has passed, across the start of summer time", () => {
    expect(nextWeeklyReset(ROME_MONDAY, "2026-03-23T08:00:00.000Z")).toBe("2026-03-30T07:00:00.000Z");
    expect(nextWeeklyReset(ROME_MONDAY, "2026-03-28T12:00:00.000Z")).toBe("2026-03-30T07:00:00.000Z");
  });

  it("follows the end of summer time", () => {
    expect(nextWeeklyReset(ROME_MONDAY, "2026-10-24T12:00:00.000Z")).toBe("2026-10-26T08:00:00.000Z");
  });

  it("uses the weekday of the reset's time zone, not of UTC", () => {
    const newYork: QuotaWeeklyReset = { day: "sunday", time: "23:30", timezone: "America/New_York" };
    // Monday 03:00 UTC is still Sunday 23:00 in New York.
    expect(nextWeeklyReset(newYork, "2026-05-04T03:00:00.000Z")).toBe("2026-05-04T03:30:00.000Z");
  });

  it("waits a whole week when now is exactly the reset", () => {
    expect(nextWeeklyReset({ day: "friday", time: "00:00", timezone: "UTC" }, "2026-05-01T00:00:00.000Z")).toBe(
      "2026-05-08T00:00:00.000Z",
    );
  });

  it("takes the first existing time when summer time skips the reset time", () => {
    // 02:30 does not exist in Rome on 29 March 2026: the clock jumps from 02:00 to 03:00.
    const skipped: QuotaWeeklyReset = { day: "sunday", time: "02:30", timezone: "Europe/Rome" };
    expect(nextWeeklyReset(skipped, "2026-03-28T12:00:00.000Z")).toBe("2026-03-29T01:30:00.000Z");
  });
});

describe("quotaWakeAt", () => {
  it("uses the reset time stated in the error first", () => {
    const error = { kind: "quota", weekly: true, resetAt: "2026-05-04T10:00:00.000Z" } as const;
    expect(quotaWakeAt(error, ROME_MONDAY, 30, NOW)).toEqual({ at: "2026-05-04T10:00:00.000Z", source: "error" });
  });

  it("never wakes sooner than a minute from now", () => {
    const error = { kind: "quota", weekly: false, resetAt: "2026-05-04T08:00:10.000Z" } as const;
    expect(quotaWakeAt(error, undefined, 30, NOW)).toEqual({ at: "2026-05-04T08:01:00.000Z", source: "error" });
  });

  it("uses the weekly reset only for a weekly limit", () => {
    expect(quotaWakeAt({ kind: "quota", weekly: true }, ROME_MONDAY, 30, NOW)).toEqual({
      at: "2026-05-11T07:00:00.000Z",
      source: "weekly",
    });
    expect(quotaWakeAt({ kind: "quota", weekly: false }, ROME_MONDAY, 30, NOW)).toEqual({
      at: "2026-05-04T08:30:00.000Z",
      source: "poll",
    });
  });

  it("polls every quotaPollMinutes without a reset time or a weekly reset", () => {
    expect(quotaWakeAt({ kind: "quota", weekly: true }, undefined, 45, NOW)).toEqual({ at: "2026-05-04T08:45:00.000Z", source: "poll" });
  });
});

describe("quotaLoopReason", () => {
  it("lets a batch freeze again until it has had MAX_QUOTA_THAWS_WITHOUT_REPORT thaws without a report", () => {
    expect(MAX_QUOTA_THAWS_WITHOUT_REPORT).toBe(3);
    expect(quotaLoopReason(0, "429")).toBeUndefined();
    expect(quotaLoopReason(2, "429")).toBeUndefined();
    expect(quotaLoopReason(3, "429 Request too large")).toBe("the quota block came back after 3 thaws without any report: 429 Request too large");
  });
});

describe("timerDelayMs", () => {
  it("is never negative nor beyond the longest timer", () => {
    const nowMs = Date.parse(NOW);
    expect(timerDelayMs("2026-05-04T08:01:00.000Z", nowMs)).toBe(60_000);
    expect(timerDelayMs("2026-05-04T07:00:00.000Z", nowMs)).toBe(0);
    expect(timerDelayMs("2027-05-04T08:00:00.000Z", nowMs)).toBe(MAX_TIMER_MS);
  });
});
