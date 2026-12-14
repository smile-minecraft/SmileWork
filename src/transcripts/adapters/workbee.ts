import { basename, extname } from "node:path";
import { z } from "zod";
import { TRANSCRIPT_ROLES, type ParseResult, type ParsedEntry } from "../types.ts";
import { asRecord, makeEntry, normalizeTimestamp, startTurn, type LineState } from "./shared.ts";

/** WorkBee 只承諾 v1 契約，其他版本一律當成看不懂的紀錄。 */
const SUPPORTED_SCHEMA_VERSION = 1;

const workbeeRecordSchema = z.object({
  schemaVersion: z.literal(1),
  ts: z.string().min(1),
  sessionId: z.string().min(1),
  runId: z.string().min(1),
  // WorkBee 的 `workId` 與 `toolName` 都是 `Option<String>`：ACP 與 CLI session
  // 多半沒有綁工單，工具以外的訊息也會帶 `toolName: null`，都不能因此丟掉整行。
  workId: z.string().nullish(),
  step: z.union([z.string().min(1), z.number()]),
  role: z.enum(TRANSCRIPT_ROLES),
  toolName: z.string().nullish(),
  content: z.string(),
});

type WorkbeeRecord = z.infer<typeof workbeeRecordSchema>;

function optionalText(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 索引沒有 runId／workId／step 的獨立欄位，所以把它們併進可搜尋的文字，
 * 讓 `transcript_search` 仍可用工單或 run 反查對話；沒有 workId 時只留 run／step。
 */
function provenancePrefix(workId: string | undefined, record: WorkbeeRecord): string {
  const parts: string[] = [];
  if (workId) parts.push(`work=${workId}`);
  parts.push(`run=${record.runId}`, `step=${String(record.step)}`);
  return `[${parts.join(" ")}]`;
}

/**
 * WorkBee 會在工蜂的 user 訊息最前面附上環境標頭（`worktree: <path>`、`branch: ...`）。
 * 逐字稿沒有 cwd 欄位，這是唯一寫在訊息裡的專案線索。
 */
const WORKTREE_HEADER_KEYS: ReadonlySet<string> = new Set([
  "worktree",
  "worktree_path",
  "worktreepath",
  "work_tree",
  "worktree_dir",
  "project",
  "project_path",
  "project_root",
  "projectroot",
  "repository",
  "repo",
  "cwd",
]);

/** 標頭只會出現在訊息開頭；掃描到第一個空行就停，避免把正文誤判成標頭。 */
const HEADER_SCAN_LINES = 12;

/** 從 user 訊息首部的標頭取出 worktree 路徑；不是路徑的值（例如 `linked`）一律忽略。 */
export function worktreePathFromHeader(content: string): string | undefined {
  let started = false;
  for (const line of content.split(/\r?\n/).slice(0, HEADER_SCAN_LINES)) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (started) break;
      continue;
    }
    started = true;
    const match = /^[-*]?\s*([A-Za-z_][A-Za-z0-9_ -]*?)\s*[:=]\s*(.+)$/.exec(trimmed);
    if (!match) continue;
    const key = match[1]!.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!WORKTREE_HEADER_KEYS.has(key)) continue;
    const path = headerPathValue(match[2]!);
    if (path) return path;
  }
  return undefined;
}

/** 去掉 `/path (branch fix/x)` 這類行尾註解、引號與標點，只留路徑本身。 */
function headerPathValue(raw: string): string | undefined {
  const withoutComment = raw.split(/\s+\(/, 1)[0] ?? "";
  const unquoted = withoutComment.trim().replace(/^[`"']+|[`"']+$/g, "").trim();
  const token = (unquoted.split(/\s+/)[0] ?? "").replace(/[,;:]+$/, "");
  return isPathLike(token) ? token : undefined;
}

function isPathLike(value: string): boolean {
  if (value.length < 2) return false;
  if (value.startsWith("/") || value.startsWith("~")) return true;
  return /^[A-Za-z]:[\\/]/.test(value);
}

/**
 * 解析契約的版本。放寬 `workId`／`toolName` 並補上 worktree 標頭之後，舊索引的
 * state 少了這個欄位，代表它的 offset 是照舊契約推進的；呼叫端要整份重讀，
 * 先前被丟棄的訊息才補得回來。
 */
const STATE_CONTRACT = 2;

interface WorkbeeState extends LineState {
  readonly contract?: number;
}

/** 舊索引的 state 沒有 contract 欄位，代表是放寬契約之前寫的。 */
export function workbeeStateNeedsReplay(stored: unknown): boolean {
  const record = asRecord(stored);
  if (!record) return false;
  return record.contract !== STATE_CONTRACT;
}

/** 檔名是 `<sessionId>.jsonl`；紀錄本身也帶 sessionId，兩者可互相印證。 */
export function createWorkbeeState(filePath: string): WorkbeeState {
  const stem = basename(filePath, extname(filePath));
  return {
    contract: STATE_CONTRACT,
    sessionRef: `workbee:${stem}`,
    explicitSession: false,
    turn: 0,
    nextSeq: 0,
    toolNames: {},
  };
}

export function restoreWorkbeeState(filePath: string, stored: unknown): LineState {
  const state = createWorkbeeState(filePath);
  const record = asRecord(stored);
  if (!record) return state;
  if (typeof record.sessionRef === "string" && record.sessionRef.trim()) {
    state.sessionRef = record.sessionRef;
  }
  state.explicitSession = record.explicitSession === true;
  if (typeof record.turn === "number" && Number.isFinite(record.turn)) state.turn = record.turn;
  if (typeof record.nextSeq === "number" && Number.isFinite(record.nextSeq)) {
    state.nextSeq = record.nextSeq;
  }
  if (typeof record.projectPath === "string" && record.projectPath) {
    state.projectPath = record.projectPath;
  }
  return state;
}

export function parseWorkbeeRecord(
  record: Record<string, unknown>,
  state: LineState,
): ParseResult {
  if (record.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    const version =
      typeof record.schemaVersion === "number" || typeof record.schemaVersion === "string"
        ? String(record.schemaVersion)
        : "(缺少)";
    return {
      entries: [],
      warning: `WorkBee transcript schemaVersion 不支援：${version}，只接受 1`,
    };
  }

  const parsed = workbeeRecordSchema.safeParse(record);
  if (!parsed.success) {
    const details = parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    return { entries: [], warning: `WorkBee transcript 欄位無法解析：${details}` };
  }

  const data = parsed.data;
  if (!state.explicitSession) {
    state.sessionRef = `workbee:${data.sessionId}`;
    state.explicitSession = true;
  }

  const workId = optionalText(data.workId);
  const toolName = optionalText(data.toolName);

  const content = data.content.trim();
  if (!content) return { entries: [] };

  if (data.role === "user" && !state.projectPath) {
    const worktree = worktreePathFromHeader(data.content);
    if (worktree) state.projectPath = worktree;
  }

  const originSeq = state.nextSeq++;
  if (data.role === "user") startTurn(state);
  const entries: ParsedEntry[] = [
    makeEntry(
      state,
      originSeq,
      0,
      data.role,
      `${provenancePrefix(workId, data)} ${content}`,
      toolName,
      normalizeTimestamp(data.ts),
    ),
  ];

  return { entries };
}
