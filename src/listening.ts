import { isSpecFileName } from "./files.ts";

/** State of the chain's cycle (listening mode). */
export type ListeningState = "listening" | "selecting" | "running" | "closing" | "paused" | "frozen";

export type ListeningEvent =
  /** A selection is asked for: `/backlog-chain-start`, a wake-up of the listener, or the next step after a batch. */
  | { readonly type: "select" }
  /** The selection found ready items and a session is opened for them. */
  | { readonly type: "found" }
  /** The selection found no ready items. */
  | { readonly type: "empty" }
  /** A run starts in a paused batch session: the operator wrote to the agent. */
  | { readonly type: "run_started" }
  /** The run of the batch session settled and its items are closed. */
  | { readonly type: "run_settled" }
  /** The chain stops: an error, an aborted run, a cancelled switch, a stop requested with `/backlog-chain-stop`. */
  | { readonly type: "stop" }
  /** `/backlog-chain-freeze` interrupts the batch session's work, running or paused with Escape. */
  | { readonly type: "freeze" }
  /** `/backlog-chain-thaw` reopened the frozen session: its work goes on. */
  | { readonly type: "thaw" }
  /** The freeze file is gone without a thaw: the operator deleted it to give up the frozen session. */
  | { readonly type: "freeze_removed" };

/**
 * The next state of the cycle. An event that does not apply to the current state leaves it unchanged. `select` from
 * `running` is `/backlog-chain-start` typed in a batch session whose run is paused or over: it closes the batch and
 * moves on. A wake-up of the listener is not an event: it is dropped by the caller unless the state is `listening`.
 * `frozen` is left only by `thaw`, or by `freeze_removed` when the freeze file is found gone (the chain is then
 * paused): the freeze file on disk is the truth, so a stop or a run the operator starts by writing to the agent
 * leaves it frozen.
 */
export function transition(state: ListeningState, event: ListeningEvent): ListeningState {
  if (state === "frozen") {
    if (event.type === "thaw") return "running";
    return event.type === "freeze_removed" ? "paused" : state;
  }
  if (event.type === "stop") return "paused";
  switch (state) {
    case "paused":
      if (event.type === "select") return "selecting";
      if (event.type === "run_started") return "running";
      if (event.type === "freeze") return "frozen";
      return state;
    case "listening":
      return event.type === "select" ? "selecting" : state;
    case "selecting":
      if (event.type === "found") return "running";
      if (event.type === "empty") return "listening";
      return state;
    case "running":
      if (event.type === "run_settled") return "closing";
      if (event.type === "freeze") return "frozen";
      return event.type === "select" ? "selecting" : state;
    case "closing":
      return event.type === "select" ? "selecting" : state;
  }
}

export interface StatusLine {
  readonly text: string;
  /** Theme color name: `success` is green, `dim` is grey. */
  readonly color: "success" | "dim";
}

/** The footer status of a state: green while the chain listens or works, grey when it is stopped or frozen. */
export function statusFor(state: ListeningState): StatusLine {
  switch (state) {
    case "listening":
      return { text: "backlog chain listening...", color: "success" };
    case "selecting":
    case "running":
    case "closing":
      return { text: "backlog chain running...", color: "success" };
    case "paused":
      return { text: "backlog chain paused", color: "dim" };
    case "frozen":
      return { text: "backlog chain frozen", color: "dim" };
  }
}

/**
 * True when a change reported by the folder watcher can change the backlog: a spec file (`isSpecFileName`). A
 * change without a file name (some platforms do not give it) counts, since it may be anything.
 */
export function isSpecChange(filename: string | null): boolean {
  if (filename === null) return true;
  return isSpecFileName(filename);
}

/** The timer functions the scheduler uses, so tests pass a fake clock. */
export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface WakeSchedulerOptions {
  /** Quiet time after the last change before waking, in milliseconds. */
  readonly debounceMs: number;
  /** Period of the fallback poll, in milliseconds. */
  readonly pollMs: number;
  readonly onWake: (cause: "change" | "poll" | "retry") => void;
}

export interface WakeScheduler {
  /** Starts the fallback poll. Does nothing when already started. */
  start(): void;
  /** Reports a change seen by the watcher; relevant ones wake after the debounce. Ignored when not started. */
  notifyChange(filename: string | null): void;
  /**
   * Sets the one `retry` wake-up `delayMs` from now (the earliest retry time of a failed item), replacing an earlier
   * one; undefined clears it. Ignored when not started.
   */
  wakeAfter(delayMs: number | undefined): void;
  /** Clears the debounce, the poll and the retry wake-up. Safe to call more than once; no wake happens afterwards. */
  stop(): void;
}

/**
 * Wake-ups of the listening chain: one `change` wake-up `debounceMs` after the last relevant change (a file still
 * being written keeps pushing it back), a `poll` wake-up every `pollMs` that recovers changes the watcher missed, and
 * one `retry` wake-up when a failed item's retry time comes (`wakeAfter`).
 */
export function createWakeScheduler(options: WakeSchedulerOptions, timers: Timers): WakeScheduler {
  let active = false;
  let debounce: unknown;
  let poll: unknown;
  let debouncing = false;
  let retry: unknown;
  let retrying = false;

  const clearDebounce = () => {
    if (!debouncing) return;
    timers.clearTimeout(debounce);
    debouncing = false;
  };

  const clearRetry = () => {
    if (!retrying) return;
    timers.clearTimeout(retry);
    retrying = false;
  };

  return {
    start() {
      if (active) return;
      active = true;
      poll = timers.setInterval(() => options.onWake("poll"), options.pollMs);
    },
    notifyChange(filename) {
      if (!active || !isSpecChange(filename)) return;
      clearDebounce();
      debouncing = true;
      debounce = timers.setTimeout(() => {
        debouncing = false;
        options.onWake("change");
      }, options.debounceMs);
    },
    wakeAfter(delayMs) {
      if (!active) return;
      clearRetry();
      if (delayMs === undefined) return;
      retrying = true;
      retry = timers.setTimeout(() => {
        retrying = false;
        options.onWake("retry");
      }, delayMs);
    },
    stop() {
      if (!active) return;
      active = false;
      clearDebounce();
      clearRetry();
      timers.clearInterval(poll);
    },
  };
}
