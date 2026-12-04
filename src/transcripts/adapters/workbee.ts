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
  workId: z.string().min(1),
  step: z.union([z.string().min(1), z.number()]),
  role: z.enum(TRANSCRIPT_ROLES),
  toolName: z.string().min(1).optional(),
  content: z.string(),
});

type WorkbeeRecord = z.infer<typeof workbeeRecordSchema>;

/**
 * 索引沒有 runId／workId／step 的獨立欄位，所以把它們併進可搜尋的文字，
 * 讓 `transcript_search` 仍可用工單或 run 反查對話。
 */
function provenancePrefix(record: WorkbeeRecord): string {
  return `[work=${record.workId} run=${record.runId} step=${String(record.step)}]`;
}

/** 檔名是 `<sessionId>.jsonl`；紀錄本身也帶 sessionId，兩者可互相印證。 */
export function createWorkbeeState(filePath: string): LineState {
  const stem = basename(filePath, extname(filePath));
  return {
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

  const content = data.content.trim();
  if (!content) return { entries: [] };

  const originSeq = state.nextSeq++;
  if (data.role === "user") startTurn(state);
  const entries: ParsedEntry[] = [
    makeEntry(
      state,
      originSeq,
      0,
      data.role,
      `${provenancePrefix(data)} ${content}`,
      data.toolName,
      normalizeTimestamp(data.ts),
    ),
  ];

  return { entries };
}
