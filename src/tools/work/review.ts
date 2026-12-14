import { z } from "zod";
import { defineTool } from "../../mcp/define-tool.ts";
import { requireWorkProject } from "../../work/crud.ts";
import { reviewWork } from "../../work/lifecycle.ts";

export const tool = defineTool({
  name: "work_review",
  title: "審查工作",
  description:
    "記錄獨立審查的結論、說明與審查者。呼叫者或 reviewer 是 owner 時不能 approve；高風險工作需要非 owner 的核准。",
  domain: "work",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: z.object({
    id: z.string().min(1),
    expectedVersion: z.number().int().min(1),
    verdict: z.enum(["approve", "concerns", "reject"]),
    note: z.string().max(4000).optional(),
    reviewer: z.string().min(1).max(200).optional(),
  }),
  handler: (input, context) => {
    const project = requireWorkProject(context);
    return reviewWork(context.db(), project.projectId, context.actor, {
      id: input.id,
      expectedVersion: input.expectedVersion,
      verdict: input.verdict,
      note: input.note,
      reviewer: input.reviewer,
    });
  },
});
