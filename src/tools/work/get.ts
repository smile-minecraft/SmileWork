import { z } from "zod";
import { recordBriefHits } from "../../knowledge/health.ts";
import { defineTool } from "../../mcp/define-tool.ts";
import {
  getWorkDetail,
  parseToolInput,
  requireWorkProject,
} from "../../work/crud.ts";
import { ok } from "../../shared/result.ts";

const inputSchema = z.object({
  id: z.string().min(1).max(200),
  format: z.enum(["full", "brief"]).default("full"),
});

export const tool = defineTool({
  name: "work_get",
  title: "讀取工作",
  description: "讀取工作、驗收、依賴與證據。",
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
    const db = context.db();
    const detail = getWorkDetail(db, project.projectId, parsed.id);

    // 記錄這次 brief 帶出的知識命中；寫入失敗不影響唯讀流程。
    recordBriefHits(db, {
      projectId: project.projectId,
      workId: detail.work.id,
      actor: context.actor,
      knowledge: detail.relatedKnowledge,
    });

    if (parsed.format === "brief") {
      return ok("已產生派工說明。", {
        id: detail.work.id,
        version: detail.work.version,
        brief: detail.brief,
      });
    }
    return ok("已讀取工作。", {
      work: detail.work,
      evidence: detail.evidence,
      handoff: detail.handoff,
      rulings: detail.rulings,
      relatedKnowledge: detail.relatedKnowledge,
    });
  },
});
