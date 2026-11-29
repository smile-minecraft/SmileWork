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
    .describe("true 時排除與進行中工作範圍衝突的項目。"),
});

export const tool = defineTool({
  name: "work_ready",
  title: "列出可開始的工作",
  description:
    "列出狀態 open 且依賴都已完成的工作；依賴完成後會立刻出現在結果中。每筆附上與同專案進行中工作 scopePaths 的交集（scopeConflicts），excludeConflicting 可過濾掉衝突項目。",
  domain: "work",
  inputSchema,
  handler: (input, context) => {
    const parsed = parseToolInput(inputSchema, input);
    const project = requireWorkProject(context);
    const result = listReadyWorks(context.db(), project.projectId, parsed);
    const conflicting = result.items.filter((item) => item.scopeConflicts.length > 0).length;
    const summary = parsed.excludeConflicting
      ? `目前有 ${result.items.length} 筆可開始的工作（已排除 ${result.excludedConflicts} 筆與進行中工作範圍衝突的項目）。`
      : conflicting > 0
        ? `目前有 ${result.items.length} 筆可開始的工作，其中 ${conflicting} 筆與進行中工作範圍衝突。`
        : `目前有 ${result.items.length} 筆可開始的工作。`;
    return ok(summary, { items: result.items, excludedConflicts: result.excludedConflicts });
  },
});
