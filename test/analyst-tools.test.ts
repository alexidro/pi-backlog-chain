import { describe, expect, it } from "vitest";
import {
  ANALYST_BASE_TOOLS,
  analystActiveTools,
  analystToolGate,
  analystToolPolicy,
  isForbiddenTool,
  isSubagentsTool,
  offerableTools,
  policyWarnings,
  sameToolSet,
  toggleTool,
  toolOrigin,
  type InstalledTool,
} from "../src/analyst-tools.ts";

const tool = (name: string, source = "npm:some-extension", extra: Partial<InstalledTool> = {}): InstalledTool => ({
  name,
  source,
  path: `/agent/npm/node_modules/${source.replace("npm:", "")}/index.ts`,
  ...extra,
});

const builtin = (name: string): InstalledTool => ({ name, source: "builtin", path: `builtin:${name}` });

const INSTALLED: InstalledTool[] = [
  ...["read", "bash", "edit", "write", "grep", "find", "ls", "powershell"].map(builtin),
  ...["subagent", "subagent_workflow", "subagent_resume", "contact_supervisor"].map((name) => tool(name, "npm:pi-subagents")),
  tool("web_search", "npm:pi-web-access"),
  tool("web_enable", "npm:pi-web-access"),
  tool("tool_search", "builtin"),
  tool("telegram_message", "npm:@llblab/pi-telegram@0.74.0"),
  tool("db_query", "npm:pi-db"),
  tool("renamed_agent_tool", "npm:pi-subagents"),
];

describe("isForbiddenTool", () => {
  it("forbids the shells, the supervisor and structured output tools and every name starting with subagent", () => {
    for (const name of ["bash", "powershell", "contact_supervisor", "structured_output", "subagents_enable", "subagent", "subagent_workflow", "subagent_launch", "subagents_x"]) {
      expect(isForbiddenTool(name), name).toBe(true);
    }
  });

  it("compares without case", () => {
    expect(isForbiddenTool("Bash")).toBe(true);
    expect(isForbiddenTool("SUBAGENT_run")).toBe(true);
  });

  it("allows the others", () => {
    for (const name of ["read", "web_search", "telegram_message", "agent_subagent", "db_query"]) expect(isForbiddenTool(name), name).toBe(false);
  });
});

describe("isSubagentsTool", () => {
  it("recognizes pi-subagents by its source, its path or its namespace, whatever the tool is called", () => {
    expect(isSubagentsTool(tool("anything", "npm:pi-subagents"))).toBe(true);
    expect(isSubagentsTool(tool("anything", "npm:pi-subagents@0.91.0"))).toBe(true);
    expect(isSubagentsTool({ name: "x", source: "local", path: "/home/ann/dev/pi-subagents/src/index.ts" })).toBe(true);
    expect(isSubagentsTool({ name: "x", source: "local", path: "/x/index.ts", namespace: "subagents" })).toBe(true);
  });

  it("does not match other packages whose name only contains it", () => {
    expect(isSubagentsTool(tool("x", "npm:pi-subagents-extra"))).toBe(false);
    expect(isSubagentsTool(tool("x", "npm:my-pi-subagents"))).toBe(false);
    expect(isSubagentsTool(builtin("read"))).toBe(false);
  });
});

describe("analystToolPolicy", () => {
  it("allows the base tools, also those that are not installed", () => {
    const { allowed } = analystToolPolicy([], []);
    for (const name of ["read", "grep", "find", "ls", "write", "edit", "chain_add_item", "chain_update_item", "chain_promote_item", "web_search", "source_check", "fetch_content", "get_search_content", "web_enable", "tool_search"]) {
      expect(allowed.has(name), name).toBe(true);
    }
    expect([...allowed].sort()).toEqual([...ANALYST_BASE_TOOLS].sort());
  });

  it("allows the extra tools that are installed", () => {
    const policy = analystToolPolicy(INSTALLED, ["db_query", "telegram_message"]);
    expect(policy.allowed.has("db_query")).toBe(true);
    expect(policy.allowed.has("telegram_message")).toBe(true);
    expect(policy.unregistered).toEqual([]);
    expect(policy.refused).toEqual([]);
  });

  it("allows nothing that is not listed: bash, the subagent tools and unknown tools", () => {
    const { allowed } = analystToolPolicy(INSTALLED, []);
    for (const name of ["bash", "powershell", "subagent", "subagent_workflow", "contact_supervisor", "telegram_message", "db_query", "mystery"]) {
      expect(allowed.has(name), name).toBe(false);
    }
  });

  it("ignores an unregistered extra name and reports it", () => {
    const policy = analystToolPolicy(INSTALLED, ["db_query", "not_installed"]);
    expect(policy.allowed.has("not_installed")).toBe(true);
    expect(policy.unregistered).toEqual(["not_installed"]);
  });

  it("never allows a forbidden name or a tool of pi-subagents, even when the file lists it", () => {
    const policy = analystToolPolicy(INSTALLED, ["bash", "subagent_resume", "renamed_agent_tool", "contact_supervisor", "db_query"]);
    for (const name of ["bash", "subagent_resume", "renamed_agent_tool", "contact_supervisor"]) expect(policy.allowed.has(name), name).toBe(false);
    expect(policy.allowed.has("db_query")).toBe(true);
    expect(policy.refused).toEqual(["bash", "subagent_resume", "renamed_agent_tool", "contact_supervisor"]);
    expect(policy.unregistered).toEqual([]);
  });
});

describe("analystActiveTools", () => {
  it("is every installed tool the policy allows, inactive ones included, in the installed order", () => {
    const policy = analystToolPolicy(INSTALLED, ["db_query", "renamed_agent_tool"]);
    expect(analystActiveTools(INSTALLED, policy)).toEqual(["read", "edit", "write", "grep", "find", "ls", "web_search", "web_enable", "tool_search", "db_query"]);
  });
});

describe("sameToolSet", () => {
  it("compares as sets", () => {
    expect(sameToolSet(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameToolSet(["a"], ["a", "b"])).toBe(false);
    expect(sameToolSet(["a", "b"], ["a", "c"])).toBe(false);
  });
});

describe("policyWarnings", () => {
  it("says which names were left out, and why", () => {
    expect(policyWarnings(analystToolPolicy(INSTALLED, ["db_query"]))).toEqual([]);
    expect(policyWarnings(analystToolPolicy(INSTALLED, ["gone", "bash"]))).toEqual([
      "analysisExtraTools lists tools that are not installed, ignored: gone",
      "analysisExtraTools lists tools that analysis sessions never allow, ignored: bash",
    ]);
  });
});

describe("analystToolGate", () => {
  const policy = analystToolPolicy(INSTALLED, ["db_query"]);

  it("checks the path of write and edit, saying which", () => {
    expect(analystToolGate("write", policy)).toEqual({ kind: "check_path", tool: "write" });
    expect(analystToolGate("edit", policy)).toEqual({ kind: "check_path", tool: "edit" });
  });

  it("allows the listed tools: reading, chain, web and the extra ones", () => {
    for (const name of ["read", "grep", "find", "ls", "chain_add_item", "chain_promote_item", "web_search", "tool_search", "db_query"]) {
      expect(analystToolGate(name, policy), name).toEqual({ kind: "allow" });
    }
  });

  it("blocks every other tool, also one that was never heard of, with the name in the reason", () => {
    for (const name of ["bash", "powershell", "subagent", "subagent_workflow", "subagent_resume", "contact_supervisor", "telegram_message", "mystery_tool"]) {
      const gate = analystToolGate(name, policy);
      expect(gate.kind, name).toBe("block");
      if (gate.kind === "block") expect(gate.reason).toContain(name);
    }
  });

  it("tells a forbidden tool from one that analysisExtraTools could allow", () => {
    const forbidden = analystToolGate("bash", policy);
    const other = analystToolGate("telegram_message", policy);
    if (forbidden.kind === "block") expect(forbidden.reason).toContain("never allowed");
    if (other.kind === "block") expect(other.reason).toContain("analysisExtraTools");
  });
});

describe("toolOrigin", () => {
  it("names built-ins, strips the package manager and the version, and keeps other sources as they are", () => {
    expect(toolOrigin(builtin("read"))).toBe("built-in");
    expect(toolOrigin(tool("x", "npm:pi-web-access"))).toBe("pi-web-access");
    expect(toolOrigin(tool("x", "npm:@llblab/pi-telegram@0.74.0"))).toBe("@llblab/pi-telegram");
    expect(toolOrigin(tool("x", "git:github.com/ann/ext@v2"))).toBe("github.com/ann/ext");
    expect(toolOrigin({ name: "x", source: "local", path: "/x/y.ts" })).toBe("local");
  });
});

describe("offerableTools", () => {
  it("offers the installed tools that are not allowed already, not forbidden and not from pi-subagents, by name", () => {
    expect(offerableTools(INSTALLED)).toEqual([
      { name: "db_query", origin: "pi-db" },
      { name: "telegram_message", origin: "@llblab/pi-telegram" },
    ]);
  });

  it("offers nothing when every tool is allowed or forbidden", () => {
    expect(offerableTools(INSTALLED.slice(0, 12))).toEqual([]);
  });
});

describe("toggleTool", () => {
  it("adds a name at the end, or removes it, keeping the other names (installed or not)", () => {
    expect(toggleTool(["a", "gone"], "b")).toEqual(["a", "gone", "b"]);
    expect(toggleTool(["a", "gone", "b"], "a")).toEqual(["gone", "b"]);
    expect(toggleTool([], "a")).toEqual(["a"]);
  });
});
