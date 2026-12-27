import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import {
  NOT_INITIALIZED_MESSAGE,
  atomicTempPath,
  checkConfig,
  folderRefusal,
  isInitialized,
  isSpecFileName,
  loadChain,
  loadConfig,
  loadState,
  lockPath,
  nodeFileSystem,
  prepareChain,
  readSpecTexts,
  regenerateBacklog,
  saveState,
  writeAtomic,
  type LoadedChain,
  type NodeFsPromises,
} from "../src/files.ts";
import { EMPTY_STATE, serializeState } from "../src/state.ts";
import { item, memoryFs, stateWith } from "./helpers.ts";

const NOW = "2026-12-11T20:00:00.000Z";

const paths = { root: "/project", configDir: ".pi" };
const CONFIG = "/project/.pi/chain.json";
const STATE = "/project/.pi/chain/state.json";
const spec = (frontmatter: string) => `---\n${frontmatter}\n---\n\n# Title\n`;
/** An initialized project with the default settings. */
const initialized = (files: Record<string, string> = {}): Record<string, string> => ({ [CONFIG]: "{}", ...files });

const loaded = async (files: Record<string, string>): Promise<LoadedChain> => {
  const result = await loadChain(memoryFs(initialized(files)).fs, paths);
  if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
  return result.chain;
};

describe("loadChain", () => {
  it("reports a project without chain.json as not initialized, reading nothing else", async () => {
    const { fs, ops } = memoryFs({ [STATE]: "{", "/project/docs/specs/A.md": spec("size: S") });

    expect(await loadChain(fs, paths)).toEqual({ kind: "not_initialized" });
    expect(ops).toEqual([]);
  });

  it("uses defaults when the config is empty and the specs folder and state are missing", async () => {
    const { fs, ops } = memoryFs(initialized());

    expect(await loadChain(fs, paths)).toEqual({
      kind: "ok",
      chain: { config: DEFAULT_CONFIG, items: [], invalid: [], state: EMPTY_STATE },
    });
    expect(ops).toEqual([]);
  });

  it("reads the config over the defaults", async () => {
    const chain = await loaded({ [CONFIG]: JSON.stringify({ specsDir: "specs", pointBudget: 4 }) });

    expect(chain.config).toEqual({ ...DEFAULT_CONFIG, specsDir: "specs", pointBudget: 4 });
  });

  it("rejects a config that is not valid JSON", async () => {
    const result = await loadChain(memoryFs({ [CONFIG]: "{ nope" }).fs, paths);

    expect(result.kind).toBe("config_error");
    expect(result.kind === "config_error" && result.errors[0]).toMatch(/^\.pi\/chain\.json is not valid JSON: /);
  });

  it("rejects a config that breaks the schema", async () => {
    const result = await loadChain(memoryFs({ [CONFIG]: JSON.stringify({ pointBudget: 0, typo: 1 }) }).fs, paths);

    expect(result).toEqual({
      kind: "config_error",
      errors: ["pointBudget must be a positive number", "typo is not a known option"],
    });
  });

  it.each(["/etc/backlog.md", "../backlog.md", "docs/../../backlog.md", "..", "C:\\backlog.md", "..\\backlog.md"])(
    "rejects a project path outside the project: %s",
    async (path) => {
      const result = await loadChain(memoryFs({ [CONFIG]: JSON.stringify({ backlog: path }) }).fs, paths);

      expect(result).toEqual({ kind: "config_error", errors: ["backlog must be a relative path inside the project"] });
    },
  );

  it.each([".", "docs/..", "./", "docs/"])("rejects a backlog path that does not name a file: %s", async (path) => {
    const result = await loadChain(memoryFs({ [CONFIG]: JSON.stringify({ backlog: path }) }).fs, paths);

    expect(result).toEqual({ kind: "config_error", errors: ["backlog must be a file path inside the project"] });
  });

  it.each([
    ".pi/chain.json",
    ".pi/chain",
    ".pi/chain/state.json",
    ".pi/chain/logs/x.md",
    "docs/../.pi/chain.json",
    ".pi\\chain\\state.json",
  ])(
    "rejects a backlog path over the chain's own files: %s",
    async (path) => {
      const result = await loadChain(memoryFs({ [CONFIG]: JSON.stringify({ backlog: path }) }).fs, paths);

      expect(result).toEqual({
        kind: "config_error",
        errors: ["backlog must not overwrite the chain's own files (.pi/chain.json, .pi/chain/)"],
      });
    },
  );

  it.each([".pi/backlog.md", ".pi/chain.md", ".pi/chainx/backlog.md"])(
    "accepts a backlog path next to the chain files: %s",
    async (path) => {
      expect((await loaded({ [CONFIG]: JSON.stringify({ backlog: path }) })).config.backlog).toBe(path);
    },
  );

  it("turns backslashes in project paths into forward slashes", async () => {
    const raw = { backlog: "docs\\backlog.md", specsDir: "docs\\items", logsDir: "logs\\chain" };
    const chain = await loaded({ [CONFIG]: JSON.stringify(raw) });

    expect(chain.config).toMatchObject({ backlog: "docs/backlog.md", specsDir: "docs/items", logsDir: "logs/chain" });
  });

  it("checks every project path", async () => {
    const raw = { specsDir: "/specs", analystStagingDir: "../staging", logsDir: "/logs", backlog: "docs/../backlog.md" };
    const result = await loadChain(memoryFs({ [CONFIG]: JSON.stringify(raw) }).fs, paths);

    expect(result).toEqual({
      kind: "config_error",
      errors: [
        "specsDir must be a relative path inside the project",
        "analystStagingDir must be a relative path inside the project",
        "logsDir must be a relative path inside the project",
      ],
    });
  });

  it("splits valid and invalid specs and ignores other files", async () => {
    const chain = await loaded({
      "/project/docs/specs/B.md": spec("priority: 2\ndeps: [A]"),
      "/project/docs/specs/A.md": spec("size: S"),
      "/project/docs/specs/BAD.md": spec("size: XL"),
      "/project/docs/specs/README.txt": "not a spec",
      "/project/docs/specs/drafts/C.md": spec("size: S"),
    });

    expect(chain.items).toEqual([item("A", { size: "S" }), item("B", { priority: 2, deps: ["A"] })]);
    expect(chain.invalid).toEqual([{ id: "BAD", errors: ["size must be one of S, M, L"] }]);
  });

  it("ignores README.md and files starting with _ in the specs folder", async () => {
    const chain = await loaded({
      "/project/docs/specs/A.md": spec("size: S"),
      "/project/docs/specs/README.md": "# Guide\n",
      "/project/docs/specs/_template.md": spec("size: XL"),
      "/project/docs/specs/_draft.md": "# Draft\n",
    });

    expect(chain.items).toEqual([item("A", { size: "S" })]);
    expect(chain.invalid).toEqual([]);
  });

  it("reads specs from the configured folder", async () => {
    const chain = await loaded({
      [CONFIG]: JSON.stringify({ specsDir: "items" }),
      "/project/items/X.md": spec("area: io"),
      "/project/docs/specs/Y.md": spec("area: io"),
    });

    expect(chain.items.map((entry) => entry.id)).toEqual(["X"]);
  });

  it("reads a valid state", async () => {
    const state = stateWith({ A: "done" });

    expect((await loaded({ [STATE]: JSON.stringify(state) })).state).toEqual(state);
  });

  it.each([
    ["not JSON", "{", /^\.pi\/chain\/state\.json is not valid JSON: /],
    ["schema-invalid", JSON.stringify({ version: 2, items: {} }), /^state must be an object with version 1/],
  ])("rejects a %s state without writing anything", async (_name, text, error) => {
    const { fs, files, ops } = memoryFs(initialized({ [STATE]: text }));
    const result = await loadChain(fs, paths);

    expect(result.kind).toBe("state_error");
    expect(result.kind === "state_error" && result.errors[0]).toMatch(error);
    expect(ops).toEqual([]);
    expect(files.get(STATE)).toBe(text);
  });
});

describe("loadConfig", () => {
  it("reports a missing chain.json as not initialized", async () => {
    expect(await loadConfig(memoryFs().fs, paths)).toEqual({ kind: "not_initialized" });
  });

  it("loads chain.json alone, even next to an invalid state", async () => {
    const { fs } = memoryFs({ [CONFIG]: JSON.stringify({ pointBudget: 4 }), [STATE]: "{" });

    expect(await loadConfig(fs, paths)).toEqual({ kind: "ok", config: { ...DEFAULT_CONFIG, pointBudget: 4 } });
  });

  it.each([
    [{ pointBudget: 0 }, "pointBudget must be a positive number"],
    [{ logsDir: "/logs" }, "logsDir must be a relative path inside the project"],
  ])("reports schema and path errors: %j", async (raw, error) => {
    const { fs } = memoryFs({ [CONFIG]: JSON.stringify(raw) });

    expect(await loadConfig(fs, paths)).toEqual({ kind: "config_error", errors: [error] });
  });
});

describe("checkConfig", () => {
  it("applies the schema, the path rules and the slash normalization without I/O", () => {
    expect(checkConfig({ specsDir: "docs\\items" }, ".pi")).toEqual({
      ok: true,
      config: { ...DEFAULT_CONFIG, specsDir: "docs/items" },
    });
    expect(checkConfig({ backlog: ".pi/chain.json" }, ".pi")).toEqual({
      ok: false,
      errors: ["backlog must not overwrite the chain's own files (.pi/chain.json, .pi/chain/)"],
    });
    expect(checkConfig(undefined, ".pi")).toEqual({ ok: false, errors: ["config must be a JSON object"] });
  });
});

describe("checkConfig: folders that reach Pi's or git's own files", () => {
  const ROOT_REASON = "it is the project root, which holds .pi/ and .git/";
  const PI_REASON = "Pi loads its settings and code from .pi/";
  const CHAIN_REASON = "the chain keeps its own files in .pi/chain/";
  const GIT_REASON = "git keeps its settings and hooks (code it runs) in a .git/ folder";
  const NESTED_PI_REASON = "Pi loads its settings and code from a .pi/ folder, also one below the project root";
  const refused = (key: string, value: string, reason: string) =>
    `${key} "${value.replace(/\\/g, "/")}" is refused: analysis sessions write in it, and ${reason}`;

  const REFUSED: readonly (readonly [string, string])[] = [
    [".", ROOT_REASON],
    ["./", ROOT_REASON],
    ["docs/..", ROOT_REASON],
    [".pi", PI_REASON],
    [".pi/", PI_REASON],
    ["./.pi", PI_REASON],
    ["docs/../.pi", PI_REASON],
    [".pi\\", PI_REASON],
    [".pi/extensions", PI_REASON],
    [".pi/extensions/mine", PI_REASON],
    [".pi/chain.json", PI_REASON],
    [".pi/skills", PI_REASON],
    [".PI", PI_REASON],
    [".Pi/Extensions", PI_REASON],
    [".pi/chain", CHAIN_REASON],
    [".pi/chain/", CHAIN_REASON],
    [".pi//chain", CHAIN_REASON],
    [".pi\\chain", CHAIN_REASON],
    [".PI/CHAIN", CHAIN_REASON],
    [".pi/chain/state.json", CHAIN_REASON],
    [".pi/chain/lock", CHAIN_REASON],
    [".pi/chain/analyst.lock", CHAIN_REASON],
    [".pi/chain/heartbeat", CHAIN_REASON],
    [".pi/chain/run.json", CHAIN_REASON],
    [".pi/chain/stop", CHAIN_REASON],
    [".pi/chain/freeze.json", CHAIN_REASON],
    [".pi/chain/notes", CHAIN_REASON],
    [".pi/chain/notes/sub", CHAIN_REASON],
    [".pi/chain/verification", CHAIN_REASON],
    [".pi/chain/promote-queue", CHAIN_REASON],
    [".pi/chain/logs", CHAIN_REASON],
    [".pi/chain/logs/2026", CHAIN_REASON],
    [".pi/chain/Notes", CHAIN_REASON],
    [".pi/chain/staging/../notes", CHAIN_REASON],
    [".git", GIT_REASON],
    [".git/", GIT_REASON],
    [".git/hooks", GIT_REASON],
    [".GIT/hooks", GIT_REASON],
    ["docs/../.git/hooks", GIT_REASON],
    ["docs/.git", GIT_REASON],
    ["docs/.git/hooks", GIT_REASON],
    ["tools/lib/.git/hooks", GIT_REASON],
    ["docs/.GIT/hooks", GIT_REASON],
    [".pi/chain/staging/.git", GIT_REASON],
    ["docs/.pi", NESTED_PI_REASON],
    ["docs/.pi/", NESTED_PI_REASON],
    ["docs/.PI/extensions", NESTED_PI_REASON],
    ["packages/app/.pi", NESTED_PI_REASON],
    ["docs/.pi/chain/staging", NESTED_PI_REASON],
    ["docs/../packages/.pi", NESTED_PI_REASON],
    ["docs\\.pi", NESTED_PI_REASON],
    [".pi/chain/staging/.pi", NESTED_PI_REASON],
    [".pi/chain/drafts/.PI/x", NESTED_PI_REASON],
  ];

  it.each(REFUSED)("refuses specsDir %s", (value, reason) => {
    expect(checkConfig({ specsDir: value }, ".pi")).toEqual({ ok: false, errors: [refused("specsDir", value, reason)] });
  });

  it.each(REFUSED)("refuses analystStagingDir %s", (value, reason) => {
    expect(checkConfig({ analystStagingDir: value }, ".pi")).toEqual({
      ok: false,
      errors: [refused("analystStagingDir", value, reason)],
    });
  });

  it("reports both folders at once", () => {
    const result = checkConfig({ specsDir: ".", analystStagingDir: ".pi" }, ".pi");

    expect(result).toEqual({
      ok: false,
      errors: [refused("specsDir", ".", ROOT_REASON), refused("analystStagingDir", ".pi", PI_REASON)],
    });
  });

  it.each(["docs/specs", "specs", "docs", ".pi/chain/staging", ".pi/chain/staging/", ".pi/chain/drafts", ".pi/chain/staging/sub", ".piece", ".github", ".gitignore-dir", "chain/staging", "docs/.gitlab", "docs/x.git"])(
    "accepts the folder %s",
    (value) => {
      expect(checkConfig({ specsDir: value, analystStagingDir: value }, ".pi")).toMatchObject({ ok: true });
    },
  );

  it("accepts the defaults", () => {
    expect(checkConfig({}, ".pi")).toEqual({ ok: true, config: DEFAULT_CONFIG });
  });

  it("uses the Pi folder name it is given", () => {
    expect(checkConfig({ specsDir: ".agent" }, ".agent")).toMatchObject({ ok: false });
    expect(checkConfig({ specsDir: ".pi" }, ".agent")).toMatchObject({ ok: true });
    expect(checkConfig({ specsDir: "docs/.pi" }, ".agent")).toMatchObject({ ok: true });
    expect(checkConfig({ specsDir: "docs/.agent" }, ".agent")).toMatchObject({ ok: false });
  });

  it("treats a logs folder under .pi/chain as one of the chain's own folders", () => {
    const reason = "the chain writes its logs there (logsDir is .pi/chain/mylogs/run)";
    expect(checkConfig({ logsDir: ".pi/chain/mylogs/run", analystStagingDir: ".pi/chain/mylogs/drafts" }, ".pi")).toEqual({
      ok: false,
      errors: [refused("analystStagingDir", ".pi/chain/mylogs/drafts", reason)],
    });
    expect(checkConfig({ logsDir: ".pi/chain/mylogs", specsDir: ".pi/chain/mylogs" }, ".pi")).toMatchObject({ ok: false });
    expect(checkConfig({ logsDir: "logs", specsDir: ".pi/chain/mylogs" }, ".pi")).toMatchObject({ ok: true });
  });

  it("leaves the path errors alone: a folder outside the project gets no second error", () => {
    expect(checkConfig({ specsDir: "../x" }, ".pi")).toEqual({
      ok: false,
      errors: ["specsDir must be a relative path inside the project"],
    });
  });

  it("is reported when chain.json is loaded", async () => {
    const { fs } = memoryFs({ [CONFIG]: JSON.stringify({ specsDir: "." }) });

    expect(await loadConfig(fs, paths)).toEqual({ kind: "config_error", errors: [refused("specsDir", ".", ROOT_REASON)] });
  });
});

describe("folderRefusal", () => {
  const rule = { configDir: ".pi", logsDir: ".pi/chain/logs" };

  it("is null for a folder that passes and a reason for one that does not", () => {
    expect(folderRefusal("docs/specs", rule)).toBeNull();
    expect(folderRefusal(".pi/chain/staging", rule)).toBeNull();
    expect(folderRefusal(".pi/extensions", rule)).toBe("Pi loads its settings and code from .pi/");
  });
});

describe("isInitialized", () => {
  it("is true only when chain.json exists", async () => {
    expect(await isInitialized(memoryFs().fs, paths)).toBe(false);
    expect(await isInitialized(memoryFs(initialized()).fs, paths)).toBe(true);
  });
});

describe("loadState", () => {
  it("reads a missing state as empty and reports an invalid one", async () => {
    expect(await loadState(memoryFs().fs, paths)).toEqual({ ok: true, state: EMPTY_STATE });
    expect(await loadState(memoryFs({ [STATE]: "{" }).fs, paths)).toMatchObject({ ok: false });
  });
});

describe("isSpecFileName", () => {
  it.each([
    ["A.md", true],
    ["readme.md", true],
    ["README.md", false],
    ["_template.md", false],
    ["_x.md", false],
    ["A_01.md", true],
    ["A.txt", false],
  ])("%s is a spec file: %s", (name, expected) => {
    expect(isSpecFileName(name)).toBe(expected);
  });
});

describe("readSpecTexts", () => {
  it("reads the full spec files of the given ids and leaves out missing ones", async () => {
    const text = spec("size: S");
    const { fs, ops } = memoryFs({ "/project/specs/A.md": text, "/project/specs/B.md": "# B\n" });

    const texts = await readSpecTexts(fs, paths, "specs", ["A", "MISSING"]);

    expect(texts).toEqual(new Map([["A", text]]));
    expect(ops).toEqual([]);
  });
});

describe("atomicTempPath", () => {
  it("is the fixed-name temporary file writeAtomic writes next to its target", () => {
    expect(atomicTempPath("/project/docs/specs/A-01.md")).toBe("/project/docs/specs/.A-01.md.tmp");
  });
});

describe("writeAtomic", () => {
  it("writes a temporary file in the same folder, then renames it", async () => {
    const { fs, files, ops } = memoryFs({ "/project/backlog.md": "old" });
    await writeAtomic(fs, "/project/backlog.md", "new");

    expect(ops).toEqual([
      { op: "mkdir", path: "/project" },
      { op: "write", path: "/project/.backlog.md.tmp" },
      { op: "rename", from: "/project/.backlog.md.tmp", to: "/project/backlog.md" },
    ]);
    expect([...files]).toEqual([["/project/backlog.md", "new"]]);
  });

  it("creates missing parent folders", async () => {
    const { fs, files } = memoryFs();
    await writeAtomic(fs, "/project/a/b/out.md", "text");

    expect(files.get("/project/a/b/out.md")).toBe("text");
  });

  it("leaves the target untouched when the write fails", async () => {
    const { fs, files } = memoryFs({ "/project/backlog.md": "old" }, { write: "/project/.backlog.md.tmp" });

    await expect(writeAtomic(fs, "/project/backlog.md", "new")).rejects.toThrow("write failed");
    expect(files.get("/project/backlog.md")).toBe("old");
  });

  it("leaves the target untouched when the rename fails", async () => {
    const { fs, files } = memoryFs({ "/project/backlog.md": "old" }, { rename: "/project/backlog.md" });

    await expect(writeAtomic(fs, "/project/backlog.md", "new")).rejects.toThrow("rename failed");
    expect(files.get("/project/backlog.md")).toBe("old");
  });
});

describe("saveState", () => {
  it("writes the serialized state atomically, creating its folder", async () => {
    const { fs, files, ops } = memoryFs();
    const state = stateWith({ B: "failed", A: "done" });
    await saveState(fs, paths, state);

    expect(files.get(STATE)).toBe(serializeState(state));
    expect(ops.at(-1)).toEqual({ op: "rename", from: "/project/.pi/chain/.state.json.tmp", to: STATE });
  });
});

describe("regenerateBacklog", () => {
  it("writes the backlog at the configured path with links to the configured specs folder", async () => {
    const files = {
      [CONFIG]: JSON.stringify({ backlog: "docs/backlog.md", specsDir: "docs/items" }),
      "/project/docs/items/A.md": spec("size: S"),
      "/project/docs/items/BAD.md": spec("size: XL"),
    };
    const chain = await loaded(files);
    const { fs, files: written } = memoryFs(files);
    await regenerateBacklog(fs, paths, chain, NOW);

    const text = written.get("/project/docs/backlog.md") ?? "";
    expect(text).toContain("| [A](items/A.md) | ready |");
    expect(text).toContain("| [BAD](items/BAD.md) | invalid spec |");
    expect(written.has("/project/backlog.md")).toBe(false);
  });

  it("links specs correctly when the configured paths use backslashes", async () => {
    const files = {
      [CONFIG]: JSON.stringify({ backlog: "docs\\backlog.md", specsDir: "docs\\items" }),
      "/project/docs/items/A.md": spec("size: S"),
    };
    const chain = await loaded(files);
    const { fs, files: written } = memoryFs(files);
    await regenerateBacklog(fs, paths, chain, NOW);

    expect(written.get("/project/docs/backlog.md")).toContain("| [A](items/A.md) | ready |");
  });
});

describe("prepareChain", () => {
  it("regenerates the backlog and returns the chain", async () => {
    const { fs, files } = memoryFs(initialized({ "/project/docs/specs/A.md": spec("size: S") }));
    const result = await prepareChain(fs, paths, NOW);

    expect(result.notices).toEqual([]);
    expect(result.chain?.items).toEqual([item("A", { size: "S" })]);
    expect(files.get("/project/backlog.md")).toContain("[A](docs/specs/A.md)");
  });

  it("summarizes invalid specs in one warning and still regenerates the backlog", async () => {
    const { fs, files } = memoryFs(
      initialized({
        "/project/docs/specs/A.md": spec("size: XL"),
        "/project/docs/specs/B.md": spec("mode: fast"),
      }),
    );
    const result = await prepareChain(fs, paths, NOW);

    expect(result.notices).toEqual([{ level: "warning", message: "2 invalid spec(s): A, B (see backlog.md)" }]);
    expect(result.chain).toBeDefined();
    expect(files.get("/project/backlog.md")).toContain("invalid spec");
  });

  it("does not start or write anything in a project that is not initialized", async () => {
    const { fs, ops } = memoryFs({ "/project/docs/specs/A.md": spec("size: S") });

    expect(await prepareChain(fs, paths, NOW)).toEqual({
      notices: [{ level: "error", message: `Chain not started: ${NOT_INITIALIZED_MESSAGE}` }],
    });
    expect(ops).toEqual([]);
  });

  it("does not start or write anything on a config error", async () => {
    const { fs, ops } = memoryFs({ [CONFIG]: "[]" });

    expect(await prepareChain(fs, paths, NOW)).toEqual({
      notices: [{ level: "error", message: "Chain not started: invalid .pi/chain.json: config must be a JSON object" }],
    });
    expect(ops).toEqual([]);
  });

  it("does not start or write anything on an invalid state", async () => {
    const { fs, ops } = memoryFs(initialized({ [STATE]: "null" }));
    const result = await prepareChain(fs, paths, NOW);

    expect(result.chain).toBeUndefined();
    expect(result.notices).toEqual([
      {
        level: "error",
        message:
          "Chain not started: invalid .pi/chain/state.json (left unchanged): state must be an object with version 1 and an items object",
      },
    ]);
    expect(ops).toEqual([]);
  });

  it("reports filesystem errors instead of throwing", async () => {
    const { fs } = memoryFs(initialized(), { write: "/project/.backlog.md.tmp" });
    const result = await prepareChain(fs, paths, NOW);

    expect(result).toEqual({
      notices: [
        {
          level: "error",
          message: "Chain not started: chain files could not be read or written: write failed: /project/.backlog.md.tmp",
        },
      ],
    });
  });
});

describe("nodeFileSystem", () => {
  const failing = (code: string) => async () => {
    throw Object.assign(new Error(`${code}: boom`), { code });
  };
  const fsp = (overrides: Partial<NodeFsPromises>): NodeFsPromises => ({
    readFile: async () => "text",
    readdir: async () => ["A.md"],
    writeFile: async () => {},
    rename: async () => {},
    mkdir: async () => undefined,
    link: async () => {},
    unlink: async () => {},
    ...overrides,
  });

  it("reads files and folders", async () => {
    const fs = nodeFileSystem(fsp({}));

    expect(await fs.readText("/a")).toBe("text");
    expect(await fs.listDir("/d")).toEqual(["A.md"]);
  });

  it("reads a missing file or folder as null", async () => {
    const fs = nodeFileSystem(fsp({ readFile: failing("ENOENT"), readdir: failing("ENOENT") }));

    expect(await fs.readText("/a")).toBeNull();
    expect(await fs.listDir("/d")).toBeNull();
  });

  it("propagates other errors", async () => {
    const fs = nodeFileSystem(fsp({ readFile: failing("EACCES"), readdir: failing("ENOTDIR") }));

    await expect(fs.readText("/a")).rejects.toThrow("EACCES");
    await expect(fs.listDir("/d")).rejects.toThrow("ENOTDIR");
  });

  it("passes writes, renames and recursive mkdir through", async () => {
    const calls: unknown[][] = [];
    const fs = nodeFileSystem(
      fsp({
        writeFile: async (...args) => void calls.push(["writeFile", ...args]),
        rename: async (...args) => void calls.push(["rename", ...args]),
        mkdir: async (...args) => {
          calls.push(["mkdir", ...args]);
          return undefined;
        },
      }),
    );
    await fs.writeText("/a", "x");
    await fs.rename("/a", "/b");
    await fs.mkdir("/d");

    expect(calls).toEqual([
      ["writeFile", "/a", "x", "utf8"],
      ["rename", "/a", "/b"],
      ["mkdir", "/d", { recursive: true }],
    ]);
  });

  it("creates a file exclusively by writing a temporary file and linking it, then removes the temporary file", async () => {
    const calls: unknown[][] = [];
    const fs = nodeFileSystem(
      fsp({
        writeFile: async (...args) => void calls.push(["writeFile", ...args]),
        link: async (...args) => void calls.push(["link", ...args]),
        unlink: async (...args) => void calls.push(["unlink", ...args]),
      }),
      () => "u1",
    );

    expect(await fs.createExclusive("/d/lock", "x")).toBe(true);
    expect(calls).toEqual([
      ["writeFile", "/d/.lock.u1", "x", { encoding: "utf8", flag: "wx" }],
      ["link", "/d/.lock.u1", "/d/lock"],
      ["unlink", "/d/.lock.u1"],
    ]);
  });

  it("never writes the content to the target path itself", async () => {
    const written: string[] = [];
    const fs = nodeFileSystem(fsp({ writeFile: async (path) => void written.push(path) }), () => "u1");

    await fs.createExclusive("/d/lock", "x");

    expect(written).toEqual(["/d/.lock.u1"]);
  });

  it("uses a different temporary file for each exclusive create by default", async () => {
    const written: string[] = [];
    const fs = nodeFileSystem(fsp({ writeFile: async (path) => void written.push(path) }));

    await fs.createExclusive("/d/lock", "x");
    await fs.createExclusive("/d/lock", "x");

    expect(new Set(written).size).toBe(2);
  });

  it("reports an existing file on exclusive create as false and removes the temporary file", async () => {
    const removed: string[] = [];
    const fs = nodeFileSystem(
      fsp({ link: failing("EEXIST"), unlink: async (path) => void removed.push(path) }),
      () => "u1",
    );

    expect(await fs.createExclusive("/d/lock", "x")).toBe(false);
    expect(removed).toEqual(["/d/.lock.u1"]);
  });

  it("propagates other errors on exclusive create and removes the temporary file", async () => {
    for (const failure of [{ link: failing("EACCES") }, { writeFile: failing("EACCES") }]) {
      const removed: string[] = [];
      const fs = nodeFileSystem(fsp({ ...failure, unlink: async (path) => void removed.push(path) }), () => "u1");

      await expect(fs.createExclusive("/d/lock", "x")).rejects.toThrow("EACCES");
      expect(removed).toEqual(["/d/.lock.u1"]);
    }
  });

  it("reports an existing target as false even when the temporary file cannot be removed", async () => {
    const fs = nodeFileSystem(fsp({ link: failing("EEXIST"), unlink: failing("EACCES") }), () => "u1");

    expect(await fs.createExclusive("/d/lock", "x")).toBe(false);
  });

  it("removes a file, reports a missing one as false and propagates other errors", async () => {
    const removed: string[] = [];
    const fs = nodeFileSystem(fsp({ unlink: async (path) => void removed.push(path) }));

    expect(await fs.remove("/a")).toBe(true);
    expect(removed).toEqual(["/a"]);
    expect(await nodeFileSystem(fsp({ unlink: failing("ENOENT") })).remove("/a")).toBe(false);
    await expect(nodeFileSystem(fsp({ unlink: failing("EACCES") })).remove("/a")).rejects.toThrow("EACCES");
  });
});

describe("lockPath", () => {
  it("is the fixed lock file in the chain folder", () => {
    expect(lockPath(paths)).toBe("/project/.pi/chain/lock");
  });
});
