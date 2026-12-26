import type { FileSystem } from "../src/files.ts";
import type { GitExec, GitResult } from "../src/git.ts";
import type { Timers } from "../src/listening.ts";
import { ITEM_DEFAULTS, type Item } from "../src/item.ts";
import type { ChainReport } from "../src/report.ts";
import { EMPTY_STATE, setItemState, type ChainState, type StoredStatus } from "../src/state.ts";

export const item = (id: string, overrides: Partial<Omit<Item, "id">> = {}): Item => ({
  id,
  ...ITEM_DEFAULTS,
  ...overrides,
});

export const stateWith = (entries: Readonly<Record<string, StoredStatus>>, reason?: string): ChainState =>
  Object.entries(entries).reduce(
    (state, [id, status]) =>
      setItemState(state, id, { status, attempts: 1, updatedAt: "2026-12-11T19:30:00.000Z", ...(reason ? { reason } : {}) }),
    EMPTY_STATE,
  );

/** A `done` report with empty lists, to override per test. */
export const chainReport = (id: string, overrides: Partial<Omit<ChainReport, "item">> = {}): ChainReport => ({
  item: id,
  status: "done",
  summary: `${id} implemented`,
  decisions: [],
  manual_checks: [],
  open_questions: [],
  files: [],
  ...overrides,
});

/** One operation recorded by `memoryFs`, to assert write order. */
export type FsOp =
  | { readonly op: "write" | "mkdir" | "create" | "remove"; readonly path: string }
  | { readonly op: "rename"; readonly from: string; readonly to: string };

/**
 * In-memory `FileSystem`. Folders are implied by file paths plus explicit `mkdir` calls.
 * `failOn` makes a write or rename throw, to check that the target is never left partial.
 */
export function memoryFs(
  initial: Readonly<Record<string, string>> = {},
  failOn: { readonly write?: string; readonly rename?: string } = {},
) {
  const files = new Map(Object.entries(initial));
  const dirs = new Set<string>();
  const ops: FsOp[] = [];
  const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
  const dirExists = (path: string) => dirs.has(path) || [...files.keys()].some((file) => file.startsWith(`${path}/`));
  const missing = (path: string) => Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });

  const fs: FileSystem = {
    readText: async (path) => files.get(path) ?? null,
    listDir: async (path) => {
      if (!dirExists(path)) return null;
      const names = [...files.keys(), ...dirs]
        .filter((entry) => entry.startsWith(`${path}/`))
        .map((entry) => entry.slice(path.length + 1).split("/")[0] as string);
      return [...new Set(names)];
    },
    writeText: async (path, text) => {
      ops.push({ op: "write", path });
      if (!dirExists(parentOf(path))) throw missing(path);
      if (failOn.write === path) {
        files.set(path, text.slice(0, 1));
        throw new Error(`write failed: ${path}`);
      }
      files.set(path, text);
    },
    rename: async (from, to) => {
      ops.push({ op: "rename", from, to });
      const text = files.get(from);
      if (text === undefined) throw missing(from);
      if (failOn.rename === to) throw new Error(`rename failed: ${to}`);
      files.set(to, text);
      files.delete(from);
    },
    mkdir: async (path) => {
      ops.push({ op: "mkdir", path });
      for (let dir = path; dir !== "/"; dir = parentOf(dir)) dirs.add(dir);
    },
    createExclusive: async (path, text) => {
      ops.push({ op: "create", path });
      if (files.has(path)) return false;
      if (!dirExists(parentOf(path))) throw missing(path);
      files.set(path, text);
      return true;
    },
    remove: async (path) => {
      ops.push({ op: "remove", path });
      return files.delete(path);
    },
  };
  return { fs, files, ops };
}

/**
 * Scripted `GitExec`: every call is recorded in `calls`; `respond` returns the result of a call (merged over a
 * successful empty one), undefined meaning success.
 */
export function fakeGit(respond: (args: readonly string[]) => Partial<GitResult> | undefined = () => undefined) {
  const calls: string[][] = [];
  const git: GitExec = async (args) => {
    calls.push([...args]);
    return { code: 0, stdout: "", stderr: "", ...respond(args) };
  };
  return { git, calls };
}

/**
 * A fake clock with timers: `advance` runs the timers that fall due, in time order, and `now` reads the clock in
 * milliseconds from `startMs`.
 */
export function fakeClock(startMs = 0) {
  let nowMs = startMs;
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

  return { timers, advance, now: () => nowMs, pendingCount: () => pending.size };
}
