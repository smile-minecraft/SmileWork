import type {
  McpServer,
  StandardSchemaWithJSON,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import type { ZodObject, ZodRawShape } from "zod";
import type { ToolPresentation } from "./profiles.ts";
import { tool as workCreate } from "../tools/work/create.ts";
import { tool as workGet } from "../tools/work/get.ts";
import { tool as workList } from "../tools/work/list.ts";
import { tool as workReady } from "../tools/work/ready.ts";
import { tool as workUpdate } from "../tools/work/update.ts";
import { tool as workComplete } from "../tools/work/complete.ts";
import { tool as workReview } from "../tools/work/review.ts";
import { tool as verifyRun } from "../tools/verify/verify-run.ts";
import { tool as status } from "../tools/status/status.ts";
import { tool as signalNote } from "../tools/signal/note.ts";
import { tool as signalList } from "../tools/signal/list.ts";
import { tool as signalMark } from "../tools/signal/mark.ts";
import { tool as knowledgeSearch } from "../tools/knowledge/search.ts";
import { tool as knowledgeRead } from "../tools/knowledge/read.ts";
import { tool as knowledgeWrite } from "../tools/knowledge/write.ts";
import { tool as knowledgeRetire } from "../tools/knowledge/retire.ts";
import { tool as knowledgePromote } from "../tools/knowledge/promote.ts";
import { tool as knowledgeHistory } from "../tools/knowledge/history.ts";
import { tool as knowledgeRevert } from "../tools/knowledge/revert.ts";
import { tool as transcriptSearch } from "../tools/transcript/search.ts";
import { tool as transcriptRead } from "../tools/transcript/read.ts";
import { runTool } from "./result.ts";
import { TOOL_NAMES } from "./tool-names.ts";
import type { ToolDefinition, ToolDomain } from "./types.ts";
import { passThroughInputSchema } from "./validation.ts";

/** 工具名稱清單的單一來源在 tool-names.ts；registry 對外轉出，並驗證與定義一致。 */
export { TOOL_NAMES };

/** 六個領域是工具掛載點的固定分組。 */
export const TOOLS_BY_DOMAIN: Readonly<Record<ToolDomain, readonly ToolDefinition[]>> = {
  work: [workCreate, workGet, workList, workReady, workUpdate, workComplete, workReview],
  verify: [verifyRun],
  status: [status],
  signal: [signalNote, signalList, signalMark],
  knowledge: [
    knowledgeSearch,
    knowledgeRead,
    knowledgeWrite,
    knowledgeRetire,
    knowledgePromote,
    knowledgeHistory,
    knowledgeRevert,
  ],
  transcript: [transcriptSearch, transcriptRead],
};

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = Object.values(TOOLS_BY_DOMAIN).flat();

/**
 * tool-names.ts 是工具名稱的單一來源；定義與清單的名稱和順序必須完全一致，
 * 漂移時在模組初始化就丟出錯誤，而不是等到掛載工具或測試才發現。
 */
const DEFINITION_TOOL_NAMES = TOOL_DEFINITIONS.map((tool) => tool.name);
if (
  DEFINITION_TOOL_NAMES.length !== TOOL_NAMES.length ||
  DEFINITION_TOOL_NAMES.some((name, index) => name !== TOOL_NAMES[index])
) {
  throw new Error(
    `registry 工具定義與 TOOL_NAMES 不一致：定義為 ${DEFINITION_TOOL_NAMES.join("、")}，清單為 ${TOOL_NAMES.join("、")}。`,
  );
}

const TOOLS_BY_NAME = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

if (TOOLS_BY_NAME.size !== TOOL_DEFINITIONS.length) {
  throw new Error("工具名稱重複，registry 無法載入。");
}

/** annotations 是 Managed MCP 分類工具的唯一依據；缺標記等於被歸成非唯讀。 */
const REQUIRED_ANNOTATION_KEYS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;

/** 取出工具標記；四個欄位沒寫滿就當場失敗，不要讓分類在 tools/list 才默默出錯。 */
export function toolAnnotations(tool: ToolDefinition): ToolAnnotations {
  const annotations = tool.annotations;
  if (annotations === undefined) throw new Error(`工具 ${tool.name} 缺少 annotations。`);
  for (const key of REQUIRED_ANNOTATION_KEYS) {
    if (typeof annotations[key] !== "boolean") {
      throw new Error(`工具 ${tool.name} 的 annotations.${key} 必須是布林值。`);
    }
  }
  return annotations;
}

for (const tool of TOOL_DEFINITIONS) toolAnnotations(tool);

export function toolByName(name: string): ToolDefinition | null {
  return TOOLS_BY_NAME.get(name) ?? null;
}

/** 掛載工具時交給 SDK 的設定；title 與 description 依 profile 決定，其餘固定。 */
export interface ToolRegistrationConfig {
  title?: string;
  description: string;
  inputSchema: StandardSchemaWithJSON;
  annotations: ToolAnnotations;
}

/** 同一份工具只描述一次，但會出現在所有 profile 的 tools/list，重複的樣板字串最花 token。 */
const REPEATED_SCHEMA_KEYS = new Set(["$schema", "default"]);

function stripRepeatedSchemaKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripRepeatedSchemaKeys);
  if (value === null || typeof value !== "object") return value;
  const stripped: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (REPEATED_SCHEMA_KEYS.has(key)) continue;
    stripped[key] = stripRepeatedSchemaKeys(entry);
  }
  return stripped;
}

/**
 * worker 的 tools/list 有 3000 token 上限，annotations 又讓每個工具多出約 27 token，
 * 所以 worker 省略 JSON Schema 裡重複的樣板：`$schema`（MCP 的 inputSchema 本來就是
 * JSON Schema 2020-12）與欄位 `default`（zod 仍在伺服器端套用預設值）。
 * 驗證、預設行為與其他 profile 的 tools/list 都不變。
 */
function compactInputSchema(schema: ZodObject<ZodRawShape>): StandardSchemaWithJSON {
  const base = passThroughInputSchema(schema);
  const jsonSchema = base["~standard"].jsonSchema;
  return {
    "~standard": {
      ...base["~standard"],
      jsonSchema: {
        input: (options) =>
          stripRepeatedSchemaKeys(jsonSchema.input(options)) as Record<string, unknown>,
        output: (options) => jsonSchema.output(options),
      },
    },
  };
}

/**
 * 掛載設定的單一來源；registry 與 profile 篩選都走這裡，
 * annotations 才不會在其中一條路徑漏掉。
 */
export function toolRegistrationConfig(
  tool: ToolDefinition,
  presentation: ToolPresentation,
  options: { compactInputSchema?: boolean } = {},
): ToolRegistrationConfig {
  return {
    title: presentation.title,
    description: presentation.description,
    inputSchema: options.compactInputSchema
      ? compactInputSchema(tool.inputSchema)
      : passThroughInputSchema(tool.inputSchema),
    annotations: toolAnnotations(tool),
  };
}

/** 把目前 registry 的全部工具註冊到 MCP 伺服器。 */
export function registerTools(server: McpServer): void {
  for (const tool of TOOL_DEFINITIONS) {
    server.registerTool(
      tool.name,
      toolRegistrationConfig(tool, { title: tool.title, description: tool.description }),
      async (input: unknown) => runTool(tool, (input ?? {}) as Record<string, unknown>),
    );
  }
}
