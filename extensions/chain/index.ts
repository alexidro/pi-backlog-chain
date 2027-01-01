import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import * as fsp from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { askChoice, askLabel, askText } from "./dialog-ui.ts";
import {
  ANALYSIS_STATUS,
  ANALYSIS_TITLE,
  ANALYST_BUSY_MESSAGE,
  ANALYST_FOLDERS,
  addItem,
  analystFileName,
  checkAnalystWrite,
  checkPromotion,
  drainPromotionQueue,
  nodeRealPath,
  promoteCommitMessage,
  promotedText,
  promoteNow,
  promotionFilesRefusal,
  queuePromotion,
  updateItem,
  withAnalystLock,
  type AnalystFolder,
  type LockOwner,
  type WriteGuardEnv,
} from "../../src/analyst.ts";
import {
  analystActiveTools,
  analystToolGate,
  analystToolPolicy,
  policyWarnings,
  sameToolSet,
  type AnalystToolPolicy,
  type InstalledTool,
  type PathCheckedTool,
} from "../../src/analyst-tools.ts";
import {
  capReached,
  newRunRecord,
  sessionCost,
  updateRunRecord,
  withExtraCost,
  withSessionCost,
  writeRunRecord,
  type CostEntry,
} from "../../src/caps.ts";
import { DEFAULT_CONFIG, type ChainConfig, type Executor } from "../../src/config.ts";
import { startCursor } from "../../src/dialog.ts";
import {
  FREEZE_COMMAND,
  NEXT_COMMAND,
  NOTE_COMMAND,
  RELAUNCH_ARGUMENT,
  START_COMMAND,
  STOP_COMMAND,
  THAW_COMMAND,
  appendNote,
  emptyQueueOutcome,
  fileExists,
  freezeFileName,
  freezeRefusal,
  freezeRecord,
  invalidFreezeMessage,
  isFrozenSession,
  isSameQuotaWait,
  isSessionFilePath,
  isThawOf,
  noteDelivery,
  noteMessage,
  openItems,
  readFreeze,
  readNotes,
  readStopFlag,
  removeFreeze,
  removeStopFlag,
  resumeOffer,
  settledRunGoesOn,
  shutdownKeepsLock,
  stepControl,
  stopAction,
  stopFileName,
  stopKeepsLock,
  thawRefusal,
  thawResumeMessage,
  withFreshItems,
  withFrozenNote,
  withThawRequest,
  withoutThawRequest,
  writeFreeze,
  writeStopFlag,
  type ChainView,
  type ControlFile,
  type FreezePhase,
  type FreezeRecord,
  type QuotaFreeze,
  type ResumeOffer,
} from "../../src/control.ts";
import { batchMode, resolveExecutor } from "../../src/executor.ts";
import {
  NOT_INITIALIZED_MESSAGE,
  configFileName,
  configPath,
  hasErrorCode,
  isInitialized,
  loadChain,
  loadConfig,
  loadSpecs,
  loadState,
  lockPath,
  nodeFileSystem,
  prepareChain,
  readSpecTexts,
  regenerateBacklog,
  saveState,
  stateFileName,
  writeAtomic,
  type ChainPaths,
  type LoadedChain,
  type Notice,
} from "../../src/files.ts";
import {
  chainOwnedPaths,
  changedFiles,
  checkRepository,
  commitGitignore,
  ensureCleanTree,
  readGitignoreGitState,
  saveAndClean,
  type GitExec,
  type SaveResult,
} from "../../src/git.ts";
import {
  createWakeScheduler,
  statusFor,
  transition,
  type ListeningEvent,
  type ListeningState,
  type Timers,
  type WakeScheduler,
} from "../../src/listening.ts";
import { acquireLock, liveLockHolder, releaseLock } from "../../src/lock.ts";
import {
  MARKER_TYPE,
  analysisMarker,
  batchMarker,
  listeningMarker,
  readMarker,
  type SessionMarker,
} from "../../src/marker.ts";
import {
  MISSING_REPORT_REASON,
  REPORT_STATUSES,
  applyReport,
  applyVerification,
  reportGate,
  reportResultText,
  closeBatch,
  closeLeftovers,
  currentBatch,
  isLiveBatchSession,
  kickoffFailed,
  kickoffFailedReason,
  markUnrecoverable,
  revertBatch,
  startBatch,
  validateBatchMember,
  withFailedBranch,
  type ChainReport,
  type ReportStatus,
  type ReportVerification,
} from "../../src/report.ts";
import {
  classifyError,
  displayTime,
  earliestRetry,
  quotaLoopReason,
  quotaWakeAt,
  retrySummary,
  scheduleRetries,
  timerDelayMs,
  type ProviderResponse,
  type QuotaError,
} from "../../src/retry.ts";
import { selectBatch } from "../../src/selection.ts";
import {
  SUBAGENT_WAITING_TOOLS,
  detectSubagents,
  discoverAgents,
  subagentsCostTotal,
  type SubagentsDetection,
} from "../../src/subagents.ts";
import {
  BACKLOG_FILE_CHOICES,
  BACKLOG_QUESTIONNAIRE,
  CONFIG_QUESTIONNAIRE,
  GITIGNORE_UNCOMMITTED_MESSAGE,
  GLOBAL_QUESTIONNAIRE,
  NO_LONGER_INITIALIZED_MESSAGE,
  SPECS_DIR_QUESTIONNAIRE,
  SPECS_FOLDER_CHOICES,
  answerQuestion,
  applySetup,
  configDraft,
  configFromDraft,
  configConfirmation,
  existingSpecIds,
  foreignBacklogTitle,
  gitignoreQuestion,
  globalConfigFromDraft,
  globalDraft,
  hasGitignoreEntry,
  isForeignBacklog,
  loadSetupState,
  notInitializedAction,
  notInitializedTitle,
  promptFor,
  readSpecsFolder,
  serializeConfig,
  setupDoneReport,
  setupStoppedMessage,
  setupConfirmation,
  setupIntroTitle,
  specCount,
  specFilesWithInvalidName,
  specsElsewhereNotice,
  specsFolderTitle,
  startQuestionnaire,
  type Confirmation,
  type Draft,
  type GitignoreChoice,
  type QuestionContext,
  type Questionnaire,
  type SetupOutcome,
  type SetupPlan,
} from "../../src/setup.ts";
import { readGlobalConfig, type GlobalConfig, type QuotaWeeklyReset } from "../../src/global-config.ts";
import { EMPTY_STATE, type ChainState } from "../../src/state.ts";
import { computeStatuses } from "../../src/status.ts";
import {
  REVIEW_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  changedAfterCommitMessage,
  parseReviewerEvents,
  reviewPolicy,
  reviewerArgs,
  reviewerBlock,
  reviewerPrompt,
  reviewerVerdict,
  testCommandArgs,
  unrecordedCommitMessage,
  verifyItem,
  writeCommittedOutcome,
  type ReviewerBlock,
  type TestRun,
  type Verdict,
} from "../../src/verification.ts";
import {
  LAUNCH_ENV,
  createRunWatchdog,
  heartbeatFor,
  heartbeatPath,
  hungReason,
  serializeHeartbeat,
  type RunWatchdog,
} from "../../src/watchdog.ts";

const TEMPLATES_DIR = fileURLToPath(new URL("../../templates/", import.meta.url));
const SETUP_COMMAND = "/backlog-chain-setup";
const CONFIG_COMMAND = "/backlog-chain-config";
const ANALYSIS_COMMAND = "/backlog-chain-analysis";
const RUN_SETUP = "Run setup now";
const CANCEL = "Cancel";
const CHAIN_TITLE = "π Chain";
const STATUS_KEY = "backlog-chain";
/** `customType` of the message a `/backlog-chain-note` reaches the batch session with. */
const NOTE_MESSAGE_TYPE = "backlog-chain-note";
const NEEDS_OPERATOR = new Set(["built_awaiting_check", "blocked_decision", "failed", "invalid"]);

/** The fresh context `withSession` receives after `ctx.switchSession` (Pi does not export its type by name). */
type SwitchedContext = Parameters<
  NonNullable<NonNullable<Parameters<ExtensionCommandContext["switchSession"]>[1]>["withSession"]>
>[0];

const files = nodeFileSystem(fsp);
const now = () => new Date().toISOString();
const chainPaths = (ctx: ExtensionContext): ChainPaths => ({ root: ctx.cwd, configDir: CONFIG_DIR_NAME });
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Told to the agent in a `chain_report` result when the chain stops during the call. */
const END_TURN = "The chain is stopped: end your turn now without further changes.";
/** Git commands are quick; the timeout only guards against one waiting for input (a signing prompt, a lock). */
const GIT_TIMEOUT_MS = 2 * 60 * 1000;
/** Reported statuses that mean "implemented": the extension verifies them before recording them. */
const VERIFIED_STATUSES: ReadonlySet<ReportStatus> = new Set(["done", "built_awaiting_check"]);
/** Folder of the test outputs, reviewer prompts and answers, under `<configDir>/chain/`. */
const verificationDir = (paths: ChainPaths) => join(paths.configDir, "chain", "verification");

const ChainReportParams = Type.Object({
  item: Type.String({ description: "Id of the batch item being reported" }),
  status: Type.Unsafe<ReportStatus>({
    type: "string",
    enum: [...REPORT_STATUSES],
    description: "done | built_awaiting_check | blocked_decision | failed",
  }),
  summary: Type.String({ description: "What was done, or why the item stopped" }),
  decisions: Type.Array(Type.String(), { description: "Decisions taken without the operator" }),
  manual_checks: Type.Array(Type.String(), { description: "Checks the operator must do by hand" }),
  open_questions: Type.Array(Type.String(), { description: "Questions that need the operator" }),
  files: Type.Array(Type.String(), { description: "Files changed for this item" }),
});

/** Thrown by `loadOrThrow` when `chain.json` is missing. */
class ProjectNotInitialized extends Error {
  constructor() {
    super(NOT_INITIALIZED_MESSAGE);
  }
}

/** Loads the chain for a handler; problems become an Error with the reason. */
async function loadOrThrow(paths: ChainPaths): Promise<LoadedChain> {
  const loaded = await loadChain(files, paths);
  if (loaded.kind === "not_initialized") throw new ProjectNotInitialized();
  if (loaded.kind !== "ok") throw new Error(`chain files are invalid: ${loaded.errors.join("; ")}`);
  return loaded.chain;
}

/** Saves the state and regenerates `backlog.md` from it; returns the chain with the new state. */
async function persist(paths: ChainPaths, chain: LoadedChain, state: ChainState): Promise<LoadedChain> {
  const next = { ...chain, state };
  await saveState(files, paths, state);
  await regenerateBacklog(files, paths, next, now());
  return next;
}

const report = (ctx: ExtensionContext, notice: Notice | { level: "info"; message: string }) => {
  if (ctx.hasUI) ctx.ui.notify(notice.message, notice.level);
  else console.error(`pi-backlog-chain: ${notice.message}`);
};

const showState = (ctx: ExtensionContext, state: ListeningState) => {
  if (!ctx.hasUI) return;
  const { text, color } = statusFor(state);
  ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg(color, text));
};

const showRunning = (ctx: ExtensionContext) => showState(ctx, "running");
const showListening = (ctx: ExtensionContext) => showState(ctx, "listening");
const showPaused = (ctx: ExtensionContext) => showState(ctx, "paused");

const showAnalysis = (ctx: ExtensionContext) => {
  if (!ctx.hasUI) return;
  ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg(ANALYSIS_STATUS.color, ANALYSIS_STATUS.text));
};

/** "π Analysis" in analysis sessions, "π Chain" in the chain's own sessions. */
const applyTitle = (ctx: ExtensionContext, sessionMarker: SessionMarker) => {
  if (ctx.hasUI) ctx.ui.setTitle(sessionMarker.kind === "analysis" ? ANALYSIS_TITLE : CHAIN_TITLE);
};

const emptyQueueMessage = (chain: LoadedChain): string => {
  const at = now();
  const statuses = [...computeStatuses(chain.items, chain.invalid, chain.state, at).values()];
  const needOperator = statuses.filter((entry) => NEEDS_OPERATOR.has(entry.status)).length;
  const parked = statuses.filter((entry) => entry.status === "parked_dependency").length;
  const retrying = statuses.filter((entry) => entry.status === "retry_wait").length;
  const nextRetry = earliestRetry(chain.state, at);
  const retryText = nextRetry ? `, ${retrying} waiting to retry` : "";
  const wakeText = nextRetry ? ` or at the next retry (${displayTime(nextRetry)})` : "";
  return `Chain listening: no ready items (${needOperator} need the operator, ${parked} parked${retryText}; see ${chain.config.backlog}). It starts again when ${chain.config.specsDir} changes${wakeText}.`;
};

/** True while the process `pid` exists, even one this user cannot signal. */
const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasErrorCode(error, "ESRCH");
  }
};

/** The real timers; they do not keep the process alive, so a print-mode run still exits. */
const realTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
  setInterval: (callback, ms) => setInterval(callback, ms).unref(),
  clearInterval: (handle) => clearInterval(handle as NodeJS.Timeout),
};

/** What the listener of a listening chain needs from the configuration and the state, as plain data. */
interface ListenerConfig {
  readonly specsDir: string;
  readonly debounceMs: number;
  readonly pollMs: number;
  /** The earliest retry time of a failed item (ISO): the chain wakes up then even if nothing else changes. */
  readonly retryAt?: string;
}

const listenerConfig = (paths: ChainPaths, chain: LoadedChain): ListenerConfig => {
  const retryAt = earliestRetry(chain.state, now());
  return {
    specsDir: join(paths.root, chain.config.specsDir),
    debounceMs: chain.config.watcher.debounceSeconds * 1000,
    pollMs: chain.config.watcher.fallbackPollMinutes * 60_000,
    ...(retryAt ? { retryAt } : {}),
  };
};

/** The delay of the retry wake-up of a listener, one second after the retry time so the item is ready by then. */
const retryWakeDelay = (config: ListenerConfig): number | undefined =>
  config.retryAt === undefined ? undefined : timerDelayMs(config.retryAt, Date.now()) + 1000;

/** The watcher on the specs folder (absent when it could not be opened) and the scheduler of the wake-ups. */
interface Listener {
  readonly scheduler: WakeScheduler;
  watcher?: FSWatcher;
}

/**
 * The kickoff of a new batch session could not be sent (no model, no auth): its items, still `in_progress`, become
 * failed attempts and the chain stops. Runs after the switch, so it uses only the fresh `ctx`.
 */
async function closeUnsentBatch(fresh: ExtensionContext, ids: readonly string[], message: string) {
  try {
    const paths = chainPaths(fresh);
    const chain = await loadOrThrow(paths);
    const closing = closeBatch(chain.state, ids, kickoffFailedReason(message), now());
    const { closed } = closing;
    const state = scheduleRetries(closing.state, closed, chain.config.retry, now());
    // Nothing still in_progress: the session ran and agent_settled already closed the batch.
    if (closed.length === 0) {
      report(fresh, { level: "error", message: `Chain session error: ${message}` });
      return;
    }
    await persist(paths, chain, state);
    await releaseChainLock(paths);
    showPaused(fresh);
    report(fresh, {
      level: "error",
      message: `Chain stopped: could not send the kickoff (${message}); ${closed.join(", ")} closed as failed attempt(s) (${retrySummary(state, closed)}). Run ${START_COMMAND} to resume.`,
    });
  } catch (error) {
    await releaseChainLock(chainPaths(fresh));
    showPaused(fresh);
    report(fresh, {
      level: "error",
      message: `Chain stopped: could not send the kickoff (${message}) nor close ${ids.join(", ")}: ${errorText(error)}`,
    });
  }
}

/** Reads the freeze file; a file that cannot be read counts as invalid, with the reason. */
async function readFreezeFile(paths: ChainPaths): Promise<ControlFile<FreezeRecord>> {
  try {
    return await readFreeze(files, paths);
  } catch (error) {
    return { kind: "invalid", errors: [errorText(error)] };
  }
}

/**
 * After the switch of `/backlog-chain-thaw`, with the fresh `ctx` only: the reopened session has removed the freeze
 * file when it took the chain back (see `session_start`), and then gets the resume message. When the file is still
 * there the session refused the thaw: it said why and dropped the thaw request, unless its start stopped earlier (an
 * untrusted project, chain files with problems). The request is dropped here then, so that reopening the session by
 * hand later in this process is not taken for a thaw.
 */
async function resumeThawedSession(fresh: SwitchedContext, record: FreezeRecord) {
  try {
    const paths = chainPaths(fresh);
    const freeze = await readFreeze(files, paths);
    if (freeze.kind === "present" && freeze.value.thawRequestedBy === process.pid) {
      await writeFreeze(files, paths, withoutThawRequest(freeze.value));
      report(fresh, {
        level: "warning",
        message: `Chain not thawed: the reopened session could not take the chain back (see the messages above); the chain stays frozen. Fix the problem, then run ${THAW_COMMAND} again`,
      });
    }
    if (freeze.kind !== "absent") return;
    const chain = await loadOrThrow(paths);
    const open = openItems(chain.state, record.items.map((entry) => entry.id));
    await fresh.sendUserMessage(thawResumeMessage(record, open));
  } catch (error) {
    report(fresh, {
      level: "error",
      message: `Chain thawed, but the resume message could not be sent (${errorText(error)}): write to the agent to continue the batch`,
    });
  }
}

/** This process as the owner of the analyst lock. */
const lockOwner: LockOwner = { pid: process.pid, now, isAlive: isProcessAlive };

/**
 * What the analysis write guard needs of the machine: real paths, Pi's agent folder and the home folder and platform Pi
 * resolves with. Built at each check: `--agent-dir` sets the agent folder after the modules load.
 */
const writeGuardEnv = (): WriteGuardEnv => ({
  realpath: nodeRealPath(fsp),
  configDir: CONFIG_DIR_NAME,
  agentDir: getAgentDir(),
  piPaths: { homeDir: homedir(), platform: process.platform },
});

const AnalystItemParams = Type.Object({
  id: Type.String({ description: "Item id: the spec file name without .md, such as ANL-02" }),
  folder: Type.Unsafe<AnalystFolder>({
    type: "string",
    enum: [...ANALYST_FOLDERS],
    description:
      "staging: a draft in the staging folder, which becomes an item only when promoted with chain_promote_item; specs: an item in the specs folder, which the chain can pick up from its next batch",
  }),
  content: Type.String({ description: "The whole spec file: the YAML frontmatter between --- lines, then the body" }),
});

const PromoteItemParams = Type.Object({
  id: Type.String({ description: "Id of the draft to promote: its file name in the staging folder without .md" }),
});

/** The project settings for an analysis tool; problems become an Error with the reason. */
async function analystConfig(paths: ChainPaths): Promise<ChainConfig> {
  const loaded = await loadConfig(files, paths);
  if (loaded.kind === "not_initialized") throw new ProjectNotInitialized();
  if (loaded.kind !== "ok") throw new Error(`invalid ${configFileName(paths)}: ${loaded.errors.join("; ")}`);
  return loaded.config;
}

/** Runs a spec write of an analysis tool under the analyst lock; another session writing makes it fail with "retry". */
async function underAnalystLock<T>(paths: ChainPaths, work: () => Promise<T>): Promise<T> {
  const locked = await withAnalystLock(files, paths, lockOwner, work);
  if (locked.kind === "busy") throw new Error(`${ANALYST_BUSY_MESSAGE} (PID ${locked.pid})`);
  return locked.value;
}

/**
 * The `tool_call` guard of a `write` or `edit` in an analysis session: blocked unless the path is inside the specs or
 * staging folder, and for the spec of an item the chain has in progress. It fails closed: an untrusted project,
 * unreadable settings or state, or an unresolvable path block the call.
 */
async function analystWriteBlock(
  ctx: ExtensionContext,
  tool: PathCheckedTool,
  path: unknown,
): Promise<{ block: true; reason: string } | undefined> {
  if (!ctx.isProjectTrusted()) return { block: true, reason: "the project is not trusted: analysis sessions write nothing" };
  try {
    const paths = chainPaths(ctx);
    const config = await analystConfig(paths);
    const loaded = await loadState(files, paths);
    if (!loaded.ok) return { block: true, reason: `invalid ${stateFileName(paths)}: ${loaded.errors.join("; ")}` };
    const checked = await checkAnalystWrite(tool, path, ctx.cwd, config, loaded.state, writeGuardEnv());
    return checked.ok ? undefined : { block: true, reason: checked.reason };
  } catch (error) {
    return { block: true, reason: `the path could not be checked: ${errorText(error)}` };
  }
}

/** Gives the chain lock back when this process holds it; a failure is harmless (the lock dies with the process). */
async function releaseChainLock(paths: ChainPaths) {
  await releaseLock(files, lockPath(paths), process.pid).catch(() => false);
}

/** The global settings file, shared by every project. */
const globalConfigFile = () => join(getAgentDir(), "chain.json");

/** Models offered for the final reviewer, as `provider/id`: the session's scoped models, or every available one. */
function availableModels(ctx: ExtensionContext): string[] {
  const models = ctx.scopedModels.length > 0 ? ctx.scopedModels.map((scoped) => scoped.model) : ctx.modelRegistry.getAvailable();
  return [...new Set(models.map((model) => `${model.provider}/${model.id}`))];
}

/** What the setup needs besides the UI: `git`, and the agents the executor reports (none without pi-subagents). */
interface SetupServices {
  readonly git: GitExec;
  discoverAgents(): Promise<readonly string[]>;
  /** The tools Pi has registered, for the analysis tools question. */
  installedTools(): readonly InstalledTool[];
}

const questionContext = async (
  ctx: ExtensionContext,
  valueLabel: QuestionContext["valueLabel"],
  services: SetupServices,
): Promise<QuestionContext> => ({
  configDir: CONFIG_DIR_NAME,
  models: availableModels(ctx),
  agents: await services.discoverAgents(),
  tools: services.installedTools(),
  valueLabel,
});

/** Asks the questions in order; returns the finished draft, or undefined when the operator cancels (Escape). */
async function askQuestions(
  ctx: ExtensionCommandContext,
  questionnaire: Questionnaire,
  draft: Draft,
  context: QuestionContext,
): Promise<Draft | undefined> {
  let state = startQuestionnaire(questionnaire, draft, context);
  let cursor = 0;
  for (let prompt = promptFor(questionnaire, state, context); prompt; prompt = promptFor(questionnaire, state, context)) {
    const position = state.position;
    let answer: string | undefined;
    if (prompt.kind === "select") {
      const chosen = await askChoice(ctx, prompt.title, prompt.options, cursor);
      answer = chosen?.label;
      cursor = chosen?.cursor ?? 0;
    } else {
      answer = await askText(ctx, prompt.title);
    }
    if (answer === undefined) return undefined;
    state = answerQuestion(questionnaire, state, answer, context);
    // A tool turned on or off asks the same question again: the cursor stays where it was.
    if (prompt.kind === "select") {
      const next = promptFor(questionnaire, state, context);
      cursor = startCursor(state.position === position, cursor, next?.kind === "select" ? next.options.length : 0);
    }
  }
  return state.draft;
}

/**
 * Asks a confirmation as a short select (see `Confirmation`). "Show the full settings" opens the complete list, then
 * asks again. True only for the confirming choice; Escape cancels.
 */
async function confirmSummary(ctx: ExtensionCommandContext, confirmation: Confirmation): Promise<boolean> {
  for (;;) {
    const label = await askLabel(ctx, confirmation.title, confirmation.choices.map((entry) => entry.label));
    const choice = confirmation.choices.find((entry) => entry.label === label)?.choice ?? "cancel";
    if (choice !== "show_full") return choice === "confirm";
    await askLabel(ctx, confirmation.full.title, confirmation.full.options);
  }
}

const setupCancelled = (ctx: ExtensionContext): SetupOutcome => {
  report(ctx, { level: "info", message: "Setup cancelled: nothing written, the project is not initialized" });
  return "not_initialized";
};

/**
 * The guided setup, in the operator's session: questions, existing specs check, summary and confirmation, then the
 * writes and the optional `.gitignore` commit through `git`. Needs a UI; runs no new session.
 */
async function runSetup(ctx: ExtensionCommandContext, services: SetupServices): Promise<SetupOutcome> {
  const { git } = services;
  try {
    const paths = chainPaths(ctx);
    if (await isInitialized(files, paths)) {
      report(ctx, { level: "info", message: `This project is already initialized: run ${CONFIG_COMMAND} to change its settings` });
      return "initialized";
    }
    // Before any question: an unreadable state file would otherwise stop the setup only after the confirmation.
    const loadedState = await loadSetupState(files, paths);
    if (!loadedState.ok) {
      report(ctx, { level: "error", message: setupStoppedMessage(loadedState.errors) });
      return "not_initialized";
    }
    const useDefaults = "Use defaults";
    const stepByStep = "Configure step by step";
    const shortcut = await askLabel(ctx, setupIntroTitle(CONFIG_DIR_NAME), [useDefaults, stepByStep, CANCEL]);
    if (shortcut !== useDefaults && shortcut !== stepByStep) return setupCancelled(ctx);

    const context = await questionContext(ctx, "default", services);
    let draft = configDraft(DEFAULT_CONFIG);
    if (shortcut === stepByStep) {
      const answered = await askQuestions(ctx, CONFIG_QUESTIONNAIRE, draft, context);
      if (!answered) return setupCancelled(ctx);
      draft = answered;
    }

    const globalFile = globalConfigFile();
    let globalConfig: GlobalConfig | undefined;
    if ((await files.readText(globalFile)) === null) {
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const answered = await askQuestions(ctx, GLOBAL_QUESTIONNAIRE, globalDraft(timezone), context);
      if (!answered) return setupCancelled(ctx);
      globalConfig = globalConfigFromDraft(answered);
    }

    let markDone: string[] = [];
    let markDoneSkipped = 0;
    for (;;) {
      const { specsDir } = configFromDraft(draft, CONFIG_DIR_NAME);
      const summary = await readSpecsFolder(files, paths, specsDir);
      if (specCount(summary) === 0) break;
      const label = await askLabel(
        ctx,
        specsFolderTitle(specsDir, summary),
        SPECS_FOLDER_CHOICES.map((entry) => entry.label),
      );
      const choice = SPECS_FOLDER_CHOICES.find((entry) => entry.label === label)?.choice ?? "cancel";
      if (choice === "cancel") return setupCancelled(ctx);
      if (choice === "mark_done") {
        markDone = existingSpecIds(summary);
        markDoneSkipped = specFilesWithInvalidName(summary);
      }
      if (choice !== "another_folder") break;
      const answered = await askQuestions(ctx, SPECS_DIR_QUESTIONNAIRE, draft, context);
      if (!answered) return setupCancelled(ctx);
      draft = answered;
    }

    for (;;) {
      const { backlog } = configFromDraft(draft, CONFIG_DIR_NAME);
      if (!isForeignBacklog(await files.readText(join(paths.root, backlog)))) break;
      const label = await askLabel(
        ctx,
        foreignBacklogTitle(backlog),
        BACKLOG_FILE_CHOICES.map((entry) => entry.label),
      );
      const choice = BACKLOG_FILE_CHOICES.find((entry) => entry.label === label)?.choice ?? "cancel";
      if (choice === "cancel") return setupCancelled(ctx);
      const answered = await askQuestions(ctx, BACKLOG_QUESTIONNAIRE, draft, context);
      if (!answered) return setupCancelled(ctx);
      draft = answered;
    }

    const config = configFromDraft(draft, CONFIG_DIR_NAME);
    const proceed = "Continue";
    if ((await askLabel(ctx, specsElsewhereNotice(config.specsDir), [proceed, CANCEL])) !== proceed) {
      return setupCancelled(ctx);
    }

    let gitignore: GitignoreChoice = "leave";
    if (!hasGitignoreEntry(await files.readText(join(ctx.cwd, ".gitignore")), CONFIG_DIR_NAME)) {
      // Read before anything is written: the commit is offered only for a .gitignore that was clean before the setup.
      const question = gitignoreQuestion(CONFIG_DIR_NAME, await readGitignoreGitState(git));
      const label = await askLabel(ctx, question.title, question.choices.map((entry) => entry.label));
      const choice = question.choices.find((entry) => entry.label === label)?.choice;
      if (choice === undefined) return setupCancelled(ctx);
      gitignore = choice;
    }

    const plan: SetupPlan = { config, markDone, markDoneSkipped, gitignore, ...(globalConfig ? { globalConfig } : {}) };
    if (!(await confirmSummary(ctx, setupConfirmation(plan, paths, context, globalFile)))) return setupCancelled(ctx);

    const result = await applySetup(files, paths, plan, globalFile, now());
    if (!result.ok) {
      report(ctx, {
        level: "error",
        message: setupStoppedMessage(result.errors),
      });
      return "not_initialized";
    }
    // The setup is complete from here: a failed commit leaves the line in .gitignore and only changes the message.
    const commit =
      gitignore === "add_and_commit"
        ? await commitGitignore(git).catch((error: unknown) => ({ ok: false as const, error: errorText(error) }))
        : undefined;
    const done = setupDoneReport(configFileName(paths), config.specsDir, gitignore, commit);
    report(ctx, { level: done.level, message: done.message });
    return done.outcome;
  } catch (error) {
    report(ctx, { level: "error", message: `Setup failed: ${errorText(error)}` });
    return "not_initialized";
  }
}

/** Offers the setup in a project that is not initialized; `not_initialized` when the operator cancels it. */
async function offerSetup(ctx: ExtensionCommandContext, services: SetupServices): Promise<SetupOutcome> {
  const choice = await askLabel(ctx, notInitializedTitle(CONFIG_DIR_NAME), [RUN_SETUP, CANCEL]);
  return choice === RUN_SETUP ? runSetup(ctx, services) : "not_initialized";
}

/**
 * First check of the chain commands: true when the project is initialized, possibly by a setup the operator runs now
 * from the dialog, and the command can go on. See `notInitializedAction` for a project that is not initialized:
 * `stopChain` runs for a command the chain dispatched itself.
 */
async function requireInitialized(
  ctx: ExtensionCommandContext,
  services: SetupServices,
  dispatchedByChain: boolean,
  stopChain: () => void,
): Promise<boolean> {
  try {
    if (await isInitialized(files, chainPaths(ctx))) return true;
  } catch (error) {
    report(ctx, { level: "error", message: `Cannot read ${configFileName(chainPaths(ctx))}: ${errorText(error)}` });
    return false;
  }
  switch (notInitializedAction(dispatchedByChain, ctx.hasUI)) {
    case "stop_chain":
      stopChain();
      return false;
    case "report":
      report(ctx, { level: "warning", message: NOT_INITIALIZED_MESSAGE });
      return false;
    case "offer_setup": {
      const outcome = await offerSetup(ctx, services);
      // A batch needs a clean working tree: stop now with the reason instead of failing at the first batch.
      if (outcome === "gitignore_uncommitted") report(ctx, { level: "warning", message: GITIGNORE_UNCOMMITTED_MESSAGE });
      return outcome === "initialized";
    }
  }
}

/**
 * `/backlog-chain-config`: the setup questions from the current values, then an atomic rewrite of `chain.json`. A
 * project that is not initialized is offered the setup instead. Needs a UI.
 */
async function runConfig(ctx: ExtensionCommandContext, services: SetupServices): Promise<void> {
  const paths = chainPaths(ctx);
  try {
    const loaded = await loadConfig(files, paths);
    if (loaded.kind === "not_initialized") {
      await offerSetup(ctx, services);
      return;
    }
    if (loaded.kind === "config_error") {
      report(ctx, {
        level: "error",
        message: `Settings not changed: invalid ${configFileName(paths)} (fix it by hand): ${loaded.errors.join("; ")}`,
      });
      return;
    }
    const unchanged = () => report(ctx, { level: "info", message: `Settings not changed: ${configFileName(paths)} left as it is` });
    const context = await questionContext(ctx, "current", services);
    const draft = await askQuestions(ctx, CONFIG_QUESTIONNAIRE, configDraft(loaded.config), context);
    if (!draft) return unchanged();
    const config = configFromDraft(draft, CONFIG_DIR_NAME);
    if (!(await confirmSummary(ctx, configConfirmation(config, context, configFileName(paths))))) return unchanged();
    await writeAtomic(files, configPath(paths), serializeConfig(config));
    report(ctx, { level: "info", message: `Settings saved to ${configFileName(paths)}` });
  } catch (error) {
    report(ctx, { level: "error", message: `Settings not changed: ${errorText(error)}` });
  }
}

/**
 * When the startup notice of a pending freeze or an interrupted chain is sent. Pi draws a reopened session's messages
 * only after every `session_start` handler (of every extension) and `resources_discover` handler has returned, and has
 * no event for that moment; a notice sent earlier lands above the session's messages and can scroll off a small
 * screen. So the notice waits for `resources_discover`, which Pi delivers right after `session_start`, then for
 * `RESUME_OFFER_DELAY_MS`: Pi draws the messages within about 150 ms of it (measured at startup, `pi -c`). Should
 * that event never come, `RESUME_OFFER_FALLBACK_MS` after `session_start` sends the notice anyway.
 */
const RESUME_OFFER_DELAY_MS = 600;
const RESUME_OFFER_FALLBACK_MS = 5000;

/** A `chain_report` call aborted during verification: nothing is recorded and the chain is not stopped. */
class AbortedReport extends Error {}

/**
 * The final reviewer could not run because of a quota block or an unrecoverable error: nothing is recorded, the run
 * is aborted and its settle freezes or stops the chain. `model` is the reviewer's `review.model`, when set.
 */
class ReviewerBlocked extends Error {
  constructor(
    readonly block: ReviewerBlock,
    readonly model: string | undefined,
  ) {
    super(`the final reviewer could not run (${block.cause})`);
  }
}

/** Usage as `pi.appendUsage` takes it. */
type UsageRecord = Parameters<ExtensionAPI["appendUsage"]>[0];

/** Why a batch run cannot go on until the account works again: a quota block or an unrecoverable error. */
interface RunBlock {
  /** The error text. */
  readonly cause: string;
  readonly error: QuotaError | { readonly kind: "unrecoverable" };
  /** The blocked model when it is not the session's: the final reviewer's `review.model`. */
  readonly model?: string;
}

/**
 * Tools the watchdog counts as alive while open: `chain_report` (its tests and final review have their own timeouts)
 * and the pi-subagents tools that wait for children.
 */
const WATCHDOG_ALIVE_TOOLS: readonly string[] = ["chain_report", ...SUBAGENT_WAITING_TOOLS];

/** The message of the quota test call: the cheapest request that proves the account answers again. */
const QUOTA_PROBE_PROMPT = "Reply with OK.";
const QUOTA_PROBE_MAX_TOKENS = 16;
/** How long a quota test call that finds the session busy waits before it tries again. */
const QUOTA_BUSY_RETRY_MS = 60_000;

const WAKE_SOURCE_TEXT = {
  error: "the reset time stated in the error",
  weekly: "the weekly reset of the global settings",
  poll: "retry.quotaPollMinutes, since the error gave no reset time",
} as const;

const savedNote = (saved: SaveResult) =>
  saved.kind === "saved" ? `; their changes are saved on ${saved.branch} and the working tree was reset` : "";

export default function (pi: ExtensionAPI) {
  /** Marker of this session, read at session start; undefined in ordinary sessions. */
  let marker: SessionMarker | undefined;
  /**
   * Marker passed to `leftoverReason` for the leftovers closed in this session: the session's own marker in a live
   * batch session (see `isLiveBatchSession`), undefined anywhere else, so those leftovers count as interrupted.
   */
  let leftoverSessionMarker: SessionMarker | undefined;
  /** True while a chain command prepares and opens a session in this instance. */
  let cycleRunning = false;
  /**
   * True in a batch session while the chain goes on from it: set at the start of a live batch session (see
   * `isLiveBatchSession`), cleared when the chain stops here, so that chatting with the agent afterwards does not
   * restart it. A batch session reopened with `pi -c`, /resume or /fork never sets it: the chain resumes only
   * through /backlog-chain-start.
   */
  let chainActive = false;
  /**
   * Why the chain stopped on an error in this instance; undefined when it has not. Set by `stopChain` only, so a pause
   * (Escape) leaves it unset, and cleared when /backlog-chain-start or /backlog-chain-next runs. While set,
   * `chain_report` refuses every report.
   */
  let stopReason: string | undefined;
  /** Where this instance is in the chain's cycle. Rebuilt at every session start: a paused chain until proven otherwise. */
  let listeningState: ListeningState = "paused";
  /** The watcher and the wake-up scheduler of a listening chain; undefined when this instance is not listening. */
  let listener: Listener | undefined;
  /**
   * True from the moment the chain dispatches /backlog-chain-next itself (a wake-up of the listener, the next step
   * after a batch) until a chain command runs. The dispatched command runs in this same session, so the flag tells it
   * apart from one typed by hand; it also keeps a second wake-up from dispatching another.
   */
  let nextDispatched = false;
  /** Whether pi-subagents is there, found at `session_start` of a batch session; verification reads it. */
  let batchSubagents: SubagentsDetection | undefined;
  /** The item a `chain_report` is verifying (tests, final review, commit); the freeze file records it as the phase. */
  let verifyingItem: string | undefined;
  /**
   * True from the moment `/backlog-chain-thaw` asks to reopen the frozen session until the switch: the lock stays with
   * this process across the switch, so the reopened session finds it free (see `session_shutdown`).
   */
  let thawing = false;
  /**
   * True while `/backlog-chain-freeze` writes the freeze file, after its checks passed and before the chain is frozen
   * in memory: the chain counts as frozen already (see `ChainView.freezing`).
   */
  let freezing = false;
  /** A batch run settled while `freezing`: if the freeze then fails, the batch is left paused, as after Escape. */
  let settledDuringFreeze = false;
  /** A stop or pause gave up the lock while `freezing`: the lock is released if the freeze then fails. */
  let lockReleaseDeferred = false;
  /** The pending startup notice (see `offerResume`) and its timer; both are cleared at every session shutdown. */
  let pendingResumeOffer: { readonly ctx: ExtensionContext; readonly offer: ResumeOffer } | undefined;
  let resumeOfferTimer: ReturnType<typeof setTimeout> | undefined;
  /** The command the startup notice put in the editor, until a chain step makes it stale (see `dropResumeOffer`). */
  let prefilledCommand: string | undefined;
  /** `watchdogMinutes` of the project, read at the start of a batch session; undefined in any other session. */
  let batchWatchdogMinutes: number | undefined;
  /** The watchdog of the batch run going on; undefined when no run is watched (see `watchRun`). */
  let runWatchdog: RunWatchdog | undefined;
  /** The heartbeat writes in order, so the removal at the settle always comes after the last write. */
  let heartbeatWrites: Promise<unknown> = Promise.resolve();
  /** Set when the watchdog stopped a hung run: its settle closes the items as a crash. */
  let hungRun: string | undefined;
  /** The error the last low-level run ended on (its last assistant message); undefined when it ended well. */
  let lastRunError: { readonly message: string; readonly response?: ProviderResponse } | undefined;
  /** The provider's last error response, when Pi reported it; a successful response clears it. */
  let lastErrorResponse: ProviderResponse | undefined;
  /** Set by `chain_report` when the final reviewer is blocked by a quota or an unrecoverable error. */
  let blockedReview: RunBlock | undefined;
  /** Timer of the next quota test call (see `scheduleQuotaWake`). */
  let quotaTimer: unknown;
  /**
   * Counts the session instances of this extension: `session_shutdown` moves it on, so asynchronous work started in
   * a session (a quota test call) can tell that its `ctx` and `pi` are stale.
   */
  let sessionGeneration = 0;
  /**
   * How many times a quota block was thawed in this batch session without any report since (see
   * `QuotaFreeze.thaws`): a quota that comes back every time ends the batch instead of freezing again.
   */
  let quotaThawsWithoutReport = 0;

  /** True in a session the chain opened for itself (batch or listening); false in ordinary and analysis sessions. */
  const isChainSession = () => marker !== undefined && marker.kind !== "analysis";

  /** What the control commands need to know about the chain in this instance. */
  const chainView = (): ChainView => ({
    marker: marker?.kind,
    chainActive,
    state: listeningState,
    switching: cycleRunning || nextDispatched,
    freezing,
  });

  /** Moves the cycle; a stopped chain stops listening. */
  const applyEvent = (event: ListeningEvent) => {
    listeningState = transition(listeningState, event);
    if (listeningState === "paused") stopListener();
  };

  /** Closes the watcher and the timers. Idempotent: it also runs from `session_shutdown`. */
  const stopListener = () => {
    listener?.watcher?.close();
    listener?.scheduler.stop();
    listener = undefined;
    nextDispatched = false;
  };

  /**
   * Opens the watcher on the specs folder and the fallback poll. A wake-up dispatches the internal command, which
   * recomputes the selection; it is dropped unless the chain is listening and idle. A folder that cannot be watched
   * leaves the poll alone.
   */
  const startListener = (ctx: ExtensionContext, config: ListenerConfig) => {
    stopListener();
    const scheduler = createWakeScheduler(
      {
        debounceMs: config.debounceMs,
        pollMs: config.pollMs,
        onWake: () => {
          if (listeningState !== "listening" || nextDispatched || cycleRunning || !ctx.isIdle()) return;
          nextDispatched = true;
          try {
            pi.sendUserMessage(NEXT_COMMAND, { expandPromptTemplates: true });
          } catch (error) {
            nextDispatched = false;
            report(ctx, { level: "warning", message: `Chain could not wake up: ${errorText(error)}` });
          }
        },
      },
      realTimers,
    );
    const started: Listener = { scheduler };
    try {
      started.watcher = watch(config.specsDir, { persistent: false }, (_eventType, filename) => {
        scheduler.notifyChange(filename);
      });
      started.watcher.on("error", (error) => {
        started.watcher?.close();
        started.watcher = undefined;
        report(ctx, { level: "warning", message: `Chain watcher stopped (${errorText(error)}): only the fallback poll is left` });
      });
    } catch (error) {
      report(ctx, {
        level: "warning",
        message: `Chain cannot watch ${config.specsDir} (${errorText(error)}): only the fallback poll is left`,
      });
    }
    scheduler.start();
    scheduler.wakeAfter(retryWakeDelay(config));
    listener = started;
  };

  /**
   * Gives the chain lock back when the chain stops or pauses, except a frozen chain and one being frozen, which keep
   * it (see `stopKeepsLock`); in the second case `freezeChain` gives it back if the freeze fails.
   */
  const releaseLockUnlessFrozen = (ctx: ExtensionContext) => {
    if (!stopKeepsLock(listeningState, freezing)) {
      void releaseChainLock(chainPaths(ctx));
      return;
    }
    if (freezing && listeningState !== "frozen") lockReleaseDeferred = true;
  };

  /**
   * Stops the chain on an error: the lock and the listener are given back, the reason is reported (`notice`). A
   * frozen chain keeps the lock until it is thawed or given up.
   */
  const stopChain = (ctx: ExtensionContext, message: string, notice = `Chain stopped: ${message}`) => {
    chainActive = false;
    stopReason = message;
    applyEvent({ type: "stop" });
    releaseLockUnlessFrozen(ctx);
    report(ctx, { level: "error", message: notice });
    // A frozen chain stays frozen (and grey) until it is thawed.
    if (isChainSession()) showState(ctx, listeningState);
  };

  /** The chain finds `chain.json` gone on its own: it stops without a dialog, since nobody may be at the keyboard. */
  const stopNotInitialized = (ctx: ExtensionContext) =>
    stopChain(ctx, NO_LONGER_INITIALIZED_MESSAGE, NO_LONGER_INITIALIZED_MESSAGE);

  /**
   * The chain waits for the operator: the lock is given back (kept by a frozen chain) and the status turns grey.
   * Nothing is reported.
   */
  const pauseChain = (ctx: ExtensionContext) => {
    chainActive = false;
    applyEvent({ type: "stop" });
    releaseLockUnlessFrozen(ctx);
    if (isChainSession()) showState(ctx, listeningState);
  };

  /**
   * Takes the chain lock. Returns undefined when this process holds it (taken now, or by an earlier step of this
   * chain: the lock stays held from one batch session to the next), or the other process that holds it.
   */
  const takeChainLock = async (ctx: ExtensionContext, paths: ChainPaths) => {
    const result = await acquireLock(files, lockPath(paths), process.pid, now(), isProcessAlive);
    if (result.kind === "acquired") {
      if (result.replacedStale) report(ctx, { level: "warning", message: `Replaced a stale chain lock (${result.replacedStale})` });
      return undefined;
    }
    return result.holder.pid === process.pid ? undefined : result.holder;
  };

  /** `git` in the project root, through `pi.exec`. A commit runs the hooks, which may run tests: it gets their timeout. */
  const gitIn =
    (cwd: string): GitExec =>
    (args) =>
      pi.exec("git", [...args], { cwd, timeout: args[0] === "commit" ? TEST_TIMEOUT_MS : GIT_TIMEOUT_MS });

  /** What the pi-subagents RPC needs: this session's event bus, request ids and timers. */
  const subagentsEnv = () => ({ bus: pi.events, newRequestId: randomUUID, timers: realTimers });

  /** The tools Pi has registered, active or not, with where each comes from. */
  const installedTools = (): InstalledTool[] =>
    pi.getAllTools().map((tool) => ({
      name: tool.name,
      source: tool.sourceInfo.source,
      path: tool.sourceInfo.path,
      ...(tool.namespace ? { namespace: tool.namespace.name } : {}),
    }));

  /** Pings pi-subagents on this session's event bus and checks the registered tools (see `detectSubagents`). */
  const detectSubagentsNow = () =>
    detectSubagents({ ...subagentsEnv(), toolNames: () => pi.getAllTools().map((tool) => tool.name) });

  /**
   * Records this batch session's cost in the run record, for `maxCostPerChain`: what Pi counts for the session
   * (including the final reviewer and the pi-subagents children it recorded), or pi-subagents' own total when it is
   * higher (it also counts async children nobody waited for). Best effort: a failure is only reported.
   */
  const recordSessionCost = async (ctx: ExtensionContext, paths: ChainPaths) => {
    try {
      const own = sessionCost(ctx.sessionManager.getEntries() as unknown as readonly CostEntry[]);
      const subagents = batchSubagents?.detected ? await subagentsCostTotal(subagentsEnv()) : undefined;
      const sessionId = ctx.sessionManager.getSessionId();
      await updateRunRecord(files, paths, now(), (record) => withSessionCost(record, sessionId, Math.max(own, subagents ?? 0)));
    } catch (error) {
      report(ctx, { level: "warning", message: `Chain cost not recorded: ${errorText(error)}` });
    }
  };

  /**
   * Starts watching the run of a live batch session (see `createRunWatchdog`): the heartbeat file is written while the
   * run goes on, and a run without progress for `watchdogMinutes` is aborted and its items closed as after a crash.
   * A second start in the same settle cycle (one of Pi's retries) only counts as progress.
   */
  const watchRun = (ctx: ExtensionContext, watchdogMinutes: number) => {
    if (runWatchdog) {
      runWatchdog.start();
      return;
    }
    const path = heartbeatPath(chainPaths(ctx));
    const launch = process.env[LAUNCH_ENV];
    runWatchdog = createRunWatchdog(
      {
        watchdogMinutes,
        aliveTools: WATCHDOG_ALIVE_TOOLS,
        onBeat: (lastProgressMs) => {
          const text = serializeHeartbeat(heartbeatFor(process.pid, launch, lastProgressMs, watchdogMinutes, Date.now()));
          heartbeatWrites = heartbeatWrites.then(() => writeAtomic(files, path, text)).catch(() => {});
        },
        onHung: () => {
          hungRun = hungReason(watchdogMinutes);
          report(ctx, { level: "error", message: `Chain watchdog: ${hungRun}; its items are closed as failed attempts` });
          ctx.abort();
        },
      },
      realTimers,
      Date.now,
    );
    runWatchdog.start();
  };

  /** Stops the watchdog and removes the heartbeat file, after any write still in flight. Idempotent. */
  const unwatchRun = async (paths: ChainPaths) => {
    runWatchdog?.stop();
    runWatchdog = undefined;
    await heartbeatWrites;
    await files.remove(heartbeatPath(paths)).catch(() => false);
  };

  /** The weekly quota reset of the global settings; an unreadable or invalid file is reported and ignored. */
  const weeklyQuotaReset = async (ctx: ExtensionContext): Promise<QuotaWeeklyReset | undefined> => {
    const file = globalConfigFile();
    const loaded = await readGlobalConfig(files, file).catch((error: unknown) => ({ ok: false as const, errors: [errorText(error)] }));
    if (loaded.ok) return loaded.config.quotaWeeklyReset;
    report(ctx, { level: "warning", message: `Global settings ${file} ignored for the quota wait: ${loaded.errors.join("; ")}` });
    return undefined;
  };

  /**
   * The quota test call: one tiny request to the blocked model (the reviewer's `review.model` when given as
   * `provider/id`, otherwise the session's). Returns its cost and, when it failed, the error text.
   */
  const probeQuota = async (ctx: ExtensionContext, modelName: string | undefined): Promise<{ error?: string; cost: number }> => {
    const slash = modelName?.indexOf("/") ?? -1;
    const named = modelName && slash > 0 ? ctx.modelRegistry.find(modelName.slice(0, slash), modelName.slice(slash + 1)) : undefined;
    const model = named ?? ctx.model;
    if (!model) return { error: "no model is selected for the test call", cost: 0 };
    try {
      const message = await ctx.modelRegistry.complete(
        model,
        { messages: [{ role: "user", content: QUOTA_PROBE_PROMPT, timestamp: Date.now() }] },
        { maxTokens: QUOTA_PROBE_MAX_TOKENS },
      );
      const cost = message.usage?.cost?.total ?? 0;
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        return { error: message.errorMessage ?? `the test call ended as ${message.stopReason}`, cost };
      }
      return { cost };
    } catch (error) {
      return { error: errorText(error), cost: 0 };
    }
  };

  const clearQuotaWake = () => {
    if (quotaTimer !== undefined) realTimers.clearTimeout(quotaTimer);
    quotaTimer = undefined;
  };

  /**
   * Plans the quota test call at `wakeAt`, replacing an earlier one. The timer, and a test call already running, die
   * with this session instance (see `sessionGeneration`).
   */
  const scheduleQuotaWake = (ctx: ExtensionContext, wakeAt: string) => {
    clearQuotaWake();
    const generation = sessionGeneration;
    quotaTimer = realTimers.setTimeout(() => {
      quotaTimer = undefined;
      if (generation !== sessionGeneration) return;
      void quotaWake(ctx, generation).catch(() => {});
    }, timerDelayMs(wakeAt, Date.now()));
  };

  const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

  /**
   * The quota test call of a chain frozen by a quota block: when it succeeds the chain thaws its frozen session (the
   * thaw command is dispatched, since only a command can switch sessions); otherwise the next call is planned with
   * the same rules (`quotaWakeAt`) and written to the freeze file. Nothing happens when the chain was thawed, given
   * up or frozen by the operator meanwhile, nor once this session instance is gone (`generation`): its `ctx` and `pi`
   * are stale then, and the freeze file belongs to whoever replaced it.
   */
  const quotaWake = async (ctx: ExtensionContext, generation: number) => {
    const current = () => generation === sessionGeneration;
    const paths = chainPaths(ctx);
    let pollMinutes = DEFAULT_CONFIG.retry.quotaPollMinutes;
    try {
      const freeze = await readFreeze(files, paths);
      if (!current() || freeze.kind !== "present" || !freeze.value.quota) return;
      const quota = freeze.value.quota;
      // A timer capped at its longest delay, or a wake-up another process moved later.
      if (Date.now() < Date.parse(quota.wakeAt)) return scheduleQuotaWake(ctx, quota.wakeAt);
      if (!ctx.isIdle()) return scheduleQuotaWake(ctx, new Date(Date.now() + QUOTA_BUSY_RETRY_MS).toISOString());
      pollMinutes = (await loadOrThrow(paths)).config.retry.quotaPollMinutes;
      if (!current()) return;
      const probe = await probeQuota(ctx, quota.model);
      if (!current()) return;
      if (probe.cost > 0) await updateRunRecord(files, paths, now(), (record) => withExtraCost(record, probe.cost));
      if (!current()) return;
      if (probe.error === undefined) {
        report(ctx, { level: "info", message: "Quota test call succeeded: the chain thaws its frozen session" });
        // Planned before the thaw: a thaw that switches sessions clears it; one refused or failed without a switch
        // leaves the chain frozen, and the test call comes again instead of waiting for an operator who may not be there.
        scheduleQuotaWake(ctx, minutesFromNow(pollMinutes));
        pi.sendUserMessage(THAW_COMMAND, { expandPromptTemplates: true });
        return;
      }
      const classified = classifyError(probe.error, undefined, now());
      const weekly = quota.source === "weekly" || (classified.kind === "quota" && classified.weekly);
      const error: QuotaError = classified.kind === "quota" ? { ...classified, weekly } : { kind: "quota", weekly };
      const wake = quotaWakeAt(error, await weeklyQuotaReset(ctx), pollMinutes, now());
      // Read again just before the write: a thaw, a give-up or a new freeze may have happened during the call.
      const latest = await readFreeze(files, paths);
      if (!current() || !isSameQuotaWait(latest, freeze.value.sessionId)) return;
      await writeFreeze(files, paths, { ...latest.value, quota: { ...latest.value.quota, wakeAt: wake.at, source: wake.source } });
      if (!current()) return;
      report(ctx, {
        level: "info",
        message: `Quota still blocked (${probe.error}): next test call at ${displayTime(wake.at)}, from ${WAKE_SOURCE_TEXT[wake.source]}`,
      });
      scheduleQuotaWake(ctx, wake.at);
    } catch (error) {
      if (!current()) return;
      const at = minutesFromNow(pollMinutes);
      report(ctx, { level: "warning", message: `Quota test call not made (${errorText(error)}): trying again at ${displayTime(at)}` });
      scheduleQuotaWake(ctx, at);
    }
  };

  /**
   * A batch run ended on a quota block: the chain freezes itself, with its items still in progress and no attempt
   * counted, and plans the test call that thaws it (see `quotaWakeAt`). A session without a file cannot be thawed:
   * the chain then pauses as after Escape.
   */
  const freezeForQuota = async (
    ctx: ExtensionContext,
    batch: readonly string[],
    block: RunBlock & { readonly error: QuotaError },
    phase: FreezePhase,
  ) => {
    const paths = chainPaths(ctx);
    const sessionFile = ctx.sessionManager.getSessionFile();
    try {
      if (sessionFile === undefined || !isSessionFilePath(sessionFile)) {
        throw new Error(`this session is not saved to a file, so ${THAW_COMMAND} could not reopen it`);
      }
      const chain = await loadOrThrow(paths);
      const wake = quotaWakeAt(block.error, await weeklyQuotaReset(ctx), chain.config.retry.quotaPollMinutes, now());
      const quota: QuotaFreeze = {
        cause: block.cause,
        wakeAt: wake.at,
        source: wake.source,
        ...(block.model ? { model: block.model } : {}),
        ...(quotaThawsWithoutReport > 0 ? { thaws: quotaThawsWithoutReport } : {}),
      };
      const input = { sessionId: ctx.sessionManager.getSessionId(), sessionFile, batch, phase, frozenAt: now(), pid: process.pid };
      await writeFreeze(files, paths, { ...freezeRecord(input, chain.state), quota });
      chainActive = false;
      // Giving up the freeze later closes the open items as interrupted: no batch is paused in this process any more.
      leftoverSessionMarker = undefined;
      applyEvent({ type: "freeze" });
      showState(ctx, listeningState);
      const open = openItems(chain.state, batch);
      report(ctx, {
        level: "warning",
        message: `Chain frozen by a quota block (${block.cause}). ${open.length > 0 ? `${open.join(", ")} stay in progress, ` : ""}no attempt is counted. A test call at ${displayTime(wake.at)} (from ${WAKE_SOURCE_TEXT[wake.source]}) thaws this session when it succeeds; ${THAW_COMMAND} thaws it now.`,
      });
      scheduleQuotaWake(ctx, wake.at);
    } catch (error) {
      // As after Escape: the items stay in progress, and writing to the agent continues the batch.
      applyEvent({ type: "stop" });
      showPaused(ctx);
      report(ctx, {
        level: "error",
        message: `Chain paused on a quota block (${block.cause}), but it could not freeze itself: ${errorText(error)}. When the quota is back, write to the agent to continue the batch, or run ${START_COMMAND}.`,
      });
    }
  };

  /**
   * A batch run ended on an unrecoverable error (credentials, billing): the chain stops at once, as after Escape (it
   * keeps its lock and writing to the agent continues the batch). Its items stay in progress with the cause as their
   * reason, so `backlog.md` shows it, and no attempt is counted, also when `/backlog-chain-start` closes them later.
   */
  const stopOnUnrecoverable = async (ctx: ExtensionContext, batch: readonly string[], cause: string) => {
    let open: readonly string[] = batch;
    try {
      const paths = chainPaths(ctx);
      const chain = await loadOrThrow(paths);
      open = openItems(chain.state, batch);
      await persist(paths, chain, markUnrecoverable(chain.state, open, cause, now()));
    } catch (error) {
      report(ctx, { level: "warning", message: `The cause of the stop could not be recorded on the items: ${errorText(error)}` });
    }
    applyEvent({ type: "stop" });
    showPaused(ctx);
    const items = open.length > 0 ? ` ${open.join(", ")} stay in progress and no attempt is counted.` : "";
    report(ctx, {
      level: "error",
      message: `Chain stopped by an unrecoverable error: ${cause}.${items} Fix the account (credentials, billing), then write to the agent to continue the batch, or run ${START_COMMAND}.`,
    });
  };

  /** Whether the executor can be pi-subagents: a configured `direct` never needs the ping. */
  const subagentsDetectedFor = async (configured: Executor) =>
    configured === "direct" ? false : (await detectSubagentsNow()).detected;

  const setupServices = (ctx: ExtensionContext): SetupServices => ({
    git: gitIn(ctx.cwd),
    installedTools,
    // pi-subagents reports no agent list over its RPC: the agents come from the folders it reads, next to its builtins.
    discoverAgents: async () =>
      (await detectSubagentsNow()).detected
        ? discoverAgents(files, { userDir: join(getAgentDir(), "agents"), projectDir: join(ctx.cwd, CONFIG_DIR_NAME, "agents") })
        : [],
  });

  const excludedPaths = (chain: LoadedChain, paths: ChainPaths) => chainOwnedPaths(chain.config, paths.configDir);

  /**
   * Runs the tests and the final reviewer for an item reported as implemented, then commits it or saves its changes
   * on a failed branch (see `verifyItem`). Test outputs, reviewer prompts and answers go to the verification folder.
   */
  const verifyReport = async (
    ctx: ExtensionContext,
    paths: ChainPaths,
    chain: LoadedChain,
    params: ChainReport,
    attempt: number,
    signal: AbortSignal | undefined,
  ) => {
    const { config } = chain;
    // Found when this batch session started; a session reopened without it asks again.
    const detected = config.executor === "direct" ? false : (batchSubagents ??= await detectSubagentsNow()).detected;
    const executor = resolveExecutor(config.executor, detected);
    const policy = reviewPolicy(config.review, executor.ok ? executor.adapter.name : "direct");
    if (policy.warning) report(ctx, { level: "warning", message: policy.warning });
    const verificationFile = (name: string) => join(paths.root, verificationDir(paths), `${params.item}-${attempt}-${name}`);
    const spec = (await readSpecTexts(files, paths, config.specsDir, [params.item])).get(params.item);
    const notes = (await readNotes(files, paths, [params.item])).get(params.item);

    const runTests = async (): Promise<TestRun> => {
      const { command, args } = testCommandArgs(config.testCommand);
      const result = await pi.exec(command, args, { cwd: ctx.cwd, signal, timeout: TEST_TIMEOUT_MS });
      const output = [result.stdout, result.stderr].filter((text) => text.trim() !== "").join("\n");
      await writeAtomic(files, verificationFile("tests.log"), output);
      return { command: config.testCommand, code: result.code, killed: result.killed, output };
    };

    let review: ((diff: string, test: TestRun) => Promise<Verdict>) | undefined;
    if (policy.enabled) {
      const templatePath = join(TEMPLATES_DIR, "review.md");
      const template = await files.readText(templatePath);
      if (template === null) throw new Error(`review template not found: ${templatePath}`);
      review = async (diff, test) => {
        // pi.exec has no stdin and a single argument is limited in size: the prompt travels as an `@file` attachment.
        const promptFile = verificationFile("review.md");
        const prompt = reviewerPrompt(template, { id: params.item, spec: spec ?? "(spec file not found)", notes, diff, test });
        await writeAtomic(files, promptFile, prompt);
        const run = await pi.exec("pi", reviewerArgs(config.review, promptFile), {
          cwd: ctx.cwd,
          signal,
          timeout: REVIEW_TIMEOUT_MS,
        });
        const events = parseReviewerEvents(run.stdout);
        // Counted in this session's cost, which the chain's cost cap reads (see `recordSessionCost`).
        for (const entry of events.usages) {
          pi.appendUsage({ kind: "chain-reviewer", provider: entry.provider, model: entry.model, usage: entry.usage as UsageRecord["usage"], note: params.item });
        }
        const answer = run.stderr.trim() === "" ? events.answer : `${events.answer}\n\n--- stderr ---\n${run.stderr}`;
        await writeAtomic(files, verificationFile("review-answer.md"), answer);
        const blocked = reviewerBlock(run, now());
        if (blocked) throw new ReviewerBlocked(blocked, config.review.model);
        return reviewerVerdict(run);
      };
    }

    return verifyItem(
      { id: params.item, summary: params.summary, attempt },
      {
        git: gitIn(ctx.cwd),
        excluded: excludedPaths(chain, paths),
        runTests,
        ...(review ? { review } : {}),
        aborted: () => signal?.aborted ?? false,
      },
    );
  };

  /**
   * Saves the changes left in the tree by failed attempts, then cleans it. The items share one tree, so the changes
   * are saved once, under the first item's id and attempt, and every item records that branch.
   */
  const saveFailedChanges = async (
    ctx: ExtensionContext,
    paths: ChainPaths,
    chain: LoadedChain,
    state: ChainState,
    ids: readonly string[],
  ): Promise<{ readonly state: ChainState; readonly saved: SaveResult }> => {
    const [first] = ids;
    if (first === undefined) return { state, saved: { kind: "clean" } };
    const attempt = state.items[first]?.attempts ?? 1;
    const saved = await saveAndClean(gitIn(ctx.cwd), excludedPaths(chain, paths), first, attempt);
    return { state: saved.kind === "saved" ? withFailedBranch(state, ids, saved.branch) : state, saved };
  };

  const registerChainReport = (batchItems: readonly string[]) =>
    pi.registerTool({
      name: "chain_report",
      label: "Chain report",
      description:
        "Report the outcome of one item of the current chain batch. Call it exactly once per batch item, with every field filled.",
      promptSnippet: "Report the outcome of a chain batch item",
      promptGuidelines: [
        "Call chain_report exactly once for each item of the chain batch, when the item is finished or cannot go on.",
      ],
      parameters: ChainReportParams,
      executionMode: "sequential",
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        // First, before any git or state work: after a stop, or while the chain is frozen, nothing may be staged,
        // verified, written or committed.
        const paths = chainPaths(ctx);
        const frozen = (await readFreezeFile(paths)).kind !== "absent";
        const gate = reportGate({ live: leftoverSessionMarker !== undefined, chainActive, stopReason, frozen });
        if (!gate.ok) throw new Error(gate.error);
        const member = validateBatchMember(batchItems, params.item);
        if (!member.ok) throw new Error(member.error);
        const chain = await loadOrThrow(paths);
        const manualCheck = chain.items.find((item) => item.id === params.item)?.manualCheck ?? false;
        // Validates the report and numbers the attempt; nothing is written until verification ends, so the item
        // stays in_progress meanwhile and a crash leaves it to the leftover handling.
        const preview = applyReport(chain.state, params, manualCheck, now());
        if (!preview.ok) throw new Error(preview.error);
        const attempt = preview.state.items[params.item]?.attempts ?? 1;

        let verification: ReportVerification | undefined;
        let saved: SaveResult = { kind: "clean" };
        try {
          if (VERIFIED_STATUSES.has(params.status)) {
            verifyingItem = params.item;
            const result = await verifyReport(ctx, paths, chain, params, attempt, signal).finally(() => {
              verifyingItem = undefined;
            });
            if (result.kind === "aborted") {
              throw new AbortedReport(
                `verification of ${params.item} was aborted: nothing recorded, the working tree is left as it is`,
              );
            }
            verification = result;
          } else {
            saved = (await saveFailedChanges(ctx, paths, chain, preview.state, [params.item])).saved;
          }
        } catch (error) {
          if (error instanceof AbortedReport) throw error;
          if (error instanceof ReviewerBlocked) {
            // The run ends here and agent_settled freezes the chain (quota) or stops it (credentials, billing).
            blockedReview = { cause: error.block.cause, error: error.block.error, ...(error.model ? { model: error.model } : {}) };
            ctx.abort();
            throw new Error(
              `${params.item} was not verified: ${error.message}. Nothing was recorded and the working tree is left as it is: end your turn now, the chain resumes this item when the account works again.`,
            );
          }
          stopChain(ctx, `${params.item} could not be verified or saved: ${errorText(error)}`);
          throw new Error(`${errorText(error)}. ${END_TURN}`);
        }

        // Verification can take minutes: record on the state as it is now.
        const committed = verification?.kind === "passed" ? verification.commit : undefined;
        // A committed item whose outcome misses the state would stay in_progress and be closed later as a failed
        // attempt: the chain stops and names the commit.
        const unrecorded = (commit: string, error: unknown) => {
          const reason = errorText(error);
          stopChain(ctx, unrecordedCommitMessage(params.item, commit, stateFileName(paths), reason));
          return new Error(`${params.item} is committed as ${commit} but could not be recorded: ${reason}. ${END_TURN}`);
        };
        const computeOutcome = async () => {
          const fresh = await loadOrThrow(paths);
          const outcome = verification
            ? applyVerification(fresh.state, params, manualCheck, verification, now())
            : applyReport(fresh.state, params, manualCheck, now());
          if (!outcome.ok) throw new Error(outcome.error);
          const branched = saved.kind === "saved" ? withFailedBranch(outcome.state, [params.item], saved.branch) : outcome.state;
          const state = scheduleRetries(branched, [params.item], fresh.config.retry, now());
          return { fresh, recorded: outcome.recorded, state };
        };
        const { fresh, recorded, state } = await computeOutcome().catch((error: unknown) => {
          throw committed === undefined ? error : unrecorded(committed, error);
        });
        if (committed === undefined) await persist(paths, fresh, state);
        else {
          // Computed once, only the writes are retried: a retry after the state is written must not judge the report again.
          const written = await writeCommittedOutcome(
            {
              saveState: () => saveState(files, paths, state),
              regenerateBacklog: () => regenerateBacklog(files, paths, { ...fresh, state }, now()),
            },
            sleep,
          );
          if (written.kind === "state_failed") throw unrecorded(committed, written.error);
          if (written.kind === "backlog_failed") {
            const message = `${params.item} is recorded, but ${fresh.config.backlog} could not be regenerated (${errorText(written.error)}): it is regenerated at the next session start`;
            report(ctx, { level: "warning", message });
          }
        }

        // Recorded first: the item stays accepted. Files still changed now were written after staging (by the tests
        // or the reviewer) and would end up in the next item's commit.
        let stopped: string | undefined;
        if (committed !== undefined) {
          try {
            const left = await changedFiles(gitIn(ctx.cwd), excludedPaths(chain, paths));
            if (left.length > 0) stopped = changedAfterCommitMessage(params.item, committed, left);
          } catch (error) {
            stopped = `${params.item} is committed as ${committed}, but the working tree could not be checked after the commit: ${errorText(error)}`;
          }
          if (stopped) stopChain(ctx, stopped);
        }

        // A report shows the account works for this batch: a later quota block may freeze it again.
        quotaThawsWithoutReport = 0;
        const remaining = batchItems.filter((id) => state.items[id]?.status === "in_progress");
        const next = stopped
          ? `${stopped}. ${END_TURN}`
          : remaining.length > 0
            ? `Still to report: ${remaining.join(", ")}.`
            : "Every batch item is reported.";
        const savedBranch = saved.kind === "saved" ? saved.branch : undefined;
        const text = reportResultText(params, recorded, verification, savedBranch);
        return {
          content: [{ type: "text", text: `${text} ${next}` }],
          details: { item: params.item, recorded, remaining },
        };
      },
    });

  /**
   * The allow list of this analysis session: the base tools and the project's `analysisExtraTools`. An untrusted
   * project or settings that cannot be read add no extra tool: the list never gets wider for a failure.
   */
  const analystPolicy = async (ctx: ExtensionContext): Promise<AnalystToolPolicy> => {
    let extra: readonly string[] = [];
    if (ctx.isProjectTrusted()) {
      try {
        extra = (await analystConfig(chainPaths(ctx))).analysisExtraTools;
      } catch {
        // Not initialized or invalid: the tools that write say so when they run.
      }
    }
    return analystToolPolicy(installedTools(), extra);
  };

  /**
   * Makes the allowed tools, and only them, the active ones. Run at session start, before every run and after
   * `tool_search` and `web_enable`, since another extension may register or turn tools on later; the `tool_call` guard
   * blocks the others anyway. Returns the policy it applied.
   */
  const restrictAnalystTools = async (ctx: ExtensionContext): Promise<AnalystToolPolicy> => {
    const policy = await analystPolicy(ctx);
    const wanted = analystActiveTools(installedTools(), policy);
    if (!sameToolSet(pi.getActiveTools(), wanted)) pi.setActiveTools(wanted);
    const left = pi.getActiveTools().filter((name) => !policy.allowed.has(name));
    if (left.length > 0) {
      report(ctx, { level: "warning", message: `Analysis session: ${left.join(", ")} could not be turned off; their calls are still blocked` });
    }
    return policy;
  };

  /** Promotes the draft now when no chain holds the lock, or queues it for the running chain. */
  const promoteOrQueue = async (ctx: ExtensionContext, paths: ChainPaths, config: ChainConfig, id: string) => {
    const lock = await acquireLock(files, lockPath(paths), process.pid, now(), isProcessAlive);
    if (lock.kind === "held" && lock.holder.pid !== process.pid) {
      const queued = await queuePromotion(files, paths, config, id, now(), writeGuardEnv());
      return queued.ok ? { kind: "queued" as const, pid: lock.holder.pid } : { kind: "refused" as const, error: queued.error };
    }
    try {
      return { kind: "promoted" as const, result: await promoteNow(files, gitIn(ctx.cwd), paths, config, id, writeGuardEnv()) };
    } finally {
      // Held by this process already (taken by an earlier chain step here, no chain running now): left as it was.
      if (lock.kind === "acquired") await releaseChainLock(paths);
    }
  };

  const toolText = (text: string, details: Record<string, unknown>) => ({ content: [{ type: "text" as const, text }], details });

  /** The tools of analysis sessions: write specs and drafts, promote a draft. Registered only in analysis sessions. */
  const registerAnalystTools = () => {
    pi.registerTool({
      name: "chain_add_item",
      label: "Add chain item",
      description:
        "Create a new backlog spec: a draft in the staging folder, or an item in the specs folder. The frontmatter is validated and the file written atomically; an existing id is refused.",
      promptSnippet: "Create a new backlog spec or draft",
      promptGuidelines: [
        "Use chain_add_item to create specs: write new items as drafts (folder staging) unless the operator asks for the specs folder.",
      ],
      parameters: AnalystItemParams,
      executionMode: "sequential",
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const paths = chainPaths(ctx);
        const config = await analystConfig(paths);
        const result = await underAnalystLock(paths, () => addItem(files, paths.root, config, params, writeGuardEnv()));
        if (!result.ok) throw new Error(result.error);
        return toolText(`${params.id} written to ${result.value}.`, { id: params.id, file: result.value });
      },
    });

    pi.registerTool({
      name: "chain_update_item",
      label: "Update chain item",
      description:
        "Replace the whole text of an existing backlog spec or draft. The frontmatter is validated and the file written atomically. The spec of an item the chain has in progress cannot change.",
      promptSnippet: "Change an existing backlog spec or draft",
      promptGuidelines: ["Use chain_update_item to change a spec or draft, passing the whole new file text."],
      parameters: AnalystItemParams,
      executionMode: "sequential",
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const paths = chainPaths(ctx);
        const config = await analystConfig(paths);
        let state = EMPTY_STATE;
        if (params.folder === "specs") {
          const loaded = await loadState(files, paths);
          if (!loaded.ok) throw new Error(`invalid ${stateFileName(paths)}: ${loaded.errors.join("; ")}`);
          state = loaded.state;
        }
        const result = await underAnalystLock(paths, () => updateItem(files, paths.root, config, state, params, writeGuardEnv()));
        if (!result.ok) throw new Error(result.error);
        return toolText(`${result.value} updated.`, { id: params.id, file: result.value });
      },
    });

    pi.registerTool({
      name: "chain_promote_item",
      label: "Promote chain draft",
      description:
        "Promote a draft from the staging folder to the specs folder, after the operator approves it in the session. The spec is committed alone; while the chain runs, the promotion is queued and applied between two batches.",
      promptSnippet: "Promote a reviewed draft to a backlog item",
      promptGuidelines: ["Call chain_promote_item only after the operator has reviewed the draft; it asks the operator to confirm."],
      parameters: PromoteItemParams,
      executionMode: "sequential",
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const { id } = params;
        const paths = chainPaths(ctx);
        const config = await analystConfig(paths);
        const refusal = await promotionFilesRefusal(paths.root, config, id, writeGuardEnv());
        if (refusal !== null) throw new Error(refusal);
        const checked = await checkPromotion(files, paths.root, config, id);
        if (!checked.ok) throw new Error(checked.error);
        if (!ctx.hasUI) throw new Error(`${id} not promoted: the operator must approve the promotion in the interactive session`);
        const draftName = analystFileName(config, "staging", id);
        const specName = analystFileName(config, "specs", id);
        const approved = await ctx.ui.confirm(
          `Promote ${id} to ${config.specsDir}?`,
          `${draftName} becomes ${specName}, committed alone as "${promoteCommitMessage(id)}" unless git ignores it. The chain can pick it up from its next batch.`,
          signal ? { signal } : undefined,
        );
        if (!approved) return toolText(`The operator did not approve: ${id} was not promoted.`, { id, promoted: false });
        const done = await underAnalystLock(paths, () => promoteOrQueue(ctx, paths, config, id));
        if (done.kind === "refused") throw new Error(done.error);
        if (done.kind === "queued") {
          return toolText(
            `${id} is queued: the chain (PID ${done.pid}) is running and promotes it between two batches, before its next batch. The draft stays in ${draftName} until then; the outcome shows in the chain's terminal.`,
            { id, promoted: false, queued: true },
          );
        }
        if (!done.result.ok) throw new Error(done.result.error);
        const promoted = done.result.value;
        return toolText(`${promotedText(config, id, promoted)}.`, {
          id,
          promoted: true,
          ...(promoted.kind === "committed" ? { commit: promoted.commit } : { committed: false }),
        });
      },
    });
  };

  /**
   * Session start of an analysis session, also after /reload: the restrictions come first and apply even in an
   * untrusted project; the tools need the project's settings.
   */
  const startAnalysisSession = async (ctx: ExtensionContext) => {
    showAnalysis(ctx);
    await restrictAnalystTools(ctx);
    if (!ctx.isProjectTrusted()) {
      report(ctx, { level: "warning", message: "Analysis session: the project is not trusted, so the analysis tools are off and no file can be written" });
      return;
    }
    try {
      await analystConfig(chainPaths(ctx));
    } catch (error) {
      report(ctx, { level: "warning", message: `Analysis session: ${errorText(error)}; writes are blocked until it is fixed` });
    }
    registerAnalystTools();
    const policy = await restrictAnalystTools(ctx);
    for (const warning of policyWarnings(policy)) report(ctx, { level: "warning", message: `Analysis session: ${warning}` });
  };

  /** Closes the items an earlier batch left `in_progress` and saves their changes; returns the updated chain. */
  const closeLeftoverItems = async (ctx: ExtensionContext, paths: ChainPaths, chain: LoadedChain) => {
    const closing = closeLeftovers(chain.state, leftoverSessionMarker, now());
    if (closing.closed.length === 0) return chain;
    const ids = closing.closed.map((entry) => entry.id);
    const closed = scheduleRetries(closing.state, ids, chain.config.retry, now());
    // Saved before the state is written: if saving fails the items stay in_progress and the next start tries again.
    const { state, saved } = await saveFailedChanges(ctx, paths, chain, closed, ids);
    for (const reason of new Set(closing.closed.map((entry) => entry.reason))) {
      const reasonIds = closing.closed.filter((entry) => entry.reason === reason).map((entry) => entry.id);
      const message = `${reasonIds.join(", ")} closed as failed attempt(s): ${reason}${savedNote(saved)}. ${retrySummary(state, reasonIds)}.`;
      report(ctx, { level: "warning", message });
    }
    return persist(paths, chain, state);
  };

  /**
   * Applies the spec promotions that analysis sessions queued while the chain held the lock: between two batches,
   * before the clean-tree check. A refused or failed one is reported and never stops the chain. Returns the chain
   * with its specs reloaded when a spec was added.
   */
  const applyQueuedPromotions = async (ctx: ExtensionContext, paths: ChainPaths, chain: LoadedChain) => {
    let outcomes: Awaited<ReturnType<typeof drainPromotionQueue>>;
    try {
      outcomes = await drainPromotionQueue(files, gitIn(ctx.cwd), paths, chain.config, lockOwner, writeGuardEnv());
    } catch (error) {
      report(ctx, { level: "warning", message: `Queued spec promotions not applied: ${errorText(error)}` });
      return chain;
    }
    for (const outcome of outcomes) {
      if (outcome.ok) {
        report(ctx, { level: "info", message: promotedText(chain.config, outcome.id, outcome.promoted) });
      } else report(ctx, { level: "warning", message: `${outcome.id} not promoted: ${outcome.error}` });
    }
    if (!outcomes.some((outcome) => outcome.ok)) return chain;
    return { ...chain, ...(await loadSpecs(files, join(paths.root, chain.config.specsDir))) };
  };

  /** Everything a chain step does before the switch. Returns plain data only: a batch, an empty queue, or undefined when the chain stops. */
  const prepareNextBatch = async (ctx: ExtensionCommandContext) => {
    const paths = chainPaths(ctx);
    let chain = await loadOrThrow(paths);
    await checkRepository(gitIn(ctx.cwd));
    chain = await closeLeftoverItems(ctx, paths, chain);
    chain = await applyQueuedPromotions(ctx, paths, chain);

    // An empty queue needs no clean tree: a listening chain must survive the operator's uncommitted work.
    const statuses = computeStatuses(chain.items, chain.invalid, chain.state, now());
    const batch = selectBatch(chain.items, statuses, chain.config.pointBudget);
    if (batch.length === 0) {
      return { kind: "empty" as const, message: emptyQueueMessage(chain), listen: listenerConfig(paths, chain) };
    }

    // Checked only when there is work to start, so a chain that only listens is never paused by them.
    const cap = capReached(await updateRunRecord(files, paths, now()), chain.config, now());
    if (cap) return { kind: "cap" as const, message: cap.message };

    // After the leftovers are saved and cleaned: any change still there is not the chain's (a session that edited
    // files after its last report, or the operator's own work) and would end up in the next item's commit.
    await ensureCleanTree(gitIn(ctx.cwd), excludedPaths(chain, paths));

    const executor = resolveExecutor(chain.config.executor, await subagentsDetectedFor(chain.config.executor));
    if (!executor.ok) {
      stopChain(ctx, executor.error);
      return undefined;
    }

    const ids = batch.map((item) => item.id);
    const templatePath = join(TEMPLATES_DIR, executor.adapter.templatePath(batchMode(batch)));
    const template = await files.readText(templatePath);
    if (template === null) throw new Error(`kickoff template not found: ${templatePath}`);
    const kickoff = executor.adapter.kickoff({
      batch,
      specs: await readSpecTexts(files, paths, chain.config.specsDir, ids),
      specsDir: chain.config.specsDir,
      testCommand: chain.config.testCommand,
      agents: chain.config.agents,
      template,
      previous: new Map(ids.flatMap((id) => (chain.state.items[id] ? [[id, chain.state.items[id]] as const] : []))),
      notes: await readNotes(files, paths, ids),
    });

    const previous = chain.state;
    await persist(paths, chain, startBatch(previous, ids, now()));
    return { kind: "batch" as const, paths, ids, previous, kickoff, sessionName: `Chain: ${ids.join(", ")}` };
  };

  /**
   * No ready items: the chain listens. A chain session (marked) waits where it is; from an ordinary session the chain
   * opens its own listening session, so the operator's session stays untouched and the watcher lives in a marked one.
   */
  const startListening = async (
    ctx: ExtensionCommandContext,
    empty: { message: string; listen: ListenerConfig },
    wasListening: boolean,
  ) => {
    applyEvent({ type: "empty" });
    // A wake-up or a poll that finds nothing leaves a listening chain as it was: no message, no new watcher.
    if (!wasListening) report(ctx, { level: "info", message: empty.message });
    if (isChainSession()) {
      chainActive = false;
      showListening(ctx);
      if (!wasListening || !listener) startListener(ctx, empty.listen);
      // A wake-up that found nothing may have new retry times to wait for (a retry that was taken, or failed again).
      else listener.scheduler.wakeAfter(retryWakeDelay(empty.listen));
      return;
    }
    const result = await ctx.newSession({
      setup: async (sessionManager) => {
        sessionManager.appendSessionInfo("Chain: listening");
        sessionManager.appendCustomEntry(MARKER_TYPE, listeningMarker());
      },
    });
    if (result.cancelled) applyEvent({ type: "stop" });
  };

  /** One chain step: take the lock, close leftovers, select a batch, open its session and send the kickoff. */
  const runChainStep = async (ctx: ExtensionCommandContext) => {
    const paths = chainPaths(ctx);
    const wasListening = listeningState === "listening";
    applyEvent({ type: "select" });
    let next: Awaited<ReturnType<typeof prepareNextBatch>>;
    try {
      const holder = await takeChainLock(ctx, paths);
      if (holder) {
        const message = `another chain process (PID ${holder.pid}, for ${holder.ageSeconds} s) holds the lock`;
        // A listening chain stays listening: the next wake-up or poll tries again.
        if (wasListening) {
          applyEvent({ type: "empty" });
          report(ctx, { level: "warning", message: `Chain not started: ${message}; still listening` });
        } else {
          pauseChain(ctx);
          report(ctx, { level: "warning", message: `Chain not started: ${message}` });
        }
        return;
      }
      next = await prepareNextBatch(ctx);
    } catch (error) {
      // A listening chain stays listening: the next wake-up or poll tries again.
      if (wasListening) {
        applyEvent({ type: "empty" });
        await releaseChainLock(paths);
        report(ctx, { level: "warning", message: `Chain step failed: ${errorText(error)}; still listening` });
      } else stopChain(ctx, errorText(error));
      return;
    }
    if (!next) return;
    if (next.kind === "cap") {
      pauseChain(ctx);
      report(ctx, {
        level: "warning",
        message: `Chain paused: ${next.message}. Run ${START_COMMAND} to start it again: the caps count from that start.`,
      });
      return;
    }
    if (next.kind === "empty") {
      await releaseChainLock(paths);
      // A stop typed while the step ran: the chain pauses instead of listening.
      let stop: Awaited<ReturnType<typeof readStopFlag>>;
      try {
        stop = await readStopFlag(files, paths);
      } catch (error) {
        stop = { kind: "invalid", errors: [errorText(error)] };
      }
      if (emptyQueueOutcome(stop) === "pause") {
        pauseChain(ctx);
        report(ctx, {
          level: "info",
          message: `Chain stopped with ${STOP_COMMAND}: no item is ready and the chain no longer listens. Run ${START_COMMAND} to start it again.`,
        });
        return;
      }
      await startListening(ctx, next, wasListening);
      return;
    }

    // Plain data only from here on: after the switch the old ctx and pi are stale.
    const { kickoff, sessionName, ids } = next;
    applyEvent({ type: "found" });
    const result = await ctx.newSession({
      setup: async (sessionManager) => {
        sessionManager.appendSessionInfo(sessionName);
        sessionManager.appendCustomEntry(MARKER_TYPE, batchMarker(ids));
      },
      withSession: async (fresh) => {
        try {
          await fresh.sendUserMessage(kickoff);
        } catch (error) {
          await closeUnsentBatch(fresh, ids, errorText(error));
        }
      },
    });
    if (!result.cancelled) return;

    // No switch happened, so this ctx is still the current one. Leftovers closed by this step stay closed.
    pauseChain(ctx);
    try {
      const chain = await loadOrThrow(next.paths);
      await persist(next.paths, chain, revertBatch(chain.state, next.ids, next.previous));
      report(ctx, {
        level: "warning",
        message: `Chain paused: the new session was cancelled; ${next.ids.join(", ")} restored. Run ${START_COMMAND} to resume.`,
      });
    } catch (error) {
      report(ctx, { level: "error", message: `Chain stopped: could not restore ${next.ids.join(", ")}: ${errorText(error)}` });
    }
  };

  /**
   * The freeze file was found gone while this instance is frozen: the operator deleted it to give up the frozen
   * session. The chain is paused and gives the lock back; the next `/backlog-chain-start` closes the items left open.
   */
  const freezeGivenUp = async (ctx: ExtensionContext, paths: ChainPaths) => {
    if (listeningState !== "frozen") return;
    applyEvent({ type: "freeze_removed" });
    await releaseChainLock(paths);
    if (isChainSession()) showState(ctx, listeningState);
  };

  /**
   * The control files checked by every chain step, before the lock and the leftovers (see `stepControl`). A freeze
   * file found gone while this instance is frozen means the operator gave up the frozen session: the chain is paused
   * and the step goes on. Returns true when the step can run.
   */
  const controlAllowsStep = async (ctx: ExtensionCommandContext, command: string, dispatchedByChain: boolean, relaunch: boolean) => {
    const paths = chainPaths(ctx);
    try {
      const freeze = await readFreeze(files, paths);
      const stop = await readStopFlag(files, paths);
      if (freeze.kind === "absent") await freezeGivenUp(ctx, paths);
      const control = stepControl({ command, relaunch, dispatchedByChain, state: listeningState, freezing, freeze, stop }, paths);
      switch (control.kind) {
        case "quota_wait":
          scheduleQuotaWake(ctx, control.quota.wakeAt);
          report(ctx, {
            level: "info",
            message: `The launcher relaunched Pi while the chain is frozen by a quota block (${control.quota.cause}): a test call at ${displayTime(control.quota.wakeAt)} thaws it when it succeeds; ${THAW_COMMAND} thaws it now.`,
          });
          return false;
        case "stop_chain":
          stopChain(ctx, control.message);
          return false;
        case "refuse":
          if (control.pause) pauseChain(ctx);
          report(ctx, { level: "warning", message: control.message });
          return false;
        case "run":
          if (control.removeStopFlag) {
            await removeStopFlag(files, paths);
            report(ctx, { level: "info", message: `Stop flag removed (${stopFileName(paths)}): the chain starts again` });
          }
          return true;
      }
    } catch (error) {
      stopChain(ctx, `the control files could not be read: ${errorText(error)}`);
      return false;
    }
  };

  /**
   * Handler of `/backlog-chain-start` and `/backlog-chain-next`: typed by hand, the two behave the same and start a new
   * chain run (the caps count from then). `/backlog-chain-start --relaunch` comes from the optional launcher: it keeps
   * the stop flag and the run record, and resumes a quota wait.
   */
  const chainCommand = (command: string) => async (args: string, ctx: ExtensionCommandContext) => {
    // The command the chain dispatched has arrived, whether or not the guards below let it run: the next wake-up may
    // dispatch again. Only /backlog-chain-next is ever dispatched; /backlog-chain-start is typed by hand or passed by
    // the launcher as Pi's first message.
    const dispatchedByChain = command === NEXT_COMMAND && nextDispatched;
    nextDispatched = false;
    const relaunch = command === START_COMMAND && args.trim() === RELAUNCH_ARGUMENT;
    // The launcher relaunched Pi to resume by itself: whatever this step decides (go on, wait for a quota, stay
    // stopped), a resume command waiting in the editor is one stray Enter from a new chain run.
    if (relaunch) dropResumeOffer(ctx);
    if (marker?.kind === "analysis") {
      report(ctx, {
        level: "warning",
        message: `${command} refused: this is an analysis session. Run the chain from another terminal: open pi there and type ${START_COMMAND}.`,
      });
      return;
    }
    if (!ctx.isProjectTrusted()) {
      report(ctx, { level: "warning", message: "Chain not started: the project is not trusted, chain files not read" });
      return;
    }
    if (cycleRunning) {
      report(ctx, { level: "warning", message: `${command} ignored: the chain is already opening a session` });
      return;
    }
    // Pi runs extension commands at once, even while the agent streams: refuse instead of closing a running batch.
    if (!ctx.isIdle()) {
      const after = isChainSession() && chainActive ? "the chain goes on by itself when the run settles" : "run it again when the run is over";
      report(ctx, { level: "warning", message: `${command} ignored: a run is still going in this session; ${after}` });
      return;
    }
    // A setup run from the dialog happens here, in this session: the command goes on with the same, still fresh, ctx.
    if (!(await requireInitialized(ctx, setupServices(ctx), dispatchedByChain, () => stopNotInitialized(ctx)))) return;
    // Set before the control files are read: a freeze typed meanwhile is refused instead of racing with the step.
    cycleRunning = true;
    try {
      if (!(await controlAllowsStep(ctx, command, dispatchedByChain, relaunch))) return;
      dropResumeOffer(ctx);
      stopReason = undefined;
      if (!dispatchedByChain && !relaunch) await startRunRecord(ctx);
      await runChainStep(ctx);
    } finally {
      cycleRunning = false;
    }
  };

  /** A start by the operator begins a new chain run: the caps count from now. A failed write is only reported. */
  const startRunRecord = async (ctx: ExtensionContext) => {
    try {
      await writeRunRecord(files, chainPaths(ctx), newRunRecord(now()));
    } catch (error) {
      report(ctx, { level: "warning", message: `The chain caps could not be reset: ${errorText(error)}` });
    }
  };

  pi.registerCommand("backlog-chain-start", {
    description: "Start the backlog chain, or resume it after a pause, a stop or a crash",
    handler: chainCommand(START_COMMAND),
  });

  pi.registerCommand("backlog-chain-next", {
    description: `Internal: opens the next batch session, dispatched by the chain after each batch; typed by hand it works like ${START_COMMAND}`,
    handler: chainCommand(NEXT_COMMAND),
  });

  /** First check of the control commands: a trusted, initialized project. They act on a chain, so no setup is offered. */
  const controlCommandReady = async (ctx: ExtensionCommandContext, command: string) => {
    if (!ctx.isProjectTrusted()) {
      report(ctx, { level: "warning", message: `${command} refused: the project is not trusted, chain files not read` });
      return false;
    }
    try {
      if (await isInitialized(files, chainPaths(ctx))) return true;
      report(ctx, { level: "warning", message: NOT_INITIALIZED_MESSAGE });
    } catch (error) {
      report(ctx, { level: "error", message: `Cannot read ${configFileName(chainPaths(ctx))}: ${errorText(error)}` });
    }
    return false;
  };

  /**
   * `/backlog-chain-freeze`: the freeze file is written first, then the work is aborted, then the file is written again
   * from the state as the work left it (a commit that could not be interrupted may have closed an item). The working
   * tree is left as it is and this process keeps the chain lock.
   */
  const freezeChain = async (ctx: ExtensionCommandContext) => {
    const paths = chainPaths(ctx);
    const sessionFile = ctx.sessionManager.getSessionFile();
    const refusal = freezeRefusal(chainView(), sessionFile);
    if (refusal !== undefined || sessionFile === undefined || marker?.kind !== "batch") {
      report(ctx, { level: "warning", message: `${FREEZE_COMMAND} refused: ${refusal ?? "no chain batch works in this session"}` });
      return;
    }
    const batch = marker.items;
    // Before the first await: from here a run that settles neither closes the batch nor dispatches the next step.
    freezing = true;
    settledDuringFreeze = false;
    lockReleaseDeferred = false;
    try {
      const existing = await readFreeze(files, paths);
      if (existing.kind === "invalid") throw new Error(invalidFreezeMessage(paths, existing.errors));
      if (existing.kind === "present") throw new Error(`the chain is already frozen; run ${THAW_COMMAND} to resume it`);
      const chain = await loadOrThrow(paths);
      const phase: FreezePhase = verifyingItem !== undefined ? "verifying" : ctx.isIdle() ? "paused" : "working";
      const input = { sessionId: ctx.sessionManager.getSessionId(), sessionFile, batch, phase, frozenAt: now(), pid: process.pid };
      await writeFreeze(files, paths, freezeRecord(input, chain.state));
    } catch (error) {
      freezing = false;
      // A stop or pause during the write left the lock to this failure path.
      if (lockReleaseDeferred) await releaseChainLock(paths);
      lockReleaseDeferred = false;
      if (!settledDuringFreeze) {
        report(ctx, { level: "error", message: `Chain not frozen: ${errorText(error)}` });
        return;
      }
      // The run ended meanwhile and left its batch alone: it waits for the operator, as after Escape.
      settledDuringFreeze = false;
      applyEvent({ type: "stop" });
      showState(ctx, listeningState);
      report(ctx, {
        level: "error",
        message: `Chain not frozen: ${errorText(error)}. The run ended meanwhile, so the batch is paused: write to the agent to continue it, or run ${START_COMMAND} to close it and move on.`,
      });
      return;
    }
    // Before the abort: the aborted run settles without closing the batch or dispatching the next one.
    freezing = false;
    settledDuringFreeze = false;
    lockReleaseDeferred = false;
    chainActive = false;
    // Giving up the freeze later (the file deleted by hand) closes the batch's open items as interrupted, not as
    // "closed by start": no batch is paused in this process any more.
    leftoverSessionMarker = undefined;
    applyEvent({ type: "freeze" });
    showState(ctx, listeningState);
    ctx.abort();
    await ctx.waitForIdle();
    try {
      const fresh = await loadOrThrow(paths);
      const current = await readFreeze(files, paths);
      if (current.kind === "present") await writeFreeze(files, paths, withFreshItems(current.value, fresh.state));
      const open = openItems(fresh.state, batch);
      const items = open.length > 0 ? `${open.join(", ")} still in progress` : "every item of the batch was recorded";
      report(ctx, {
        level: "warning",
        message: `Chain frozen (${items}); the working tree is left as it is. Run ${THAW_COMMAND} to resume this session.`,
      });
    } catch (error) {
      report(ctx, {
        level: "warning",
        message: `Chain frozen, but ${freezeFileName(paths)} could not be updated after the work stopped (${errorText(error)}). Run ${THAW_COMMAND} to resume this session.`,
      });
    }
  };

  /**
   * `/backlog-chain-thaw`: reopens the frozen session with `ctx.switchSession`, also when it is the current one. The
   * reopened session takes the chain back (see `session_start`) and `resumeThawedSession` restarts its work.
   */
  const thawChain = async (ctx: ExtensionCommandContext) => {
    const refusal = thawRefusal({
      marker: marker?.kind,
      cycleRunning,
      chainActive,
      state: listeningState,
      thawing,
      idle: ctx.isIdle(),
    });
    if (refusal !== undefined) {
      report(ctx, { level: "warning", message: refusal });
      return;
    }
    // Before the first await: a second thaw typed meanwhile is refused. Every path that does not reach the switch
    // sets it back; `restoreFreeze` does after a switch that failed.
    thawing = true;
    const paths = chainPaths(ctx);
    let record: FreezeRecord;
    try {
      const freeze = await readFreeze(files, paths);
      if (freeze.kind === "absent") {
        thawing = false;
        await freezeGivenUp(ctx, paths);
        report(ctx, { level: "info", message: `Nothing to thaw: the chain is not frozen. ${START_COMMAND} starts it.` });
        return;
      }
      if (freeze.kind === "invalid") throw new Error(invalidFreezeMessage(paths, freeze.errors));
      // The lock first: the frozen session must not be opened in a second Pi process while another one holds it.
      const holder = await liveLockHolder(files, lockPath(paths), isProcessAlive);
      if (holder !== undefined && holder !== process.pid) {
        throw new Error(`another chain process (PID ${holder}) holds the lock; quit that Pi, then run ${THAW_COMMAND} again`);
      }
      if (!(await fileExists(files, freeze.value.sessionFile))) {
        throw new Error(
          `the frozen session file ${freeze.value.sessionFile} is missing. Delete ${freezeFileName(paths)} by hand to give up the frozen session, then run ${START_COMMAND}: its items still in progress are closed as interrupted`,
        );
      }
      record = withThawRequest(freeze.value, process.pid);
      await writeFreeze(files, paths, record);
    } catch (error) {
      thawing = false;
      report(ctx, { level: "error", message: `Chain not thawed: ${errorText(error)}` });
      return;
    }
    // Plain data only from here on: after the switch the old ctx and pi are stale.
    const restoreFreeze = async (message: string) => {
      thawing = false;
      // Only a freeze file still asking for this thaw: a reopened session that took the chain back has removed it.
      try {
        const current = await readFreeze(files, paths);
        if (current.kind === "present" && current.value.thawRequestedBy === process.pid) {
          await writeFreeze(files, paths, withoutThawRequest(current.value));
        }
      } catch {
        // The thaw request left in the file only lets a later /resume in this process count as a thaw.
      }
      try {
        report(ctx, { level: "warning", message });
      } catch {
        // A switch that failed after the old session was closed leaves this ctx stale.
        console.error(`pi-backlog-chain: ${message}`);
      }
    };
    let cancelled: boolean;
    try {
      ({ cancelled } = await ctx.switchSession(record.sessionFile, { withSession: (fresh) => resumeThawedSession(fresh, record) }));
    } catch (error) {
      await restoreFreeze(`Chain not thawed: the frozen session could not be reopened (${errorText(error)}); the chain stays frozen`);
      return;
    }
    if (cancelled) await restoreFreeze("Chain not thawed: the switch to the frozen session was cancelled; the chain stays frozen");
  };

  /**
   * `/backlog-chain-stop`: writes the stop flag when a chain runs in this process (or is frozen), then pauses a
   * listening chain at once; a working batch session finishes first (see `agent_settled`).
   */
  const stopChainCommand = async (ctx: ExtensionCommandContext) => {
    const paths = chainPaths(ctx);
    try {
      const freeze = await readFreeze(files, paths);
      const action = stopAction(chainView(), freeze.kind !== "absent");
      if (action === "not_running") {
        report(ctx, { level: "info", message: `No chain is running in this Pi process: nothing to stop, nothing written` });
        return;
      }
      if ((await readStopFlag(files, paths)).kind === "absent") {
        await writeStopFlag(files, paths, { version: 1, requestedAt: now(), pid: process.pid });
      }
      switch (action) {
        case "pause_now":
          pauseChain(ctx);
          report(ctx, { level: "info", message: `Chain stopped: it no longer listens. Run ${START_COMMAND} to start it again.` });
          return;
        case "after_session":
          report(ctx, {
            level: "info",
            message: `The chain stops after this session: the current batch session finishes, then no new one is started. Run ${START_COMMAND} to start it again.`,
          });
          return;
        case "after_thaw":
          report(ctx, {
            level: "info",
            message: `The chain is frozen: after ${THAW_COMMAND} the thawed session finishes, then no new one is started. Run ${START_COMMAND} to start it again.`,
          });
          return;
      }
    } catch (error) {
      report(ctx, { level: "error", message: `Stop not recorded: ${errorText(error)}` });
    }
  };

  /**
   * `/backlog-chain-note <text>`: saved first in the notes file of every open item of the running or frozen batch,
   * then delivered (see `noteDelivery`): steered into the running agent, queued for the next run of a batch paused
   * with Escape, or kept in the freeze file for the thaw resume message.
   */
  const noteCommand = async (args: string, ctx: ExtensionCommandContext) => {
    const text = args.trim();
    if (text === "") {
      report(ctx, {
        level: "warning",
        message: `Usage: ${NOTE_COMMAND} <text>. The note reaches the running chain session and is saved with its items.`,
      });
      return;
    }
    if (!(await controlCommandReady(ctx, NOTE_COMMAND))) return;
    const paths = chainPaths(ctx);
    try {
      const freeze = await readFreeze(files, paths);
      if (freeze.kind === "invalid") throw new Error(invalidFreezeMessage(paths, freeze.errors));
      const delivery = noteDelivery(chainView(), freeze.kind === "present", ctx.isIdle());
      const batch = freeze.kind === "present" ? freeze.value.items.map((entry) => entry.id) : marker?.kind === "batch" ? marker.items : [];
      if (delivery === undefined || batch.length === 0) {
        throw new Error("no chain batch runs in this session and none is frozen. A note for a future item belongs in its spec.");
      }
      const open = openItems((await loadOrThrow(paths)).state, batch);
      if (open.length === 0) throw new Error("every item of the batch is already reported");
      const at = now();
      for (const id of open) await appendNote(files, paths, id, at, text);
      if (freeze.kind === "present") {
        // Read again just before the write: a thaw in another Pi process may have removed the file meanwhile.
        const current = await readFreeze(files, paths);
        if (current.kind === "invalid") {
          const message = `Note saved for ${open.join(", ")}, but not passed on: ${invalidFreezeMessage(paths, current.errors)}`;
          report(ctx, { level: "warning", message });
          return;
        }
        if (current.kind === "absent") {
          report(ctx, {
            level: "info",
            message: `Note saved for ${open.join(", ")}, but the chain was thawed meanwhile and the note was not passed on: write it to the agent of the thawed session.`,
          });
          return;
        }
        await writeFreeze(files, paths, withFrozenNote(current.value, { at, text }));
        report(ctx, { level: "info", message: `Note saved for ${open.join(", ")}: the chain is frozen, ${THAW_COMMAND} passes it on.` });
        return;
      }
      pi.sendMessage(
        { customType: NOTE_MESSAGE_TYPE, content: noteMessage(open, text), display: true },
        { deliverAs: delivery === "steer" ? "steer" : "nextTurn" },
      );
      const when = delivery === "steer" ? "the agent reads it after its current step" : "the agent reads it when you write to it to continue the batch";
      report(ctx, { level: "info", message: `Note saved for ${open.join(", ")} and sent: ${when}.` });
    } catch (error) {
      report(ctx, { level: "warning", message: `Note not saved: ${errorText(error)}` });
    }
  };

  pi.registerCommand("backlog-chain-note", {
    description: "Pass a note to the running chain session; it is also saved with the batch items",
    handler: noteCommand,
  });

  pi.registerCommand("backlog-chain-freeze", {
    description: `Interrupt the chain's work at once, leaving the working tree as it is; ${THAW_COMMAND} resumes it`,
    handler: async (_args, ctx) => {
      if (await controlCommandReady(ctx, FREEZE_COMMAND)) await freezeChain(ctx);
    },
  });

  pi.registerCommand("backlog-chain-thaw", {
    description: "Reopen the frozen chain session and resume its work",
    handler: async (_args, ctx) => {
      if (await controlCommandReady(ctx, THAW_COMMAND)) await thawChain(ctx);
    },
  });

  pi.registerCommand("backlog-chain-stop", {
    description: `Let the current chain session finish, then start no more; ${START_COMMAND} starts the chain again`,
    handler: async (_args, ctx) => {
      if (await controlCommandReady(ctx, STOP_COMMAND)) await stopChainCommand(ctx);
    },
  });

  pi.registerCommand("backlog-chain-setup", {
    description: "Initialize backlog-chain in this project with guided questions",
    handler: async (_args, ctx) => {
      if (!ctx.isProjectTrusted()) {
        report(ctx, { level: "warning", message: "Setup not run: the project is not trusted, nothing written" });
        return;
      }
      if (!ctx.hasUI) {
        report(ctx, { level: "warning", message: `${SETUP_COMMAND} needs the interactive TUI: nothing written` });
        return;
      }
      await runSetup(ctx, setupServices(ctx));
    },
  });

  pi.registerCommand("backlog-chain-config", {
    description: "Change the backlog-chain settings of this project",
    handler: async (_args, ctx) => {
      if (!ctx.isProjectTrusted()) {
        report(ctx, { level: "warning", message: "Settings not changed: the project is not trusted, nothing read or written" });
        return;
      }
      if (!ctx.hasUI) {
        // The setup check comes first, as for every command; the questions need the TUI.
        const initialized = await isInitialized(files, chainPaths(ctx)).catch(() => true);
        const message = initialized ? `${CONFIG_COMMAND} needs the interactive TUI: nothing written` : NOT_INITIALIZED_MESSAGE;
        report(ctx, { level: "warning", message });
        return;
      }
      await runConfig(ctx, setupServices(ctx));
    },
  });

  pi.registerCommand("backlog-chain-analysis", {
    description: "Open an analysis session: it reads code and writes specs only, alongside the chain",
    handler: async (_args, ctx) => {
      if (!ctx.isProjectTrusted()) {
        report(ctx, { level: "warning", message: "Analysis session not opened: the project is not trusted" });
        return;
      }
      // Leaving this session would stop the chain that runs or listens here, with its lock still held.
      if (cycleRunning || chainActive || listeningState === "listening") {
        report(ctx, {
          level: "warning",
          message: `Analysis session not opened: the chain runs in this session. Open pi in another terminal and type ${ANALYSIS_COMMAND} there.`,
        });
        return;
      }
      if (!ctx.isIdle()) {
        report(ctx, { level: "warning", message: `${ANALYSIS_COMMAND} ignored: a run is still going in this session; run it again when the run is over` });
        return;
      }
      if (!(await requireInitialized(ctx, setupServices(ctx), false, () => {}))) return;
      const result = await ctx.newSession({
        setup: async (sessionManager) => {
          sessionManager.appendSessionInfo("Analysis");
          sessionManager.appendCustomEntry(MARKER_TYPE, analysisMarker());
        },
      });
      if (result.cancelled) report(ctx, { level: "info", message: "Analysis session not opened: the new session was cancelled" });
    },
  });

  /**
   * In the session `/backlog-chain-thaw` of this process reopened: takes the chain lock, removes the freeze file and
   * makes the session live again. False, with the chain still frozen, when another chain process holds the lock or a
   * file cannot be written.
   */
  const takeBackFrozenChain = async (ctx: ExtensionContext, record: FreezeRecord): Promise<boolean> => {
    if (marker?.kind !== "batch") return false;
    const paths = chainPaths(ctx);
    const stayFrozen = async (message: string, level: "warning" | "error") => {
      // Without the thaw request, reopening this session by hand later is not taken for a thaw.
      await writeFreeze(files, paths, withoutThawRequest(record)).catch(() => {});
      report(ctx, { level, message: `Chain not thawed: ${message}; the chain stays frozen` });
      return false;
    };
    try {
      const holder = await takeChainLock(ctx, paths);
      if (holder) {
        return stayFrozen(
          `another chain process (PID ${holder.pid}) holds the lock. Quit that Pi, then run ${THAW_COMMAND} again`,
          "warning",
        );
      }
      await removeFreeze(files, paths);
    } catch (error) {
      return stayFrozen(errorText(error), "error");
    }
    leftoverSessionMarker = marker;
    chainActive = true;
    quotaThawsWithoutReport = record.quota ? (record.quota.thaws ?? 0) + 1 : 0;
    listeningState = "frozen";
    applyEvent({ type: "thaw" });
    showState(ctx, listeningState);
    report(ctx, { level: "info", message: "Chain thawed: the frozen session goes on with its batch" });
    return true;
  };

  const clearResumeOffer = () => {
    if (resumeOfferTimer !== undefined) clearTimeout(resumeOfferTimer);
    resumeOfferTimer = undefined;
    pendingResumeOffer = undefined;
  };

  /**
   * A chain step resumes the chain by itself: the startup notice is no longer wanted, and a command it already put in
   * the editor is taken out while the editor still holds just that, so Enter cannot start a new chain run (caps reset,
   * stop flag removed) by mistake. Text the operator typed is left alone.
   */
  const dropResumeOffer = (ctx: ExtensionContext) => {
    clearResumeOffer();
    const command = prefilledCommand;
    prefilledCommand = undefined;
    if (command === undefined || !ctx.hasUI) return;
    if (ctx.ui.getEditorText().trim() === command) ctx.ui.setEditorText("");
  };

  /** Sends the pending startup notice in `delayMs`, replacing an earlier timer. Text the operator typed is left alone. */
  const scheduleResumeOffer = (delayMs: number) => {
    const pending = pendingResumeOffer;
    if (!pending) return;
    if (resumeOfferTimer !== undefined) clearTimeout(resumeOfferTimer);
    resumeOfferTimer = setTimeout(() => {
      resumeOfferTimer = undefined;
      pendingResumeOffer = undefined;
      const { ctx, offer } = pending;
      try {
        ctx.ui.notify(offer.message, offer.level);
        if (offer.command !== undefined && ctx.ui.getEditorText().trim() === "") {
          ctx.ui.setEditorText(offer.command);
          prefilledCommand = offer.command;
        }
      } catch {
        // The session was replaced meanwhile and its ctx is stale: the notice is no longer wanted.
      }
    }, delayMs);
  };

  /**
   * At Pi's startup: warns about a frozen chain, or one interrupted by a previous Pi process, and pre-fills the
   * command that resumes it (`/backlog-chain-thaw` for a frozen one). Never starts it. The notice is sent once Pi has
   * drawn the session's messages, so it sits just above the editor (see `RESUME_OFFER_DELAY_MS`).
   */
  const offerResume = (ctx: ExtensionContext, state: ChainState, freeze: ControlFile<FreezeRecord>) => {
    const offer = resumeOffer(state, freeze, chainPaths(ctx));
    if (!offer) return;
    clearResumeOffer();
    pendingResumeOffer = { ctx, offer };
    scheduleResumeOffer(RESUME_OFFER_FALLBACK_MS);
  };

  /** `offerResume` for an ordinary session, which loads the chain read-only and stays quiet about any problem. */
  const offerResumeInOrdinarySession = async (ctx: ExtensionContext) => {
    let state: ChainState;
    try {
      const loaded = await loadChain(files, chainPaths(ctx));
      // Unmarked sessions stay quiet: chain files with problems are reported only when the chain runs.
      if (loaded.kind !== "ok") return;
      state = loaded.chain.state;
    } catch {
      return;
    }
    offerResume(ctx, state, await readFreezeFile(chainPaths(ctx)));
  };

  pi.on("session_start", async (event, ctx) => {
    marker = readMarker(ctx.sessionManager.getEntries());
    batchSubagents = undefined;
    batchWatchdogMinutes = undefined;
    hungRun = undefined;
    lastRunError = undefined;
    lastErrorResponse = undefined;
    blockedReview = undefined;
    quotaThawsWithoutReport = 0;
    const live = isLiveBatchSession(event.reason);
    leftoverSessionMarker = live ? marker : undefined;
    chainActive = false;
    const offersResume = event.reason === "startup" && ctx.hasUI;
    if (!marker) {
      // An ordinary session is left alone; only Pi's startup offers to resume an interrupted chain.
      if (offersResume && ctx.isProjectTrusted()) await offerResumeInOrdinarySession(ctx);
      return;
    }
    applyTitle(ctx, marker);
    if (marker.kind === "analysis") {
      await startAnalysisSession(ctx);
      return;
    }
    if (!ctx.isProjectTrusted()) {
      report(ctx, { level: "warning", message: "Chain not started: the project is not trusted, chain files not read" });
      return;
    }
    const { chain, notices } = await prepareChain(files, chainPaths(ctx), now());
    for (const notice of notices) report(ctx, notice);
    if (!chain) return;
    const freeze = await readFreezeFile(chainPaths(ctx));
    if (marker.kind === "listening") {
      // The chain has just opened this session (or the operator reloaded it): it waits for changes in the specs. One
      // reopened at startup, with /resume or with /fork stays paused until /backlog-chain-start.
      if (live) {
        listeningState = "listening";
        showListening(ctx);
        startListener(ctx, listenerConfig(chainPaths(ctx), chain));
      } else showPaused(ctx);
      if (offersResume) offerResume(ctx, chain.state, freeze);
      return;
    }
    registerChainReport(marker.items);
    batchWatchdogMinutes = chain.config.watchdogMinutes;
    // The executor of the batch: a configured `direct` never needs the ping. A forced pi-subagents that is missing
    // here was already refused before the session opened, so this only reports a session reopened without it.
    if (chain.config.executor !== "direct") {
      batchSubagents = await detectSubagentsNow();
      const executor = resolveExecutor(chain.config.executor, batchSubagents.detected);
      if (!executor.ok) report(ctx, { level: "error", message: executor.error });
    }
    if (freeze.kind === "invalid") {
      report(ctx, { level: "error", message: `Chain stopped: ${invalidFreezeMessage(chainPaths(ctx), freeze.errors)}` });
      showPaused(ctx);
      return;
    }
    // The frozen session stays frozen however it is reopened (`pi -c`, /resume, /reload), unless the thaw of this
    // process reopened it and it can take the chain back.
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (freeze.kind === "present" && isFrozenSession(freeze.value, sessionFile)) {
      const thawed = event.reason === "resume" && isThawOf(freeze.value, sessionFile, process.pid);
      if (thawed && (await takeBackFrozenChain(ctx, freeze.value))) return;
      // Not live: if the operator gives up the freeze (deletes the file), start closes its items as interrupted.
      leftoverSessionMarker = undefined;
      listeningState = "frozen";
      showState(ctx, listeningState);
      // A quota freeze keeps its test call: after a thaw that failed here, one poll period from now (so a thaw that
      // keeps failing does not loop); reopened in the process that froze it (/reload, /resume), at its planned time.
      const quota = freeze.value.quota;
      if (quota && thawed) scheduleQuotaWake(ctx, minutesFromNow(chain.config.retry.quotaPollMinutes));
      else if (quota && freeze.value.pid === process.pid) scheduleQuotaWake(ctx, quota.wakeAt);
      if (offersResume) offerResume(ctx, chain.state, freeze);
      return;
    }
    // A live batch session goes on with the chain; one reopened (`pi -c`, /resume, /fork) keeps its tool and grey
    // status but stays out of the chain until /backlog-chain-start.
    chainActive = live;
    // Only a session the chain has just opened is running: any other one waits for the operator, and in a reloaded
    // one agent_start turns the status green on the next run.
    if (event.reason === "new") {
      listeningState = "running";
      showRunning(ctx);
    } else showPaused(ctx);
    if (offersResume) offerResume(ctx, chain.state, freeze);
  });

  // Delivered right after every `session_start` handler returned: Pi draws the session's messages a moment later.
  pi.on("resources_discover", async () => {
    scheduleResumeOffer(RESUME_OFFER_DELAY_MS);
  });

  pi.on("session_shutdown", async (event, ctx) => {
    sessionGeneration++;
    stopListener();
    clearResumeOffer();
    clearQuotaWake();
    if (runWatchdog) await unwatchRun(chainPaths(ctx));
    if (!ctx.isProjectTrusted()) return;
    // A new session is the chain's own next batch (or the operator leaving): the lock stays with this process, which
    // takes it again at the next step. A frozen chain keeps it until Pi quits, also across the switch of its thaw and
    // while the freeze file names this process (it may have moved to another session and leave that one). Any other
    // end of the session gives it back.
    const freeze = event.reason === "new" || event.reason === "quit" ? ({ kind: "absent" } as const) : await readFreezeFile(chainPaths(ctx));
    const keepsLock = shutdownKeepsLock({ reason: event.reason, state: listeningState, thawing, freeze, pid: process.pid });
    if (!keepsLock) await releaseChainLock(chainPaths(ctx));
  });

  pi.on("agent_start", async (_event, ctx) => {
    // In a live batch session the operator continues a paused batch by writing to the agent.
    if (marker && chainActive) {
      applyEvent({ type: "run_started" });
      showState(ctx, listeningState);
    }
    // Each low-level run (one of Pi's retries too) starts without the error response of an earlier one.
    lastErrorResponse = undefined;
    if (marker?.kind === "batch" && chainActive && batchWatchdogMinutes !== undefined) watchRun(ctx, batchWatchdogMinutes);
  });

  // Progress of a watched batch run (see `watchRun`): the model streams, turns and messages end, tools run, Pi compacts.
  const runProgress = () => runWatchdog?.progress();
  pi.on("message_update", runProgress);
  pi.on("message_end", runProgress);
  pi.on("turn_start", runProgress);
  pi.on("turn_end", runProgress);
  pi.on("tool_execution_update", runProgress);
  pi.on("session_before_compact", runProgress);
  pi.on("session_compact", runProgress);
  pi.on("tool_execution_start", (event) => runWatchdog?.toolStarted(event.toolCallId, event.toolName));
  pi.on("tool_execution_end", (event) => runWatchdog?.toolEnded(event.toolCallId));

  // The error a run ends on, and the provider's error response before it: read when the batch run settles.
  pi.on("after_provider_response", (event) => {
    if (marker?.kind !== "batch") return;
    lastErrorResponse = event.status >= 400 ? { status: event.status, headers: event.headers } : undefined;
  });
  pi.on("agent_end", (event) => {
    if (marker?.kind !== "batch") return;
    const last = [...event.messages].reverse().find((message) => message.role === "assistant");
    const error = last?.role === "assistant" && last.stopReason === "error" ? (last.errorMessage ?? "unknown error") : undefined;
    lastRunError = error === undefined ? undefined : { message: error, ...(lastErrorResponse ? { response: lastErrorResponse } : {}) };
  });

  /**
   * Why the settled run cannot go on: the reviewer's block reported by `chain_report`, or the run's own error when it
   * is a quota block or an unrecoverable error. Undefined for any other ending.
   */
  const runBlock = (): RunBlock | undefined => {
    if (blockedReview) return blockedReview;
    if (!lastRunError) return undefined;
    const error = classifyError(lastRunError.message, lastRunError.response, now());
    return error.kind === "other" ? undefined : { cause: lastRunError.message, error };
  };

  pi.on("agent_settled", async (event, ctx) => {
    if (marker?.kind !== "batch") return;
    const paths = chainPaths(ctx);
    if (runWatchdog) await unwatchRun(paths);
    // Taken now, so a later run starts clean whatever happens below.
    const block = runBlock();
    const blockedInReview = blockedReview !== undefined;
    const otherError = block === undefined ? lastRunError?.message : undefined;
    const hung = hungRun;
    blockedReview = undefined;
    lastRunError = undefined;
    hungRun = undefined;
    if (!settledRunGoesOn(chainView())) {
      // A freeze being written: the batch is left as it is, for the thaw (or as after Escape, if the freeze fails).
      if (freezing) settledDuringFreeze = true;
      return;
    }
    await recordSessionCost(ctx, paths);
    const quotaLoop = block?.error.kind === "quota" ? quotaLoopReason(quotaThawsWithoutReport, block.cause) : undefined;
    if (block?.error.kind === "quota" && quotaLoop === undefined) {
      await freezeForQuota(ctx, marker.items, { ...block, error: block.error }, blockedInReview ? "verifying" : "working");
      return;
    }
    if (block?.error.kind === "unrecoverable") {
      await stopOnUnrecoverable(ctx, marker.items, block.cause);
      return;
    }
    if (event.aborted && hung === undefined && quotaLoop === undefined) {
      // The chain stays active and keeps its lock: writing to the agent continues the batch (agent_start).
      applyEvent({ type: "stop" });
      showPaused(ctx);
      report(ctx, {
        level: "warning",
        message: `Chain paused: the run was aborted. Write to the agent to continue the batch, or run ${START_COMMAND} to close it and move on.`,
      });
      return;
    }
    const ids = marker.items;
    // A hung run counts as a crash, and so does a quota block that keeps coming back: the unreported items are
    // failed attempts, retried like any other.
    const reason = quotaLoop ?? hung ?? (otherError ? `${MISSING_REPORT_REASON} (the run ended on an error: ${otherError})` : MISSING_REPORT_REASON);
    let stopRequested: boolean;
    try {
      const chain = await loadOrThrow(paths);
      const closing = closeBatch(chain.state, ids, reason, now());
      const closed = scheduleRetries(closing.state, closing.closed, chain.config.retry, now());
      // Saved before the state is written: if saving fails the items stay in_progress and the chain stops.
      const { state, saved } = await saveFailedChanges(ctx, paths, chain, closed, closing.closed);
      if (closing.closed.length > 0) {
        await persist(paths, chain, state);
        report(ctx, {
          level: "warning",
          message: `${closing.closed.join(", ")} closed as failed attempt(s): ${reason}${savedNote(saved)}. ${retrySummary(state, closing.closed)}.`,
        });
      }
      // The kickoff never reached this session: the chain stopped there, an operator prompt must not resume it.
      if (kickoffFailed(state, ids)) {
        pauseChain(ctx);
        return;
      }
      stopRequested = (await readStopFlag(files, paths)).kind !== "absent";
    } catch (error) {
      if (error instanceof ProjectNotInitialized) stopNotInitialized(ctx);
      else stopChain(ctx, errorText(error));
      return;
    }
    // Checked again after the writes: a freeze typed meanwhile keeps the chain from moving on.
    if (!settledRunGoesOn(chainView())) {
      if (freezing) settledDuringFreeze = true;
      return;
    }
    applyEvent({ type: "run_settled" });
    // /backlog-chain-stop: this session was the last one.
    if (stopRequested) {
      pauseChain(ctx);
      report(ctx, {
        level: "info",
        message: `Chain stopped with ${STOP_COMMAND}: this batch session is over and no new one is started. Run ${START_COMMAND} to start it again.`,
      });
      return;
    }
    nextDispatched = true;
    pi.sendUserMessage(NEXT_COMMAND, { expandPromptTemplates: true });
  });

  pi.on("session_info_changed", async (_event, ctx) => {
    if (marker) applyTitle(ctx, marker);
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    if (marker?.kind === "analysis") await restrictAnalystTools(ctx);
  });

  // These two turn other tools on during a run: the allow list is applied again before the next model call.
  pi.on("tool_result", async (event, ctx) => {
    if (marker?.kind === "analysis" && (event.toolName === "tool_search" || event.toolName === "web_enable")) {
      await restrictAnalystTools(ctx);
    }
  });

  // Analysis sessions only: every other session is left alone. Any tool the allow list does not name is blocked.
  pi.on("tool_call", async (event, ctx) => {
    if (marker?.kind !== "analysis") return undefined;
    try {
      const gate = analystToolGate(event.toolName, await analystPolicy(ctx));
      if (gate.kind === "allow") return undefined;
      if (gate.kind === "block") return { block: true, reason: gate.reason };
      return await analystWriteBlock(ctx, gate.tool, (event.input as { path?: unknown }).path);
    } catch (error) {
      return { block: true, reason: `the tool call could not be checked: ${errorText(error)}` };
    }
  });
}
