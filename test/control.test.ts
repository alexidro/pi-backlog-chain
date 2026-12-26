import { describe, expect, it } from "vitest";
import {
  appendNote,
  emptyQueueOutcome,
  fileExists,
  freezeFileName,
  freezePath,
  freezeRecord,
  freezeRefusal,
  invalidFreezeMessage,
  isFrozenSession,
  isSameQuotaWait,
  isSessionFilePath,
  isThawOf,
  noteDelivery,
  noteEntry,
  noteMessage,
  notesPath,
  openItems,
  parseFreeze,
  parseStopFlag,
  readFreeze,
  readNotes,
  readStopFlag,
  removeFreeze,
  removeStopFlag,
  resumeOffer,
  serializeFreeze,
  serializeStopFlag,
  settledRunGoesOn,
  shutdownKeepsLock,
  stepControl,
  stopAction,
  stopFileName,
  stopKeepsLock,
  stopPath,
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
  type FreezeRecord,
  type QuotaFreeze,
  type StepControlInput,
  type StopFlag,
  type ThawView,
} from "../src/control.ts";
import type { ChainPaths } from "../src/files.ts";
import { setItemState } from "../src/state.ts";
import { memoryFs, stateWith } from "./helpers.ts";

const paths: ChainPaths = { root: "/p", configDir: ".pi" };
const T0 = "2026-12-11T19:30:00.000Z";
const T1 = "2026-12-11T20:00:00.000Z";
const SESSION_FILE = "/home/op/.pi/agent/sessions/p/2026-12-11_abc.jsonl";

const record = (overrides: Partial<FreezeRecord> = {}): FreezeRecord => ({
  ...freezeRecord(
    { sessionId: "abc", sessionFile: SESSION_FILE, batch: ["A-1", "A-2"], phase: "working", frozenAt: T1, pid: 4242 },
    stateWith({ "A-1": "in_progress", "A-2": "in_progress" }),
  ),
  ...overrides,
});

const flag: StopFlag = { version: 1, requestedAt: T1, pid: 4242 };
const quota: QuotaFreeze = { cause: "429 rate_limit_error", wakeAt: "2026-12-11T20:30:00.000Z", source: "poll" };

describe("control file paths", () => {
  it("keeps the freeze file, the stop flag and the notes under <configDir>/chain/", () => {
    expect(freezePath(paths)).toBe("/p/.pi/chain/freeze.json");
    expect(stopPath(paths)).toBe("/p/.pi/chain/stop");
    expect(notesPath(paths, "A-1")).toBe("/p/.pi/chain/notes/A-1.md");
    expect(freezeFileName(paths)).toBe(".pi/chain/freeze.json");
    expect(stopFileName(paths)).toBe(".pi/chain/stop");
  });
});

describe("parseFreeze", () => {
  it("accepts what serializeFreeze writes, with or without a thaw request and notes", () => {
    const full = withFrozenNote(withThawRequest(record(), 99), { at: T1, text: "use the v2 API" });

    expect(parseFreeze(serializeFreeze(record()))).toEqual({ ok: true, value: record() });
    expect(parseFreeze(serializeFreeze(full))).toEqual({ ok: true, value: full });
  });

  it("records the session id and file, the items with their stored state, the phase, the time and the process", () => {
    expect(JSON.parse(serializeFreeze(record()))).toEqual({
      version: 1,
      sessionId: "abc",
      sessionFile: SESSION_FILE,
      items: [
        { id: "A-1", state: { status: "in_progress", attempts: 1, updatedAt: T0 } },
        { id: "A-2", state: { status: "in_progress", attempts: 1, updatedAt: T0 } },
      ],
      phase: "working",
      frozenAt: T1,
      pid: 4242,
      notes: [],
    });
  });

  it("accepts an item without a stored state", () => {
    const text = serializeFreeze(record({ items: [{ id: "A-1", state: null }] }));

    expect(parseFreeze(text).ok).toBe(true);
  });

  it("rejects text that is not JSON or not a version 1 object", () => {
    expect(parseFreeze("{").ok).toBe(false);
    expect(parseFreeze("[]")).toEqual({ ok: false, errors: ["must be an object with version 1"] });
    expect(parseFreeze(JSON.stringify({ ...record(), version: 2 }))).toEqual({
      ok: false,
      errors: ["must be an object with version 1"],
    });
  });

  it("lists every invalid field", () => {
    const raw = {
      version: 1,
      sessionId: "",
      sessionFile: 3,
      items: [{ id: "not an id", state: null }, { id: "A-1", state: { status: "lost", attempts: 1, updatedAt: T0 } }],
      phase: "sleeping",
      frozenAt: "yesterday",
      pid: -1,
      notes: [{ at: T1, text: "" }],
      thawRequestedBy: "me",
    };

    expect(parseFreeze(JSON.stringify(raw))).toEqual({
      ok: false,
      errors: [
        "sessionId must be a non-empty string",
        "sessionFile must be a non-empty string",
        "items[0].id must be an item id",
        "items[1].state: A-1.status must be one of in_progress, done, built_awaiting_check, blocked_decision, failed",
        "phase must be one of working, verifying, paused",
        "frozenAt must be an ISO timestamp",
        "pid must be a positive integer",
        "notes[0].text must be a non-empty string",
        "thawRequestedBy must be a positive integer",
      ],
    });
  });

  it("rejects a session file that is not an absolute .jsonl path", () => {
    for (const sessionFile of ["sessions/abc.jsonl", "/home/op/abc.json", "../abc.jsonl"]) {
      expect(parseFreeze(serializeFreeze(record({ sessionFile }))), sessionFile).toEqual({
        ok: false,
        errors: ["sessionFile must be an absolute path to a .jsonl file"],
      });
    }
  });

  it("accepts the quota of an automatic freeze and lists what is wrong in one", () => {
    const frozen = record({ quota: { ...quota, model: "anthropic/claude-sonnet-4-5" } });
    expect(parseFreeze(serializeFreeze(frozen))).toEqual({ ok: true, value: frozen });

    const raw = { ...record(), quota: { cause: "", wakeAt: "later", source: "guess", model: 3, thaws: -1 } };
    expect(parseFreeze(JSON.stringify(raw))).toEqual({
      ok: false,
      errors: [
        "quota.cause must be a non-empty string",
        "quota.wakeAt must be an ISO timestamp",
        "quota.source must be one of error, weekly, poll",
        "quota.model must be a non-empty string",
        "quota.thaws must be a non-negative integer",
      ],
    });
    expect(parseFreeze(JSON.stringify({ ...record(), quota: "soon" }))).toEqual({ ok: false, errors: ["quota must be an object"] });
  });

  it("rejects items and notes that are not arrays", () => {
    const raw = { ...record(), items: {}, notes: "x" };

    expect(parseFreeze(JSON.stringify(raw))).toEqual({
      ok: false,
      errors: ["items must be an array", "notes must be an array"],
    });
  });
});

describe("parseStopFlag", () => {
  it("accepts what serializeStopFlag writes", () => {
    expect(parseStopFlag(serializeStopFlag(flag))).toEqual({ ok: true, value: flag });
  });

  it("rejects a flag that is empty, not JSON or has invalid fields", () => {
    expect(parseStopFlag("").ok).toBe(false);
    expect(parseStopFlag("{}")).toEqual({ ok: false, errors: ["must be an object with version 1"] });
    expect(parseStopFlag(JSON.stringify({ version: 1, requestedAt: "now", pid: 0 }))).toEqual({
      ok: false,
      errors: ["requestedAt must be an ISO timestamp", "pid must be a positive integer"],
    });
  });
});

describe("reading and writing the control files", () => {
  it("reads a missing freeze file as absent, a valid one as present and a malformed one as invalid", async () => {
    const { fs, files } = memoryFs();

    expect(await readFreeze(fs, paths)).toEqual({ kind: "absent" });
    await writeFreeze(fs, paths, record());
    expect(await readFreeze(fs, paths)).toEqual({ kind: "present", value: record() });
    files.set(freezePath(paths), "{ not json");
    expect((await readFreeze(fs, paths)).kind).toBe("invalid");
    expect(await removeFreeze(fs, paths)).toBe(true);
    expect(await readFreeze(fs, paths)).toEqual({ kind: "absent" });
  });

  it("writes the freeze file atomically: a temporary file renamed over the target", async () => {
    const { fs, ops } = memoryFs();
    await writeFreeze(fs, paths, record());

    expect(ops.filter((op) => op.op === "write" || op.op === "rename")).toEqual([
      { op: "write", path: "/p/.pi/chain/.freeze.json.tmp" },
      { op: "rename", from: "/p/.pi/chain/.freeze.json.tmp", to: "/p/.pi/chain/freeze.json" },
    ]);
  });

  it("never leaves a partial freeze file when the write fails", async () => {
    const { fs, files } = memoryFs({}, { write: "/p/.pi/chain/.freeze.json.tmp" });

    await expect(writeFreeze(fs, paths, record())).rejects.toThrow("write failed");
    expect(files.has(freezePath(paths))).toBe(false);
  });

  it("writes, reads and removes the stop flag atomically", async () => {
    const { fs, files, ops } = memoryFs();

    expect(await readStopFlag(fs, paths)).toEqual({ kind: "absent" });
    await writeStopFlag(fs, paths, flag);
    expect(await readStopFlag(fs, paths)).toEqual({ kind: "present", value: flag });
    expect(ops).toContainEqual({ op: "rename", from: "/p/.pi/chain/.stop.tmp", to: "/p/.pi/chain/stop" });
    files.set(stopPath(paths), "stop");
    expect((await readStopFlag(fs, paths)).kind).toBe("invalid");
    expect(await removeStopFlag(fs, paths)).toBe(true);
    expect(await removeStopFlag(fs, paths)).toBe(false);
  });

  it("tells whether a file exists without reading it", async () => {
    const { fs } = memoryFs({ [SESSION_FILE]: "{}" });

    expect(await fileExists(fs, SESSION_FILE)).toBe(true);
    expect(await fileExists(fs, `${SESSION_FILE}.old`)).toBe(false);
    expect(await fileExists(fs, "/nowhere/session.jsonl")).toBe(false);
  });
});

describe("freeze record", () => {
  it("lists the open items of the batch from the state", () => {
    const state = stateWith({ "A-1": "done", "A-2": "in_progress", "B-1": "in_progress" });

    expect(openItems(state, ["A-1", "A-2"])).toEqual(["A-2"]);
    expect(openItems(state, ["A-1"])).toEqual([]);
  });

  it("stores null for a batch item the state does not know", () => {
    const frozen = freezeRecord(
      { sessionId: "abc", sessionFile: SESSION_FILE, batch: ["A-1", "X-9"], phase: "paused", frozenAt: T1, pid: 1 },
      stateWith({ "A-1": "in_progress" }),
    );

    expect(frozen.items).toEqual([
      { id: "A-1", state: { status: "in_progress", attempts: 1, updatedAt: T0 } },
      { id: "X-9", state: null },
    ]);
  });

  it("rewrites the item states after the work stopped, keeping everything else", () => {
    const before = withFrozenNote(record({ phase: "verifying" }), { at: T1, text: "note" });
    const committed = setItemState(stateWith({ "A-2": "in_progress" }), "A-1", {
      status: "done",
      attempts: 1,
      updatedAt: T1,
      commit: "abc123",
    });

    expect(withFreshItems(before, committed)).toEqual({
      ...before,
      items: [
        { id: "A-1", state: { status: "done", attempts: 1, updatedAt: T1, commit: "abc123" } },
        { id: "A-2", state: { status: "in_progress", attempts: 1, updatedAt: T0 } },
      ],
    });
  });

  it("adds and removes the thaw request", () => {
    const requested = withThawRequest(record(), 77);

    expect(requested.thawRequestedBy).toBe(77);
    expect(withoutThawRequest(requested)).toEqual(record());
    expect("thawRequestedBy" in withoutThawRequest(requested)).toBe(false);
  });
});

describe("isSameQuotaWait", () => {
  const present = (value: FreezeRecord): ControlFile<FreezeRecord> => ({ kind: "present", value });

  it("is true while the same session still waits for its quota", () => {
    expect(isSameQuotaWait(present(record({ quota })), "abc")).toBe(true);
  });

  it("is false once the chain was thawed, is being thawed, was given up or was frozen again", () => {
    expect(isSameQuotaWait({ kind: "absent" }, "abc")).toBe(false);
    expect(isSameQuotaWait({ kind: "invalid", errors: ["bad"] }, "abc")).toBe(false);
    expect(isSameQuotaWait(present(withThawRequest(record({ quota }), 99)), "abc")).toBe(false);
    expect(isSameQuotaWait(present(record()), "abc")).toBe(false);
    expect(isSameQuotaWait(present(record({ quota, sessionId: "other" })), "abc")).toBe(false);
  });
});

describe("isThawOf and isFrozenSession", () => {
  it("is a thaw only for the frozen session's file and the process that asked for it", () => {
    const requested = withThawRequest(record(), 77);

    expect(isThawOf(requested, SESSION_FILE, 77)).toBe(true);
    expect(isThawOf(requested, SESSION_FILE, 78)).toBe(false);
    expect(isThawOf(requested, "/other.jsonl", 77)).toBe(false);
    expect(isThawOf(requested, undefined, 77)).toBe(false);
  });

  it("is not a thaw when the frozen session is reopened by hand, without a thaw request", () => {
    expect(isThawOf(record(), SESSION_FILE, 4242)).toBe(false);
    expect(isFrozenSession(record(), SESSION_FILE)).toBe(true);
    expect(isFrozenSession(record(), "/other.jsonl")).toBe(false);
    expect(isFrozenSession(record(), undefined)).toBe(false);
  });
});

describe("thawResumeMessage", () => {
  it("restarts the work on the open items and says to report again a verification that was cut off", () => {
    const text = thawResumeMessage(record({ phase: "verifying" }), ["A-2"]);

    expect(text).toContain("frozen with /backlog-chain-freeze while the extension was verifying a reported item");
    expect(text).toContain("Still to report: A-2.");
    expect(text).toContain("call `chain_report` again for that item");
    expect(text).not.toContain("Operator notes");
  });

  it("ends the turn when every item was recorded while frozen, so the chain goes on with the next batch", () => {
    const text = thawResumeMessage(record({ phase: "paused" }), []);

    expect(text).toContain("while the batch was paused");
    expect(text).toContain("end your turn now");
    expect(text).toContain("next batch");
    expect(text).not.toContain("Still to report");
  });

  it("says the chain thawed itself after a quota block", () => {
    const text = thawResumeMessage(record({ quota }), ["A-1"]);

    expect(text).toContain("The chain thawed this session by itself: a quota block froze it while you were working (429 rate_limit_error)");
    expect(text).toContain("Still to report: A-1.");
  });

  it("includes the notes given while frozen", () => {
    const frozen = withFrozenNote(withFrozenNote(record(), { at: T1, text: "use the v2 API" }), { at: T1, text: "two\nlines" });

    expect(thawResumeMessage(frozen, ["A-1"])).toContain(
      "Operator notes given while the chain was frozen (they are also saved with the items):\n\n- use the v2 API\n- two\n  lines",
    );
  });
});

describe("notes", () => {
  it("formats one timestamped entry", () => {
    expect(noteEntry(T1, "  keep the old flag  \n")).toBe(`## ${T1}\n\nkeep the old flag\n`);
  });

  it("appends entries to the item's notes file atomically", async () => {
    const { fs, files, ops } = memoryFs();
    await appendNote(fs, paths, "A-1", T0, "first");
    await appendNote(fs, paths, "A-1", T1, "second");

    expect(files.get(notesPath(paths, "A-1"))).toBe(`## ${T0}\n\nfirst\n\n## ${T1}\n\nsecond\n`);
    expect(ops.filter((op) => op.op === "write").map((op) => (op as { path: string }).path)).toEqual([
      "/p/.pi/chain/notes/.A-1.md.tmp",
      "/p/.pi/chain/notes/.A-1.md.tmp",
    ]);
  });

  it("reads the notes of the items that have any", async () => {
    const { fs } = memoryFs({ [notesPath(paths, "A-1")]: "## t\n\nx\n", [notesPath(paths, "A-2")]: "  \n" });

    expect(await readNotes(fs, paths, ["A-1", "A-2", "A-3"])).toEqual(new Map([["A-1", "## t\n\nx\n"]]));
  });

  it("names the items and the command in the delivered message", () => {
    expect(noteMessage(["A-1", "A-2"], " use v2 ")).toBe("Operator note for A-1, A-2 (/backlog-chain-note): use v2");
  });
});

const view = (overrides: Partial<ChainView> = {}): ChainView => ({
  marker: "batch",
  chainActive: true,
  state: "running",
  switching: false,
  freezing: false,
  ...overrides,
});

describe("freezeRefusal", () => {
  it("allows a live batch session that works or is paused with Escape", () => {
    expect(freezeRefusal(view(), SESSION_FILE)).toBeUndefined();
    expect(freezeRefusal(view({ state: "paused" }), SESSION_FILE)).toBeUndefined();
  });

  it("refuses a second freeze, also while the first one is still writing the freeze file", () => {
    expect(freezeRefusal(view({ state: "frozen", chainActive: false }), SESSION_FILE)).toContain("already frozen");
    expect(freezeRefusal(view({ freezing: true }), SESSION_FILE)).toBe("the chain is already being frozen");
  });

  it("refuses while listening and points to stop", () => {
    expect(freezeRefusal(view({ marker: "listening", chainActive: false, state: "listening" }), SESSION_FILE)).toContain(
      "/backlog-chain-stop",
    );
  });

  it("refuses while the chain switches sessions", () => {
    expect(freezeRefusal(view({ switching: true }), SESSION_FILE)).toContain("opening its next session");
    expect(freezeRefusal(view({ state: "closing" }), SESSION_FILE)).toContain("moving to its next session");
    expect(freezeRefusal(view({ state: "selecting" }), SESSION_FILE)).toContain("moving to its next session");
  });

  it("refuses outside a live batch session: ordinary, analysis, reopened", () => {
    for (const refused of [
      view({ marker: undefined, chainActive: false, state: "paused" }),
      view({ marker: "analysis", chainActive: false, state: "paused" }),
      view({ chainActive: false, state: "paused" }),
    ]) {
      expect(freezeRefusal(refused, SESSION_FILE)).toContain("no chain batch works in this session");
    }
  });

  it("refuses a session that is not saved to a file", () => {
    expect(freezeRefusal(view(), undefined)).toContain("not saved to a file");
  });

  it("refuses a session file that thaw could not reopen: not absolute, or not .jsonl", () => {
    expect(freezeRefusal(view(), "abc.jsonl")).toContain("not an absolute .jsonl path");
    expect(freezeRefusal(view(), "/home/op/abc.json")).toContain("not an absolute .jsonl path");
  });
});

describe("isSessionFilePath", () => {
  it("accepts only an absolute path to a .jsonl file", () => {
    expect(isSessionFilePath(SESSION_FILE)).toBe(true);
    expect(isSessionFilePath("abc.jsonl")).toBe(false);
    expect(isSessionFilePath("/home/op/abc.jsonl.bak")).toBe(false);
  });
});

describe("settledRunGoesOn", () => {
  it("lets a settled run of a live batch close it and move on", () => {
    expect(settledRunGoesOn(view())).toBe(true);
    expect(settledRunGoesOn(view({ state: "paused" }))).toBe(true);
  });

  it("holds the batch while a freeze typed as the run ended writes its file, so no next batch races with it", () => {
    expect(settledRunGoesOn(view({ freezing: true }))).toBe(false);
  });

  it("holds a frozen batch and one the chain no longer works from", () => {
    expect(settledRunGoesOn(view({ state: "frozen", chainActive: false }))).toBe(false);
    expect(settledRunGoesOn(view({ chainActive: false, state: "paused" }))).toBe(false);
    expect(settledRunGoesOn(view({ marker: "listening" }))).toBe(false);
  });
});

describe("stepControl", () => {
  const absent = { kind: "absent" } as const;
  const frozenFile: ControlFile<FreezeRecord> = { kind: "present", value: record() };
  const stopFile: ControlFile<StopFlag> = { kind: "present", value: flag };
  const input = (overrides: Partial<StepControlInput> = {}): StepControlInput => ({
    command: "/backlog-chain-start",
    relaunch: false,
    dispatchedByChain: false,
    state: "paused",
    freezing: false,
    freeze: absent,
    stop: absent,
    ...overrides,
  });
  const next = (overrides: Partial<StepControlInput> = {}) =>
    input({ command: "/backlog-chain-next", dispatchedByChain: true, state: "closing", ...overrides });

  it("runs a step when no control file is there", () => {
    expect(stepControl(input(), paths)).toEqual({ kind: "run", removeStopFlag: false });
    expect(stepControl(next(), paths)).toEqual({ kind: "run", removeStopFlag: false });
  });

  it("refuses every step while a freeze writes its file, without pausing the batch it freezes", () => {
    for (const step of [input({ state: "running" }), next()]) {
      expect(stepControl({ ...step, freezing: true }, paths)).toEqual({
        kind: "refuse",
        message: `${step.command} refused: the chain is being frozen; run /backlog-chain-thaw to resume it`,
        pause: false,
      });
    }
  });

  it("refuses every step of a frozen chain; a dispatched one pauses this process unless it is the frozen one", () => {
    const message = "/backlog-chain-next refused: the chain is frozen; run /backlog-chain-thaw to resume the frozen session";
    expect(stepControl(next({ freeze: frozenFile }), paths)).toEqual({ kind: "refuse", message, pause: true });
    expect(stepControl(next({ freeze: frozenFile, state: "frozen" }), paths)).toEqual({ kind: "refuse", message, pause: false });
    expect(stepControl(input({ freeze: frozenFile }), paths)).toMatchObject({ kind: "refuse", pause: false });
  });

  it("keeps a listening chain listening when a freeze refuses its wake-up", () => {
    expect(stepControl(next({ state: "listening", freeze: frozenFile }), paths)).toEqual({
      kind: "refuse",
      message:
        "/backlog-chain-next refused: the chain is frozen; run /backlog-chain-thaw to resume the frozen session; still listening",
      pause: false,
    });
  });

  it("runs the step of an instance whose frozen session was given up, once its state is paused again", () => {
    expect(stepControl(input({ state: "paused" }), paths)).toEqual({ kind: "run", removeStopFlag: false });
  });

  it("stops the chain on a malformed freeze file", () => {
    expect(stepControl(input({ freeze: { kind: "invalid", errors: ["bad"] } }), paths)).toEqual({
      kind: "stop_chain",
      message: invalidFreezeMessage(paths, ["bad"]),
    });
  });

  it("lets start remove the stop flag, even a malformed one", () => {
    expect(stepControl(input({ stop: stopFile }), paths)).toEqual({ kind: "run", removeStopFlag: true });
    expect(stepControl(input({ stop: { kind: "invalid", errors: ["bad"] } }), paths)).toEqual({ kind: "run", removeStopFlag: true });
  });

  it("refuses next after a stop: typed, it only says so; dispatched, it pauses the chain", () => {
    expect(stepControl(next({ dispatchedByChain: false, stop: stopFile }), paths)).toEqual({
      kind: "refuse",
      message: "/backlog-chain-next refused: the chain was stopped with /backlog-chain-stop; run /backlog-chain-start to start it again",
      pause: false,
    });
    expect(stepControl(next({ stop: stopFile }), paths)).toEqual({
      kind: "refuse",
      message: "Chain stopped with /backlog-chain-stop: no new session is started. Run /backlog-chain-start to start it again",
      pause: true,
    });
  });

  it("keeps the stop flag on a relaunch by the launcher", () => {
    expect(stepControl(input({ relaunch: true, stop: stopFile }), paths)).toEqual({
      kind: "refuse",
      message: "The launcher relaunched Pi, but the chain was stopped with /backlog-chain-stop: run /backlog-chain-start to start it again",
      pause: false,
    });
    expect(stepControl(input({ relaunch: true }), paths)).toEqual({ kind: "run", removeStopFlag: false });
  });

  it("resumes the wait of a quota freeze on a relaunch, and refuses any other start while frozen", () => {
    const quotaFrozen: ControlFile<FreezeRecord> = { kind: "present", value: record({ quota }) };

    expect(stepControl(input({ relaunch: true, freeze: quotaFrozen }), paths)).toEqual({ kind: "quota_wait", quota });
    expect(stepControl(input({ relaunch: true, freeze: frozenFile }), paths)).toMatchObject({ kind: "refuse" });
    expect(stepControl(input({ freeze: quotaFrozen }), paths)).toMatchObject({ kind: "refuse" });
  });

  it("stops the chain on a malformed stop flag met by next", () => {
    expect(stepControl(next({ stop: { kind: "invalid", errors: ["bad"] } }), paths)).toEqual({
      kind: "stop_chain",
      message: "invalid .pi/chain/stop (bad); /backlog-chain-start removes it",
    });
  });
});

describe("stopAction", () => {
  it("pauses a listening chain at once", () => {
    expect(stopAction(view({ marker: "listening", chainActive: false, state: "listening" }), false)).toBe("pause_now");
  });

  it("lets a working, paused or opening batch session finish first", () => {
    expect(stopAction(view(), false)).toBe("after_session");
    expect(stopAction(view({ state: "paused" }), false)).toBe("after_session");
    expect(stopAction(view({ marker: undefined, chainActive: false, state: "selecting", switching: true }), false)).toBe(
      "after_session",
    );
  });

  it("marks a frozen chain to stop after its thawed session, from any session", () => {
    expect(stopAction(view({ marker: undefined, chainActive: false, state: "paused" }), true)).toBe("after_thaw");
  });

  it("does nothing when no chain runs in this process", () => {
    expect(stopAction(view({ marker: undefined, chainActive: false, state: "paused" }), false)).toBe("not_running");
    expect(stopAction(view({ chainActive: false, state: "paused" }), false)).toBe("not_running");
    expect(stopAction(view({ marker: "analysis", chainActive: false, state: "paused" }), false)).toBe("not_running");
  });
});

describe("noteDelivery", () => {
  it("steers a running agent and queues for the next run of a batch paused with Escape", () => {
    expect(noteDelivery(view(), false, false)).toBe("steer");
    expect(noteDelivery(view({ state: "paused" }), false, true)).toBe("next_turn");
  });

  it("keeps the note for the thaw of a frozen chain, from any session", () => {
    expect(noteDelivery(view({ marker: undefined, chainActive: false, state: "paused" }), true, true)).toBe("for_thaw");
    expect(noteDelivery(view({ state: "frozen", chainActive: false }), true, true)).toBe("for_thaw");
  });

  it("refuses when no batch runs here and none is frozen", () => {
    expect(noteDelivery(view({ marker: "listening", chainActive: false, state: "listening" }), false, true)).toBeUndefined();
    expect(noteDelivery(view({ chainActive: false, state: "paused" }), false, true)).toBeUndefined();
    expect(noteDelivery(view({ state: "closing" }), false, true)).toBeUndefined();
    expect(noteDelivery(view({ state: "frozen", chainActive: false }), false, true)).toBeUndefined();
  });
});

describe("emptyQueueOutcome", () => {
  it("listens when the queue ends empty and no stop was typed meanwhile", () => {
    expect(emptyQueueOutcome({ kind: "absent" })).toBe("listen");
  });

  it("pauses when /backlog-chain-stop was typed while the step ran", () => {
    expect(emptyQueueOutcome({ kind: "present", value: flag })).toBe("pause");
  });

  it("pauses on a malformed stop flag, which /backlog-chain-start removes", () => {
    expect(emptyQueueOutcome({ kind: "invalid", errors: ["bad"] })).toBe("pause");
  });
});

describe("stopKeepsLock", () => {
  it("keeps the lock of a frozen chain", () => {
    expect(stopKeepsLock("frozen", false)).toBe(true);
  });

  it("keeps the lock while the freeze file is being written, before the state is frozen", () => {
    expect(stopKeepsLock("paused", true)).toBe(true);
    expect(stopKeepsLock("running", true)).toBe(true);
  });

  it("gives the lock back otherwise", () => {
    expect(stopKeepsLock("running", false)).toBe(false);
    expect(stopKeepsLock("paused", false)).toBe(false);
  });
});

describe("shutdownKeepsLock", () => {
  const present = (pid: number): ControlFile<FreezeRecord> => ({ kind: "present", value: record({ pid }) });
  const input = (overrides: Partial<Parameters<typeof shutdownKeepsLock>[0]> = {}) => ({
    reason: "resume",
    state: "paused" as const,
    thawing: false,
    freeze: { kind: "absent" } as ControlFile<FreezeRecord>,
    pid: 4242,
    ...overrides,
  });

  it("keeps the lock for the chain's own new session and gives it back on a quit", () => {
    expect(shutdownKeepsLock(input({ reason: "new" }))).toBe(true);
    expect(shutdownKeepsLock(input({ reason: "quit", state: "frozen", freeze: present(4242) }))).toBe(false);
  });

  it("keeps it across the replacement of a frozen or thawing session", () => {
    expect(shutdownKeepsLock(input({ state: "frozen" }))).toBe(true);
    expect(shutdownKeepsLock(input({ thawing: true }))).toBe(true);
  });

  it("keeps it when leaving a later session while the freeze file names this process", () => {
    expect(shutdownKeepsLock(input({ reason: "resume", freeze: present(4242) }))).toBe(true);
    expect(shutdownKeepsLock(input({ reason: "fork", freeze: present(4242) }))).toBe(true);
  });

  it("gives it back when the freeze file names another process, is absent or invalid", () => {
    expect(shutdownKeepsLock(input({ freeze: present(7) }))).toBe(false);
    expect(shutdownKeepsLock(input())).toBe(false);
    expect(shutdownKeepsLock(input({ freeze: { kind: "invalid", errors: ["bad"] } }))).toBe(false);
  });
});

describe("thawRefusal", () => {
  const thawView = (overrides: Partial<ThawView> = {}): ThawView => ({
    marker: undefined,
    cycleRunning: false,
    chainActive: false,
    state: "paused",
    thawing: false,
    idle: true,
    ...overrides,
  });

  it("lets a thaw run from an idle session where the chain does not run", () => {
    expect(thawRefusal(thawView())).toBeUndefined();
    expect(thawRefusal(thawView({ marker: "batch", state: "frozen" }))).toBeUndefined();
  });

  it("refuses a second thaw while the first is in progress", () => {
    expect(thawRefusal(thawView({ thawing: true }))).toBe("/backlog-chain-thaw refused: a thaw is already in progress");
  });

  it("refuses in an analysis session, where the chain runs, and while a run is going", () => {
    expect(thawRefusal(thawView({ marker: "analysis" }))).toContain("analysis session");
    expect(thawRefusal(thawView({ cycleRunning: true }))).toContain("the chain runs in this session");
    expect(thawRefusal(thawView({ chainActive: true }))).toContain("the chain runs in this session");
    expect(thawRefusal(thawView({ state: "listening" }))).toContain("the chain runs in this session");
    expect(thawRefusal(thawView({ idle: false }))).toContain("a run is still going");
  });
});

describe("resumeOffer", () => {
  it("offers the thaw of a frozen chain, naming the open items", () => {
    const offer = resumeOffer(stateWith({ "A-1": "in_progress" }), { kind: "present", value: record() }, paths);
    expect(offer).toEqual({
      message: "The backlog chain is frozen (A-1 in progress). Press Enter to run /backlog-chain-thaw and resume the frozen session.",
      level: "warning",
      command: "/backlog-chain-thaw",
    });
  });

  it("names the quota block and its planned test call", () => {
    const offer = resumeOffer(stateWith({ "A-1": "in_progress" }), { kind: "present", value: record({ quota }) }, paths);
    expect(offer?.message).toBe(
      "The backlog chain is frozen by a quota block (A-1 in progress; 429 rate_limit_error). Its next test call was planned for 2026-12-11 20:30 UTC. Press Enter to run /backlog-chain-thaw and resume the frozen session.",
    );
  });

  it("says no item is left open when the frozen batch was recorded", () => {
    const offer = resumeOffer(stateWith({ "A-1": "done" }), { kind: "present", value: record() }, paths);
    expect(offer?.message).toContain("frozen (no item left open)");
  });

  it("reports an invalid freeze file as an error without a command", () => {
    const offer = resumeOffer(stateWith({}), { kind: "invalid", errors: ["bad"] }, paths);
    expect(offer?.level).toBe("error");
    expect(offer?.message).toContain("cannot resume: invalid .pi/chain/freeze.json (bad)");
    expect(offer?.command).toBeUndefined();
  });

  it("offers /backlog-chain-start for a batch an earlier Pi process left in progress", () => {
    const offer = resumeOffer(stateWith({ "B-2": "in_progress", "A-1": "in_progress" }), { kind: "absent" }, paths);
    expect(offer).toEqual({
      message: "The backlog chain was interrupted (A-1, B-2 in progress). Press Enter to run /backlog-chain-start and resume it.",
      level: "warning",
      command: "/backlog-chain-start",
    });
  });

  it("offers nothing when no batch is open", () => {
    expect(resumeOffer(stateWith({ "A-1": "done" }), { kind: "absent" }, paths)).toBeUndefined();
  });
});
