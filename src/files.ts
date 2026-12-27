import { randomUUID } from "node:crypto";
import { basename, dirname, join, posix, win32 } from "node:path";
import { resolveConfig, type ChainConfig, type ConfigResult } from "./config.ts";
import { parseItem, type Item } from "./item.ts";
import { renderBacklog } from "./backlog.ts";
import { parseState, serializeState, type ChainState, type StateResult } from "./state.ts";
import { computeStatuses, type InvalidItem } from "./status.ts";

/** The filesystem operations the file layer needs, so tests can pass an in-memory fake. */
export interface FileSystem {
  /** Returns null when the file does not exist; throws on any other error. */
  readText(path: string): Promise<string | null>;
  /** Entry names of a directory; null when the directory does not exist. */
  listDir(path: string): Promise<string[] | null>;
  writeText(path: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Creates the directory and any missing parents. */
  mkdir(path: string): Promise<void>;
  /** Creates the file only if nothing exists at `path`. Returns false when it already exists; other errors throw. */
  createExclusive(path: string, text: string): Promise<boolean>;
  /** Removes the file. Returns false when it was already missing; other errors throw. */
  remove(path: string): Promise<boolean>;
}

/** The subset of `node:fs/promises` used by `nodeFileSystem`. */
export interface NodeFsPromises {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  readdir(path: string): Promise<string[]>;
  writeFile(path: string, data: string, options: "utf8" | { encoding: "utf8"; flag: "wx" }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  link(existingPath: string, newPath: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

/** Where the chain files live: `root` is the project folder, `configDir` its Pi folder name (`.pi`). */
export interface ChainPaths {
  readonly root: string;
  readonly configDir: string;
}

export interface LoadedChain {
  readonly config: ChainConfig;
  readonly items: readonly Item[];
  readonly invalid: readonly InvalidItem[];
  readonly state: ChainState;
}

export type LoadResult =
  | { readonly kind: "ok"; readonly chain: LoadedChain }
  /** No `chain.json`: the project has not been set up, nothing else is read. */
  | { readonly kind: "not_initialized" }
  /** The chain must not start. */
  | { readonly kind: "config_error"; readonly errors: readonly string[] }
  /** The chain must not start and `state.json` must not be overwritten. */
  | { readonly kind: "state_error"; readonly errors: readonly string[] };

export interface Notice {
  readonly level: "warning" | "error";
  readonly message: string;
}

export interface PrepareResult {
  /** Present only when the chain can start. */
  readonly chain?: LoadedChain;
  readonly notices: readonly Notice[];
}

export const hasErrorCode = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;

const nullWhenMissing = async <T>(read: () => Promise<T>): Promise<T | null> => {
  try {
    return await read();
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return null;
    throw error;
  }
};

/**
 * Adapts `node:fs/promises`: a missing file or folder reads as null, every other error propagates.
 * `uniqueSuffix` names the temporary file of `createExclusive`; it must differ across calls and processes.
 */
export function nodeFileSystem(fsp: NodeFsPromises, uniqueSuffix: () => string = randomUUID): FileSystem {
  return {
    readText: (path) => nullWhenMissing(() => fsp.readFile(path, "utf8")),
    listDir: (path) => nullWhenMissing(() => fsp.readdir(path)),
    writeText: (path, text) => fsp.writeFile(path, text, "utf8"),
    rename: (from, to) => fsp.rename(from, to),
    mkdir: async (path) => {
      await fsp.mkdir(path, { recursive: true });
    },
    // The content is written to a temporary file first and hard-linked to `path`, so `path` is never
    // visible empty or partial: a reader sees either no file or the complete text.
    createExclusive: async (path, text) => {
      const tmpPath = join(dirname(path), `.${basename(path)}.${uniqueSuffix()}`);
      try {
        await fsp.writeFile(tmpPath, text, { encoding: "utf8", flag: "wx" });
        await fsp.link(tmpPath, path);
        return true;
      } catch (error) {
        if (hasErrorCode(error, "EEXIST")) return false;
        throw error;
      } finally {
        await fsp.unlink(tmpPath).catch(() => {});
      }
    },
    remove: async (path) => {
      const removed = await nullWhenMissing(async () => {
        await fsp.unlink(path);
        return true;
      });
      return removed ?? false;
    },
  };
}

export const configPath = (paths: ChainPaths) => join(paths.root, paths.configDir, "chain.json");
const statePath = (paths: ChainPaths) => join(paths.root, paths.configDir, "chain", "state.json");
/** The shared lock file; its location is fixed, like `state.json`. */
export const lockPath = (paths: ChainPaths) => join(paths.root, paths.configDir, "chain", "lock");

/** Display names of the chain files, relative to the project root. */
export const configFileName = (paths: ChainPaths) => posix.join(paths.configDir, "chain.json");
export const stateFileName = (paths: ChainPaths) => posix.join(paths.configDir, "chain", "state.json");

type JsonResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string };

/** Parses a file's text as JSON; a missing file (null) is `undefined`. */
function parseJsonFile(text: string | null, name: string): JsonResult {
  if (text === null) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: `${name} is not valid JSON: ${(error as Error).message}` };
  }
}

const PROJECT_PATH_KEYS = ["backlog", "specsDir", "analystStagingDir", "logsDir"] as const;

/** Configured paths use `/` everywhere, so backlog links and path checks do not depend on the platform. */
function withForwardSlashes(config: ChainConfig): ChainConfig {
  const slashed = (path: string) => path.replace(/\\/g, "/");
  return {
    ...config,
    backlog: slashed(config.backlog),
    specsDir: slashed(config.specsDir),
    analystStagingDir: slashed(config.analystStagingDir),
    logsDir: slashed(config.logsDir),
  };
}

/** True when a configured path is relative and stays inside the project root. */
function isInsideProject(path: string): boolean {
  if (posix.isAbsolute(path) || win32.isAbsolute(path)) return false;
  const normalized = posix.normalize(path);
  return normalized !== ".." && !normalized.startsWith("../");
}

/** True when the backlog path would overwrite `chain.json` or something under the chain's own folder. */
function isChainFile(backlog: string, configDir: string): boolean {
  const normalized = posix.normalize(backlog);
  const chainDir = posix.join(configDir, "chain");
  return normalized === posix.join(configDir, "chain.json") || normalized === chainDir || normalized.startsWith(`${chainDir}/`);
}

function backlogPathErrors(backlog: string, configDir: string): string[] {
  const normalized = posix.normalize(backlog);
  if (normalized === "." || normalized.endsWith("/")) return ["backlog must be a file path inside the project"];
  if (isChainFile(backlog, configDir)) {
    return [`backlog must not overwrite the chain's own files (${configDir}/chain.json, ${configDir}/chain/)`];
  }
  return [];
}

/** The names the chain uses for its own files and folders directly under `<configDir>/chain/`. */
const CHAIN_OWN_NAMES = [
  "state.json",
  "lock",
  "analyst.lock",
  "heartbeat",
  "run.json",
  "stop",
  "freeze.json",
  "notes",
  "verification",
  "promote-queue",
  "logs",
];

/** What the folder rule needs to know: the Pi folder name (`.pi`) and the configured logs folder, which the chain also writes. */
export interface FolderRule {
  readonly configDir: string;
  readonly logsDir: string;
}

/** The segments of a project-relative path, lower-cased: `.pi`, `.git` and the chain names match in any case, as on a case-insensitive disk. */
function lowerSegments(path: string): string[] {
  const normalized = posix.normalize(path.replace(/\\/g, "/")).replace(/\/+$/, "");
  return normalized === "." ? [] : normalized.toLowerCase().split("/");
}

/** The folder directly under `<configDir>/chain/` that holds the configured `logsDir`, lower-cased, or null when it is elsewhere. */
function logsFolderName(rule: FolderRule): string | null {
  const [first, second, third] = lowerSegments(rule.logsDir);
  return first === rule.configDir.toLowerCase() && second === "chain" ? (third ?? null) : null;
}

/**
 * Why a project-relative folder (`/` or `\` separators, any case) may not hold what analysis sessions write, or null
 * when it may. Refused: the project root, anything in `<configDir>/` (Pi loads its settings and code from there), a
 * `<configDir>/` folder at any depth (Pi started in that folder loads it) or a `.git/` folder at any depth (git runs
 * hooks from there), except a subfolder of the project's own `<configDir>/chain/` the chain does not use for its own
 * files, such as the default `<configDir>/chain/staging`. The shared rule of the config check and the write guard.
 */
export function folderRefusal(folder: string, rule: FolderRule): string | null {
  const segments = lowerSegments(folder);
  const [first, second, third] = segments;
  const configDir = rule.configDir;
  if (first === undefined) return `it is the project root, which holds ${configDir}/ and .git/`;
  if (segments.includes(".git")) return "git keeps its settings and hooks (code it runs) in a .git/ folder";
  if (segments.slice(1).includes(configDir.toLowerCase())) {
    return `Pi loads its settings and code from a ${configDir}/ folder, also one below the project root`;
  }
  if (first !== configDir.toLowerCase()) return null;
  if (second !== "chain") return `Pi loads its settings and code from ${configDir}/`;
  if (third === undefined || CHAIN_OWN_NAMES.includes(third)) return `the chain keeps its own files in ${configDir}/chain/`;
  return third === logsFolderName(rule) ? `the chain writes its logs there (logsDir is ${rule.logsDir})` : null;
}

/** An error for each of `specsDir` and `analystStagingDir` that lies inside the project and that the folder rule refuses. */
function reachErrors(config: ChainConfig, configDir: string): string[] {
  const rule: FolderRule = { configDir, logsDir: config.logsDir };
  return (["specsDir", "analystStagingDir"] as const).flatMap((key) => {
    const reason = isInsideProject(config[key]) ? folderRefusal(config[key], rule) : null;
    return reason === null ? [] : [`${key} "${config[key]}" is refused: analysis sessions write in it, and ${reason}`];
  });
}

function projectPathErrors(config: ChainConfig, configDir: string): string[] {
  const outside = PROJECT_PATH_KEYS.filter((key) => !isInsideProject(config[key]));
  const errors = outside.map((key) => `${key} must be a relative path inside the project`);
  const backlogErrors = outside.includes("backlog") ? [] : backlogPathErrors(config.backlog, configDir);
  return [...backlogErrors, ...errors, ...reachErrors(config, configDir)];
}

/**
 * Validates a parsed `chain.json` value with the schema (`resolveConfig`) and the path rules, and normalizes its
 * paths to `/`. `configDir` is the project's Pi folder name (`.pi`). No I/O.
 */
export function checkConfig(raw: unknown, configDir: string): ConfigResult {
  const result = resolveConfig(raw);
  if (!result.ok) return result;
  const config = withForwardSlashes(result.config);
  const errors = projectPathErrors(config, configDir);
  return errors.length > 0 ? { ok: false, errors } : { ok: true, config };
}

export type ConfigLoadResult =
  | { readonly kind: "ok"; readonly config: ChainConfig }
  | { readonly kind: "not_initialized" }
  | { readonly kind: "config_error"; readonly errors: readonly string[] };

/** What a command reports when `chain.json` is missing. */
export const NOT_INITIALIZED_MESSAGE = "Project not initialized: run /backlog-chain-setup first";

/** True when `chain.json` exists: the project has been set up. */
export async function isInitialized(fs: FileSystem, paths: ChainPaths): Promise<boolean> {
  return (await fs.readText(configPath(paths))) !== null;
}

/** Loads and validates `chain.json` alone. A missing file means the project is not initialized. */
export async function loadConfig(fs: FileSystem, paths: ChainPaths): Promise<ConfigLoadResult> {
  const text = await fs.readText(configPath(paths));
  if (text === null) return { kind: "not_initialized" };
  const json = parseJsonFile(text, configFileName(paths));
  if (!json.ok) return { kind: "config_error", errors: [json.error] };
  const result = checkConfig(json.value, paths.configDir);
  return result.ok ? { kind: "ok", config: result.config } : { kind: "config_error", errors: result.errors };
}

/** Loads and validates `state.json`; a missing file is the empty state. */
export async function loadState(fs: FileSystem, paths: ChainPaths): Promise<StateResult> {
  const json = parseJsonFile(await fs.readText(statePath(paths)), stateFileName(paths));
  return json.ok ? parseState(json.value) : { ok: false, errors: [json.error] };
}

/**
 * True for a file name in `specsDir` that is an item spec: a `.md` file other than `README.md` and the files whose
 * name starts with `_` (such as `_template.md`), so the folder can hold a guide and a template.
 */
export const isSpecFileName = (name: string): boolean =>
  name.endsWith(".md") && name !== "README.md" && !name.startsWith("_");

/** Lists the spec file names in a folder, sorted; an empty list when the folder does not exist. */
export async function listSpecFiles(fs: FileSystem, specsDir: string): Promise<string[]> {
  return ((await fs.listDir(specsDir)) ?? []).filter(isSpecFileName).sort();
}

/** Loads the item specs of a folder (absolute path); ignored files are skipped. */
export async function loadSpecs(fs: FileSystem, specsDir: string): Promise<Pick<LoadedChain, "items" | "invalid">> {
  const names = await listSpecFiles(fs, specsDir);
  const items: Item[] = [];
  const invalid: InvalidItem[] = [];
  for (const name of names) {
    const text = await fs.readText(join(specsDir, name));
    if (text === null) continue; // removed since the listing
    const result = parseItem(name.slice(0, -".md".length), text);
    if (result.ok) items.push(result.item);
    else invalid.push({ id: result.id, errors: result.errors });
  }
  return { items, invalid };
}

/**
 * Loads and validates `chain.json`, the specs and `state.json`. A missing `chain.json` means the project is not
 * initialized; a missing specs folder or state means none yet. Nothing is written.
 */
export async function loadChain(fs: FileSystem, paths: ChainPaths): Promise<LoadResult> {
  const config = await loadConfig(fs, paths);
  if (config.kind !== "ok") return config;

  const state = await loadState(fs, paths);
  if (!state.ok) return { kind: "state_error", errors: state.errors };

  const specs = await loadSpecs(fs, join(paths.root, config.config.specsDir));
  return { kind: "ok", chain: { config: config.config, ...specs, state: state.state } };
}

/** Reads the full text of the given items' spec files. Specs missing on disk are left out of the map. */
export async function readSpecTexts(
  fs: FileSystem,
  paths: ChainPaths,
  specsDir: string,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (const id of ids) {
    const text = await fs.readText(join(paths.root, specsDir, `${id}.md`));
    if (text !== null) texts.set(id, text);
  }
  return texts;
}

/** The fixed-name temporary file `writeAtomic` writes before it renames it over `path`. */
export const atomicTempPath = (path: string): string => join(dirname(path), `.${basename(path)}.tmp`);

/** Writes a temporary file in the target's folder, then renames it over the target, so the target is never partial. */
export async function writeAtomic(fs: FileSystem, path: string, text: string): Promise<void> {
  const tmpPath = atomicTempPath(path);
  await fs.mkdir(dirname(path));
  await fs.writeText(tmpPath, text);
  await fs.rename(tmpPath, path);
}

export async function saveState(fs: FileSystem, paths: ChainPaths, state: ChainState): Promise<void> {
  await writeAtomic(fs, statePath(paths), serializeState(state));
}

/** Rewrites `backlog.md` at the configured path from the loaded specs and state, with the statuses at `now`. */
export async function regenerateBacklog(fs: FileSystem, paths: ChainPaths, chain: LoadedChain, now: string): Promise<void> {
  const { config, items, invalid, state } = chain;
  const text = renderBacklog({
    items,
    invalid,
    statuses: computeStatuses(items, invalid, state, now),
    backlogPath: config.backlog,
    specsDir: config.specsDir,
  });
  await writeAtomic(fs, join(paths.root, config.backlog), text);
}

const errorList = (errors: readonly string[]) => errors.join("; ");
const notStarted = (message: string): PrepareResult => ({
  notices: [{ level: "error", message: `Chain not started: ${message}` }],
});

function invalidSpecNotices(chain: LoadedChain): Notice[] {
  if (chain.invalid.length === 0) return [];
  const ids = chain.invalid.map((entry) => entry.id).join(", ");
  return [{ level: "warning", message: `${chain.invalid.length} invalid spec(s): ${ids} (see ${chain.config.backlog})` }];
}

/**
 * Session start of a session marked by the chain: loads the chain files and regenerates `backlog.md`.
 * Problems become notices for the operator; filesystem errors are reported, never thrown.
 */
export async function prepareChain(fs: FileSystem, paths: ChainPaths, now: string): Promise<PrepareResult> {
  try {
    const loaded = await loadChain(fs, paths);
    if (loaded.kind === "not_initialized") return notStarted(NOT_INITIALIZED_MESSAGE);
    if (loaded.kind === "config_error") {
      return notStarted(`invalid ${configFileName(paths)}: ${errorList(loaded.errors)}`);
    }
    if (loaded.kind === "state_error") {
      return notStarted(`invalid ${stateFileName(paths)} (left unchanged): ${errorList(loaded.errors)}`);
    }
    await regenerateBacklog(fs, paths, loaded.chain, now);
    return { chain: loaded.chain, notices: invalidSpecNotices(loaded.chain) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return notStarted(`chain files could not be read or written: ${reason}`);
  }
}
