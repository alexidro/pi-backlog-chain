import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, resolveConfig } from "../src/config.ts";

describe("resolveConfig", () => {
  it("returns the defaults when the config file is missing", () => {
    expect(resolveConfig(undefined)).toEqual({ ok: true, config: DEFAULT_CONFIG });
  });

  it("returns the defaults for an empty object", () => {
    expect(resolveConfig({})).toEqual({ ok: true, config: DEFAULT_CONFIG });
  });

  it("merges a partial config over the defaults, including nested retry", () => {
    const result = resolveConfig({ pointBudget: 8, retry: { maxAttempts: 5 } });

    expect(result).toEqual({
      ok: true,
      config: { ...DEFAULT_CONFIG, pointBudget: 8, retry: { maxAttempts: 5, quotaPollMinutes: 30 } },
    });
  });

  it("accepts a complete valid config", () => {
    const full = {
      backlog: "BACKLOG.md",
      specsDir: "specs",
      analystStagingDir: "staging",
      testCommand: "composer test",
      logsDir: "logs",
      pointBudget: 4,
      maxHoursPerChain: 2.5,
      retry: { maxAttempts: 1, quotaPollMinutes: 15 },
    };

    expect(resolveConfig(full)).toEqual({ ok: true, config: full });
  });

  it.each([null, [], "config", 42])("rejects a non-object config: %j", (raw) => {
    expect(resolveConfig(raw)).toEqual({ ok: false, errors: ["config must be a JSON object"] });
  });

  it("reports every invalid field", () => {
    const result = resolveConfig({
      backlog: "  ",
      pointBudget: 0,
      maxHoursPerChain: Number.POSITIVE_INFINITY,
      testCommand: 1,
      retry: { maxAttempts: 1.5, quotaPollMinutes: -1 },
    });

    expect(result).toEqual({
      ok: false,
      errors: [
        "backlog must be a non-empty string",
        "pointBudget must be a positive number",
        "maxHoursPerChain must be a positive number",
        "testCommand must be a non-empty string",
        "retry.maxAttempts must be a positive integer",
        "retry.quotaPollMinutes must be a positive number",
      ],
    });
  });

  it("rejects unknown keys to catch typos", () => {
    expect(resolveConfig({ pointBuget: 6, retry: { maxAttempt: 3 } })).toEqual({
      ok: false,
      errors: ["pointBuget is not a known option", "retry.maxAttempt is not a known option"],
    });
  });

  it("rejects a retry value that is not an object", () => {
    expect(resolveConfig({ retry: 3 })).toEqual({ ok: false, errors: ["retry must be an object"] });
  });
});
