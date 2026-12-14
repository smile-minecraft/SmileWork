import { z } from "zod";
import { defineTool } from "../../mcp/define-tool.ts";
import type { ToolContext } from "../../mcp/types.ts";
import { ok } from "../../shared/result.ts";
import { inspectStatus, type DatabaseHealthStatus, type StatusReport } from "../../status/index.ts";

/**
 * createMcpServer({ env, cwd }) 的隔離環境會放在 ToolContext 上；status 一律以 context 為準，
 * 不再直接讀全域 process.env／process.cwd()。ToolContext 型別補上 env／cwd 之後這兩個存取子
 * 會直接生效，工具端不必再改。
 */
interface ContextEnvironment {
  readonly actorHint: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

function statusEnv(context: ToolContext): NodeJS.ProcessEnv {
  return (context as ContextEnvironment).env ?? process.env;
}

function statusCwd(context: ToolContext): string {
  return (context as ContextEnvironment).cwd ?? process.cwd();
}

const DATABASE_LABELS: Record<DatabaseHealthStatus, string> = {
  ok: "正常",
  missing: "尚未建立",
  uninitialized: "尚未初始化",
  unavailable: "無法讀取",
};

type KnowledgeHealthSummary = NonNullable<StatusReport["knowledgeHealth"]>;

/** 有候選時才在摘要加一句，避免日常輸出變長。 */
function knowledgeHealthNote(health: KnowledgeHealthSummary | null): string {
  if (health === null) return "";
  const parts: string[] = [];
  if (health.staleCount > 0) parts.push(`${health.staleCount} 筆過時知識候選`);
  if (health.ineffectiveCount > 0) parts.push(`${health.ineffectiveCount} 筆低效規則候選`);
  if (parts.length === 0) return "";
  return `，知識健康有 ${parts.join("、")}（用 consolidate 提示整理）`;
}

function summarize(report: StatusReport): string {
  const database = DATABASE_LABELS[report.database.status];
  const project =
    report.project.status === "resolved" ? ` ${report.project.projectId}` : "未解析";
  const warningCount = report.warnings.length;
  return `smilework ${report.version.version}：資料庫${database}，專案${project}，profile ${report.profile.name}，${warningCount} 個警告${knowledgeHealthNote(report.knowledgeHealth)}。`;
}

export const tool = defineTool({
  name: "status",
  title: "查詢健康狀態",
  description: "唯讀回報版本、資料庫、專案與子系統。",
  domain: "status",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: z.object({}),
  handler: (_input, context) => {
    const report = inspectStatus({
      env: statusEnv(context),
      cwd: statusCwd(context),
      actor: context.actor,
      actorHint: context.actorHint,
    });
    return ok(summarize(report), report);
  },
});
