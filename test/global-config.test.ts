import { describe, expect, it } from "vitest";
import {
  DEFAULT_GLOBAL_CONFIG,
  isValidTimeZone,
  readGlobalConfig,
  resolveGlobalConfig,
  serializeGlobalConfig,
} from "../src/global-config.ts";
import { memoryFs } from "./helpers.ts";

const reset = { day: "monday", time: "09:00", timezone: "Europe/Rome" };

describe("resolveGlobalConfig", () => {
  it("returns the defaults when the global file is missing", () => {
    expect(resolveGlobalConfig(undefined)).toEqual({ ok: true, config: DEFAULT_GLOBAL_CONFIG });
    expect(DEFAULT_GLOBAL_CONFIG).toEqual({});
  });

  it("accepts an empty object and a complete weekly reset", () => {
    expect(resolveGlobalConfig({})).toEqual({ ok: true, config: {} });
    expect(resolveGlobalConfig({ quotaWeeklyReset: reset })).toEqual({ ok: true, config: { quotaWeeklyReset: reset } });
  });

  it.each([null, [], "x", 3])("rejects a non-object file: %j", (raw) => {
    expect(resolveGlobalConfig(raw)).toEqual({ ok: false, errors: ["global config must be a JSON object"] });
  });

  it("validates every field of the weekly reset", () => {
    expect(resolveGlobalConfig({ quotaWeeklyReset: { day: "Mon", time: "9:00", timezone: "Mars/Olympus" } })).toEqual({
      ok: false,
      errors: [
        "quotaWeeklyReset.day must be one of monday, tuesday, wednesday, thursday, friday, saturday, sunday",
        "quotaWeeklyReset.time must be a 24-hour time as HH:MM",
        "quotaWeeklyReset.timezone must be an IANA time zone such as Europe/Rome",
      ],
    });
  });

  it.each(["24:00", "12:60", "noon", ""])("rejects the time %j", (time) => {
    expect(resolveGlobalConfig({ quotaWeeklyReset: { ...reset, time } })).toEqual({
      ok: false,
      errors: ["quotaWeeklyReset.time must be a 24-hour time as HH:MM"],
    });
  });

  it("requires day, time and timezone together", () => {
    expect(resolveGlobalConfig({ quotaWeeklyReset: { day: "friday" } })).toEqual({
      ok: false,
      errors: ["quotaWeeklyReset.time is required", "quotaWeeklyReset.timezone is required"],
    });
  });

  it("rejects unknown keys at any depth", () => {
    expect(resolveGlobalConfig({ quota: 1, quotaWeeklyReset: { ...reset, hour: 9 } })).toEqual({
      ok: false,
      errors: ["quota is not a known option", "quotaWeeklyReset.hour is not a known option"],
    });
  });

  it("rejects a weekly reset that is not an object", () => {
    expect(resolveGlobalConfig({ quotaWeeklyReset: "monday" })).toEqual({
      ok: false,
      errors: ["quotaWeeklyReset must be an object"],
    });
  });
});

describe("isValidTimeZone", () => {
  it.each(["Europe/Rome", "UTC", "America/New_York"])("accepts %s", (zone) => {
    expect(isValidTimeZone(zone)).toBe(true);
  });

  it.each(["Mars/Olympus", "", " ", 3, undefined])("rejects %j", (zone) => {
    expect(isValidTimeZone(zone)).toBe(false);
  });
});

describe("serializeGlobalConfig", () => {
  it("writes the weekly reset with its fields in a fixed order", () => {
    const text = serializeGlobalConfig({ quotaWeeklyReset: { timezone: "UTC", time: "10:30", day: "sunday" } });

    expect(text).toBe('{\n  "quotaWeeklyReset": {\n    "day": "sunday",\n    "time": "10:30",\n    "timezone": "UTC"\n  }\n}\n');
  });

  it("writes an empty object when there is no reset", () => {
    expect(serializeGlobalConfig({})).toBe("{}\n");
  });
});

describe("readGlobalConfig", () => {
  const file = "/home/op/.pi/agent/chain.json";

  it("reads the weekly reset, and the defaults when the file is missing", async () => {
    const { fs } = memoryFs({ [file]: JSON.stringify({ quotaWeeklyReset: reset }) });
    expect(await readGlobalConfig(fs, file)).toEqual({ ok: true, config: { quotaWeeklyReset: reset } });
    expect(await readGlobalConfig(memoryFs().fs, file)).toEqual({ ok: true, config: DEFAULT_GLOBAL_CONFIG });
  });

  it("reports a file that is not JSON or not valid", async () => {
    expect(await readGlobalConfig(memoryFs({ [file]: "{" }).fs, file)).toMatchObject({ ok: false });
    expect(await readGlobalConfig(memoryFs({ [file]: '{"reset": 1}' }).fs, file)).toEqual({
      ok: false,
      errors: ["reset is not a known option"],
    });
  });
});
