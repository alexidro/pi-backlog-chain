import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import * as fsp from "node:fs/promises";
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
import { DEFAULT_CONFIG, type Executor } from "../../src/config.ts";
import { batchMode, resolveExecutor } from "../../src/executor.ts";
import {
  NOT_INITIALIZED_MESSAGE,
  configFileName,
  configPath,
  hasErrorCode,
  isInitialized,
  loadChain,
  loadConfig,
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
import { acquireLock, releaseLock } from "../../src/lock.ts";
import { MARKER_TYPE, batchMarker, listeningMarker, readMarker, type SessionMarker } from "../../src/marker.ts";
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
  revertBatch,
  startBatch,
  validateBatchMember,
  withFailedBranch,
  type ChainReport,
  type ReportStatus,
  type ReportVerification,
} from "../../src/report.ts";
import { selectBatch } from "../../src/selection.ts";
import { detectSubagents, discoverAgents, type SubagentsDetection } from "../../src/subagents.ts";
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
  configSummary,
  existingSpecIds,
  foreignBacklogMessage,
  gitignoreQuestion,
  globalConfigFromDraft,
  globalDraft,
  hasGitignoreEntry,
  isForeignBacklog,
  notInitializedAction,
  promptFor,
  readSpecsFolder,
  serializeConfig,
  setupDoneReport,
  setupSummary,
  specCount,
  specFilesWithInvalidName,
  specsElsewhereNotice,
  specsFolderTitle,
  startQuestionnaire,
  type Draft,
  type GitignoreChoice,
  type QuestionContext,
  type Questionnaire,
  type SetupOutcome,
  type SetupPlan,
} from "../../src/setup.ts";
import type { GlobalConfig } from "../../src/global-config.ts";
import type { ChainState } from "../../src/state.ts";
import { computeStatuses } from "../../src/status.ts";
import {
  REVIEW_TIMEOUT_MS,
  TEST_TIMEOUT_MS,
  changedAfterCommitMessage,
  reviewPolicy,
  reviewerArgs,
  reviewerPrompt,
  reviewerVerdict,
  testCommandArgs,
  unrecordedCommitMessage,
  verifyItem,
  writeCommittedOutcome,
  type TestRun,
  type Verdict,
} from "../../src/verification.ts";

const TEMPLATES_DIR = fileURLToPath(new URL("../../templates/", import.meta.url));
const START_COMMAND = "/backlog-chain-start";
const NEXT_COMMAND = "/backlog-chain-next";
const SETUP_COMMAND = "/backlog-chain-setup";
const CONFIG_COMMAND = "/backlog-chain-config";
const RUN_SETUP = "Run setup now";
const CANCEL = "Cancel";
const CHAIN_TITLE = "π Chain";
const STATUS_KEY = "backlog-chain";
const NEEDS_OPERATOR = new Set(["built_awaiting_check", "blocked_decision", "failed", "invalid"]);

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
  await regenerateBacklog(files, paths, next);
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

const applyTitle = (ctx: ExtensionContext) => {
  if (ctx.hasUI) ctx.ui.setTitle(CHAIN_TITLE);
};

const emptyQueueMessage = (chain: LoadedChain): string => {
  const statuses = [...computeStatuses(chain.items, chain.invalid, chain.state).values()];
  const needOperator = statuses.filter((entry) => NEEDS_OPERATOR.has(entry.status)).length;
  const parked = statuses.filter((entry) => entry.status === "parked_dependency").length;
  return `Chain listening: no ready items (${needOperator} need the operator, ${parked} parked; see ${chain.config.backlog}). It starts again when ${chain.config.specsDir} changes.`;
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

/** What the listener of a listening chain needs from the configuration, as plain data. */
interface ListenerConfig {
  readonly specsDir: string;
  readonly debounceMs: number;
  readonly pollMs: number;
}

const listenerConfig = (paths: ChainPaths, config: LoadedChain["config"]): ListenerConfig => ({
  specsDir: join(paths.root, config.specsDir),
  debounceMs: config.watcher.debounceSeconds * 1000,
  pollMs: config.watcher.fallbackPollMinutes * 60_000,
});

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
    const { state, closed } = closeBatch(chain.state, ids, kickoffFailedReason(message), now());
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
      message: `Chain stopped: could not send the kickoff (${message}); ${closed.join(", ")} closed as failed attempt(s). Run ${START_COMMAND} to resume.`,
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

/** At Pi's startup: warns about a chain interrupted by a previous Pi process and pre-fills the command. Never starts it. */
function offerResume(ctx: ExtensionContext, state: ChainState) {
  const interrupted = currentBatch(state);
  if (interrupted.length === 0) return;
  ctx.ui.notify(
    `The backlog chain was interrupted (${interrupted.join(", ")} in progress). Press Enter to run ${START_COMMAND} and resume it.`,
    "warning",
  );
  ctx.ui.setEditorText(START_COMMAND);
}

/** `offerResume` for an ordinary session, which loads the chain read-only and stays quiet about any problem. */
async function offerResumeInOrdinarySession(ctx: ExtensionContext) {
  let state: ChainState;
  try {
    const loaded = await loadChain(files, chainPaths(ctx));
    // Unmarked sessions stay quiet: chain files with problems are reported only when the chain runs.
    if (loaded.kind !== "ok") return;
    state = loaded.chain.state;
  } catch {
    return;
  }
  offerResume(ctx, state);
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
}

const questionContext = async (
  ctx: ExtensionContext,
  valueLabel: QuestionContext["valueLabel"],
  services: SetupServices,
): Promise<QuestionContext> => ({
  configDir: CONFIG_DIR_NAME,
  models: availableModels(ctx),
  agents: await services.discoverAgents(),
  valueLabel,
});

/** Asks the questions in order; returns the finished draft, or undefined when the operator cancels (Escape). */
async function askQuestions(
  ctx: ExtensionCommandContext,
  questionnaire: Questionnaire,
  draft: Draft,
  context: QuestionContext,
): Promise<Draft | undefined> {
  let state = startQuestionnaire(questionnaire, draft);
  for (let prompt = promptFor(questionnaire, state, context); prompt; prompt = promptFor(questionnaire, state, context)) {
    const answer =
      prompt.kind === "select" ? await ctx.ui.select(prompt.title, [...prompt.options]) : await ctx.ui.input(prompt.title);
    if (answer === undefined) return undefined;
    state = answerQuestion(questionnaire, state, answer, context);
  }
  return state.draft;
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
    const useDefaults = "Use defaults";
    const stepByStep = "Configure step by step";
    const shortcut = await ctx.ui.select("Set up backlog-chain in this project", [useDefaults, stepByStep, CANCEL]);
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
      const label = await ctx.ui.select(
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
      const label = await ctx.ui.select(
        `${foreignBacklogMessage(backlog)}.`,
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
    if ((await ctx.ui.select(specsElsewhereNotice(config.specsDir), [proceed, CANCEL])) !== proceed) {
      return setupCancelled(ctx);
    }

    let gitignore: GitignoreChoice = "leave";
    if (!hasGitignoreEntry(await files.readText(join(ctx.cwd, ".gitignore")), CONFIG_DIR_NAME)) {
      // Read before anything is written: the commit is offered only for a .gitignore that was clean before the setup.
      const question = gitignoreQuestion(CONFIG_DIR_NAME, await readGitignoreGitState(git));
      const label = await ctx.ui.select(question.title, question.choices.map((entry) => entry.label));
      const choice = question.choices.find((entry) => entry.label === label)?.choice;
      if (choice === undefined) return setupCancelled(ctx);
      gitignore = choice;
    }

    const plan: SetupPlan = { config, markDone, markDoneSkipped, gitignore, ...(globalConfig ? { globalConfig } : {}) };
    const summary = setupSummary(plan, paths, context, globalFile).join("\n");
    if (!(await ctx.ui.confirm("Write the backlog-chain setup?", summary))) return setupCancelled(ctx);

    const result = await applySetup(files, paths, plan, globalFile, now());
    if (!result.ok) {
      report(ctx, {
        level: "error",
        message: `Setup stopped, nothing written: ${result.errors.join("; ")}`,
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
  const choice = await ctx.ui.select("This project is not initialized for backlog-chain.", [RUN_SETUP, CANCEL]);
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
    const summary = configSummary(config, context).join("\n");
    if (!(await ctx.ui.confirm(`Save these settings to ${configFileName(paths)}?`, summary))) return unchanged();
    await writeAtomic(files, configPath(paths), serializeConfig(config));
    report(ctx, { level: "info", message: `Settings saved to ${configFileName(paths)}` });
  } catch (error) {
    report(ctx, { level: "error", message: `Settings not changed: ${errorText(error)}` });
  }
}

/** A `chain_report` call aborted during verification: nothing is recorded and the chain is not stopped. */
class AbortedReport extends Error {}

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
    listener = started;
  };

  /** Stops the chain on an error: the lock and the listener are given back, the reason is reported (`notice`). */
  const stopChain = (ctx: ExtensionContext, message: string, notice = `Chain stopped: ${message}`) => {
    chainActive = false;
    stopReason = message;
    applyEvent({ type: "stop" });
    void releaseChainLock(chainPaths(ctx));
    report(ctx, { level: "error", message: notice });
    if (marker) showPaused(ctx);
  };

  /** The chain finds `chain.json` gone on its own: it stops without a dialog, since nobody may be at the keyboard. */
  const stopNotInitialized = (ctx: ExtensionContext) =>
    stopChain(ctx, NO_LONGER_INITIALIZED_MESSAGE, NO_LONGER_INITIALIZED_MESSAGE);

  /** The chain waits for the operator: the lock is given back and the status turns grey. Nothing is reported. */
  const pauseChain = (ctx: ExtensionContext) => {
    chainActive = false;
    applyEvent({ type: "stop" });
    void releaseChainLock(chainPaths(ctx));
    if (marker) showPaused(ctx);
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

  /** Pings pi-subagents on this session's event bus and checks the registered tools (see `detectSubagents`). */
  const detectSubagentsNow = () =>
    detectSubagents({
      bus: pi.events,
      newRequestId: randomUUID,
      timers: realTimers,
      toolNames: () => pi.getAllTools().map((tool) => tool.name),
    });

  /** Whether the executor can be pi-subagents: a configured `direct` never needs the ping. */
  const subagentsDetectedFor = async (configured: Executor) =>
    configured === "direct" ? false : (await detectSubagentsNow()).detected;

  const setupServices = (ctx: ExtensionContext): SetupServices => ({
    git: gitIn(ctx.cwd),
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
        const prompt = reviewerPrompt(template, { id: params.item, spec: spec ?? "(spec file not found)", diff, test });
        await writeAtomic(files, promptFile, prompt);
        const run = await pi.exec("pi", reviewerArgs(config.review, promptFile), {
          cwd: ctx.cwd,
          signal,
          timeout: REVIEW_TIMEOUT_MS,
        });
        const answer = run.stderr.trim() === "" ? run.stdout : `${run.stdout}\n\n--- stderr ---\n${run.stderr}`;
        await writeAtomic(files, verificationFile("review-answer.md"), answer);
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
        // First, before any git or state work: after a stop nothing may be staged, verified, written or committed.
        const gate = reportGate({ live: leftoverSessionMarker !== undefined, chainActive, stopReason });
        if (!gate.ok) throw new Error(gate.error);
        const member = validateBatchMember(batchItems, params.item);
        if (!member.ok) throw new Error(member.error);
        const paths = chainPaths(ctx);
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
            const result = await verifyReport(ctx, paths, chain, params, attempt, signal);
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
          const state = saved.kind === "saved" ? withFailedBranch(outcome.state, [params.item], saved.branch) : outcome.state;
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
              regenerateBacklog: () => regenerateBacklog(files, paths, { ...fresh, state }),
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

  /** Closes the items an earlier batch left `in_progress` and saves their changes; returns the updated chain. */
  const closeLeftoverItems = async (ctx: ExtensionContext, paths: ChainPaths, chain: LoadedChain) => {
    const closing = closeLeftovers(chain.state, leftoverSessionMarker, now());
    if (closing.closed.length === 0) return chain;
    const ids = closing.closed.map((entry) => entry.id);
    // Saved before the state is written: if saving fails the items stay in_progress and the next start tries again.
    const { state, saved } = await saveFailedChanges(ctx, paths, chain, closing.state, ids);
    for (const reason of new Set(closing.closed.map((entry) => entry.reason))) {
      const reasonIds = closing.closed.filter((entry) => entry.reason === reason).map((entry) => entry.id);
      const message = `${reasonIds.join(", ")} closed as failed attempt(s): ${reason}${savedNote(saved)}`;
      report(ctx, { level: "warning", message });
    }
    return persist(paths, chain, state);
  };

  /** Everything a chain step does before the switch. Returns plain data only: a batch, an empty queue, or undefined when the chain stops. */
  const prepareNextBatch = async (ctx: ExtensionCommandContext) => {
    const paths = chainPaths(ctx);
    let chain = await loadOrThrow(paths);
    await checkRepository(gitIn(ctx.cwd));
    chain = await closeLeftoverItems(ctx, paths, chain);

    // An empty queue needs no clean tree: a listening chain must survive the operator's uncommitted work.
    const batch = selectBatch(chain.items, computeStatuses(chain.items, chain.invalid, chain.state), chain.config.pointBudget);
    if (batch.length === 0) {
      return { kind: "empty" as const, message: emptyQueueMessage(chain), listen: listenerConfig(paths, chain.config) };
    }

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
    if (marker) {
      chainActive = false;
      showListening(ctx);
      if (!wasListening || !listener) startListener(ctx, empty.listen);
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
    if (next.kind === "empty") {
      await releaseChainLock(paths);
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

  /** Handler of `/backlog-chain-start` and `/backlog-chain-next`: typed by hand, the two behave the same. */
  const chainCommand = (command: string) => async (_args: string, ctx: ExtensionCommandContext) => {
    // The command the chain dispatched has arrived, whether or not the guards below let it run: the next wake-up may
    // dispatch again. Only /backlog-chain-next is ever dispatched; /backlog-chain-start is always typed by hand.
    const dispatchedByChain = command === NEXT_COMMAND && nextDispatched;
    nextDispatched = false;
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
      const after = marker && chainActive ? "the chain goes on by itself when the run settles" : "run it again when the run is over";
      report(ctx, { level: "warning", message: `${command} ignored: a run is still going in this session; ${after}` });
      return;
    }
    // A setup run from the dialog happens here, in this session: the command goes on with the same, still fresh, ctx.
    if (!(await requireInitialized(ctx, setupServices(ctx), dispatchedByChain, () => stopNotInitialized(ctx)))) return;
    stopReason = undefined;
    cycleRunning = true;
    try {
      await runChainStep(ctx);
    } finally {
      cycleRunning = false;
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

  pi.on("session_start", async (event, ctx) => {
    marker = readMarker(ctx.sessionManager.getEntries());
    batchSubagents = undefined;
    const live = isLiveBatchSession(event.reason);
    leftoverSessionMarker = live ? marker : undefined;
    chainActive = false;
    const offersResume = event.reason === "startup" && ctx.hasUI;
    if (!marker) {
      // An ordinary session is left alone; only Pi's startup offers to resume an interrupted chain.
      if (offersResume && ctx.isProjectTrusted()) await offerResumeInOrdinarySession(ctx);
      return;
    }
    applyTitle(ctx);
    if (!ctx.isProjectTrusted()) {
      report(ctx, { level: "warning", message: "Chain not started: the project is not trusted, chain files not read" });
      return;
    }
    const { chain, notices } = await prepareChain(files, chainPaths(ctx));
    for (const notice of notices) report(ctx, notice);
    if (!chain) return;
    if (marker.kind === "listening") {
      // The chain has just opened this session (or the operator reloaded it): it waits for changes in the specs. One
      // reopened at startup, with /resume or with /fork stays paused until /backlog-chain-start.
      if (live) {
        listeningState = "listening";
        showListening(ctx);
        startListener(ctx, listenerConfig(chainPaths(ctx), chain.config));
      } else showPaused(ctx);
      if (offersResume) offerResume(ctx, chain.state);
      return;
    }
    registerChainReport(marker.items);
    // The executor of the batch: a configured `direct` never needs the ping. A forced pi-subagents that is missing
    // here was already refused before the session opened, so this only reports a session reopened without it.
    if (chain.config.executor !== "direct") {
      batchSubagents = await detectSubagentsNow();
      const executor = resolveExecutor(chain.config.executor, batchSubagents.detected);
      if (!executor.ok) report(ctx, { level: "error", message: executor.error });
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
    if (offersResume) offerResume(ctx, chain.state);
  });

  pi.on("session_shutdown", async (event, ctx) => {
    stopListener();
    // A new session is the chain's own next batch (or the operator leaving): the lock stays with this process, which
    // takes it again at the next step. Any other end of the session gives it back.
    if (event.reason !== "new" && ctx.isProjectTrusted()) await releaseChainLock(chainPaths(ctx));
  });

  pi.on("agent_start", async (_event, ctx) => {
    // In a live batch session the operator continues a paused batch by writing to the agent.
    if (marker && chainActive) {
      applyEvent({ type: "run_started" });
      showRunning(ctx);
    }
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (marker?.kind !== "batch" || !chainActive) return;
    if (event.aborted) {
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
    try {
      const paths = chainPaths(ctx);
      const chain = await loadOrThrow(paths);
      const closing = closeBatch(chain.state, ids, MISSING_REPORT_REASON, now());
      // Saved before the state is written: if saving fails the items stay in_progress and the chain stops.
      const { state, saved } = await saveFailedChanges(ctx, paths, chain, closing.state, closing.closed);
      if (closing.closed.length > 0) {
        await persist(paths, chain, state);
        report(ctx, {
          level: "warning",
          message: `${closing.closed.join(", ")} closed as failed attempt(s): ${MISSING_REPORT_REASON}${savedNote(saved)}`,
        });
      }
      // The kickoff never reached this session: the chain stopped there, an operator prompt must not resume it.
      if (kickoffFailed(state, ids)) {
        pauseChain(ctx);
        return;
      }
    } catch (error) {
      if (error instanceof ProjectNotInitialized) stopNotInitialized(ctx);
      else stopChain(ctx, errorText(error));
      return;
    }
    applyEvent({ type: "run_settled" });
    nextDispatched = true;
    pi.sendUserMessage(NEXT_COMMAND, { expandPromptTemplates: true });
  });

  pi.on("session_info_changed", async (_event, ctx) => {
    if (marker) applyTitle(ctx);
  });
}
