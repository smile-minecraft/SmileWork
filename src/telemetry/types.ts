import { z } from "zod";

/**
 * `run_telemetry.stop_reason` 的合法值，與 0006 migration 的 CHECK 條件保持一致。
 * WorkBee 寫出的 JSONL 用同一組列舉，任何其他字串都視為畸形行跳過。
 */
export const STOP_REASONS = [
  "completed",
  "max_steps",
  "timeout",
  "loop_breaker",
  "cancelled",
  "policy_denied",
  "failed",
] as const;

export type StopReason = (typeof STOP_REASONS)[number];

/**
 * `telemetry.jsonl` 每個物件的鍵名前綴與 `run_telemetry` 欄位一一對應（camelCase）。
 * 這裡列出沒有預設值、缺漏就無法組出一筆合法資料列的欄位；缺任何一個都算 skipped。
 * 其餘欄位可省略，省略時用資料庫的預設值（maxSteps 為 16，其餘計數為 0）。
 */
export const REQUIRED_TELEMETRY_FIELDS = [
  "runId",
  "sessionId",
  "harness",
  "model",
  "startedAt",
  "endedAt",
  "durationMs",
  "stopReason",
] as const;

/** 空字串與 null 一律視為未提供，讓 `nullable` 欄位有單一表示法。 */
const optionalText = z
  .string()
  .nullish()
  .transform((value) => {
    if (value === undefined || value === null) return null;
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  });

const requiredText = z.string().trim().min(1);

const optionalCounter = z
  .number()
  .int()
  .min(0)
  .nullish()
  .transform((value) => value ?? 0);

const requiredCounter = z.number().int().min(0);

/** `max_steps > 0` 是資料庫的 CHECK 條件，缺省時沿用資料庫預設值。 */
const maxSteps = z.number().int().min(1).nullish().transform((value) => value ?? 16);

export const telemetryLineSchema = z.object({
  runId: requiredText,
  sessionId: requiredText,
  projectId: optionalText,
  workId: optionalText,
  projectRoot: optionalText,
  worktreePath: optionalText,
  branchName: optionalText,
  harness: requiredText,
  harnessVersion: optionalText,
  model: requiredText,
  profile: optionalText,
  promptPrefixHash: optionalText,
  startedAt: requiredText,
  endedAt: requiredText,
  durationMs: requiredCounter,
  stopReason: z.enum(STOP_REASONS),
  steps: optionalCounter,
  maxSteps,
  inputTokens: optionalCounter,
  cacheReadTokens: optionalCounter,
  cacheWriteTokens: optionalCounter,
  outputTokens: optionalCounter,
  prefixDriftCount: optionalCounter,
  brokerCacheHits: optionalCounter,
  brokerCacheMisses: optionalCounter,
  codemodeSearchCalls: optionalCounter,
  codemodeExecCalls: optionalCounter,
  codemodeHostCalls: optionalCounter,
  preflightRejects: optionalCounter,
  sandboxOomKills: optionalCounter,
  sandboxTimeouts: optionalCounter,
  outputSpillCount: optionalCounter,
  policyDenies: optionalCounter,
  loopBreakerTrips: optionalCounter,
  compactionCount: optionalCounter,
  execQueueWaitMs: optionalCounter,
  ramThrottleMs: optionalCounter,
});

/** 通過驗證的單筆遙測；欄位已正規化，可直接寫入 `run_telemetry`。 */
export type TelemetryLine = z.infer<typeof telemetryLineSchema>;

export type TelemetryLineParse =
  | { readonly ok: true; readonly line: TelemetryLine }
  | {
      readonly ok: false;
      /** 穩定的原因碼，匯入報告用它分組。 */
      readonly reason: "invalid-json" | "missing-field" | "invalid-field";
      /** 出問題的欄位；JSON 本身壞掉時為 null。 */
      readonly field: string | null;
      readonly detail: string;
    };

/**
 * 在邊界解析單行 JSONL：未知鍵忽略，缺必填欄位、列舉不符或數值非法都回報原因，
 * 由呼叫端記成 skipped，不讓單一壞行中斷整批匯入。
 */
export function parseTelemetryLine(raw: string): TelemetryLineParse {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      reason: "invalid-json",
      field: null,
      detail: (error as Error).message,
    };
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      ok: false,
      reason: "invalid-field",
      field: null,
      detail: "每一行必須是 JSON 物件",
    };
  }

  const record = value as Record<string, unknown>;
  for (const field of REQUIRED_TELEMETRY_FIELDS) {
    if (record[field] === undefined || record[field] === null) {
      return { ok: false, reason: "missing-field", field, detail: `缺少必填欄位 ${field}` };
    }
  }

  const parsed = telemetryLineSchema.safeParse(record);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const field = issue.path.length === 0 ? null : issue.path.join(".");
    const detail = field === null ? issue.message : `${field}: ${issue.message}`;
    return { ok: false, reason: "invalid-field", field, detail };
  }
  return { ok: true, line: parsed.data };
}
