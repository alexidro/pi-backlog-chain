import { join } from "node:path";
import type { Timers } from "./listening.ts";
import type { FileSystem } from "./files.ts";
import { splitFrontmatter } from "./item.ts";

/** The event-bus RPC of pi-subagents, version 1. The chain only sends `ping`; it never imports pi-subagents. */
export const SUBAGENTS_RPC_REQUEST_EVENT = "subagents:rpc:v1:request";
export const subagentsRpcReplyEvent = (requestId: string) => `subagents:rpc:v1:reply:${requestId}`;
const RPC_VERSION = 1;

/** How long a `ping` waits for a reply. pi-subagents answers in the same process, so a missing reply means it is not there. */
export const PING_TIMEOUT_MS = 1000;

/** Tools that pi-subagents registers, active or not: `subagent`, and `subagents_enable` (the loader of `subagent`). */
export const SUBAGENT_TOOL_NAMES: readonly string[] = ["subagent", "subagents_enable"];

/** The part of Pi's `pi.events` that the ping uses. `on` returns the function that removes the listener. */
export interface EventBus {
  on(event: string, handler: (data: unknown) => void): () => void;
  emit(event: string, data: unknown): void;
}

/** What the ping needs besides the bus: a request id and the timers, so tests pass fakes. */
export interface PingEnvironment {
  readonly bus: EventBus;
  readonly newRequestId: () => string;
  readonly timers: Pick<Timers, "setTimeout" | "clearTimeout">;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A successful `ping` reply of protocol version 1 for this request. */
function isPingReply(reply: unknown, requestId: string): boolean {
  return isRecord(reply) && reply.success === true && reply.version === RPC_VERSION && reply.requestId === requestId;
}

/**
 * Sends a `ping` to pi-subagents and resolves true when a successful reply arrives within `timeoutMs`. The listener
 * is added before the request is emitted, and removed when the reply arrives or the time is up. An error reply, a
 * reply of another version or no reply all resolve false: the ping never rejects.
 */
export function pingSubagents(env: PingEnvironment, timeoutMs: number = PING_TIMEOUT_MS): Promise<boolean> {
  const requestId = env.newRequestId();
  return new Promise<boolean>((resolve) => {
    let finished = false;
    let timer: unknown;
    let stopListening: (() => void) | undefined;
    const finish = (answered: boolean) => {
      if (finished) return;
      finished = true;
      env.timers.clearTimeout(timer);
      stopListening?.();
      resolve(answered);
    };
    stopListening = env.bus.on(subagentsRpcReplyEvent(requestId), (reply) => finish(isPingReply(reply, requestId)));
    timer = env.timers.setTimeout(() => finish(false), timeoutMs);
    try {
      env.bus.emit(SUBAGENTS_RPC_REQUEST_EVENT, { version: RPC_VERSION, requestId, method: "ping", params: {} });
    } catch {
      finish(false);
    }
  });
}

/** Which signal showed that pi-subagents is there: its RPC replied, or only its tools are registered. */
export type SubagentsSignal = "rpc" | "tools";

export interface SubagentsDetection {
  readonly detected: boolean;
  /** Present when `detected`. */
  readonly signal?: SubagentsSignal;
}

/**
 * Detects pi-subagents: the `ping` is the primary signal, the registered tool names (`pi.getAllTools()`) the
 * secondary one, used when the ping gets no reply.
 */
export async function detectSubagents(
  env: PingEnvironment & { readonly toolNames: () => readonly string[] },
  timeoutMs: number = PING_TIMEOUT_MS,
): Promise<SubagentsDetection> {
  if (await pingSubagents(env, timeoutMs)) return { detected: true, signal: "rpc" };
  if (env.toolNames().some((name) => SUBAGENT_TOOL_NAMES.includes(name))) return { detected: true, signal: "tools" };
  return { detected: false };
}

/** The agents pi-subagents ships; the config defaults (`scout`, `worker`, `reviewer`) are among them. */
export const BUILTIN_AGENTS: readonly string[] = [
  "scout",
  "researcher",
  "evidence-auditor",
  "worker",
  "reviewer",
  "oracle",
  "delegate",
];

/** Name of an agent file: the `name` of its frontmatter, else the file name without `.md`. */
function agentName(fileName: string, text: string | null): string {
  if (text !== null) {
    try {
      const { data } = splitFrontmatter(text);
      if (isRecord(data) && typeof data.name === "string" && data.name.trim() !== "") return data.name.trim();
    } catch {
      // A file whose frontmatter cannot be read still names its agent after the file.
    }
  }
  return fileName.slice(0, -".md".length);
}

/** Where pi-subagents looks for user and project agents; each is a folder of `*.md` files. */
export interface AgentFolders {
  /** `~/.pi/agent/agents` */
  readonly userDir: string;
  /** `<project>/.pi/agents` */
  readonly projectDir: string;
}

/**
 * Names of the agents the operator can pick for the roles: the builtins plus the agent files of the user and the
 * project folders, without repeats. A folder or file that cannot be read adds nothing. Only the files directly inside each folder are read, and `*.chain.md` files
 * (chains, not agents) are skipped.
 */
export async function discoverAgents(fs: FileSystem, folders: AgentFolders): Promise<string[]> {
  const names = [...BUILTIN_AGENTS];
  for (const dir of [folders.userDir, folders.projectDir]) {
    const entries = (await fs.listDir(dir).catch(() => null)) ?? [];
    for (const entry of [...entries].sort()) {
      if (!entry.endsWith(".md") || entry.endsWith(".chain.md")) continue;
      names.push(agentName(entry, await fs.readText(join(dir, entry)).catch(() => null)));
    }
  }
  return [...new Set(names)];
}
