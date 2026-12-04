import { type Token, type Tokens, lexer } from "marked";
import { describe, expect, it } from "vitest";
import { toMarkdown } from "./export.ts";
import { ANA, BRUNO, CARLA, boardWith, by, create } from "./testing/fixtures.ts";

/** What a CommonMark parser makes of the export, ignoring blank space. */
function structure(markdown: string): string[] {
  return lexer(markdown)
    .filter((token: Token) => token.type !== "space")
    .map((token: Token) =>
      token.type === "heading"
        ? `h${String((token as Tokens.Heading).depth)}: ${(token as Tokens.Heading).text}`
        : token.type === "list"
          ? `list of ${String((token as Tokens.List).items.length)}`
          : token.type,
    );
}

describe("toMarkdown", () => {
  it("groups notes by color, most voted first, with author and votes (US-10 AC1)", () => {
    const board = boardWith(
      by(ANA, create("n1", { text: "Slow deploys", color: "pink" }), 1),
      by(BRUNO, create("n2", { text: "Pairing helped", color: "green" }), 2),
      by(CARLA, create("n3", { text: "Flaky tests", color: "pink" }), 3),
      by(ANA, { type: "vote.add", id: "n3" }),
      by(BRUNO, { type: "vote.add", id: "n3" }),
      by(CARLA, { type: "vote.add", id: "n1" }),
    );

    expect(toMarkdown(board, "Sprint 12 retro")).toBe(
      [
        "# Sprint 12 retro",
        "",
        "## Pink (2 notes)",
        "",
        "- Flaky tests\\",
        "  — Carla, 2 votes",
        "- Slow deploys\\",
        "  — Ana, 1 vote",
        "",
        "## Green (1 note)",
        "",
        "- Pairing helped\\",
        "  — Bruno, 0 votes",
        "",
      ].join("\n"),
    );
  });

  it("breaks ties by age, so the same board always exports the same text", () => {
    const board = boardWith(
      by(ANA, create("b", { text: "second" }), 2),
      by(ANA, create("a", { text: "first" }), 1),
    );

    expect(toMarkdown(board, "T").indexOf("first")).toBeLessThan(
      toMarkdown(board, "T").indexOf("second"),
    );
  });

  it("says when there are no notes", () => {
    expect(toMarkdown(boardWith(), "Empty")).toBe("# Empty\n\n_No notes._\n");
  });

  it("keeps hostile text inside its list item (US-10 AC2)", () => {
    const hostile = [
      "# Not a heading",
      "```\ncode fence",
      "<script>alert(1)</script>",
      "[link](javascript:alert(1))",
      "- not a new item\n> not a quote",
      "text\n    indented code",
      "1. numbered\n---\n=====",
      "*bold* _em_ `code` | table |",
    ];
    const board = boardWith(
      ...hostile.map((text, i) => by(ANA, create(`n${String(i)}`, { text, color: "blue" }), i + 1)),
    );
    const markdown = toMarkdown(board, "# <b>Title</b> [x](y)");

    expect(structure(markdown)).toEqual([
      "h1: \\# \\<b\\>Title\\</b\\> \\[x\\]\\(y\\)",
      "h2: Blue (8 notes)",
      "list of 8",
    ]);
    const html = lexer(markdown).filter((token: Token) => token.type === "list");
    for (const list of html as Tokens.List[]) {
      for (const listItem of list.items) {
        const inner = listItem.tokens.flatMap((token) =>
          "tokens" in token ? token.tokens : [token],
        );
        const kinds = new Set(inner.map((token) => token.type));
        for (const kind of [
          "html",
          "link",
          "code",
          "codespan",
          "strong",
          "em",
          "heading",
          "list",
        ]) {
          expect(kinds.has(kind), `${kind} in ${listItem.raw}`).toBe(false);
        }
      }
    }
  });

  it("keeps the lines of a note on separate lines", () => {
    const board = boardWith(by(ANA, create("n1", { text: "one\n\n  two\nthree" })));

    expect(toMarkdown(board, "T")).toContain("- one\\\n  two\\\n  three\\\n  — Ana, 0 votes");
  });
});
