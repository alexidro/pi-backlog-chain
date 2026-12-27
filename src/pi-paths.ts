import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** What Pi's path resolution reads from the machine: the home folder and the platform. */
export interface PiPathEnv {
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
}

// A mirror of how Pi's file tools place a path (`resolvePath` in Pi's `utils/paths.js`, `readCandidates` in
// `core/tools/path-utils.js`; the package does not export them): `~` and `~/` mean the home folder, a `file://` URL is
// turned into its path, and nothing else is changed: a leading `@` and any Unicode space stay part of the name. Keep
// it equal to Pi's, or the analysis guard checks a different path than the tool writes.

/** Git Bash, MSYS, Cygwin and WSL drive paths (`/c/dir`) as native Windows paths, as Pi does on win32. */
function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
  const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(filePath);
  if (!match) return filePath;
  return `${(match[1] ?? "").toUpperCase()}:\\${(match[2] ?? "").replaceAll("/", "\\")}`;
}

/** `input` with `~` expanded and a `file://` URL turned into a path. Throws for a malformed URL, as Pi does. */
export function normalizePiPath(input: string, env: PiPathEnv): string {
  const normalized = env.platform === "win32" ? normalizeWindowsShellPath(input) : input;
  if (normalized === "~") return env.homeDir;
  if (normalized.startsWith("~/") || (env.platform === "win32" && normalized.startsWith("~\\"))) {
    return join(env.homeDir, normalized.slice(2));
  }
  return /^file:\/\//.test(normalized) ? fileURLToPath(normalized) : normalized;
}

/** The absolute path Pi's `write` creates for `input` in `baseDir`. */
export function resolvePiPath(input: string, baseDir: string, env: PiPathEnv): string {
  const normalized = normalizePiPath(input, env);
  return isAbsolute(normalized) ? resolve(normalized) : resolve(normalizePiPath(baseDir, env), normalized);
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

/** `filePath` and the spellings macOS gives names a model types otherwise: narrow space before AM/PM, NFD, curly apostrophe. */
function variants(filePath: string): string[] {
  const decomposed = filePath.normalize("NFD");
  return [
    filePath,
    filePath.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
    decomposed,
    filePath.replace(/'/g, "\u2019"),
    decomposed.replace(/'/g, "\u2019"),
  ];
}

/** `path`'s variants, then those of `path` with its Unicode spaces as plain ones: as many for every path, repeats included. */
const forms = (path: string): string[] => [...variants(path), ...variants(path.replace(UNICODE_SPACES, " "))];

/** The changed spellings of a file URL: the forms of its decoded path, name by name, written back percent-encoded. */
function urlForms(href: string): string[] {
  let url: URL;
  let names: string[][];
  try {
    url = new URL(href);
    names = url.pathname.split("/").map((name) => forms(decodeURIComponent(name)));
  } catch {
    return [];
  }
  const changed = new Set<string>();
  for (let form = 1; form < (names[0]?.length ?? 0); form++) {
    if (names.every((name) => name[form] === name[0])) continue;
    const varied = new URL(url);
    varied.pathname = names.map((name) => encodeURIComponent(name[form] ?? "").replace(/%3A/gi, ":")).join("/");
    changed.add(varied.href);
  }
  return [...changed];
}

const spellings = (filePath: string): string[] =>
  filePath.startsWith("file://") ? [filePath, ...urlForms(filePath)] : forms(filePath);

/**
 * The places Pi's `edit` may take the path to name, in the order it tries them, deduplicated by place; the first is the
 * path as written. `edit` works on the first one that exists.
 */
export function piReadCandidates(filePath: string, cwd: string, env: PiPathEnv): string[] {
  return [...new Set(spellings(filePath).map((spelling) => resolvePiPath(spelling, cwd, env)))];
}
