import { dirname } from "node:path";
import { hasErrorCode, type FileSystem } from "./files.ts";

export type StaleReason = "dead_pid" | "malformed";

export type AcquireResult =
  | { readonly kind: "acquired"; readonly replacedStale?: StaleReason }
  | { readonly kind: "held"; readonly holder: { readonly pid: number; readonly ageSeconds: number } };

interface LockBody {
  readonly pid: number;
  readonly acquiredAt: string;
}

/** Attempts before giving up when other sessions keep changing the lock under us. */
const MAX_ATTEMPTS = 5;

/** The lock body, or null when the text is not `{ pid, acquiredAt }` with a positive integer pid and a valid date. */
function parseLock(text: string): LockBody | null {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return null;
    const { pid, acquiredAt } = value as Record<string, unknown>;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
    if (typeof acquiredAt !== "string" || Number.isNaN(Date.parse(acquiredAt))) return null;
    return { pid, acquiredAt };
  } catch {
    return null;
  }
}

/**
 * Removes the stale lock whose text we read. The lock is first renamed aside, which is atomic and moves whatever is
 * there now: if that is not the text we judged stale, another session just took the lock, so it is put back.
 * Returns true when the stale lock is gone.
 */
async function removeStale(fs: FileSystem, path: string, staleText: string, pid: number): Promise<boolean> {
  const asidePath = `${path}.stale-${pid}`;
  try {
    await fs.rename(path, asidePath);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return false; // another session already removed it
    throw error;
  }
  const movedText = await fs.readText(asidePath);
  const wasStale = movedText === staleText;
  if (movedText !== null && !wasStale) await fs.createExclusive(path, movedText); // fails only if a third session took the lock
  await fs.remove(asidePath);
  return wasStale;
}

/**
 * Takes the lock at `path` for `pid`. A lock held by a live PID is not touched: the result carries the holder's PID
 * and age. A lock whose PID is dead, or whose content is malformed, is stale and replaced.
 */
export async function acquireLock(
  fs: FileSystem,
  path: string,
  pid: number,
  now: string,
  isAlive: (pid: number) => boolean,
): Promise<AcquireResult> {
  await fs.mkdir(dirname(path));
  const body: LockBody = { pid, acquiredAt: now };
  let replacedStale: StaleReason | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (await fs.createExclusive(path, JSON.stringify(body))) {
      return replacedStale ? { kind: "acquired", replacedStale } : { kind: "acquired" };
    }
    const text = await fs.readText(path);
    if (text === null) continue; // released in the meantime
    const holder = parseLock(text);
    if (holder && isAlive(holder.pid)) {
      const ageSeconds = Math.max(0, Math.floor((Date.parse(now) - Date.parse(holder.acquiredAt)) / 1000));
      return { kind: "held", holder: { pid: holder.pid, ageSeconds } };
    }
    if (await removeStale(fs, path, text, pid)) replacedStale = holder ? "dead_pid" : "malformed";
  }
  throw new Error(`lock ${path} kept changing while being acquired`);
}

/**
 * The PID of the live process that holds the lock at `path`, without touching it; undefined when the lock is free,
 * malformed or held by a dead PID (any process can take it).
 */
export async function liveLockHolder(
  fs: FileSystem,
  path: string,
  isAlive: (pid: number) => boolean,
): Promise<number | undefined> {
  const text = await fs.readText(path);
  const holder = text === null ? null : parseLock(text);
  return holder && isAlive(holder.pid) ? holder.pid : undefined;
}

/** Removes the lock only if `pid` holds it. A missing or malformed lock is left alone. Returns true when removed. */
export async function releaseLock(fs: FileSystem, path: string, pid: number): Promise<boolean> {
  const text = await fs.readText(path);
  const holder = text === null ? null : parseLock(text);
  if (holder?.pid !== pid) return false;
  return fs.remove(path);
}
