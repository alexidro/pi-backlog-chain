import { check, isRecord, object, oneOf, type Validator } from "./config.ts";
import type { FileSystem } from "./files.ts";

export const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** When the account's weekly quota resets: a day, a 24-hour time and the IANA time zone they are in. */
export interface QuotaWeeklyReset {
  readonly day: Weekday;
  readonly time: string;
  readonly timezone: string;
}

/** Settings tied to the account rather than the project, read from `~/.pi/agent/chain.json`. */
export interface GlobalConfig {
  /** Undefined means no known weekly reset. */
  readonly quotaWeeklyReset?: QuotaWeeklyReset;
}

export type GlobalConfigResult =
  | { readonly ok: true; readonly config: GlobalConfig }
  | { readonly ok: false; readonly errors: readonly string[] };

export const DEFAULT_GLOBAL_CONFIG: GlobalConfig = {};

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** True for a time zone name `Intl` knows, such as `Europe/Rome` or `UTC`. */
export function isValidTimeZone(value: unknown): boolean {
  if (typeof value !== "string" || value.trim() === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const RESET_KEYS = ["day", "time", "timezone"] as const;

const quotaWeeklyReset: Validator = (value, path) => {
  const errors = object({
    day: oneOf(WEEKDAYS),
    time: check((v) => typeof v === "string" && TIME_PATTERN.test(v), "a 24-hour time as HH:MM"),
    timezone: check(isValidTimeZone, "an IANA time zone such as Europe/Rome"),
  })(value, path);
  if (!isRecord(value)) return errors;
  return [...errors, ...RESET_KEYS.filter((key) => value[key] === undefined).map((key) => `${path}.${key} is required`)];
};

const GLOBAL_SCHEMA: Validator = object({ quotaWeeklyReset });

/**
 * Validates a raw `~/.pi/agent/chain.json` value. `undefined` (missing file) yields the defaults: unlike the project
 * file, the global one is optional. Unknown keys are errors.
 */
export function resolveGlobalConfig(raw: unknown): GlobalConfigResult {
  if (raw === undefined) return { ok: true, config: DEFAULT_GLOBAL_CONFIG };
  if (!isRecord(raw)) return { ok: false, errors: ["global config must be a JSON object"] };
  const errors = GLOBAL_SCHEMA(raw, "");
  return errors.length > 0 ? { ok: false, errors } : { ok: true, config: raw as GlobalConfig };
}

/** Stable JSON of the global settings, fields in a fixed order. */
export function serializeGlobalConfig(config: GlobalConfig): string {
  const reset = config.quotaWeeklyReset;
  const value = reset ? { quotaWeeklyReset: { day: reset.day, time: reset.time, timezone: reset.timezone } } : {};
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Reads and validates the global settings file at `path`. A missing file yields the defaults; a file that is not JSON
 * is an error like any invalid content.
 */
export async function readGlobalConfig(fs: FileSystem, path: string): Promise<GlobalConfigResult> {
  const text = await fs.readText(path);
  if (text === null) return resolveGlobalConfig(undefined);
  try {
    return resolveGlobalConfig(JSON.parse(text));
  } catch (error) {
    return { ok: false, errors: [`not valid JSON: ${(error as Error).message}`] };
  }
}
