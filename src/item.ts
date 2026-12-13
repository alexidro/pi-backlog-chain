import { parse as parseYaml } from "yaml";

export const SIZES = ["S", "M", "L"] as const;
export type Size = (typeof SIZES)[number];

export const MODES = ["direct", "pipeline", "heavy"] as const;
export type Mode = (typeof MODES)[number];

/** Item metadata from the spec frontmatter, with defaults applied. */
export interface Item {
  readonly id: string;
  readonly size: Size;
  readonly area: string;
  readonly mode: Mode;
  /** 1 is the most urgent. */
  readonly priority: number;
  readonly deps: readonly string[];
  readonly manualCheck: boolean;
}

export type ItemResult =
  | { readonly ok: true; readonly item: Item }
  | { readonly ok: false; readonly id: string; readonly errors: readonly string[] };

export const ITEM_DEFAULTS = {
  size: "M",
  area: "general",
  mode: "pipeline",
  priority: 3,
  deps: [],
  manualCheck: false,
} as const satisfies Omit<Item, "id">;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const KNOWN_KEYS = new Set(["id", "size", "area", "mode", "priority", "deps", "manual_check"]);

export const isValidId = (value: unknown): value is string =>
  typeof value === "string" && ID_PATTERN.test(value);

/** Splits a spec file into its YAML frontmatter and body. A file without frontmatter has empty metadata. */
export function splitFrontmatter(text: string): { readonly data: unknown; readonly body: string } {
  const match = FRONTMATTER.exec(text);
  if (!match) return { data: {}, body: text };
  return { data: parseYaml(match[1] ?? "") ?? {}, body: text.slice(match[0].length) };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function fieldErrors(data: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const has = (key: string) => data[key] !== undefined;

  for (const key of Object.keys(data)) {
    if (!KNOWN_KEYS.has(key)) errors.push(`${key} is not a known field`);
  }
  if (has("size") && !(SIZES as readonly unknown[]).includes(data.size)) {
    errors.push(`size must be one of ${SIZES.join(", ")}`);
  }
  if (has("mode") && !(MODES as readonly unknown[]).includes(data.mode)) {
    errors.push(`mode must be one of ${MODES.join(", ")}`);
  }
  if (has("area") && !(typeof data.area === "string" && data.area.trim() !== "")) {
    errors.push("area must be a non-empty string");
  }
  if (has("priority") && !(Number.isInteger(data.priority) && (data.priority as number) > 0)) {
    errors.push("priority must be a positive integer");
  }
  if (has("deps") && !(Array.isArray(data.deps) && data.deps.every(isValidId))) {
    errors.push("deps must be a list of item ids");
  }
  if (has("manual_check") && typeof data.manual_check !== "boolean") {
    errors.push("manual_check must be a boolean");
  }
  return errors;
}

/**
 * Builds an item from a spec file. The id comes from the file name (`<ID>.md`);
 * a frontmatter `id`, when present, must match it. Missing fields take the defaults.
 */
export function parseItem(fileId: string, text: string): ItemResult {
  if (!isValidId(fileId)) return { ok: false, id: fileId, errors: [`${fileId} is not a valid item id`] };

  let data: unknown;
  try {
    data = splitFrontmatter(text).data;
  } catch (error) {
    return { ok: false, id: fileId, errors: [`invalid frontmatter: ${(error as Error).message}`] };
  }
  if (!isRecord(data)) return { ok: false, id: fileId, errors: ["frontmatter must be a mapping"] };

  const errors = fieldErrors(data);
  if (data.id !== undefined && data.id !== fileId) errors.push(`id ${String(data.id)} does not match file name ${fileId}`);
  const deps: readonly string[] = (data.deps as string[] | undefined) ?? ITEM_DEFAULTS.deps;
  if (deps.includes(fileId)) errors.push("an item cannot depend on itself");
  if (errors.length > 0) return { ok: false, id: fileId, errors };

  return {
    ok: true,
    item: {
      id: fileId,
      size: (data.size as Size | undefined) ?? ITEM_DEFAULTS.size,
      area: (data.area as string | undefined) ?? ITEM_DEFAULTS.area,
      mode: (data.mode as Mode | undefined) ?? ITEM_DEFAULTS.mode,
      priority: (data.priority as number | undefined) ?? ITEM_DEFAULTS.priority,
      deps: [...new Set(deps)],
      manualCheck: (data.manual_check as boolean | undefined) ?? ITEM_DEFAULTS.manualCheck,
    },
  };
}
