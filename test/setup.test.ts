import { describe, expect, it } from "vitest";
import { renderBacklog } from "../src/backlog.ts";
import { DEFAULT_CONFIG, type ChainConfig } from "../src/config.ts";
import { loadChain } from "../src/files.ts";
import { parseItem } from "../src/item.ts";
import {
  BACKLOG_FILE_CHOICES,
  BACKLOG_QUESTIONNAIRE,
  CONFIG_QUESTIONNAIRE,
  CONFIG_QUESTIONS,
  EXISTING_AT_SETUP,
  GLOBAL_QUESTIONNAIRE,
  SPECS_DIR_QUESTIONNAIRE,
  SPECS_FOLDER_CHOICES,
  SPECS_GUIDE,
  SPEC_TEMPLATE,
  answerQuestion,
  applySetup,
  configDraft,
  configFromDraft,
  configSummary,
  existingSpecIds,
  foreignBacklogMessage,
  globalConfigFromDraft,
  globalDraft,
  hasGitignoreEntry,
  isFinished,
  isForeignBacklog,
  markExistingDone,
  promptFor,
  readSpecsFolder,
  serializeConfig,
  setupSummary,
  specCount,
  specsElsewhereNotice,
  specsFolderTitle,
  startQuestionnaire,
  summarizeSpecsFolder,
  withGitignoreEntry,
  type Draft,
  type QuestionContext,
  type Questionnaire,
  type QuestionnaireState,
  type SetupPlan,
} from "../src/setup.ts";
import { EMPTY_STATE, serializeState } from "../src/state.ts";
import { memoryFs, stateWith } from "./helpers.ts";

const context: QuestionContext = { configDir: ".pi", models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5"], valueLabel: "default" };
const paths = { root: "/project", configDir: ".pi" };
const CONFIG = "/project/.pi/chain.json";
const STATE = "/project/.pi/chain/state.json";
const GLOBAL = "/home/me/.pi/agent/chain.json";
const NOW = "2026-12-11T19:30:00.000Z";
const spec = (frontmatter: string) => `---\n${frontmatter}\n---\n\n# Title\n`;

const keyAt = (questionnaire: Questionnaire, state: QuestionnaireState) => questionnaire.questions[state.position]?.key;

/** Answers questions in order, from the first one, and returns the state reached. */
function answerAll(
  questionnaire: Questionnaire,
  answers: readonly string[],
  draft: Draft = configDraft(DEFAULT_CONFIG),
  ctx: QuestionContext = context,
): QuestionnaireState {
  return answers.reduce((state, answer) => answerQuestion(questionnaire, state, answer, ctx), startQuestionnaire(questionnaire, draft));
}

/** Answers Enter (keep the value in place) until the question with the given key. */
function stateAt(key: string, draft: Draft = configDraft(DEFAULT_CONFIG), ctx: QuestionContext = context): QuestionnaireState {
  let state = startQuestionnaire(CONFIG_QUESTIONNAIRE, draft);
  while (keyAt(CONFIG_QUESTIONNAIRE, state) !== key) {
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, state, ctx);
    if (!prompt) throw new Error(`question ${key} not reached`);
    state = answerQuestion(CONFIG_QUESTIONNAIRE, state, prompt.kind === "select" ? (prompt.options[0] ?? "") : "", ctx);
  }
  return state;
}

/** Keeps every value: Enter on each question. */
function keepAll(questionnaire: Questionnaire, draft: Draft, ctx: QuestionContext = context): QuestionnaireState {
  let state = startQuestionnaire(questionnaire, draft);
  for (let prompt = promptFor(questionnaire, state, ctx); prompt; prompt = promptFor(questionnaire, state, ctx)) {
    state = answerQuestion(questionnaire, state, prompt.kind === "select" ? (prompt.options[0] ?? "") : "", ctx);
  }
  return state;
}

describe("CONFIG_QUESTIONS", () => {
  it("asks one question per option, grouped by topic in order", () => {
    const topics = [...new Set(CONFIG_QUESTIONS.map((question) => question.topic))];

    expect(topics).toEqual(["Paths and tests", "Batches and limits", "Execution and agents", "Final review", "Watcher and retries"]);
    expect(CONFIG_QUESTIONS.map((question) => question.key)).toEqual([
      "backlog",
      "specsDir",
      "analystStagingDir",
      "logsDir",
      "testCommand",
      "pointBudget",
      "maxHoursPerChain",
      "maxCostPerChain",
      "executor",
      "agents.analyst",
      "agents.worker",
      "agents.reviewer",
      "review.enabled",
      "review.model",
      "review.thinking",
      "watcher.debounceSeconds",
      "watcher.fallbackPollMinutes",
      "watchdogMinutes",
      "retry.maxAttempts",
      "retry.backoffMinutes",
      "retry.quotaPollMinutes",
    ]);
  });
});

describe("promptFor", () => {
  it("shows the default of a free value in the title of a text input", () => {
    const state = startQuestionnaire(CONFIG_QUESTIONNAIRE, configDraft(DEFAULT_CONFIG));

    expect(promptFor(CONFIG_QUESTIONNAIRE, state, context)).toEqual({
      kind: "input",
      title: "Paths and tests · backlog\nGenerated backlog view (a project-relative file)\nDefault: backlog.md (press Enter to keep it)",
    });
  });

  it("labels the value in place as current in /backlog-chain-config", () => {
    const current = { ...context, valueLabel: "current" as const };
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt("pointBudget", configDraft({ ...DEFAULT_CONFIG, pointBudget: 9 }), current), current);

    expect(prompt?.title).toContain("Current: 9 (press Enter to keep it)");
  });

  it("offers fixed choices with the value in place first", () => {
    expect(promptFor(CONFIG_QUESTIONNAIRE, stateAt("executor"), context)).toMatchObject({
      kind: "select",
      options: ["auto (default)", "pi-subagents", "direct"],
    });
    expect(promptFor(CONFIG_QUESTIONNAIRE, stateAt("review.thinking"), context)).toMatchObject({
      options: ["same as the session (default)", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
    });
  });

  it("offers the available models plus same as the session for review.model", () => {
    expect(promptFor(CONFIG_QUESTIONNAIRE, stateAt("review.model"), context)).toMatchObject({
      kind: "select",
      options: ["same as the session (default)", "anthropic/claude-sonnet-4-5", "openai/gpt-5"],
    });
  });

  it("keeps a configured model that is not among the available ones as the first option", () => {
    const draft = configDraft({ ...DEFAULT_CONFIG, review: { enabled: true, model: "sonnet" } });
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt("review.model", draft), context);

    expect(prompt).toMatchObject({
      options: ["sonnet (default)", "same as the session", "anthropic/claude-sonnet-4-5", "openai/gpt-5"],
    });
  });

  it("shows the error of the refused answer under the question", () => {
    const state = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("pointBudget"), "0", context);

    expect(promptFor(CONFIG_QUESTIONNAIRE, state, context)?.title).toMatch(/\nInvalid answer: pointBudget must be a positive number$/);
  });

  it("returns undefined once every question is answered", () => {
    const state = keepAll(CONFIG_QUESTIONNAIRE, configDraft(DEFAULT_CONFIG));

    expect(isFinished(CONFIG_QUESTIONNAIRE, state)).toBe(true);
    expect(promptFor(CONFIG_QUESTIONNAIRE, state, context)).toBeUndefined();
  });
});

describe("answerQuestion", () => {
  it("keeps every default when each answer is empty", () => {
    const state = keepAll(CONFIG_QUESTIONNAIRE, configDraft(DEFAULT_CONFIG));

    expect(configFromDraft(state.draft, ".pi")).toEqual(DEFAULT_CONFIG);
  });

  it("records a valid answer and moves to the next question", () => {
    const state = answerAll(CONFIG_QUESTIONNAIRE, ["docs/backlog.md"]);

    expect(state.draft.backlog).toBe("docs/backlog.md");
    expect(state.error).toBeUndefined();
    expect(keyAt(CONFIG_QUESTIONNAIRE, state)).toBe("specsDir");
  });

  it.each([
    ["backlog", "../backlog.md", "backlog must be a relative path inside the project"],
    ["backlog", ".pi/chain/state.json", "backlog must not overwrite the chain's own files (.pi/chain.json, .pi/chain/)"],
    ["specsDir", "/abs/specs", "specsDir must be a relative path inside the project"],
    ["pointBudget", "0", "pointBudget must be a positive number"],
    ["pointBudget", "six", "pointBudget must be a positive number"],
    ["maxCostPerChain", "-5", "maxCostPerChain must be a positive number"],
    ["retry.maxAttempts", "1.5", "retry.maxAttempts must be a positive integer"],
    ["retry.backoffMinutes", "1, 0", "retry.backoffMinutes must be a non-empty array of positive numbers"],
    ["retry.backoffMinutes", "1, x", "retry.backoffMinutes must be a non-empty array of positive numbers"],
  ])("asks %s again after the invalid answer %j, with the error", (key, answer, error) => {
    const before = stateAt(key);
    const after = answerQuestion(CONFIG_QUESTIONNAIRE, before, answer, context);

    expect(after).toEqual({ draft: before.draft, position: before.position, error });
  });

  it("clears the error once the question gets a valid answer", () => {
    const refused = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("pointBudget"), "0", context);
    const accepted = answerQuestion(CONFIG_QUESTIONNAIRE, refused, "8", context);

    expect(accepted.error).toBeUndefined();
    expect(accepted.draft.pointBudget).toBe(8);
    expect(keyAt(CONFIG_QUESTIONNAIRE, accepted)).toBe("maxHoursPerChain");
  });

  it("reads numbers, lists and trims text", () => {
    let state = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("testCommand"), "  composer test  ", context);
    expect(state.draft.testCommand).toBe("composer test");
    state = answerQuestion(CONFIG_QUESTIONNAIRE, state, "2.5", context);
    expect(state.draft.pointBudget).toBe(2.5);

    const list = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("retry.backoffMinutes"), "2, 10 30", context);
    expect(list.draft.retry).toMatchObject({ backoffMinutes: [2, 10, 30] });
  });

  it("sets the optional cost cap and removes it with none", () => {
    const set = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("maxCostPerChain"), "50", context);
    expect(set.draft.maxCostPerChain).toBe(50);

    const capped = configDraft({ ...DEFAULT_CONFIG, maxCostPerChain: 50 });
    const removed = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("maxCostPerChain", capped), "None", context);
    expect("maxCostPerChain" in removed.draft).toBe(false);
  });

  it("maps a choice label to its value, and same as the session removes the field", () => {
    const thinking = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("review.thinking"), "high", context);
    expect(thinking.draft.review).toEqual({ enabled: true, thinking: "high" });

    const draft = configDraft({ ...DEFAULT_CONFIG, review: { enabled: true, model: "openai/gpt-5" } });
    const session = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("review.model", draft), "same as the session", context);
    expect(session.draft.review).toEqual({ enabled: true });
  });

  it("refuses a label that is not an option", () => {
    const before = stateAt("executor");

    expect(answerQuestion(CONFIG_QUESTIONNAIRE, before, "claude", context)).toMatchObject({
      position: before.position,
      error: "choose one of the options",
    });
  });

  it("skips agents and review.enabled with the direct executor", () => {
    const state = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("executor"), "direct", context);

    expect(keyAt(CONFIG_QUESTIONNAIRE, state)).toBe("review.model");
  });

  it("asks agents and review.enabled with the other executors", () => {
    let state = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("executor"), "pi-subagents", context);
    expect(keyAt(CONFIG_QUESTIONNAIRE, state)).toBe("agents.analyst");
    state = answerQuestion(CONFIG_QUESTIONNAIRE, state, "my-scout", context);
    state = answerQuestion(CONFIG_QUESTIONNAIRE, state, "", context);
    state = answerQuestion(CONFIG_QUESTIONNAIRE, state, "", context);
    expect(keyAt(CONFIG_QUESTIONNAIRE, state)).toBe("review.enabled");
    state = answerQuestion(CONFIG_QUESTIONNAIRE, state, "off", context);

    expect(state.draft.agents).toEqual({ analyst: "my-scout", worker: "worker", reviewer: "reviewer" });
    expect(state.draft.review).toEqual({ enabled: false });
  });

  it("skips agents and review.enabled when a direct executor is already configured", () => {
    const draft = configDraft({ ...DEFAULT_CONFIG, executor: "direct" });
    const state = stateAt("executor", draft);

    expect(keyAt(CONFIG_QUESTIONNAIRE, answerQuestion(CONFIG_QUESTIONNAIRE, state, "direct (default)", context))).toBe("review.model");
  });

  it("asks only specsDir in the specs folder questionnaire", () => {
    const state = answerAll(SPECS_DIR_QUESTIONNAIRE, ["docs/backlog-specs"]);

    expect(isFinished(SPECS_DIR_QUESTIONNAIRE, state)).toBe(true);
    expect(state.draft.specsDir).toBe("docs/backlog-specs");
  });
});

describe("GLOBAL_QUESTIONNAIRE", () => {
  const start = globalDraft("Europe/Rome");

  it("ends at once when the weekly reset is skipped, with no global settings", () => {
    const prompt = promptFor(GLOBAL_QUESTIONNAIRE, startQuestionnaire(GLOBAL_QUESTIONNAIRE, start), context);
    expect(prompt).toMatchObject({ kind: "select" });
    expect(prompt?.kind === "select" && prompt.options[0]).toBe("skip (no weekly reset) (default)");

    const state = answerAll(GLOBAL_QUESTIONNAIRE, ["skip (no weekly reset) (default)"], start);
    expect(isFinished(GLOBAL_QUESTIONNAIRE, state)).toBe(true);
    expect(globalConfigFromDraft(state.draft)).toEqual({});
  });

  it("asks time and timezone after a day, with 09:00 and the local time zone as defaults", () => {
    let state = answerAll(GLOBAL_QUESTIONNAIRE, ["monday"], start);
    expect(promptFor(GLOBAL_QUESTIONNAIRE, state, context)?.title).toContain("Default: 09:00");
    state = answerQuestion(GLOBAL_QUESTIONNAIRE, state, "", context);
    expect(promptFor(GLOBAL_QUESTIONNAIRE, state, context)?.title).toContain("Default: Europe/Rome");
    state = answerQuestion(GLOBAL_QUESTIONNAIRE, state, "", context);

    expect(globalConfigFromDraft(state.draft)).toEqual({
      quotaWeeklyReset: { day: "monday", time: "09:00", timezone: "Europe/Rome" },
    });
  });

  it("asks again after an invalid time or time zone", () => {
    const atTime = answerAll(GLOBAL_QUESTIONNAIRE, ["friday", "25:00"], start);
    expect(atTime.error).toBe("quotaWeeklyReset.time must be a 24-hour time as HH:MM");

    const atZone = answerAll(GLOBAL_QUESTIONNAIRE, ["friday", "07:30", "Mars/Olympus"], start);
    expect(atZone.error).toBe("quotaWeeklyReset.timezone must be an IANA time zone such as Europe/Rome");
    expect(globalConfigFromDraft(answerQuestion(GLOBAL_QUESTIONNAIRE, atZone, "UTC", context).draft)).toEqual({
      quotaWeeklyReset: { day: "friday", time: "07:30", timezone: "UTC" },
    });
  });
});

describe("serializeConfig", () => {
  it("writes every field explicitly, in a fixed order", () => {
    expect(JSON.parse(serializeConfig(DEFAULT_CONFIG))).toEqual({
      backlog: "backlog.md",
      specsDir: "docs/specs",
      analystStagingDir: ".pi/chain/staging",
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
    });
    expect(Object.keys(JSON.parse(serializeConfig(DEFAULT_CONFIG)))).toEqual([
      "backlog",
      "specsDir",
      "analystStagingDir",
      "testCommand",
      "logsDir",
      "pointBudget",
      "maxHoursPerChain",
      "executor",
      "agents",
      "review",
      "watcher",
      "watchdogMinutes",
      "retry",
    ]);
    expect(serializeConfig(DEFAULT_CONFIG).endsWith("}\n")).toBe(true);
  });

  it("writes the optional fields only when they are set", () => {
    const config: ChainConfig = {
      ...DEFAULT_CONFIG,
      maxCostPerChain: 20,
      review: { thinking: "low", model: "openai/gpt-5", enabled: false },
    };
    const written = JSON.parse(serializeConfig(config));

    expect(written.maxCostPerChain).toBe(20);
    expect(Object.keys(written).indexOf("maxCostPerChain")).toBe(Object.keys(written).indexOf("maxHoursPerChain") + 1);
    expect(written.review).toEqual({ enabled: false, model: "openai/gpt-5", thinking: "low" });
    expect(Object.keys(written.review)).toEqual(["enabled", "model", "thinking"]);
  });

  it("round-trips through the draft and the validation", () => {
    const config: ChainConfig = { ...DEFAULT_CONFIG, maxCostPerChain: 20, executor: "direct" };

    expect(configFromDraft(configDraft(config), ".pi")).toEqual(config);
  });
});

describe("configFromDraft", () => {
  it("throws on an invalid draft", () => {
    expect(() => configFromDraft({ pointBudget: 0 }, ".pi")).toThrow("pointBudget must be a positive number");
  });
});

describe("configSummary", () => {
  it("lists every option with its value", () => {
    const lines = configSummary({ ...DEFAULT_CONFIG, maxCostPerChain: 5 }, context);

    expect(lines).toHaveLength(CONFIG_QUESTIONS.length);
    expect(lines).toContain("maxCostPerChain: 5");
    expect(lines).toContain("review.enabled: on");
    expect(lines).toContain("review.model: same as the session");
    expect(lines).toContain("retry.backoffMinutes: 1, 5, 15");
  });
});

describe("summarizeSpecsFolder", () => {
  it("counts files with metadata, without metadata and invalid", () => {
    const summary = summarizeSpecsFolder([
      { name: "A.md", text: spec("size: S") },
      { name: "B.md", text: "# Plain notes\n" },
      { name: "C.md", text: spec("title: Old format") },
      { name: "D.md", text: "---\n---\n# Empty frontmatter\n" },
      { name: "bad name.md", text: "# x\n" },
    ]);

    expect(summary).toEqual({ withMetadata: ["A"], withoutMetadata: ["B", "D"], invalid: ["C", "bad name"] });
    expect(specCount(summary)).toBe(5);
  });

  it("marks as done only the files whose name is a valid id", () => {
    expect(existingSpecIds({ withMetadata: ["B"], withoutMetadata: ["A"], invalid: ["C", "bad name"] })).toEqual(["A", "B", "C"]);
  });
});

describe("readSpecsFolder", () => {
  it("reads the spec files of the folder, ignored files excluded, writing nothing", async () => {
    const { fs, ops } = memoryFs({
      "/project/docs/specs/A.md": spec("size: S"),
      "/project/docs/specs/B.md": "# notes\n",
      "/project/docs/specs/README.md": "# Guide\n",
      "/project/docs/specs/_template.md": spec("size: M"),
      "/project/docs/specs/notes.txt": "x",
    });

    expect(await readSpecsFolder(fs, paths, "docs/specs")).toEqual({ withMetadata: ["A"], withoutMetadata: ["B"], invalid: [] });
    expect(ops).toEqual([]);
  });

  it("finds nothing in a missing folder", async () => {
    expect(specCount(await readSpecsFolder(memoryFs().fs, paths, "docs/specs"))).toBe(0);
  });
});

describe("specs folder texts", () => {
  it("summarizes the folder in the title", () => {
    const title = specsFolderTitle("docs/specs", { withMetadata: ["A"], withoutMetadata: ["B", "C"], invalid: [] });

    expect(title).toBe(
      [
        "docs/specs already contains 3 spec file(s):",
        "- 1 with backlog-chain metadata;",
        "- 2 without metadata: they would all be treated as ready work items, including work already done;",
        "- 0 invalid.",
      ].join("\n"),
    );
  });

  it("offers another folder, mark as done, as is and cancel, each saying what happens to the files", () => {
    expect(SPECS_FOLDER_CHOICES.map((entry) => entry.choice)).toEqual(["another_folder", "mark_done", "as_is", "cancel"]);
    for (const entry of SPECS_FOLDER_CHOICES.slice(0, 3)) expect(entry.label).toContain("Your files are not modified.");
    expect(SPECS_FOLDER_CHOICES[3]?.label).toContain("nothing is written");
  });

  it("warns that specs elsewhere are neither used nor converted", () => {
    expect(specsElsewhereNotice("docs/specs")).toBe(
      "Only the files in docs/specs are read as work items. Existing specs elsewhere in the project are neither used nor converted.",
    );
  });
});

describe("markExistingDone", () => {
  it("records the items as done with the reason existing at setup", () => {
    expect(markExistingDone(EMPTY_STATE, ["A", "B"], NOW).items).toEqual({
      A: { status: "done", reason: EXISTING_AT_SETUP, attempts: 0, updatedAt: NOW },
      B: { status: "done", reason: EXISTING_AT_SETUP, attempts: 0, updatedAt: NOW },
    });
    expect(EXISTING_AT_SETUP).toBe("existing at setup");
  });

  it("keeps the items that already have a state", () => {
    const state = stateWith({ A: "failed" });

    expect(markExistingDone(state, ["A", "B"], NOW).items.A).toEqual(state.items.A);
  });

  it("returns the same state when there is nothing to add", () => {
    expect(markExistingDone(EMPTY_STATE, [], NOW)).toBe(EMPTY_STATE);
  });
});

describe("isForeignBacklog", () => {
  it("is false when there is no backlog file", () => {
    expect(isForeignBacklog(null)).toBe(false);
  });

  it("is false for a backlog generated by the chain", () => {
    const generated = renderBacklog({ items: [], invalid: [], statuses: new Map(), backlogPath: "backlog.md", specsDir: "docs/specs" });

    expect(isForeignBacklog(generated)).toBe(false);
  });

  it.each(["", "# My backlog\n\n- [ ] something\n", "# Readme\n"])("is true for a file written by hand: %j", (text) => {
    expect(isForeignBacklog(text)).toBe(true);
  });
});

describe("foreign backlog texts", () => {
  it("asks only the backlog question again", () => {
    expect(BACKLOG_QUESTIONNAIRE.questions.map((question) => question.key)).toEqual(["backlog"]);
  });

  it("offers another path, saying the file is not modified, or cancelling", () => {
    expect(BACKLOG_FILE_CHOICES.map((entry) => entry.choice)).toEqual(["another_path", "cancel"]);
    expect(BACKLOG_FILE_CHOICES[0]?.label).toContain("Your file is not modified.");
    expect(BACKLOG_FILE_CHOICES[1]?.label).toContain("nothing is written");
  });

  it("names the file in the message", () => {
    expect(foreignBacklogMessage("README.md")).toBe(
      "README.md already exists and was not generated by backlog-chain: the setup does not overwrite it",
    );
  });
});

describe(".gitignore entry", () => {
  it.each([".pi/chain/", ".pi/chain", "/.pi/chain/", "  /.pi/chain  "])("finds the entry %j", (line) => {
    expect(hasGitignoreEntry(`node_modules/\n${line}\n`, ".pi")).toBe(true);
  });

  it.each([null, "", "node_modules/\n", ".pi/chain/logs/\n"])("misses the entry in %j", (text) => {
    expect(hasGitignoreEntry(text, ".pi")).toBe(false);
  });

  it("appends the entry and keeps the existing lines", () => {
    expect(withGitignoreEntry(null, ".pi")).toBe(".pi/chain/\n");
    expect(withGitignoreEntry("node_modules/", ".pi")).toBe("node_modules/\n.pi/chain/\n");
    expect(withGitignoreEntry("node_modules/\n", ".pi")).toBe("node_modules/\n.pi/chain/\n");
  });
});

describe("guide and template", () => {
  it("documents the spec format and the ignored files in the guide", () => {
    for (const text of ["file name is the item id", "README.md", "_template.md", "size: M", "deps: []", "manual_check"]) {
      expect(SPECS_GUIDE).toContain(text);
    }
  });

  it("gives a template that is a valid item with every field once copied", () => {
    const result = parseItem("NEW-1", SPEC_TEMPLATE);

    expect(result).toEqual({
      ok: true,
      item: { id: "NEW-1", size: "M", area: "general", mode: "pipeline", priority: 3, deps: [], manualCheck: false },
    });
  });
});

describe("setupSummary", () => {
  const plan: SetupPlan = { config: DEFAULT_CONFIG, markDone: [], addGitignoreEntry: false };

  it("lists the settings and the files to create", () => {
    const lines = setupSummary(plan, paths, context, GLOBAL);

    expect(lines[0]).toBe(".pi/chain.json:");
    expect(lines).toContain("  specsDir: docs/specs");
    expect(lines).toContain("docs/specs/README.md (guide) and docs/specs/_template.md (template), unless they already exist");
    expect(lines).toContain("backlog.md, generated from the specs");
    expect(lines.some((line) => line.includes(".gitignore") || line.includes(GLOBAL) || line.includes("done"))).toBe(false);
  });

  it("adds the specs marked as done, the .gitignore entry and the global settings when chosen", () => {
    const lines = setupSummary(
      {
        ...plan,
        markDone: ["A", "B"],
        addGitignoreEntry: true,
        globalConfig: { quotaWeeklyReset: { day: "monday", time: "09:00", timezone: "UTC" } },
      },
      paths,
      context,
      GLOBAL,
    );

    expect(lines).toContain("2 existing spec(s) recorded as done in .pi/chain/state.json");
    expect(lines).toContain(".gitignore: add .pi/chain/");
    expect(lines).toContain(`${GLOBAL}: weekly quota reset monday 09:00 UTC`);
  });
});

describe("applySetup", () => {
  const plan: SetupPlan = { config: DEFAULT_CONFIG, markDone: [], addGitignoreEntry: false };

  it("writes the guide, the template and the backlog, then chain.json last; no state or global file", async () => {
    const { fs, files, ops } = memoryFs({ "/project/docs/specs/A.md": spec("size: S") });

    expect(await applySetup(fs, paths, plan, GLOBAL, NOW)).toEqual({ ok: true });

    expect(files.get(CONFIG)).toBe(serializeConfig(DEFAULT_CONFIG));
    expect(files.get("/project/docs/specs/README.md")).toBe(SPECS_GUIDE);
    expect(files.get("/project/docs/specs/_template.md")).toBe(SPEC_TEMPLATE);
    expect(files.get("/project/backlog.md")).toContain("[A](docs/specs/A.md)");
    expect(files.get("/project/backlog.md")).not.toContain("_template");
    expect(files.has(STATE)).toBe(false);
    expect(files.has(GLOBAL)).toBe(false);
    expect(files.has("/project/.gitignore")).toBe(false);
    expect(ops.at(-1)).toEqual({ op: "rename", from: "/project/.pi/.chain.json.tmp", to: CONFIG });
    expect(ops.filter((op) => op.op === "rename" && op.to === CONFIG)).toHaveLength(1);
  });

  it("leaves an existing guide and template alone", async () => {
    const { fs, files } = memoryFs({ "/project/docs/specs/README.md": "mine", "/project/docs/specs/_template.md": "mine too" });

    await applySetup(fs, paths, plan, GLOBAL, NOW);

    expect(files.get("/project/docs/specs/README.md")).toBe("mine");
    expect(files.get("/project/docs/specs/_template.md")).toBe("mine too");
  });

  it("creates the guide and template in the configured specs folder", async () => {
    const { fs, files } = memoryFs();

    await applySetup(fs, paths, { ...plan, config: { ...DEFAULT_CONFIG, specsDir: "items" } }, GLOBAL, NOW);

    expect(files.has("/project/items/README.md")).toBe(true);
    expect(files.has("/project/items/_template.md")).toBe(true);
  });

  it("merges the specs marked as done into the existing state", async () => {
    const existing = stateWith({ A: "failed" });
    const { fs, files } = memoryFs({
      [STATE]: serializeState(existing),
      "/project/docs/specs/A.md": spec("size: S"),
      "/project/docs/specs/B.md": "# B\n",
    });

    await applySetup(fs, paths, { ...plan, markDone: ["A", "B"] }, GLOBAL, NOW);

    expect(JSON.parse(files.get(STATE) ?? "")).toEqual({
      version: 1,
      items: {
        A: existing.items.A,
        B: { status: "done", reason: "existing at setup", attempts: 0, updatedAt: NOW },
      },
    });
    const loaded = await loadChain(fs, paths);
    expect(loaded.kind === "ok" && loaded.chain.state.items.B?.status).toBe("done");
    expect(files.get("/project/backlog.md")).toContain("Closed items: 1");
  });

  it("writes nothing when state.json is invalid", async () => {
    const { fs, files, ops } = memoryFs({ [STATE]: "{" });

    const result = await applySetup(fs, paths, { ...plan, markDone: ["A"] }, GLOBAL, NOW);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors[0]).toMatch(/^invalid \.pi\/chain\/state\.json: /);
    expect(ops).toEqual([]);
    expect([...files.keys()]).toEqual([STATE]);
  });

  it("writes nothing when the backlog path holds a file the chain did not generate", async () => {
    const { fs, files, ops } = memoryFs({ "/project/backlog.md": "# My backlog\n" });
    const globalConfig = { quotaWeeklyReset: { day: "monday" as const, time: "09:00", timezone: "UTC" } };

    const result = await applySetup(fs, paths, { ...plan, markDone: ["A"], addGitignoreEntry: true, globalConfig }, GLOBAL, NOW);

    expect(result).toEqual({ ok: false, errors: [foreignBacklogMessage("backlog.md")] });
    expect(ops).toEqual([]);
    expect([...files.entries()]).toEqual([["/project/backlog.md", "# My backlog\n"]]);
  });

  it("rewrites a backlog the chain already generated", async () => {
    const old = renderBacklog({ items: [], invalid: [], statuses: new Map(), backlogPath: "backlog.md", specsDir: "docs/specs" });
    const { fs, files } = memoryFs({ "/project/backlog.md": old, "/project/docs/specs/A.md": spec("size: S") });

    expect(await applySetup(fs, paths, plan, GLOBAL, NOW)).toEqual({ ok: true });

    expect(files.get("/project/backlog.md")).toContain("[A](docs/specs/A.md)");
    expect(files.has(CONFIG)).toBe(true);
  });

  it("writes the global settings and the .gitignore entry when chosen", async () => {
    const { fs, files } = memoryFs({ "/project/.gitignore": "node_modules/\n" });
    const globalConfig = { quotaWeeklyReset: { day: "monday" as const, time: "09:00", timezone: "UTC" } };

    await applySetup(fs, paths, { ...plan, addGitignoreEntry: true, globalConfig }, GLOBAL, NOW);

    expect(JSON.parse(files.get(GLOBAL) ?? "")).toEqual(globalConfig);
    expect(files.get("/project/.gitignore")).toBe("node_modules/\n.pi/chain/\n");
  });

  it("does not add the .gitignore entry twice", async () => {
    const { fs, ops } = memoryFs({ "/project/.gitignore": ".pi/chain/\n" });

    await applySetup(fs, paths, { ...plan, addGitignoreEntry: true }, GLOBAL, NOW);

    expect(ops.some((op) => op.op === "rename" && op.to === "/project/.gitignore")).toBe(false);
  });

  it("leaves the project not initialized when a write before chain.json fails", async () => {
    const { fs, files } = memoryFs({}, { write: "/project/.backlog.md.tmp" });

    await expect(applySetup(fs, paths, plan, GLOBAL, NOW)).rejects.toThrow("write failed");
    expect(files.has(CONFIG)).toBe(false);
  });
});
