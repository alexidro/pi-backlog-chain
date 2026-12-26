import { describe, expect, it } from "vitest";
import {
  HEARTBEAT_GRACE_MINUTES,
  createRunWatchdog,
  heartbeatFor,
  heartbeatPath,
  heartbeatStale,
  hungReason,
  parseHeartbeat,
  serializeHeartbeat,
} from "../src/watchdog.ts";
import { fakeClock } from "./helpers.ts";

const MINUTE = 60_000;
const START = Date.parse("2026-05-04T08:00:00.000Z");

describe("heartbeat file", () => {
  it("is .pi/chain/heartbeat", () => {
    expect(heartbeatPath({ root: "/p", configDir: ".pi" })).toBe("/p/.pi/chain/heartbeat");
  });

  it("is stale watchdogMinutes plus the grace after the last progress", () => {
    const heartbeat = heartbeatFor(42, "100-1", START, 30, START + MINUTE);
    expect(heartbeat).toEqual({
      pid: 42,
      launch: "100-1",
      beatAt: "2026-05-04T08:01:00.000Z",
      staleAfter: (START + (30 + HEARTBEAT_GRACE_MINUTES) * MINUTE) / 1000,
    });
  });

  it("is written as key=value lines a shell can read, and read back", () => {
    const heartbeat = heartbeatFor(42, "100-1", START, 30, START);
    const text = serializeHeartbeat(heartbeat);

    expect(text).toBe(`pid=42\nlaunch=100-1\nbeatAt=2026-05-04T08:00:00.000Z\nstaleAfter=${heartbeat.staleAfter}\n`);
    expect(parseHeartbeat(text)).toEqual(heartbeat);
  });

  it("has no launch line outside the launcher", () => {
    const heartbeat = heartbeatFor(42, undefined, START, 30, START);
    expect(serializeHeartbeat(heartbeat)).not.toContain("launch=");
    expect(parseHeartbeat(serializeHeartbeat(heartbeat))).toEqual(heartbeat);
  });

  it("rejects text that is not a heartbeat", () => {
    expect(parseHeartbeat("")).toBeUndefined();
    expect(parseHeartbeat("pid=abc\nbeatAt=x\nstaleAfter=1\n")).toBeUndefined();
  });
});

describe("heartbeatStale", () => {
  const heartbeat = heartbeatFor(42, "100-2", START, 30, START);
  const staleSeconds = heartbeat.staleAfter;

  it("is stale only after staleAfter, for the launcher's own Pi", () => {
    expect(heartbeatStale(heartbeat, "100-2", staleSeconds)).toBe(false);
    expect(heartbeatStale(heartbeat, "100-2", staleSeconds + 1)).toBe(true);
  });

  it("is never stale for a heartbeat of an earlier Pi, of no launcher, or without a heartbeat", () => {
    expect(heartbeatStale(heartbeat, "100-3", staleSeconds + 1)).toBe(false);
    expect(heartbeatStale(heartbeatFor(42, undefined, START, 30, START), "100-2", staleSeconds + 1)).toBe(false);
    expect(heartbeatStale(undefined, "100-2", staleSeconds + 1)).toBe(false);
  });
});

function watched(watchdogMinutes = 30) {
  const clock = fakeClock(START);
  const beats: number[] = [];
  let hung = 0;
  const watchdog = createRunWatchdog(
    { watchdogMinutes, aliveTools: ["chain_report", "subagent"], onBeat: (lastProgressMs) => beats.push(lastProgressMs), onHung: () => hung++ },
    clock.timers,
    clock.now,
  );
  return { ...clock, watchdog, beats, hungCount: () => hung };
}

describe("createRunWatchdog", () => {
  it("writes the heartbeat at the start and then every minute", () => {
    const { watchdog, beats, advance } = watched();
    watchdog.start();
    expect(beats).toEqual([START]);

    advance(3 * MINUTE);
    expect(beats).toHaveLength(4);
  });

  it("fires once after watchdogMinutes without progress, then stops", () => {
    const { watchdog, advance, hungCount, pendingCount } = watched(30);
    watchdog.start();

    advance(29 * MINUTE);
    expect(hungCount()).toBe(0);
    advance(MINUTE);
    expect(hungCount()).toBe(1);
    advance(60 * MINUTE);
    expect(hungCount()).toBe(1);
    expect(pendingCount()).toBe(0);
  });

  it("restarts the wait at every progress", () => {
    const { watchdog, advance, hungCount, beats } = watched(30);
    watchdog.start();

    advance(20 * MINUTE);
    watchdog.progress();
    advance(20 * MINUTE);
    expect(hungCount()).toBe(0);
    expect(beats.at(-1)).toBe(START + 20 * MINUTE);
    advance(10 * MINUTE);
    expect(hungCount()).toBe(1);
  });

  it("never fires while a listed tool is open, however long and silent", () => {
    const { watchdog, advance, hungCount, beats } = watched(30);
    watchdog.start();
    watchdog.toolStarted("call-1", "chain_report");

    advance(6 * 60 * MINUTE);
    expect(hungCount()).toBe(0);
    // The heartbeat follows the open tool, so the launcher does not kill it either.
    expect(beats.at(-1)).toBe(START + 6 * 60 * MINUTE);

    watchdog.toolEnded("call-1");
    advance(30 * MINUTE);
    expect(hungCount()).toBe(1);
  });

  it("fires for a silent tool that is not listed, such as a command that never ends", () => {
    const { watchdog, advance, hungCount, beats } = watched(30);
    watchdog.start();
    advance(5 * MINUTE);
    watchdog.toolStarted("call-1", "bash");

    advance(29 * MINUTE);
    expect(hungCount()).toBe(0);
    expect(beats.at(-1)).toBe(START + 5 * MINUTE);
    advance(MINUTE);
    expect(hungCount()).toBe(1);
  });

  it("keeps an unlisted tool alive while it reports output", () => {
    const { watchdog, advance, hungCount } = watched(30);
    watchdog.start();
    watchdog.toolStarted("call-1", "bash");
    for (let minute = 0; minute < 120; minute += 20) {
      advance(20 * MINUTE);
      watchdog.progress();
    }
    expect(hungCount()).toBe(0);
  });

  it("stays alive while any listed tool of a parallel call is open", () => {
    const { watchdog, advance, hungCount } = watched(30);
    watchdog.start();
    watchdog.toolStarted("a", "subagent");
    watchdog.toolStarted("b", "bash");
    watchdog.toolEnded("b");

    advance(2 * 60 * MINUTE);
    expect(hungCount()).toBe(0);
  });

  it("checks twice per period when watchdogMinutes is short", () => {
    const { watchdog, advance, hungCount, beats } = watched(1);
    watchdog.start();

    advance(30_000);
    expect(beats).toHaveLength(2);
    advance(30_000);
    expect(hungCount()).toBe(1);
  });

  it("a second start counts as progress, and stop ends every check", () => {
    const { watchdog, advance, hungCount, pendingCount } = watched(30);
    watchdog.start();
    advance(20 * MINUTE);
    watchdog.start();
    advance(20 * MINUTE);
    expect(hungCount()).toBe(0);

    watchdog.stop();
    watchdog.stop();
    expect(pendingCount()).toBe(0);
    watchdog.progress();
    advance(60 * MINUTE);
    expect(hungCount()).toBe(0);
  });
});

describe("hungReason", () => {
  it("names the watchdog and its period", () => {
    expect(hungReason(30)).toBe("hung: no progress for 30 minutes, the watchdog stopped the run");
  });
});
