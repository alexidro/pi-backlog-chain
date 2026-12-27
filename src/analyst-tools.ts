/** A tool registered in Pi, as far as the analysis guard needs to know: its name and where it comes from. */
export interface InstalledTool {
  readonly name: string;
  /** Pi's `sourceInfo.source`: `builtin`, a package source such as `npm:pi-subagents`, or a local one. */
  readonly source: string;
  /** Pi's `sourceInfo.path`: the file or folder that registered it. */
  readonly path: string;
  /** Name of the tool's namespace, when it has one. */
  readonly namespace?: string;
}

/** A tool the setup dialog offers: an installed tool that analysis sessions do not already allow. */
export interface OfferedTool {
  readonly name: string;
  /** Where the tool comes from, in short; empty when unknown. */
  readonly origin: string;
}

/** The built-in tools that read; `grep`, `find` and `ls` are inactive in Pi by default and the guard turns them on. */
const READ_TOOLS = ["read", "grep", "find", "ls"];
/** The built-in tools that write a file: allowed only inside the specs and staging folders (`checkAnalystWritePath`). */
const PATH_CHECKED_TOOLS: readonly string[] = ["write", "edit"];
const CHAIN_TOOLS = ["chain_add_item", "chain_update_item", "chain_promote_item"];
/** The tools of pi-web-access, with the loader `web_enable`, and Pi's `tool_search`. */
const WEB_TOOLS = ["web_search", "source_check", "fetch_content", "get_search_content", "web_enable", "tool_search"];

/** The tools every analysis session may use. */
export const ANALYST_BASE_TOOLS: readonly string[] = [...READ_TOOLS, ...PATH_CHECKED_TOOLS, ...CHAIN_TOOLS, ...WEB_TOOLS];

/**
 * Tools that no analysis session may use, whatever `analysisExtraTools` says: the shells, and the pi-subagents tools
 * that start or drive agents (`contact_supervisor`, `structured_output` and `subagents_enable` besides every name
 * starting with `subagent`). Compared without case.
 */
const FORBIDDEN_TOOLS = ["bash", "powershell", "contact_supervisor", "structured_output", "subagents_enable"];

export function isForbiddenTool(name: string): boolean {
  const lower = name.toLowerCase();
  return FORBIDDEN_TOOLS.includes(lower) || lower.startsWith("subagent");
}

const SUBAGENTS_PACKAGE = /(^|[^a-z0-9-])pi-subagents($|[^a-z0-9-])/i;

/** True when the tool belongs to pi-subagents, whatever its name: by its namespace, its source or the file it comes from. */
export const isSubagentsTool = (tool: InstalledTool): boolean =>
  tool.namespace?.toLowerCase() === "subagents" || SUBAGENTS_PACKAGE.test(tool.source) || SUBAGENTS_PACKAGE.test(tool.path);

/** The tools an analysis session may use, and the names of `analysisExtraTools` that were left out. */
export interface AnalystToolPolicy {
  readonly allowed: ReadonlySet<string>;
  /** Names of `analysisExtraTools` that no tool is registered under: ignored. */
  readonly unregistered: readonly string[];
  /** Names of `analysisExtraTools` that are forbidden or belong to pi-subagents: ignored. */
  readonly refused: readonly string[];
}

/**
 * The allow list of an analysis session: the base tools and `extra` (the project's `analysisExtraTools`), without the
 * forbidden names and without any tool that belongs to pi-subagents among the `installed` ones.
 */
export function analystToolPolicy(installed: readonly InstalledTool[], extra: readonly string[]): AnalystToolPolicy {
  const subagentNames = new Set(installed.filter(isSubagentsTool).map((tool) => tool.name));
  const usable = (name: string) => !isForbiddenTool(name) && !subagentNames.has(name);
  const registered = new Set(installed.map((tool) => tool.name));
  return {
    allowed: new Set([...ANALYST_BASE_TOOLS, ...extra].filter(usable)),
    unregistered: extra.filter((name) => usable(name) && !registered.has(name)),
    refused: extra.filter((name) => !usable(name)),
  };
}

/** The installed tools the session turns on: every one the policy allows, base tools included. */
export function analystActiveTools(installed: readonly InstalledTool[], policy: AnalystToolPolicy): string[] {
  return [...new Set(installed.map((tool) => tool.name).filter((name) => policy.allowed.has(name)))];
}

/** True when both lists name the same tools, in any order. */
export function sameToolSet(left: readonly string[], right: readonly string[]): boolean {
  const names = new Set(left);
  return names.size === new Set(right).size && right.every((name) => names.has(name));
}

/** Warnings for the names of `analysisExtraTools` the policy left out; none when all were used. */
export function policyWarnings(policy: AnalystToolPolicy): string[] {
  return [
    ...(policy.unregistered.length > 0
      ? [`analysisExtraTools lists tools that are not installed, ignored: ${policy.unregistered.join(", ")}`]
      : []),
    ...(policy.refused.length > 0 ? [`analysisExtraTools lists tools that analysis sessions never allow, ignored: ${policy.refused.join(", ")}`] : []),
  ];
}

export type ToolGate =
  | { readonly kind: "allow" }
  | { readonly kind: "block"; readonly reason: string }
  /** A file write: allowed only for a path that `checkAnalystWritePath` accepts. */
  | { readonly kind: "check_path"; readonly tool: PathCheckedTool };

export type PathCheckedTool = "write" | "edit";

const isPathCheckedTool = (name: string): name is PathCheckedTool => PATH_CHECKED_TOOLS.includes(name);

/** What the analysis guard does with a tool call: every tool the policy does not allow is blocked, also an inactive one. */
export function analystToolGate(toolName: string, policy: AnalystToolPolicy): ToolGate {
  if (!policy.allowed.has(toolName)) {
    const hint = isForbiddenTool(toolName) ? "it is never allowed there" : "a tool can be allowed with analysisExtraTools in the project settings";
    return { kind: "block", reason: `${toolName} is not allowed in analysis sessions: they can read code and write specs only (${hint})` };
  }
  return isPathCheckedTool(toolName) ? { kind: "check_path", tool: toolName } : { kind: "allow" };
}

/** Where a tool comes from, short: the package of an extension, `built-in`, or the source text as Pi reports it. */
export function toolOrigin(tool: InstalledTool): string {
  if (tool.source === "builtin") return "built-in";
  const colon = tool.source.indexOf(":");
  const rest = colon > 0 && /^(npm|git|github)$/.test(tool.source.slice(0, colon)) ? tool.source.slice(colon + 1) : tool.source;
  return rest.replace(/(?<=.)@[^@/]*$/, "");
}

/** The installed tools the dialog offers: not allowed already, not forbidden, not from pi-subagents; sorted by name. */
export function offerableTools(installed: readonly InstalledTool[]): OfferedTool[] {
  const allowed = new Set(ANALYST_BASE_TOOLS);
  return installed
    .filter((tool) => !allowed.has(tool.name) && !isForbiddenTool(tool.name) && !isSubagentsTool(tool))
    .map((tool) => ({ name: tool.name, origin: toolOrigin(tool) }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

/** The list with `name` added at the end, or removed when it is in it. Other names, installed or not, are kept. */
export const toggleTool = (list: readonly string[], name: string): string[] =>
  list.includes(name) ? list.filter((entry) => entry !== name) : [...list, name];
