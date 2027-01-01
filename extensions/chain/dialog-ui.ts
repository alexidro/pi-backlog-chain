import { DynamicBorder, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Input,
  truncateToWidth,
  wrapTextWithAnsi,
  type Component,
  type Focusable,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";
import {
  choiceWindow,
  fitText,
  frameLayout,
  labelChoices,
  moveCursor,
  plainText,
  positionLine,
  visibleChoices,
  type CursorKey,
  type DialogChoice,
  type DialogText,
  type TextPart,
  type TextRole,
} from "../../src/dialog.ts";

/**
 * The dialogs of the setup and the config command, drawn as Pi draws its own (borders, margin, key hints) with the
 * colors of the active theme. The logic (visible rows, scroll window, cursor, what to drop on a short screen) is in
 * `src/dialog.ts`. Outside the terminal UI (RPC mode) they fall back to `ctx.ui.select` and `ctx.ui.input`.
 */

type DialogContext = Pick<ExtensionContext, "mode" | "ui">;

/** The answer to a list of choices: the label chosen and where the cursor was. */
export interface ChoiceAnswer {
  readonly label: string;
  readonly cursor: number;
}

const MARGIN = 1;
const BLANK = "";
const CONTINUATION_INDENT = "  ";
const SELECTED_MARKER = "→ ";
const UNSELECTED_MARKER = "  ";

function paint(theme: Theme, role: TextRole, text: string): string {
  return role === "heading" ? theme.fg("accent", theme.bold(text)) : theme.fg(role, text);
}

/** The key names of a binding as Pi writes them in its hints, such as `enter` or `escape/ctrl+c`. */
const keyNames = (keybindings: KeybindingsManager, id: "tui.select.confirm" | "tui.select.cancel"): string =>
  keybindings.getKeys(id).join("/");

const hint = (theme: Theme, keys: string, description: string): string => theme.fg("dim", keys) + theme.fg("muted", ` ${description}`);

const indent = (line: string): string => `${" ".repeat(MARGIN)}${line}`;

/** The text wrapped to `width`, one entry per screen line, each with the role of its part. */
function wrapText(text: DialogText, width: number): TextPart[] {
  return text.flatMap((entry) => wrapTextWithAnsi(entry.text, Math.max(1, width)).map((line) => ({ role: entry.role, text: line })));
}

function frame(theme: Theme, width: number, rows: number, title: DialogText, body: readonly string[], hints: string): string[] {
  const border = new DynamicBorder((line) => theme.fg("border", line));
  const room = width - 2 * MARGIN;
  const rowsOf = (entry: TextPart): number => wrapTextWithAnsi(entry.text, Math.max(1, room)).length;
  const layout = frameLayout(rows, body.length, title.reduce((sum, entry) => sum + rowsOf(entry), 0));
  const kept = fitText(title, rowsOf, layout.titleRows);
  const text = wrapText(kept, room)
    .slice(0, layout.titleRows)
    .map((line) => indent(paint(theme, line.role, line.text)));
  const spacer = layout.spacers ? [BLANK] : [];
  const lines = [
    ...border.render(width),
    ...spacer,
    ...text,
    ...spacer,
    ...body,
    ...spacer,
    indent(hints),
    ...spacer,
    ...border.render(width),
  ];
  return lines.map((line) => truncateToWidth(line, width));
}

/** A list of choices with a scroll window sized to the terminal height and a cursor. */
class ChoiceDialog implements Component {
  /** Without this, Pi keeps Page Up and Page Down to scroll the transcript instead of giving them to the list. */
  readonly capturesViewportInput = true;
  private cursor: number;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
    private readonly title: DialogText,
    private readonly choices: readonly DialogChoice[],
    startAt: number,
    private readonly done: (answer: ChoiceAnswer | undefined) => void,
  ) {
    this.cursor = startAt;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const rows = this.tui.terminal.rows;
    const window = choiceWindow(rows, this.choices.length, this.cursor);
    const list = this.choices.slice(window.start, window.end).flatMap((choice, offset) => this.rowLines(choice, window.start + offset, width));
    if (window.showPosition) list.push(indent(this.theme.fg("muted", `  ${positionLine(this.cursor, this.choices.length)}`)));
    const hints = [
      hint(this.theme, "↑↓", "navigate"),
      hint(this.theme, keyNames(this.keybindings, "tui.select.confirm"), "select"),
      hint(this.theme, keyNames(this.keybindings, "tui.select.cancel"), "cancel"),
    ].join("  ");
    return frame(this.theme, width, rows, this.title, list, hints);
  }

  /**
   * The screen lines of one choice. A label is wrapped to the width, the continuation lines indented under it; a choice
   * drawn in segments (a tool and its mark) keeps to one line, cut to the width.
   */
  private rowLines(choice: DialogChoice, index: number, width: number): string[] {
    const selected = index === this.cursor;
    const room = Math.max(1, width - 2 * MARGIN - SELECTED_MARKER.length);
    const marker = selected ? this.theme.fg("accent", SELECTED_MARKER) : UNSELECTED_MARKER;
    const lines =
      choice.segments && !selected
        ? [truncateToWidth(choice.segments.map((segment) => paint(this.theme, segment.role, segment.text)).join(""), room)]
        : wrapTextWithAnsi(choice.label, room).map((line) => (selected ? this.theme.fg("accent", line) : this.theme.fg("text", line)));
    return lines.map((line, position) => indent(`${position === 0 ? marker : CONTINUATION_INDENT}${line}`));
  }

  handleInput(data: string): void {
    const key = this.cursorKey(data);
    if (key) {
      const visible = Math.min(this.choices.length, visibleChoices(this.tui.terminal.rows));
      this.cursor = moveCursor(key, this.cursor, this.choices.length, visible);
      this.tui.requestRender();
    } else if (this.keybindings.matches(data, "tui.select.confirm")) {
      const choice = this.choices[this.cursor];
      if (choice) this.done({ label: choice.label, cursor: this.cursor });
    } else if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.done(undefined);
    }
  }

  private cursorKey(data: string): CursorKey | undefined {
    const keys = ["up", "down", "pageUp", "pageDown"] as const;
    return keys.find((key) => this.keybindings.matches(data, `tui.select.${key}`));
  }
}

/** A text input under the title; Enter gives the typed text (empty when nothing was typed), Escape nothing. */
class InputDialog implements Component, Focusable {
  private readonly input = new Input();
  private focusedState = false;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly keybindings: KeybindingsManager,
    private readonly title: DialogText,
    private readonly done: (answer: string | undefined) => void,
  ) {}

  get focused(): boolean {
    return this.focusedState;
  }

  set focused(value: boolean) {
    this.focusedState = value;
    this.input.focused = value;
  }

  invalidate(): void {
    this.input.invalidate();
  }

  render(width: number): string[] {
    const body = this.input.render(width - 2 * MARGIN).map(indent);
    const hints = [
      hint(this.theme, keyNames(this.keybindings, "tui.select.confirm"), "submit"),
      hint(this.theme, keyNames(this.keybindings, "tui.select.cancel"), "cancel"),
    ].join("  ");
    return frame(this.theme, width, this.tui.terminal.rows, this.title, body, hints);
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.confirm")) this.done(this.input.getValue());
    else if (this.keybindings.matches(data, "tui.select.cancel")) this.done(undefined);
    else {
      this.input.handleInput(data);
      this.tui.requestRender();
    }
  }
}

const blockedOn = (title: DialogText) => ({ kind: "question" as const, message: title[0]?.text ?? "" });

/**
 * Asks to pick one of `choices`, starting at `startAt`; undefined when the operator cancels. In the terminal UI this
 * is the scrolling list; in RPC mode, Pi's plain select with the same title and labels (`ctx.ui.custom` answers
 * nothing there, which would read as Escape).
 */
export async function askChoice(
  ctx: DialogContext,
  title: DialogText,
  choices: readonly DialogChoice[],
  startAt = 0,
): Promise<ChoiceAnswer | undefined> {
  if (ctx.mode !== "tui") {
    const label = await ctx.ui.select(plainText(title), choices.map((choice) => choice.label));
    if (label === undefined) return undefined;
    // A value outside the list still reaches the caller, as with the plain select before: the questionnaire asks again.
    return { label, cursor: Math.max(0, choices.findIndex((choice) => choice.label === label)) };
  }
  return ctx.ui.custom<ChoiceAnswer | undefined>(
    (tui, theme, keybindings, done) => new ChoiceDialog(tui, theme, keybindings, title, choices, startAt, done),
    { blocked: blockedOn(title) },
  );
}

/** Asks to pick one of `labels`; the label chosen, or undefined on Escape. */
export async function askLabel(ctx: DialogContext, title: DialogText, labels: readonly string[]): Promise<string | undefined> {
  return (await askChoice(ctx, title, labelChoices(labels)))?.label;
}

/** Asks for a text; "" when Enter is pressed with nothing typed, undefined on Escape. */
export async function askText(ctx: DialogContext, title: DialogText): Promise<string | undefined> {
  if (ctx.mode !== "tui") return ctx.ui.input(plainText(title));
  return ctx.ui.custom<string | undefined>(
    (tui, theme, keybindings, done) => new InputDialog(tui, theme, keybindings, title, done),
    { blocked: blockedOn(title) },
  );
}
