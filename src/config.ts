/** Retry policy for failed sessions and quota blocks. */
export interface RetryConfig {
  readonly maxAttempts: number;
  readonly quotaPollMinutes: number;
}

/** Per-project chain settings, read from `.pi/chain.json`. */
export interface ChainConfig {
  readonly backlog: string;
  readonly specsDir: string;
  readonly analystStagingDir: string;
  readonly testCommand: string;
  readonly logsDir: string;
  readonly pointBudget: number;
  readonly maxHoursPerChain: number;
  readonly retry: RetryConfig;
}

export type ConfigResult =
  | { readonly ok: true; readonly config: ChainConfig }
  | { readonly ok: false; readonly errors: readonly string[] };

export const DEFAULT_CONFIG: ChainConfig = {
  backlog: "backlog.md",
  specsDir: "docs/specs",
  analystStagingDir: ".pi/chain/staging",
  testCommand: "npm test",
  logsDir: ".pi/chain/logs",
  pointBudget: 6,
  maxHoursPerChain: 10,
  retry: { maxAttempts: 3, quotaPollMinutes: 30 },
};

type Validator = (value: unknown, path: string) => string | undefined;

const nonEmptyString: Validator = (value, path) =>
  typeof value === "string" && value.trim() !== "" ? undefined : `${path} must be a non-empty string`;

const positiveNumber: Validator = (value, path) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? undefined : `${path} must be a positive number`;

const positiveInteger: Validator = (value, path) =>
  Number.isInteger(value) && (value as number) > 0 ? undefined : `${path} must be a positive integer`;

const TOP_LEVEL: Readonly<Record<Exclude<keyof ChainConfig, "retry">, Validator>> = {
  backlog: nonEmptyString,
  specsDir: nonEmptyString,
  analystStagingDir: nonEmptyString,
  testCommand: nonEmptyString,
  logsDir: nonEmptyString,
  pointBudget: positiveNumber,
  maxHoursPerChain: positiveNumber,
};

const RETRY: Readonly<Record<keyof RetryConfig, Validator>> = {
  maxAttempts: positiveInteger,
  quotaPollMinutes: positiveNumber,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Validates the present keys of `raw` against `schema`; unknown keys are errors to catch typos. */
function validateFields(
  raw: Record<string, unknown>,
  schema: Readonly<Record<string, Validator>>,
  prefix: string,
  ignore: readonly string[] = [],
): string[] {
  return Object.entries(raw).flatMap(([key, value]) => {
    if (ignore.includes(key)) return [];
    const validator = schema[key];
    const error = validator ? validator(value, `${prefix}${key}`) : `${prefix}${key} is not a known option`;
    return error ? [error] : [];
  });
}

/**
 * Merges a raw `.pi/chain.json` value over the defaults.
 * `undefined` (missing file) yields the defaults; invalid input yields every error found.
 */
export function resolveConfig(raw: unknown): ConfigResult {
  if (raw === undefined) return { ok: true, config: DEFAULT_CONFIG };
  if (!isRecord(raw)) return { ok: false, errors: ["config must be a JSON object"] };

  const errors = validateFields(raw, TOP_LEVEL, "", ["retry"]);
  const rawRetry = raw.retry;
  if (rawRetry !== undefined) {
    if (isRecord(rawRetry)) errors.push(...validateFields(rawRetry, RETRY, "retry."));
    else errors.push("retry must be an object");
  }
  if (errors.length > 0) return { ok: false, errors };

  const retry = isRecord(rawRetry) ? rawRetry : {};
  return {
    ok: true,
    config: {
      ...DEFAULT_CONFIG,
      ...raw,
      retry: { ...DEFAULT_CONFIG.retry, ...retry },
    } as ChainConfig,
  };
}
