import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, resolveConfig } from "../src/config.ts";

describe("resolveConfig", () => {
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
      analysisExtraTools: ["db_query", "telegram_message"],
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

  it.each([undefined, null, [], "config", 42])("rejects a non-object config: %j", (raw) => {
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

describe("analysisExtraTools", () => {
  it("is empty by default", () => {
    expect(DEFAULT_CONFIG.analysisExtraTools).toEqual([]);
    expect(resolveConfig({})).toMatchObject({ ok: true, config: { analysisExtraTools: [] } });
  });

  it("accepts a list of tool names, in the order given", () => {
    expect(resolveConfig({ analysisExtraTools: ["web_fetch", "db_query"] })).toMatchObject({
      ok: true,
      config: { analysisExtraTools: ["web_fetch", "db_query"] },
    });
  });

  it.each(["bash", "powershell", "BASH", "subagent", "subagent_workflow", "subagent_resume", "subagents_enable", "contact_supervisor", "structured_output"])(
    "rejects %s: it would defeat the analysis guard",
    (name) => {
      expect(resolveConfig({ analysisExtraTools: ["db_query", name] })).toEqual({
        ok: false,
        errors: [`analysisExtraTools[1]: ${name} cannot be allowed in analysis sessions: it would defeat the guard`],
      });
    },
  );

  it.each([[["a b"]], [[""]], [[3]], [[null]], [[" bash"]]])("rejects the entry %j that is not a tool name", (list) => {
    const result = resolveConfig({ analysisExtraTools: list });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual(["analysisExtraTools[0] must be a tool name without spaces"]);
  });

  it.each(["db_query", 3, null, {}])("rejects a value that is not a list: %j", (value) => {
    expect(resolveConfig({ analysisExtraTools: value })).toEqual({ ok: false, errors: ["analysisExtraTools must be an array of tool names"] });
  });

  it("accepts a name that only contains a forbidden word", () => {
    expect(resolveConfig({ analysisExtraTools: ["bash_history", "agent_subagent"] }).ok).toBe(true);
  });
});
