import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tryResolveProject } from "../../project/index.ts";
import { smileworkDatabasePath } from "../../shared/paths.ts";
import { currentBranch } from "./git.ts";

/** commit message 用的 trailer 名稱；git log 與 SmileWork 之間的反查靠這一行。 */
export const TRAILER_KEY = "SmileWork-Id";

/** git 傳給 prepare-commit-msg 的來源；這幾種情況不適合附加 trailer。 */
const SKIPPED_SOURCES = new Set(["merge", "squash"]);

export type TrailerSkipReason =
  | "skipped-source"
  | "empty-message"
  | "no-branch"
  | "no-project"
  | "no-work"
  | "multiple-work"
  | "already-present";

export interface TrailerDecision {
  /** 這次有沒有實際寫入訊息檔。 */
  applied: boolean;
  workId: string | null;
  reason: "applied" | TrailerSkipReason;
}

export interface TrailerOptions {
  projectPath: string;
  /** git 傳進來的訊息檔路徑。 */
  messageFile: string;
  /** prepare-commit-msg 的第二個參數：message、template、merge、squash、commit。 */
  source: string | null;
  env: NodeJS.ProcessEnv;
}

export function formatTrailer(workId: string): string {
  return `${TRAILER_KEY}: ${workId}`;
}

/** git commit -v 接在訊息檔裡的剪裁線；這一行與其後內容在提交時整段丟棄。 */
const SCISSORS_LINE = "# ------------------------ >8 ------------------------";

interface MessageParts {
  /** 剪裁線之前的內容，含剪裁線前的換行；沒有剪裁線時就是整份訊息。 */
  head: string;
  /** 剪裁線本身與其後內容，原樣保留；沒有剪裁線時是空字串。 */
  rest: string;
}

/**
 * 依剪裁線把訊息切成「剪裁線之前」與「剪裁線（含）之後」。
 * 剪裁線之後是 git commit -v 附上的 diff，提交時會被丟掉，
 * 所以 trailer 的判斷與插入都只能看前半段。
 */
function splitAtScissors(message: string): MessageParts {
  let offset = 0;
  for (const line of message.split("\n")) {
    if (line.trimEnd() === SCISSORS_LINE) {
      return { head: message.slice(0, offset), rest: message.slice(offset) };
    }
    offset += line.length + 1;
  }
  return { head: message, rest: "" };
}

/** 切開尾端的空白與 # 註解；git 的說明註解要留在 trailer 後面。 */
function splitTrailingComments(text: string): { body: string; comments: string } {
  const lines = text.split("\n");
  let end = lines.length;
  while (end > 0) {
    const line = (lines[end - 1] ?? "").trim();
    if (line !== "" && !line.startsWith("#")) break;
    end -= 1;
  }
  const body = lines.slice(0, end).join("\n");
  return { body, comments: text.slice(body.length) };
}

/** 訊息裡是否已有同一個工作的 trailer；已存在就不要再附加一次。 */
export function hasTrailer(message: string, workId: string): boolean {
  const expected = formatTrailer(workId);
  return splitAtScissors(message)
    .head.split("\n")
    .some((line) => line.trim() === expected);
}

const TRAILER_LINE = /^[A-Za-z][A-Za-z0-9-]*:[ \t]+\S/;

/**
 * 最後一段是否已經是 trailer 區塊。只有單一段落的主體不算，
 * 否則 `feat: x` 這種標題會被當成 trailer 而少了空行。
 */
export function endsWithTrailerBlock(message: string): boolean {
  const paragraphs = splitAtScissors(message)
    .head.replace(/\n+$/, "")
    .split(/\n[ \t]*\n/);
  if (paragraphs.length < 2) return false;
  const last = paragraphs[paragraphs.length - 1] ?? "";
  const lines = last.split("\n").filter((line) => line.trim() !== "");
  return lines.length > 0 && lines.every((line) => TRAILER_LINE.test(line.trim()));
}

/** 把 trailer 接在主體尾端；最後一段已是 trailer 區塊時直接續接。 */
function appendToBody(body: string, workId: string): string {
  const line = formatTrailer(workId);
  const trimmed = body.replace(/\n+$/, "");
  if (trimmed === "") return `${line}\n`;
  const separator = endsWithTrailerBlock(trimmed) ? "\n" : "\n\n";
  return `${trimmed}${separator}${line}\n`;
}

/**
 * 把 trailer 接在訊息尾端；最後一段已是 trailer 區塊時直接續接。
 * 只動剪裁線之前的部分，剪裁線與其後的 diff 逐字接回；trailer 一律放在尾端那段
 * `#` 說明註解之前（一般 commit 與 commit -v 都一樣），這樣使用者把訊息留空時
 * 註解前仍是空的，git 才會照常中止提交，不會因為尾端多出 trailer 而成立空提交。
 */
export function appendTrailer(message: string, workId: string): string {
  const { head, rest } = splitAtScissors(message);
  const trimmedHead = head.replace(/\n+$/, "");
  const { body, comments } = splitTrailingComments(trimmedHead);

  // 註解之前完全沒有訊息內容時不動訊息：留空想中止的提交要維持是空的。
  if (body.trim() === "") return message;

  // 沒有尾端註解時維持原本行為：直接接在剪裁線之前或整份訊息尾端。
  if (comments === "") return `${appendToBody(head, workId)}${rest}`;

  const trailer = appendToBody(body, workId);
  const commentBlock = `\n${comments.replace(/^\n+/, "")}`;
  return `${trailer}${commentBlock}${head.slice(trimmedHead.length)}${rest}`;
}

/**
 * 找出本專案綁定到指定分支、且正在進行中的工作。
 * 資料庫不存在時回空清單：hook 是輔助功能，不該因為沒有資料庫就出錯。
 */
function inProgressWorksForBranch(
  env: NodeJS.ProcessEnv,
  projectId: string,
  branch: string,
): string[] {
  const path = smileworkDatabasePath(env);
  if (!existsSync(path)) return [];

  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    return db
      .query<{ work_id: string }, [string, string]>(
        `SELECT work_id FROM work_items
          WHERE project_id = ? AND status = 'in_progress' AND branch_name = ?
          ORDER BY work_id`,
      )
      .all(projectId, branch)
      .map((row) => row.work_id);
  } finally {
    db.close();
  }
}

/**
 * 依目前分支把進行中工作的 ID 附加到 git 傳進來的訊息檔。
 * 只寫入這個檔案，不執行任何 git 寫入指令；任何讀不到的情況都回報略過原因。
 */
export function applyWorkTrailer(options: TrailerOptions): TrailerDecision {
  const source = (options.source ?? "").trim().toLowerCase();
  if (SKIPPED_SOURCES.has(source)) {
    return { applied: false, workId: null, reason: "skipped-source" };
  }

  const message = readFileSync(options.messageFile, "utf8");
  if (message.trim() === "") {
    return { applied: false, workId: null, reason: "empty-message" };
  }

  const branch = currentBranch(options.projectPath);
  if (branch === null) return { applied: false, workId: null, reason: "no-branch" };

  const project = tryResolveProject({ cwd: options.projectPath, env: options.env });
  if (project === null) return { applied: false, workId: null, reason: "no-project" };

  const workIds = inProgressWorksForBranch(options.env, project.projectId, branch);
  if (workIds.length === 0) return { applied: false, workId: null, reason: "no-work" };
  if (workIds.length > 1) {
    // 同時有多筆進行中工作時不猜，交給使用者自己決定要掛哪一筆。
    return { applied: false, workId: null, reason: "multiple-work" };
  }

  const workId = workIds[0] ?? "";
  if (hasTrailer(message, workId)) {
    return { applied: false, workId, reason: "already-present" };
  }

  const updated = appendTrailer(message, workId);
  if (updated === message) {
    // 註解之前沒有訊息內容（使用者留空想中止提交），不要寫入任何東西。
    return { applied: false, workId, reason: "empty-message" };
  }

  writeFileSync(options.messageFile, updated, "utf8");
  return { applied: true, workId, reason: "applied" };
}
