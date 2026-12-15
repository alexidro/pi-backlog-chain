import { describe, expect, it } from "vitest";
import {
  createWakeScheduler,
  isIgnoredSpecFile,
  isSpecChange,
  statusFor,
  transition,
  type ListeningEvent,
  type ListeningState,
  type Timers,
} from "../src/listening.ts";

const STATES: readonly ListeningState[] = ["listening", "selecting", "running", "closing", "paused"];
const EVENTS: readonly ListeningEvent[] = [
  { type: "select" },
  { type: "found" },
  { type: "empty" },
  { type: "run_started" },
  { type: "run_settled" },
  { type: "stop" },
];

/** Every (state, event) pair that changes the state; every other pair must leave it as it is. */
const CHANGES: ReadonlyArray<readonly [ListeningState, ListeningEvent["type"], ListeningState]> = [
  ["listening", "select", "selecting"],
  ["selecting", "found", "running"],
  ["selecting", "empty", "listening"],
  ["running", "run_settled", "closing"],
  ["running", "select", "selecting"],
  ["closing", "select", "selecting"],
  ["paused", "select", "selecting"],
  ["paused", "run_started", "running"],
  ["listening", "stop", "paused"],
  ["selecting", "stop", "paused"],
  ["running", "stop", "paused"],
  ["closing", "stop", "paused"],
];

describe("transition", () => {
  it.each(CHANGES)("%s + %s -> %s", (state, type, expected) => {
    expect(transition(state, { type } as ListeningEvent)).toBe(expected);
  });

  it("leaves the state unchanged for every other pair", () => {
    for (const state of STATES) {
      for (const event of EVENTS) {
        if (CHANGES.some(([from, type]) => from === state && type === event.type)) continue;
        expect(transition(state, event), `${state} + ${event.type}`).toBe(state);
      }
    }
  });

  it("follows the normal cycle and the return to listening", () => {
    let state: ListeningState = "paused";
    const run = (type: ListeningEvent["type"]) => (state = transition(state, { type } as ListeningEvent));

    expect(run("select")).toBe("selecting");
    expect(run("found")).toBe("running");
    expect(run("run_settled")).toBe("closing");
    expect(run("select")).toBe("selecting");
    expect(run("empty")).toBe("listening");
    expect(run("select")).toBe("selecting");
    expect(run("found")).toBe("running");
  });

  it("ignores a result or a settled run that does not match the state", () => {
    expect(transition("listening", { type: "found" })).toBe("listening");
    expect(transition("running", { type: "empty" })).toBe("running");
    expect(transition("closing", { type: "run_settled" })).toBe("closing");
  });
});

describe("statusFor", () => {
  it("is green while listening and while working", () => {
    expect(statusFor("listening")).toEqual({ text: "backlog chain listening...", color: "success" });
    for (const state of ["selecting", "running", "closing"] as const) {
      expect(statusFor(state)).toEqual({ text: "backlog chain running...", color: "success" });
    }
  });

  it("is grey when stopped", () => {
    expect(statusFor("paused")).toEqual({ text: "backlog chain paused", color: "dim" });
  });
});

describe("isIgnoredSpecFile", () => {
  it("ignores README.md and every file starting with an underscore", () => {
    expect(isIgnoredSpecFile("README.md")).toBe(true);
    expect(isIgnoredSpecFile("_template.md")).toBe(true);
    expect(isIgnoredSpecFile("_")).toBe(true);
  });

  it("keeps the other files", () => {
    expect(isIgnoredSpecFile("A-01.md")).toBe(false);
    expect(isIgnoredSpecFile("readme.md")).toBe(false);
    expect(isIgnoredSpecFile("A_01.md")).toBe(false);
  });
});

describe("isSpecChange", () => {
  it("accepts a spec file", () => {
    expect(isSpecChange("A-01.md")).toBe(true);
  });

  it("rejects ignored files and files that are not specs", () => {
    expect(isSpecChange("README.md")).toBe(false);
    expect(isSpecChange("_template.md")).toBe(false);
    expect(isSpecChange("notes.txt")).toBe(false);
    expect(isSpecChange("A-01.md.tmp")).toBe(false);
  });

  it("accepts a change without a file name", () => {
    expect(isSpecChange(null)).toBe(true);
  });
});

/** A fake clock: `advance` runs the timers that fall due, in time order. */
function fakeTimers() {
  let nowMs = 0;
  let nextHandle = 1;
  const pending = new Map<number, { at: number; callback: () => void; every?: number }>();

  const timers: Timers = {
    setTimeout: (callback, ms) => {
      const handle = nextHandle++;
      pending.set(handle, { at: nowMs + ms, callback });
      return handle;
    },
    clearTimeout: (handle) => void pending.delete(handle as number),
    setInterval: (callback, ms) => {
      const handle = nextHandle++;
      pending.set(handle, { at: nowMs + ms, callback, every: ms });
      return handle;
    },
    clearInterval: (handle) => void pending.delete(handle as number),
  };

  const advance = (ms: number) => {
    const end = nowMs + ms;
    for (;;) {
      const due = [...pending.entries()].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [handle, timer] = due;
      nowMs = timer.at;
      if (timer.every === undefined) pending.delete(handle);
      else timer.at += timer.every;
      timer.callback();
    }
    nowMs = end;
  };

  return { timers, advance, pendingCount: () => pending.size };
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

function scheduler() {
  const clock = fakeTimers();
  const wakes: string[] = [];
  const wake = createWakeScheduler(
    { debounceMs: 5 * SECOND, pollMs: 5 * MINUTE, onWake: (cause) => wakes.push(cause) },
    clock.timers,
  );
  return { ...clock, wake, wakes };
}

describe("createWakeScheduler", () => {
  it("wakes once, debounceMs after a change", () => {
    const { wake, wakes, advance } = scheduler();
    wake.start();

    wake.notifyChange("A-01.md");
    advance(5 * SECOND - 1);
    expect(wakes).toEqual([]);
    advance(1);
    expect(wakes).toEqual(["change"]);
    advance(4 * MINUTE);
    expect(wakes).toEqual(["change"]);
  });

  it("restarts the debounce at every change and wakes once after the last", () => {
    const { wake, wakes, advance } = scheduler();
    wake.start();

    wake.notifyChange("A-01.md");
    advance(3 * SECOND);
    wake.notifyChange("A-01.md");
    advance(3 * SECOND);
    wake.notifyChange("B-02.md");
    advance(4 * SECOND);
    expect(wakes).toEqual([]);
    advance(1 * SECOND);
    expect(wakes).toEqual(["change"]);
  });

  it("does not wake for ignored files and does not push back a pending wake-up", () => {
    const { wake, wakes, advance } = scheduler();
    wake.start();

    wake.notifyChange("README.md");
    wake.notifyChange("_template.md");
    advance(10 * SECOND);
    expect(wakes).toEqual([]);

    wake.notifyChange("A-01.md");
    advance(3 * SECOND);
    wake.notifyChange("README.md");
    advance(2 * SECOND);
    expect(wakes).toEqual(["change"]);
  });

  it("wakes after a change without a file name", () => {
    const { wake, wakes, advance } = scheduler();
    wake.start();

    wake.notifyChange(null);
    advance(5 * SECOND);
    expect(wakes).toEqual(["change"]);
  });

  it("polls every pollMs", () => {
    const { wake, wakes, advance } = scheduler();
    wake.start();

    advance(5 * MINUTE - 1);
    expect(wakes).toEqual([]);
    advance(1);
    expect(wakes).toEqual(["poll"]);
    advance(5 * MINUTE);
    expect(wakes).toEqual(["poll", "poll"]);
  });

  it("starts a single poll when started twice", () => {
    const { wake, wakes, advance } = scheduler();
    wake.start();
    wake.start();

    advance(5 * MINUTE);
    expect(wakes).toEqual(["poll"]);
  });

  it("stop clears the debounce and the poll, and calling it twice is safe", () => {
    const { wake, wakes, advance, pendingCount } = scheduler();
    wake.start();
    wake.notifyChange("A-01.md");
    expect(pendingCount()).toBe(2);

    wake.stop();
    wake.stop();

    expect(pendingCount()).toBe(0);
    advance(10 * MINUTE);
    expect(wakes).toEqual([]);
  });

  it("ignores changes before start and after stop", () => {
    const { wake, wakes, advance, pendingCount } = scheduler();

    wake.notifyChange("A-01.md");
    expect(pendingCount()).toBe(0);

    wake.start();
    wake.stop();
    wake.notifyChange("A-01.md");
    advance(10 * MINUTE);
    expect(pendingCount()).toBe(0);
    expect(wakes).toEqual([]);
  });

  it("can start again after stop", () => {
    const { wake, wakes, advance } = scheduler();
    wake.start();
    wake.stop();
    wake.start();

    wake.notifyChange("A-01.md");
    advance(5 * SECOND);
    expect(wakes).toEqual(["change"]);
  });
});
