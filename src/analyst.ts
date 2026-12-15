import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { ChainConfig } from "./config.ts";
import { hasErrorCode, isSpecFileName, writeAtomic, type ChainPaths, type FileSystem } from "./files.ts";
import { commitSingleFile, isIgnoredByGit, type GitExec } from "./git.ts";
import { isValidId, parseItem } from "./item.ts";
import { acquireLock, releaseLock } from "./lock.ts";
import type { ChainState } from "./state.ts";

/** Terminal title of an analysis session. */
export const ANALYSIS_TITLE = "π Analysis";
/** Footer status of an analysis session; `warning` is the theme's yellow. */
export const ANALYSIS_STATUS = { text: "backlog analysis", color: "warning" } as const;

/** Tools turned off with `setActiveTools` in analysis sessions. */
export const ANALYST_DISABLED_TOOLS: readonly string[] = ["bash", "subagent", "subagents_enable"];
/**
 * Tools the `tool_call` guard blocks in analysis sessions: the disabled ones, which another extension may turn on
 * again or a codemode script may call while inactive, and `powershell`, the shell of Windows.
 */
export const ANALYST_BLOCKED_TOOLS: readonly string[] = [...ANALYST_DISABLED_TOOLS, "powershell"];
/** Built-in tools that write a file: allowed only inside the specs and staging folders. */
const PATH_CHECKED_TOOLS: readonly string[] = ["write", "edit"];

/** The active tools without the ones analysis sessions turn off. */
export const withoutDisabledTools = (active: readonly string[]): string[] =>
  active.filter((name) => !ANALYST_DISABLED_TOOLS.includes(name));

export type ToolGate =
  | { readonly kind: "allow" }
  | { readonly kind: "block"; readonly reason: string }
  /** A file write: allowed only for a path that `checkAnalystWritePath` accepts. */
  | { readonly kind: "check_path" };

/** What the analysis guard does with a tool call, from the tool name alone. */
export function analystToolGate(toolName: string): ToolGate {
  if (ANALYST_BLOCKED_TOOLS.includes(toolName)) {
    return { kind: "block", reason: `${toolName} is disabled in analysis sessions: they can read code and write specs only` };
  }
  return PATH_CHECKED_TOOLS.includes(toolName) ? { kind: "check_path" } : { kind: "allow" };
}

/**
 * Canonical form of an absolute path, symlinks resolved. Returns null when nothing exists at `path`; throws for
 * anything else (a dangling symlink, a parent that is a file, no permission), so the guard fails closed.
 */
export type RealPath = (path: string) => Promise<string | null>;

/** The subset of `node:fs/promises` used by `nodeRealPath`. */
export interface NodeRealPathFs {
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<unknown>;
}

/**
 * `RealPath` over `node:fs/promises`. A symlink whose target is missing makes `realpath` fail as if the path were
 * missing, but writing through it would create its target, possibly outside the allowed folders: it throws.
 */
export function nodeRealPath(fsp: NodeRealPathFs): RealPath {
  return async (path) => {
    try {
      return await fsp.realpath(path);
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) throw error;
    }
    try {
      await fsp.lstat(path);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return null;
      throw error;
    }
    throw new Error(`${path} is a symlink to a missing target`);
  };
}

/** The real path of `path`: the real path of its nearest existing parent, plus the missing part. */
async function realPathOf(path: string, realpath: RealPath): Promise<string> {
  const missing: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    const real = await realpath(current);
    if (real !== null) return join(real, ...missing.reverse());
    if (dirname(current) === current) throw new Error(`no part of ${path} exists`);
    missing.push(basename(current));
  }
}

/** True when `child` is strictly inside `parent`; both absolute. */
function isStrictlyInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export type PathCheck = { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string };

/** Unicode spaces Pi's file tools turn into plain spaces before resolving a path. */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** The folders analysis sessions may write to, relative to the project root. */
export const analystWriteDirs = (config: Pick<ChainConfig, "specsDir" | "analystStagingDir">): string[] => [
  config.specsDir,
  config.analystStagingDir,
];

/**
 * Checks the `path` argument of a `write` or `edit` call in an analysis session, resolved the way Pi's file tools do
 * (a leading `@` dropped, relative to the project root). Accepted only when its real path, symlinks resolved through
 * the nearest existing parent, is inside one of `allowedDirs` (relative to `root`). Anything that cannot be resolved
 * is refused: a missing or non-string path, `~` and `file:` forms, a path outside the project, a resolution error.
 */
export async function checkAnalystWritePath(
  input: unknown,
  root: string,
  allowedDirs: readonly string[],
  realpath: RealPath,
): Promise<PathCheck> {
  if (typeof input !== "string" || input.trim() === "") return { ok: false, reason: "the path is missing" };
  let cleaned = input.replace(UNICODE_SPACES, " ");
  if (cleaned.startsWith("@")) cleaned = cleaned.slice(1);
  if (cleaned.startsWith("~") || cleaned.startsWith("file:")) {
    return { ok: false, reason: `${input}: paths starting with ~ or file: are not allowed in analysis sessions` };
  }
  const absolute = resolve(root, cleaned);
  if (!isStrictlyInside(root, absolute)) return { ok: false, reason: `${input} is outside the project` };
  const outside = `${input} is outside ${allowedDirs.join(" and ")}: analysis sessions write specs and drafts only`;
  try {
    const real = await realPathOf(absolute, realpath);
    for (const dir of allowedDirs) {
      if (isStrictlyInside(await realPathOf(resolve(root, dir), realpath), real)) return { ok: true, path: real };
    }
  } catch (error) {
    return { ok: false, reason: `${input} could not be resolved: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: false, reason: outside };
}

/** Why the spec of an item the chain has `in_progress` cannot change: the running session read the old one. */
const inProgressSpecError = (id: string) =>
  `${id} is in progress in the chain: its spec cannot change now. Pass the change to the running session with /backlog-chain-note, or update the spec after the item is closed`;

/**
 * The `write` and `edit` guard of analysis sessions: `checkAnalystWritePath` over the specs and staging folders, and
 * a refusal for the spec of an item `state` has `in_progress`, matched on real paths so a link or a `..` form cannot
 * get around it. A specs folder that cannot be resolved refuses the write.
 */
export async function checkAnalystWrite(
  input: unknown,
  root: string,
  config: Pick<ChainConfig, "specsDir" | "analystStagingDir">,
  state: ChainState,
  realpath: RealPath,
): Promise<PathCheck> {
  const checked = await checkAnalystWritePath(input, root, analystWriteDirs(config), realpath);
  if (!checked.ok) return checked;
  let specsDir: string;
  try {
    specsDir = await realPathOf(resolve(root, config.specsDir), realpath);
  } catch (error) {
    return { ok: false, reason: `${config.specsDir} could not be resolved: ${error instanceof Error ? error.message : String(error)}` };
  }
  const name = basename(checked.path);
  if (dirname(checked.path) !== specsDir || !name.endsWith(".md")) return checked;
  const id = name.slice(0, -".md".length);
  return state.items[id]?.status === "in_progress" ? { ok: false, reason: `${input}: ${inProgressSpecError(id)}` } : checked;
}

/** Where an analysis tool writes: `staging` is `analystStagingDir` (drafts), `specs` is `specsDir` (items). */
export const ANALYST_FOLDERS = ["staging", "specs"] as const;
export type AnalystFolder = (typeof ANALYST_FOLDERS)[number];

export interface AnalystItemRequest {
  readonly id: string;
  readonly folder: AnalystFolder;
  /** The whole spec file: frontmatter and body. */
  readonly content: string;
}

export type AnalystResult<T = string> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

const failed = (error: string): { readonly ok: false; readonly error: string } => ({ ok: false, error });

const folderDir = (config: Pick<ChainConfig, "specsDir" | "analystStagingDir">, folder: AnalystFolder) =>
  folder === "specs" ? config.specsDir : config.analystStagingDir;

/** The spec file of `id` in a folder, relative to the project root, with `/`. */
export const analystFileName = (config: Pick<ChainConfig, "specsDir" | "analystStagingDir">, folder: AnalystFolder, id: string) =>
  posix.join(folderDir(config, folder), `${id}.md`);

/** Why an id cannot name a spec written by an analysis tool; undefined when it can. */
export function itemIdError(id: string): string | undefined {
  if (id.startsWith("_")) return `${id}: ids starting with _ name ignored files, not items`;
  if (!isValidId(id)) return `${id} is not a valid item id (letters, digits, ".", "_" and "-", not starting with "." or "-")`;
  if (!isSpecFileName(`${id}.md`)) return `${id}: ${id}.md is an ignored file, not an item`;
  return undefined;
}

/** Validates the id and the frontmatter of a spec; the errors, empty when the spec is valid. */
export function itemContentErrors(id: string, content: string): string[] {
  const idError = itemIdError(id);
  if (idError) return [idError];
  const parsed = parseItem(id, content);
  return parsed.ok ? [] : parsed.errors.map((error) => `${id}: ${error}`);
}

const invalidSpec = (errors: readonly string[]) => failed(`invalid spec: ${errors.join("; ")}`);

/**
 * `chain_add_item`: writes a new spec, atomically, into the specs or the staging folder. Refused when the spec is not
 * valid or the id already exists in that folder or in the specs folder. The caller holds the analyst lock.
 */
export async function addItem(
  fs: FileSystem,
  root: string,
  config: Pick<ChainConfig, "specsDir" | "analystStagingDir">,
  request: AnalystItemRequest,
): Promise<AnalystResult> {
  const errors = itemContentErrors(request.id, request.content);
  if (errors.length > 0) return invalidSpec(errors);
  const name = analystFileName(config, request.folder, request.id);
  const specName = analystFileName(config, "specs", request.id);
  if ((await fs.readText(join(root, specName))) !== null) {
    return failed(`${request.id} already exists as ${specName}: use chain_update_item to change it`);
  }
  if ((await fs.readText(join(root, name))) !== null) {
    return failed(`${request.id} already exists as ${name}: use chain_update_item to change it`);
  }
  await writeAtomic(fs, join(root, name), request.content);
  return { ok: true, value: name };
}

/**
 * `chain_update_item`: rewrites an existing spec, atomically. Refused when the spec is not valid or missing, and for
 * an item of the specs folder that the chain has `in_progress`: the running session read the old spec, so a change
 * now would be half applied. The caller holds the analyst lock.
 */
export async function updateItem(
  fs: FileSystem,
  root: string,
  config: Pick<ChainConfig, "specsDir" | "analystStagingDir">,
  state: ChainState,
  request: AnalystItemRequest,
): Promise<AnalystResult> {
  const errors = itemContentErrors(request.id, request.content);
  if (errors.length > 0) return invalidSpec(errors);
  const name = analystFileName(config, request.folder, request.id);
  if ((await fs.readText(join(root, name))) === null) {
    return failed(`${name} does not exist: use chain_add_item to create it`);
  }
  if (request.folder === "specs" && state.items[request.id]?.status === "in_progress") {
    return failed(inProgressSpecError(request.id));
  }
  await writeAtomic(fs, join(root, name), request.content);
  return { ok: true, value: name };
}

/** Who takes a lock: this process, the clock and the PID check, so tests can pass fakes. */
export interface LockOwner {
  readonly pid: number;
  now(): string;
  isAlive(pid: number): boolean;
}

/** The analyst lock: held for the few milliseconds an analysis tool or the promotion queue writes specs. */
export const analystLockPath = (paths: ChainPaths) => join(paths.root, paths.configDir, "chain", "analyst.lock");

export const ANALYST_BUSY_MESSAGE = "another analysis session is writing specs right now: retry in a moment";

/**
 * Runs `work` while holding the analyst lock. A lock held by another live process is not waited for: the result is
 * `busy`. The lock is given back when `work` ends, also when it throws.
 */
export async function withAnalystLock<T>(
  fs: FileSystem,
  paths: ChainPaths,
  owner: LockOwner,
  work: () => Promise<T>,
): Promise<{ readonly kind: "done"; readonly value: T } | { readonly kind: "busy"; readonly pid: number }> {
  const path = analystLockPath(paths);
  const lock = await acquireLock(fs, path, owner.pid, owner.now(), owner.isAlive);
  if (lock.kind === "held" && lock.holder.pid !== owner.pid) return { kind: "busy", pid: lock.holder.pid };
  try {
    return { kind: "done", value: await work() };
  } finally {
    await releaseLock(fs, path, owner.pid);
  }
}

/** Message of the commit that adds a promoted spec. */
export const promoteCommitMessage = (id: string) => `${id}: add spec`;

/**
 * Checks that the draft `id` can be promoted: a valid id, a draft in the staging folder with a valid frontmatter, and
 * no spec with that id yet. Returns the draft's text.
 */
export async function checkPromotion(
  fs: FileSystem,
  root: string,
  config: Pick<ChainConfig, "specsDir" | "analystStagingDir">,
  id: string,
): Promise<AnalystResult> {
  const idError = itemIdError(id);
  if (idError) return failed(idError);
  const draftName = analystFileName(config, "staging", id);
  const text = await fs.readText(join(root, draftName));
  if (text === null) return failed(`there is no draft ${draftName} to promote`);
  const errors = itemContentErrors(id, text);
  if (errors.length > 0) return failed(`${draftName} is not a valid spec: ${errors.join("; ")}`);
  const specName = analystFileName(config, "specs", id);
  if ((await fs.readText(join(root, specName))) !== null) return failed(`${id} already exists as ${specName}: not promoted`);
  return { ok: true, value: text };
}

/** How a draft was promoted: committed alone, or only moved because git ignores the spec file. */
export type Promoted = { readonly kind: "committed"; readonly commit: string } | { readonly kind: "ignored" };

/** What the operator reads about a promotion that went through. */
export function promotedText(config: Pick<ChainConfig, "specsDir" | "analystStagingDir">, id: string, promoted: Promoted): string {
  const specName = analystFileName(config, "specs", id);
  return promoted.kind === "committed"
    ? `${id} promoted to ${specName} and committed as ${promoted.commit}`
    : `${id} promoted to ${specName} without a commit: ${specName} is ignored by git`;
}

/**
 * Promotes the draft `id`: checks it (`checkPromotion`), moves it from the staging folder to the specs folder and
 * commits that file alone (`<ID>: add spec`). When the commit fails the spec goes back to the staging folder. When git
 * ignores the spec file (a specs folder kept out of the repository) it is moved without a commit. The caller holds
 * the chain lock, so no item is between stage and commit, and the analyst lock.
 */
export async function promoteDraft(
  fs: FileSystem,
  git: GitExec,
  root: string,
  config: Pick<ChainConfig, "specsDir" | "analystStagingDir">,
  id: string,
): Promise<AnalystResult<Promoted>> {
  const checked = await checkPromotion(fs, root, config, id);
  if (!checked.ok) return checked;
  const draftPath = join(root, analystFileName(config, "staging", id));
  const specName = analystFileName(config, "specs", id);
  const specPath = join(root, specName);
  let ignored: boolean;
  try {
    ignored = await isIgnoredByGit(git, specName);
  } catch (error) {
    return failed(`${id} not promoted: ${error instanceof Error ? error.message : String(error)}`);
  }
  await fs.mkdir(dirname(specPath));
  if (!(await fs.createExclusive(specPath, checked.value))) return failed(`${id} already exists as ${specName}: not promoted`);
  await fs.remove(draftPath);
  if (ignored) return { ok: true, value: { kind: "ignored" } };
  const committed = await commitSingleFile(git, specName, promoteCommitMessage(id));
  if (committed.ok) return { ok: true, value: { kind: "committed", commit: committed.commit } };
  try {
    await writeAtomic(fs, draftPath, checked.value);
    await fs.remove(specPath);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failed(`${committed.error}; the spec could not be moved back to the staging folder (${reason}): it is left as ${specName}`);
  }
  return failed(`${committed.error}; the draft is back in ${analystFileName(config, "staging", id)}`);
}

/** Folder of the promotions waiting for the chain: one `<ID>.json` file each. */
export const promoteQueueDir = (paths: ChainPaths) => join(paths.root, paths.configDir, "chain", "promote-queue");

/** The queue file of the promotion of `id`. */
const queuedPromotionPath = (paths: ChainPaths, id: string) => join(promoteQueueDir(paths), `${id}.json`);

/** Records that the draft `id` is to be promoted by the chain between two batches. */
export async function queuePromotion(fs: FileSystem, paths: ChainPaths, id: string, requestedAt: string): Promise<void> {
  await writeAtomic(fs, queuedPromotionPath(paths, id), `${JSON.stringify({ id, requestedAt })}\n`);
}

/**
 * Promotes the draft `id` now, no chain running (`promoteDraft`). On success a promotion of `id` still queued, left by
 * a chain that stopped before draining it, is dropped: the chain would only refuse it as an existing id.
 */
export async function promoteNow(
  fs: FileSystem,
  git: GitExec,
  paths: ChainPaths,
  config: Pick<ChainConfig, "specsDir" | "analystStagingDir">,
  id: string,
): Promise<AnalystResult<Promoted>> {
  const result = await promoteDraft(fs, git, paths.root, config, id);
  if (result.ok) await fs.remove(queuedPromotionPath(paths, id));
  return result;
}

/** The ids waiting in the promotion queue, sorted. Temporary files of an atomic write are skipped. */
export async function queuedPromotions(fs: FileSystem, paths: ChainPaths): Promise<string[]> {
  const names = (await fs.listDir(promoteQueueDir(paths))) ?? [];
  return names
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .map((name) => name.slice(0, -".json".length))
    .sort();
}

export type PromotionOutcome =
  | { readonly id: string; readonly ok: true; readonly promoted: Promoted }
  | { readonly id: string; readonly ok: false; readonly error: string };

/**
 * Applies the queued promotions, between two batches: each is checked again and promoted (`promoteDraft`),
 * then leaves the queue whatever the outcome, so a refused one is reported once. The caller holds the chain lock.
 * While another analysis session holds the analyst lock nothing is applied: the queue waits for the next batch.
 */
export async function drainPromotionQueue(
  fs: FileSystem,
  git: GitExec,
  paths: ChainPaths,
  config: Pick<ChainConfig, "specsDir" | "analystStagingDir">,
  owner: LockOwner,
): Promise<PromotionOutcome[]> {
  if ((await queuedPromotions(fs, paths)).length === 0) return [];
  const locked = await withAnalystLock(fs, paths, owner, async () => {
    const outcomes: PromotionOutcome[] = [];
    for (const id of await queuedPromotions(fs, paths)) {
      let outcome: PromotionOutcome;
      try {
        const result = await promoteDraft(fs, git, paths.root, config, id);
        outcome = result.ok ? { id, ok: true, promoted: result.value } : { id, ok: false, error: result.error };
      } catch (error) {
        outcome = { id, ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      await fs.remove(queuedPromotionPath(paths, id));
      outcomes.push(outcome);
    }
    return outcomes;
  });
  return locked.kind === "done" ? locked.value : [];
}
