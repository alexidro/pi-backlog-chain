import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, resolveConfig } from "../src/config.ts";

describe("resolveConfig", () => {
  it("returns the defaults when the config file is missing", () => {
    expect(resolveConfig(undefined)).toEqual({ ok: true, config: DEFAULT_CONFIG });
  });

  it("returns the defaults for an empty object", () => {
    expect(resolveConfig({})).toEqual({ ok: true, config: DEFAULT_CONFIG });
  });

  it("has no cost cap by default", () => {
    expect(DEFAULT_CONFIG.maxCostPerChain).toBeUndefined();
  });

  it("enables the final review with the session model and thinking by default", () => {
    expect(DEFAULT_CONFIG.review).toEqual({ enabled: true });
  });

  it("merges a partial config over the defaults, including nested sections", () => {
    const result = resolveConfig({
      pointBudget: 8,
      agents: { worker: "my-worker" },
      review: { thinking: "low" },
      watcher: { debounceSeconds: 10 },
      retry: { maxAttempts: 5 },
    });

    expect(result).toEqual({
      ok: true,
      config: {
        ...DEFAULT_CONFIG,
        pointBudget: 8,
        agents: { analyst: "scout", worker: "my-worker", reviewer: "reviewer" },
        review: { enabled: true, thinking: "low" },
        watcher: { debounceSeconds: 10, fallbackPollMinutes: 5 },
        retry: { maxAttempts: 5, backoffMinutes: [1, 5, 15], quotaPollMinutes: 30 },
      },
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
      maxCostPerChain: 20,
      executor: "direct",
      agents: { analyst: "a", worker: "w", reviewer: "r" },
      review: { enabled: false, model: "anthropic/claude-sonnet-4-5", thinking: "high" },
      watcher: { debounceSeconds: 2, fallbackPollMinutes: 1 },
      watchdogMinutes: 15,
      retry: { maxAttempts: 1, backoffMinutes: [2], quotaPollMinutes: 15 },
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
      maxCostPerChain: -1,
      executor: "claude",
      agents: { worker: "" },
      review: { enabled: "yes", model: "", thinking: "extreme" },
      watchdogMinutes: "30",
      retry: { maxAttempts: 1.5, backoffMinutes: [], quotaPollMinutes: -1 },
    });

    expect(result).toEqual({
      ok: false,
      errors: [
        "backlog must be a non-empty string",
        "pointBudget must be a positive number",
        "maxHoursPerChain must be a positive number",
        "maxCostPerChain must be a positive number",
        "executor must be one of auto, pi-subagents, direct",
        "agents.worker must be a non-empty string",
        "review.enabled must be a boolean",
        "review.model must be a non-empty string",
        "review.thinking must be one of off, minimal, low, medium, high, xhigh, max",
        "watchdogMinutes must be a positive number",
        "retry.maxAttempts must be a positive integer",
        "retry.backoffMinutes must be a non-empty array of positive numbers",
        "retry.quotaPollMinutes must be a positive number",
      ],
    });
  });

  it("rejects backoff lists containing invalid values", () => {
    expect(resolveConfig({ retry: { backoffMinutes: [1, 0] } })).toEqual({
      ok: false,
      errors: ["retry.backoffMinutes must be a non-empty array of positive numbers"],
    });
  });

  it("rejects unknown keys at any depth to catch typos", () => {
    expect(
      resolveConfig({ pointBuget: 6, agents: { planner: "oracle" }, retry: { maxAttempt: 3 } }),
    ).toEqual({
      ok: false,
      errors: [
        "pointBuget is not a known option",
        "agents.planner is not a known option",
        "retry.maxAttempt is not a known option",
      ],
    });
  });

  it.each(["agents", "review", "watcher", "retry"])("rejects a %s value that is not an object", (key) => {
    expect(resolveConfig({ [key]: 3 })).toEqual({ ok: false, errors: [`${key} must be an object`] });
  });
});
