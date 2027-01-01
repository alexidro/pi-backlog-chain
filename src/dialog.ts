/**
 * What the chain dialogs are made of, apart from drawing them: text with a role, the number of visible choices for a
 * terminal height, the scroll window, the cursor keys and what to drop when the screen is short. Drawing is in
 * `extensions/chain/dialog-ui.ts`, which maps each role to a color of the active theme.
 */

/** What a piece of dialog text is for; the theme gives each role its color. */
export type TextRole = "heading" | "text" | "muted" | "dim" | "success" | "warning" | "error";

export interface TextPart {
  readonly role: TextRole;
  readonly text: string;
}

/** The text of a dialog, one part per line; a part that does not fit the width is wrapped. */
export type DialogText = readonly TextPart[];

/**
 * One choice of a list. `label` is the answer: what the plain dialogs show and what the questions match. `segments`,
 * when present, draw the label in roles and always read as the label once joined.
 */
export interface DialogChoice {
  readonly label: string;
  readonly segments?: readonly TextPart[];
}

export const part = (role: TextRole, text: string): TextPart => ({ role, text });

/** The text as a plain dialog shows it (RPC mode): the parts joined by line breaks. */
export const plainText = (text: DialogText): string => text.map((entry) => entry.text).join("\n");

export const labelChoices = (labels: readonly string[]): DialogChoice[] => labels.map((label) => ({ label }));

const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));

export const MIN_VISIBLE_CHOICES = 3;
export const MAX_VISIBLE_CHOICES = 6;

/** How many choices a terminal of `rows` rows shows at most: a quarter of its height, from 3 to 6. */
export const visibleChoices = (rows: number): number =>
  clamp(Math.floor(rows / 4), MIN_VISIBLE_CHOICES, MAX_VISIBLE_CHOICES);

/**
 * Rows Pi keeps next to an inline dialog: its footer (two lines, three with an extension's status) and at least two
 * rows of the conversation. A dialog taller than the terminal minus these loses its last lines.
 */
export const FOOTER_ROWS = 5;
/** Rows of the frame without spacing: the two borders and the key hints. */
const COMPACT_FRAME_ROWS = 3;
/** Blank rows of Pi's own frame: below the top border, around the text, above the bottom border. */
const SPACER_ROWS = 4;

export interface FrameLayout {
  /** Blank rows as in Pi's own dialogs; kept only when the whole text fits with them. */
  readonly spacers: boolean;
  /** Rows left for the text above the list: at least 1, the first line of the heading. */
  readonly titleRows: number;
}

/**
 * The frame around a list of `listRows` rows (the list and its position line, or a text input) on `rows` rows, for a
 * text that takes `textRows` rows. Blank rows are given up before any text is dropped.
 */
export function frameLayout(rows: number, listRows: number, textRows: number): FrameLayout {
  const left = rows - FOOTER_ROWS - COMPACT_FRAME_ROWS - listRows;
  const spacers = left - SPACER_ROWS >= textRows;
  return { spacers, titleRows: Math.max(1, spacers ? left - SPACER_ROWS : left) };
}

/** First visible choice: the window is centered on the cursor and stops at both ends of the list. */
export const scrollStart = (count: number, cursor: number, visible: number): number =>
  Math.max(0, Math.min(cursor - Math.floor(visible / 2), count - visible));

export interface ChoiceWindow {
  /** First visible choice. */
  readonly start: number;
  /** One past the last visible choice. */
  readonly end: number;
  /** A line `(4/12)` under the list, because not every choice is visible. */
  readonly showPosition: boolean;
}

/** The choices shown for a cursor on a terminal of `rows` rows. */
export function choiceWindow(rows: number, count: number, cursor: number): ChoiceWindow {
  const visible = Math.min(count, visibleChoices(rows));
  const start = scrollStart(count, cursor, visible);
  return { start, end: start + visible, showPosition: count > visible };
}

export type CursorKey = "up" | "down" | "pageUp" | "pageDown";

/** The cursor after a key: one choice or one page at a time, stopping at the ends of the list as Pi's selectors do. */
export function moveCursor(key: CursorKey, cursor: number, count: number, visible: number): number {
  if (count <= 0) return 0;
  const step = key === "up" || key === "down" ? 1 : Math.max(1, visible);
  const delta = key === "up" || key === "pageUp" ? -step : step;
  return clamp(cursor + delta, 0, count - 1);
}

/** The position line under a list that is not fully visible. */
export const positionLine = (cursor: number, count: number): string => `(${cursor + 1}/${count})`;

/**
 * Where the cursor starts when a question is asked again: the same place when it is the same question (a tool was
 * turned on or off, or the answer was refused), the first choice for another one.
 */
export const startCursor = (sameQuestion: boolean, cursor: number, count: number): number =>
  sameQuestion ? clamp(cursor, 0, Math.max(0, count - 1)) : 0;

/** How much a part is worth keeping on a short screen; the higher the rank, the sooner it goes. */
const DROP_RANK: Record<TextRole, number> = { error: 0, warning: 1, heading: 2, text: 3, success: 3, dim: 4, muted: 4 };

/**
 * The parts that fit `room` screen rows, given how many rows each part takes (`rowsOf`, which depends on the width).
 * Whole parts go, never half a sentence: from the end, secondary details first, then plain explanation, then the
 * heading lines after the first, then warnings; errors last. The first part (the heading) always stays.
 */
export function fitText(text: DialogText, rowsOf: (entry: TextPart) => number, room: number): DialogText {
  const keep = text.map(() => true);
  let rows = text.reduce((sum, entry) => sum + rowsOf(entry), 0);
  const ranks = [...new Set(text.map((entry) => DROP_RANK[entry.role]))].sort((a, b) => b - a);
  for (const rank of ranks) {
    for (let index = text.length - 1; index > 0 && rows > room; index--) {
      const entry = text[index];
      if (entry && keep[index] && DROP_RANK[entry.role] === rank) {
        keep[index] = false;
        rows -= rowsOf(entry);
      }
    }
  }
  return text.filter((_entry, index) => keep[index]);
}
