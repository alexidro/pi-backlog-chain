import { describe, expect, it } from "vitest";
import { ITEM_DEFAULTS, parseItem, splitFrontmatter } from "../src/item.ts";

const spec = (frontmatter: string, body = "# Title\n\nBody.\n") => `---\n${frontmatter}\n---\n${body}`;

describe("splitFrontmatter", () => {
  it("separates frontmatter and body", () => {
    expect(splitFrontmatter(spec("size: S"))).toEqual({ data: { size: "S" }, body: "# Title\n\nBody.\n" });
  });

  it("treats a file without frontmatter as empty metadata", () => {
    expect(splitFrontmatter("# Only body\n")).toEqual({ data: {}, body: "# Only body\n" });
  });

  it("treats an empty frontmatter block as empty metadata", () => {
    expect(splitFrontmatter("---\n\n---\nBody")).toEqual({ data: {}, body: "Body" });
  });

  it("handles CRLF line endings", () => {
    expect(splitFrontmatter("---\r\nsize: L\r\n---\r\nBody")).toEqual({ data: { size: "L" }, body: "Body" });
  });
});

describe("parseItem", () => {
  it("reads every field", () => {
    const text = spec(
      "id: AUTH-012\nsize: L\narea: auth-api\nmode: heavy\npriority: 1\ndeps: [AUTH-010, AUTH-011]\nmanual_check: true",
    );

    expect(parseItem("AUTH-012", text)).toEqual({
      ok: true,
      item: {
        id: "AUTH-012",
        size: "L",
        area: "auth-api",
        mode: "heavy",
        priority: 1,
        deps: ["AUTH-010", "AUTH-011"],
        manualCheck: true,
      },
    });
  });

  it("applies the defaults to missing fields, including a spec without frontmatter", () => {
    expect(parseItem("DOC-1", "# Just a spec\n")).toEqual({ ok: true, item: { id: "DOC-1", ...ITEM_DEFAULTS } });
  });

  it("removes duplicate dependencies", () => {
    const result = parseItem("A", spec("deps: [B, B, C]"));
    expect(result.ok && result.item.deps).toEqual(["B", "C"]);
  });

  it("reports every invalid field", () => {
    const text = spec("size: XL\nmode: fast\narea: ''\npriority: 0\ndeps: B\nmanual_check: 'no'\nowner: me");

    expect(parseItem("A", text)).toEqual({
      ok: false,
      id: "A",
      errors: [
        "owner is not a known field",
        "size must be one of S, M, L",
        "mode must be one of direct, pipeline, heavy",
        "area must be a non-empty string",
        "priority must be a positive integer",
        "deps must be a list of item ids",
        "manual_check must be a boolean",
      ],
    });
  });

  it("rejects an id that does not match the file name", () => {
    expect(parseItem("A", spec("id: B"))).toEqual({ ok: false, id: "A", errors: ["id B does not match file name A"] });
  });

  it("rejects a self dependency", () => {
    expect(parseItem("A", spec("deps: [A]"))).toEqual({ ok: false, id: "A", errors: ["an item cannot depend on itself"] });
  });

  it("rejects an invalid file id", () => {
    expect(parseItem("../evil", "")).toEqual({ ok: false, id: "../evil", errors: ["../evil is not a valid item id"] });
  });

  it("reports malformed YAML instead of throwing", () => {
    const result = parseItem("A", spec("deps: [B"));
    expect(result.ok).toBe(false);
    expect(!result.ok && result.errors[0]).toMatch(/^invalid frontmatter: /);
  });

  it("rejects a frontmatter that is not a mapping", () => {
    expect(parseItem("A", spec("- a\n- b"))).toEqual({ ok: false, id: "A", errors: ["frontmatter must be a mapping"] });
  });
});
