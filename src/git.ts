import { posix } from "node:path";
import type { ChainConfig } from "./config.ts";

/** Result of one git invocation, as returned by `pi.exec`. */
export interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `git` with the given arguments in the project root, so tests can pass a scripted fake. */
export type GitExec = (args: readonly string[]) => Promise<GitResult>;

/** Arguments of one git invocation. */
export type GitCommand = readonly string[];

/**
 * Project paths owned by the chain itself: its config `<configDir>/chain.json`, `<configDir>/chain/` (state,
 * verification files and the default logs and staging folders), the generated backlog, and the logs and staging
 * folders when configured elsewhere, plus the specs folder: the specs are an input the operator writes, so a new or
 * edited spec neither blocks a batch nor ends up in a commit or on a failed branch. They are never committed,
 * saved on a failed branch or cleaned.
 */
export function chainOwnedPaths(
  config: Pick<ChainConfig, "backlog" | "logsDir" | "analystStagingDir" | "specsDir">,
  configDir: string,
): string[] {
  const chainDir = posix.join(configDir, "chain");
  const insideChainDir = (path: string) => path === chainDir || path.startsWith(`${chainDir}/`);
  const configured = [config.backlog, config.logsDir, config.analystStagingDir, config.specsDir]
    .map((path) => posix.normalize(path).replace(/\/+$/, ""))
    .filter((path) => !insideChainDir(path));
  return [...new Set([posix.join(configDir, "chain.json"), chainDir, ...configured])];
}

/** Pathspec for the whole project except the excluded paths. */
export function pathspec(excluded: readonly string[]): string[] {
  return ["--", ".", ...excluded.map((path) => `:(exclude)${path}`)];
}

export const insideWorkTree: GitCommand = ["rev-parse", "--is-inside-work-tree"];
export const verifyHead: GitCommand = ["rev-parse", "--verify", "--quiet", "HEAD"];
export const headCommit: GitCommand = ["rev-parse", "HEAD"];
export const writeTree: GitCommand = ["write-tree"];

/**
 * Resets the index entries of the excluded paths to HEAD, leaving the working tree alone: a chain file staged by
 * someone else leaves the index, and a committed one (`chain.json`) keeps its committed version, never a deletion.
 * Exits 0 when the paths match nothing.
 */
export const unstageExcluded = (excluded: readonly string[]): GitCommand => ["reset", "-q", "HEAD", "--", ...excluded];
/**
 * Stages every change, untracked files included (ignored files stay out). It takes no exclude pathspecs: `git add`
 * fails when an excluded path is ignored by a .gitignore (typically `.pi/chain/` or the backlog), so the chain files
 * are unstaged afterwards with `unstageExcluded`.
 */
export const stageAll: GitCommand = ["add", "-A", "--", "."];
/** Exits 1 when the index differs from HEAD, 0 when it does not. */
export const stagedChangesQuiet = (excluded: readonly string[]): GitCommand => [
  "diff",
  "--cached",
  "--quiet",
  "HEAD",
  ...pathspec(excluded),
];
export const stagedDiff = (excluded: readonly string[]): GitCommand => [
  "diff",
  "--cached",
  "--no-color",
  "--no-ext-diff",
  "HEAD",
  ...pathspec(excluded),
];
/** Commits the index. Hooks run: a failing hook fails the commit. */
export const commitIndex = (message: string): GitCommand => ["commit", "-q", "-m", message];
/** A commit of `tree` on top of HEAD that moves no branch. */
export const commitTree = (tree: string, message: string): GitCommand => ["commit-tree", tree, "-p", "HEAD", "-m", message];
export const branchExists = (name: string): GitCommand => ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`];
export const createBranch = (name: string, commit: string): GitCommand => ["branch", name, commit];
/** Puts tracked files, in the index and the working tree, back to HEAD. */
export const restoreTracked = (excluded: readonly string[]): GitCommand => [
  "restore",
  "--source=HEAD",
  "--staged",
  "--worktree",
  ...pathspec(excluded),
];
/** A root-anchored gitignore pattern matching exactly `path`: glob characters and a leading `#` or `!` are escaped. */
export const ignorePattern = (path: string): string => `/${path.replace(/[\\*?[\]!#]/g, (char) => `\\${char}`)}`;

/**
 * Removes untracked files and folders; ignored files are left alone (no `-x`). A pathspec exclude does not stop
 * `clean` from removing an untracked parent folder as a whole (an untracked `.pi/` holding `.pi/chain/`), so the
 * excluded paths are also passed as ignore patterns (`-e`).
 */
export const cleanUntracked = (excluded: readonly string[]): GitCommand => [
  "clean",
  "-fdq",
  ...excluded.flatMap((path) => ["-e", ignorePattern(path)]),
  ...pathspec(excluded),
];
export const porcelainStatus = (excluded: readonly string[]): GitCommand => [
  "status",
  "--porcelain",
  "--untracked-files=all",
  ...pathspec(excluded),
];

/** Message of an item's commit: `<ID>: <first non-empty line of the summary>`. */
export function commitMessage(id: string, summary: string): string {
  const firstLine = summary
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== "");
  return `${id}: ${firstLine ?? "implemented by the backlog chain"}`;
}

export const failedCommitMessage = (id: string, attempt: number): string =>
  `${id}: failed attempt ${attempt}, saved by the backlog chain`;

/**
 * Branch for the changes of a failed attempt: `chain/failed/<ID>-<attempt>`. Item ids may contain `..`, which git
 * refuses in a ref name, so each dot of such a run becomes `_`.
 */
export function failedBranchName(id: string, attempt: number): string {
  const safeId = id.replace(/\.{2,}/g, (dots) => "_".repeat(dots.length));
  return `chain/failed/${safeId}-${attempt}`;
}

/** Names tried in order when the failed branch already exists (an attempt count reset by the operator). */
export const MAX_BRANCH_SUFFIX = 20;
const branchCandidates = (base: string): string[] => [
  base,
  ...Array.from({ length: MAX_BRANCH_SUFFIX - 1 }, (_, index) => `${base}-${index + 2}`),
];

const commandText = (args: GitCommand) => `git ${args.join(" ")}`;
const firstErrorLine = (result: GitResult) =>
  (result.stderr.trim() || result.stdout.trim()).split("\n")[0] || `exit code ${result.code}`;

/** Runs a command that must succeed; throws with git's first error line otherwise. */
async function run(git: GitExec, args: GitCommand): Promise<string> {
  const result = await git(args);
  if (result.code !== 0) throw new Error(`${commandText(args)} failed: ${firstErrorLine(result)}`);
  return result.stdout.trim();
}

/** The chain needs a git work tree with at least one commit: HEAD is the last clean point. */
export async function checkRepository(git: GitExec): Promise<void> {
  const inside = await git(insideWorkTree);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new Error("the project is not a git repository: the chain commits every item and needs git");
  }
  const head = await git(verifyHead);
  if (head.code !== 0) throw new Error("the git repository has no commits yet: commit once before running the chain");
}

/**
 * The chain needs a clean tree outside its own files before a batch: otherwise the first item's commit or failed
 * branch would take changes that are not the item's.
 */
export async function ensureCleanTree(git: GitExec, excluded: readonly string[]): Promise<void> {
  const files = await changedFiles(git, excluded);
  if (files.length === 0) return;
  throw new Error(
    `the working tree has uncommitted changes outside the chain files (${files.join(", ")}): commit or stash them, then run /backlog-chain-start`,
  );
}

/** The `git status --porcelain` lines of the changes outside the chain's own files (`?? notes.txt`); empty when clean. */
export async function changedFiles(git: GitExec, excluded: readonly string[]): Promise<string[]> {
  const status = await run(git, porcelainStatus(excluded));
  return status === "" ? [] : status.split("\n").map((line) => line.trim());
}

/**
 * Stages every change outside the chain's own files; true when the index then differs from HEAD. The chain files
 * are unstaged first: an `add` with exclude pathspecs leaves already staged entries in the index, and `commit` and
 * `write-tree` take the whole index.
 */
export async function stageChanges(git: GitExec, excluded: readonly string[]): Promise<boolean> {
  await run(git, stageAll);
  await run(git, unstageExcluded(excluded));
  const diff = await git(stagedChangesQuiet(excluded));
  if (diff.code === 0) return false;
  if (diff.code === 1) return true;
  throw new Error(`${commandText(stagedChangesQuiet(excluded))} failed: ${firstErrorLine(diff)}`);
}

/** Text of the staged diff against HEAD. */
export const readStagedDiff = (git: GitExec, excluded: readonly string[]): Promise<string> =>
  run(git, stagedDiff(excluded));

export type CommitResult = { readonly ok: true; readonly commit: string } | { readonly ok: false; readonly error: string };

/** Commits the index; a failure (hook, identity) is returned, not thrown, so it can count as a failed attempt. */
export async function commitStaged(git: GitExec, message: string): Promise<CommitResult> {
  const result = await git(commitIndex(message));
  if (result.code !== 0) return { ok: false, error: `git commit failed: ${firstErrorLine(result)}` };
  return { ok: true, commit: await run(git, headCommit) };
}

export type SaveResult =
  /** Nothing to save: the tree was already clean. */
  | { readonly kind: "clean" }
  | { readonly kind: "saved"; readonly branch: string; readonly commit: string };

/**
 * Saves every uncommitted change outside the chain's own files on a `chain/failed/<ID>-<attempt>` branch without
 * moving HEAD, then restores the tree to HEAD and checks it is clean. The tree is touched only after the branch
 * exists: when saving fails, it throws and leaves every change in place.
 */
export async function saveAndClean(
  git: GitExec,
  excluded: readonly string[],
  id: string,
  attempt: number,
): Promise<SaveResult> {
  let branch: string;
  let commit: string;
  try {
    if (!(await stageChanges(git, excluded))) return { kind: "clean" };
    const tree = await run(git, writeTree);
    commit = await run(git, commitTree(tree, failedCommitMessage(id, attempt)));
    branch = await freeBranchName(git, failedBranchName(id, attempt));
    await run(git, createBranch(branch, commit));
  } catch (error) {
    throw new Error(`could not save the changes of ${id} (working tree left untouched): ${(error as Error).message}`);
  }
  try {
    await run(git, restoreTracked(excluded));
    await run(git, cleanUntracked(excluded));
    const left = await run(git, porcelainStatus(excluded));
    if (left !== "") throw new Error(`files still changed: ${left.split("\n").join(", ")}`);
  } catch (error) {
    throw new Error(`changes of ${id} saved on ${branch}, but the working tree could not be cleaned: ${(error as Error).message}`);
  }
  return { kind: "saved", branch, commit };
}

/** The project's `.gitignore`, relative to the project root where git runs. */
const GITIGNORE = ".gitignore";
export const GITIGNORE_COMMIT_MESSAGE = "Ignore backlog-chain local files";
export const gitignoreStatus: GitCommand = ["status", "--porcelain", "--untracked-files=all", "--", GITIGNORE];
/** Stages `.gitignore`: a new file must be in the index before `commit --only` accepts its path. */
export const stageGitignore: GitCommand = ["add", "--", GITIGNORE];
/** Commits `.gitignore` alone: other staged files stay staged and out of the commit. Hooks run. */
export const commitGitignoreOnly = (message: string): GitCommand => ["commit", "-q", "--only", "-m", message, "--", GITIGNORE];
/** Puts the index entry of `.gitignore` back to HEAD (none on a branch without commits); the file is left alone. */
export const unstageGitignore: GitCommand = ["reset", "-q", "--", GITIGNORE];
/** The branch HEAD points to; exits 1 on a detached HEAD. */
export const currentBranch: GitCommand = ["symbolic-ref", "--short", "-q", "HEAD"];

/**
 * Whether the setup can commit `.gitignore`: `no_git` outside a git work tree (or without git), `dirty` when
 * `.gitignore` has uncommitted changes (modified, staged, untracked), `clean` otherwise. A missing file is clean.
 */
export type GitignoreGitState = "no_git" | "dirty" | "clean";

export async function readGitignoreGitState(git: GitExec): Promise<GitignoreGitState> {
  try {
    const inside = await git(insideWorkTree);
    if (inside.code !== 0 || inside.stdout.trim() !== "true") return "no_git";
    const status = await git(gitignoreStatus);
    if (status.code !== 0) return "no_git";
    return status.stdout.trim() === "" ? "clean" : "dirty";
  } catch {
    return "no_git";
  }
}

export type GitignoreCommitResult =
  /** `branch` is undefined on a detached HEAD. */
  | { readonly ok: true; readonly branch?: string }
  | { readonly ok: false; readonly error: string };

/**
 * Commits `.gitignore` alone, with hooks. When git refuses (a hook, a missing identity) the file keeps its content
 * and its index entry goes back to HEAD, so nothing is left staged by the setup; the error is returned, not thrown.
 */
export async function commitGitignore(git: GitExec): Promise<GitignoreCommitResult> {
  const added = await git(stageGitignore);
  if (added.code !== 0) return { ok: false, error: `${commandText(stageGitignore)} failed: ${firstErrorLine(added)}` };
  const committed = await git(commitGitignoreOnly(GITIGNORE_COMMIT_MESSAGE));
  if (committed.code !== 0) {
    const error = `git commit failed: ${firstErrorLine(committed)}`;
    const reset = await git(unstageGitignore);
    if (reset.code === 0) return { ok: false, error };
    return { ok: false, error: `${error}; .gitignore is still staged (${commandText(unstageGitignore)} failed: ${firstErrorLine(reset)})` };
  }
  const branch = await git(currentBranch);
  const name = branch.stdout.trim();
  return branch.code === 0 && name !== "" ? { ok: true, branch: name } : { ok: true };
}

/** Exits 0 when git ignores `file` (a path relative to the project root, which need not exist), 1 when it does not. */
export const checkIgnored = (file: string): GitCommand => ["check-ignore", "-q", "--", file];

/** Whether git ignores `file`, so `git add` would refuse it; throws when git cannot tell. */
export async function isIgnoredByGit(git: GitExec, file: string): Promise<boolean> {
  const result = await git(checkIgnored(file));
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new Error(`${commandText(checkIgnored(file))} failed: ${firstErrorLine(result)}`);
}

/** Stages one file: a new file must be in the index before `commit --only` accepts its path. */
export const stageFile = (file: string): GitCommand => ["add", "--", file];
/** Commits one file alone: other staged files stay staged and out of the commit. Hooks run. */
export const commitFileOnly = (message: string, file: string): GitCommand => ["commit", "-q", "--only", "-m", message, "--", file];
/** Puts the index entry of one file back to HEAD (none for a file HEAD does not have); the file is left alone. */
export const unstageFile = (file: string): GitCommand => ["reset", "-q", "--", file];

/**
 * Commits one file (a path relative to the project root) alone, with hooks. When git refuses, the file's index entry
 * goes back to HEAD, so nothing is left staged; the error is returned, not thrown.
 */
export async function commitSingleFile(git: GitExec, file: string, message: string): Promise<CommitResult> {
  const added = await git(stageFile(file));
  if (added.code !== 0) return { ok: false, error: `${commandText(stageFile(file))} failed: ${firstErrorLine(added)}` };
  const committed = await git(commitFileOnly(message, file));
  if (committed.code !== 0) {
    const error = `git commit failed: ${firstErrorLine(committed)}`;
    const reset = await git(unstageFile(file));
    if (reset.code === 0) return { ok: false, error };
    return { ok: false, error: `${error}; ${file} is still staged (${commandText(unstageFile(file))} failed: ${firstErrorLine(reset)})` };
  }
  return { ok: true, commit: await run(git, headCommit) };
}

async function freeBranchName(git: GitExec, base: string): Promise<string> {
  for (const candidate of branchCandidates(base)) {
    if ((await git(branchExists(candidate))).code !== 0) return candidate;
  }
  throw new Error(`branches ${base} to ${base}-${MAX_BRANCH_SUFFIX} already exist`);
}
