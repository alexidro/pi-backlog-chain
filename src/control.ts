import { basename, dirname, isAbsolute, join, posix } from "node:path";
import { writeAtomic, type ChainPaths, type FileSystem } from "./files.ts";
import { isValidId } from "./item.ts";
import type { ListeningState } from "./listening.ts";
import type { SessionMarker } from "./marker.ts";
import { currentBatch } from "./report.ts";
import { WAKE_SOURCES, displayTime, type WakeSource } from "./retry.ts";
import { parseState, type ChainState, type ItemState } from "./state.ts";

const chainDir = (paths: ChainPaths) => join(paths.root, paths.configDir, "chain");

/** The freeze file: present while the chain is frozen. */
export const freezePath = (paths: ChainPaths) => join(chainDir(paths), "freeze.json");
/** The stop flag: present after `/backlog-chain-stop`, until `/backlog-chain-start` removes it. */
export const stopPath = (paths: ChainPaths) => join(chainDir(paths), "stop");
/** The notes file of an item: every `/backlog-chain-note` given while the chain worked on it. */
export const notesPath = (paths: ChainPaths, id: string) => join(chainDir(paths), "notes", `${id}.md`);

/** Display names of the control files, relative to the project root. */
export const freezeFileName = (paths: ChainPaths) => posix.join(paths.configDir, "chain", "freeze.json");
export const stopFileName = (paths: ChainPaths) => posix.join(paths.configDir, "chain", "stop");

export const START_COMMAND = "/backlog-chain-start";
export const NEXT_COMMAND = "/backlog-chain-next";
export const STOP_COMMAND = "/backlog-chain-stop";
export const FREEZE_COMMAND = "/backlog-chain-freeze";
export const THAW_COMMAND = "/backlog-chain-thaw";
export const NOTE_COMMAND = "/backlog-chain-note";
/**
 * Argument of `/backlog-chain-start` when the optional launcher relaunches Pi: the stop flag is kept, the chain caps
 * are not reset and a pending quota wait is resumed.
 */
export const RELAUNCH_ARGUMENT = "--relaunch";

/**
 * Where the work was when it was frozen: an agent run (`working`), a `chain_report` verifying an item (`verifying`),
 * or no run at all, the batch paused with Escape (`paused`).
 */
export const FREEZE_PHASES = ["working", "verifying", "paused"] as const;
export type FreezePhase = (typeof FREEZE_PHASES)[number];

/** A batch item and its stored state when the freeze file was written; null when `state.json` has no entry for it. */
export interface FrozenItem {
  readonly id: string;
  readonly state: ItemState | null;
}

/** A note given while the chain was frozen: the thaw resume message repeats it. */
export interface FrozenNote {
  readonly at: string;
  readonly text: string;
}

/** Content of the freeze file. */
export interface FreezeRecord {
  readonly version: 1;
  readonly sessionId: string;
  /** The frozen session's file: `/backlog-chain-thaw` reopens it with `ctx.switchSession`. */
  readonly sessionFile: string;
  readonly items: readonly FrozenItem[];
  readonly phase: FreezePhase;
  /** ISO timestamp of the freeze. */
  readonly frozenAt: string;
  /** The Pi process that froze the chain; it keeps the chain lock while frozen. */
  readonly pid: number;
  readonly notes: readonly FrozenNote[];
  /**
   * The Pi process that runs `/backlog-chain-thaw`, written just before it reopens the session: the reopened session
   * resumes the chain only when it finds its own process here, so reopening it by hand (`/resume`) is not a thaw.
   */
  readonly thawRequestedBy?: number;
  /** Present when a quota block froze the chain by itself (RTY-01): the chain thaws itself after a test call. */
  readonly quota?: QuotaFreeze;
}

/** What an automatic quota freeze records: why, and when the test call before the thaw is made. */
export interface QuotaFreeze {
  /** The error text of the block. */
  readonly cause: string;
  /** ISO timestamp of the next test call. */
  readonly wakeAt: string;
  readonly source: WakeSource;
  /** The model that was blocked when it is not the session's (the final reviewer's `review.model`). */
  readonly model?: string;
  /**
   * How many quota thaws this batch already had without any report since: see
   * `MAX_QUOTA_THAWS_WITHOUT_REPORT`. Absent means none.
   */
  readonly thaws?: number;
}

/** Content of the stop flag. */
export interface StopFlag {
  readonly version: 1;
  /** ISO timestamp of `/backlog-chain-stop`. */
  readonly requestedAt: string;
  /** The Pi process where the operator typed it. */
  readonly pid: number;
}

/** A control file as read from disk: missing, valid, or present with content that is not valid. */
export type ControlFile<T> =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly value: T }
  | { readonly kind: "invalid"; readonly errors: readonly string[] };

type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly errors: readonly string[] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isTimestamp = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));
const isPid = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** True for the path of a Pi session file: absolute, ending in `.jsonl`. Thaw opens only such a file. */
export const isSessionFilePath = (path: string): boolean => isAbsolute(path) && path.endsWith(".jsonl");

function parseJson(text: string): Parsed<unknown> {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, errors: [`not valid JSON: ${(error as Error).message}`] };
  }
}

function frozenItemErrors(value: unknown, index: number): string[] {
  if (!isRecord(value)) return [`items[${index}] must be an object`];
  const { id, state } = value;
  if (typeof id !== "string" || !isValidId(id)) return [`items[${index}].id must be an item id`];
  if (state === null) return [];
  const parsed = parseState({ version: 1, items: { [id]: state } });
  return parsed.ok ? [] : parsed.errors.map((error) => `items[${index}].state: ${error}`);
}

function frozenNoteErrors(value: unknown, index: number): string[] {
  if (!isRecord(value)) return [`notes[${index}] must be an object`];
  const errors: string[] = [];
  if (!isTimestamp(value.at)) errors.push(`notes[${index}].at must be an ISO timestamp`);
  if (!isText(value.text)) errors.push(`notes[${index}].text must be a non-empty string`);
  return errors;
}

const listErrors = (value: unknown, name: string, check: (entry: unknown, index: number) => string[]): string[] =>
  Array.isArray(value) ? value.flatMap(check) : [`${name} must be an array`];

function quotaFreezeErrors(value: unknown): string[] {
  if (!isRecord(value)) return ["quota must be an object"];
  const errors: string[] = [];
  if (!isText(value.cause)) errors.push("quota.cause must be a non-empty string");
  if (!isTimestamp(value.wakeAt)) errors.push("quota.wakeAt must be an ISO timestamp");
  if (!(WAKE_SOURCES as readonly unknown[]).includes(value.source)) errors.push(`quota.source must be one of ${WAKE_SOURCES.join(", ")}`);
  if (value.model !== undefined && !isText(value.model)) errors.push("quota.model must be a non-empty string");
  if (value.thaws !== undefined && !(Number.isInteger(value.thaws) && (value.thaws as number) >= 0)) {
    errors.push("quota.thaws must be a non-negative integer");
  }
  return errors;
}

/** Validates the text of the freeze file. */
export function parseFreeze(text: string): Parsed<FreezeRecord> {
  const json = parseJson(text);
  if (!json.ok) return json;
  const raw = json.value;
  if (!isRecord(raw) || raw.version !== 1) return { ok: false, errors: ["must be an object with version 1"] };
  const errors: string[] = [];
  if (!isText(raw.sessionId)) errors.push("sessionId must be a non-empty string");
  if (!isText(raw.sessionFile)) errors.push("sessionFile must be a non-empty string");
  else if (!isSessionFilePath(raw.sessionFile)) errors.push("sessionFile must be an absolute path to a .jsonl file");
  errors.push(...listErrors(raw.items, "items", frozenItemErrors));
  if (!(FREEZE_PHASES as readonly unknown[]).includes(raw.phase)) errors.push(`phase must be one of ${FREEZE_PHASES.join(", ")}`);
  if (!isTimestamp(raw.frozenAt)) errors.push("frozenAt must be an ISO timestamp");
  if (!isPid(raw.pid)) errors.push("pid must be a positive integer");
  errors.push(...listErrors(raw.notes, "notes", frozenNoteErrors));
  if (raw.thawRequestedBy !== undefined && !isPid(raw.thawRequestedBy)) errors.push("thawRequestedBy must be a positive integer");
  if (raw.quota !== undefined) errors.push(...quotaFreezeErrors(raw.quota));
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: raw as unknown as FreezeRecord };
}

export const serializeFreeze = (record: FreezeRecord): string => `${JSON.stringify(record, null, 2)}\n`;

/** Validates the text of the stop flag. */
export function parseStopFlag(text: string): Parsed<StopFlag> {
  const json = parseJson(text);
  if (!json.ok) return json;
  const raw = json.value;
  if (!isRecord(raw) || raw.version !== 1) return { ok: false, errors: ["must be an object with version 1"] };
  const errors: string[] = [];
  if (!isTimestamp(raw.requestedAt)) errors.push("requestedAt must be an ISO timestamp");
  if (!isPid(raw.pid)) errors.push("pid must be a positive integer");
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: raw as unknown as StopFlag };
}

export const serializeStopFlag = (flag: StopFlag): string => `${JSON.stringify(flag, null, 2)}\n`;

async function readControlFile<T>(fs: FileSystem, path: string, parse: (text: string) => Parsed<T>): Promise<ControlFile<T>> {
  const text = await fs.readText(path);
  if (text === null) return { kind: "absent" };
  const parsed = parse(text);
  return parsed.ok ? { kind: "present", value: parsed.value } : { kind: "invalid", errors: parsed.errors };
}

export const readFreeze = (fs: FileSystem, paths: ChainPaths) => readControlFile(fs, freezePath(paths), parseFreeze);
export const writeFreeze = (fs: FileSystem, paths: ChainPaths, record: FreezeRecord) =>
  writeAtomic(fs, freezePath(paths), serializeFreeze(record));
export const removeFreeze = (fs: FileSystem, paths: ChainPaths) => fs.remove(freezePath(paths));

/** Why an invalid freeze file stops the chain, and how the operator gets out of it. */
export const invalidFreezeMessage = (paths: ChainPaths, errors: readonly string[]) =>
  `invalid ${freezeFileName(paths)} (${errors.join("; ")}): fix it, or delete it to give up the frozen session and run ${START_COMMAND}`;

export const readStopFlag = (fs: FileSystem, paths: ChainPaths) => readControlFile(fs, stopPath(paths), parseStopFlag);
export const writeStopFlag = (fs: FileSystem, paths: ChainPaths, flag: StopFlag) =>
  writeAtomic(fs, stopPath(paths), serializeStopFlag(flag));
export const removeStopFlag = (fs: FileSystem, paths: ChainPaths) => fs.remove(stopPath(paths));

/** True when the file exists, without reading it (a session file can be large). */
export async function fileExists(fs: FileSystem, path: string): Promise<boolean> {
  const names = await fs.listDir(dirname(path));
  return names?.includes(basename(path)) ?? false;
}

/** The given batch items with their stored state. */
export function frozenItems(state: ChainState, ids: readonly string[]): FrozenItem[] {
  return ids.map((id) => ({ id, state: state.items[id] ?? null }));
}

/** The given items that are still `in_progress`, in order. */
export function openItems(state: ChainState, ids: readonly string[]): string[] {
  return ids.filter((id) => state.items[id]?.status === "in_progress");
}

/** What the freeze file records about the moment of the freeze. */
export interface FreezeInput {
  readonly sessionId: string;
  readonly sessionFile: string;
  readonly batch: readonly string[];
  readonly phase: FreezePhase;
  readonly frozenAt: string;
  readonly pid: number;
}

export function freezeRecord(input: FreezeInput, state: ChainState): FreezeRecord {
  const { sessionId, sessionFile, batch, phase, frozenAt, pid } = input;
  return { version: 1, sessionId, sessionFile, items: frozenItems(state, batch), phase, frozenAt, pid, notes: [] };
}

/** The record with the item states read again after the work stopped: a commit in progress may have closed an item. */
export function withFreshItems(record: FreezeRecord, state: ChainState): FreezeRecord {
  return { ...record, items: frozenItems(state, record.items.map((entry) => entry.id)) };
}

export function withFrozenNote(record: FreezeRecord, note: FrozenNote): FreezeRecord {
  return { ...record, notes: [...record.notes, note] };
}

export function withThawRequest(record: FreezeRecord, pid: number): FreezeRecord {
  return { ...record, thawRequestedBy: pid };
}

export function withoutThawRequest(record: FreezeRecord): FreezeRecord {
  const { thawRequestedBy: _removed, ...rest } = record;
  return rest;
}

/**
 * True when the freeze file, read again just before a quota test call writes its next wake-up, still holds the same
 * quota wait: the same frozen session, still waiting for its quota and with no thaw on the way. A thaw, a give-up or a
 * new freeze meanwhile must not be overwritten with the record read before the call.
 */
export function isSameQuotaWait(freeze: ControlFile<FreezeRecord>, sessionId: string): freeze is {
  readonly kind: "present";
  readonly value: FreezeRecord & { readonly quota: QuotaFreeze };
} {
  return (
    freeze.kind === "present" &&
    freeze.value.sessionId === sessionId &&
    freeze.value.quota !== undefined &&
    freeze.value.thawRequestedBy === undefined
  );
}

/** True when the session that starts is the one `/backlog-chain-thaw` reopened in this process. */
export function isThawOf(record: FreezeRecord, sessionFile: string | undefined, pid: number): boolean {
  return sessionFile !== undefined && record.sessionFile === sessionFile && record.thawRequestedBy === pid;
}

/** True when the session that starts is the frozen one, reopened by a thaw or not. */
export function isFrozenSession(record: FreezeRecord, sessionFile: string | undefined): boolean {
  return sessionFile !== undefined && record.sessionFile === sessionFile;
}

const PHASE_TEXT: Readonly<Record<FreezePhase, string>> = {
  working: "while you were working",
  verifying: "while the extension was verifying a reported item",
  paused: "while the batch was paused",
};

/** The first message of a thawed session: it restarts the work, with the notes given while it was frozen. */
export function thawResumeMessage(record: FreezeRecord, open: readonly string[]): string {
  const how = record.quota
    ? `The chain thawed this session by itself: a quota block froze it ${PHASE_TEXT[record.phase]} (${record.quota.cause}), and a test call now succeeds.`
    : `The operator thawed this chain session: it was frozen with ${FREEZE_COMMAND} ${PHASE_TEXT[record.phase]}.`;
  const lines = [how, ""];
  if (open.length === 0) {
    lines.push(
      "Every item of this batch was recorded while the chain was frozen: end your turn now with a short summary, without further changes. The chain then goes on with the next batch.",
    );
  } else {
    lines.push(
      `- Continue the batch where it stopped. Still to report: ${open.join(", ")}. The working tree is as the freeze left it.`,
      "- If a `chain_report` call was cut off while its item was being verified, call `chain_report` again for that item.",
    );
  }
  if (record.notes.length > 0) {
    lines.push("", "Operator notes given while the chain was frozen (they are also saved with the items):", "");
    for (const note of record.notes) lines.push(`- ${note.text.replace(/\n/g, "\n  ")}`);
  }
  return lines.join("\n");
}

/** One entry of an item's notes file. */
export function noteEntry(at: string, text: string): string {
  return `## ${at}\n\n${text.trim()}\n`;
}

/** Appends a note to the item's notes file; the whole file is rewritten atomically. */
export async function appendNote(fs: FileSystem, paths: ChainPaths, id: string, at: string, text: string): Promise<void> {
  const path = notesPath(paths, id);
  const existing = await fs.readText(path);
  const entry = noteEntry(at, text);
  await writeAtomic(fs, path, existing === null || existing.trim() === "" ? entry : `${existing.trimEnd()}\n\n${entry}`);
}

/** The notes files of the given items, by id; items without notes are left out. */
export async function readNotes(fs: FileSystem, paths: ChainPaths, ids: readonly string[]): Promise<Map<string, string>> {
  const notes = new Map<string, string>();
  for (const id of ids) {
    const text = await fs.readText(notesPath(paths, id));
    if (text !== null && text.trim() !== "") notes.set(id, text);
  }
  return notes;
}

/** The text a note reaches the batch session with. */
export function noteMessage(ids: readonly string[], text: string): string {
  return `Operator note for ${ids.join(", ")} (${NOTE_COMMAND}): ${text.trim()}`;
}

/** What the control commands need to know about this Pi process and its current session. */
export interface ChainView {
  /** Marker of the current session; undefined in an ordinary session. */
  readonly marker: SessionMarker["kind"] | undefined;
  /** The chain goes on from this batch session (the extension's `chainActive` flag). */
  readonly chainActive: boolean;
  readonly state: ListeningState;
  /** A chain command is preparing or opening a session in this process. */
  readonly switching: boolean;
  /**
   * `/backlog-chain-freeze` passed its checks and is writing the freeze file: the chain counts as frozen already, so
   * a run that settles meanwhile neither closes the batch nor dispatches the next step.
   */
  readonly freezing: boolean;
}

const LIVE_BATCH_STATES: ReadonlySet<ListeningState> = new Set(["running", "paused"]);
const liveBatch = (view: ChainView) => view.marker === "batch" && view.chainActive;

/**
 * Why `/backlog-chain-freeze` is refused here, or undefined when it can run: only in a batch session the chain works
 * from in this process (see `isLiveBatchSession`), running or paused with Escape, and saved to a file thaw can reopen.
 */
export function freezeRefusal(view: ChainView, sessionFile: string | undefined): string | undefined {
  if (view.state === "frozen") return `the chain is already frozen: run ${THAW_COMMAND} to resume it`;
  if (view.freezing) return "the chain is already being frozen";
  if (view.state === "listening") {
    return `the chain is listening and no work is running to interrupt; use ${STOP_COMMAND} to stop it`;
  }
  if (view.switching) return "the chain is opening its next session; try again in a moment";
  if (!liveBatch(view)) {
    return "no chain batch works in this session: freeze from the chain's batch session, in the Pi process that runs the chain";
  }
  if (!LIVE_BATCH_STATES.has(view.state)) return "the chain is moving to its next session; try again in a moment";
  if (sessionFile === undefined) {
    return `this session is not saved to a file (Pi runs without sessions), so ${THAW_COMMAND} could not reopen it`;
  }
  if (!isSessionFilePath(sessionFile)) {
    return `this session's file ${sessionFile} is not an absolute .jsonl path, so ${THAW_COMMAND} could not reopen it`;
  }
  return undefined;
}

/**
 * True when a batch run that settled may close its batch and dispatch the next step: only in a live batch session,
 * and not while the chain is being frozen or is frozen. Checked when the run settles and again after the closing
 * writes, since `/backlog-chain-freeze` can run in between.
 */
export function settledRunGoesOn(view: ChainView): boolean {
  return liveBatch(view) && !view.freezing && view.state !== "frozen";
}

/** What a chain step (`/backlog-chain-start`, `/backlog-chain-next`) does about the control files. */
export type StepControl =
  /** The step runs; `/backlog-chain-start` first removes the stop flag. */
  | { readonly kind: "run"; readonly removeStopFlag: boolean }
  /** The step is refused with the message; `pause` pauses the chain of this process. */
  | { readonly kind: "refuse"; readonly message: string; readonly pause: boolean }
  /** A control file is malformed: the chain stops with the message. */
  | { readonly kind: "stop_chain"; readonly message: string }
  /** A relaunch found the chain frozen by a quota block: it waits for the test call, then thaws the chain. */
  | { readonly kind: "quota_wait"; readonly quota: QuotaFreeze };

export interface StepControlInput {
  readonly command: string;
  /** `/backlog-chain-start --relaunch`: the optional launcher relaunched Pi (see `RELAUNCH_ARGUMENT`). */
  readonly relaunch: boolean;
  /** The chain dispatched `/backlog-chain-next` itself (a wake-up, the next step after a batch). */
  readonly dispatchedByChain: boolean;
  /** The chain's state in this process, after a removed freeze file is taken into account (`freeze_removed`). */
  readonly state: ListeningState;
  /** `/backlog-chain-freeze` is writing the freeze file in this process (see `ChainView.freezing`). */
  readonly freezing: boolean;
  readonly freeze: ControlFile<FreezeRecord>;
  readonly stop: ControlFile<StopFlag>;
}

/**
 * The control files checked by every chain step, before the lock and the leftovers. A freeze being written or a
 * frozen chain refuses every step (its items must not be closed as interrupted); a stop flag refuses
 * `/backlog-chain-next`, and `/backlog-chain-start` removes it; a malformed freeze or stop file stops the chain. A
 * refused step the chain dispatched itself pauses the chain, except a listening one refused by a freeze, which keeps
 * listening and tries again at the next wake-up, and a frozen or freezing one, which stays as it is. A relaunch by the
 * launcher keeps the stop flag (the operator stopped the chain) and resumes the wait of a quota freeze.
 */
export function stepControl(input: StepControlInput, paths: ChainPaths): StepControl {
  const { command, relaunch, dispatchedByChain, state, freezing, freeze, stop } = input;
  const refuse = (message: string, keepsListening: boolean): StepControl => {
    if (keepsListening && state === "listening") return { kind: "refuse", message: `${message}; still listening`, pause: false };
    return { kind: "refuse", message, pause: dispatchedByChain && !freezing && state !== "frozen" };
  };
  if (freezing) return refuse(`${command} refused: the chain is being frozen; run ${THAW_COMMAND} to resume it`, false);
  if (freeze.kind === "invalid") return { kind: "stop_chain", message: invalidFreezeMessage(paths, freeze.errors) };
  if (freeze.kind === "present") {
    if (relaunch && freeze.value.quota) return { kind: "quota_wait", quota: freeze.value.quota };
    return refuse(`${command} refused: the chain is frozen; run ${THAW_COMMAND} to resume the frozen session`, true);
  }
  if (stop.kind === "absent") return { kind: "run", removeStopFlag: false };
  if (command === START_COMMAND && !relaunch) return { kind: "run", removeStopFlag: true };
  if (stop.kind === "invalid") {
    return { kind: "stop_chain", message: `invalid ${stopFileName(paths)} (${stop.errors.join("; ")}); ${START_COMMAND} removes it` };
  }
  if (relaunch) {
    return refuse(`The launcher relaunched Pi, but the chain was stopped with ${STOP_COMMAND}: run ${START_COMMAND} to start it again`, false);
  }
  if (!dispatchedByChain) {
    return refuse(`${command} refused: the chain was stopped with ${STOP_COMMAND}; run ${START_COMMAND} to start it again`, false);
  }
  return refuse(`Chain stopped with ${STOP_COMMAND}: no new session is started. Run ${START_COMMAND} to start it again`, false);
}

/**
 * What `/backlog-chain-stop` does: pause a listening chain now, let a working (or paused, or about to open) batch
 * session finish first, mark a frozen chain to stop after its thawed session, or nothing when no chain runs here.
 * `frozen` is true when a freeze file exists: the frozen chain resumes from whichever process thaws it.
 */
export type StopAction = "pause_now" | "after_session" | "after_thaw" | "not_running";

export function stopAction(view: ChainView, frozen: boolean): StopAction {
  if (frozen) return "after_thaw";
  if (view.state === "listening") return "pause_now";
  if (view.switching || liveBatch(view)) return "after_session";
  return "not_running";
}

/**
 * How `/backlog-chain-note` reaches the work: steered into the running agent, queued for the next run of a batch
 * paused with Escape, kept for the thaw of a frozen chain; undefined when no batch runs here and none is frozen.
 * `frozen` is true when a freeze file exists, so a note can reach a frozen chain from any Pi process.
 */
export type NoteDelivery = "steer" | "next_turn" | "for_thaw";

export function noteDelivery(view: ChainView, frozen: boolean, idle: boolean): NoteDelivery | undefined {
  if (frozen) return "for_thaw";
  if (!liveBatch(view) || !LIVE_BATCH_STATES.has(view.state)) return undefined;
  return idle ? "next_turn" : "steer";
}

/**
 * True when a chain that stops or pauses on an error keeps its lock: a frozen chain does, and so does one whose
 * freeze file is still being written (it is frozen as soon as the write succeeds; `freezeChain` gives the lock back
 * if the write fails).
 */
export const stopKeepsLock = (state: ListeningState, freezing: boolean): boolean => state === "frozen" || freezing;

/** What `shutdownKeepsLock` needs to know about the shutting-down session. */
export interface ShutdownLockInput {
  readonly reason: string;
  readonly state: ListeningState;
  readonly thawing: boolean;
  readonly freeze: ControlFile<FreezeRecord>;
  readonly pid: number;
}

/**
 * True when a session shutdown keeps the chain lock with this process. A new session is the chain's next batch (or
 * the operator leaving); a real quit gives the lock back. Any other replacement (`/resume`, `/fork`, `/reload`) keeps
 * it while the chain is frozen or thawing, and while the freeze file names this process: the freezing process may
 * have moved to another session and leave that one too, which does not know the chain is frozen.
 */
export function shutdownKeepsLock(input: ShutdownLockInput): boolean {
  const { reason, state, thawing, freeze, pid } = input;
  if (reason === "new") return true;
  if (reason === "quit") return false;
  return state === "frozen" || thawing || (freeze.kind === "present" && freeze.value.pid === pid);
}

/** What the empty queue does after a chain step, given the stop flag as read at that moment. */
export type EmptyQueueOutcome = "listen" | "pause";

/**
 * A step that ends with nothing ready listens, unless `/backlog-chain-stop` was typed while it ran: then the chain
 * pauses (grey) instead of showing a green `listening` the operator asked to end. A stop flag that exists but is
 * malformed pauses too: `/backlog-chain-start` removes it.
 */
export const emptyQueueOutcome = (stop: ControlFile<StopFlag>): EmptyQueueOutcome => (stop.kind === "absent" ? "listen" : "pause");

/** What `/backlog-chain-thaw` needs to know about this process to decide whether it can start. */
export interface ThawView {
  readonly marker: SessionMarker["kind"] | undefined;
  readonly cycleRunning: boolean;
  readonly chainActive: boolean;
  readonly state: ListeningState;
  /** Another `/backlog-chain-thaw` of this process is already checking the freeze file or switching sessions. */
  readonly thawing: boolean;
  /** The agent of the current session is idle. */
  readonly idle: boolean;
}

/** Why `/backlog-chain-thaw` is refused before it reads the freeze file, or undefined when it can run. */
export function thawRefusal(view: ThawView): string | undefined {
  if (view.thawing) return `${THAW_COMMAND} refused: a thaw is already in progress`;
  if (view.marker === "analysis") return `${THAW_COMMAND} refused: this is an analysis session. Run it in the terminal of the chain.`;
  if (view.cycleRunning || view.chainActive || view.state === "listening") {
    return `${THAW_COMMAND} refused: the chain runs in this session`;
  }
  if (!view.idle) return `${THAW_COMMAND} ignored: a run is still going in this session; run it again when the run is over`;
  return undefined;
}

/** What Pi's startup tells the operator about a chain left unfinished, and the command it pre-fills. */
export interface ResumeOffer {
  readonly message: string;
  readonly level: "warning" | "error";
  /** The command put in the editor; undefined when the chain cannot resume until the operator fixes something. */
  readonly command?: string;
}

/** The startup notice for a frozen chain, an invalid freeze file, or a batch interrupted by an earlier Pi process. */
export function resumeOffer(state: ChainState, freeze: ControlFile<FreezeRecord>, paths: ChainPaths): ResumeOffer | undefined {
  if (freeze.kind === "invalid") {
    return { message: `The backlog chain cannot resume: ${invalidFreezeMessage(paths, freeze.errors)}.`, level: "error" };
  }
  if (freeze.kind === "present") {
    const open = openItems(state, freeze.value.items.map((entry) => entry.id));
    const items = open.length > 0 ? `${open.join(", ")} in progress` : "no item left open";
    const quota = freeze.value.quota;
    const frozen = quota
      ? `frozen by a quota block (${items}; ${quota.cause}). Its next test call was planned for ${displayTime(quota.wakeAt)}`
      : `frozen (${items})`;
    return {
      message: `The backlog chain is ${frozen}. Press Enter to run ${THAW_COMMAND} and resume the frozen session.`,
      level: "warning",
      command: THAW_COMMAND,
    };
  }
  const interrupted = currentBatch(state);
  if (interrupted.length === 0) return undefined;
  return {
    message: `The backlog chain was interrupted (${interrupted.join(", ")} in progress). Press Enter to run ${START_COMMAND} and resume it.`,
    level: "warning",
    command: START_COMMAND,
  };
}
