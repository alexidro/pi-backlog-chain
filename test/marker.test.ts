import { describe, expect, it } from "vitest";
import { MARKER_TYPE, analysisMarker, batchMarker, listeningMarker, readMarker, type MarkerEntry } from "../src/marker.ts";

const custom = (data: unknown, customType = MARKER_TYPE): MarkerEntry => ({ type: "custom", customType, data });
const message: MarkerEntry = { type: "message" };

describe("batchMarker", () => {
  it("builds a batch marker with a copy of the items", () => {
    const items = ["A", "B"];
    const marker = batchMarker(items);

    expect(marker).toEqual({ kind: "batch", items: ["A", "B"] });
    expect(marker.items).not.toBe(items);
  });

  it("reads back what it builds", () => {
    expect(readMarker([custom(batchMarker(["A", "B"]))])).toEqual({ kind: "batch", items: ["A", "B"] });
  });
});

describe("listeningMarker", () => {
  it("reads back what it builds", () => {
    expect(listeningMarker()).toEqual({ kind: "listening" });
    expect(readMarker([custom(listeningMarker())])).toEqual({ kind: "listening" });
  });

  it("is the marker of the session when it comes last", () => {
    expect(readMarker([custom(batchMarker(["A"])), custom(listeningMarker())])).toEqual({ kind: "listening" });
  });
});

describe("analysisMarker", () => {
  it("reads back what it builds", () => {
    expect(analysisMarker()).toEqual({ kind: "analysis" });
    expect(readMarker([custom(analysisMarker())])).toEqual({ kind: "analysis" });
  });

  it("keeps only the kind", () => {
    expect(readMarker([custom({ kind: "analysis", items: ["A"] })])).toEqual({ kind: "analysis" });
  });

  it("is the marker of the session when it comes last", () => {
    expect(readMarker([custom(batchMarker(["A"])), custom(analysisMarker())])).toEqual({ kind: "analysis" });
  });
});

describe("readMarker", () => {
  it("finds the marker among other entries", () => {
    expect(readMarker([message, custom(batchMarker(["A"])), message])).toEqual({ kind: "batch", items: ["A"] });
  });

  it("is undefined for a session without entries or without a marker", () => {
    expect(readMarker([])).toBeUndefined();
    expect(readMarker([message])).toBeUndefined();
  });

  it("ignores custom entries of other extensions and non-custom entries with the marker type", () => {
    expect(readMarker([custom(batchMarker(["A"]), "other-extension")])).toBeUndefined();
    expect(readMarker([{ type: "custom_message", customType: MARKER_TYPE, data: batchMarker(["A"]) }])).toBeUndefined();
  });

  it("treats malformed data as unmarked", () => {
    const malformed = [
      undefined,
      null,
      "batch",
      { kind: "batch" },
      { kind: "batch", items: [] },
      { kind: "batch", items: ["A", 2] },
      { kind: "batch", items: ["A", ""] },
      { kind: "batch", items: "A" },
      { kind: "other", items: ["A"] },
    ];

    for (const data of malformed) expect(readMarker([custom(data)])).toBeUndefined();
  });

  it("returns the last valid marker, skipping malformed ones", () => {
    const entries = [custom(batchMarker(["A"])), custom(batchMarker(["B"])), custom({ kind: "batch", items: [] })];

    expect(readMarker(entries)).toEqual({ kind: "batch", items: ["B"] });
  });

  it("keeps only the marker fields", () => {
    expect(readMarker([custom({ kind: "batch", items: ["A"], extra: true })])).toEqual({ kind: "batch", items: ["A"] });
  });
});
