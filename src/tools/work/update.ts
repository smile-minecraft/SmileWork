import { z } from "zod";
import { RISK_LEVELS, WORK_PRIORITIES, WORK_STATUSES, WORK_TYPES } from "../../domain/index.ts";
import { defineTool } from "../../mcp/define-tool.ts";
import { parseToolInput, requireWorkProject, updateWork } from "../../work/crud.ts";

const evidenceSchema = z.object({
  kind: z.enum(["verify_run", "link", "output", "note", "handoff", "ruling"]),
  summary: z.string().trim().min(1).max(500),
  command: z.string().min(1).max(4000).optional(),
  output: z.string().max(20000).optional(),
  url: z.string().url().max(2000).optional(),
  path: z.string().min(1).max(1000).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

const inputSchema = z.object({
  id: z.string().min(1).max(200),
  expectedVersion: z.number().int().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  objective: z.string().max(4000).nullable().optional(),
  nonGoals: z.array(z.string().min(1).max(500)).max(50).optional(),
  contextRefs: z.array(z.string().min(1).max(500)).max(100).optional(),
  scopePaths: z.array(z.string().min(1).max(500)).max(100).optional(),
  acceptance: z.array(z.string().min(1).max(500)).max(50).optional(),
  status: z.enum(WORK_STATUSES).optional(),
  owner: z.string().min(1).max(100).optional(),
  priority: z.enum(WORK_PRIORITIES).optional(),
  risk: z.enum(RISK_LEVELS).nullable().optional(),
  labels: z.array(z.string().min(1).max(64)).max(20).optional(),
  parentId: z.string().min(1).max(200).nullable().optional(),
  addDependsOn: z.array(z.string().min(1).max(200)).max(100).optional(),
  removeDependsOn: z.array(z.string().min(1).max(200)).max(100).optional(),
  workType: z.enum(WORK_TYPES).nullable().optional().describe("null 代表未分類。"),
  requireRepro: z.boolean().optional().describe("先失敗後通過。"),
  maxVerifyAttempts: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .describe("null 取消。"),
  worktreePath: z
    .string()
    .max(2000)
    .nullable()
    .optional()
    .describe("null 清除。"),
  branchName: z
    .string()
    .max(200)
    .nullable()
    .optional()
    .describe("null 清除。"),
  refreshBaseCommit: z.boolean().optional().describe("前進到上游 merge-base。"),
  evidence: z.array(evidenceSchema).max(50).optional(),
  takeover: z.boolean().optional().describe("接手他人工作"),
  leaseTtlSeconds: z.number().optional(),
  workerSessionId: z.string().max(200).optional(),
  idempotencyKey: z.string().min(1).max(200).optional(),
}).strict();

export const tool = defineTool({
  name: "work_update",
  title: "更新工作",
  description:
    "以 expectedVersion 更新欄位、狀態、依賴與證據。open→in_progress 會把 owner 設為呼叫者；他人進行中的工作需 takeover 或 handoff，否則回 WORK_ALREADY_CLAIMED。in_progress→review 是送審：中高風險需目前工作區上成功的 verify_run 證據，且須通過 diff 衛生與 scopePaths 檢查；requireRepro 的工作另需同指令先失敗後通過。工作離開 open 後 acceptance 凍結，變更需附含 acceptance-change 的 ruling，否則回 ACCEPTANCE_FROZEN。refreshBaseCommit 由伺服器把審查基準前進到受信任 upstream 與 HEAD 的 merge-base，不接受任意 commit。evidence.kind=handoff 用 details 記錄交接；kind=ruling 記錄決定（decision、rationale、costIfWrong），也用來記錄 diff-hygiene／scope-override／repro-override 例外。data.addedEvidence 是本次新增的證據；回應中的 output 超過 500 字會截斷（outputTruncated），完整內容用 work_get。版本不符時回 VERSION_CONFLICT。未知欄位回 VALIDATION_ERROR。",
  domain: "work",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema,
  handler: (input, context) => {
    const parsed = parseToolInput(inputSchema, input);
    const project = requireWorkProject(context);
    return updateWork(context.db(), project, context.actor, parsed);
  },
});
