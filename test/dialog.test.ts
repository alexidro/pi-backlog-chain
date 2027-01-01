import { describe, expect, it } from "vitest";
import {
  FOOTER_ROWS,
  MAX_VISIBLE_CHOICES,
  MIN_VISIBLE_CHOICES,
  choiceWindow,
  fitText,
  frameLayout,
  labelChoices,
  moveCursor,
  part,
  plainText,
  positionLine,
  scrollStart,
  startCursor,
  visibleChoices,
  type DialogText,
} from "../src/dialog.ts";

describe("visibleChoices", () => {
  it("shows 3 choices on a very low terminal", () => {
    for (const rows of [1, 8, 12, 15]) expect(visibleChoices(rows), `${rows} rows`).toBe(MIN_VISIBLE_CHOICES);
  });

  it("shows 6 choices on a tall terminal", () => {
    for (const rows of [24, 30, 50, 200]) expect(visibleChoices(rows), `${rows} rows`).toBe(MAX_VISIBLE_CHOICES);
  });

  it("grows with the height in between: a quarter of the rows", () => {
    expect([16, 19, 20, 23].map(visibleChoices)).toEqual([4, 4, 5, 5]);
  });
});

describe("scrollStart", () => {
  it("starts at the top while the cursor is near the start", () => {
    expect([0, 1, 2].map((cursor) => scrollStart(12, cursor, 6))).toEqual([0, 0, 0]);
  });

  it("centers the window on the cursor in the middle of the list", () => {
    expect(scrollStart(12, 5, 6)).toBe(2);
    expect(scrollStart(12, 6, 6)).toBe(3);
  });

  it("stops at the end so the last window is full", () => {
    expect([9, 10, 11].map((cursor) => scrollStart(12, cursor, 6))).toEqual([6, 6, 6]);
  });

  it("starts at 0 when the whole list is visible", () => {
    expect(scrollStart(3, 2, 3)).toBe(0);
  });

  it("follows the cursor through the whole list: it is always inside the window", () => {
    for (let cursor = 0; cursor < 40; cursor++) {
      const start = scrollStart(40, cursor, 4);
      expect(cursor).toBeGreaterThanOrEqual(start);
      expect(cursor).toBeLessThan(start + 4);
    }
  });
});

describe("choiceWindow", () => {
  it("shows a long list in a window sized to the terminal, with a position line", () => {
    expect(choiceWindow(24, 12, 3)).toEqual({ start: 0, end: 6, showPosition: true });
    expect(choiceWindow(12, 12, 3)).toEqual({ start: 2, end: 5, showPosition: true });
  });

  it("shows a short list whole, without a position line", () => {
    expect(choiceWindow(24, 4, 2)).toEqual({ start: 0, end: 4, showPosition: false });
    expect(choiceWindow(12, 3, 0)).toEqual({ start: 0, end: 3, showPosition: false });
  });

  it("applies a new height to the same cursor: a resize", () => {
    expect(choiceWindow(40, 30, 10).end - choiceWindow(40, 30, 10).start).toBe(6);
    expect(choiceWindow(10, 30, 10).end - choiceWindow(10, 30, 10).start).toBe(3);
  });
});

describe("moveCursor", () => {
  it("moves one choice with up and down and stops at the ends", () => {
    expect(moveCursor("down", 2, 10, 6)).toBe(3);
    expect(moveCursor("up", 2, 10, 6)).toBe(1);
    expect(moveCursor("up", 0, 10, 6)).toBe(0);
    expect(moveCursor("down", 9, 10, 6)).toBe(9);
  });

  it("moves a page with page up and page down and stops at the ends", () => {
    expect(moveCursor("pageDown", 1, 20, 6)).toBe(7);
    expect(moveCursor("pageUp", 9, 20, 6)).toBe(3);
    expect(moveCursor("pageUp", 2, 20, 6)).toBe(0);
    expect(moveCursor("pageDown", 17, 20, 6)).toBe(19);
  });

  it("stays at 0 in an empty list", () => {
    expect(moveCursor("down", 0, 0, 3)).toBe(0);
  });
});

describe("positionLine", () => {
  it("counts from 1", () => {
    expect(positionLine(3, 12)).toBe("(4/12)");
  });
});

describe("startCursor", () => {
  it("keeps the cursor when the same question is asked again (a tool was toggled)", () => {
    expect(startCursor(true, 7, 20)).toBe(7);
  });

  it("starts at the first choice for another question", () => {
    expect(startCursor(false, 7, 20)).toBe(0);
  });

  it("stays inside a list that got shorter", () => {
    expect(startCursor(true, 7, 5)).toBe(4);
    expect(startCursor(true, 3, 0)).toBe(0);
  });

  it("keeps the scroll window too: the window depends only on the cursor, the count and the height", () => {
    const before = choiceWindow(24, 30, 12);
    const after = choiceWindow(24, 30, startCursor(true, 12, 30));

    expect(after).toEqual(before);
  });
});

describe("frameLayout", () => {
  it("keeps the blank rows of Pi's dialogs when the whole text fits with them", () => {
    const layout = frameLayout(24, 7, 5);

    expect(layout.spacers).toBe(true);
    expect(layout.titleRows).toBe(24 - FOOTER_ROWS - 7 - 3 - 4);
  });

  it("gives up the blank rows before any text: a text that fits only without them loses no line", () => {
    const left = 24 - FOOTER_ROWS - 3 - 3;

    expect(frameLayout(24, 3, left - 4).spacers).toBe(true);
    expect(frameLayout(24, 3, left - 3)).toEqual({ spacers: false, titleRows: left });
    expect(frameLayout(24, 3, left)).toEqual({ spacers: false, titleRows: left });
  });

  it("drops the blank rows on a low terminal and gives the text what is left", () => {
    expect(frameLayout(16, 4, 3)).toEqual({ spacers: false, titleRows: 4 });
  });

  it("always leaves one row for the first line of the text", () => {
    expect(frameLayout(8, 7, 3).titleRows).toBe(1);
  });

  it("never pushes the list out: at 24 rows a list of 6 choices and its position line leave room for the text", () => {
    const layout = frameLayout(24, 6 + 1, 9);

    expect(layout.titleRows).toBeGreaterThanOrEqual(4);
  });
});

describe("fitText", () => {
  const oneRow = () => 1;
  const text: DialogText = [
    part("heading", "Topic · key"),
    part("heading", "The question"),
    part("warning", "Careful"),
    part("text", "Explanation one"),
    part("text", "Explanation two"),
    part("muted", "Example"),
    part("error", "Invalid answer: no"),
  ];

  it("keeps everything when it fits", () => {
    expect(fitText(text, oneRow, 7)).toEqual(text);
    expect(fitText(text, oneRow, 20)).toEqual(text);
  });

  it("drops secondary details first, then the explanation from its end", () => {
    expect(fitText(text, oneRow, 6).map((line) => line.text)).toEqual([
      "Topic · key",
      "The question",
      "Careful",
      "Explanation one",
      "Explanation two",
      "Invalid answer: no",
    ]);
    expect(fitText(text, oneRow, 4).map((line) => line.text)).toEqual(["Topic · key", "The question", "Careful", "Invalid answer: no"]);
  });

  it("drops the heading lines after the first before the warning, and keeps the errors", () => {
    expect(fitText(text, oneRow, 3).map((line) => line.text)).toEqual(["Topic · key", "Careful", "Invalid answer: no"]);
    expect(fitText(text, oneRow, 2).map((line) => line.text)).toEqual(["Topic · key", "Invalid answer: no"]);
    expect(fitText(text, oneRow, 1).map((line) => line.text)).toEqual(["Topic · key"]);
  });

  it("keeps the warning of the tools dialog with the first heading line when two rows are left", () => {
    const tools: DialogText = [
      part("heading", "Analysis · analysisExtraTools"),
      part("heading", "Extra tools for the analysis sessions"),
      part("warning", "A tool turned on can do whatever it does, also change files."),
      part("text", "Analysis sessions read code and write specs only. [x] is on, [ ] is off."),
      part("text", "Pick a tool to switch it. Shells and agent tools are never offered."),
    ];

    expect(fitText(tools, oneRow, 2).map((line) => line.text)).toEqual([tools[0]?.text, tools[2]?.text]);
    expect(fitText(tools, oneRow, 1).map((line) => line.text)).toEqual([tools[0]?.text]);
  });

  it("keeps the first line even with no room", () => {
    expect(fitText(text.slice(0, 3), oneRow, 0).map((line) => line.text)).toEqual(["Topic · key"]);
  });

  it("drops a whole part, never half of it, counting the rows each part takes", () => {
    const long: DialogText = [part("heading", "Title"), part("text", "a long explanation that wraps on two rows"), part("text", "short")];
    const rowsOf = (entry: { text: string }) => (entry.text.length > 10 ? 2 : 1);

    expect(fitText(long, rowsOf, 4)).toEqual(long);
    expect(fitText(long, rowsOf, 3).map((entry) => entry.text)).toEqual(["Title", "a long explanation that wraps on two rows"]);
    expect(fitText(long, rowsOf, 2).map((entry) => entry.text)).toEqual(["Title"]);
  });

  it("keeps the order of the lines it keeps", () => {
    const kept = fitText(text, oneRow, 5).map((line) => line.text);

    expect(kept).toEqual(["Topic · key", "The question", "Careful", "Explanation one", "Invalid answer: no"]);
  });
});

describe("dialog text", () => {
  it("reads as plain lines for the dialogs without the terminal UI", () => {
    expect(plainText([part("heading", "Title"), part("text", "Body"), part("warning", "Careful")])).toBe("Title\nBody\nCareful");
  });

  it("makes a choice of each label", () => {
    expect(labelChoices(["a", "b"])).toEqual([{ label: "a" }, { label: "b" }]);
  });
});
