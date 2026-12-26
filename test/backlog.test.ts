import { describe, expect, it } from "vitest";
import { renderBacklog } from "../src/backlog.ts";
import type { Item } from "../src/item.ts";
import { EMPTY_STATE, setItemState, type ChainState } from "../src/state.ts";
import { computeStatuses, type InvalidItem } from "../src/status.ts";
import { item, stateWith } from "./helpers.ts";

const NOW = "2026-12-11T20:00:00.000Z";

const render = (items: Item[], state: ChainState = EMPTY_STATE, invalid: InvalidItem[] = [], paths = {}) =>
  renderBacklog({
    items,
    invalid,
    statuses: computeStatuses(items, invalid, state, NOW),
    backlogPath: "backlog.md",
    specsDir: "docs/specs",
    ...paths,
  });

describe("renderBacklog", () => {
  it("renders an empty backlog", () => {
    const text = render([]);

    expect(text).toContain("Do not edit");
    expect(text).toContain("**Next:** —");
    expect(text).toContain("Open items: 0 · Closed items: 0");
    expect(text.match(/Nothing\./g)).toHaveLength(2);
  });

  it("lists open items by priority with links, and counts closed ones", () => {
    const items = [
      item("B", { priority: 2, area: "auth", deps: ["C"] }),
      item("A", { priority: 1, size: "S", mode: "direct" }),
      item("C"),
    ];
    const text = render(items, stateWith({ C: "done" }));

    expect(text).toContain("Open items: 2 · Closed items: 1");
    expect(text).toContain("| [A](docs/specs/A.md) | ready | 1 | S | general | direct | — |  |");
    expect(text).toContain("| [B](docs/specs/B.md) | ready | 2 | M | auth | pipeline | C |  |");
    expect(text.indexOf("[A]")).toBeLessThan(text.indexOf("[B]"));
    expect(text).not.toContain("[C]");
  });

  it("shows in-progress items on the Next line", () => {
    expect(render([item("A"), item("B")], stateWith({ A: "in_progress", B: "in_progress" }))).toContain("**Next:** A, B");
  });

  it("lists items that need the operator with their reason, including invalid specs", () => {
    const items = [item("A"), item("B", { deps: ["A"] })];
    const text = render(items, stateWith({ A: "blocked_decision" }, "Which | provider?"), [{ id: "Z", errors: ["bad size"] }]);

    expect(text).toContain("| [A](docs/specs/A.md) | awaiting decision | Which \\| provider? |");
    expect(text).toContain("| [Z](docs/specs/Z.md) | invalid spec | bad size |");
    expect(text).toContain("| [B](docs/specs/B.md) | parked | 3 | M | general | pipeline | A | blocked by A (blocked_decision) |");
  });

  it("links specs relative to the backlog location", () => {
    const text = render([item("A")], EMPTY_STATE, [], { backlogPath: "docs/backlog.md", specsDir: "docs/specs" });
    expect(text).toContain("[A](specs/A.md)");
  });

  it("lists a failed item waiting for its retry as an open item, not under the operator's", () => {
    const state = setItemState(EMPTY_STATE, "A", {
      status: "failed",
      reason: "tests failed",
      attempts: 1,
      updatedAt: NOW,
      retryAt: "2026-12-11T20:05:00.000Z",
    });
    const text = render([item("A")], state);

    expect(text).toContain("## Needs the operator\n\nNothing.");
    expect(text).toContain(
      "| [A](docs/specs/A.md) | retry pending | 3 | M | general | pipeline | — | retry after 2026-12-11 20:05 UTC (attempt 1 failed: tests failed) |",
    );
  });
});
