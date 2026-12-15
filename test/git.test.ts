import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import {
  chainOwnedPaths,
  changedFiles,
  checkRepository,
  commitGitignore,
  commitMessage,
  commitSingleFile,
  commitStaged,
  ensureCleanTree,
  failedBranchName,
  ignorePattern,
  isIgnoredByGit,
  pathspec,
  porcelainStatus,
  readGitignoreGitState,
  saveAndClean,
  stageChanges,
  stageAll,
  unstageExcluded,
  type GitResult,
} from "../src/git.ts";
import { fakeGit } from "./helpers.ts";

const EXCLUDED = [".pi/chain", "backlog.md"];
const SPEC = ["--", ".", ":(exclude).pi/chain", ":(exclude)backlog.md"];
const ADD_ALL = ["add", "-A", "--", "."];
const UNSTAGE = ["reset", "-q", "HEAD", "--", ".pi/chain", "backlog.md"];

/** A repository with uncommitted changes: the staged diff is not empty and no failed branch exists yet. */
const dirtyRepo =
  (overrides: (args: readonly string[]) => Partial<GitResult> | undefined = () => undefined) =>
  (args: readonly string[]): Partial<GitResult> | undefined => {
    const override = overrides(args);
    if (override) return override;
    if (args[0] === "diff" && args.includes("--quiet")) return { code: 1 };
    if (args[0] === "write-tree") return { stdout: "tree123\n" };
    if (args[0] === "commit-tree") return { stdout: "save456\n" };
    if (args[0] === "rev-parse" && args.at(-1)?.startsWith("refs/heads/")) return { code: 1 };
    return undefined;
  };

describe("chainOwnedPaths", () => {
  it("excludes the chain config, the chain folder, the backlog and the specs folder with the default config", () => {
    expect(chainOwnedPaths(DEFAULT_CONFIG, ".pi")).toEqual([".pi/chain.json", ".pi/chain", "backlog.md", "docs/specs"]);
  });

  it("adds logs and staging folders configured outside the chain folder, without duplicates", () => {
    const config = { ...DEFAULT_CONFIG, backlog: "docs/backlog.md", logsDir: "logs/", analystStagingDir: "logs" };

    expect(chainOwnedPaths(config, ".pi")).toEqual([
      ".pi/chain.json",
      ".pi/chain",
      "docs/backlog.md",
      "logs",
      "docs/specs",
    ]);
  });

  it("normalizes a specs folder with a trailing slash and skips one inside the chain folder", () => {
    expect(chainOwnedPaths({ ...DEFAULT_CONFIG, specsDir: "specs/" }, ".pi")).toContain("specs");
    expect(chainOwnedPaths({ ...DEFAULT_CONFIG, specsDir: ".pi/chain/specs" }, ".pi")).not.toContain(".pi/chain/specs");
  });
});

describe("pathspec", () => {
  it("covers the project except the excluded paths", () => {
    expect(pathspec(EXCLUDED)).toEqual(SPEC);
  });
});

describe("ignorePattern", () => {
  it("anchors the path at the root and escapes glob and comment characters", () => {
    expect(ignorePattern(".pi/chain")).toBe("/.pi/chain");
    expect(ignorePattern("#notes/[a]*?!.md")).toBe("/\\#notes/\\[a\\]\\*\\?\\!.md");
  });
});

describe("commitMessage", () => {
  it("is the id and the first non-empty line of the summary", () => {
    expect(commitMessage("AUTH-1", "\n  Add login  \nDetails follow")).toBe("AUTH-1: Add login");
  });

  it("falls back to a fixed text for an empty summary", () => {
    expect(commitMessage("AUTH-1", "  \n")).toBe("AUTH-1: implemented by the backlog chain");
  });
});

describe("failedBranchName", () => {
  it("is chain/failed/<ID>-<attempt>", () => {
    expect(failedBranchName("AUTH-1", 2)).toBe("chain/failed/AUTH-1-2");
  });

  it("replaces runs of dots, which git refuses in branch names", () => {
    expect(failedBranchName("A..B.c", 1)).toBe("chain/failed/A__B.c-1");
  });
});

describe("checkRepository", () => {
  it("passes in a work tree with a commit", async () => {
    const { git, calls } = fakeGit((args) => (args[1] === "--is-inside-work-tree" ? { stdout: "true\n" } : undefined));

    await expect(checkRepository(git)).resolves.toBeUndefined();
    expect(calls).toEqual([
      ["rev-parse", "--is-inside-work-tree"],
      ["rev-parse", "--verify", "--quiet", "HEAD"],
    ]);
  });

  it("refuses a folder that is not a git repository", async () => {
    const { git } = fakeGit(() => ({ code: 128, stderr: "fatal: not a git repository" }));

    await expect(checkRepository(git)).rejects.toThrow("the project is not a git repository");
  });

  it("refuses a repository without commits", async () => {
    const { git } = fakeGit((args) => (args[1] === "--is-inside-work-tree" ? { stdout: "true\n" } : { code: 1 }));

    await expect(checkRepository(git)).rejects.toThrow("the git repository has no commits yet");
  });
});

describe("changedFiles", () => {
  it("lists the porcelain status lines outside the chain files", async () => {
    const { git, calls } = fakeGit(() => ({ stdout: "?? coverage/index.html\n M snapshot.json\n" }));

    expect(await changedFiles(git, EXCLUDED)).toEqual(["?? coverage/index.html", "M snapshot.json"]);
    expect(calls).toEqual([["status", "--porcelain", "--untracked-files=all", ...SPEC]]);
  });

  it("is empty for a clean tree", async () => {
    const { git } = fakeGit();

    expect(await changedFiles(git, EXCLUDED)).toEqual([]);
  });

  it("throws when git status fails", async () => {
    const { git } = fakeGit(() => ({ code: 128, stderr: "fatal: index file corrupt" }));

    await expect(changedFiles(git, EXCLUDED)).rejects.toThrow("fatal: index file corrupt");
  });
});

describe("ensureCleanTree", () => {
  it("passes when nothing outside the chain files is changed", async () => {
    const { git, calls } = fakeGit();

    await expect(ensureCleanTree(git, EXCLUDED)).resolves.toBeUndefined();
    expect(calls).toEqual([porcelainStatus(EXCLUDED)]);
    expect(calls[0]).toEqual(["status", "--porcelain", "--untracked-files=all", ...SPEC]);
  });

  it("refuses a dirty tree, listing the changed files and telling the operator to commit or stash them", async () => {
    const { git } = fakeGit(() => ({ stdout: " M src/a.ts\n?? notes.txt\n" }));

    await expect(ensureCleanTree(git, EXCLUDED)).rejects.toThrow(
      "the working tree has uncommitted changes outside the chain files (M src/a.ts, ?? notes.txt): commit or stash them",
    );
  });

  it("throws when git status fails", async () => {
    const { git } = fakeGit(() => ({ code: 128, stderr: "fatal: index file corrupt" }));

    await expect(ensureCleanTree(git, EXCLUDED)).rejects.toThrow("fatal: index file corrupt");
  });
});

describe("stageChanges", () => {
  it("stages everything outside the chain files and tells whether the index differs from HEAD", async () => {
    const dirty = fakeGit(dirtyRepo());
    const clean = fakeGit();

    expect(await stageChanges(dirty.git, EXCLUDED)).toBe(true);
    expect(await stageChanges(clean.git, EXCLUDED)).toBe(false);
    expect(dirty.calls).toEqual([
      ADD_ALL,
      UNSTAGE,
      ["diff", "--cached", "--quiet", "HEAD", ...SPEC],
    ]);
  });

  it("never gives `git add` the exclude pathspecs, which it refuses when an excluded path is ignored", () => {
    expect(stageAll.join(" ")).not.toContain("exclude");
  });

  it("then resets the index entries of chain files staged by someone else, so they are never committed", async () => {
    // The index as git would hold it after a stray `git add -A`: the chain files are staged with the item's change.
    const index = new Set(["src/a.ts", ".pi/chain/state.json", "backlog.md"]);
    const { git, calls } = fakeGit((args) => {
      if (args[0] === "reset") {
        for (const path of [...index]) {
          if (args.slice(4).some((excluded) => path === excluded || path.startsWith(`${excluded}/`))) index.delete(path);
        }
      }
      if (args[0] === "diff") return { code: index.size > 0 ? 1 : 0 };
      return undefined;
    });

    expect(await stageChanges(git, EXCLUDED)).toBe(true);
    expect(calls.slice(0, 2)).toEqual([ADD_ALL, UNSTAGE]);
    expect([...index]).toEqual(["src/a.ts"]);
  });

  it("throws when git fails", async () => {
    const { git } = fakeGit((args) => (args[0] === "diff" ? { code: 128, stderr: "fatal: bad revision" } : undefined));

    await expect(stageChanges(git, EXCLUDED)).rejects.toThrow("fatal: bad revision");
  });

  it("fails when the chain files cannot be unstaged", async () => {
    const { git, calls } = fakeGit((args) => (args[0] === "reset" ? { code: 128, stderr: "fatal: index.lock exists" } : undefined));

    await expect(stageChanges(git, EXCLUDED)).rejects.toThrow(`git ${UNSTAGE.join(" ")} failed: fatal: index.lock exists`);
    expect(calls).toEqual([ADD_ALL, UNSTAGE]);
  });
});

describe("unstageExcluded", () => {
  it("resets only the excluded paths of the index to HEAD, leaving the working tree alone", () => {
    expect(unstageExcluded(EXCLUDED)).toEqual(UNSTAGE);
  });
});

describe("commitStaged", () => {
  it("commits the index without skipping hooks and returns the new HEAD", async () => {
    const { git, calls } = fakeGit((args) => (args[0] === "rev-parse" ? { stdout: "abc123\n" } : undefined));

    expect(await commitStaged(git, "AUTH-1: Add login")).toEqual({ ok: true, commit: "abc123" });
    expect(calls).toEqual([
      ["commit", "-q", "-m", "AUTH-1: Add login"],
      ["rev-parse", "HEAD"],
    ]);
  });

  it("returns a failing commit (a hook) as an error", async () => {
    const { git } = fakeGit((args) => (args[0] === "commit" ? { code: 1, stderr: "lint failed\nmore" } : undefined));

    expect(await commitStaged(git, "AUTH-1: x")).toEqual({ ok: false, error: "git commit failed: lint failed" });
  });
});

describe("saveAndClean", () => {
  it("saves the changes on a branch without moving HEAD, then restores and checks the tree", async () => {
    const { git, calls } = fakeGit(dirtyRepo());

    expect(await saveAndClean(git, EXCLUDED, "AUTH-1", 2)).toEqual({
      kind: "saved",
      branch: "chain/failed/AUTH-1-2",
      commit: "save456",
    });
    expect(calls).toEqual([
      ADD_ALL,
      UNSTAGE,
      ["diff", "--cached", "--quiet", "HEAD", ...SPEC],
      ["write-tree"],
      ["commit-tree", "tree123", "-p", "HEAD", "-m", "AUTH-1: failed attempt 2, saved by the backlog chain"],
      ["rev-parse", "--verify", "--quiet", "refs/heads/chain/failed/AUTH-1-2"],
      ["branch", "chain/failed/AUTH-1-2", "save456"],
      ["restore", "--source=HEAD", "--staged", "--worktree", ...SPEC],
      ["clean", "-fdq", "-e", "/.pi/chain", "-e", "/backlog.md", ...SPEC],
      ["status", "--porcelain", "--untracked-files=all", ...SPEC],
    ]);
  });

  it("never resets hard nor stashes", async () => {
    const { git, calls } = fakeGit(dirtyRepo());

    await saveAndClean(git, EXCLUDED, "AUTH-1", 1);
    const commands = calls.map((args) => args.join(" "));
    expect(commands.some((command) => command.startsWith("stash"))).toBe(false);
    // The only reset is the pathspec-limited unstaging of the chain files.
    expect(calls.filter((args) => args[0] === "reset")).toEqual([UNSTAGE]);
    expect(commands.find((command) => command.startsWith("clean"))).not.toContain("-x");
  });

  it("does nothing more when the tree is already clean", async () => {
    const { git, calls } = fakeGit();

    expect(await saveAndClean(git, EXCLUDED, "AUTH-1", 1)).toEqual({ kind: "clean" });
    expect(calls.map((args) => args[0])).toEqual(["add", "reset", "diff"]);
  });

  it("picks a free name when the branch already exists", async () => {
    const taken = new Set(["refs/heads/chain/failed/AUTH-1-1", "refs/heads/chain/failed/AUTH-1-1-2"]);
    const { git } = fakeGit(dirtyRepo((args) => (taken.has(args.at(-1) ?? "") ? { code: 0 } : undefined)));

    expect(await saveAndClean(git, EXCLUDED, "AUTH-1", 1)).toMatchObject({ branch: "chain/failed/AUTH-1-1-3" });
  });

  it.each(["write-tree", "commit-tree", "branch"])("leaves the tree untouched when %s fails", async (failing) => {
    const { git, calls } = fakeGit(
      dirtyRepo((args) => (args[0] === failing ? { code: 128, stderr: `fatal: ${failing} broke` } : undefined)),
    );

    await expect(saveAndClean(git, EXCLUDED, "AUTH-1", 1)).rejects.toThrow(
      `could not save the changes of AUTH-1 (working tree left untouched): git ${failing}`,
    );
    expect(calls.some((args) => args[0] === "restore" || args[0] === "clean")).toBe(false);
  });

  it("reports a tree that is still dirty after cleaning, naming the branch with the changes", async () => {
    const { git } = fakeGit(dirtyRepo((args) => (args[0] === "status" ? { stdout: " M stuck.txt\n" } : undefined)));

    await expect(saveAndClean(git, EXCLUDED, "AUTH-1", 1)).rejects.toThrow(
      "changes of AUTH-1 saved on chain/failed/AUTH-1-1, but the working tree could not be cleaned: files still changed: M stuck.txt",
    );
  });
});

describe("readGitignoreGitState", () => {
  const STATUS = ["status", "--porcelain", "--untracked-files=all", "--", ".gitignore"];
  const repo = (status: string) => (args: readonly string[]) =>
    args[0] === "rev-parse" ? { stdout: "true\n" } : args[0] === "status" ? { stdout: status } : undefined;

  it("is clean when .gitignore has no uncommitted changes, or is missing", async () => {
    const { git, calls } = fakeGit(repo(""));

    expect(await readGitignoreGitState(git)).toBe("clean");
    expect(calls).toEqual([["rev-parse", "--is-inside-work-tree"], STATUS]);
  });

  it.each([" M .gitignore\n", "M  .gitignore\n", "A  .gitignore\n", "?? .gitignore\n", " D .gitignore\n"])(
    "is dirty when git status reports %j",
    async (status) => {
      expect(await readGitignoreGitState(fakeGit(repo(status)).git)).toBe("dirty");
    },
  );

  it("is no_git outside a work tree, when status fails, or when git cannot run", async () => {
    expect(await readGitignoreGitState(fakeGit(() => ({ code: 128, stderr: "not a git repository" })).git)).toBe("no_git");
    const statusFails = fakeGit((args) => (args[0] === "status" ? { code: 128 } : { stdout: "true\n" }));
    expect(await readGitignoreGitState(statusFails.git)).toBe("no_git");
    expect(await readGitignoreGitState(async () => Promise.reject(new Error("spawn git ENOENT")))).toBe("no_git");
  });
});

describe("commitGitignore", () => {
  const ADD = ["add", "--", ".gitignore"];
  const COMMIT = ["commit", "-q", "--only", "-m", "Ignore backlog-chain local files", "--", ".gitignore"];
  const RESET = ["reset", "-q", "--", ".gitignore"];
  const BRANCH = ["symbolic-ref", "--short", "-q", "HEAD"];

  it("stages and commits .gitignore alone, then names the branch", async () => {
    const { git, calls } = fakeGit((args) => (args[0] === "symbolic-ref" ? { stdout: "main\n" } : undefined));

    expect(await commitGitignore(git)).toEqual({ ok: true, branch: "main" });
    expect(calls).toEqual([ADD, COMMIT, BRANCH]);
  });

  it("leaves other staged files out: every call names .gitignore alone and the commit takes only that path", async () => {
    const { git, calls } = fakeGit((args) => (args[0] === "symbolic-ref" ? { stdout: "main\n" } : undefined));

    await commitGitignore(git);

    for (const call of calls.slice(0, 2)) expect(call.slice(call.indexOf("--"))).toEqual(["--", ".gitignore"]);
    expect(calls[1]).toContain("--only");
    expect(calls.some((call) => call.includes("-A") || call.includes("-a") || call.includes("."))).toBe(false);
  });

  it("reports a detached HEAD without a branch", async () => {
    const { git } = fakeGit((args) => (args[0] === "symbolic-ref" ? { code: 1 } : undefined));

    expect(await commitGitignore(git)).toEqual({ ok: true });
  });

  it("unstages .gitignore when a hook refuses the commit, leaving the file alone", async () => {
    const { git, calls } = fakeGit((args) => (args[0] === "commit" ? { code: 1, stderr: "lint failed\nmore" } : undefined));

    expect(await commitGitignore(git)).toEqual({ ok: false, error: "git commit failed: lint failed" });
    expect(calls).toEqual([ADD, COMMIT, RESET]);
  });

  it("says .gitignore is still staged when unstaging it fails too", async () => {
    const { git } = fakeGit((args) =>
      args[0] === "commit" ? { code: 128, stderr: "Author identity unknown" } : args[0] === "reset" ? { code: 128, stderr: "index locked" } : undefined,
    );

    expect(await commitGitignore(git)).toEqual({
      ok: false,
      error: "git commit failed: Author identity unknown; .gitignore is still staged (git reset -q -- .gitignore failed: index locked)",
    });
  });

  it("does not commit when staging fails", async () => {
    const { git, calls } = fakeGit((args) => (args[0] === "add" ? { code: 1, stderr: "paths are ignored" } : undefined));

    expect(await commitGitignore(git)).toEqual({ ok: false, error: "git add -- .gitignore failed: paths are ignored" });
    expect(calls).toEqual([ADD]);
  });
});

describe("commitSingleFile", () => {
  const FILE = "docs/specs/A-01.md";
  const ADD = ["add", "--", FILE];
  const COMMIT = ["commit", "-q", "--only", "-m", "A-01: add spec", "--", FILE];
  const RESET = ["reset", "-q", "--", FILE];
  const HEAD = ["rev-parse", "HEAD"];

  it("stages and commits the file alone, then returns the commit", async () => {
    const { git, calls } = fakeGit((args) => (args[0] === "rev-parse" ? { stdout: "abc123\n" } : undefined));

    expect(await commitSingleFile(git, FILE, "A-01: add spec")).toEqual({ ok: true, commit: "abc123" });
    expect(calls).toEqual([ADD, COMMIT, HEAD]);
    expect(calls.some((call) => call.includes("-A") || call.includes("."))).toBe(false);
  });

  it("unstages the file when a hook refuses the commit", async () => {
    const { git, calls } = fakeGit((args) => (args[0] === "commit" ? { code: 1, stderr: "lint failed\nmore" } : undefined));

    expect(await commitSingleFile(git, FILE, "A-01: add spec")).toEqual({ ok: false, error: "git commit failed: lint failed" });
    expect(calls).toEqual([ADD, COMMIT, RESET]);
  });

  it("says the file is still staged when unstaging it fails too", async () => {
    const { git } = fakeGit((args) =>
      args[0] === "commit" ? { code: 128, stderr: "Author identity unknown" } : args[0] === "reset" ? { code: 128, stderr: "index locked" } : undefined,
    );

    expect(await commitSingleFile(git, FILE, "A-01: add spec")).toEqual({
      ok: false,
      error: `git commit failed: Author identity unknown; ${FILE} is still staged (git reset -q -- ${FILE} failed: index locked)`,
    });
  });

  it("does not commit when staging fails", async () => {
    const { git, calls } = fakeGit((args) => (args[0] === "add" ? { code: 1, stderr: "paths are ignored" } : undefined));

    expect(await commitSingleFile(git, FILE, "A-01: add spec")).toEqual({ ok: false, error: `git add -- ${FILE} failed: paths are ignored` });
    expect(calls).toEqual([ADD]);
  });
});

describe("isIgnoredByGit", () => {
  const FILE = "docs/specs/A-01.md";

  it("asks git check-ignore about the file: exit 0 is ignored, exit 1 is not", async () => {
    const ignored = fakeGit();
    expect(await isIgnoredByGit(ignored.git, FILE)).toBe(true);
    expect(ignored.calls).toEqual([["check-ignore", "-q", "--", FILE]]);

    const tracked = fakeGit(() => ({ code: 1 }));
    expect(await isIgnoredByGit(tracked.git, FILE)).toBe(false);
  });

  it("throws when git cannot tell", async () => {
    const { git } = fakeGit(() => ({ code: 128, stderr: "fatal: not a git repository" }));

    await expect(isIgnoredByGit(git, FILE)).rejects.toThrow(`git check-ignore -q -- ${FILE} failed: fatal: not a git repository`);
  });
});
