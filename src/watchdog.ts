import { join } from "node:path";
import type { ChainPaths } from "./files.ts";
import type { Timers } from "./listening.ts";

/**
 * The heartbeat file, `.pi/chain/heartbeat`: present only while a run of a batch session is going. The optional
 * launcher reads it to kill a Pi whose run stopped making progress (see `heartbeatStale`).
 */
export const heartbeatPath = (paths: ChainPaths) => join(paths.root, paths.configDir, "chain", "heartbeat");

/** Environment variable the launcher sets for each Pi it starts; the heartbeat repeats it so the launcher knows its own. */
export const LAUNCH_ENV = "PI_BACKLOG_CHAIN_LAUNCH";

/**
 * Extra time the launcher waits after `watchdogMinutes` before it kills Pi: the in-process watchdog aborts the run
 * first, and only a Pi that cannot even do that (a stuck event loop) is killed from outside.
 */
export const HEARTBEAT_GRACE_MINUTES = 5;

/** Longest time between two heartbeat writes while a run is going. */
export const HEARTBEAT_INTERVAL_MS = 60_000;

const MINUTE_MS = 60_000;

/** Content of the heartbeat file: `key=value` lines, so the POSIX launcher reads it with `sed`. */
export interface Heartbeat {
  /** The Pi process that runs the batch session. */
  readonly pid: number;
  /** The launcher's id of this Pi (`LAUNCH_ENV`); absent when Pi was not started by the launcher. */
  readonly launch?: string;
  /** ISO timestamp of the write. */
  readonly beatAt: string;
  /** Epoch seconds after which the run counts as hung for the launcher. */
  readonly staleAfter: number;
}

export function heartbeatFor(
  pid: number,
  launch: string | undefined,
  lastProgressMs: number,
  watchdogMinutes: number,
  nowMs: number,
): Heartbeat {
  const staleAfterMs = lastProgressMs + (watchdogMinutes + HEARTBEAT_GRACE_MINUTES) * MINUTE_MS;
  return {
    pid,
    ...(launch ? { launch } : {}),
    beatAt: new Date(nowMs).toISOString(),
    staleAfter: Math.floor(staleAfterMs / 1000),
  };
}

export function serializeHeartbeat(heartbeat: Heartbeat): string {
  const lines = [`pid=${heartbeat.pid}`, ...(heartbeat.launch ? [`launch=${heartbeat.launch}`] : [])];
  return [...lines, `beatAt=${heartbeat.beatAt}`, `staleAfter=${heartbeat.staleAfter}`, ""].join("\n");
}

/** Reads a heartbeat file; undefined when it is not one. */
export function parseHeartbeat(text: string): Heartbeat | undefined {
  const fields = new Map(
    text.split("\n").flatMap((line) => {
      const index = line.indexOf("=");
      return index > 0 ? [[line.slice(0, index), line.slice(index + 1).trim()] as const] : [];
    }),
  );
  const pid = Number(fields.get("pid"));
  const staleAfter = Number(fields.get("staleAfter"));
  const beatAt = fields.get("beatAt");
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(staleAfter) || beatAt === undefined) return undefined;
  const launch = fields.get("launch");
  return { pid, ...(launch ? { launch } : {}), beatAt, staleAfter };
}

/**
 * The launcher's check, mirrored here so it is tested: it kills Pi only for a heartbeat written by the Pi it started
 * last (`launch`) whose `staleAfter` has passed. No heartbeat (idle, listening, paused, frozen) is never stale.
 */
export function heartbeatStale(heartbeat: Heartbeat | undefined, launch: string, nowSeconds: number): boolean {
  return heartbeat !== undefined && heartbeat.launch === launch && nowSeconds > heartbeat.staleAfter;
}

/** Why the items of a run the watchdog stopped are closed. */
export const hungReason = (watchdogMinutes: number) =>
  `hung: no progress for ${watchdogMinutes} minutes, the watchdog stopped the run`;

export interface RunWatchdogOptions {
  readonly watchdogMinutes: number;
  /**
   * Tools that count as alive for as long as they are open: tools that limit their own run time or are known to work
   * in silence, such as `chain_report` (tests and final review, each with its own timeout) and the subagent tools.
   */
  readonly aliveTools: readonly string[];
  /** Writes the heartbeat for the last progress; called at the start and then at every check. */
  readonly onBeat: (lastProgressMs: number) => void;
  /** The run made no progress for `watchdogMinutes`; the watchdog has stopped itself. */
  readonly onHung: () => void;
}

export interface RunWatchdog {
  /** A run starts, or goes on after one of Pi's retries: counts as progress. */
  start(): void;
  /** The model streamed, a turn or a message ended, a tool reported output. Ignored when not started. */
  progress(): void;
  /** A tool started or ended: counts as progress, and an open `aliveTools` tool keeps the run alive. */
  toolStarted(toolCallId: string, toolName: string): void;
  toolEnded(toolCallId: string): void;
  /** The run settled: no more checks. Safe to call more than once. */
  stop(): void;
}

/**
 * Watches one run of a batch session. Every check (at most `HEARTBEAT_INTERVAL_MS`, and twice per watchdog period)
 * writes the heartbeat; a run with no progress for `watchdogMinutes` is hung. An open tool of `aliveTools` counts as
 * progress at every check: the final review inside `chain_report` or a subagent working in silence must not be killed,
 * and Pi gives no other sign that they are alive. Any other tool counts only when it starts, reports output
 * (`progress`, from `tool_execution_update`: bash streams its output) and ends, so a command that never ends and
 * prints nothing (a dev server, a test waiting on stdin) is caught like a stalled provider stream. A Pi whose event
 * loop is stuck stops writing the heartbeat, which the launcher catches.
 */
export function createRunWatchdog(options: RunWatchdogOptions, timers: Timers, clock: () => number): RunWatchdog {
  const watchdogMs = options.watchdogMinutes * MINUTE_MS;
  const checkMs = Math.min(HEARTBEAT_INTERVAL_MS, watchdogMs / 2);
  const aliveTools = new Set(options.aliveTools);
  /** Open tool calls by id, with their tool name. */
  const openTools = new Map<string, string>();
  let active = false;
  let interval: unknown;
  let lastProgressMs = 0;

  const stop = () => {
    if (!active) return;
    active = false;
    openTools.clear();
    timers.clearInterval(interval);
  };

  const check = () => {
    const nowMs = clock();
    if ([...openTools.values()].some((name) => aliveTools.has(name))) lastProgressMs = nowMs;
    if (nowMs - lastProgressMs >= watchdogMs) {
      stop();
      options.onHung();
      return;
    }
    options.onBeat(lastProgressMs);
  };

  return {
    start() {
      lastProgressMs = clock();
      if (active) return;
      active = true;
      options.onBeat(lastProgressMs);
      interval = timers.setInterval(check, checkMs);
    },
    progress() {
      if (active) lastProgressMs = clock();
    },
    toolStarted(toolCallId, toolName) {
      if (!active) return;
      openTools.set(toolCallId, toolName);
      lastProgressMs = clock();
    },
    toolEnded(toolCallId) {
      if (!active) return;
      openTools.delete(toolCallId);
      lastProgressMs = clock();
    },
    stop,
  };
}
