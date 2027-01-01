import { describe, expect, it } from "vitest";
import { renderBacklog } from "../src/backlog.ts";
import { DEFAULT_CONFIG, type ChainConfig } from "../src/config.ts";
import { loadChain } from "../src/files.ts";
import { labelChoices, plainText, type DialogChoice, type DialogText } from "../src/dialog.ts";
import { parseItem } from "../src/item.ts";
import {
  BACKLOG_FILE_CHOICES,
  BACKLOG_QUESTIONNAIRE,
  GITIGNORE_UNCOMMITTED_MESSAGE,
  NO_LONGER_INITIALIZED_MESSAGE,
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
  loadSetupState,
  setupStoppedMessage,
  configDraft,
  configFromDraft,
  BACK_TO_CONFIRMATION,
  MAX_COMPACT_SETTINGS,
  MAX_HELP_LINE_LENGTH,
  SHOW_FULL_SETTINGS,
  compactSettingsLines,
  configConfirmation,
  configSummary,
  settingsDifferingFromDefaults,
  setupConfirmation,
  existingSpecIds,
  foreignBacklogMessage,
  foreignBacklogTitle,
  gitignoreQuestion,
  globalConfigFromDraft,
  globalDraft,
  hasGitignoreEntry,
  isFinished,
  isForeignBacklog,
  markDoneSummary,
  markExistingDone,
  notInitializedAction,
  notInitializedTitle,
  promptFor,
  readSpecsFolder,
  serializeConfig,
  setupDoneReport,
  setupIntroTitle,
  setupSummary,
  specCount,
  specFilesWithInvalidName,
  specsElsewhereNotice,
  specsFolderTitle,
  startQuestionnaire,
  summarizeSpecsFolder,
  withGitignoreEntry,
  type Draft,
  type ConfirmationChoice,
  type QuestionContext,
  type Questionnaire,
  type QuestionnaireState,
  type SetupPlan,
} from "../src/setup.ts";
import type { InstalledTool } from "../src/analyst-tools.ts";
import { EMPTY_STATE, serializeState } from "../src/state.ts";
import { memoryFs, stateWith } from "./helpers.ts";

const context: QuestionContext = { configDir: ".pi", models: ["anthropic/claude-sonnet-4-5", "openai/gpt-5"], valueLabel: "default" };
const paths = { root: "/project", configDir: ".pi" };
const CONFIG = "/project/.pi/chain.json";
const STATE = "/project/.pi/chain/state.json";
const GLOBAL = "/home/me/.pi/agent/chain.json";
const NOW = "2026-12-11T19:30:00.000Z";
const spec = (frontmatter: string) => `---\n${frontmatter}\n---\n\n# Title\n`;
const labelsOf = (options: readonly DialogChoice[]) => options.map((option) => option.label);
/** The lines of a dialog text as the plain dialog shows them. */
const linesOf = (text: DialogText | undefined) => (text === undefined ? [] : plainText(text).split("\n"));

const keyAt = (questionnaire: Questionnaire, state: QuestionnaireState) => questionnaire.questions[state.position]?.key;

/** Answers questions in order, from the first one, and returns the state reached. */
function answerAll(
  questionnaire: Questionnaire,
  answers: readonly string[],
  draft: Draft = configDraft(DEFAULT_CONFIG),
  ctx: QuestionContext = context,
): QuestionnaireState {
  return answers.reduce((state, answer) => answerQuestion(questionnaire, state, answer, ctx), startQuestionnaire(questionnaire, draft, ctx));
}

/** Answers Enter (keep the value in place) until the question with the given key. */
function stateAt(key: string, draft: Draft = configDraft(DEFAULT_CONFIG), ctx: QuestionContext = context): QuestionnaireState {
  let state = startQuestionnaire(CONFIG_QUESTIONNAIRE, draft, ctx);
  while (keyAt(CONFIG_QUESTIONNAIRE, state) !== key) {
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, state, ctx);
    if (!prompt) throw new Error(`question ${key} not reached`);
    state = answerQuestion(CONFIG_QUESTIONNAIRE, state, prompt.kind === "select" ? (prompt.options[0]?.label ?? "") : "", ctx);
  }
  return state;
}

/** Keeps every value: Enter on each question. */
function keepAll(questionnaire: Questionnaire, draft: Draft, ctx: QuestionContext = context): QuestionnaireState {
  let state = startQuestionnaire(questionnaire, draft, ctx);
  for (let prompt = promptFor(questionnaire, state, ctx); prompt; prompt = promptFor(questionnaire, state, ctx)) {
    state = answerQuestion(questionnaire, state, prompt.kind === "select" ? (prompt.options[0]?.label ?? "") : "", ctx);
  }
  return state;
}

describe("CONFIG_QUESTIONS", () => {
  it("asks one question per option, grouped by topic in order", () => {
    const topics = [...new Set(CONFIG_QUESTIONS.map((question) => question.topic))];

    expect(topics).toEqual(["Paths and tests", "Batches and limits", "Execution and agents", "Final review", "Watcher and retries", "Analysis sessions"]);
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
      "analysisExtraTools",
    ]);
  });
});

describe("promptFor", () => {
  it("shows the default of a free value in the title of a text input", () => {
    const state = startQuestionnaire(CONFIG_QUESTIONNAIRE, configDraft(DEFAULT_CONFIG), context);

    const prompt = promptFor(CONFIG_QUESTIONNAIRE, state, context);

    expect(prompt?.kind).toBe("input");
    expect(linesOf(prompt?.title)).toEqual([
      "Paths and tests · backlog",
      "Generated backlog view (a project-relative file)",
      ...CONFIG_QUESTIONS[0]!.help,
      "Default: backlog.md",
      "Type a new value, or press Enter to keep it.",
    ]);
  });

  it("shows the help of the question between the heading and the value", () => {
    const lines = linesOf(promptFor(CONFIG_QUESTIONNAIRE, stateAt("testCommand"), context)?.title);

    expect(lines.slice(0, 2)).toEqual(["Paths and tests · testCommand", "Command that verifies an item"]);
    expect(lines.slice(2, 4).join(" ")).toContain("The command the chain runs after each item to check it works");
    expect(lines.slice(-2)).toEqual(["Default: npm test", "Type a new value, or press Enter to keep it."]);
  });

  it("tells what to do in a choice question, naming the value in place", () => {
    const title = linesOf(promptFor(CONFIG_QUESTIONNAIRE, stateAt("executor"), context)?.title).join("\n");

    expect(title).toContain("\nPick one. The first option is the default value.");
    const current = { ...context, valueLabel: "current" as const };
    expect(linesOf(promptFor(CONFIG_QUESTIONNAIRE, stateAt("executor", undefined, current), current)?.title).join("\n")).toContain(
      "Pick one. The first option is the current value.",
    );
  });

  it("labels the value in place as current in /backlog-chain-config", () => {
    const current = { ...context, valueLabel: "current" as const };
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt("pointBudget", configDraft({ ...DEFAULT_CONFIG, pointBudget: 9 }), current), current);

    expect(linesOf(prompt?.title).join("\n")).toContain("\nCurrent: 9\nType a new value, or press Enter to keep it.");
  });

  it("offers fixed choices with the value in place first", () => {
    expect(promptFor(CONFIG_QUESTIONNAIRE, stateAt("executor"), context)).toMatchObject({
      kind: "select",
      options: labelChoices(["auto (default)", "pi-subagents", "direct"]),
    });
    expect(promptFor(CONFIG_QUESTIONNAIRE, stateAt("review.thinking"), context)).toMatchObject({
      options: labelChoices(["same as the session (default)", "off", "minimal", "low", "medium", "high", "xhigh", "max"]),
    });
  });

  it("offers the available models plus same as the session for review.model", () => {
    expect(promptFor(CONFIG_QUESTIONNAIRE, stateAt("review.model"), context)).toMatchObject({
      kind: "select",
      options: labelChoices(["same as the session (default)", "anthropic/claude-sonnet-4-5", "openai/gpt-5"]),
    });
  });

  it("keeps a configured model that is not among the available ones as the first option", () => {
    const draft = configDraft({ ...DEFAULT_CONFIG, review: { enabled: true, model: "sonnet" } });
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt("review.model", draft), context);

    expect(prompt).toMatchObject({
      options: labelChoices(["sonnet (default)", "same as the session", "anthropic/claude-sonnet-4-5", "openai/gpt-5"]),
    });
  });

  it("shows the error of the refused answer under the question", () => {
    const state = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("pointBudget"), "0", context);

    expect(linesOf(promptFor(CONFIG_QUESTIONNAIRE, state, context)?.title).join("\n")).toMatch(/\nInvalid answer: pointBudget must be a positive number$/);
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
    ["specsDir", ".", 'specsDir "." is refused: analysis sessions write in it, and it is the project root, which holds .pi/ and .git/'],
    ["specsDir", ".pi/chain", 'specsDir ".pi/chain" is refused: analysis sessions write in it, and the chain keeps its own files in .pi/chain/'],
    ["analystStagingDir", ".pi", 'analystStagingDir ".pi" is refused: analysis sessions write in it, and Pi loads its settings and code from .pi/'],
    ["analystStagingDir", ".git/hooks", 'analystStagingDir ".git/hooks" is refused: analysis sessions write in it, and git keeps its settings and hooks (code it runs) in a .git/ folder'],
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

  it("lists the discovered agents in the agent questions and still takes any name", () => {
    const discovered = { ...context, agents: ["scout", "worker", "reviewer", "my-planner"] };
    const state = stateAt("agents.analyst", configDraft(DEFAULT_CONFIG), discovered);

    const prompt = promptFor(CONFIG_QUESTIONNAIRE, state, discovered);
    expect(prompt).toMatchObject({ kind: "input" });
    expect(linesOf(prompt?.title).join("\n")).toContain("Available: scout, worker, reviewer, my-planner; or type another name");

    const answered = answerQuestion(CONFIG_QUESTIONNAIRE, state, "something-else", discovered);
    expect(answered.draft.agents).toEqual({ analyst: "something-else", worker: "worker", reviewer: "reviewer" });
  });

  it("shows no agent list when the executor reports no agents", () => {
    for (const ctx of [context, { ...context, agents: [] }]) {
      const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt("agents.worker", configDraft(DEFAULT_CONFIG), ctx), ctx);

      expect(linesOf(prompt?.title).join("\n")).not.toContain("Available");
    }
  });

  it("asks only specsDir in the specs folder questionnaire", () => {
    const state = answerAll(SPECS_DIR_QUESTIONNAIRE, ["docs/backlog-specs"]);

    expect(isFinished(SPECS_DIR_QUESTIONNAIRE, state)).toBe(true);
    expect(state.draft.specsDir).toBe("docs/backlog-specs");
  });

  it("asks the specs folder again when the other folder reaches Pi's own files", () => {
    const state = answerAll(SPECS_DIR_QUESTIONNAIRE, [".pi"]);

    expect(isFinished(SPECS_DIR_QUESTIONNAIRE, state)).toBe(false);
    expect(state.error).toBe('specsDir ".pi" is refused: analysis sessions write in it, and Pi loads its settings and code from .pi/');
  });

  it("accepts the default staging folder and another folder under .pi/chain", () => {
    for (const answer of [".pi/chain/staging", ".pi/chain/drafts"]) {
      const after = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("analystStagingDir"), answer, context);

      expect(after.error).toBeUndefined();
      expect(after.draft.analystStagingDir).toBe(answer);
    }
  });

  it("refuses a logs folder that makes the staging folder one of the chain's own", () => {
    const after = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt("logsDir"), ".pi/chain/staging", context);

    expect(after.error).toContain("analystStagingDir");
    expect(after.error).toContain("the chain writes its logs there");
  });
});

describe("GLOBAL_QUESTIONNAIRE", () => {
  const start = globalDraft("Europe/Rome");

  it("ends at once when the weekly reset is skipped, with no global settings", () => {
    const prompt = promptFor(GLOBAL_QUESTIONNAIRE, startQuestionnaire(GLOBAL_QUESTIONNAIRE, start, context), context);
    expect(prompt).toMatchObject({ kind: "select" });
    expect(prompt?.kind === "select" && prompt.options[0]?.label).toBe("skip (no weekly reset) (default)");

    const state = answerAll(GLOBAL_QUESTIONNAIRE, ["skip (no weekly reset) (default)"], start);
    expect(isFinished(GLOBAL_QUESTIONNAIRE, state)).toBe(true);
    expect(globalConfigFromDraft(state.draft)).toEqual({});
  });

  it("asks time and timezone after a day, with 09:00 and the local time zone as defaults", () => {
    let state = answerAll(GLOBAL_QUESTIONNAIRE, ["monday"], start);
    expect(linesOf(promptFor(GLOBAL_QUESTIONNAIRE, state, context)?.title)).toContain("Default: 09:00");
    state = answerQuestion(GLOBAL_QUESTIONNAIRE, state, "", context);
    expect(linesOf(promptFor(GLOBAL_QUESTIONNAIRE, state, context)?.title)).toContain("Default: Europe/Rome");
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
    });
    expect(Object.keys(JSON.parse(serializeConfig(DEFAULT_CONFIG)))).toEqual([
      "backlog",
      "specsDir",
      "analystStagingDir",
      "analysisExtraTools",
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

describe("settingsDifferingFromDefaults", () => {
  it("is empty for the defaults", () => {
    expect(settingsDifferingFromDefaults(DEFAULT_CONFIG, context)).toEqual([]);
  });

  it("lists only the changed values, in the order of the questions", () => {
    const config = { ...DEFAULT_CONFIG, testCommand: "sh test.sh", maxCostPerChain: 5, retry: { ...DEFAULT_CONFIG.retry, backoffMinutes: [2, 4] } };

    expect(settingsDifferingFromDefaults(config, context)).toEqual([
      "testCommand: sh test.sh",
      "maxCostPerChain: 5",
      "retry.backoffMinutes: 2, 4",
    ]);
  });

  it("lists an optional value set away from its unset default", () => {
    const config = { ...DEFAULT_CONFIG, review: { enabled: true, model: "openai/gpt-5" } };

    expect(settingsDifferingFromDefaults(config, context)).toEqual(["review.model: openai/gpt-5"]);
  });
});

describe("compactSettingsLines", () => {
  it("says the settings are the defaults", () => {
    expect(compactSettingsLines(DEFAULT_CONFIG, context)).toEqual(["Settings: all at their defaults"]);
  });

  it("lists the changed values under a heading", () => {
    expect(compactSettingsLines({ ...DEFAULT_CONFIG, executor: "direct" }, context)).toEqual([
      "Settings that differ from the defaults:",
      "  executor: direct",
    ]);
  });

  it("lists at most MAX_COMPACT_SETTINGS values and counts the rest", () => {
    const config = {
      ...DEFAULT_CONFIG,
      backlog: "b.md",
      specsDir: "specs",
      testCommand: "t",
      pointBudget: 1,
      maxHoursPerChain: 1,
      watchdogMinutes: 1,
    };
    const lines = compactSettingsLines(config, context);

    expect(MAX_COMPACT_SETTINGS).toBe(4);
    expect(lines).toHaveLength(1 + MAX_COMPACT_SETTINGS + 1);
    expect(lines.at(-1)).toBe("  ...and 2 more (see the full settings)");
  });
});

describe("confirmations", () => {
  const plan: SetupPlan = { config: DEFAULT_CONFIG, markDone: [], markDoneSkipped: 0, gitignore: "leave" };
  const choices = (confirmation: { choices: readonly { choice: ConfirmationChoice; label: string }[] }) =>
    confirmation.choices.map((entry) => entry.label);

  it("offers the setup confirmation as three choices, the confirming one first", () => {
    const confirmation = setupConfirmation(plan, paths, context, GLOBAL);

    expect(choices(confirmation)).toEqual(["Write the setup", SHOW_FULL_SETTINGS, "Cancel"]);
    expect(confirmation.choices.map((entry) => entry.choice)).toEqual(["confirm", "show_full", "cancel"]);
  });

  it("summarizes the default setup in a few lines of the title", () => {
    const { title } = setupConfirmation(plan, paths, context, GLOBAL);

    expect(linesOf(title)).toEqual([
      "Write the backlog-chain setup?",
      '"Write the setup" creates these files now; nothing has been written yet.',
      "Settings: all at their defaults",
      "Writes .pi/chain.json, the guide and template in docs/specs, backlog.md",
    ]);
  });

  it("names the values that differ from the defaults in the setup title", () => {
    const { title } = setupConfirmation({ ...plan, config: { ...DEFAULT_CONFIG, executor: "direct" } }, paths, context, GLOBAL);

    expect(plainText(title)).toContain("Settings that differ from the defaults:\n  executor: direct");
  });

  it("adds the extras of the plan in short lines", () => {
    const { title } = setupConfirmation(
      {
        ...plan,
        markDone: ["A", "B"],
        markDoneSkipped: 1,
        gitignore: "add_and_commit",
        globalConfig: { quotaWeeklyReset: { day: "monday", time: "09:00", timezone: "UTC" } },
      },
      paths,
      context,
      GLOBAL,
    );

    const text = plainText(title);
    expect(text).toContain("2 existing spec(s) recorded as done; 1 invalid not recorded");
    expect(text).toContain(".gitignore: add .pi/chain/ and commit it alone");
    expect(text).toContain("Global settings: weekly quota reset monday 09:00 UTC");
    expect(text).not.toContain(GLOBAL);
  });

  it("says a .gitignore line is not committed", () => {
    expect(plainText(setupConfirmation({ ...plan, gitignore: "add" }, paths, context, GLOBAL).title)).toContain(
      ".gitignore: add .pi/chain/, not committed",
    );
  });

  it("says no global reset was chosen", () => {
    expect(plainText(setupConfirmation({ ...plan, globalConfig: {} }, paths, context, GLOBAL).title)).toContain(
      "Global settings: weekly quota reset none",
    );
  });

  it("opens the complete setup summary, with the way back first", () => {
    const { full } = setupConfirmation(plan, paths, context, GLOBAL);

    expect(plainText(full.title)).toContain("Write the backlog-chain setup?");
    expect(full.options[0]).toBe(BACK_TO_CONFIRMATION);
    expect(full.options.slice(1)).toEqual(setupSummary(plan, paths, context, GLOBAL));
  });

  it("offers the config confirmation as three choices with the changed values in the title", () => {
    const confirmation = configConfirmation({ ...DEFAULT_CONFIG, maxCostPerChain: 5 }, context, ".pi/chain.json");

    expect(choices(confirmation)).toEqual(["Save the settings", SHOW_FULL_SETTINGS, "Cancel"]);
    expect(linesOf(confirmation.title)).toEqual([
      "Save these settings to .pi/chain.json?",
      '"Save the settings" rewrites .pi/chain.json only; specs and state are not touched.',
      "Settings that differ from the defaults:",
      "  maxCostPerChain: 5",
    ]);
  });

  it("opens every option of the config in the full settings", () => {
    const config = { ...DEFAULT_CONFIG, maxCostPerChain: 5 };
    const { full } = configConfirmation(config, context, ".pi/chain.json");

    expect(full.options).toEqual([BACK_TO_CONFIRMATION, ...configSummary(config, context)]);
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

  it("marks as done only the valid specs, never the invalid ones", () => {
    expect(existingSpecIds({ withMetadata: ["B"], withoutMetadata: ["A"], invalid: ["C", "bad name"] })).toEqual(["A", "B"]);
  });

  it("counts the invalid files that are not marked as done", () => {
    expect(specFilesWithInvalidName({ withMetadata: ["B"], withoutMetadata: ["A"], invalid: ["C", "bad name"] })).toBe(2);
    expect(specFilesWithInvalidName({ withMetadata: ["B"], withoutMetadata: [], invalid: [] })).toBe(0);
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

    expect(linesOf(title)).toEqual([
      "docs/specs already contains 3 spec file(s):",
      "- 1 with backlog-chain metadata;",
      "- 2 without metadata: they would all be treated as ready work items, including work already done;",
      "- 0 invalid.",
      "Every .md file in this folder would be read as a work item. What should the setup do?",
    ]);
  });

  it("offers another folder, mark as done, as is and cancel, each saying what happens to the files", () => {
    expect(SPECS_FOLDER_CHOICES.map((entry) => entry.choice)).toEqual(["another_folder", "mark_done", "as_is", "cancel"]);
    for (const entry of SPECS_FOLDER_CHOICES.slice(0, 3)) expect(entry.label).toContain("Your files are not modified.");
    expect(SPECS_FOLDER_CHOICES[3]?.label).toContain("nothing is written");
  });

  it("warns that specs elsewhere are neither used nor converted", () => {
    expect(linesOf(specsElsewhereNotice("docs/specs"))).toEqual([
      "Only the files in docs/specs are read as work items. Existing specs elsewhere in the project are neither used nor converted.",
      "Continue goes on with the setup (nothing is written yet); Cancel stops it.",
    ]);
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
  const plan: SetupPlan = { config: DEFAULT_CONFIG, markDone: [], markDoneSkipped: 0, gitignore: "leave" };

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
        gitignore: "add",
        globalConfig: { quotaWeeklyReset: { day: "monday", time: "09:00", timezone: "UTC" } },
      },
      paths,
      context,
      GLOBAL,
    );

    expect(lines).toContain("2 existing spec(s) recorded as done in .pi/chain/state.json");
    expect(lines).toContain(".gitignore: add .pi/chain/ (not committed: the chain does not start until .gitignore is committed)");
    expect(lines).toContain(`${GLOBAL}: weekly quota reset monday 09:00 UTC`);
  });

  it("says which spec files are not recorded as done", () => {
    const lines = setupSummary({ ...plan, markDone: ["A"], markDoneSkipped: 1 }, paths, context, GLOBAL);

    expect(lines).toContain(
      "Existing specs recorded as done in .pi/chain/state.json: 1 of 2 files; 1 invalid file is not recorded and stays invalid until fixed",
    );
  });

  it("says the .gitignore commit holds .gitignore alone", () => {
    const lines = setupSummary({ ...plan, gitignore: "add_and_commit" }, paths, context, GLOBAL);

    expect(lines).toContain('.gitignore: add .pi/chain/ and commit .gitignore alone ("Ignore backlog-chain local files")');
  });
});

describe("markDoneSummary", () => {
  const STATE_FILE = ".pi/chain/state.json";

  it("is undefined when nothing is marked as done", () => {
    expect(markDoneSummary(0, 0, STATE_FILE)).toBeUndefined();
  });

  it("counts the recorded files when every name is a valid id", () => {
    expect(markDoneSummary(10, 0, STATE_FILE)).toBe("10 existing spec(s) recorded as done in .pi/chain/state.json");
  });

  it("names how many files stay invalid, singular and plural", () => {
    expect(markDoneSummary(9, 1, STATE_FILE)).toBe(
      "Existing specs recorded as done in .pi/chain/state.json: 9 of 10 files; 1 invalid file is not recorded and stays invalid until fixed",
    );
    expect(markDoneSummary(0, 2, STATE_FILE)).toBe(
      "Existing specs recorded as done in .pi/chain/state.json: 0 of 2 files; 2 invalid files are not recorded and stay invalid until fixed",
    );
  });
});

describe("gitignoreQuestion", () => {
  it("offers leave first, add, then add and commit when .gitignore was clean", () => {
    const question = gitignoreQuestion(".pi", "clean");

    expect(question.choices).toEqual([
      { choice: "leave", label: "Leave .gitignore as it is (you can add the line later by hand)" },
      { choice: "add", label: "Add the line (you commit .gitignore yourself)" },
      { choice: "add_and_commit", label: "Add the line and commit it (a commit with .gitignore alone)" },
    ]);
    expect(linesOf(question.title)[0]).toBe(
      ".pi/chain/ holds local files (state, logs, drafts and lock). Add it to .gitignore?",
    );
    expect(plainText(question.title)).toContain("a line in .gitignore makes git skip them");
    expect(plainText(question.title)).toContain("A changed .gitignore must be committed before the chain starts");
  });

  it.each([
    ["dirty", ".gitignore already has uncommitted changes"],
    ["no_git", "the project is not in a git repository"],
  ] as const)("does not offer the commit when git reports %s, and says why", (git, why) => {
    const question = gitignoreQuestion(".pi", git);

    expect(question.choices.map((entry) => entry.choice)).toEqual(["leave", "add"]);
    expect(plainText(question.title)).toContain(`Committing it from here is not offered: ${why}.`);
  });
});

describe("setupDoneReport", () => {
  const done = "backlog-chain is set up: settings in .pi/chain.json, specs in docs/specs";
  const COMMIT = 'git add .gitignore && git commit -m "Ignore backlog-chain local files" -- .gitignore';

  it("reports the setup alone when .gitignore is left as it is", () => {
    expect(setupDoneReport(".pi/chain.json", "docs/specs", "leave", undefined)).toEqual({
      level: "info",
      message: done,
      outcome: "initialized",
    });
  });

  it("names the branch of the .gitignore commit", () => {
    expect(setupDoneReport(".pi/chain.json", "docs/specs", "add_and_commit", { ok: true, branch: "main" })).toEqual({
      level: "info",
      message: `${done}; .gitignore committed on branch main`,
      outcome: "initialized",
    });
    expect(setupDoneReport(".pi/chain.json", "docs/specs", "add_and_commit", { ok: true }).message).toBe(
      `${done}; .gitignore committed on a detached HEAD`,
    );
  });

  it("says the chain does not start when .gitignore is changed but not committed", () => {
    expect(setupDoneReport(".pi/chain.json", "docs/specs", "add", undefined)).toEqual({
      level: "info",
      message: `${done}; .gitignore changed: commit it (${COMMIT}), the chain does not start until it is committed`,
      outcome: "gitignore_uncommitted",
    });
  });

  it("keeps the setup complete when the commit fails, and says what to do", () => {
    const result = setupDoneReport(".pi/chain.json", "docs/specs", "add_and_commit", {
      ok: false,
      error: "git commit failed: lint failed",
    });

    expect(result).toEqual({
      level: "warning",
      message: [
        `${done}. The line was added to .gitignore but not committed (git commit failed: lint failed).`,
        `Fix the cause (a hook, a missing git identity), then commit it: ${COMMIT}.`,
        "The chain does not start until .gitignore is committed.",
      ].join(" "),
      outcome: "gitignore_uncommitted",
    });
  });

  it("stops a chain command that ran the setup with the reason", () => {
    expect(GITIGNORE_UNCOMMITTED_MESSAGE).toBe(
      "Chain not started: .gitignore was changed by the setup and is not committed. Commit it, then run /backlog-chain-start.",
    );
  });
});

describe("notInitializedAction", () => {
  it("stops the chain without a dialog when the chain dispatched the command itself", () => {
    expect(notInitializedAction(true, true)).toBe("stop_chain");
    expect(notInitializedAction(true, false)).toBe("stop_chain");
    expect(NO_LONGER_INITIALIZED_MESSAGE).toBe(
      "The project is no longer initialized: the chain stopped. Run /backlog-chain-setup.",
    );
  });

  it("offers the setup for a command typed by hand, or only reports it without a UI", () => {
    expect(notInitializedAction(false, true)).toBe("offer_setup");
    expect(notInitializedAction(false, false)).toBe("report");
  });
});

describe("loadSetupState", () => {
  it("returns the empty state when state.json is missing", async () => {
    const { fs, ops } = memoryFs();

    expect(await loadSetupState(fs, paths)).toEqual({ ok: true, state: EMPTY_STATE });
    expect(ops).toEqual([]);
  });

  it("returns the stored state", async () => {
    const state = stateWith({ A: "done" });
    const { fs } = memoryFs({ [STATE]: serializeState(state) });

    expect(await loadSetupState(fs, paths)).toEqual({ ok: true, state });
  });

  it.each([
    ["malformed JSON", "{"],
    ["a schema violation", JSON.stringify({ version: 1, items: { A: { status: "bogus" } } })],
  ])("stops on %s with the file named, writing nothing", async (_name, text) => {
    const { fs, files, ops } = memoryFs({ [STATE]: text });

    const result = await loadSetupState(fs, paths);

    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors.length).toBeGreaterThan(0);
    expect(!result.ok && result.errors.every((error) => error.startsWith("invalid .pi/chain/state.json: "))).toBe(true);
    expect(ops).toEqual([]);
    expect(files.get(STATE)).toBe(text);
  });
});

describe("setupStoppedMessage", () => {
  it("says nothing was written and lists the errors", () => {
    expect(setupStoppedMessage(["invalid .pi/chain/state.json: a", "b"])).toBe(
      "Setup stopped, nothing written: invalid .pi/chain/state.json: a; b",
    );
  });
});

describe("applySetup", () => {
  const plan: SetupPlan = { config: DEFAULT_CONFIG, markDone: [], markDoneSkipped: 0, gitignore: "leave" };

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

    const result = await applySetup(fs, paths, { ...plan, markDone: ["A"], gitignore: "add", globalConfig }, GLOBAL, NOW);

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

    await applySetup(fs, paths, { ...plan, gitignore: "add", globalConfig }, GLOBAL, NOW);

    expect(JSON.parse(files.get(GLOBAL) ?? "")).toEqual(globalConfig);
    expect(files.get("/project/.gitignore")).toBe("node_modules/\n.pi/chain/\n");
  });

  it("writes the .gitignore entry when it is to be committed too", async () => {
    const { fs, files } = memoryFs();

    await applySetup(fs, paths, { ...plan, gitignore: "add_and_commit" }, GLOBAL, NOW);

    expect(files.get("/project/.gitignore")).toBe(".pi/chain/\n");
  });

  it("does not add the .gitignore entry twice", async () => {
    const { fs, ops } = memoryFs({ "/project/.gitignore": ".pi/chain/\n" });

    await applySetup(fs, paths, { ...plan, gitignore: "add" }, GLOBAL, NOW);

    expect(ops.some((op) => op.op === "rename" && op.to === "/project/.gitignore")).toBe(false);
  });

  it("leaves the project not initialized when a write before chain.json fails", async () => {
    const { fs, files } = memoryFs({}, { write: "/project/.backlog.md.tmp" });

    await expect(applySetup(fs, paths, plan, GLOBAL, NOW)).rejects.toThrow("write failed");
    expect(files.has(CONFIG)).toBe(false);
  });
});

describe("the help of the questions", () => {
  const allQuestions = [...CONFIG_QUESTIONS, ...GLOBAL_QUESTIONNAIRE.questions];

  it.each(allQuestions.map((question) => [question.key, question] as const))("%s has one to three short lines of help", (_key, question) => {
    expect(question.help.length).toBeGreaterThanOrEqual(1);
    expect(question.help.length).toBeLessThanOrEqual(3);
    for (const line of question.help) {
      expect(line.trim()).not.toBe("");
      expect(line.length).toBeLessThanOrEqual(MAX_HELP_LINE_LENGTH);
    }
  });

  it("explains the settings with an example of a value", () => {
    const help = (key: string) => CONFIG_QUESTIONS.find((question) => question.key === key)?.help.join(" ") ?? "";

    expect(help("testCommand")).toContain("npm test");
    expect(help("pointBudget")).toContain("two M items, or six S items");
    expect(help("executor")).toMatch(/direct.*pi-subagents.*auto/);
  });

  it("shows the help of every question in its prompt, before the value", () => {
    for (const question of allQuestions) {
      const questionnaire = question.key.startsWith("quotaWeeklyReset") ? GLOBAL_QUESTIONNAIRE : CONFIG_QUESTIONNAIRE;
      const position = questionnaire.questions.indexOf(question);
      const draft = questionnaire === GLOBAL_QUESTIONNAIRE ? { quotaWeeklyReset: { day: "monday", time: "09:00", timezone: "UTC" } } : configDraft(DEFAULT_CONFIG);
      const prompt = promptFor(questionnaire, { draft, position }, context);
      const lines = linesOf(prompt?.title);
      const first = question.warning === undefined ? 2 : 3;

      expect(lines.slice(first, first + question.help.length), question.key).toEqual(question.help);
    }
  });

  it("keeps every prompt short, whatever the terminal: the dialog drops lines to fit", () => {
    for (const question of allQuestions) {
      const questionnaire = question.key.startsWith("quotaWeeklyReset") ? GLOBAL_QUESTIONNAIRE : CONFIG_QUESTIONNAIRE;
      const position = questionnaire.questions.indexOf(question);
      const draft = questionnaire === GLOBAL_QUESTIONNAIRE ? { quotaWeeklyReset: { day: "monday", time: "09:00", timezone: "UTC" } } : configDraft(DEFAULT_CONFIG);
      const prompt = promptFor(questionnaire, { draft, position }, context);

      expect(linesOf(prompt?.title).length, question.key).toBeLessThanOrEqual(9);
    }
  });

  it("gives every line of a prompt a role: heading first, explanation as text, the value and the way to keep it muted", () => {
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt("testCommand"), context);
    const roles = prompt?.title.map((line) => line.role);

    expect(roles).toEqual(["heading", "heading", "text", "text", "muted", "muted"]);
  });

  it("lists the available names as secondary text, and a refused answer as an error", () => {
    const withAgents = { ...context, agents: ["scout", "worker"] };
    const state = { ...stateAt("agents.analyst", configDraft({ ...DEFAULT_CONFIG, executor: "pi-subagents" }), withAgents), error: "not an agent" };
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, state, withAgents);

    expect(prompt?.title.find((line) => line.text.startsWith("Available"))?.role).toBe("muted");
    expect(prompt?.title.at(-1)).toEqual({ role: "error", text: "Invalid answer: not an agent" });
  });

  it("does not shorten a list of options: the dialog scrolls it", () => {
    const models = Array.from({ length: 40 }, (_, index) => `provider/model-${index}`);
    const ctx = { ...context, models };
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt("review.model", configDraft(DEFAULT_CONFIG), ctx), ctx);

    expect(prompt?.kind === "select" && prompt.options).toHaveLength(41);
    expect(linesOf(prompt?.title).length).toBeGreaterThanOrEqual(5);
  });
});

describe("the first dialogs of the setup", () => {
  it("explains what the setup creates and what each of the three choices does", () => {
    const title = setupIntroTitle(".pi");
    const text = plainText(title);

    expect(title[0]).toEqual({ role: "heading", text: "Set up backlog-chain in this project" });
    expect(text).toContain(".pi/chain.json (the settings)");
    expect(text).toContain("a specs folder with a\nguide and a template");
    expect(text).toContain("backlog.md (the list of items)");
    expect(text).toContain("- Use defaults: nothing more is asked (change it later: /backlog-chain-config)");
    expect(text).toContain(`- Configure step by step: up to ${CONFIG_QUESTIONS.length} questions, each one explained`);
    expect(text).toContain("- Cancel: nothing is written");
  });

  it.each([
    ["the setup intro", setupIntroTitle(".pi")],
    ["the offer to run the setup", notInitializedTitle(".pi")],
    ["the .gitignore question", gitignoreQuestion(".pi", "clean").title],
  ])("breaks the lines of %s so none wraps in 80 columns", (_name, title) => {
    for (const line of title.slice(1)) expect(line.text.length).toBeLessThanOrEqual(MAX_HELP_LINE_LENGTH);
  });

  it("explains the offer to run the setup", () => {
    const title = notInitializedTitle(".pi");
    const text = plainText(title);

    expect(title[0]).toEqual({ role: "heading", text: "This project is not initialized for backlog-chain." });
    expect(text).toContain("It has no .pi/chain.json yet");
    expect(text).toContain("Run setup now");
    expect(text).toContain("Cancel: nothing is written and the command does not run.");
  });

  it("tells what to do about a backlog file the chain did not generate", () => {
    const title = foreignBacklogTitle("notes.md");

    expect(title[0]).toEqual({
      role: "heading",
      text: "notes.md already exists and was not generated by backlog-chain: the setup does not overwrite it.",
    });
    expect(plainText(title)).toContain("the existing file is never touched");
  });

  it("starts every dialog text with a heading and marks what to watch out for as a warning", () => {
    const summary = { withMetadata: ["A"], withoutMetadata: ["B"], invalid: [] };
    const plan: SetupPlan = { config: DEFAULT_CONFIG, markDone: [], markDoneSkipped: 0, gitignore: "leave" };
    const texts = [
      setupIntroTitle(".pi"),
      notInitializedTitle(".pi"),
      foreignBacklogTitle("notes.md"),
      specsFolderTitle("docs/specs", summary),
      specsElsewhereNotice("docs/specs"),
      gitignoreQuestion(".pi", "dirty").title,
      setupConfirmation(plan, paths, context, GLOBAL).title,
      setupConfirmation(plan, paths, context, GLOBAL).full.title,
      configConfirmation(DEFAULT_CONFIG, context, ".pi/chain.json").title,
    ];

    for (const text of texts) expect(text[0]?.role, plainText(text)).toBe("heading");
    expect(specsFolderTitle("docs/specs", summary).map((line) => line.role)).toContain("warning");
    expect(gitignoreQuestion(".pi", "dirty").title.at(-1)?.role).toBe("warning");
    expect(gitignoreQuestion(".pi", "clean").title.map((line) => line.role)).not.toContain("warning");
  });
});

describe("the analysisExtraTools question", () => {
  const installed = (name: string, source = "npm:pi-db"): InstalledTool => ({ name, source, path: `/x/${name}.ts` });
  const withTools = (tools: readonly InstalledTool[]): QuestionContext => ({ ...context, tools });
  const KEY = "analysisExtraTools";
  const TOOLS = withTools([
    installed("bash", "builtin"),
    installed("subagent_workflow", "npm:pi-subagents"),
    installed("web_search", "npm:pi-web-access"),
    installed("db_query"),
    installed("telegram_message", "npm:@llblab/pi-telegram@0.74.0"),
  ]);
  const tools = (state: QuestionnaireState) => state.draft.analysisExtraTools;
  const optionsOf = (ctx: QuestionContext, draft: Draft = configDraft(DEFAULT_CONFIG)) => {
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt(KEY, draft, ctx), ctx);
    return prompt?.kind === "select" ? labelsOf(prompt.options) : [];
  };

  it("is not asked when every installed tool is allowed already or never allowed", () => {
    for (const ctx of [context, withTools([]), withTools([installed("bash", "builtin"), installed("web_search"), installed("subagent_x")])]) {
      const state = keepAll(CONFIG_QUESTIONNAIRE, configDraft(DEFAULT_CONFIG), ctx);
      expect(isFinished(CONFIG_QUESTIONNAIRE, state)).toBe(true);
      expect(tools(state)).toEqual([]);
      expect(() => stateAt(KEY, configDraft(DEFAULT_CONFIG), ctx)).toThrow("not reached");
    }
  });

  it("offers Done first, then the tools that are not allowed yet, each off, with where it comes from", () => {
    expect(optionsOf(TOOLS)).toEqual(["Done", "[ ] db_query  (pi-db)", "[ ] telegram_message  (@llblab/pi-telegram)"]);
  });

  it("marks the tools in the file as on, and keeps a name that is not installed", () => {
    const draft = configDraft({ ...DEFAULT_CONFIG, analysisExtraTools: ["db_query", "gone_tool"] });
    expect(optionsOf(TOOLS, draft)).toEqual(["Done", "[x] db_query  (pi-db)", "[ ] telegram_message  (@llblab/pi-telegram)"]);

    const toggled = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt(KEY, draft, TOOLS), "[ ] telegram_message  (@llblab/pi-telegram)", TOOLS);
    expect(tools(toggled)).toEqual(["db_query", "gone_tool", "telegram_message"]);
    const off = answerQuestion(CONFIG_QUESTIONNAIRE, toggled, "[x] db_query  (pi-db)", TOOLS);
    expect(tools(off)).toEqual(["gone_tool", "telegram_message"]);
  });

  it("toggles a tool and asks the same question again until Done", () => {
    const before = stateAt(KEY, configDraft(DEFAULT_CONFIG), TOOLS);
    const on = answerQuestion(CONFIG_QUESTIONNAIRE, before, "[ ] db_query  (pi-db)", TOOLS);

    expect(tools(on)).toEqual(["db_query"]);
    expect(on.position).toBe(before.position);
    expect(on.error).toBeUndefined();
    expect(optionsOf(TOOLS, on.draft)[1]).toBe("[x] db_query  (pi-db)");

    const done = answerQuestion(CONFIG_QUESTIONNAIRE, on, "Done", TOOLS);
    expect(tools(done)).toEqual(["db_query"]);
    expect(isFinished(CONFIG_QUESTIONNAIRE, done)).toBe(true);
  });

  it("keeps the choice on Enter (Done is the first option) and refuses a label that is not an option", () => {
    const before = stateAt(KEY, configDraft({ ...DEFAULT_CONFIG, analysisExtraTools: ["db_query"] }), TOOLS);

    expect(tools(answerQuestion(CONFIG_QUESTIONNAIRE, before, optionsOf(TOOLS, before.draft)[0] ?? "", TOOLS))).toEqual(["db_query"]);
    expect(answerQuestion(CONFIG_QUESTIONNAIRE, before, "bash", TOOLS)).toMatchObject({ position: before.position, error: "choose one of the options" });
    expect(answerQuestion(CONFIG_QUESTIONNAIRE, before, "[ ] subagent_workflow", TOOLS).error).toBe("choose one of the options");
  });

  it("writes the choice to the config and shows it in the summaries", () => {
    const on = answerQuestion(CONFIG_QUESTIONNAIRE, stateAt(KEY, configDraft(DEFAULT_CONFIG), TOOLS), "[ ] db_query  (pi-db)", TOOLS);
    const config = configFromDraft(on.draft, ".pi");

    expect(config.analysisExtraTools).toEqual(["db_query"]);
    expect(JSON.parse(serializeConfig(config)).analysisExtraTools).toEqual(["db_query"]);
    expect(configSummary(config, TOOLS)).toContain("analysisExtraTools: db_query");
    expect(configSummary(DEFAULT_CONFIG, TOOLS)).toContain("analysisExtraTools: none");
    expect(settingsDifferingFromDefaults(config, TOOLS)).toEqual(["analysisExtraTools: db_query"]);
    expect(settingsDifferingFromDefaults(DEFAULT_CONFIG, TOOLS)).toEqual([]);
  });

  it("warns that a tool turned on can do whatever it does, also change files, in the title", () => {
    const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt(KEY, configDraft(DEFAULT_CONFIG), TOOLS), TOOLS);
    const title = prompt?.title ?? [];

    expect(title[0]).toEqual({ role: "heading", text: "Analysis sessions · analysisExtraTools" });
    expect(title[2]).toEqual({ role: "warning", text: "A tool turned on can do whatever it does, also change files." });
    expect(title.at(-1)).toEqual({ role: "text", text: "Pick a tool to turn it on or off. Done keeps the choice." });
  });

  describe("with a long list of tools", () => {
    const many = (count: number) =>
      withTools(Array.from({ length: count }, (_, index) => installed(`tool_number_${String(index).padStart(2, "0")}`, "npm:pi-some-long-package-name@1.2.3")));
    const promptWith = (count: number) => {
      const ctx = many(count);
      const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt(KEY, configDraft(DEFAULT_CONFIG), ctx), ctx);
      if (prompt?.kind !== "select") throw new Error("a select was expected");
      return prompt;
    };

    it("keeps the warning in the prompt from one tool to a hundred: the dialog fits the screen", () => {
      for (const count of [1, 5, 11, 30, 100]) {
        const prompt = promptWith(count);

        expect(prompt.options, `${count} tools`).toHaveLength(count + 1);
        expect(prompt.title.map((line) => line.role), `${count} tools`).toContain("warning");
      }
    });

    it("fits 80 columns: no line of the title or of an option is longer than the room of the dialog", () => {
      const prompt = promptWith(30);
      for (const line of prompt.title) expect(line.text.length, line.text).toBeLessThanOrEqual(MAX_HELP_LINE_LENGTH);
      for (const option of prompt.options) expect(option.label.length, option.label).toBeLessThanOrEqual(70);
    });

    it("draws a tool as its mark, its name and where it comes from, each with its role", () => {
      const on = configDraft({ ...DEFAULT_CONFIG, analysisExtraTools: ["tool_number_01"] });
      const ctx = many(2);
      const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt(KEY, on, ctx), ctx);
      const options = prompt?.kind === "select" ? prompt.options : [];

      expect(options[0]).toEqual({ label: "Done" });
      expect(options[1]?.segments?.map((segment) => segment.role)).toEqual(["dim", "text", "muted"]);
      expect(options[2]?.segments?.map((segment) => segment.role)).toEqual(["success", "text", "muted"]);
      for (const option of options.slice(1)) expect(option.segments?.map((segment) => segment.text).join("")).toBe(option.label);
    });

    it("cuts a long origin or name, keeping the mark and the start of the name", () => {
      const ctx = withTools([installed("x".repeat(90), "npm:p".repeat(30))]);
      const prompt = promptFor(CONFIG_QUESTIONNAIRE, stateAt(KEY, configDraft(DEFAULT_CONFIG), ctx), ctx);
      const option = prompt?.kind === "select" ? prompt.options[1]?.label : undefined;

      expect(option?.length).toBeLessThanOrEqual(70);
      expect(option?.startsWith("[ ] xxxx")).toBe(true);
    });
  });
});
