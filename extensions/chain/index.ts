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
import {
  INTERRUPTED_REASON,
  MISSING_REPORT_REASON,
  REPORT_STATUSES,
  applyReport,
  closeBatch,
  currentBatch,
  kickoffFailed,
  kickoffFailedReason,
  revertBatch,
  startBatch,
  type ReportStatus,
} from "../../src/report.ts";
import { selectBatch } from "../../src/selection.ts";
import type { ChainState } from "../../src/state.ts";
import { computeStatuses } from "../../src/status.ts";

const TEMPLATES_DIR = fileURLToPath(new URL("../../templates/", import.meta.url));
const CHAIN_NEXT = "/chain-next";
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

export default function (pi: ExtensionAPI) {
  pi.registerFlag("chain", { description: "Chain session", type: "boolean", default: false });
  pi.registerFlag("analyst", { description: "Analysis session on the backlog", type: "boolean", default: false });

  /** Batch this session was opened for, read from `state.json` at session start. */
  let sessionBatch: readonly string[] = [];
  /** True while `/chain-next` prepares and opens a session in this instance. */
  let cycleRunning = false;

  const modeTitle = () =>
    pi.getFlag("chain") ? "π Chain" : pi.getFlag("analyst") ? "π Analyst" : undefined;

  const applyTitle = (ctx: ExtensionContext) => {
    const title = modeTitle();
    if (title && ctx.hasUI) ctx.ui.setTitle(title);
  };

  const report = (ctx: ExtensionContext, notice: Notice | { level: "info"; message: string }) => {
    if (ctx.hasUI) ctx.ui.notify(notice.message, notice.level);
    else console.error(`pi-backlog-chain: ${notice.message}`);
  };

  const loadChainFiles = async (ctx: ExtensionContext): Promise<LoadedChain | undefined> => {
    if (!(pi.getFlag("chain") || pi.getFlag("analyst"))) return undefined;
    if (!ctx.isProjectTrusted()) {
      report(ctx, { level: "warning", message: "Chain not started: the project is not trusted, chain files not read" });
      return undefined;
    }
    const { chain, notices } = await prepareChain(files, chainPaths(ctx));
    for (const notice of notices) report(ctx, notice);
    return chain;
  };

  const dispatchChainNext = () => pi.sendUserMessage(CHAIN_NEXT, { expandPromptTemplates: true });

  const registerChainReport = () =>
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
        const paths = chainPaths(ctx);
        const chain = await loadOrThrow(paths);
        const manualCheck = chain.items.find((item) => item.id === params.item)?.manualCheck ?? false;
        const outcome = applyReport(chain.state, params, manualCheck, now());
        if (!outcome.ok) throw new Error(outcome.error);
        await persist(paths, chain, outcome.state);
        const remaining = currentBatch(outcome.state);
        const recorded =
          outcome.recorded === params.status ? outcome.recorded : `${outcome.recorded} (manual checks are pending)`;
        const next = remaining.length > 0 ? `Still to report: ${remaining.join(", ")}.` : "Every batch item is reported.";
        return {
          content: [{ type: "text", text: `Recorded ${params.item} as ${recorded}. ${next}` }],
          details: { item: params.item, recorded: outcome.recorded, remaining },
        };
      },
    });

  /** Closes the items still `in_progress` as failed attempts; returns the chain with the new state. */
  const closeLeftovers = async (
    ctx: ExtensionContext,
    paths: ChainPaths,
    chain: LoadedChain,
    reason: string,
  ): Promise<LoadedChain> => {
    const { state, closed } = closeBatch(chain.state, currentBatch(chain.state), reason, now());
    if (closed.length === 0) return chain;
    report(ctx, { level: "warning", message: `${closed.join(", ")} closed as failed attempt(s): ${reason}` });
    return persist(paths, chain, state);
  };

  const stopMessage = (chain: LoadedChain): string => {
    const statuses = [...computeStatuses(chain.items, chain.invalid, chain.state).values()];
    const needOperator = statuses.filter((entry) => NEEDS_OPERATOR.has(entry.status)).length;
    const parked = statuses.filter((entry) => entry.status === "parked_dependency").length;
    return `Chain stopped: no ready items (${needOperator} need the operator, ${parked} parked; see ${chain.config.backlog})`;
  };

  /** Everything `/chain-next` does before the switch. Returns plain data only, or undefined when the chain stops. */
  const prepareNextBatch = async (ctx: ExtensionCommandContext) => {
    const paths = chainPaths(ctx);
    let chain = await loadOrThrow(paths);
    chain = await closeLeftovers(ctx, paths, chain, MISSING_REPORT_REASON);

    const executor = resolveExecutor(chain.config.executor);
    if (!executor.ok) {
      report(ctx, { level: "error", message: `Chain stopped: ${executor.error}` });
      return undefined;
    }

    const batch = selectBatch(chain.items, computeStatuses(chain.items, chain.invalid, chain.state), chain.config.pointBudget);
    if (batch.length === 0) {
      report(ctx, { level: "info", message: stopMessage(chain) });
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

  /**
   * The kickoff of a new batch session could not be sent (no model, no auth): its items, still `in_progress`, become
   * failed attempts and the chain stops. Runs after the switch, so it uses only the fresh `ctx`.
   */
  const closeUnsentBatch = async (fresh: ExtensionContext, ids: readonly string[], message: string) => {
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
      report(fresh, {
        level: "error",
        message: `Chain stopped: could not send the kickoff (${message}); ${closed.join(", ")} closed as failed attempt(s). Run ${CHAIN_NEXT} to resume.`,
      });
    } catch (error) {
      report(fresh, {
        level: "error",
        message: `Chain stopped: could not send the kickoff (${message}) nor close ${ids.join(", ")}: ${errorText(error)}`,
      });
    }
  };

  const runChainNext = async (ctx: ExtensionCommandContext) => {
    await ctx.waitForIdle();
    let next: Awaited<ReturnType<typeof prepareNextBatch>>;
    try {
      next = await prepareNextBatch(ctx);
    } catch (error) {
      report(ctx, { level: "error", message: `Chain stopped: ${errorText(error)}` });
      return;
    }
    if (!next) return;

    // Plain data only from here on: after the switch the old ctx and pi are stale.
    const { kickoff, sessionName, ids } = next;
    const result = await ctx.newSession({
      setup: async (sessionManager) => {
        sessionManager.appendSessionInfo(sessionName);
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

    // No switch happened, so this ctx is still the current one.
    try {
      const chain = await loadOrThrow(next.paths);
      await persist(next.paths, chain, revertBatch(chain.state, next.ids, next.previous));
      report(ctx, {
        level: "warning",
        message: `Chain paused: the new session was cancelled; ${next.ids.join(", ")} restored. Run ${CHAIN_NEXT} to resume.`,
      });
    } catch (error) {
      report(ctx, { level: "error", message: `Chain stopped: could not restore ${next.ids.join(", ")}: ${errorText(error)}` });
    }
  };

  pi.registerCommand("chain-next", {
    description: "Internal: open the next chain batch session (dispatched by pi --chain)",
    handler: async (_args, ctx) => {
      if (!pi.getFlag("chain")) {
        report(ctx, { level: "warning", message: `${CHAIN_NEXT} runs only in a session started with pi --chain` });
        return;
      }
      if (!ctx.isProjectTrusted()) {
        report(ctx, { level: "warning", message: "Chain not started: the project is not trusted, chain files not read" });
        return;
      }
      if (cycleRunning) {
        report(ctx, { level: "warning", message: `${CHAIN_NEXT} is already running` });
        return;
      }
      cycleRunning = true;
      sessionBatch = [];
      try {
        await runChainNext(ctx);
      } finally {
        cycleRunning = false;
      }
    },
  });

  pi.on("session_start", async (event, ctx) => {
    applyTitle(ctx);
    const chain = await loadChainFiles(ctx);
    if (!pi.getFlag("chain") || !chain) return;
    registerChainReport();

    // A batch session ("new"), or the same one reloaded: the batch is whatever state.json has in progress.
    if (event.reason === "new" || event.reason === "reload") {
      sessionBatch = currentBatch(chain.state);
      return;
    }
    if (event.reason !== "startup") return;
    try {
      await closeLeftovers(ctx, chainPaths(ctx), chain, INTERRUPTED_REASON);
    } catch (error) {
      report(ctx, { level: "error", message: `Chain not started: ${errorText(error)}` });
      return;
    }
    dispatchChainNext();
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!pi.getFlag("chain") || sessionBatch.length === 0) return;
    if (event.aborted) {
      report(ctx, { level: "warning", message: `Chain paused: the run was aborted. Run ${CHAIN_NEXT} to resume.` });
      return;
    }
    const ids = sessionBatch;
    sessionBatch = [];
    try {
      const paths = chainPaths(ctx);
      const chain = await loadOrThrow(paths);
      const { state, closed } = closeBatch(chain.state, ids, MISSING_REPORT_REASON, now());
      if (closed.length > 0) {
        await persist(paths, chain, state);
        report(ctx, { level: "warning", message: `${closed.join(", ")} closed as failed attempt(s): ${MISSING_REPORT_REASON}` });
      }
      // The kickoff never reached this session: the chain stopped there, an operator prompt must not resume it.
      if (kickoffFailed(state, ids)) return;
    } catch (error) {
      report(ctx, { level: "error", message: `Chain stopped: ${errorText(error)}` });
      return;
    }
    dispatchChainNext();
  });

  pi.on("session_info_changed", async (_e, ctx) => applyTitle(ctx));
}
