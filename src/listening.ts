/** State of the chain's cycle (listening mode). Frozen is added with the freeze and thaw commands. */
export type ListeningState = "listening" | "selecting" | "running" | "closing" | "paused";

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
  /** The chain stops: an error, an aborted run, a cancelled switch. */
  | { readonly type: "stop" };

/**
 * The next state of the cycle. An event that does not apply to the current state leaves it unchanged. `select` from
 * `running` is `/backlog-chain-start` typed in a batch session whose run is paused or over: it closes the batch and
 * moves on. A wake-up of the listener is not an event: it is dropped by the caller unless the state is `listening`.
 */
export function transition(state: ListeningState, event: ListeningEvent): ListeningState {
  if (event.type === "stop") return "paused";
  switch (state) {
    case "paused":
      if (event.type === "select") return "selecting";
      if (event.type === "run_started") return "running";
      return state;
    case "listening":
      return event.type === "select" ? "selecting" : state;
    case "selecting":
      if (event.type === "found") return "running";
      if (event.type === "empty") return "listening";
      return state;
    case "running":
      if (event.type === "run_settled") return "closing";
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

/** The footer status of a state: green while the chain listens or works, grey when it is stopped. */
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
  }
}

/** True for the files of the specs folder that are not items: `README.md` and every `_*` file (see the spec). */
export function isIgnoredSpecFile(name: string): boolean {
  return name === "README.md" || name.startsWith("_");
}

/**
 * True when a change reported by the folder watcher can change the backlog: any `.md` file that is not ignored. A
 * change without a file name (some platforms do not give it) counts, since it may be anything.
 */
export function isSpecChange(filename: string | null): boolean {
  if (filename === null) return true;
  return filename.endsWith(".md") && !isIgnoredSpecFile(filename);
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
  readonly onWake: (cause: "change" | "poll") => void;
}

export interface WakeScheduler {
  /** Starts the fallback poll. Does nothing when already started. */
  start(): void;
  /** Reports a change seen by the watcher; relevant ones wake after the debounce. Ignored when not started. */
  notifyChange(filename: string | null): void;
  /** Clears the debounce and the poll. Safe to call more than once; no wake happens afterwards. */
  stop(): void;
}

/**
 * Wake-ups of the listening chain: one `change` wake-up `debounceMs` after the last relevant change (a file still
 * being written keeps pushing it back), and a `poll` wake-up every `pollMs` that recovers changes the watcher missed.
 */
export function createWakeScheduler(options: WakeSchedulerOptions, timers: Timers): WakeScheduler {
  let active = false;
  let debounce: unknown;
  let poll: unknown;
  let debouncing = false;

  const clearDebounce = () => {
    if (!debouncing) return;
    timers.clearTimeout(debounce);
    debouncing = false;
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
    stop() {
      if (!active) return;
      active = false;
      clearDebounce();
      timers.clearInterval(poll);
    },
  };
}
