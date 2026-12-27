import { isForbiddenTool } from "./analyst-tools.ts";

export const EXECUTORS = ["auto", "pi-subagents", "direct"] as const;
export type Executor = (typeof EXECUTORS)[number];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** Final review owned by the extension. Unset model or thinking means the session's. */
export interface ReviewConfig {
  readonly enabled: boolean;
  readonly model?: string;
  readonly thinking?: ThinkingLevel;
}

/** Agent name used for each role by subagent executors. */
export interface AgentRoles {
  readonly analyst: string;
  readonly worker: string;
  readonly reviewer: string;
}

export interface WatcherConfig {
  readonly debounceSeconds: number;
  readonly fallbackPollMinutes: number;
}

/** Retry policy for failed attempts and quota blocks. */
export interface RetryConfig {
  readonly maxAttempts: number;
  readonly backoffMinutes: readonly number[];
  readonly quotaPollMinutes: number;
}

/** Per-project chain settings, read from `.pi/chain.json`. */
export interface ChainConfig {
  readonly backlog: string;
  readonly specsDir: string;
  readonly analystStagingDir: string;
  /** Tools, besides the built-in ones, that analysis sessions may also use; the operator answers for what they do. */
  readonly analysisExtraTools: readonly string[];
  readonly testCommand: string;
  readonly logsDir: string;
  readonly pointBudget: number;
  readonly maxHoursPerChain: number;
  /** Optional cost cap in USD; undefined means no cap. */
  readonly maxCostPerChain?: number;
  readonly executor: Executor;
  readonly agents: AgentRoles;
  readonly review: ReviewConfig;
  readonly watcher: WatcherConfig;
  readonly watchdogMinutes: number;
  readonly retry: RetryConfig;
}

export type ConfigResult =
  | { readonly ok: true; readonly config: ChainConfig }
  | { readonly ok: false; readonly errors: readonly string[] };

export const DEFAULT_CONFIG: ChainConfig = {
  backlog: "backlog.md",
  specsDir: "docs/specs",
  analystStagingDir: ".pi/chain/staging",
  analysisExtraTools: [],
  testCommand: "npm test",
  logsDir: ".pi/chain/logs",
  pointBudget: 6,
  maxHoursPerChain: 10,
  executor: "auto",
  agents: { analyst: "scout", worker: "worker", reviewer: "reviewer" },
  review: { enabled: true },
  watcher: { debounceSeconds: 5, fallbackPollMinutes: 5 },
  watchdogMinutes: 30,
  retry: { maxAttempts: 3, backoffMinutes: [1, 5, 15], quotaPollMinutes: 30 },
};

/** Returns the errors of a value found at `path` (dotted, empty for the root). */
export type Validator = (value: unknown, path: string) => string[];

/** A nested object whose present keys are validated; unknown keys are errors to catch typos. */
type Schema = { readonly [key: string]: Validator };

export const check =
  (isValid: (value: unknown) => boolean, expected: string): Validator =>
  (value, path) =>
    isValid(value) ? [] : [`${path} must be ${expected}`];

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPositiveNumber = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

const nonEmptyString = check((v) => typeof v === "string" && v.trim() !== "", "a non-empty string");
const positiveNumber = check(isPositiveNumber, "a positive number");
const positiveInteger = check((v) => Number.isInteger(v) && (v as number) > 0, "a positive integer");
const positiveNumberList = check(
  (v) => Array.isArray(v) && v.length > 0 && v.every(isPositiveNumber),
  "a non-empty array of positive numbers",
);
export const oneOf = (values: readonly string[]): Validator =>
  check((v) => values.includes(v as string), `one of ${values.join(", ")}`);
/** Tool names that analysis sessions may use: no spaces, and none that would defeat the guard (shells, subagent tools). */
const toolNameList: Validator = (value, path) => {
  if (!Array.isArray(value)) return [`${path} must be an array of tool names`];
  return value.flatMap((name, index) => {
    const at = `${path}[${index}]`;
    if (typeof name !== "string" || !/^\S+$/.test(name)) return [`${at} must be a tool name without spaces`];
    return isForbiddenTool(name) ? [`${at}: ${name} cannot be allowed in analysis sessions: it would defeat the guard`] : [];
  });
};
const boolean = check((v) => typeof v === "boolean", "a boolean");

export const object =
  (schema: Schema): Validator =>
  (value, path) => {
    if (!isRecord(value)) return [`${path} must be an object`];
    return Object.entries(value).flatMap(([key, field]) => {
      const fieldPath = path === "" ? key : `${path}.${key}`;
      const validator = schema[key];
      return validator ? validator(field, fieldPath) : [`${fieldPath} is not a known option`];
    });
  };

const CONFIG_SCHEMA: Validator = object({
  backlog: nonEmptyString,
  specsDir: nonEmptyString,
  analystStagingDir: nonEmptyString,
  analysisExtraTools: toolNameList,
  testCommand: nonEmptyString,
  logsDir: nonEmptyString,
  pointBudget: positiveNumber,
  maxHoursPerChain: positiveNumber,
  maxCostPerChain: positiveNumber,
  executor: oneOf(EXECUTORS),
  agents: object({ analyst: nonEmptyString, worker: nonEmptyString, reviewer: nonEmptyString }),
  review: object({ enabled: boolean, model: nonEmptyString, thinking: oneOf(THINKING_LEVELS) }),
  watcher: object({ debounceSeconds: positiveNumber, fallbackPollMinutes: positiveNumber }),
  watchdogMinutes: positiveNumber,
  retry: object({ maxAttempts: positiveInteger, backoffMinutes: positiveNumberList, quotaPollMinutes: positiveNumber }),
});

const section = <T extends object>(defaults: T, raw: unknown): T =>
  ({ ...defaults, ...(isRecord(raw) ? raw : {}) }) as T;

/**
 * Merges a raw `.pi/chain.json` value over the defaults; invalid input yields every error found.
 * A missing file is not a config: the project is not initialized (see `loadConfig`).
 */
export function resolveConfig(raw: unknown): ConfigResult {
  if (!isRecord(raw)) return { ok: false, errors: ["config must be a JSON object"] };

  const errors = CONFIG_SCHEMA(raw, "");
  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    config: {
      ...DEFAULT_CONFIG,
      ...raw,
      agents: section(DEFAULT_CONFIG.agents, raw.agents),
      review: section(DEFAULT_CONFIG.review, raw.review),
      watcher: section(DEFAULT_CONFIG.watcher, raw.watcher),
      retry: section(DEFAULT_CONFIG.retry, raw.retry),
    } as ChainConfig,
  };
}
