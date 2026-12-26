import { describe, expect, it } from "vitest";
import type { FileSystem } from "../src/files.ts";
import { acquireLock, liveLockHolder, releaseLock } from "../src/lock.ts";
import { memoryFs } from "./helpers.ts";

const LOCK = "/project/.pi/chain/lock";
const NOW = "2026-12-11T19:30:00.000Z";
const body = (pid: number, acquiredAt = NOW) => JSON.stringify({ pid, acquiredAt });
const alive = (...pids: number[]) => (pid: number) => pids.includes(pid);

describe("acquireLock", () => {
  it("creates a free lock with the pid and time, creating the folder", async () => {
    const { fs, files } = memoryFs();

    expect(await acquireLock(fs, LOCK, 10, NOW, alive())).toEqual({ kind: "acquired" });
    expect(JSON.parse(files.get(LOCK) as string)).toEqual({ pid: 10, acquiredAt: NOW });
  });

  it("fails on a lock held by a live pid, with its pid and age, and leaves it untouched", async () => {
    const held = body(20, "2026-12-11T19:28:30.900Z");
    const { fs, files } = memoryFs({ [LOCK]: held });

    expect(await acquireLock(fs, LOCK, 10, NOW, alive(20))).toEqual({
      kind: "held",
      holder: { pid: 20, ageSeconds: 89 },
    });
    expect(files.get(LOCK)).toBe(held);
  });

  it("replaces a lock whose pid is dead and says so", async () => {
    const { fs, files } = memoryFs({ [LOCK]: body(20, "2026-12-11T10:00:00.000Z") });

    expect(await acquireLock(fs, LOCK, 10, NOW, alive())).toEqual({ kind: "acquired", replacedStale: "dead_pid" });
    expect(JSON.parse(files.get(LOCK) as string)).toEqual({ pid: 10, acquiredAt: NOW });
    expect([...files.keys()]).toEqual([LOCK]);
  });

  it.each([
    ["empty", ""],
    ["not JSON", "garbage"],
    ["not an object", "42"],
    ["pid missing", JSON.stringify({ acquiredAt: NOW })],
    ["pid not a positive integer", body(-3)],
    ["pid not a number", JSON.stringify({ pid: "20", acquiredAt: NOW })],
    ["acquiredAt not a date", body(20, "yesterday")],
  ])("treats a malformed lock (%s) as stale", async (_name, text) => {
    const { fs, files } = memoryFs({ [LOCK]: text });

    expect(await acquireLock(fs, LOCK, 10, NOW, alive(20))).toEqual({ kind: "acquired", replacedStale: "malformed" });
    expect(JSON.parse(files.get(LOCK) as string).pid).toBe(10);
  });

  it("retries when the lock is released between the failed create and the read", async () => {
    const { fs, files } = memoryFs({ [LOCK]: body(20) });
    const releasing: FileSystem = {
      ...fs,
      readText: async (path) => {
        files.delete(path);
        return null;
      },
    };

    expect(await acquireLock(releasing, LOCK, 10, NOW, alive(20))).toEqual({ kind: "acquired" });
    expect(JSON.parse(files.get(LOCK) as string).pid).toBe(10);
  });

  it("does not delete a lock another session took after the stale one was read", async () => {
    const fresh = body(30);
    const { fs, files } = memoryFs({ [LOCK]: body(20) });
    const racing: FileSystem = {
      ...fs,
      rename: async (from, to) => {
        files.set(LOCK, fresh); // session 30 replaces the stale lock just before our rename
        await fs.rename(from, to);
      },
    };

    expect(await acquireLock(racing, LOCK, 10, NOW, alive(30))).toEqual({
      kind: "held",
      holder: { pid: 30, ageSeconds: 0 },
    });
    expect(files.get(LOCK)).toBe(fresh);
    expect([...files.keys()]).toEqual([LOCK]);
  });

  it("lets only one of two sessions replace the same stale lock", async () => {
    const { fs, files } = memoryFs({ [LOCK]: body(20) });
    const isAlive = alive(10, 11);

    const results = await Promise.all([acquireLock(fs, LOCK, 10, NOW, isAlive), acquireLock(fs, LOCK, 11, NOW, isAlive)]);

    expect(results.filter((result) => result.kind === "acquired")).toHaveLength(1);
    const winner = JSON.parse(files.get(LOCK) as string).pid;
    expect(results.find((result) => result.kind === "held")).toEqual({
      kind: "held",
      holder: { pid: winner, ageSeconds: 0 },
    });
    expect([...files.keys()]).toEqual([LOCK]);
  });

  it("gives up with an error when the lock keeps changing", async () => {
    const { fs } = memoryFs({ [LOCK]: body(20) });
    const flapping: FileSystem = { ...fs, createExclusive: async () => false, readText: async () => null };

    await expect(acquireLock(flapping, LOCK, 10, NOW, alive())).rejects.toThrow("kept changing");
  });

  it("propagates filesystem errors other than a missing lock", async () => {
    const { fs } = memoryFs({ [LOCK]: body(20) });
    const denied: FileSystem = {
      ...fs,
      rename: async () => {
        throw Object.assign(new Error("EACCES: nope"), { code: "EACCES" });
      },
    };

    await expect(acquireLock(denied, LOCK, 10, NOW, alive())).rejects.toThrow("EACCES");
  });
});

describe("releaseLock", () => {
  it("removes a lock held by the pid", async () => {
    const { fs, files } = memoryFs({ [LOCK]: body(10) });

    expect(await releaseLock(fs, LOCK, 10)).toBe(true);
    expect(files.has(LOCK)).toBe(false);
  });

  it("refuses to remove a lock held by another pid", async () => {
    const { fs, files } = memoryFs({ [LOCK]: body(20) });

    expect(await releaseLock(fs, LOCK, 10)).toBe(false);
    expect(files.get(LOCK)).toBe(body(20));
  });

  it("leaves a malformed lock alone", async () => {
    const { fs, files } = memoryFs({ [LOCK]: "garbage" });

    expect(await releaseLock(fs, LOCK, 10)).toBe(false);
    expect(files.get(LOCK)).toBe("garbage");
  });

  it("returns false when there is no lock", async () => {
    const { fs } = memoryFs();

    expect(await releaseLock(fs, LOCK, 10)).toBe(false);
  });
});

describe("liveLockHolder", () => {
  it("returns the live pid that holds the lock and leaves the lock untouched", async () => {
    const { fs, files } = memoryFs({ [LOCK]: body(20) });

    expect(await liveLockHolder(fs, LOCK, alive(20))).toBe(20);
    expect(files.get(LOCK)).toBe(body(20));
  });

  it("returns undefined for a free, malformed or dead lock, which any process can take", async () => {
    expect(await liveLockHolder(memoryFs().fs, LOCK, alive(20))).toBeUndefined();
    expect(await liveLockHolder(memoryFs({ [LOCK]: "garbage" }).fs, LOCK, alive(20))).toBeUndefined();
    expect(await liveLockHolder(memoryFs({ [LOCK]: body(20) }).fs, LOCK, alive())).toBeUndefined();
  });
});
