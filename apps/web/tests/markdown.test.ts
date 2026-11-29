import { describe, expect, test } from "bun:test";
import {
  applyMarkdownCommand,
  changedRange,
  continueList,
  type MarkdownCommand,
} from "../src/lib/markdown-commands.ts";
import { safeHref } from "../src/lib/safe-href.ts";

/** 以 «» 標記選取範圍，例如 "a«bc»d"；‸ 表示游標。 */
function run(input: string, command: MarkdownCommand): string {
  return mark(applyMarkdownCommand(parse(input), command));
}

function parse(input: string) {
  if (input.includes("‸")) {
    const at = input.indexOf("‸");
    return { value: input.replace("‸", ""), start: at, end: at };
  }
  const start = input.indexOf("«");
  const end = input.indexOf("»") - 1;
  return { value: input.replace("«", "").replace("»", ""), start, end };
}

function mark({ value, start, end }: { value: string; start: number; end: number }): string {
  if (start === end) return `${value.slice(0, start)}‸${value.slice(start)}`;
  return `${value.slice(0, start)}«${value.slice(start, end)}»${value.slice(end)}`;
}

describe("Markdown 連結淨化", () => {
  test.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "\u0001javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "//evil.test/x",
    "/\\evil.test",
    "",
  ])("拒絕不安全的連結 %j", (href) => {
    expect(safeHref(href)).toBeNull();
  });

  test.each(["https://a.test/x?y=1", "http://a.test", "mailto:a@b.test", "#section", "./docs/a.md", "/docs"])(
    "允許安全的連結 %j",
    (href) => {
      expect(safeHref(href)).toBe(href);
    },
  );
});

describe("Markdown 格式指令", () => {
  test.each<[MarkdownCommand, string, string]>([
    ["bold", "前«字»後", "前**«字»**後"],
    ["bold", "前**«字»**後", "前«字»後"],
    ["bold", "‸", "**«粗體文字»**"],
    ["italic", "**«字»**", "***«字»***"],
    ["italic", "***«字»***", "**«字»**"],
    ["italic", "*«字»*", "«字»"],
    ["code", "«x»", "`«x»`"],
    ["heading", "標題‸", "# 標題‸"],
    ["heading", "# 標題‸", "## 標題‸"],
    ["heading", "### 標題‸", "標題‸"],
    ["bulletList", "«a\nb»", "«- a\n- b»"],
    ["bulletList", "«- a\n- b»", "«a\nb»"],
    ["orderedList", "«a\n\nb»", "«1. a\n\n2. b»"],
    ["orderedList", "«- a\n- b»", "«1. a\n2. b»"],
    ["taskList", "  «- a»", "«  - [ ] a»"],
    ["taskList", "«- [x] a»", "«a»"],
    ["bulletList", "«- [ ] a»", "«- a»"],
    ["quote", "«a\nb»", "«> a\n> b»"],
    ["quote", "«> a\n> b»", "«a\nb»"],
    ["bulletList", "«a\n»b", "«- a»\nb"],
    ["codeBlock", "«a»", "```\n«a»\n```"],
    ["codeBlock", "«```\na\n```»", "````\n«```\na\n```»\n````"],
    ["link", "«文件»", "[文件](«https://»)"],
    ["link", "«https://a.test»", "[«連結文字»](https://a.test)"],
    ["link", "‸", "[連結文字](«https://»)"],
  ])("%s：%j 變成 %j", (command, input, expected) => {
    expect(run(input, command)).toBe(expected);
  });

  test.each<[string, string | null]>([
    ["- a‸", "- a\n- ‸"],
    ["  * a‸", "  * a\n  * ‸"],
    ["- [x] a‸", "- [x] a\n- [ ] ‸"],
    ["9. a‸", "9. a\n10. ‸"],
    ["> a‸", "> a\n> ‸"],
    ["- a\n- ‸", "- a\n‸"],
    ["一般文字‸", null],
    ["‸- a", null],
    ["```\n- a‸\n```", null],
    ["```\nx\n```\n- a‸", "```\nx\n```\n- a\n- ‸"],
  ])("Enter 延續清單：%j", (input, expected) => {
    const result = continueList(parse(input));
    expect(result === null ? null : mark(result)).toBe(expected);
  });

  test.each([
    ["abc", "a**b**c"],
    ["aaa", "aa"],
    ["", "x"],
    ["相同", "相同"],
    ["- a\n- b", "a\nb"],
  ])("changedRange 套回 %j 可得到 %j", (before, after) => {
    const { from, to, text } = changedRange(before, after);
    expect(before.slice(0, from) + text + before.slice(to)).toBe(after);
  });
});
