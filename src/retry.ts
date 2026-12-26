import type { RetryConfig } from "./config.ts";
import { WEEKDAYS, type QuotaWeeklyReset } from "./global-config.ts";
import { setItemState, type ChainState, type ItemState } from "./state.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Minutes to wait before the next attempt of an item that has failed `failedAttempts` times: the first retry waits
 * the first value, and the last value repeats once the list runs out.
 */
export function backoffMinutes(retry: RetryConfig, failedAttempts: number): number {
  const list = retry.backoffMinutes;
  const index = Math.min(Math.max(failedAttempts, 1), list.length) - 1;
  return list[index] as number;
}

/**
 * When a failed entry is tried again: `now` plus its backoff while it has attempts left, undefined once it used
 * `retry.maxAttempts` (the failure is final and parks its dependents).
 */
export function retryAtFor(entry: ItemState, retry: RetryConfig, now: string): string | undefined {
  if (entry.attempts >= retry.maxAttempts) return undefined;
  return new Date(Date.parse(now) + backoffMinutes(retry, entry.attempts) * MINUTE_MS).toISOString();
}

/**
 * Gives every given item that has just become `failed` its retry time (see `retryAtFor`). A failed entry without
 * `retryAt` is final; one that already has it is left alone.
 */
export function scheduleRetries(state: ChainState, ids: readonly string[], retry: RetryConfig, now: string): ChainState {
  return ids.reduce((next, id) => {
    const entry = next.items[id];
    if (entry?.status !== "failed" || entry.retryAt !== undefined) return next;
    const retryAt = retryAtFor(entry, retry, now);
    return retryAt === undefined ? next : setItemState(next, id, { ...entry, retryAt });
  }, state);
}

/** The earliest retry time among the failed items still waiting for one, or undefined when none waits. */
export function earliestRetry(state: ChainState, now: string): string | undefined {
  const pending = Object.values(state.items)
    .flatMap((entry) => (entry.status === "failed" && entry.retryAt !== undefined ? [entry.retryAt] : []))
    .filter((at) => Date.parse(at) > Date.parse(now))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return pending[0];
}

/** A timestamp for people: `2026-05-04 07:00 UTC`. */
export const displayTime = (iso: string): string => `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** What happens next to items just closed as failed: when each one is tried again, or that its failure is final. */
export function retrySummary(state: ChainState, ids: readonly string[]): string {
  const retries = ids.flatMap((id) => {
    const retryAt = state.items[id]?.retryAt;
    return retryAt === undefined ? [] : [`${id} is tried again after ${displayTime(retryAt)}`];
  });
  const final = ids.filter((id) => state.items[id]?.status === "failed" && state.items[id]?.retryAt === undefined);
  const finalText = final.length > 0 ? [`${final.join(", ")} failed for good (no attempts left)`] : [];
  return [...retries, ...finalText].join("; ");
}

/** The HTTP status and headers of the provider's last error response, when Pi reported them. */
export interface ProviderResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
}

/**
 * What a model error means for the chain: a quota or rate limit (`resetAt` when the error says when it ends, `weekly`
 * when it names a weekly limit), an unrecoverable error (credentials, billing) that needs the operator, or anything
 * else, which costs the attempt like any other failure.
 */
export type ErrorClass =
  | { readonly kind: "quota"; readonly resetAt?: string; readonly weekly: boolean }
  | { readonly kind: "unrecoverable" }
  | { readonly kind: "other" };

export type QuotaError = Extract<ErrorClass, { kind: "quota" }>;

const UNRECOVERABLE_TEXT =
  /billing|credit balance|insufficient.?(?:quota|credits?|funds|balance)|payment|invalid.?(?:api.?key|x-api-key|token|credentials)|authenticat|unauthori[sz]ed|(?<![a-z0-9])40[13](?![a-z0-9])|forbidden|permission.?denied|no api key|api.?key (?:is )?(?:missing|not (?:found|set|configured|valid))|credentials|(?:token|session) (?:has )?expired|log ?in again|\/login/i;
const QUOTA_TEXT =
  /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|too many requests|quota|usage.?limit|limit (?:reached|exceeded)|resource.?exhausted|allowance/i;
const WEEKLY_TEXT = /week|7.?days?(?![a-z])/i;

const UNIT_MS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(?:d|days?)$/i, DAY_MS],
  [/^(?:h|hrs?|hours?)$/i, HOUR_MS],
  [/^(?:m|mins?|minutes?)$/i, MINUTE_MS],
  [/^(?:s|secs?|seconds?)$/i, 1000],
];
const DURATION_PART = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi;

/** Milliseconds of a duration such as `3h 20m`, `45 min`, `6m0s` or `2 days`; undefined when nothing is found. */
function durationMs(text: string): number | undefined {
  let total = 0;
  let found = false;
  for (const match of text.matchAll(DURATION_PART)) {
    const unit = UNIT_MS.find(([pattern]) => pattern.test(match[2] as string));
    if (!unit) continue;
    total += Number(match[1]) * unit[1];
    found = true;
  }
  return found ? total : undefined;
}

const RELATIVE_TEXT =
  /(?:try again|retry|resets?|reset|available again|wait)\s*(?:in|after)\s*~?\s*((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])[\s,]*(?:and\s*)?)+)/i;
const ISO_TEXT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/;
const RESET_CONTEXT = /reset|until|again|after|available/i;
const EPOCH_TEXT = /(?:\||reset\w*"?\s*[:=]\s*"?)(\d{10})(?!\d)/i;

/** A reset time stated in the error text: a relative wait, an ISO timestamp, or epoch seconds. */
function resetFromText(text: string, nowMs: number): number | undefined {
  const relative = RELATIVE_TEXT.exec(text);
  const wait = relative ? durationMs(relative[1] as string) : undefined;
  if (wait !== undefined) return nowMs + wait;
  const iso = ISO_TEXT.exec(text);
  if (iso && RESET_CONTEXT.test(text)) return Date.parse(iso[0]);
  const epoch = EPOCH_TEXT.exec(text);
  return epoch ? Number(epoch[1]) * 1000 : undefined;
}

/** A header value as a time: epoch seconds, a date, plain seconds from now, or a duration such as `6m0s`. */
function headerTime(value: string, nowMs: number): number | undefined {
  const text = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const number = Number(text);
    return number > 1e9 ? number * 1000 : nowMs + number * 1000;
  }
  const date = Date.parse(text);
  if (!Number.isNaN(date)) return date;
  const wait = durationMs(text);
  return wait === undefined ? undefined : nowMs + wait;
}

const lowerCaseHeaders = (headers: Readonly<Record<string, string>>) =>
  new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

/** The `retry-after-ms` or `retry-after` header as a time. */
function retryAfterHeader(headers: ReadonlyMap<string, string>, nowMs: number): number | undefined {
  const retryAfterMs = Number(headers.get("retry-after-ms"));
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) return nowMs + retryAfterMs;
  const retryAfter = headers.get("retry-after");
  return retryAfter === undefined ? undefined : headerTime(retryAfter, nowMs);
}

/**
 * The earliest future time among the `*reset*` headers (such as `anthropic-ratelimit-unified-reset`). The earliest
 * is the safe choice: waking too early only costs one more test call.
 */
function earliestResetHeader(headers: ReadonlyMap<string, string>, nowMs: number): number | undefined {
  const resets = [...headers.entries()]
    .filter(([name]) => name.includes("reset"))
    .flatMap(([, value]) => {
      const at = headerTime(value, nowMs);
      return at !== undefined && at > nowMs ? [at] : [];
    })
    .sort((a, b) => a - b);
  return resets[0];
}

const BILLING_TEXT = /billing|credit|payment/i;

/**
 * Classifies the error that ended a run (or the final reviewer, or a quota test call). The HTTP status comes first
 * when Pi reported it: 401, 402 and 403 are unrecoverable, 429 is a quota block unless the text speaks of billing.
 * Otherwise the text decides, with the unrecoverable patterns first, so "quota exceeded, check your billing" stops the
 * chain instead of waiting for a reset that will not come. The reset time is taken from `retry-after`, then from the
 * text, then from the `*reset*` headers; only a future time counts.
 */
export function classifyError(message: string, response: ProviderResponse | undefined, now: string): ErrorClass {
  const status = response?.status;
  if (status === 401 || status === 402 || status === 403) return { kind: "unrecoverable" };
  if (UNRECOVERABLE_TEXT.test(message) && (status !== 429 || BILLING_TEXT.test(message))) return { kind: "unrecoverable" };
  if (status !== 429 && !QUOTA_TEXT.test(message)) return { kind: "other" };

  const nowMs = Date.parse(now);
  const headers = lowerCaseHeaders(response?.headers ?? {});
  const candidates = [retryAfterHeader(headers, nowMs), resetFromText(message, nowMs), earliestResetHeader(headers, nowMs)];
  const resetMs = candidates.find((at) => at !== undefined && !Number.isNaN(at) && at > nowMs);
  const weekly = WEEKLY_TEXT.test(message);
  return resetMs === undefined
    ? { kind: "quota", weekly }
    : { kind: "quota", weekly, resetAt: new Date(resetMs).toISOString() };
}

/** The wall-clock parts of an instant in a time zone. */
function zonedParts(timeZone: string, utcMs: number) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  const parts = Object.fromEntries(format.formatToParts(new Date(utcMs)).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/** How far the time zone's clock is ahead of UTC at that instant, in milliseconds. */
function zoneOffsetMs(timeZone: string, utcMs: number): number {
  const p = zonedParts(timeZone, utcMs);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(utcMs / 1000) * 1000;
}

/**
 * The instant a wall-clock time has in the time zone. A time skipped by a daylight saving change (02:30 on the
 * spring-forward night) comes out one hour later, the first time that exists.
 */
function zonedTimeToUtc(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - zoneOffsetMs(timeZone, guess);
  return guess - zoneOffsetMs(timeZone, first);
}

/** The next weekly quota reset strictly after `now`, from the day, time and time zone of the global config. */
export function nextWeeklyReset(reset: QuotaWeeklyReset, now: string): string {
  const nowMs = Date.parse(now);
  const [hour, minute] = reset.time.split(":").map(Number) as [number, number];
  const today = zonedParts(reset.timezone, nowMs);
  // Date.getUTCDay counts from Sunday; WEEKDAYS starts on Monday.
  const target = (WEEKDAYS.indexOf(reset.day) + 1) % 7;
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    if (day.getUTCDay() !== target) continue;
    const at = zonedTimeToUtc(reset.timezone, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute);
    if (at > nowMs) return new Date(at).toISOString();
  }
  // Unreachable: within eight days the weekday comes back after `now`.
  return new Date(nowMs + 7 * DAY_MS).toISOString();
}

/** Where the wake-up time of a quota block came from. */
export const WAKE_SOURCES = ["error", "weekly", "poll"] as const;
export type WakeSource = (typeof WAKE_SOURCES)[number];

export interface QuotaWake {
  readonly at: string;
  readonly source: WakeSource;
}

/** The earliest wake-up after a quota block: a stated reset time sooner than this is pushed back to it. */
export const MIN_QUOTA_WAIT_MINUTES = 1;

/**
 * When the chain makes its test call after a quota block: the reset time stated in the error; otherwise the weekly
 * reset of the global config, but only for an error that names a weekly limit (a five-hour window must not wait a
 * week); otherwise `pollMinutes` from now.
 */
export function quotaWakeAt(
  error: QuotaError,
  weeklyReset: QuotaWeeklyReset | undefined,
  pollMinutes: number,
  now: string,
): QuotaWake {
  const nowMs = Date.parse(now);
  if (error.resetAt !== undefined) {
    const at = Math.max(Date.parse(error.resetAt), nowMs + MIN_QUOTA_WAIT_MINUTES * MINUTE_MS);
    return { at: new Date(at).toISOString(), source: "error" };
  }
  if (error.weekly && weeklyReset !== undefined) return { at: nextWeeklyReset(weeklyReset, now), source: "weekly" };
  return { at: new Date(nowMs + pollMinutes * MINUTE_MS).toISOString(), source: "poll" };
}

/**
 * A batch whose quota block came back after this many thaws without any report is closed (each item a failed
 * attempt) instead of freezing again: a block that a test call cannot see (a request too large for a per-minute
 * limit, a reviewer model the test call does not reach) would otherwise freeze and thaw forever.
 */
export const MAX_QUOTA_THAWS_WITHOUT_REPORT = 3;

/** Why a batch is closed instead of freezing again for a quota block, or undefined while it may still freeze. */
export function quotaLoopReason(thawsWithoutReport: number, cause: string): string | undefined {
  if (thawsWithoutReport < MAX_QUOTA_THAWS_WITHOUT_REPORT) return undefined;
  return `the quota block came back after ${thawsWithoutReport} thaws without any report: ${cause}`;
}

/** The longest delay `setTimeout` accepts; a later wake-up fires at this delay and is scheduled again. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Delay of a timer that fires at `at` (ISO), never negative and never beyond `MAX_TIMER_MS`. */
export function timerDelayMs(at: string, nowMs: number): number {
  return Math.min(Math.max(Date.parse(at) - nowMs, 0), MAX_TIMER_MS);
}
