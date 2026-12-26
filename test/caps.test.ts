import { describe, expect, it } from "vitest";
import {
  capReached,
  newRunRecord,
  parseRunRecord,
  readRunRecord,
  runRecordPath,
  serializeRunRecord,
  sessionCost,
  totalCost,
  updateRunRecord,
  withExtraCost,
  withSessionCost,
  writeRunRecord,
  type RunRecord,
} from "../src/caps.ts";
import type { ChainPaths } from "../src/files.ts";
import { memoryFs } from "./helpers.ts";

const STARTED = "2026-05-04T08:00:00.000Z";
const paths: ChainPaths = { root: "/p", configDir: ".pi" };
const caps = { maxHoursPerChain: 10, maxCostPerChain: 50 };
const hoursLater = (hours: number) => new Date(Date.parse(STARTED) + hours * 3_600_000).toISOString();

describe("run record file", () => {
  it("round-trips through its JSON", () => {
    const record = withExtraCost(withSessionCost(newRunRecord(STARTED), "s1", 1.5), 0.01);
    expect(parseRunRecord(serializeRunRecord(record))).toEqual(record);
  });

  it("rejects anything else", () => {
    expect(parseRunRecord("{")).toBeUndefined();
    expect(parseRunRecord(JSON.stringify({ version: 2, startedAt: STARTED, sessionCosts: {}, extraCost: 0 }))).toBeUndefined();
    expect(parseRunRecord(JSON.stringify({ version: 1, startedAt: "soon", sessionCosts: {}, extraCost: 0 }))).toBeUndefined();
    expect(parseRunRecord(JSON.stringify({ version: 1, startedAt: STARTED, sessionCosts: { s: -1 }, extraCost: 0 }))).toBeUndefined();
  });

  it("lives in .pi/chain/run.json", async () => {
    const { fs, files } = memoryFs();
    await fs.mkdir("/p/.pi/chain");
    await writeRunRecord(fs, paths, newRunRecord(STARTED));

    expect(runRecordPath(paths)).toBe("/p/.pi/chain/run.json");
    expect(files.has("/p/.pi/chain/run.json")).toBe(true);
    expect(await readRunRecord(fs, paths)).toEqual({ kind: "present", record: newRunRecord(STARTED) });
  });
});

describe("updateRunRecord", () => {
  it("starts a record now when there is none, or an invalid one", async () => {
    const { fs } = memoryFs({ "/p/.pi/chain/run.json": "not json" });

    expect(await updateRunRecord(fs, paths, STARTED)).toEqual(newRunRecord(STARTED));
    expect(await readRunRecord(fs, paths)).toEqual({ kind: "present", record: newRunRecord(STARTED) });
  });

  it("keeps the start of an existing record and applies the change", async () => {
    const { fs, ops } = memoryFs({ "/p/.pi/chain/run.json": serializeRunRecord(newRunRecord(STARTED)) });

    const unchanged = await updateRunRecord(fs, paths, hoursLater(3));
    expect(unchanged.startedAt).toBe(STARTED);
    expect(ops.filter((op) => op.op === "write")).toEqual([]);

    const changed = await updateRunRecord(fs, paths, hoursLater(3), (record) => withSessionCost(record, "s1", 2));
    expect(changed).toEqual({ ...newRunRecord(STARTED), sessionCosts: { s1: 2 } });
  });
});

describe("costs", () => {
  it("adds the sessions and the extra cost", () => {
    const record = withExtraCost(withSessionCost(withSessionCost(newRunRecord(STARTED), "s1", 1), "s2", 2.5), 0.25);
    expect(totalCost(record)).toBe(3.75);
  });

  it("keeps the larger measure of a session measured again", () => {
    const record = withSessionCost(withSessionCost(newRunRecord(STARTED), "s1", 3), "s1", 2);
    expect(record.sessionCosts).toEqual({ s1: 3 });
    expect(withSessionCost(record, "s1", 4).sessionCosts).toEqual({ s1: 4 });
  });
});

describe("capReached", () => {
  const record = (overrides: Partial<RunRecord> = {}): RunRecord => ({ ...newRunRecord(STARTED), ...overrides });

  it("lets the chain go on below both caps", () => {
    expect(capReached(record({ sessionCosts: { s1: 49.99 } }), caps, hoursLater(9.99))).toBeUndefined();
  });

  it("pauses after maxHoursPerChain hours of wall-clock time since the start", () => {
    expect(capReached(record(), caps, hoursLater(10))).toEqual({
      cap: "maxHoursPerChain",
      message: "maxHoursPerChain reached: the chain was started 10.0 hours ago (2026-05-04 08:00 UTC), the cap is 10",
    });
  });

  it("pauses at maxCostPerChain", () => {
    expect(capReached(record({ sessionCosts: { s1: 45 }, extraCost: 5 }), caps, hoursLater(1))).toEqual({
      cap: "maxCostPerChain",
      message: "maxCostPerChain reached: the chain's runs have cost at least $50.00, the cap is $50.00",
    });
  });

  it("has no cost cap when maxCostPerChain is unset", () => {
    expect(capReached(record({ sessionCosts: { s1: 1000 } }), { maxHoursPerChain: 10 }, hoursLater(1))).toBeUndefined();
  });
});

describe("sessionCost", () => {
  it("counts assistant messages, usage entries, tool results with usage and summaries", () => {
    const cost = (total: number) => ({ cost: { total } });
    expect(
      sessionCost([
        { type: "message", message: { role: "user" } },
        { type: "message", message: { role: "assistant", usage: cost(1) } },
        { type: "message", message: { role: "toolResult", usage: cost(0.5) } },
        { type: "message", message: { role: "toolResult" } },
        { type: "usage", usage: cost(2) },
        { type: "compaction", usage: cost(0.25) },
        { type: "custom" },
      ]),
    ).toBe(3.75);
  });
});
