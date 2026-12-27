import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizePiPath, piReadCandidates, resolvePiPath, type PiPathEnv } from "../src/pi-paths.ts";

const LINUX: PiPathEnv = { homeDir: "/home/ann", platform: "linux" };
const WINDOWS: PiPathEnv = { homeDir: "C:\\Users\\ann", platform: "win32" };

describe("normalizePiPath", () => {
  it("expands ~ and ~/ to the home folder, and nothing else that starts with ~", () => {
    expect(normalizePiPath("~", LINUX)).toBe("/home/ann");
    expect(normalizePiPath("~/notes.md", LINUX)).toBe("/home/ann/notes.md");
    expect(normalizePiPath("~ann/notes.md", LINUX)).toBe("~ann/notes.md");
    expect(normalizePiPath("~\\notes.md", LINUX)).toBe("~\\notes.md");
  });

  it("turns a file:// URL into its path, and leaves file: without slashes as a name", () => {
    expect(normalizePiPath("file:///p/a%20b.md", LINUX)).toBe("/p/a b.md");
    expect(normalizePiPath("file:docs/a.md", LINUX)).toBe("file:docs/a.md");
    expect(() => normalizePiPath("file://%zz/a.md", LINUX)).toThrow();
  });

  it("leaves a leading @, spaces and Unicode spaces alone", () => {
    expect(normalizePiPath("@docs/specs/a.md", LINUX)).toBe("@docs/specs/a.md");
    expect(normalizePiPath(" docs/a\u00A0b.md ", LINUX)).toBe(" docs/a\u00A0b.md ");
  });

  it("on Windows also expands ~\\ and turns /c/dir shell paths into drive paths", () => {
    expect(normalizePiPath("~\\notes.md", WINDOWS)).toBe(join("C:\\Users\\ann", "notes.md"));
    expect(normalizePiPath("/c/proj/a.md", WINDOWS)).toBe("C:\\proj\\a.md");
    expect(normalizePiPath("/mnt/d/proj", WINDOWS)).toBe("D:\\proj");
    expect(normalizePiPath("//server/share", WINDOWS)).toBe("//server/share");
  });
});

describe("resolvePiPath", () => {
  it("places a relative path in the base folder and keeps an absolute one", () => {
    expect(resolvePiPath("docs/a.md", "/p", LINUX)).toBe("/p/docs/a.md");
    expect(resolvePiPath("/etc/a.md", "/p", LINUX)).toBe("/etc/a.md");
    expect(resolvePiPath("docs/../a.md", "/p", LINUX)).toBe("/p/a.md");
  });

  it("keeps a leading @ as a name: @docs/a.md is a folder called @docs", () => {
    expect(resolvePiPath("@docs/a.md", "/p", LINUX)).toBe("/p/@docs/a.md");
    expect(resolvePiPath("@/etc/a.md", "/p", LINUX)).toBe("/p/@/etc/a.md");
  });

  it("resolves ~ against the home folder, not the base folder", () => {
    expect(resolvePiPath("~/a.md", "/p", LINUX)).toBe("/home/ann/a.md");
    expect(resolvePiPath("file:///p/docs/a.md", "/q", LINUX)).toBe("/p/docs/a.md");
  });
});

describe("piReadCandidates", () => {
  it("is the path alone when no spelling differs", () => {
    expect(piReadCandidates("docs/specs/A-01.md", "/p", LINUX)).toEqual(["/p/docs/specs/A-01.md"]);
  });

  it("starts with the path as written, then its spellings, then the path with plain spaces", () => {
    expect(piReadCandidates("docs/Shot 1 PM.png", "/p", LINUX)).toEqual(["/p/docs/Shot 1 PM.png", "/p/docs/Shot 1\u202FPM.png"]);
    expect(piReadCandidates("docs/it's.md", "/p", LINUX)).toEqual(["/p/docs/it's.md", "/p/docs/it\u2019s.md"]);
    expect(piReadCandidates("docs/a\u00A0b.md", "/p", LINUX)).toEqual(["/p/docs/a\u00A0b.md", "/p/docs/a b.md"]);
  });

  it("includes the decomposed (NFD) spelling of an accented name", () => {
    const written = "docs/caf\u00E9.md";
    expect(piReadCandidates(written, "/p", LINUX)).toEqual(["/p/docs/caf\u00E9.md", "/p/docs/cafe\u0301.md"]);
  });

  it("varies the decoded names of a file URL and writes them back as URLs", () => {
    expect(piReadCandidates("file:///p/docs/it's.md", "/q", LINUX)).toEqual(["/p/docs/it's.md", "/p/docs/it\u2019s.md"]);
  });

  it("does not vary the base folder", () => {
    expect(piReadCandidates("a.md", "/p/it's", LINUX)).toEqual(["/p/it's/a.md"]);
  });

  it("keeps a leading @ in every candidate", () => {
    expect(piReadCandidates("@docs/it's.md", "/p", LINUX)).toEqual(["/p/@docs/it's.md", "/p/@docs/it\u2019s.md"]);
  });

  it("throws for a malformed file URL, as Pi does", () => {
    expect(() => piReadCandidates("file://%zz/a.md", "/p", LINUX)).toThrow();
  });
});
