import { z } from "zod";
import { defineTool } from "../../mcp/define-tool.ts";
import { searchTranscripts, type TranscriptServiceOptions } from "../../transcripts/search.ts";
import { TRANSCRIPT_SOURCES } from "../../transcripts/types.ts";
import type { ToolResult } from "../../shared/result.ts";

/**
 * createMcpServer({ env, cwd }) 的隔離環境會放在 ToolContext 上；對話工具的 env 一律以
 * context 為準，只有 context 沒帶到時才退回建立 handler 時給的選項與目前行程的 process.env。
 * ToolContext 型別補上 env 之後這裡會直接生效。
 */
export interface TranscriptToolContext {
  readonly actorHint: string | null;
  readonly env?: NodeJS.ProcessEnv;
}

export function transcriptServiceOptions(
  options: TranscriptServiceOptions,
  context?: TranscriptToolContext,
): TranscriptServiceOptions {
  const env = context?.env ?? options.env;
  return env === undefined ? options : { ...options, env };
}

export const transcriptSearchSchema = z.object({
  query: z
    .string()
    .min(1)
    .max(500)
    .describe("要搜尋的關鍵字；中文 2 個字元會改用子字串比對。"),
  source: z.enum(TRANSCRIPT_SOURCES).optional().describe("只搜尋指定來源。"),
  project: z.string().min(1).optional().describe("只搜尋指定專案根目錄的對話。"),
  since: z
    .string()
    .min(1)
    .optional()
    .describe("只回傳這個時間之後的訊息，ISO 8601 或 YYYY-MM-DD。"),
  limit: z.number().int().min(1).max(50).optional().describe("回傳筆數上限，預設 20。"),
});

export type TranscriptSearchToolInput = z.infer<typeof transcriptSearchSchema>;

export function createTranscriptSearchHandler(
  options: TranscriptServiceOptions = {},
): (input: TranscriptSearchToolInput, context?: TranscriptToolContext) => ToolResult {
  return (input, context) => searchTranscripts(input, transcriptServiceOptions(options, context));
}

export const tool = defineTool({
  name: "transcript_search",
  title: "搜尋對話紀錄",
  description:
    "搜尋 Claude Code、Codex、OpenCode、Pi 與 WorkBee 的對話紀錄。第一次呼叫會在背景建立索引，命中內容已遮蔽疑似機密。",
  domain: "transcript",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: transcriptSearchSchema,
  handler: createTranscriptSearchHandler(),
});
