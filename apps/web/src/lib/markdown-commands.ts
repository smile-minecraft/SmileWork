export interface TextState {
  value: string;
  start: number;
  end: number;
}

export type MarkdownCommand =
  | "heading"
  | "bold"
  | "italic"
  | "code"
  | "codeBlock"
  | "bulletList"
  | "orderedList"
  | "taskList"
  | "quote"
  | "link";

type LineCommand = "bulletList" | "orderedList" | "taskList" | "quote";

const LIST_PREFIX = /^(\s*)(?:[-*+] \[[ xX]\] |[-*+] |\d+[.)] )/;

const LINE_PATTERNS: Record<LineCommand, RegExp> = {
  bulletList: /^\s*[-*+] (?!\[[ xX]\] )/,
  orderedList: /^\s*\d+[.)] /,
  taskList: /^\s*[-*+] \[[ xX]\] /,
  quote: /^\s*> ?/,
};

function lineRange({ value, start, end }: TextState): { from: number; to: number } {
  const from = value.lastIndexOf("\n", start - 1) + 1;
  // 選取剛好停在下一行開頭時，不把那一行算進來。
  const effectiveEnd = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const nextBreak = value.indexOf("\n", effectiveEnd);
  return { from, to: nextBreak === -1 ? value.length : nextBreak };
}

function splice(state: TextState, from: number, to: number, text: string): string {
  return state.value.slice(0, from) + text + state.value.slice(to);
}

function wrapInline(state: TextState, marker: string, placeholder: string): TextState {
  const { value, start, end } = state;
  const size = marker.length;
  const selected = value.slice(start, end);

  const char = marker[0]!;
  const runBefore = value.slice(0, start).match(new RegExp(`\\${char}*$`))![0].length;
  const runAfter = value.slice(end).match(new RegExp(`^\\${char}*`))![0].length;
  // 斜體的 * 不能把粗體的 ** 拆掉：連續記號數必須包含這個記號才算已套用。
  const applied = (run: number) => (size === 1 ? run % 2 === 1 : run >= size);
  if (start !== end && applied(runBefore) && applied(runAfter)) {
    return {
      value: value.slice(0, start - size) + selected + value.slice(end + size),
      start: start - size,
      end: end - size,
    };
  }

  const text = selected || placeholder;
  return {
    value: splice(state, start, end, marker + text + marker),
    start: start + size,
    end: start + size + text.length,
  };
}

function mapLines(
  state: TextState,
  transform: (line: string, index: number) => string,
): TextState {
  const { from, to } = lineRange(state);
  const lines = state.value.slice(from, to).split("\n");
  let index = 0;
  const next = lines
    .map((line) => (lines.length > 1 && line.trim() === "" ? line : transform(line, index++)))
    .join("\n");
  const value = splice(state, from, to, next);
  if (state.start === state.end) {
    const caret = Math.max(from, state.start + next.length - (to - from));
    return { value, start: caret, end: caret };
  }
  return { value, start: from, end: from + next.length };
}

function toggleLines(state: TextState, command: LineCommand): TextState {
  const { from, to } = lineRange(state);
  const lines = state.value.slice(from, to).split("\n");
  const pattern = LINE_PATTERNS[command];
  const filled = lines.filter((line) => line.trim() !== "");
  const allApplied = filled.length > 0 && filled.every((line) => pattern.test(line));

  return mapLines(state, (line, index) => {
    const indent = line.match(/^\s*/)![0];
    if (allApplied) return indent + line.replace(pattern, "");
    if (command === "quote") return `> ${line}`;
    const body = line.replace(LIST_PREFIX, "").replace(/^\s+/, "");
    const prefix =
      command === "bulletList" ? "- " : command === "taskList" ? "- [ ] " : `${index + 1}. `;
    return indent + prefix + body;
  });
}

function cycleHeading(state: TextState): TextState {
  return mapLines(state, (line) => {
    const match = line.match(/^(#{1,6}) /);
    if (!match) return `# ${line}`;
    const body = line.slice(match[0].length);
    const level = match[1]!.length;
    return level >= 3 ? body : `${"#".repeat(level + 1)} ${body}`;
  });
}

function wrapCodeBlock(state: TextState): TextState {
  const { from, to } = lineRange(state);
  const body = state.value.slice(from, to);
  const longestFence = Math.max(2, ...(body.match(/`{3,}/g) ?? []).map((f) => f.length));
  const fence = "`".repeat(longestFence + 1);
  const value = splice(state, from, to, `${fence}\n${body}\n${fence}`);
  const start = from + fence.length + 1;
  return { value, start, end: start + body.length };
}

function insertLink(state: TextState): TextState {
  const { start, end } = state;
  const selected = state.value.slice(start, end);
  if (/^(https?:\/\/|mailto:)\S+$/i.test(selected)) {
    const text = "連結文字";
    return {
      value: splice(state, start, end, `[${text}](${selected})`),
      start: start + 1,
      end: start + 1 + text.length,
    };
  }
  const text = selected || "連結文字";
  const url = "https://";
  const urlStart = start + text.length + 3;
  return {
    value: splice(state, start, end, `[${text}](${url})`),
    start: urlStart,
    end: urlStart + url.length,
  };
}

export function applyMarkdownCommand(state: TextState, command: MarkdownCommand): TextState {
  switch (command) {
    case "heading":
      return cycleHeading(state);
    case "bold":
      return wrapInline(state, "**", "粗體文字");
    case "italic":
      return wrapInline(state, "*", "斜體文字");
    case "code":
      return wrapInline(state, "`", "程式碼");
    case "codeBlock":
      return wrapCodeBlock(state);
    case "link":
      return insertLink(state);
    case "bulletList":
    case "orderedList":
    case "taskList":
    case "quote":
      return toggleLines(state, command);
  }
}

function insideCodeFence(value: string, position: number): boolean {
  let open: string | null = null;
  for (const line of value.slice(0, position).split("\n").slice(0, -1)) {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (!fence) continue;
    if (open === null) open = fence;
    else if (fence[0] === open[0] && fence.length >= open.length) open = null;
  }
  return open !== null;
}

/** 在清單或引用行按 Enter 時延續前綴；空項目則結束清單。不適用時回傳 null。 */
export function continueList(state: TextState): TextState | null {
  const { value, start, end } = state;
  if (start !== end || insideCodeFence(value, start)) return null;
  const { from, to } = lineRange(state);
  const line = value.slice(from, to);
  const match = line.match(/^(\s*)(?:([-*+]) (\[[ xX]\] )?|(\d+)([.)]) |(> ?))/);
  if (!match || start < from + match[0].length) return null;

  if (line.slice(match[0].length).trim() === "") {
    return { value: splice(state, from, to, ""), start: from, end: from };
  }

  const [, indent = "", bullet, checkbox, number, delimiter, quote] = match;
  const prefix = bullet
    ? `${bullet} ${checkbox ? "[ ] " : ""}`
    : number
      ? `${Number(number) + 1}${delimiter} `
      : (quote ?? "");
  const insert = `\n${indent}${prefix}`;
  const caret = start + insert.length;
  return { value: splice(state, start, start, insert), start: caret, end: caret };
}

/** 找出兩段文字唯一不同的區間，讓瀏覽器只替換那一段並保留復原紀錄。 */
export function changedRange(
  before: string,
  after: string,
): { from: number; to: number; text: string } {
  let prefix = 0;
  const limit = Math.min(before.length, after.length);
  while (prefix < limit && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    from: prefix,
    to: before.length - suffix,
    text: after.slice(prefix, after.length - suffix),
  };
}
