import { describe, expect, it } from "vitest";
import {
  ANALYSIS_STATUS,
  ANALYSIS_TITLE,
  addItem,
  analystLockPath,
  analystWriteDirs,
  checkAnalystWrite,
  checkAnalystWritePath,
  checkPromotion,
  drainPromotionQueue,
  itemContentErrors,
  itemIdError,
  nodeRealPath,
  promoteCommitMessage,
  promoteDraft,
  promotedText,
  promoteNow,
  promoteQueueDir,
  queuePromotion,
  queuedPromotions,
  updateItem,
  withAnalystLock,
  type LockOwner,
  type RealPath,
  type WriteGuardEnv,
} from "../src/analyst.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import type { ChainPaths } from "../src/files.ts";
import type { GitResult } from "../src/git.ts";
import { fakeGit, memoryFs, stateWith } from "./helpers.ts";

const ROOT = "/p";
const PATHS: ChainPaths = { root: ROOT, configDir: ".pi" };
const CONFIG = { specsDir: "docs/specs", analystStagingDir: ".pi/chain/staging", logsDir: ".pi/chain/logs" };
const ALLOWED = analystWriteDirs(CONFIG);
const SPEC = "---\nsize: S\narea: core\n---\n\n# A-01: Something\n";
const OTHER_SPEC = "---\nsize: M\n---\n\n# A-01: Something else\n";

/**
 * A `RealPath` over a fixed table: each existing path maps to its real path (itself, or a symlink's target); a
 * missing entry does not exist; an Error entry throws.
 */
const realpaths =
  (table: Readonly<Record<string, string | Error>>): RealPath =>
  async (path) => {
    const entry = table[path];
    if (entry instanceof Error) throw entry;
    return entry ?? null;
  };

const PROJECT = realpaths({
  "/": "/",
  "/p": "/p",
  "/p/docs": "/p/docs",
  "/p/docs/specs": "/p/docs/specs",
  "/p/docs/specs/A-01.md": "/p/docs/specs/A-01.md",
  "/p/docs/specs/escape": "/etc",
  "/p/docs/specs/inner": "/p/docs/specs/real-inner",
  "/p/docs/specs/real-inner": "/p/docs/specs/real-inner",
  "/p/docs/specs/link.md": "/p/src/index.ts",
  "/p/docs/specs/broken": new Error("/p/docs/specs/broken is a symlink to a missing target"),
  "/p/src": "/p/src",
  "/p/src/index.ts": "/p/src/index.ts",
  "/p/.pi": "/p/.pi",
  "/p/.pi/chain": "/p/.pi/chain",
});

const HOME = "/home/ann";
const guardEnv = (realpath: RealPath = PROJECT): WriteGuardEnv => ({ realpath, configDir: ".pi", piPaths: { homeDir: HOME, platform: "linux" } });
const check = (input: unknown, realpath: RealPath = PROJECT) => checkAnalystWritePath("write", input, ROOT, ALLOWED, CONFIG.logsDir, guardEnv(realpath));
const checkEdit = (input: unknown, realpath: RealPath = PROJECT) => checkAnalystWritePath("edit", input, ROOT, ALLOWED, CONFIG.logsDir, guardEnv(realpath));

describe("session look", () => {
  it("has the analysis title and a yellow status", () => {
    expect(ANALYSIS_TITLE).toBe("π Analysis");
    expect(ANALYSIS_STATUS).toEqual({ text: "backlog analysis", color: "warning" });
  });
});

describe("checkAnalystWritePath", () => {
  it("accepts a new or existing file in the specs folder and in the staging folder", async () => {
    expect(await check("docs/specs/A-01.md")).toEqual({ ok: true, path: "/p/docs/specs/A-01.md" });
    expect(await check("docs/specs/B-01.md")).toEqual({ ok: true, path: "/p/docs/specs/B-01.md" });
    // The staging folder does not exist yet: its nearest existing parent is resolved.
    expect(await check(".pi/chain/staging/B-01.md")).toEqual({ ok: true, path: "/p/.pi/chain/staging/B-01.md" });
    expect(await check(".pi/chain/staging/new/deep/B-01.md")).toEqual({ ok: true, path: "/p/.pi/chain/staging/new/deep/B-01.md" });
  });

  it("accepts an absolute path inside an allowed folder", async () => {
    expect(await check("/p/docs/specs/B-01.md")).toEqual({ ok: true, path: "/p/docs/specs/B-01.md" });
  });

  it("keeps a leading @ as part of the name, as Pi 1.11 does: @docs/specs is a folder of the project root", async () => {
    expect(await check("@docs/specs/B-01.md")).toEqual({
      ok: false,
      reason: "@docs/specs/B-01.md is outside docs/specs and .pi/chain/staging: analysis sessions write specs and drafts only",
    });
    expect((await check("@.pi/chain/staging/B-01.md")).ok).toBe(false);
    expect((await checkEdit("@docs/specs/A-01.md")).ok).toBe(false);
    // The @ stays in the name of the file too: docs/specs/@B-01.md is a file in the specs folder.
    expect(await check("docs/specs/@B-01.md")).toEqual({ ok: true, path: "/p/docs/specs/@B-01.md" });
  });

  it("accepts .. that stays inside an allowed folder", async () => {
    expect(await check("docs/specs/sub/../B-01.md")).toEqual({ ok: true, path: "/p/docs/specs/B-01.md" });
  });

  it("refuses files elsewhere in the project, the folders themselves and other chain files", async () => {
    for (const path of ["src/index.ts", "README.md", "docs/other.md", "docs/specs", ".pi/chain/state.json", ".pi/chain/staging", ".pi/chain.json"]) {
      const result = await check(path);
      expect(result.ok, path).toBe(false);
    }
    expect(await check("src/index.ts")).toEqual({
      ok: false,
      reason: "src/index.ts is outside docs/specs and .pi/chain/staging: analysis sessions write specs and drafts only",
    });
  });

  it("refuses traversal out of an allowed folder and paths outside the project", async () => {
    expect((await check("docs/specs/../../src/index.ts")).ok).toBe(false);
    expect(await check("docs/specs/../../../etc/passwd")).toEqual({ ok: false, reason: "docs/specs/../../../etc/passwd is outside the project" });
    expect(await check("/etc/passwd")).toEqual({ ok: false, reason: "/etc/passwd is outside the project" });
    expect(await check("@/etc/passwd")).toEqual({
      ok: false,
      reason: "@/etc/passwd is outside docs/specs and .pi/chain/staging: analysis sessions write specs and drafts only",
    });
    expect(await check("..")).toEqual({ ok: false, reason: ".. is outside the project" });
    expect((await check("/p")).ok).toBe(false);
  });

  it("refuses a sibling folder whose name starts like the project", async () => {
    expect(await check("/p2/docs/specs/A-01.md")).toEqual({ ok: false, reason: "/p2/docs/specs/A-01.md is outside the project" });
  });

  it("follows symlinks: a link inside the specs folder pointing elsewhere is refused", async () => {
    expect((await check("docs/specs/escape/passwd")).ok).toBe(false);
    expect((await check("docs/specs/link.md")).ok).toBe(false);
    expect(await check("docs/specs/inner/B-01.md")).toEqual({ ok: true, path: "/p/docs/specs/real-inner/B-01.md" });
  });

  it("follows a symlinked specs folder to its target", async () => {
    const linked = realpaths({ "/": "/", "/p": "/p", "/p/docs": "/p/docs", "/p/docs/specs": "/data/specs", "/p/.pi": "/p/.pi" });
    expect(await check("docs/specs/B-01.md", linked)).toEqual({ ok: true, path: "/data/specs/B-01.md" });
  });

  it("fails closed when the path is missing, not a string or cannot be resolved", async () => {
    for (const input of [undefined, null, 3, {}, ["docs/specs/A.md"], "", "  "]) {
      expect(await check(input)).toEqual({ ok: false, reason: "the path is missing" });
    }
    expect(await check("docs/specs/broken/B-01.md")).toEqual({
      ok: false,
      reason: "docs/specs/broken/B-01.md could not be resolved: /p/docs/specs/broken is a symlink to a missing target",
    });
    const nothing: RealPath = async () => null;
    expect((await check("docs/specs/B-01.md", nothing)).ok).toBe(false);
  });

  it("resolves ~ and file:// as Pi does, then checks the result", async () => {
    expect(await check("~/notes.md")).toEqual({ ok: false, reason: "~/notes.md is outside the project" });
    expect(await check("~")).toEqual({ ok: false, reason: "~ is outside the project" });
    expect(await check("file:///etc/passwd")).toEqual({ ok: false, reason: "file:///etc/passwd is outside the project" });
    expect(await check("file:///p/docs/specs/B-01.md")).toEqual({ ok: true, path: "/p/docs/specs/B-01.md" });
    // A relative name that only starts like those forms stays inside the project folder it names.
    expect((await check("file:docs/specs/B-01.md")).ok).toBe(false);
    expect(await check("~x/B-01.md")).toEqual({
      ok: false,
      reason: "~x/B-01.md is outside docs/specs and .pi/chain/staging: analysis sessions write specs and drafts only",
    });
  });

  it("accepts a home folder inside an allowed folder only through the path Pi would write", async () => {
    const env = { ...guardEnv(), piPaths: { homeDir: "/p/docs/specs", platform: "linux" as const } };
    expect(await checkAnalystWritePath("write", "~/B-01.md", ROOT, ALLOWED, CONFIG.logsDir, env)).toEqual({ ok: true, path: "/p/docs/specs/B-01.md" });
  });

  it("refuses a malformed file URL: Pi would fail on it, and the guard fails closed", async () => {
    const result = await check("file://%zz/B-01.md");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("could not be resolved");
  });

  it("keeps Unicode spaces in the name for write, as Pi does", async () => {
    expect(await check("docs/specs/My\u00A0spec.md")).toEqual({ ok: true, path: "/p/docs/specs/My\u00A0spec.md" });
    expect((await check("docs\u00A0specs/B-01.md")).ok).toBe(false);
  });

  it("checks the file edit touches: the first spelling that exists, as Pi's lookup does", async () => {
    // Pi's edit looks for a name with a plain space first, and a name with a NBSP after; the one found is edited.
    const table = realpaths({ "/": "/", "/p": "/p", "/p/docs": "/p/docs", "/p/docs/specs": "/p/docs/specs", "/p/docs/specs/My spec.md": "/p/docs/specs/My spec.md" });
    expect(await checkEdit("docs/specs/My\u00A0spec.md", table)).toEqual({ ok: true, path: "/p/docs/specs/My spec.md" });
    // Nothing exists: the path as written is checked (edit then fails by itself).
    expect(await checkEdit("docs/specs/B-01.md")).toEqual({ ok: true, path: "/p/docs/specs/B-01.md" });
  });

  it("refuses an edit whose existing spelling is outside the allowed folders", async () => {
    // The spelling with a curly apostrophe exists outside the specs folder through a link; the written one does not.
    const table = realpaths({
      "/": "/",
      "/p": "/p",
      "/p/docs": "/p/docs",
      "/p/docs/specs": "/p/docs/specs",
      "/p/docs/specs/it\u2019s.md": "/p/README.md",
    });
    expect((await checkEdit("docs/specs/it's.md", table)).ok).toBe(false);
    expect((await check("docs/specs/it's.md", table)).ok).toBe(true);
  });

  it("fails closed when looking for the file edit touches fails", async () => {
    const result = await checkEdit("docs/specs/broken");
    expect(result).toEqual({
      ok: false,
      reason: "docs/specs/broken could not be resolved: /p/docs/specs/broken is a symlink to a missing target",
    });
  });
});

describe("checkAnalystWritePath: Pi's and git's own files", () => {
  const SETTLED = {
    "/": "/",
    "/p": "/p",
    "/p/docs": "/p/docs",
    "/p/docs/specs": "/p/docs/specs",
    "/p/.pi": "/p/.pi",
    "/p/.pi/chain": "/p/.pi/chain",
    "/p/.pi/chain/staging": "/p/.pi/chain/staging",
    "/p/.pi/chain.json": "/p/.pi/chain.json",
    "/p/.git": "/p/.git",
  };
  const run = (input: string, dirs: readonly string[], table: Readonly<Record<string, string | Error>> = SETTLED, logsDir = ".pi/chain/logs") =>
    checkAnalystWritePath("write", input, ROOT, dirs, logsDir, guardEnv(realpaths(table)));

  it("accepts the default staging folder and a folder under .pi/chain the chain does not use", async () => {
    expect(await run(".pi/chain/staging/B-01.md", ALLOWED)).toEqual({ ok: true, path: "/p/.pi/chain/staging/B-01.md" });
    expect(await run(".pi/chain/drafts/B-01.md", ["docs/specs", ".pi/chain/drafts"])).toEqual({ ok: true, path: "/p/.pi/chain/drafts/B-01.md" });
  });

  it("refuses .pi and .git files outside the allowed folders, in any case", async () => {
    for (const path of [".pi/chain.json", ".pi/extensions/x.ts", ".pi/chain/state.json", ".git/hooks/pre-commit", ".GIT/config", ".PI/chain.json"]) {
      expect((await run(path, ALLOWED)).ok, path).toBe(false);
    }
    expect(await run(".pi/chain.json", ALLOWED)).toEqual({
      ok: false,
      reason: ".pi/chain.json is in .pi/ or .git/: analysis sessions never write there, except in their own folders",
    });
  });

  it.each([
    [".", "it is the project root"],
    [".pi", "Pi loads its settings and code from .pi/"],
    [".pi/chain", "the chain keeps its own files in .pi/chain/"],
    [".pi/chain/notes", "the chain keeps its own files in .pi/chain/"],
    [".git/hooks", "git keeps its settings and hooks"],
  ])("refuses an allowed folder %s itself, as a second line behind the config check", async (dir, why) => {
    const result = await run(`${dir}/chain.json`, ["docs/specs", dir]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(`${dir} is refused: analysis sessions write in it, and ${why}`);
  });

  it("refuses an allowed folder that is a link into .pi, and what is written through it", async () => {
    const linked = { ...SETTLED, "/p/docs/specs": "/p/.pi" };
    const result = await run("docs/specs/chain.json", ALLOWED, linked);
    expect(result).toEqual({
      ok: false,
      reason:
        "docs/specs/chain.json: docs/specs (a link to /p/.pi) is refused: analysis sessions write in it, and Pi loads its settings and code from .pi/",
    });
    expect((await run("docs/specs/extensions/x.ts", ALLOWED, linked)).ok).toBe(false);
  });

  it("refuses allowed folders that are links into .git, into the chain's own files, or to the project root or above", async () => {
    for (const target of ["/p/.git", "/p/.git/hooks", "/p/.pi/extensions", "/p/.pi/chain", "/p/.pi/chain/notes", "/p", "/", "/p/.PI"]) {
      const linked = { ...SETTLED, "/p/docs/specs": target };
      expect((await run("docs/specs/x", ALLOWED, linked)).ok, target).toBe(false);
    }
  });

  it("accepts a link from an allowed folder to a folder of the project that is not special", async () => {
    const linked = { ...SETTLED, "/p/docs/specs": "/p/docs/real" };
    expect(await run("docs/specs/B-01.md", ALLOWED, linked)).toEqual({ ok: true, path: "/p/docs/real/B-01.md" });
  });

  it("accepts a staging folder under .pi/chain that is a link into another folder under .pi/chain only when that passes too", async () => {
    const okLink = { ...SETTLED, "/p/.pi/chain/staging": "/p/.pi/chain/drafts" };
    expect(await run(".pi/chain/staging/B-01.md", ALLOWED, okLink)).toEqual({ ok: true, path: "/p/.pi/chain/drafts/B-01.md" });
    const badLink = { ...SETTLED, "/p/.pi/chain/staging": "/p/.pi/extensions" };
    expect((await run(".pi/chain/staging/B-01.md", ALLOWED, badLink)).ok).toBe(false);
  });

  it("refuses a link inside an allowed folder that leads into .pi or .git", async () => {
    const linked = { ...SETTLED, "/p/docs/specs/pi": "/p/.pi", "/p/docs/specs/git": "/p/.git" };
    expect((await run("docs/specs/pi/chain.json", ALLOWED, linked)).ok).toBe(false);
    expect((await run("docs/specs/git/hooks/pre-commit", ALLOWED, linked)).ok).toBe(false);
  });

  it("compares real paths when the project root is itself a link", async () => {
    const table = {
      "/": "/",
      "/p": "/real/p",
      "/real": "/real",
      "/real/p": "/real/p",
      "/p/docs": "/real/p/docs",
      "/p/docs/specs": "/real/p/.pi",
      "/p/.pi": "/real/p/.pi",
      "/real/p/.pi": "/real/p/.pi",
    };
    expect((await run("docs/specs/chain.json", ALLOWED, table)).ok).toBe(false);
    const fine = { ...table, "/p/docs/specs": "/real/p/docs/specs" };
    expect(await run("docs/specs/B-01.md", ALLOWED, fine)).toEqual({ ok: true, path: "/real/p/docs/specs/B-01.md" });
  });

  it("refuses a write into a .git folder below an allowed folder, in any case", async () => {
    for (const path of ["docs/specs/.git/config", "docs/specs/.git/HEAD", "docs/specs/.GIT/hooks/pre-commit", "docs/specs/a/.git/hooks/x", ".pi/chain/staging/.git/config"]) {
      const result = await run(path, ALLOWED);
      expect(result, path).toEqual({
        ok: false,
        reason: `${path} is in a .git folder: git runs code from there, so analysis sessions never write in it`,
      });
    }
    expect((await run("docs/specs/.gitignore", ALLOWED)).ok).toBe(true);
  });

  it("refuses allowed folders with a .git part at any depth", async () => {
    for (const dir of ["docs/.git", "tools/lib/.git/hooks", "docs/.GIT"]) {
      const result = await run(`${dir}/x`, ["docs/specs", dir]);
      expect(result.ok, dir).toBe(false);
      if (!result.ok) expect(result.reason).toContain(`${dir} is refused: analysis sessions write in it, and git keeps its settings`);
    }
  });

  it("refuses a link inside an allowed folder to a .git folder below the project", async () => {
    const linked = { ...SETTLED, "/p/docs/specs/mirror": "/p/vendor/.git" };
    expect((await run("docs/specs/mirror/hooks/pre-commit", ALLOWED, linked)).ok).toBe(false);
  });

  it("does not refuse a write because folders above the project are called .git or .pi", async () => {
    const table = Object.fromEntries(["/", "/.git", "/.git/work", "/.git/work/p", "/.git/work/p/docs", "/.git/work/p/docs/specs"].map((path) => [path, path]));
    const result = await checkAnalystWritePath("write", "docs/specs/B-01.md", "/.git/work/p", ALLOWED, ".pi/chain/logs", guardEnv(realpaths(table)));
    expect(result).toEqual({ ok: true, path: "/.git/work/p/docs/specs/B-01.md" });
    const piAbove = { ...table, "/.pi": "/.pi", "/.git/work/p/.pi": "/.git/work/p/.pi" };
    const staging = await checkAnalystWritePath("write", ".pi/chain/staging/B-01.md", "/.git/work/p", ALLOWED, ".pi/chain/logs", guardEnv(realpaths(piAbove)));
    expect(staging.ok).toBe(true);
  });

  it("strips trailing dots and spaces from names on Windows, which ignores them", async () => {
    const windows = { ...guardEnv(realpaths(SETTLED)), piPaths: { homeDir: HOME, platform: "win32" as const } };
    const win = (input: string, dirs: readonly string[]) => checkAnalystWritePath("write", input, ROOT, dirs, ".pi/chain/logs", windows);
    expect((await win("docs/specs/.git./hooks/x", ALLOWED)).ok).toBe(false);
    expect((await win("docs/specs/.git /config", ALLOWED)).ok).toBe(false);
    expect((await win("docs/.git./x", ["docs/specs", "docs/.git."])).ok).toBe(false);
    expect((await run("docs/specs/.git./x", ALLOWED)).ok).toBe(true);
  });

  describe("when .pi or .git is a link", () => {
    const LINKED = {
      "/": "/",
      "/p": "/p",
      "/p/config": "/p/config",
      "/p/config/pi": "/p/config/pi",
      "/p/config/pi/chain": "/p/config/pi/chain",
      "/p/config/pi/chain/staging": "/p/config/pi/chain/staging",
      "/p/.pi": "/p/config/pi",
      "/p/.pi/chain": "/p/config/pi/chain",
      "/p/.pi/chain/staging": "/p/config/pi/chain/staging",
      "/p/docs": "/p/docs",
      "/p/docs/specs": "/p/docs/specs",
    };

    it("refuses a specs folder that holds the real Pi folder, and what is written in it", async () => {
      for (const path of ["config/pi/extensions/x.ts", "config/pi/chain.json", "config/pi/settings.json", "config/other.md"]) {
        const result = await run(path, ["config", ".pi/chain/staging"], LINKED);
        expect(result.ok, path).toBe(false);
        if (!result.ok) expect(result.reason).toContain("config is refused: analysis sessions write in it, and it contains the project's .pi/ and .git/ folders");
      }
    });

    it("refuses a write into the real Pi folder through its other name", async () => {
      const result = await run("config/pi/extensions/x.ts", ALLOWED, LINKED);
      expect(result).toEqual({
        ok: false,
        reason: "config/pi/extensions/x.ts is in .pi/ or .git/: analysis sessions never write there, except in their own folders",
      });
      expect((await run(".pi/chain.json", ALLOWED, LINKED)).ok).toBe(false);
    });

    it("refuses a folder inside the real Pi folder that the folder rule refuses", async () => {
      const result = await run("config/pi/extensions/x.ts", ["docs/specs", "config/pi/extensions"], { ...LINKED, "/p/config/pi/extensions": "/p/config/pi/extensions" });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain("Pi loads its settings and code from .pi/");
    });

    it("keeps the default staging folder valid", async () => {
      expect(await run(".pi/chain/staging/B-01.md", ALLOWED, LINKED)).toEqual({ ok: true, path: "/p/config/pi/chain/staging/B-01.md" });
      expect(await run("config/pi/chain/staging/B-01.md", ALLOWED, LINKED)).toEqual({ ok: true, path: "/p/config/pi/chain/staging/B-01.md" });
    });

    it("refuses a specs folder that holds a .git that is a link, and writes into that .git", async () => {
      const table = { "/": "/", "/p": "/p", "/p/vcs": "/p/vcs", "/p/vcs/git": "/p/vcs/git", "/p/.git": "/p/vcs/git" };
      const held = await run("vcs/x", ["vcs"], table);
      expect(held.ok).toBe(false);
      expect((await run("vcs/git/hooks/pre-commit", ["docs/specs"], table)).ok).toBe(false);
      expect((await run(".git/config", ALLOWED, table)).ok).toBe(false);
    });
  });

  it("treats a logs folder under .pi/chain as the chain's own", async () => {
    const dirs = ["docs/specs", ".pi/chain/mylogs/drafts"];
    expect((await run(".pi/chain/mylogs/drafts/x.md", dirs, SETTLED, ".pi/chain/mylogs")).ok).toBe(false);
    expect((await run(".pi/chain/mylogs/drafts/x.md", dirs, SETTLED, "logs")).ok).toBe(true);
  });
});

describe("checkAnalystWrite", () => {
  const write = (input: unknown, state = stateWith({ "A-01": "in_progress", "B-01": "done" }), realpath: RealPath = PROJECT) =>
    checkAnalystWrite("write", input, ROOT, CONFIG, state, guardEnv(realpath));

  it("refuses the spec of an in_progress item, pointing to /backlog-chain-note", async () => {
    const result = await write("docs/specs/A-01.md");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("docs/specs/A-01.md: A-01 is in progress in the chain");
      expect(result.reason).toContain("/backlog-chain-note");
    }
  });

  it("matches on the real path: .. forms and links to the running spec are refused", async () => {
    expect((await write("docs/specs/sub/../A-01.md")).ok).toBe(false);
    expect((await write("/p/docs/specs/A-01.md")).ok).toBe(false);
    const linked = realpaths({ "/": "/", "/p": "/p", "/p/docs": "/p/docs", "/p/docs/specs": "/p/docs/specs", "/p/docs/specs/alias.md": "/p/docs/specs/A-01.md" });
    expect((await write("docs/specs/alias.md", undefined, linked)).ok).toBe(false);
  });

  it("allows the specs of items not in progress, new specs, and the draft of an in_progress id", async () => {
    expect(await write("docs/specs/B-01.md")).toEqual({ ok: true, path: "/p/docs/specs/B-01.md" });
    expect(await write("docs/specs/C-01.md")).toEqual({ ok: true, path: "/p/docs/specs/C-01.md" });
    expect(await write(".pi/chain/staging/A-01.md")).toEqual({ ok: true, path: "/p/.pi/chain/staging/A-01.md" });
    expect(await write("docs/specs/A-01.md", stateWith({}))).toEqual({ ok: true, path: "/p/docs/specs/A-01.md" });
  });

  it("refuses a specs folder that links into .pi", async () => {
    const linked = realpaths({ "/": "/", "/p": "/p", "/p/docs": "/p/docs", "/p/docs/specs": "/p/.pi", "/p/.pi": "/p/.pi" });
    const result = await write("docs/specs/chain.json", stateWith({}), linked);
    expect(result.ok).toBe(false);
  });

  it("keeps the folder checks of checkAnalystWritePath", async () => {
    expect(await write("src/index.ts")).toEqual(await check("src/index.ts"));
  });

  it("protects the spec of an in_progress item against the path forms of edit and write alike", async () => {
    const inProgress = stateWith({ "A-01": "in_progress" });
    expect((await checkAnalystWrite("edit", "docs/specs/A-01.md", ROOT, CONFIG, inProgress, guardEnv())).ok).toBe(false);
    expect((await checkAnalystWrite("edit", "docs/specs/sub/../A-01.md", ROOT, CONFIG, inProgress, guardEnv())).ok).toBe(false);
    // @docs/specs/A-01.md is a file Pi writes outside the specs folder: refused by the folder rule, not by the state.
    const result = await checkAnalystWrite("write", "@docs/specs/A-01.md", ROOT, CONFIG, inProgress, guardEnv());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("is outside docs/specs");
  });
});

describe("nodeRealPath", () => {
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

  it("returns the real path of an existing path", async () => {
    const realpath = nodeRealPath({ realpath: async (path) => `/real${path}`, lstat: async () => ({}) });
    expect(await realpath("/p/a")).toBe("/real/p/a");
  });

  it("returns null when nothing exists at the path", async () => {
    const realpath = nodeRealPath({
      realpath: async () => {
        throw enoent();
      },
      lstat: async () => {
        throw enoent();
      },
    });
    expect(await realpath("/p/a")).toBeNull();
  });

  it("throws for a symlink to a missing target", async () => {
    const realpath = nodeRealPath({
      realpath: async () => {
        throw enoent();
      },
      lstat: async () => ({}),
    });
    await expect(realpath("/p/link")).rejects.toThrow("/p/link is a symlink to a missing target");
  });

  it("throws any other error", async () => {
    const denied = Object.assign(new Error("EACCES"), { code: "EACCES" });
    const realpath = nodeRealPath({
      realpath: async () => {
        throw denied;
      },
      lstat: async () => ({}),
    });
    await expect(realpath("/p/a")).rejects.toBe(denied);
  });
});

describe("itemIdError and itemContentErrors", () => {
  it("accepts a valid id and spec", () => {
    expect(itemIdError("A-01")).toBeUndefined();
    expect(itemContentErrors("A-01", SPEC)).toEqual([]);
  });

  it("refuses ids starting with _ and ids naming ignored or invalid files", () => {
    expect(itemIdError("_template")).toBe("_template: ids starting with _ name ignored files, not items");
    expect(itemIdError("README")).toBe("README: README.md is an ignored file, not an item");
    expect(itemIdError("../A")).toContain("is not a valid item id");
    expect(itemIdError("a/b")).toContain("is not a valid item id");
    expect(itemIdError("")).toContain("is not a valid item id");
  });

  it("reports the frontmatter errors of parseItem", () => {
    expect(itemContentErrors("A-01", "---\nsize: XL\n---\n")).toEqual(["A-01: size must be one of S, M, L"]);
    expect(itemContentErrors("A-01", "---\nid: B-01\n---\n")).toEqual(["A-01: id B-01 does not match file name A-01"]);
  });
});

describe("addItem", () => {
  it("writes a new draft atomically into the staging folder", async () => {
    const { fs, files, ops } = memoryFs();

    expect(await addItem(fs, ROOT, CONFIG, { id: "A-01", folder: "staging", content: SPEC })).toEqual({
      ok: true,
      value: ".pi/chain/staging/A-01.md",
    });
    expect(files.get("/p/.pi/chain/staging/A-01.md")).toBe(SPEC);
    expect(ops).toContainEqual({ op: "rename", from: "/p/.pi/chain/staging/.A-01.md.tmp", to: "/p/.pi/chain/staging/A-01.md" });
  });

  it("writes a new spec into the specs folder", async () => {
    const { fs, files } = memoryFs();

    expect(await addItem(fs, ROOT, CONFIG, { id: "A-01", folder: "specs", content: SPEC })).toEqual({ ok: true, value: "docs/specs/A-01.md" });
    expect(files.get("/p/docs/specs/A-01.md")).toBe(SPEC);
  });

  it("refuses an invalid spec and writes nothing", async () => {
    const { fs, files } = memoryFs();

    expect(await addItem(fs, ROOT, CONFIG, { id: "A-01", folder: "staging", content: "---\nmode: fast\n---\n" })).toEqual({
      ok: false,
      error: "invalid spec: A-01: mode must be one of direct, pipeline, heavy",
    });
    expect(files.size).toBe(0);
  });

  it("refuses ids starting with _", async () => {
    const { fs, files } = memoryFs();

    const result = await addItem(fs, ROOT, CONFIG, { id: "_template", folder: "specs", content: SPEC });
    expect(result.ok).toBe(false);
    expect(files.size).toBe(0);
  });

  it("refuses an id that already exists in the target folder or in the specs folder", async () => {
    const { fs, files } = memoryFs({ "/p/docs/specs/A-01.md": OTHER_SPEC, "/p/.pi/chain/staging/B-01.md": OTHER_SPEC });

    expect(await addItem(fs, ROOT, CONFIG, { id: "A-01", folder: "staging", content: SPEC })).toEqual({
      ok: false,
      error: "A-01 already exists as docs/specs/A-01.md: use chain_update_item to change it",
    });
    expect((await addItem(fs, ROOT, CONFIG, { id: "B-01", folder: "staging", content: SPEC.replace("A-01", "B-01") })).ok).toBe(false);
    expect(files.has("/p/.pi/chain/staging/A-01.md")).toBe(false);
    expect(files.get("/p/.pi/chain/staging/B-01.md")).toBe(OTHER_SPEC);
  });
});

describe("updateItem", () => {
  it("rewrites an existing spec or draft atomically", async () => {
    const { fs, files } = memoryFs({ "/p/docs/specs/A-01.md": OTHER_SPEC, "/p/.pi/chain/staging/A-01.md": OTHER_SPEC });

    expect(await updateItem(fs, ROOT, CONFIG, stateWith({ "A-01": "done" }), { id: "A-01", folder: "specs", content: SPEC })).toEqual({
      ok: true,
      value: "docs/specs/A-01.md",
    });
    expect(await updateItem(fs, ROOT, CONFIG, stateWith({}), { id: "A-01", folder: "staging", content: SPEC })).toEqual({
      ok: true,
      value: ".pi/chain/staging/A-01.md",
    });
    expect(files.get("/p/docs/specs/A-01.md")).toBe(SPEC);
    expect(files.get("/p/.pi/chain/staging/A-01.md")).toBe(SPEC);
  });

  it("refuses a missing spec", async () => {
    const { fs } = memoryFs();

    expect(await updateItem(fs, ROOT, CONFIG, stateWith({}), { id: "A-01", folder: "specs", content: SPEC })).toEqual({
      ok: false,
      error: "docs/specs/A-01.md does not exist: use chain_add_item to create it",
    });
  });

  it("refuses the spec of an in_progress item and leaves it unchanged", async () => {
    const { fs, files } = memoryFs({ "/p/docs/specs/A-01.md": OTHER_SPEC });

    const result = await updateItem(fs, ROOT, CONFIG, stateWith({ "A-01": "in_progress" }), { id: "A-01", folder: "specs", content: SPEC });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("A-01 is in progress in the chain");
    expect(files.get("/p/docs/specs/A-01.md")).toBe(OTHER_SPEC);
  });

  it("allows a draft of an id that is in progress: the draft is not the running spec", async () => {
    const { fs } = memoryFs({ "/p/.pi/chain/staging/A-01.md": OTHER_SPEC });

    const result = await updateItem(fs, ROOT, CONFIG, stateWith({ "A-01": "in_progress" }), { id: "A-01", folder: "staging", content: SPEC });
    expect(result.ok).toBe(true);
  });

  it("refuses an invalid spec and ids starting with _", async () => {
    const { fs, files } = memoryFs({ "/p/docs/specs/A-01.md": OTHER_SPEC, "/p/docs/specs/_template.md": "x" });

    expect((await updateItem(fs, ROOT, CONFIG, stateWith({}), { id: "A-01", folder: "specs", content: "---\npriority: 0\n---\n" })).ok).toBe(false);
    expect((await updateItem(fs, ROOT, CONFIG, stateWith({}), { id: "_template", folder: "specs", content: SPEC })).ok).toBe(false);
    expect(files.get("/p/docs/specs/A-01.md")).toBe(OTHER_SPEC);
    expect(files.get("/p/docs/specs/_template.md")).toBe("x");
  });
});

/** A lock owner whose other processes are all alive. */
const owner = (pid = 100): LockOwner => ({ pid, now: () => "2026-12-11T19:30:00.000Z", isAlive: () => true });
const heldBy = (pid: number) => JSON.stringify({ pid, acquiredAt: "2026-12-11T19:29:00.000Z" });

describe("withAnalystLock", () => {
  it("runs the work holding the analyst lock, then gives it back", async () => {
    const { fs, files } = memoryFs();
    let heldDuringWork = false;

    const result = await withAnalystLock(fs, PATHS, owner(), async () => {
      heldDuringWork = files.has(analystLockPath(PATHS));
      return 7;
    });

    expect(result).toEqual({ kind: "done", value: 7 });
    expect(heldDuringWork).toBe(true);
    expect(analystLockPath(PATHS)).toBe("/p/.pi/chain/analyst.lock");
    expect(files.has(analystLockPath(PATHS))).toBe(false);
  });

  it("is busy while another live process holds the lock, and does not run the work", async () => {
    const { fs, files } = memoryFs({ [analystLockPath(PATHS)]: heldBy(200) });
    let ran = false;

    const result = await withAnalystLock(fs, PATHS, owner(), async () => {
      ran = true;
    });

    expect(result).toEqual({ kind: "busy", pid: 200 });
    expect(ran).toBe(false);
    expect(files.get(analystLockPath(PATHS))).toBe(heldBy(200));
  });

  it("gives the lock back when the work throws", async () => {
    const { fs, files } = memoryFs();

    await expect(
      withAnalystLock(fs, PATHS, owner(), async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(files.has(analystLockPath(PATHS))).toBe(false);
  });
});

const DRAFT = "/p/.pi/chain/staging/A-01.md";
const SPEC_PATH = "/p/docs/specs/A-01.md";
const COMMIT_ARGS = ["commit", "-q", "--only", "-m", "A-01: add spec", "--", "docs/specs/A-01.md"];
const CHECK_IGNORE_ARGS = ["check-ignore", "-q", "--", "docs/specs/A-01.md"];
type GitAnswer = (args: readonly string[]) => Partial<GitResult> | undefined;
/** A repository where git ignores no spec file and HEAD is `commit`; `more` answers the other calls. */
const repo =
  (commit = "abc123", more: GitAnswer = () => undefined): GitAnswer =>
  (args) =>
    args[0] === "check-ignore" ? { code: 1 } : args[0] === "rev-parse" ? { stdout: `${commit}\n` } : more(args);
/** A repository whose .gitignore covers the specs folder. */
const ignoredSpecs: GitAnswer = (args) => (args[0] === "check-ignore" ? { code: 0 } : { code: 1, stderr: "unexpected git call" });

describe("checkPromotion", () => {
  it("returns the text of a valid draft", async () => {
    const { fs } = memoryFs({ [DRAFT]: SPEC });

    expect(await checkPromotion(fs, ROOT, CONFIG, "A-01")).toEqual({ ok: true, value: SPEC });
  });

  it("refuses a missing draft, an invalid draft, an existing id and ids starting with _", async () => {
    expect(await checkPromotion(memoryFs().fs, ROOT, CONFIG, "A-01")).toEqual({
      ok: false,
      error: "there is no draft .pi/chain/staging/A-01.md to promote",
    });
    expect((await checkPromotion(memoryFs({ [DRAFT]: "---\nsize: XL\n---\n" }).fs, ROOT, CONFIG, "A-01")).ok).toBe(false);
    expect(await checkPromotion(memoryFs({ [DRAFT]: SPEC, [SPEC_PATH]: OTHER_SPEC }).fs, ROOT, CONFIG, "A-01")).toEqual({
      ok: false,
      error: "A-01 already exists as docs/specs/A-01.md: not promoted",
    });
    expect((await checkPromotion(memoryFs({ "/p/.pi/chain/staging/_x.md": SPEC }).fs, ROOT, CONFIG, "_x")).ok).toBe(false);
  });
});

describe("promoteDraft", () => {
  it("moves the draft into the specs folder and commits that file alone", async () => {
    const { fs, files } = memoryFs({ [DRAFT]: SPEC });
    const { git, calls } = fakeGit(repo("abc123"));

    expect(await promoteDraft(fs, git, ROOT, CONFIG, "A-01")).toEqual({ ok: true, value: { kind: "committed", commit: "abc123" } });
    expect(files.get(SPEC_PATH)).toBe(SPEC);
    expect(files.has(DRAFT)).toBe(false);
    expect(calls).toEqual([CHECK_IGNORE_ARGS, ["add", "--", "docs/specs/A-01.md"], COMMIT_ARGS, ["rev-parse", "HEAD"]]);
    expect(promoteCommitMessage("A-01")).toBe("A-01: add spec");
  });

  it("moves the draft without git add or commit when git ignores the spec file", async () => {
    const { fs, files } = memoryFs({ [DRAFT]: SPEC });
    const { git, calls } = fakeGit(ignoredSpecs);

    expect(await promoteDraft(fs, git, ROOT, CONFIG, "A-01")).toEqual({ ok: true, value: { kind: "ignored" } });
    expect(files.get(SPEC_PATH)).toBe(SPEC);
    expect(files.has(DRAFT)).toBe(false);
    expect(calls).toEqual([CHECK_IGNORE_ARGS]);
  });

  it("touches nothing when git cannot tell whether the spec file is ignored", async () => {
    const { fs, files } = memoryFs({ [DRAFT]: SPEC });
    const { git, calls } = fakeGit(() => ({ code: 128, stderr: "fatal: not a git repository" }));

    expect(await promoteDraft(fs, git, ROOT, CONFIG, "A-01")).toEqual({
      ok: false,
      error: "A-01 not promoted: git check-ignore -q -- docs/specs/A-01.md failed: fatal: not a git repository",
    });
    expect(files.get(DRAFT)).toBe(SPEC);
    expect(files.has(SPEC_PATH)).toBe(false);
    expect(calls).toEqual([CHECK_IGNORE_ARGS]);
  });

  it("refuses an id that already exists and touches nothing", async () => {
    const { fs, files } = memoryFs({ [DRAFT]: SPEC, [SPEC_PATH]: OTHER_SPEC });
    const { git, calls } = fakeGit();

    expect((await promoteDraft(fs, git, ROOT, CONFIG, "A-01")).ok).toBe(false);
    expect(files.get(SPEC_PATH)).toBe(OTHER_SPEC);
    expect(files.get(DRAFT)).toBe(SPEC);
    expect(calls).toEqual([]);
  });

  it("moves the spec back to the staging folder when the commit fails", async () => {
    const { fs, files } = memoryFs({ [DRAFT]: SPEC });
    const { git } = fakeGit(repo("abc123", (args) => (args[0] === "commit" ? { code: 1, stderr: "hook failed" } : undefined)));

    expect(await promoteDraft(fs, git, ROOT, CONFIG, "A-01")).toEqual({
      ok: false,
      error: "git commit failed: hook failed; the draft is back in .pi/chain/staging/A-01.md",
    });
    expect(files.get(DRAFT)).toBe(SPEC);
    expect(files.has(SPEC_PATH)).toBe(false);
  });

  it("says where the spec is left when it cannot be moved back", async () => {
    const { fs, files } = memoryFs({ [DRAFT]: SPEC }, { rename: DRAFT });
    const { git } = fakeGit(repo("abc123", (args) => (args[0] === "add" ? { code: 1, stderr: "index locked" } : undefined)));

    const result = await promoteDraft(fs, git, ROOT, CONFIG, "A-01");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("it is left as docs/specs/A-01.md");
    expect(files.get(SPEC_PATH)).toBe(SPEC);
  });
});

describe("promotion queue", () => {
  it("records queued promotions and lists their ids, skipping temporary files", async () => {
    const { fs, files } = memoryFs({ "/p/.pi/chain/promote-queue/.Z.json.tmp": "{}" });

    await queuePromotion(fs, PATHS, "B-01", "2026-12-11T19:30:00.000Z");
    await queuePromotion(fs, PATHS, "A-01", "2026-12-11T19:31:00.000Z");

    expect(promoteQueueDir(PATHS)).toBe("/p/.pi/chain/promote-queue");
    expect(JSON.parse(files.get("/p/.pi/chain/promote-queue/A-01.json") ?? "")).toEqual({ id: "A-01", requestedAt: "2026-12-11T19:31:00.000Z" });
    expect(await queuedPromotions(fs, PATHS)).toEqual(["A-01", "B-01"]);
  });

  it("lists nothing when the queue folder does not exist", async () => {
    expect(await queuedPromotions(memoryFs().fs, PATHS)).toEqual([]);
  });
});

describe("drainPromotionQueue", () => {
  it("does nothing and runs no git without queued promotions", async () => {
    const { fs, ops } = memoryFs();
    const { git, calls } = fakeGit();

    expect(await drainPromotionQueue(fs, git, PATHS, CONFIG, owner())).toEqual([]);
    expect(calls).toEqual([]);
    expect(ops.some((op) => op.op === "create")).toBe(false);
  });

  it("promotes each queued draft, reports refusals, and empties the queue", async () => {
    const { fs, files } = memoryFs({
      [DRAFT]: SPEC,
      "/p/.pi/chain/staging/B-01.md": "---\nsize: S\n---\n",
      "/p/docs/specs/B-01.md": OTHER_SPEC,
      "/p/.pi/chain/promote-queue/A-01.json": "{}",
      "/p/.pi/chain/promote-queue/B-01.json": "{}",
      "/p/.pi/chain/promote-queue/C-01.json": "{}",
    });
    const { git } = fakeGit(repo("abc123"));

    expect(await drainPromotionQueue(fs, git, PATHS, CONFIG, owner())).toEqual([
      { id: "A-01", ok: true, promoted: { kind: "committed", commit: "abc123" } },
      { id: "B-01", ok: false, error: "B-01 already exists as docs/specs/B-01.md: not promoted" },
      { id: "C-01", ok: false, error: "there is no draft .pi/chain/staging/C-01.md to promote" },
    ]);
    expect(files.get(SPEC_PATH)).toBe(SPEC);
    expect(await queuedPromotions(fs, PATHS)).toEqual([]);
    expect(files.has(analystLockPath(PATHS))).toBe(false);
  });

  it("leaves the queue for the next batch while another analysis session writes", async () => {
    const { fs, files } = memoryFs({
      [DRAFT]: SPEC,
      "/p/.pi/chain/promote-queue/A-01.json": "{}",
      [analystLockPath(PATHS)]: heldBy(200),
    });
    const { git, calls } = fakeGit();

    expect(await drainPromotionQueue(fs, git, PATHS, CONFIG, owner())).toEqual([]);
    expect(calls).toEqual([]);
    expect(files.get(DRAFT)).toBe(SPEC);
    expect(await queuedPromotions(fs, PATHS)).toEqual(["A-01"]);
  });

  it("removes a queued promotion whose commit failed, with the draft back in staging", async () => {
    const { fs, files } = memoryFs({ [DRAFT]: SPEC, "/p/.pi/chain/promote-queue/A-01.json": "{}" });
    const { git } = fakeGit(repo("abc123", (args) => (args[0] === "commit" ? { code: 1, stderr: "hook failed" } : undefined)));

    const [outcome] = await drainPromotionQueue(fs, git, PATHS, CONFIG, owner());
    expect(outcome?.ok).toBe(false);
    expect(files.get(DRAFT)).toBe(SPEC);
    expect(await queuedPromotions(fs, PATHS)).toEqual([]);
  });

  it("moves a queued draft without a commit when git ignores the specs folder", async () => {
    const { fs, files } = memoryFs({ [DRAFT]: SPEC, "/p/.pi/chain/promote-queue/A-01.json": "{}" });
    const { git, calls } = fakeGit(ignoredSpecs);

    expect(await drainPromotionQueue(fs, git, PATHS, CONFIG, owner())).toEqual([{ id: "A-01", ok: true, promoted: { kind: "ignored" } }]);
    expect(files.get(SPEC_PATH)).toBe(SPEC);
    expect(calls).toEqual([CHECK_IGNORE_ARGS]);
    expect(await queuedPromotions(fs, PATHS)).toEqual([]);
  });
});

describe("promoteNow", () => {
  it("drops a stale queued promotion of the same id after promoting, and keeps the others", async () => {
    const { fs, files } = memoryFs({
      [DRAFT]: SPEC,
      "/p/.pi/chain/promote-queue/A-01.json": "{}",
      "/p/.pi/chain/promote-queue/B-01.json": "{}",
    });
    const { git } = fakeGit(repo("abc123"));

    expect(await promoteNow(fs, git, PATHS, CONFIG, "A-01")).toEqual({ ok: true, value: { kind: "committed", commit: "abc123" } });
    expect(files.get(SPEC_PATH)).toBe(SPEC);
    expect(await queuedPromotions(fs, PATHS)).toEqual(["B-01"]);
  });

  it("drops the stale queued promotion also when the spec is moved without a commit", async () => {
    const { fs } = memoryFs({ [DRAFT]: SPEC, "/p/.pi/chain/promote-queue/A-01.json": "{}" });
    const { git } = fakeGit(ignoredSpecs);

    expect(await promoteNow(fs, git, PATHS, CONFIG, "A-01")).toEqual({ ok: true, value: { kind: "ignored" } });
    expect(await queuedPromotions(fs, PATHS)).toEqual([]);
  });

  it("keeps the queued promotion when the promotion fails", async () => {
    const { fs, files } = memoryFs({ [DRAFT]: SPEC, "/p/.pi/chain/promote-queue/A-01.json": "{}" });
    const { git } = fakeGit(repo("abc123", (args) => (args[0] === "commit" ? { code: 1, stderr: "hook failed" } : undefined)));

    expect((await promoteNow(fs, git, PATHS, CONFIG, "A-01")).ok).toBe(false);
    expect(files.get(DRAFT)).toBe(SPEC);
    expect(await queuedPromotions(fs, PATHS)).toEqual(["A-01"]);
  });
});

describe("promotedText", () => {
  it("names the commit, or says the spec was moved without one because git ignores it", () => {
    expect(promotedText(CONFIG, "A-01", { kind: "committed", commit: "abc123" })).toBe("A-01 promoted to docs/specs/A-01.md and committed as abc123");
    expect(promotedText(CONFIG, "A-01", { kind: "ignored" })).toBe(
      "A-01 promoted to docs/specs/A-01.md without a commit: docs/specs/A-01.md is ignored by git",
    );
  });
});

describe("analystWriteDirs", () => {
  it("is the specs folder and the staging folder of the configuration", () => {
    expect(analystWriteDirs(DEFAULT_CONFIG)).toEqual(["docs/specs", ".pi/chain/staging"]);
  });
});
