import * as fsp from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIG_DIR_NAME,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { batchMode, resolveExecutor } from "../../src/executor.ts";
import {
  loadChain,
  nodeFileSystem,
  prepareChain,
  readSpecTexts,
  regenerateBacklog,
  saveState,
  type ChainPaths,
  type LoadedChain,
  type Notice,
} from "../../src/files.ts";
import { MARKER_TYPE, batchMarker, readMarker, type SessionMarker } from "../../src/marker.ts";
import {
  MISSING_REPORT_REASON,
  REPORT_STATUSES,
  applyReport,
  closeBatch,
  closeLeftovers,
  currentBatch,
  isLiveBatchSession,
  kickoffFailed,
  kickoffFailedReason,
  revertBatch,
  startBatch,
  validateBatchMember,
  type ReportStatus,
} from "../../src/report.ts";
import { selectBatch } from "../../src/selection.ts";
import type { ChainState } from "../../src/state.ts";
import { computeStatuses } from "../../src/status.ts";

const TEMPLATES_DIR = fileURLToPath(new URL("../../templates/", import.meta.url));
const START_COMMAND = "/backlog-chain-start";
const NEXT_COMMAND = "/backlog-chain-next";
const CHAIN_TITLE = "π Chain";
const STATUS_KEY = "backlog-chain";
const NEEDS_OPERATOR = new Set(["built_awaiting_check", "blocked_decision", "failed", "invalid"]);

const files = nodeFileSystem(fsp);
const now = () => new Date().toISOString();
const chainPaths = (ctx: ExtensionContext): ChainPaths => ({ root: ctx.cwd, configDir: CONFIG_DIR_NAME });
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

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

/** Loads the chain for a handler; problems become an Error with the reason. */
async function loadOrThrow(paths: ChainPaths): Promise<LoadedChain> {
  const loaded = await loadChain(files, paths);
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

const showRunning = (ctx: ExtensionContext) => {
  if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("success", "backlog chain running..."));
};

const showPaused = (ctx: ExtensionContext) => {
  if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", "backlog chain paused"));
};

const clearStatus = (ctx: ExtensionContext) => {
  if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
};

const applyTitle = (ctx: ExtensionContext) => {
  if (ctx.hasUI) ctx.ui.setTitle(CHAIN_TITLE);
};

const stopMessage = (chain: LoadedChain): string => {
  const statuses = [...computeStatuses(chain.items, chain.invalid, chain.state).values()];
  const needOperator = statuses.filter((entry) => NEEDS_OPERATOR.has(entry.status)).length;
  const parked = statuses.filter((entry) => entry.status === "parked_dependency").length;
  return `Chain stopped: no ready items (${needOperator} need the operator, ${parked} parked; see ${chain.config.backlog})`;
};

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
    showPaused(fresh);
    report(fresh, {
      level: "error",
      message: `Chain stopped: could not send the kickoff (${message}); ${closed.join(", ")} closed as failed attempt(s). Run ${START_COMMAND} to resume.`,
    });
  } catch (error) {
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

  const stopChain = (ctx: ExtensionContext, message: string) => {
    chainActive = false;
    report(ctx, { level: "error", message: `Chain stopped: ${message}` });
    if (marker) showPaused(ctx);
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
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const member = validateBatchMember(batchItems, params.item);
        if (!member.ok) throw new Error(member.error);
        const paths = chainPaths(ctx);
        const chain = await loadOrThrow(paths);
        const manualCheck = chain.items.find((item) => item.id === params.item)?.manualCheck ?? false;
        const outcome = applyReport(chain.state, params, manualCheck, now());
        if (!outcome.ok) throw new Error(outcome.error);
        await persist(paths, chain, outcome.state);
        const remaining = batchItems.filter((id) => outcome.state.items[id]?.status === "in_progress");
        const recorded =
          outcome.recorded === params.status ? outcome.recorded : `${outcome.recorded} (manual checks are pending)`;
        const next = remaining.length > 0 ? `Still to report: ${remaining.join(", ")}.` : "Every batch item is reported.";
        return {
          content: [{ type: "text", text: `Recorded ${params.item} as ${recorded}. ${next}` }],
          details: { item: params.item, recorded: outcome.recorded, remaining },
        };
      },
    });

  /** Closes the items an earlier batch left `in_progress`; returns the chain with the new state. */
  const closeLeftoverItems = async (ctx: ExtensionContext, paths: ChainPaths, chain: LoadedChain) => {
    const { state, closed } = closeLeftovers(chain.state, leftoverSessionMarker, now());
    if (closed.length === 0) return chain;
    for (const reason of new Set(closed.map((entry) => entry.reason))) {
      const ids = closed.filter((entry) => entry.reason === reason).map((entry) => entry.id);
      report(ctx, { level: "warning", message: `${ids.join(", ")} closed as failed attempt(s): ${reason}` });
    }
    return persist(paths, chain, state);
  };

  /** Everything a chain step does before the switch. Returns plain data only, or undefined when the chain stops. */
  const prepareNextBatch = async (ctx: ExtensionCommandContext) => {
    const paths = chainPaths(ctx);
    let chain = await loadOrThrow(paths);
    chain = await closeLeftoverItems(ctx, paths, chain);

    const executor = resolveExecutor(chain.config.executor);
    if (!executor.ok) {
      stopChain(ctx, executor.error);
      return undefined;
    }

    const batch = selectBatch(chain.items, computeStatuses(chain.items, chain.invalid, chain.state), chain.config.pointBudget);
    if (batch.length === 0) {
      chainActive = false;
      report(ctx, { level: "info", message: stopMessage(chain) });
      if (marker) clearStatus(ctx);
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
      template,
    });

    const previous = chain.state;
    await persist(paths, chain, startBatch(previous, ids, now()));
    return { paths, ids, previous, kickoff, sessionName: `Chain: ${ids.join(", ")}` };
  };

  /** One chain step: close leftovers, select a batch, open its session and send the kickoff. */
  const runChainStep = async (ctx: ExtensionCommandContext) => {
    let next: Awaited<ReturnType<typeof prepareNextBatch>>;
    try {
      next = await prepareNextBatch(ctx);
    } catch (error) {
      stopChain(ctx, errorText(error));
      return;
    }
    if (!next) return;

    // Plain data only from here on: after the switch the old ctx and pi are stale.
    const { kickoff, sessionName, ids } = next;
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
    chainActive = false;
    if (marker) showPaused(ctx);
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

  pi.on("session_start", async (event, ctx) => {
    marker = readMarker(ctx.sessionManager.getEntries());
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
    registerChainReport(marker.items);
    // A live batch session goes on with the chain; one reopened (`pi -c`, /resume, /fork) keeps its tool and grey
    // status but stays out of the chain until /backlog-chain-start.
    chainActive = live;
    // Only a session the chain has just opened is running: any other one waits for the operator, and in a reloaded
    // one agent_start turns the status green on the next run.
    if (event.reason === "new") showRunning(ctx);
    else showPaused(ctx);
    if (offersResume) offerResume(ctx, chain.state);
  });

  pi.on("agent_start", async (_event, ctx) => {
    // In a live batch session the operator continues a paused batch by writing to the agent.
    if (marker && chainActive) showRunning(ctx);
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!marker || !chainActive) return;
    if (event.aborted) {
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
      const { state, closed } = closeBatch(chain.state, ids, MISSING_REPORT_REASON, now());
      if (closed.length > 0) {
        await persist(paths, chain, state);
        report(ctx, { level: "warning", message: `${closed.join(", ")} closed as failed attempt(s): ${MISSING_REPORT_REASON}` });
      }
      // The kickoff never reached this session: the chain stopped there, an operator prompt must not resume it.
      if (kickoffFailed(state, ids)) {
        chainActive = false;
        showPaused(ctx);
        return;
      }
    } catch (error) {
      stopChain(ctx, errorText(error));
      return;
    }
    pi.sendUserMessage(NEXT_COMMAND, { expandPromptTemplates: true });
  });

  pi.on("session_info_changed", async (_event, ctx) => {
    if (marker) applyTitle(ctx);
  });
}
