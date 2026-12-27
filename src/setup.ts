import { join, posix } from "node:path";
import { offerableTools, toggleTool, type InstalledTool, type OfferedTool } from "./analyst-tools.ts";
import { GENERATED_HEADER } from "./backlog.ts";
import { GITIGNORE_COMMIT_MESSAGE, type GitignoreCommitResult, type GitignoreGitState } from "./git.ts";
import { DEFAULT_CONFIG, EXECUTORS, THINKING_LEVELS, isRecord, type ChainConfig } from "./config.ts";
import { WEEKDAYS, resolveGlobalConfig, serializeGlobalConfig, type GlobalConfig } from "./global-config.ts";
import {
  checkConfig,
  configPath,
  listSpecFiles,
  loadSpecs,
  loadState,
  regenerateBacklog,
  saveState,
  stateFileName,
  writeAtomic,
  type ChainPaths,
  type FileSystem,
} from "./files.ts";
import { isValidId, parseItem, splitFrontmatter } from "./item.ts";
import { setItemState, type ChainState, type StateResult } from "./state.ts";

/** A settings file being edited: plain JSON, as it will be written. */
export type Draft = Readonly<Record<string, unknown>>;

/**
 * How an answer is read: free text, a number, a number or `none`, a comma-separated list of numbers, a choice, or a
 * list of tools turned on or off one at a time (`Done` keeps it).
 */
export type AnswerKind = "text" | "number" | "optional_number" | "number_list" | "choice" | "tool_list";

export interface Choice {
  readonly label: string;
  /** Undefined removes the field from the file. */
  readonly value: unknown;
}

export interface QuestionContext {
  /** The project's Pi folder name (`.pi`), for the path rules. */
  readonly configDir: string;
  /** Models offered for `review.model`, as `provider/id`. */
  readonly models: readonly string[];
  /** Agents the executor reports for the `agents` questions; none when it reports none. */
  readonly agents?: readonly string[];
  /** The tools Pi has registered, for the `tool_list` question; none when it reports none. */
  readonly tools?: readonly InstalledTool[];
  /** How the value already in place is labelled: `default` in the setup, `current` in /backlog-chain-config. */
  readonly valueLabel: "default" | "current";
}

export interface Question {
  /** Dotted path of the field in the file, such as `review.model`. */
  readonly key: string;
  readonly topic: string;
  readonly text: string;
  /**
   * What the setting is and does, in plain words with an example: 1 to 3 lines of at most `MAX_HELP_LINE_LENGTH`
   * characters, shown in the prompt under the question. A choice question with a long list of options keeps to
   * `MAX_CHOICE_HELP_LINES`, and its prompt drops the help lines that would push the options off a terminal of 24 rows.
   */
  readonly help: readonly string[];
  readonly kind: AnswerKind;
  /** Shown for an unset optional field. */
  readonly unsetLabel?: string;
  /** Values offered next to the free text input, listed in the prompt; none when empty. */
  readonly suggestions?: (context: QuestionContext) => readonly string[];
  /** Options of a `choice` question. */
  readonly choices?: (context: QuestionContext) => readonly Choice[];
  /** False when the question does not apply to the answers given so far: it is skipped. */
  readonly applies?: (draft: Draft, context: QuestionContext) => boolean;
}

export interface Questionnaire {
  readonly questions: readonly Question[];
  /** Errors of a whole draft. Every question starts from a valid draft, so the errors are about the answer just given. */
  readonly validate: (draft: Draft, context: QuestionContext) => readonly string[];
}

export interface QuestionnaireState {
  readonly draft: Draft;
  /** Index of the question to ask; the number of questions once every one is answered. */
  readonly position: number;
  /** Why the last answer was refused; the same question is asked again. */
  readonly error?: string;
}

/** What the extension shows for the current question, with `ctx.ui.input` or `ctx.ui.select`. */
export type SetupPrompt =
  | { readonly kind: "input"; readonly title: string }
  | { readonly kind: "select"; readonly title: string; readonly options: readonly string[] };

/** Longest line of a question's help, so a prompt fits a terminal of 80 columns without wrapping. */
export const MAX_HELP_LINE_LENGTH = 78;

/** Longest help of a choice question with a long list of options (`review.model`), for a terminal of 24 rows. */
export const MAX_CHOICE_HELP_LINES = 2;

/**
 * Lines of a `select` dialog that fit a terminal of 24 rows next to Pi's own frame (borders, spacing, key hints and a
 * three-line footer): the lines of the title plus the lines of the visible options. Pi's selector shows ten options
 * and adds a line with the position when there are more.
 */
export const SELECT_ROWS_BUDGET = 13;
const SELECT_VISIBLE_OPTIONS = 10;

/**
 * The title of a choice question, cut to fit `SELECT_ROWS_BUDGET` next to its options: the heading and the question
 * always stay, then the instruction, then the help from its first line. A long list of options (many models) leaves
 * no room for the help.
 */
function selectTitle(head: readonly string[], help: readonly string[], instruction: string, error: readonly string[], optionCount: number) {
  const optionRows = Math.min(optionCount, SELECT_VISIBLE_OPTIONS) + (optionCount > SELECT_VISIBLE_OPTIONS ? 1 : 0);
  const room = SELECT_ROWS_BUDGET - optionRows - head.length - error.length;
  if (room <= 0) return [...head, ...error];
  return [...head, ...help.slice(0, room - 1), instruction, ...error];
}

const getAt = (draft: Draft, key: string): unknown =>
  key.split(".").reduce<unknown>((value, part) => (isRecord(value) ? value[part] : undefined), draft);

/** Returns a new draft with the field at the dotted path set; `undefined` removes it. */
function setAt(draft: Draft, key: string, value: unknown): Draft {
  const [head = "", ...rest] = key.split(".");
  if (rest.length > 0) {
    const inner = isRecord(draft[head]) ? (draft[head] as Draft) : {};
    return { ...draft, [head]: setAt(inner, rest.join("."), value) };
  }
  if (value !== undefined) return { ...draft, [head]: value };
  const { [head]: _removed, ...others } = draft;
  return others;
}

const SAME_AS_SESSION = "same as the session";
const PATHS = "Paths and tests";
const BATCHES = "Batches and limits";
const EXECUTION = "Execution and agents";
const REVIEW = "Final review";
const RETRIES = "Watcher and retries";
const ANALYSIS = "Analysis sessions";

const notDirect = (draft: Draft) => getAt(draft, "executor") !== "direct";
const discoveredAgents = (context: QuestionContext) => context.agents ?? [];
const hasOfferedTools = (_draft: Draft, context: QuestionContext) => offerableTools(context.tools ?? []).length > 0;
const plainChoices = (values: readonly string[]) => () => values.map((value) => ({ label: value, value }));

/** One question per option of `.pi/chain.json`, grouped by topic. */
export const CONFIG_QUESTIONS: readonly Question[] = [
  {
    key: "backlog",
    topic: PATHS,
    text: "Generated backlog view (a project-relative file)",
    help: [
      "The file where the chain lists your items and their state, for example",
      "backlog.md. The chain generates it and rewrites it: do not edit it by hand.",
    ],
    kind: "text",
  },
  {
    key: "specsDir",
    topic: PATHS,
    text: "Folder of the item specs",
    help: [
      "The folder with one .md file per work item, for example docs/specs.",
      "Only the files in this folder are read as items.",
    ],
    kind: "text",
  },
  {
    key: "analystStagingDir",
    topic: PATHS,
    text: "Folder of the analyst drafts not yet promoted to specs",
    help: [
      "Where analysis sessions save draft specs that you have not approved yet.",
      "An approved draft moves to the specs folder. For example .pi/chain/staging.",
    ],
    kind: "text",
  },
  {
    key: "logsDir",
    topic: PATHS,
    text: "Folder of the chain logs",
    help: [
      "Folder for the chain's run logs, for example .pi/chain/logs.",
      "Not used yet: the logs are planned.",
    ],
    kind: "text",
  },
  {
    key: "testCommand",
    topic: PATHS,
    text: "Command that verifies an item",
    help: [
      "The command the chain runs after each item to check it works, for example",
      "npm test. An item is accepted only if the command passes.",
    ],
    kind: "text",
  },
  {
    key: "pointBudget",
    topic: BATCHES,
    text: "Maximum points per session (S = 1, M = 3, L = 8)",
    help: [
      "How much work fits in one session. S items count 1, M items 3, L items 8.",
      "So 6 means for example two M items, or six S items (from the same area).",
      "A bigger number puts more items in each session.",
    ],
    kind: "number",
  },
  {
    key: "maxHoursPerChain",
    topic: BATCHES,
    text: "Hours after which the chain pauses",
    help: [
      "For example 10. This many hours after you start the chain it pauses before",
      "its next batch: nothing is lost and you can start it again.",
    ],
    kind: "number",
  },
  {
    key: "maxCostPerChain",
    topic: BATCHES,
    text: "Cost in USD after which the chain pauses (none for no cap)",
    help: [
      "For example 50. When the runs have cost this much the chain pauses before its",
      "next batch: nothing is lost. Type none for no limit.",
    ],
    kind: "optional_number",
    unsetLabel: "none",
  },
  {
    key: "executor",
    topic: EXECUTION,
    text: "Execution backend",
    help: [
      "Who does the work in each session. direct: the session itself writes the",
      "code. pi-subagents: it directs separate analyst, worker and reviewer agents",
      "(needs that extension). auto: pi-subagents if installed, otherwise direct.",
    ],
    kind: "choice",
    choices: plainChoices(EXECUTORS),
  },
  {
    key: "agents.analyst",
    topic: EXECUTION,
    text: "Agent for the analyst role",
    help: [
      "Name of the agent that studies an item before it is built, for example",
      "scout. Used only by the pi-subagents executor.",
    ],
    kind: "text",
    suggestions: discoveredAgents,
    applies: notDirect,
  },
  {
    key: "agents.worker",
    topic: EXECUTION,
    text: "Agent for the worker role",
    help: [
      "Name of the agent that writes the code of an item, for example worker.",
      "Used only by the pi-subagents executor.",
    ],
    kind: "text",
    suggestions: discoveredAgents,
    applies: notDirect,
  },
  {
    key: "agents.reviewer",
    topic: EXECUTION,
    text: "Agent for the reviewer role",
    help: [
      "Name of the agent that reviews the code while an item is being built, for",
      "example reviewer. Used only by the pi-subagents executor.",
    ],
    kind: "text",
    suggestions: discoveredAgents,
    applies: notDirect,
  },
  {
    key: "review.enabled",
    topic: REVIEW,
    text: "Final review of each item by the extension",
    help: [
      "After each item, a separate read-only reviewer checks the changes against",
      "the spec; the item is accepted only if it approves. Off: only tests decide.",
    ],
    kind: "choice",
    choices: () => [
      { label: "on", value: true },
      { label: "off", value: false },
    ],
    applies: notDirect,
  },
  {
    key: "review.model",
    topic: REVIEW,
    text: "Model of the final reviewer",
    help: [
      "The AI model that does the final review, as provider/id. 'same as the",
      "session' uses the model of this Pi session.",
    ],
    kind: "choice",
    unsetLabel: SAME_AS_SESSION,
    choices: (context) => [
      { label: SAME_AS_SESSION, value: undefined },
      ...context.models.map((model) => ({ label: model, value: model })),
    ],
  },
  {
    key: "review.thinking",
    topic: REVIEW,
    text: "Thinking effort of the final reviewer",
    help: [
      "How hard the final reviewer thinks before answering. Higher is slower and",
      "costs more. 'same as the session' keeps this session's level.",
    ],
    kind: "choice",
    unsetLabel: SAME_AS_SESSION,
    choices: () => [
      { label: SAME_AS_SESSION, value: undefined },
      ...THINKING_LEVELS.map((level) => ({ label: level, value: level })),
    ],
  },
  {
    key: "watcher.debounceSeconds",
    topic: RETRIES,
    text: "Seconds to wait after the last spec change",
    help: [
      "While it waits for new specs, the chain reacts to file changes. It waits",
      "this many seconds after the last change, so a file still being saved is not",
      "read half-written. For example 5.",
    ],
    kind: "number",
  },
  {
    key: "watcher.fallbackPollMinutes",
    topic: RETRIES,
    text: "Minutes between safety polls of the specs",
    help: [
      "Every this many minutes the chain also checks the specs folder on its own,",
      "in case a file change went unnoticed. A safety net; 5 is fine.",
    ],
    kind: "number",
  },
  {
    key: "watchdogMinutes",
    topic: RETRIES,
    text: "Minutes without progress after which a session is hung",
    help: [
      "A session with no progress for this many minutes is considered hung and",
      "treated like a crash. For example 30.",
    ],
    kind: "number",
  },
  {
    key: "retry.maxAttempts",
    topic: RETRIES,
    text: "Attempts before an item fails",
    help: [
      "How many times the chain tries an item before marking it failed, for",
      "example 3. A failed item holds back the items that depend on it.",
    ],
    kind: "number",
  },
  {
    key: "retry.backoffMinutes",
    topic: RETRIES,
    text: "Minutes to wait before each retry, comma-separated (the last one repeats)",
    help: [
      "For example 1, 5, 15: wait 1 minute before the second try, 5 before the third,",
      "15 before every later one (the last number repeats).",
    ],
    kind: "number_list",
  },
  {
    key: "retry.quotaPollMinutes",
    topic: RETRIES,
    text: "Minutes between retries when a quota block gives no reset time",
    help: [
      "When your AI account runs out of quota and the error gives no reset time,",
      "the chain tries again every this many minutes. For example 30.",
    ],
    kind: "number",
  },
  {
    key: "analysisExtraTools",
    topic: ANALYSIS,
    text: "Extra tools: one turned on can do whatever it does, also change files",
    help: [
      "Analysis sessions read code and write specs only. [x] is on, [ ] is off.",
      "Pick a tool to switch it. Shells and agent tools are never offered.",
    ],
    kind: "tool_list",
    applies: hasOfferedTools,
  },
];

/** The project questions, validated with the same rules as `.pi/chain.json` (schema and path rules). */
export const CONFIG_QUESTIONNAIRE: Questionnaire = {
  questions: CONFIG_QUESTIONS,
  validate: (draft, context) => {
    const result = checkConfig(draft, context.configDir);
    return result.ok ? [] : result.errors;
  },
};

/** The specs folder question alone, asked again when the operator picks another folder. */
export const SPECS_DIR_QUESTIONNAIRE: Questionnaire = {
  ...CONFIG_QUESTIONNAIRE,
  questions: CONFIG_QUESTIONS.filter((question) => question.key === "specsDir"),
};

/** The backlog question alone, asked again when the configured path holds a file the chain did not generate. */
export const BACKLOG_QUESTIONNAIRE: Questionnaire = {
  ...CONFIG_QUESTIONNAIRE,
  questions: CONFIG_QUESTIONS.filter((question) => question.key === "backlog"),
};

const SKIP_RESET = "skip (no weekly reset)";
const hasResetDay = (draft: Draft) => getAt(draft, "quotaWeeklyReset.day") !== undefined;
const GLOBAL_TOPIC = "Global settings (all projects)";

/** The global question: the weekly quota reset, which may be skipped. */
export const GLOBAL_QUESTIONNAIRE: Questionnaire = {
  questions: [
    {
      key: "quotaWeeklyReset.day",
      topic: GLOBAL_TOPIC,
      text: "Day of the week your account's quota resets",
    help: [
      "Your AI usage limit resets once a week. With the day and time, the chain knows",
      "when to resume after a weekly quota block. Skip it if unsure.",
    ],
      kind: "choice",
      unsetLabel: SKIP_RESET,
      choices: () => [{ label: SKIP_RESET, value: undefined }, ...WEEKDAYS.map((day) => ({ label: day, value: day }))],
    },
    {
      key: "quotaWeeklyReset.time",
      topic: GLOBAL_TOPIC,
      text: "Time of the reset (HH:MM, 24-hour)",
    help: [
      "The time of day of that weekly reset, in 24-hour format, for example 09:00.",
    ],
      kind: "text",
      applies: hasResetDay,
    },
    {
      key: "quotaWeeklyReset.timezone",
      topic: GLOBAL_TOPIC,
      text: "Time zone of the reset",
    help: [
      "The time zone of that time, for example Europe/Rome. The default is your",
      "computer's time zone.",
    ],
      kind: "text",
      applies: hasResetDay,
    },
  ],
  // Without a day the reset is skipped: the time and time zone left in the draft are not written.
  validate: (draft) => {
    if (!hasResetDay(draft)) return [];
    const result = resolveGlobalConfig(draft);
    return result.ok ? [] : result.errors;
  },
};

/** Starting draft of the global question: no reset day, 09:00 in the operator's time zone. */
export const globalDraft = (timezone: string): Draft => ({ quotaWeeklyReset: { time: "09:00", timezone } });

/** The global settings from the answers: none when the reset was skipped. */
export function globalConfigFromDraft(draft: Draft): GlobalConfig {
  if (!hasResetDay(draft)) return {};
  const result = resolveGlobalConfig(draft);
  if (!result.ok) throw new Error(`invalid global settings: ${result.errors.join("; ")}`);
  return result.config;
}

const nextApplicable = (questions: readonly Question[], from: number, draft: Draft, context: QuestionContext): number => {
  let position = from;
  while (position < questions.length && !(questions[position]?.applies?.(draft, context) ?? true)) position++;
  return position;
};

export const startQuestionnaire = (questionnaire: Questionnaire, draft: Draft, context: QuestionContext): QuestionnaireState => ({
  draft,
  position: nextApplicable(questionnaire.questions, 0, draft, context),
});

export const isFinished = (questionnaire: Questionnaire, state: QuestionnaireState): boolean =>
  state.position >= questionnaire.questions.length;

/** The value of a field as shown to the operator. */
export function formatValue(question: Question, value: unknown, context: QuestionContext): string {
  if (value === undefined) return question.unsetLabel ?? "none";
  const choice = question.choices?.(context).find((entry) => entry.value === value);
  if (choice) return choice.label;
  if (Array.isArray(value)) return value.length === 0 ? "none" : value.join(", ");
  return String(value);
}

/** The first option of a `tool_list` question: keeps the tools as they are shown and goes on. */
export const TOOLS_DONE = "Done";

/** Longest option of the tool list, so it fits a terminal of 80 columns inside Pi's selector. */
const TOOL_OPTION_WIDTH = 70;

const cut = (text: string, width: number): string => (text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`);

/** An option of the tool list: the on/off mark, the name and, when it fits, where the tool comes from. */
function toolOptionLabel(tool: OfferedTool, on: boolean): string {
  const base = cut(`${on ? "[x]" : "[ ]"} ${tool.name}`, TOOL_OPTION_WIDTH);
  const room = TOOL_OPTION_WIDTH - base.length - "  ()".length;
  return tool.origin === "" || room < 4 ? base : `${base}  (${cut(tool.origin, room)})`;
}

const toolNames = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);

/** The options of a `tool_list` question: `Done` first, so Enter keeps the choice, then every offered tool with its mark. */
function toolListOptions(current: unknown, context: QuestionContext): { label: string; name?: string }[] {
  const on = new Set(toolNames(current));
  return [
    { label: TOOLS_DONE },
    ...offerableTools(context.tools ?? []).map((tool) => ({ label: toolOptionLabel(tool, on.has(tool.name)), name: tool.name })),
  ];
}

/** Options of a choice question: the value in place first, so Enter keeps it, then the other choices. */
function selectOptions(question: Question, current: unknown, context: QuestionContext): string[] {
  const currentLabel = formatValue(question, current, context);
  const others = (question.choices?.(context) ?? []).map((choice) => choice.label).filter((label) => label !== currentLabel);
  return [`${currentLabel} (${context.valueLabel})`, ...others];
}

/** The prompt of the current question; undefined once every question is answered. */
export function promptFor(
  questionnaire: Questionnaire,
  state: QuestionnaireState,
  context: QuestionContext,
): SetupPrompt | undefined {
  const question = questionnaire.questions[state.position];
  if (!question) return undefined;
  const current = getAt(state.draft, question.key);
  const error = state.error ? [`Invalid answer: ${state.error}`] : [];
  const heading = [`${question.topic} · ${question.key}`, question.text];
  if (question.kind === "choice") {
    const instruction = `Pick one. The first option is the ${context.valueLabel} value.`;
    const options = selectOptions(question, current, context);
    return { kind: "select", title: selectTitle(heading, question.help, instruction, error, options.length).join("\n"), options };
  }
  if (question.kind === "tool_list") {
    const instruction = `Pick a tool to turn it on or off. ${TOOLS_DONE} keeps the choice.`;
    const options = toolListOptions(current, context).map((option) => option.label);
    return { kind: "select", title: selectTitle(heading, question.help, instruction, error, options.length).join("\n"), options };
  }
  const suggestions = question.suggestions?.(context) ?? [];
  const offered = suggestions.length > 0 ? [`Available: ${suggestions.join(", ")}; or type another name`] : [];
  const shown = `${capitalize(context.valueLabel)}: ${formatValue(question, current, context)}`;
  return {
    kind: "input",
    title: [...heading, ...question.help, ...offered, shown, "Type a new value, or press Enter to keep it.", ...error].join("\n"),
  };
}

const capitalize = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** A numeric answer as a number; anything else stays text, so validation reports it. */
const toNumber = (text: string): unknown => {
  const number = Number(text);
  return text !== "" && Number.isFinite(number) ? number : text;
};

type Parsed =
  | { readonly keep: true }
  | { readonly keep: false; readonly value: unknown }
  /** A tool of a `tool_list` question turned on or off: the new list; the same question is asked again. */
  | { readonly toggled: readonly string[] }
  | { readonly error: string };

function parseAnswer(question: Question, answer: string, current: unknown, context: QuestionContext): Parsed {
  if (question.kind === "choice") {
    if (answer === selectOptions(question, current, context)[0]) return { keep: true };
    const choice = question.choices?.(context).find((entry) => entry.label === answer);
    return choice ? { keep: false, value: choice.value } : { error: "choose one of the options" };
  }
  if (question.kind === "tool_list") {
    if (answer === TOOLS_DONE) return { keep: true };
    const name = toolListOptions(current, context).find((option) => option.label === answer)?.name;
    return name === undefined ? { error: "choose one of the options" } : { toggled: toggleTool(toolNames(current), name) };
  }
  const text = answer.trim();
  if (text === "") return { keep: true };
  switch (question.kind) {
    case "text":
      return { keep: false, value: text };
    case "number":
      return { keep: false, value: toNumber(text) };
    case "optional_number":
      return { keep: false, value: text.toLowerCase() === "none" ? undefined : toNumber(text) };
    case "number_list":
      return { keep: false, value: text.split(/[\s,]+/).filter((part) => part !== "").map(toNumber) };
  }
}

/** The draft once an answer that is not an error is applied. */
const draftAfter = (draft: Draft, key: string, parsed: Exclude<Parsed, { readonly error: string }>): Draft => {
  if ("toggled" in parsed) return setAt(draft, key, parsed.toggled);
  return parsed.keep ? draft : setAt(draft, key, parsed.value);
};

/**
 * Applies the operator's answer to the current question. A valid answer moves to the next question that applies;
 * an invalid one keeps the question, with the error, and leaves the draft unchanged. An empty answer keeps the value.
 * A tool turned on or off updates the list and asks the same question again.
 */
export function answerQuestion(
  questionnaire: Questionnaire,
  state: QuestionnaireState,
  answer: string,
  context: QuestionContext,
): QuestionnaireState {
  const question = questionnaire.questions[state.position];
  if (!question) return state;
  const parsed = parseAnswer(question, answer, getAt(state.draft, question.key), context);
  if ("error" in parsed) return { draft: state.draft, position: state.position, error: parsed.error };
  const draft = draftAfter(state.draft, question.key, parsed);
  const errors = questionnaire.validate(draft, context);
  if (errors.length > 0) return { draft: state.draft, position: state.position, error: errors.join("; ") };
  if ("toggled" in parsed) return { draft, position: state.position };
  return { draft, position: nextApplicable(questionnaire.questions, state.position + 1, draft, context) };
}

/** `.pi/chain.json` with every field explicit, in a fixed order. Optional fields that are unset are left out. */
export function serializeConfig(config: ChainConfig): string {
  const { review } = config;
  const value = {
    backlog: config.backlog,
    specsDir: config.specsDir,
    analystStagingDir: config.analystStagingDir,
    analysisExtraTools: [...config.analysisExtraTools],
    testCommand: config.testCommand,
    logsDir: config.logsDir,
    pointBudget: config.pointBudget,
    maxHoursPerChain: config.maxHoursPerChain,
    ...(config.maxCostPerChain === undefined ? {} : { maxCostPerChain: config.maxCostPerChain }),
    executor: config.executor,
    agents: { analyst: config.agents.analyst, worker: config.agents.worker, reviewer: config.agents.reviewer },
    review: {
      enabled: review.enabled,
      ...(review.model === undefined ? {} : { model: review.model }),
      ...(review.thinking === undefined ? {} : { thinking: review.thinking }),
    },
    watcher: { debounceSeconds: config.watcher.debounceSeconds, fallbackPollMinutes: config.watcher.fallbackPollMinutes },
    watchdogMinutes: config.watchdogMinutes,
    retry: {
      maxAttempts: config.retry.maxAttempts,
      backoffMinutes: [...config.retry.backoffMinutes],
      quotaPollMinutes: config.retry.quotaPollMinutes,
    },
  };
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** The draft the questions start from: the given config as it would be written. */
export const configDraft = (config: ChainConfig): Draft => JSON.parse(serializeConfig(config)) as Draft;

/** The config of a finished draft. Throws when the draft is invalid, which the questions never let happen. */
export function configFromDraft(draft: Draft, configDir: string): ChainConfig {
  const result = checkConfig(draft, configDir);
  if (!result.ok) throw new Error(`invalid settings: ${result.errors.join("; ")}`);
  return result.config;
}

/** One line per option, for the summary shown before writing. */
export function configSummary(config: ChainConfig, context: QuestionContext): string[] {
  const draft = configDraft(config);
  return CONFIG_QUESTIONS.map((question) => `${question.key}: ${formatValue(question, getAt(draft, question.key), context)}`);
}

/** The settings whose value differs from the defaults, one `key: value` line each, in the order of the questions. */
export function settingsDifferingFromDefaults(config: ChainConfig, context: QuestionContext): string[] {
  const draft = configDraft(config);
  const defaults = configDraft(DEFAULT_CONFIG);
  return CONFIG_QUESTIONS.flatMap((question) => {
    const shown = formatValue(question, getAt(draft, question.key), context);
    return shown === formatValue(question, getAt(defaults, question.key), context) ? [] : [`${question.key}: ${shown}`];
  });
}

/** Settings listed one by one in the title of a confirmation; the rest is counted and left to the full settings. */
export const MAX_COMPACT_SETTINGS = 4;

/** The compact part of a confirmation title about the settings: only the values that differ from the defaults. */
export function compactSettingsLines(config: ChainConfig, context: QuestionContext): string[] {
  const changed = settingsDifferingFromDefaults(config, context);
  if (changed.length === 0) return ["Settings: all at their defaults"];
  const shown = changed.slice(0, MAX_COMPACT_SETTINGS).map((line) => `  ${line}`);
  const more = changed.length - shown.length;
  return [
    "Settings that differ from the defaults:",
    ...shown,
    ...(more > 0 ? [`  ...and ${more} more (see the full settings)`] : []),
  ];
}

export type ConfirmationChoice = "confirm" | "show_full" | "cancel";

/**
 * A confirmation that fits a terminal of 24 rows: a short `select` whose title holds a compact summary, so the choices
 * stay on screen. `full` is a second `select` with the complete list of what will be written, read-only: any choice in
 * it goes back to the confirmation.
 */
export interface Confirmation {
  readonly title: string;
  readonly choices: readonly { readonly choice: ConfirmationChoice; readonly label: string }[];
  readonly full: { readonly title: string; readonly options: readonly string[] };
}

export const SHOW_FULL_SETTINGS = "Show the full settings";
export const BACK_TO_CONFIRMATION = "Back to the choice";
const CANCEL_LABEL = "Cancel";

function confirmation(
  question: string,
  whatItDoes: string,
  confirmLabel: string,
  compact: readonly string[],
  fullLines: readonly string[],
): Confirmation {
  return {
    title: [question, whatItDoes, ...compact].join("\n"),
    choices: [
      { choice: "confirm", label: confirmLabel },
      { choice: "show_full", label: SHOW_FULL_SETTINGS },
      { choice: "cancel", label: CANCEL_LABEL },
    ],
    full: {
      title: `${question}\nFull settings (nothing is written yet). Pick any line to go back.`,
      options: [BACK_TO_CONFIRMATION, ...fullLines],
    },
  };
}

/** The `/backlog-chain-config` confirmation: the settings that differ from the defaults, and the full list on demand. */
export function configConfirmation(config: ChainConfig, context: QuestionContext, configFile: string): Confirmation {
  return confirmation(
    `Save these settings to ${configFile}?`,
    `"Save the settings" rewrites ${configFile} only; specs and state are not touched.`,
    "Save the settings",
    compactSettingsLines(config, context),
    configSummary(config, context),
  );
}

/** What the existing spec files of `specsDir` contain, by id (the file name without `.md`); ignored files excluded. */
export interface SpecsFolderSummary {
  /** Valid specs with a backlog-chain frontmatter. */
  readonly withMetadata: readonly string[];
  /** Valid specs without frontmatter: they would be ready work items with the defaults. */
  readonly withoutMetadata: readonly string[];
  readonly invalid: readonly string[];
}

/** Sorts spec files (name and text) into the three groups of the summary. */
export function summarizeSpecsFolder(files: readonly { readonly name: string; readonly text: string }[]): SpecsFolderSummary {
  const withMetadata: string[] = [];
  const withoutMetadata: string[] = [];
  const invalid: string[] = [];
  for (const { name, text } of files) {
    const id = name.slice(0, -".md".length);
    if (!parseItem(id, text).ok) invalid.push(id);
    else if (Object.keys(splitFrontmatter(text).data as object).length > 0) withMetadata.push(id);
    else withoutMetadata.push(id);
  }
  return { withMetadata, withoutMetadata, invalid };
}

export const specCount = (summary: SpecsFolderSummary): number =>
  summary.withMetadata.length + summary.withoutMetadata.length + summary.invalid.length;

/** Reads the spec files of `specsDir` (project-relative) and summarizes them. Nothing is written. */
export async function readSpecsFolder(fs: FileSystem, paths: ChainPaths, specsDir: string): Promise<SpecsFolderSummary> {
  const folder = join(paths.root, specsDir);
  const files: { name: string; text: string }[] = [];
  for (const name of await listSpecFiles(fs, folder)) {
    const text = await fs.readText(join(folder, name));
    if (text !== null) files.push({ name, text });
  }
  return summarizeSpecsFolder(files);
}

export type SpecsFolderChoice = "another_folder" | "mark_done" | "as_is" | "cancel";

const FILES_NOT_MODIFIED = "Your files are not modified.";

/** The choices offered when `specsDir` already holds specs; each states what happens to the files. */
export const SPECS_FOLDER_CHOICES: readonly { readonly choice: SpecsFolderChoice; readonly label: string }[] = [
  { choice: "another_folder", label: `Use another folder for the backlog. ${FILES_NOT_MODIFIED}` },
  {
    choice: "mark_done",
    label: `Use this folder and mark the existing files as done, so only new specs are worked on. ${FILES_NOT_MODIFIED}`,
  },
  { choice: "as_is", label: `Use this folder as is: every file is work to do. ${FILES_NOT_MODIFIED}` },
  { choice: "cancel", label: "Cancel the setup: nothing is written." },
];

/** The title of the existing specs folder choice: what the folder holds. */
export function specsFolderTitle(specsDir: string, summary: SpecsFolderSummary): string {
  return [
    `${specsDir} already contains ${specCount(summary)} spec file(s):`,
    `- ${summary.withMetadata.length} with backlog-chain metadata;`,
    `- ${summary.withoutMetadata.length} without metadata: they would all be treated as ready work items, including work already done;`,
    `- ${summary.invalid.length} invalid.`,
    "Every .md file in this folder would be read as a work item. What should the setup do?",
  ].join("\n");
}

/** The warning about specs outside `specsDir`. */
export const specsElsewhereNotice = (specsDir: string): string =>
  [
    `Only the files in ${specsDir} are read as work items. Existing specs elsewhere in the project are neither used nor converted.`,
    "Continue goes on with the setup (nothing is written yet); Cancel stops it.",
  ].join("\n");

/**
 * The ids recorded as done by "mark the existing files as done": the valid specs whose name is a valid id. Invalid
 * specs are left out, so they stay invalid until fixed and are then worked on.
 */
export const existingSpecIds = (summary: SpecsFolderSummary): string[] =>
  [...summary.withMetadata, ...summary.withoutMetadata].filter(isValidId).sort();

/** Spec files that "mark the existing files as done" does not record: invalid ones, or with a name that is not a valid id. */
export const specFilesWithInvalidName = (summary: SpecsFolderSummary): number =>
  specCount(summary) - existingSpecIds(summary).length;

export const EXISTING_AT_SETUP = "existing at setup";

/** Records the items as `done` with the reason "existing at setup". Items that already have a state keep it. */
export function markExistingDone(state: ChainState, ids: readonly string[], now: string): ChainState {
  return ids
    .filter((id) => state.items[id] === undefined)
    .reduce(
      (next, id) => setItemState(next, id, { status: "done", reason: EXISTING_AT_SETUP, attempts: 0, updatedAt: now }),
      state,
    );
}

/** True when the backlog file exists (null when missing) and was not generated by the chain: the setup must not overwrite it. */
export const isForeignBacklog = (text: string | null): boolean => text !== null && !text.includes(GENERATED_HEADER);

export type BacklogFileChoice = "another_path" | "cancel";

/** The choices offered when the backlog path holds a file the chain did not generate. */
export const BACKLOG_FILE_CHOICES: readonly { readonly choice: BacklogFileChoice; readonly label: string }[] = [
  { choice: "another_path", label: "Choose another path for the generated backlog. Your file is not modified." },
  { choice: "cancel", label: "Cancel the setup: nothing is written." },
];

/** Why a backlog path cannot be used: the file there was not generated by the chain. */
/** The foreign backlog dialog: the problem, and what each choice does. */
export const foreignBacklogTitle = (backlog: string): string =>
  [
    `${foreignBacklogMessage(backlog)}.`,
    "Choose another path (the setup asks for it) or cancel; the existing file is never touched.",
  ].join("\n");

export const foreignBacklogMessage = (backlog: string): string =>
  `${backlog} already exists and was not generated by backlog-chain: the setup does not overwrite it`;

/** The `.gitignore` line for the chain's local files (state, logs, drafts, lock). */
export const gitignoreEntry = (configDir: string): string => `${posix.join(configDir, "chain")}/`;

/** True when `.gitignore` (null when missing) already ignores the chain's local folder with a line of its own. */
export function hasGitignoreEntry(text: string | null, configDir: string): boolean {
  const entry = gitignoreEntry(configDir);
  const accepted = new Set([entry, entry.slice(0, -1), `/${entry}`, `/${entry.slice(0, -1)}`]);
  return (text ?? "").split(/\r?\n/).some((line) => accepted.has(line.trim()));
}

/** What the setup does with `.gitignore`: leave it, add the chain line, or add the line and commit `.gitignore` alone. */
export type GitignoreChoice = "leave" | "add" | "add_and_commit";

/**
 * The `.gitignore` question. Leaving the file comes first, so Enter changes nothing. Committing is offered only in a
 * git work tree where `.gitignore` had no uncommitted changes before the setup: the commit then holds the chain line
 * alone.
 */
export function gitignoreQuestion(
  configDir: string,
  git: GitignoreGitState,
): { readonly title: string; readonly choices: readonly { readonly choice: GitignoreChoice; readonly label: string }[] } {
  const entry = gitignoreEntry(configDir);
  const notOffered: Record<GitignoreGitState, string | undefined> = {
    clean: undefined,
    dirty: "Committing it from here is not offered: .gitignore already has uncommitted changes.",
    no_git: "Committing it from here is not offered: the project is not in a git repository.",
  };
  const title = [
    `${entry} holds local files (state, logs, drafts and lock). Add it to .gitignore?`,
    "These files belong to this machine and change all the time, so they should",
    "stay out of git: a line in .gitignore makes git skip them.",
    "A changed .gitignore must be committed before the chain starts: the chain",
    "does not start while a file you changed is uncommitted.",
    ...(notOffered[git] ? [notOffered[git]] : []),
  ].join("\n");
  const choices: { choice: GitignoreChoice; label: string }[] = [
    { choice: "leave", label: "Leave .gitignore as it is (you can add the line later by hand)" },
    { choice: "add", label: "Add the line (you commit .gitignore yourself)" },
  ];
  if (git === "clean") {
    choices.push({ choice: "add_and_commit", label: "Add the line and commit it (a commit with .gitignore alone)" });
  }
  return { title, choices };
}

/** `.gitignore` with the chain entry appended; the existing lines are kept as they are. */
export function withGitignoreEntry(text: string | null, configDir: string): string {
  const current = text ?? "";
  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  return `${current}${separator}${gitignoreEntry(configDir)}\n`;
}

/** The guide written to `<specsDir>/README.md`. */
export const SPECS_GUIDE = `# Specs

Each \`.md\` file in this folder is one work item for backlog-chain. The file name is the item id: \`AUTH-012.md\`
is item \`AUTH-012\`. Ids use letters, digits, \`.\`, \`_\` and \`-\`, and start with a letter or a digit.

This file (\`README.md\`) and every file whose name starts with \`_\` (such as \`_template.md\`) are not items: copy
\`_template.md\` to start a new spec.

## Metadata

A spec may start with a YAML frontmatter. Every field is optional; missing fields take the defaults shown.

\`\`\`yaml
size: M             # S | M | L (default M)
area: general       # module or code area; items in the same area can share a session (default general)
mode: pipeline      # direct | pipeline | heavy (default pipeline)
priority: 3         # 1 is the most urgent (default 3)
deps: []            # ids of the items that must be done first (default none)
manual_check: false # true when the operator must check the result by hand (default false)
\`\`\`

An \`id\` field is allowed, but it must match the file name. A file without frontmatter is a valid item with all
the defaults. An invalid field, an unknown field or malformed YAML makes the spec invalid: it is never worked on
until fixed, and the items depending on it wait.

## Body

After the frontmatter, describe the item in Markdown: the goal, the scope and the acceptance criteria. The whole
file is given to the session that implements the item.

The chain never edits these files: it records progress in \`.pi/chain/state.json\` and shows it in the generated
backlog.
`;

/** The spec template written to `<specsDir>/_template.md`; a valid item once copied to `<ID>.md`. */
export const SPEC_TEMPLATE = `---
size: M
area: general
mode: pipeline
priority: 3
deps: []
manual_check: false
---

# <ID>: <title>

## Goal

What the item achieves, in one or two sentences.

## Scope

- What to change.

## Out of scope

- What not to change.

## Acceptance criteria

- How to tell the item is done.
`;

/** Everything the setup writes, decided by the operator's answers. */
export interface SetupPlan {
  readonly config: ChainConfig;
  /** Spec ids recorded as done with the reason "existing at setup". */
  readonly markDone: readonly string[];
  /** Spec files left out of `markDone` because they are invalid or their name is not a valid id: they stay invalid. */
  readonly markDoneSkipped: number;
  /** Written to the global file when set (it was missing). */
  readonly globalConfig?: GlobalConfig;
  readonly gitignore: GitignoreChoice;
}

/** The summary line of "mark the existing files as done"; undefined when the choice was not taken. */
export function markDoneSummary(recorded: number, skipped: number, stateFile: string): string | undefined {
  if (recorded === 0 && skipped === 0) return undefined;
  if (skipped === 0) return `${recorded} existing spec(s) recorded as done in ${stateFile}`;
  const one = skipped === 1;
  return [
    `Existing specs recorded as done in ${stateFile}: ${recorded} of ${recorded + skipped} files;`,
    `${skipped} invalid ${one ? "file is" : "files are"} not recorded and ${one ? "stays" : "stay"} invalid until fixed`,
  ].join(" ");
}

const gitignoreSummary = (choice: GitignoreChoice, configDir: string): string | undefined => {
  const add = `.gitignore: add ${gitignoreEntry(configDir)}`;
  switch (choice) {
    case "leave":
      return undefined;
    case "add":
      return `${add} (not committed: the chain does not start until .gitignore is committed)`;
    case "add_and_commit":
      return `${add} and commit .gitignore alone ("${GITIGNORE_COMMIT_MESSAGE}")`;
  }
};

/** Lines of the summary shown before the setup writes anything. */
export function setupSummary(plan: SetupPlan, paths: ChainPaths, context: QuestionContext, globalFile: string): string[] {
  const { config } = plan;
  const reset = plan.globalConfig?.quotaWeeklyReset;
  const markDone = markDoneSummary(plan.markDone.length, plan.markDoneSkipped, posix.join(paths.configDir, "chain", "state.json"));
  const gitignore = gitignoreSummary(plan.gitignore, paths.configDir);
  return [
    `${posix.join(paths.configDir, "chain.json")}:`,
    ...configSummary(config, context).map((line) => `  ${line}`),
    `${config.specsDir}/README.md (guide) and ${config.specsDir}/_template.md (template), unless they already exist`,
    `${config.backlog}, generated from the specs`,
    ...(markDone ? [markDone] : []),
    ...(gitignore ? [gitignore] : []),
    ...(plan.globalConfig
      ? [`${globalFile}: weekly quota reset ${reset ? `${reset.day} ${reset.time} ${reset.timezone}` : "none"}`]
      : []),
  ];
}

const compactMarkDone = (recorded: number, skipped: number): string | undefined =>
  recorded === 0 && skipped === 0
    ? undefined
    : `${recorded} existing spec(s) recorded as done${skipped > 0 ? `; ${skipped} invalid not recorded` : ""}`;

const compactGitignore = (choice: GitignoreChoice, configDir: string): string | undefined => {
  const add = `.gitignore: add ${gitignoreEntry(configDir)}`;
  if (choice === "leave") return undefined;
  return choice === "add" ? `${add}, not committed` : `${add} and commit it alone`;
};

/**
 * The setup confirmation: a compact summary (settings that differ from the defaults, the files written, the extras)
 * and the complete `setupSummary` on demand.
 */
export function setupConfirmation(plan: SetupPlan, paths: ChainPaths, context: QuestionContext, globalFile: string): Confirmation {
  const { config } = plan;
  const reset = plan.globalConfig?.quotaWeeklyReset;
  const extras = [
    compactMarkDone(plan.markDone.length, plan.markDoneSkipped),
    compactGitignore(plan.gitignore, paths.configDir),
    plan.globalConfig ? `Global settings: weekly quota reset ${reset ? `${reset.day} ${reset.time} ${reset.timezone}` : "none"}` : undefined,
  ].filter((line): line is string => line !== undefined);
  return confirmation(
    "Write the backlog-chain setup?",
    `"Write the setup" creates these files now; nothing has been written yet.`,
    "Write the setup",
    [
      ...compactSettingsLines(config, context),
      `Writes ${posix.join(paths.configDir, "chain.json")}, the guide and template in ${config.specsDir}, ${config.backlog}`,
      ...extras,
    ],
    setupSummary(plan, paths, context, globalFile),
  );
}

export type SetupResult = { readonly ok: true } | { readonly ok: false; readonly errors: readonly string[] };

/** The state the setup starts from: `state.json` as it is, or the errors that stop the setup (an unreadable file). */
export type SetupStateResult = StateResult;

/**
 * Loads `state.json` for the setup. The setup runs this before its first question, so an unreadable file stops it
 * before the operator answers anything, and again in `applySetup`. A missing file is the empty state.
 */
export async function loadSetupState(fs: FileSystem, paths: ChainPaths): Promise<SetupStateResult> {
  const loaded = await loadState(fs, paths);
  if (loaded.ok) return loaded;
  return { ok: false, errors: loaded.errors.map((error) => `invalid ${stateFileName(paths)}: ${error}`) };
}

/** The error shown when the setup stops without writing anything. */
export const setupStoppedMessage = (errors: readonly string[]): string => `Setup stopped, nothing written: ${errors.join("; ")}`;

/**
 * Writes the setup. `.pi/chain.json` is written last, so a crash before it leaves the project not initialized.
 * A `state.json` that cannot be read (also checked at the start of the setup, by `loadSetupState`), or a backlog path
 * holding a file the chain did not generate, stops the setup before anything is written. The guide and the template never overwrite existing files; `.gitignore` only gets the chain line appended. `globalFile` is the global settings path.
 */
export async function applySetup(
  fs: FileSystem,
  paths: ChainPaths,
  plan: SetupPlan,
  globalFile: string,
  now: string,
): Promise<SetupResult> {
  const state = await loadSetupState(fs, paths);
  if (!state.ok) return state;
  if (isForeignBacklog(await fs.readText(join(paths.root, plan.config.backlog)))) {
    return { ok: false, errors: [foreignBacklogMessage(plan.config.backlog)] };
  }

  const specsDir = join(paths.root, plan.config.specsDir);
  await fs.mkdir(specsDir);
  await fs.createExclusive(join(specsDir, "README.md"), SPECS_GUIDE);
  await fs.createExclusive(join(specsDir, "_template.md"), SPEC_TEMPLATE);

  const nextState = markExistingDone(state.state, plan.markDone, now);
  if (nextState !== state.state) await saveState(fs, paths, nextState);
  if (plan.globalConfig) await writeAtomic(fs, globalFile, serializeGlobalConfig(plan.globalConfig));

  const specs = await loadSpecs(fs, specsDir);
  await regenerateBacklog(fs, paths, { config: plan.config, ...specs, state: nextState }, now);

  if (plan.gitignore !== "leave") {
    const gitignorePath = join(paths.root, ".gitignore");
    const text = await fs.readText(gitignorePath);
    if (!hasGitignoreEntry(text, paths.configDir)) await writeAtomic(fs, gitignorePath, withGitignoreEntry(text, paths.configDir));
  }

  await writeAtomic(fs, configPath(paths), serializeConfig(plan.config));
  return { ok: true };
}

/** How a setup ended: the project is initialized, initialized with `.gitignore` changed and not committed, or not. */
export type SetupOutcome = "initialized" | "gitignore_uncommitted" | "not_initialized";

const COMMIT_GITIGNORE_COMMAND = `git add .gitignore && git commit -m "${GITIGNORE_COMMIT_MESSAGE}" -- .gitignore`;

/**
 * The message at the end of a setup that wrote its files. `commit` is the result of committing `.gitignore`, when the
 * operator chose it. The chain needs a clean working tree, so a `.gitignore` left changed keeps it from starting.
 */
export function setupDoneReport(
  configFile: string,
  specsDir: string,
  gitignore: GitignoreChoice,
  commit: GitignoreCommitResult | undefined,
): { readonly level: "info" | "warning"; readonly message: string; readonly outcome: SetupOutcome } {
  const done = `backlog-chain is set up: settings in ${configFile}, specs in ${specsDir}`;
  if (gitignore === "leave") return { level: "info", message: done, outcome: "initialized" };
  if (commit?.ok) {
    const where = commit.branch === undefined ? "on a detached HEAD" : `on branch ${commit.branch}`;
    return { level: "info", message: `${done}; .gitignore committed ${where}`, outcome: "initialized" };
  }
  if (commit) {
    return {
      level: "warning",
      message: [
        `${done}. The line was added to .gitignore but not committed (${commit.error}).`,
        `Fix the cause (a hook, a missing git identity), then commit it: ${COMMIT_GITIGNORE_COMMAND}.`,
        "The chain does not start until .gitignore is committed.",
      ].join(" "),
      outcome: "gitignore_uncommitted",
    };
  }
  return {
    level: "info",
    message: `${done}; .gitignore changed: commit it (${COMMIT_GITIGNORE_COMMAND}), the chain does not start until it is committed`,
    outcome: "gitignore_uncommitted",
  };
}

/** Why a chain command that ran the setup from its dialog does not go on. */
export const GITIGNORE_UNCOMMITTED_MESSAGE =
  "Chain not started: .gitignore was changed by the setup and is not committed. Commit it, then run /backlog-chain-start.";

/** Reported when a command the chain dispatched itself finds the project no longer initialized. */
export const NO_LONGER_INITIALIZED_MESSAGE =
  "The project is no longer initialized: the chain stopped. Run /backlog-chain-setup.";

/**
 * What a chain command does in a project that is not initialized. One the chain dispatched itself (a listening
 * wake-up, the next step after a batch) may run with nobody at the keyboard: it stops the chain without a dialog.
 * One typed by hand offers the setup, or only reports it without a UI.
 */
/** The first dialog of the setup: what it creates and what each choice means. */
export const setupIntroTitle = (configDir: string): string =>
  [
    "Set up backlog-chain in this project",
    `The setup creates ${posix.join(configDir, "chain.json")} (the settings), a specs folder with a`,
    "guide and a template, and backlog.md (the list of items). Nothing is written",
    "before the final confirmation.",
    "- Use defaults: nothing more is asked (change it later: /backlog-chain-config)",
    `- Configure step by step: up to ${CONFIG_QUESTIONS.length} questions, each one explained`,
    "- Cancel: nothing is written",
  ].join("\n");

/** The dialog that offers the setup when a command needs an initialized project. */
export const notInitializedTitle = (configDir: string): string =>
  [
    "This project is not initialized for backlog-chain.",
    `It has no ${posix.join(configDir, "chain.json")} yet, so the command you typed cannot run.`,
    "Run setup now: asks a few questions, then your command goes on.",
    "Cancel: nothing is written and the command does not run.",
  ].join("\n");

export type NotInitializedAction = "stop_chain" | "offer_setup" | "report";

export function notInitializedAction(dispatchedByChain: boolean, hasUI: boolean): NotInitializedAction {
  if (dispatchedByChain) return "stop_chain";
  return hasUI ? "offer_setup" : "report";
}
