import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { PathCheckedTool } from "./analyst-tools.ts";
import type { ChainConfig } from "./config.ts";
import { atomicTempPath, folderRefusal, hasErrorCode, isSpecFileName, writeAtomic, type ChainPaths, type FileSystem, type FolderRule } from "./files.ts";
import { commitSingleFile, isIgnoredByGit, type GitExec } from "./git.ts";
import { isValidId, parseItem } from "./item.ts";
import { acquireLock, releaseLock } from "./lock.ts";
import { piReadCandidates, resolvePiPath, type PiPathEnv } from "./pi-paths.ts";
import type { ChainState } from "./state.ts";

/** Terminal title of an analysis session. */
export const ANALYSIS_TITLE = "π Analysis";
/** Footer status of an analysis session; `warning` is the theme's yellow. */
export const ANALYSIS_STATUS = { text: "backlog analysis", color: "warning" } as const;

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

/** The folders analysis sessions may write to, relative to the project root. */
export const analystWriteDirs = (config: Pick<ChainConfig, "specsDir" | "analystStagingDir">): string[] => [
  config.specsDir,
  config.analystStagingDir,
];

/** What the write guard asks of the machine: real paths, the project's Pi folder name, Pi's agent folder, and the home folder and platform Pi resolves paths with. */
export interface WriteGuardEnv {
  readonly realpath: RealPath;
  /** The project's Pi folder name (`.pi`). */
  readonly configDir: string;
  /** Pi's agent folder (global settings and code), as Pi resolves it now: `PI_CODING_AGENT_DIR` or `--agent-dir` may move it. */
  readonly agentDir: string;
  readonly piPaths: PiPathEnv;
}

/**
 * The path Pi's tool touches for `input`: for `write` the path as Pi places it; for `edit` the first place Pi may take
 * the path to name (`piReadCandidates`) where something exists, or the path as written when nothing does.
 */
async function touchedPath(tool: PathCheckedTool, input: string, root: string, env: WriteGuardEnv): Promise<string> {
  if (tool === "write") return resolvePiPath(input, root, env.piPaths);
  const candidates = piReadCandidates(input, root, env.piPaths);
  for (const candidate of candidates) {
    if ((await env.realpath(candidate)) !== null) return candidate;
  }
  return candidates[0] ?? resolvePiPath(input, root, env.piPaths);
}

/** True when `child` is `parent` or inside it; both absolute. */
const isInsideOrEqual = (parent: string, child: string): boolean => child === parent || isStrictlyInside(parent, child);

/** `path` relative to `root`, with `/`, or null when it is not inside `root` or equal to it. */
function relativeInside(root: string, path: string): string | null {
  if (!isInsideOrEqual(root, path)) return null;
  return relative(root, path).split(sep).join("/") || ".";
}

/** The real locations of the project and of the three folders the guard protects; each may be a link elsewhere. */
interface RealPlaces {
  readonly root: string;
  readonly pi: string;
  readonly git: string;
  readonly agent: string;
}

async function realPlacesOf(root: string, env: WriteGuardEnv): Promise<RealPlaces> {
  return {
    root: await realPathOf(root, env.realpath),
    pi: await realPathOf(resolve(root, env.configDir), env.realpath),
    git: await realPathOf(resolve(root, ".git"), env.realpath),
    agent: await realPathOf(resolve(root, env.agentDir), env.realpath),
  };
}

/** `path` with the trailing dots and spaces of each part dropped on Windows, which ignores them: `.git.` names `.git`. */
function withoutWindowsTails(path: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return path;
  return path
    .split(/[\\/]/)
    .map((part) => (part === "." || part === ".." ? part : part.replace(/[. ]+$/, "")))
    .join("/");
}

/** True when a part of `path`, at any depth and in any case, is the folder name `name`. */
const hasPart = (path: string, name: string, platform: NodeJS.Platform): boolean =>
  withoutWindowsTails(path, platform)
    .toLowerCase()
    .split(/[\\/]/)
    .includes(name.toLowerCase());

/**
 * Why `real` is in Pi's agent folder, which holds Pi's global settings and code, or null. A project that lives inside
 * the agent folder is not affected for paths inside the project; its other paths in the agent folder are refused.
 */
function agentRefusal(real: string, places: RealPlaces): string | null {
  if (!isInsideOrEqual(places.agent, real)) return null;
  if (isInsideOrEqual(places.agent, places.root) && isInsideOrEqual(places.root, real)) return null;
  return `it is in Pi's agent folder (${places.agent}), where Pi keeps its global settings and code`;
}

/** Why a real path outside the project is refused, or null: a `.git` or Pi folder part anywhere in it, whatever lies above the project. */
function outsideRefusal(real: string, configDir: string, platform: NodeJS.Platform): string | null {
  if (hasPart(real, ".git", platform)) return "it is inside a .git/ folder, where git keeps its settings and hooks (code it runs)";
  if (hasPart(real, configDir, platform)) return `it is inside a ${configDir}/ folder, where Pi loads its settings and code from`;
  return null;
}

/** An allowed folder at its real location; `refusal` says why analysis sessions may not write in it, or is null. */
interface RealAllowedDir {
  readonly real: string;
  readonly refusal: string | null;
}

/**
 * Why a folder at real location `real` fails the folder rule (`folderRefusal`), or null. A folder in Pi's agent folder
 * is refused. A folder inside the real Pi folder or the real `.git/` (each may be a link) is judged by the name it has
 * under `<configDir>/` or `.git/`; one that holds them, the project root or a folder above it is refused; any other
 * folder of the project is judged by its path from the project root; one outside the project is refused when its
 * real path has a `.git` or Pi folder part.
 */
function realFolderRefusal(real: string, places: RealPlaces, rule: FolderRule, platform: NodeJS.Platform): string | null {
  const judge = (path: string) => folderRefusal(withoutWindowsTails(path, platform), rule);
  const inAgent = agentRefusal(real, places);
  if (inAgent !== null) return inAgent;
  const inPi = relativeInside(places.pi, real);
  if (inPi !== null) return judge(`${rule.configDir}/${inPi}`);
  const inGit = relativeInside(places.git, real);
  if (inGit !== null) return judge(`.git/${inGit}`);
  if ([places.root, places.pi, places.git].some((place) => isInsideOrEqual(real, place))) {
    return `it contains the project's ${rule.configDir}/ and .git/ folders`;
  }
  const inProject = relativeInside(places.root, real);
  return inProject === null ? outsideRefusal(real, rule.configDir, platform) : judge(inProject);
}

/** The folder rule applied to an allowed folder as configured and at its real location (a link can lead anywhere). */
async function inspectAllowedDir(dir: string, root: string, places: RealPlaces, rule: FolderRule, env: WriteGuardEnv): Promise<RealAllowedDir> {
  const real = await realPathOf(resolve(root, dir), env.realpath);
  const refused = (via: string, reason: string) => ({
    real,
    refusal: `${dir}${via} is refused: analysis sessions write in it, and ${reason}`,
  });
  const configured = folderRefusal(withoutWindowsTails(dir, env.piPaths.platform), rule);
  if (configured !== null) return refused("", configured);
  const reason = realFolderRefusal(real, places, rule, env.piPaths.platform);
  return reason === null ? { real, refusal: null } : refused(real === resolve(root, dir) ? "" : ` (a link to ${real})`, reason);
}

/** True when a real path lies in the real Pi folder or the real `.git/`, or has the name of either at the project's top (any case). */
function isInPiOrGit(places: RealPlaces, real: string, env: WriteGuardEnv): boolean {
  if (isInsideOrEqual(places.pi, real) || isInsideOrEqual(places.git, real)) return true;
  const inProject = relativeInside(places.root, real);
  const first = inProject === null ? undefined : withoutWindowsTails(inProject, env.piPaths.platform).split("/")[0]?.toLowerCase();
  return first === env.configDir.toLowerCase() || first === ".git";
}

/**
 * Why a write at real path `real` inside the allowed folder `dir` is refused, or null: `dir` fails the rule, the write
 * is in a `.git` or Pi folder below it, or it is in Pi's agent folder.
 */
function writeRefusal(dir: RealAllowedDir, real: string, input: string, places: RealPlaces, env: WriteGuardEnv): string | null {
  if (dir.refusal !== null) return `${input}: ${dir.refusal}`;
  const below = relative(dir.real, real);
  const { platform } = env.piPaths;
  if (hasPart(below, ".git", platform)) return `${input} is in a .git folder: git runs code from there, so analysis sessions never write in it`;
  if (hasPart(below, env.configDir, platform)) {
    return `${input} is in a ${env.configDir} folder: Pi loads its settings and code from there, so analysis sessions never write in it`;
  }
  const inAgent = agentRefusal(real, places);
  return inAgent === null ? null : `${input} (${real}) is refused: analysis sessions never write there, and ${inAgent}`;
}

/**
 * Checks the `path` argument of a `write` or `edit` call in an analysis session, resolved exactly as that Pi tool does
 * (`~` and `file://` as Pi does, a leading `@` or a Unicode space left in the name, relative to the project root).
 * Accepted only when its real path, symlinks resolved through the nearest existing parent, is inside one of
 * `allowedDirs` (relative to `root`) and that folder passes the folder rule (`folderRefusal`) both as configured and at
 * its real location. A write whose real path is in the Pi folder or in `.git/` is refused unless it is inside such a
 * folder (the default staging folder is in `<configDir>/chain/`). `logsDir` is the configured logs folder, which the
 * rule treats as the chain's own. Anything that cannot be resolved is refused: a missing or non-string path, a path
 * outside the project, a resolution error.
 */
export async function checkAnalystWritePath(
  tool: PathCheckedTool,
  input: unknown,
  root: string,
  allowedDirs: readonly string[],
  logsDir: string,
  env: WriteGuardEnv,
): Promise<PathCheck> {
  if (typeof input !== "string" || input.trim() === "") return { ok: false, reason: "the path is missing" };
  let absolute: string;
  try {
    absolute = await touchedPath(tool, input, root, env);
  } catch (error) {
    return unresolvedPath(input, error);
  }
  return checkTouchedPath(absolute, input, root, allowedDirs, logsDir, env);
}

const unresolvedPath = (input: string, error: unknown) => ({
  ok: false as const,
  reason: `${input} could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
});

/** The folder rule over the file at absolute path `absolute`, called `input` in the messages: the part of the guard after Pi's path resolution. */
async function checkTouchedPath(
  absolute: string,
  input: string,
  root: string,
  allowedDirs: readonly string[],
  logsDir: string,
  env: WriteGuardEnv,
): Promise<PathCheck> {
  if (!isStrictlyInside(root, absolute)) return { ok: false, reason: `${input} is outside the project` };
  try {
    const real = await realPathOf(absolute, env.realpath);
    const places = await realPlacesOf(root, env);
    const rule: FolderRule = { configDir: env.configDir, logsDir };
    const dirs = await Promise.all(allowedDirs.map((dir) => inspectAllowedDir(dir, root, places, rule, env)));
    let refused: string | null = null;
    for (const dir of dirs.filter((candidate) => isStrictlyInside(candidate.real, real))) {
      const reason = writeRefusal(dir, real, input, places, env);
      if (reason === null) return { ok: true, path: real };
      refused ??= reason;
    }
    if (refused !== null) return { ok: false, reason: refused };
    if (isInPiOrGit(places, real, env)) {
      return { ok: false, reason: `${input} is in ${env.configDir}/ or .git/: analysis sessions never write there, except in their own folders` };
    }
  } catch (error) {
    return unresolvedPath(input, error);
  }
  return { ok: false, reason: `${input} is outside ${allowedDirs.join(" and ")}: analysis sessions write specs and drafts only` };
}

/** The folders the `chain_*` tools write, with the logs folder the folder rule treats as the chain's own. */
type AnalystFolders = Pick<ChainConfig, "specsDir" | "analystStagingDir" | "logsDir">;

/**
 * The write guard's rule (`checkAnalystWritePath`) applied to files the `chain_*` tools write, move or remove, named
 * relative to the project root. Returns why the first refused file is refused, or null when all may be touched. Run it
 * before the first change, so a refused operation leaves nothing behind.
 */
export async function analystFilesRefusal(root: string, config: AnalystFolders, names: readonly string[], env: WriteGuardEnv): Promise<string | null> {
  for (const name of names) {
    const checked = await checkTouchedPath(resolve(root, name), name, root, analystWriteDirs(config), config.logsDir, env);
    if (!checked.ok) return checked.reason;
  }
  return null;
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
  tool: PathCheckedTool,
  input: unknown,
  root: string,
  config: Pick<ChainConfig, "specsDir" | "analystStagingDir" | "logsDir">,
  state: ChainState,
  env: WriteGuardEnv,
): Promise<PathCheck> {
  const checked = await checkAnalystWritePath(tool, input, root, analystWriteDirs(config), config.logsDir, env);
  if (!checked.ok) return checked;
  let specsDir: string;
  try {
    specsDir = await realPathOf(resolve(root, config.specsDir), env.realpath);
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
 * valid, the id already exists in that folder or in the specs folder, or a file it writes is refused by the write
 * guard's rule (`analystFilesRefusal`). The caller holds the analyst lock.
 */
export async function addItem(
  fs: FileSystem,
  root: string,
  config: AnalystFolders,
  request: AnalystItemRequest,
  env: WriteGuardEnv,
): Promise<AnalystResult> {
  const errors = itemContentErrors(request.id, request.content);
  if (errors.length > 0) return invalidSpec(errors);
  const name = analystFileName(config, request.folder, request.id);
  const refusal = await analystFilesRefusal(root, config, [name, atomicTempPath(name)], env);
  if (refusal !== null) return failed(refusal);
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
 * now would be half applied, and when a file it writes is refused by the write guard's rule (`analystFilesRefusal`).
 * The caller holds the analyst lock.
 */
export async function updateItem(
  fs: FileSystem,
  root: string,
  config: AnalystFolders,
  state: ChainState,
  request: AnalystItemRequest,
  env: WriteGuardEnv,
): Promise<AnalystResult> {
  const errors = itemContentErrors(request.id, request.content);
  if (errors.length > 0) return invalidSpec(errors);
  const name = analystFileName(config, request.folder, request.id);
  const refusal = await analystFilesRefusal(root, config, [name, atomicTempPath(name)], env);
  if (refusal !== null) return failed(refusal);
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

/**
 * Why the files a promotion of `id` writes, moves or removes may not be touched, or null: the draft, the temporary
 * file `writeAtomic` puts it back through, and the spec (`analystFilesRefusal`). An id that names no spec file is
 * refused first, with `itemIdError`.
 */
export async function promotionFilesRefusal(root: string, config: AnalystFolders, id: string, env: WriteGuardEnv): Promise<string | null> {
  const idError = itemIdError(id);
  if (idError) return idError;
  const draftName = analystFileName(config, "staging", id);
  return analystFilesRefusal(root, config, [draftName, atomicTempPath(draftName), analystFileName(config, "specs", id)], env);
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
 * ignores the spec file (a specs folder kept out of the repository) it is moved without a commit. Nothing is touched
 * when a file it would write, move or remove is refused (`promotionFilesRefusal`). The caller holds the chain lock, so
 * no item is between stage and commit, and the analyst lock.
 */
export async function promoteDraft(
  fs: FileSystem,
  git: GitExec,
  root: string,
  config: AnalystFolders,
  id: string,
  env: WriteGuardEnv,
): Promise<AnalystResult<Promoted>> {
  const refusal = await promotionFilesRefusal(root, config, id, env);
  if (refusal !== null) return failed(refusal);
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

/**
 * Records that the draft `id` is to be promoted by the chain between two batches. Refused, with nothing recorded, when
 * the promotion would touch a refused file (`promotionFilesRefusal`); the chain checks again when it applies the queue.
 */
export async function queuePromotion(
  fs: FileSystem,
  paths: ChainPaths,
  config: AnalystFolders,
  id: string,
  requestedAt: string,
  env: WriteGuardEnv,
): Promise<AnalystResult<void>> {
  const refusal = await promotionFilesRefusal(paths.root, config, id, env);
  if (refusal !== null) return failed(refusal);
  await writeAtomic(fs, queuedPromotionPath(paths, id), `${JSON.stringify({ id, requestedAt })}\n`);
  return { ok: true, value: undefined };
}

/**
 * Promotes the draft `id` now, no chain running (`promoteDraft`). On success a promotion of `id` still queued, left by
 * a chain that stopped before draining it, is dropped: the chain would only refuse it as an existing id.
 */
export async function promoteNow(
  fs: FileSystem,
  git: GitExec,
  paths: ChainPaths,
  config: AnalystFolders,
  id: string,
  env: WriteGuardEnv,
): Promise<AnalystResult<Promoted>> {
  const result = await promoteDraft(fs, git, paths.root, config, id, env);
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
 * Applies the queued promotions, between two batches: each is checked again, files included (a link may have changed
 * since it was queued), and promoted (`promoteDraft`), then leaves the queue whatever the outcome, so a refused one
 * is reported once. The caller holds the chain lock.
 * While another analysis session holds the analyst lock nothing is applied: the queue waits for the next batch.
 */
export async function drainPromotionQueue(
  fs: FileSystem,
  git: GitExec,
  paths: ChainPaths,
  config: AnalystFolders,
  owner: LockOwner,
  env: WriteGuardEnv,
): Promise<PromotionOutcome[]> {
  if ((await queuedPromotions(fs, paths)).length === 0) return [];
  const locked = await withAnalystLock(fs, paths, owner, async () => {
    const outcomes: PromotionOutcome[] = [];
    for (const id of await queuedPromotions(fs, paths)) {
      let outcome: PromotionOutcome;
      try {
        const result = await promoteDraft(fs, git, paths.root, config, id, env);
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
