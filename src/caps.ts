import { join } from "node:path";
import type { ChainConfig } from "./config.ts";
import { writeAtomic, type ChainPaths, type FileSystem } from "./files.ts";
import { displayTime } from "./retry.ts";

/**
 * The run record of the chain, `.pi/chain/run.json`: when the operator started the chain and what its runs cost, for
 * the chain caps. `/backlog-chain-start` typed by the operator starts a new record; the chain's own steps and a
 * relaunch by the launcher keep it.
 */
export interface RunRecord {
  readonly version: 1;
  /** ISO timestamp of the start. */
  readonly startedAt: string;
  /** Cost in USD of each batch session, by session id, as measured when its last run settled. */
  readonly sessionCosts: Readonly<Record<string, number>>;
  /** Cost in USD spent outside batch sessions: the quota test calls. */
  readonly extraCost: number;
}

export const runRecordPath = (paths: ChainPaths) => join(paths.root, paths.configDir, "chain", "run.json");

export const newRunRecord = (now: string): RunRecord => ({ version: 1, startedAt: now, sessionCosts: {}, extraCost: 0 });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCost = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** Validates the text of the run record; undefined when it is not a valid record. */
export function parseRunRecord(text: string): RunRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || raw.version !== 1) return undefined;
  if (typeof raw.startedAt !== "string" || Number.isNaN(Date.parse(raw.startedAt))) return undefined;
  if (!isRecord(raw.sessionCosts) || !Object.values(raw.sessionCosts).every(isCost) || !isCost(raw.extraCost)) return undefined;
  return raw as unknown as RunRecord;
}

export const serializeRunRecord = (record: RunRecord): string => `${JSON.stringify(record, null, 2)}\n`;

/** The run record on disk: missing, valid, or present but not valid (it is then replaced by a new one). */
export type RunRecordFile =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly record: RunRecord }
  | { readonly kind: "invalid" };

export async function readRunRecord(fs: FileSystem, paths: ChainPaths): Promise<RunRecordFile> {
  const text = await fs.readText(runRecordPath(paths));
  if (text === null) return { kind: "absent" };
  const record = parseRunRecord(text);
  return record ? { kind: "present", record } : { kind: "invalid" };
}

export const writeRunRecord = (fs: FileSystem, paths: ChainPaths, record: RunRecord) =>
  writeAtomic(fs, runRecordPath(paths), serializeRunRecord(record));

/**
 * Applies `change` to the run record and writes it. A missing or invalid record is replaced by one that starts now,
 * so a chain started before the record existed gets its caps counted from here. Returns the record written.
 */
export async function updateRunRecord(
  fs: FileSystem,
  paths: ChainPaths,
  now: string,
  change: (record: RunRecord) => RunRecord = (record) => record,
): Promise<RunRecord> {
  const file = await readRunRecord(fs, paths);
  const current = file.kind === "present" ? file.record : newRunRecord(now);
  const next = change(current);
  if (file.kind !== "present" || next !== current) await writeRunRecord(fs, paths, next);
  return next;
}

export const totalCost = (record: RunRecord): number =>
  Object.values(record.sessionCosts).reduce((sum, cost) => sum + cost, record.extraCost);

/** The record with a session's cost; a session is measured again at each settle, so the larger value wins. */
export function withSessionCost(record: RunRecord, sessionId: string, cost: number): RunRecord {
  if (!isCost(cost) || cost <= (record.sessionCosts[sessionId] ?? 0)) return record;
  return { ...record, sessionCosts: { ...record.sessionCosts, [sessionId]: cost } };
}

export function withExtraCost(record: RunRecord, cost: number): RunRecord {
  return isCost(cost) && cost > 0 ? { ...record, extraCost: record.extraCost + cost } : record;
}

export type ChainCap = "maxHoursPerChain" | "maxCostPerChain";

export interface CapReached {
  readonly cap: ChainCap;
  /** What the operator reads: which cap, the measured value and the limit. */
  readonly message: string;
}

const HOUR_MS = 3_600_000;
const usd = (value: number) => `$${value.toFixed(2)}`;

/**
 * The chain cap reached at `now`, checked before each new batch: `maxHoursPerChain` counts wall-clock hours since the
 * start of the run record, `maxCostPerChain` (when set) its total cost. Undefined when the chain may go on.
 */
export function capReached(
  record: RunRecord,
  config: Pick<ChainConfig, "maxHoursPerChain" | "maxCostPerChain">,
  now: string,
): CapReached | undefined {
  const hours = (Date.parse(now) - Date.parse(record.startedAt)) / HOUR_MS;
  if (hours >= config.maxHoursPerChain) {
    return {
      cap: "maxHoursPerChain",
      message: `maxHoursPerChain reached: the chain was started ${hours.toFixed(1)} hours ago (${displayTime(record.startedAt)}), the cap is ${config.maxHoursPerChain}`,
    };
  }
  const cost = totalCost(record);
  if (config.maxCostPerChain !== undefined && cost >= config.maxCostPerChain) {
    return {
      cap: "maxCostPerChain",
      message: `maxCostPerChain reached: the chain's runs have cost at least ${usd(cost)}, the cap is ${usd(config.maxCostPerChain)}`,
    };
  }
  return undefined;
}

/** The fields of a Pi session entry that `sessionCost` reads. */
export interface CostEntry {
  readonly type: string;
  readonly message?: { readonly role?: string; readonly usage?: { readonly cost?: { readonly total?: number } } };
  readonly usage?: { readonly cost?: { readonly total?: number } };
}

const entryCost = (usage: { readonly cost?: { readonly total?: number } } | undefined): number => {
  const total = usage?.cost?.total;
  return typeof total === "number" && Number.isFinite(total) ? total : 0;
};

/**
 * The cost of a session as Pi counts it in `/session`: its assistant messages, the usage entries added with
 * `pi.appendUsage` (pi-subagents children, the final reviewer), tool results that carry usage, and summaries.
 */
export function sessionCost(entries: readonly CostEntry[]): number {
  return entries.reduce((sum, entry) => {
    if (entry.type === "usage" || entry.type === "branch_summary" || entry.type === "compaction") return sum + entryCost(entry.usage);
    if (entry.type !== "message") return sum;
    const role = entry.message?.role;
    return role === "assistant" || role === "toolResult" ? sum + entryCost(entry.message?.usage) : sum;
  }, 0);
}
