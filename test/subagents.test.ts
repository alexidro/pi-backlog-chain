import { describe, expect, it } from "vitest";
import {
  BUILTIN_AGENTS,
  PING_TIMEOUT_MS,
  SUBAGENTS_RPC_REQUEST_EVENT,
  detectSubagents,
  discoverAgents,
  pingSubagents,
  subagentsCostTotal,
  subagentsRpcReplyEvent,
  type EventBus,
} from "../src/subagents.ts";
import { memoryFs } from "./helpers.ts";

type Handler = (data: unknown) => void;

/** In-memory event bus like `pi.events`: handlers run synchronously on `emit`, in the order they were added. */
function fakeBus() {
  const handlers = new Map<string, Handler[]>();
  const emitted: { event: string; data: unknown }[] = [];
  const bus: EventBus = {
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return () => handlers.set(event, (handlers.get(event) ?? []).filter((entry) => entry !== handler));
    },
    emit(event, data) {
      emitted.push({ event, data });
      for (const handler of handlers.get(event) ?? []) handler(data);
    },
  };
  const listeners = (event: string) => handlers.get(event)?.length ?? 0;
  return { bus, emitted, listeners };
}

/** Fake timers: a timeout only fires when the test calls `fire`. */
function fakeTimers() {
  const pending = new Map<number, { callback: () => void; ms: number }>();
  let next = 1;
  return {
    timers: {
      setTimeout: (callback: () => void, ms: number) => {
        pending.set(next, { callback, ms });
        return next++;
      },
      clearTimeout: (handle: unknown) => {
        pending.delete(handle as number);
      },
    },
    pending: () => [...pending.values()],
    fire: () => {
      for (const [handle, entry] of [...pending]) {
        pending.delete(handle);
        entry.callback();
      }
    },
  };
}

const REQUEST_ID = "req-1";

/** A pi-subagents stand-in: answers `ping` requests on the bus with `reply`, as the real bridge does. */
function installBridge(bus: EventBus, reply: (requestId: string) => unknown) {
  bus.on(SUBAGENTS_RPC_REQUEST_EVENT, (request) => {
    const { requestId } = request as { requestId: string };
    bus.emit(subagentsRpcReplyEvent(requestId), reply(requestId));
  });
}

const okReply = (requestId: string) => ({ version: 1, requestId, method: "ping", success: true, data: { version: 1 } });

describe("subagentsCostTotal", () => {
  const costReply = (data: unknown) => (requestId: string) => ({ version: 1, requestId, success: true, data });

  it("asks the cost method and returns the total of parent and children", async () => {
    const { bus, emitted } = fakeBus();
    const { timers } = fakeTimers();
    installBridge(bus, costReply({ version: 1, parent: { cost: 1 }, childTotal: { cost: 2.5 }, total: { cost: 3.5 }, unresolvedAsyncChildren: 0 }));

    await expect(subagentsCostTotal({ bus, newRequestId: () => REQUEST_ID, timers })).resolves.toBe(3.5);
    expect(emitted[0]?.data).toEqual({ version: 1, requestId: REQUEST_ID, method: "cost", params: {} });
  });

  it("is undefined without a usable answer", async () => {
    for (const data of [{ version: 2, total: { cost: 1 } }, { version: 1 }, { version: 1, total: { cost: "1" } }]) {
      const { bus } = fakeBus();
      const { timers } = fakeTimers();
      installBridge(bus, costReply(data));
      await expect(subagentsCostTotal({ bus, newRequestId: () => REQUEST_ID, timers })).resolves.toBeUndefined();
    }
    const clock = fakeTimers();
    const answer = subagentsCostTotal({ bus: fakeBus().bus, newRequestId: () => REQUEST_ID, timers: clock.timers });
    clock.fire();
    await expect(answer).resolves.toBeUndefined();
  });
});

describe("pingSubagents", () => {
  it("sends a version 1 ping request and resolves true on a successful reply", async () => {
    const { bus, emitted } = fakeBus();
    const { timers } = fakeTimers();
    installBridge(bus, okReply);

    await expect(pingSubagents({ bus, newRequestId: () => REQUEST_ID, timers })).resolves.toBe(true);

    expect(emitted[0]).toEqual({
      event: "subagents:rpc:v1:request",
      data: { version: 1, requestId: REQUEST_ID, method: "ping", params: {} },
    });
    expect(emitted[1]?.event).toBe("subagents:rpc:v1:reply:req-1");
  });

  it("listens on the reply channel before it emits the request", async () => {
    const { bus, listeners } = fakeBus();
    const { timers } = fakeTimers();
    let listenersAtRequest = -1;
    bus.on(SUBAGENTS_RPC_REQUEST_EVENT, () => {
      listenersAtRequest = listeners(subagentsRpcReplyEvent(REQUEST_ID));
    });

    const answer = pingSubagents({ bus, newRequestId: () => REQUEST_ID, timers });

    expect(listenersAtRequest).toBe(1);
    expect(answer).toBeInstanceOf(Promise);
  });

  it("resolves false when nobody replies within the timeout, and stops listening", async () => {
    const { bus, listeners } = fakeBus();
    const clock = fakeTimers();

    const answer = pingSubagents({ bus, newRequestId: () => REQUEST_ID, timers: clock.timers }, 250);
    expect(clock.pending().map((entry) => entry.ms)).toEqual([250]);
    clock.fire();

    await expect(answer).resolves.toBe(false);
    expect(listeners(subagentsRpcReplyEvent(REQUEST_ID))).toBe(0);
  });

  it("uses the default timeout", () => {
    const { bus } = fakeBus();
    const clock = fakeTimers();

    void pingSubagents({ bus, newRequestId: () => REQUEST_ID, timers: clock.timers });

    expect(clock.pending().map((entry) => entry.ms)).toEqual([PING_TIMEOUT_MS]);
  });

  it("cancels the timeout and removes the listener after a reply", async () => {
    const { bus, listeners } = fakeBus();
    const clock = fakeTimers();
    installBridge(bus, okReply);

    await pingSubagents({ bus, newRequestId: () => REQUEST_ID, timers: clock.timers });

    expect(clock.pending()).toEqual([]);
    expect(listeners(subagentsRpcReplyEvent(REQUEST_ID))).toBe(0);
  });

  it.each([
    ["an error reply", { version: 1, requestId: REQUEST_ID, success: false, error: { code: "x", message: "no" } }],
    ["a reply of another protocol version", { version: 2, requestId: REQUEST_ID, success: true, data: {} }],
    ["a reply for another request", { version: 1, requestId: "other", success: true, data: {} }],
    ["a reply that is not an object", "pong"],
  ])("resolves false on %s", async (_name, reply) => {
    const { bus } = fakeBus();
    const { timers } = fakeTimers();
    installBridge(bus, () => reply);

    await expect(pingSubagents({ bus, newRequestId: () => REQUEST_ID, timers })).resolves.toBe(false);
  });

  it("resolves false when the bus throws on emit", async () => {
    const bus: EventBus = {
      on: () => () => {},
      emit: () => {
        throw new Error("bus closed");
      },
    };
    const { timers } = fakeTimers();

    await expect(pingSubagents({ bus, newRequestId: () => REQUEST_ID, timers })).resolves.toBe(false);
  });

  it("ignores a second reply after the first", async () => {
    const { bus } = fakeBus();
    const { timers } = fakeTimers();
    installBridge(bus, () => ({ version: 1, requestId: REQUEST_ID, success: false, error: { code: "x", message: "no" } }));
    installBridge(bus, okReply);

    await expect(pingSubagents({ bus, newRequestId: () => REQUEST_ID, timers })).resolves.toBe(false);
  });
});

describe("detectSubagents", () => {
  const detect = (options: { bridge?: boolean; tools?: string[] }) => {
    const { bus } = fakeBus();
    const clock = fakeTimers();
    if (options.bridge) installBridge(bus, okReply);
    const result = detectSubagents(
      { bus, newRequestId: () => REQUEST_ID, timers: clock.timers, toolNames: () => options.tools ?? [] },
      10,
    );
    // Without a bridge nothing replies: the time runs out.
    queueMicrotask(() => clock.fire());
    return result;
  };

  it("is detected through the RPC when pi-subagents replies", async () => {
    await expect(detect({ bridge: true })).resolves.toEqual({ detected: true, signal: "rpc" });
  });

  it("is detected through the tools when the RPC does not reply", async () => {
    await expect(detect({ tools: ["read", "subagents_enable"] })).resolves.toEqual({ detected: true, signal: "tools" });
    await expect(detect({ tools: ["subagent"] })).resolves.toEqual({ detected: true, signal: "tools" });
  });

  it("prefers the RPC signal over the tools", async () => {
    await expect(detect({ bridge: true, tools: ["subagent"] })).resolves.toEqual({ detected: true, signal: "rpc" });
  });

  it("is not detected without a reply and without the tools", async () => {
    await expect(detect({ tools: ["read", "bash"] })).resolves.toEqual({ detected: false });
  });
});

describe("discoverAgents", () => {
  const folders = { userDir: "/home/u/.pi/agent/agents", projectDir: "/proj/.pi/agents" };

  it("lists only the builtins when the folders do not exist", async () => {
    const { fs } = memoryFs();

    await expect(discoverAgents(fs, folders)).resolves.toEqual([...BUILTIN_AGENTS]);
  });

  it("adds the user and project agents after the builtins, named by their frontmatter or their file, in file order", async () => {
    const { fs } = memoryFs({
      "/home/u/.pi/agent/agents/planner.md": "---\nname: my-planner\ndescription: plans\n---\nPrompt",
      "/home/u/.pi/agent/agents/plain.md": "Just a prompt, no frontmatter",
      "/proj/.pi/agents/security.md": "---\ndescription: no name here\n---\nPrompt",
    });

    await expect(discoverAgents(fs, folders)).resolves.toEqual([...BUILTIN_AGENTS, "plain", "my-planner", "security"]);
  });

  it("lists an agent that overrides a builtin once", async () => {
    const { fs } = memoryFs({ "/proj/.pi/agents/worker.md": "---\nname: worker\n---\nMine" });

    await expect(discoverAgents(fs, folders)).resolves.toEqual([...BUILTIN_AGENTS]);
  });

  it("skips chains and files that are not markdown", async () => {
    const { fs } = memoryFs({
      "/proj/.pi/agents/flow.chain.md": "---\nname: flow\n---\n",
      "/proj/.pi/agents/notes.txt": "x",
      "/proj/.pi/agents/real.md": "---\nname: real\n---\n",
    });

    await expect(discoverAgents(fs, folders)).resolves.toEqual([...BUILTIN_AGENTS, "real"]);
  });

  it("names an agent after its file when the frontmatter cannot be read", async () => {
    const { fs } = memoryFs({ "/proj/.pi/agents/broken.md": "---\nname: [unclosed\n---\n" });

    await expect(discoverAgents(fs, folders)).resolves.toEqual([...BUILTIN_AGENTS, "broken"]);
  });

  it("adds nothing for a folder that cannot be read", async () => {
    const { fs } = memoryFs();
    const failing = { ...fs, listDir: async () => Promise.reject(new Error("ENOTDIR")) };

    await expect(discoverAgents(failing, folders)).resolves.toEqual([...BUILTIN_AGENTS]);
  });
});
