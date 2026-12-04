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

/** 訊息裡是否已有同一個工作的 trailer；已存在就不要再附加一次。 */
export function hasTrailer(message: string, workId: string): boolean {
  const expected = formatTrailer(workId);
  return message.split("\n").some((line) => line.trim() === expected);
}

const TRAILER_LINE = /^[A-Za-z][A-Za-z0-9-]*:[ \t]+\S/;

/**
 * 最後一段是否已經是 trailer 區塊。只有單一段落的主體不算，
 * 否則 `feat: x` 這種標題會被當成 trailer 而少了空行。
 */
export function endsWithTrailerBlock(message: string): boolean {
  const paragraphs = message.replace(/\n+$/, "").split(/\n[ \t]*\n/);
  if (paragraphs.length < 2) return false;
  const last = paragraphs[paragraphs.length - 1] ?? "";
  const lines = last.split("\n").filter((line) => line.trim() !== "");
  return lines.length > 0 && lines.every((line) => TRAILER_LINE.test(line.trim()));
}

/** 把 trailer 接在訊息尾端；最後一段已是 trailer 區塊時直接續接。 */
export function appendTrailer(message: string, workId: string): string {
  const line = formatTrailer(workId);
  const body = message.replace(/\n+$/, "");
  if (body === "") return `${line}\n`;
  const separator = endsWithTrailerBlock(body) ? "\n" : "\n\n";
  return `${body}${separator}${line}\n`;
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

  writeFileSync(options.messageFile, appendTrailer(message, workId), "utf8");
  return { applied: true, workId, reason: "applied" };
}
