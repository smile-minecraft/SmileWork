import { z } from "zod";
import { defineTool } from "../../mcp/define-tool.ts";
import { parseToolInput, requireWorkProject } from "../../work/crud.ts";
import { listReadyWorks } from "../../work/ready.ts";
import { ok } from "../../shared/result.ts";

const inputSchema = z.object({
  parentId: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(20),
  excludeConflicting: z
    .boolean()
    .default(false)
    .describe("排除衝突。"),
  disjointBatch: z
    .boolean()
    .default(false),
});

export const tool = defineTool({
  name: "work_ready",
  title: "列出可開始的工作",
  description: "列出依賴完成的 open 工作。",
  domain: "work",
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema,
  handler: (input, context) => {
    const parsed = parseToolInput(inputSchema, input);
    const project = requireWorkProject(context);
    const result = listReadyWorks(context.db(), project.projectId, parsed);
    const conflicting = result.items.filter((item) => item.scopeConflicts.length > 0).length;
    const expiredNote =
      result.expiredLeases.length > 0
        ? `另有 ${result.expiredLeases.length} 筆進行中工作的租約已過期，可帶 takeover 接手。`
        : "";
    const base = parsed.disjointBatch
      ? `目前有 ${result.items.length} 筆可批次派遣且互不重疊的工作。`
      : parsed.excludeConflicting
        ? `目前有 ${result.items.length} 筆可開始的工作（已排除 ${result.excludedConflicts} 筆與進行中工作範圍衝突的項目）。`
        : conflicting > 0
          ? `目前有 ${result.items.length} 筆可開始的工作，其中 ${conflicting} 筆與進行中工作範圍衝突。`
          : `目前有 ${result.items.length} 筆可開始的工作。`;
    return ok(`${base}${expiredNote}`, {
      items: result.items,
      excludedConflicts: result.excludedConflicts,
      expiredLeases: result.expiredLeases,
    });
  },
});
