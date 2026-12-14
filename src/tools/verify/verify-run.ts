import { z } from "zod";
import { defineTool } from "../../mcp/define-tool.ts";
import type { ToolContext } from "../../mcp/types.ts";
import { fail, failureFromError, ok } from "../../shared/result.ts";
import {
  captureGitWorkspaceState,
  compactVerificationOutput,
  runVerification,
  smileworkHomeForDatabase,
  writeVerificationEvidence,
} from "../../verify/index.ts";
import { resolveWorkRoot } from "../../work/lifecycle.ts";

/**
 * createMcpServer({ env, cwd }) 的隔離環境會放在 ToolContext 上。ToolContext 型別補上 env 之後
 * 這裡會直接生效；在那之前退回目前行程的 process.env。
 */
interface ContextEnvironment {
  readonly actorHint: string | null;
  readonly env?: NodeJS.ProcessEnv;
}

/** 子程序環境以 context 的隔離 env 為準；context 沒帶到的鍵（PATH、HOME 等啟動必要變數）才退回宿主環境。 */
function verificationEnv(context: ToolContext): NodeJS.ProcessEnv {
  const isolated = (context as ContextEnvironment).env;
  return isolated === undefined ? process.env : { ...process.env, ...isolated };
}

const inputSchema = z.object({
  workId: z.string().min(1).optional().describe("與 workItemId 擇一。"),
  workItemId: z.string().min(1).optional().describe("workId 別名。"),
  runner: z.string().min(1).describe("bun／npm／pytest／cargo／gradle／swift／script。"),
  script: z.string().optional().describe("套件 script；script runner 用 verify／check／test，直接 runner 可省略。"),
  args: z.array(z.string()).optional().describe("白名單旗標。"),
  cwd: z.string().optional().describe("專案內工作目錄。"),
  timeoutMs: z.number().int().positive().optional().describe("毫秒，上限 600000。"),
  projectPath: z.string().optional().describe("省略用 SMILEWORK_PROJECT 或 cwd。"),
});

export const tool = defineTool({
  name: "verify_run",
  title: "執行伺服器驗證",
  description: [
    "由伺服器執行白名單 runner 的驗證指令，並留下代理無法偽造的 serverIssued 證據。",
    "證據會關聯到 workId（或 workItemId）指定的工作。",
    "支援 bun、npm、pytest、cargo、gradle、swift，以及執行專案 scripts/<verify|check|test>.sh 的 script runner（不接受 args）；不開放任意 shell 指令。",
    "套件 runner（bun／npm）的 script 只允許 test／lint／typecheck／check／verify family（可帶 :suffix），或 format:check／format:verify。",
    "直接 runner（pytest／cargo／gradle／swift）的 script 可省略或填 test；測試目標與旗標放進 args。",
    "cwd 必須在專案內；參數指向專案外的既有路徑、非白名單旗標與未知 runner 都會被拒絕。",
    "完整輸出寫到 outputPath；回應只帶 stdout／stderr 尾端、outputTail 與 errorHighlights，以及工作區的 gitHead 與 treeFingerprint。",
    "失敗時回傳決定性 errorSignature；同一工作連續 3 次相同錯誤且改過程式碼，或達到 maxVerifyAttempts 時會熔斷並把 in_progress 工作轉成 blocked（data.loopBreaker）。",
  ].join("\n"),
  domain: "verify",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema,
  handler: async (input, context) => {
    try {
      const workId = input.workId?.trim() || input.workItemId?.trim();
      if (!workId) {
        return fail(
          "INVALID_INPUT",
          "verify_run 需要 workId，才能把證據關聯到工作。",
          "先建立或查詢工作，取得 workId 後再呼叫 verify_run。",
          {},
        );
      }
      const project = context.resolveProject(input.projectPath);
      const db = context.db();
      const work = db
        .query<{ work_id: string; worktree_path: string | null }, [string, string]>(
          "SELECT work_id, worktree_path FROM work_items WHERE work_id = ? AND project_id = ?",
        )
        .get(workId, project.projectId);
      if (!work) {
        return fail(
          "NOT_FOUND",
          `找不到工作 ${workId}。`,
          "先用 work_list 或 work_get 確認工作識別碼，再呼叫 verify_run。",
          { workId, projectId: project.projectId },
        );
      }

      // 綁定 worktree 的工作一律以該 worktree 為驗證根目錄；路徑不存在時 fail closed。
      const projectRoot = resolveWorkRoot({
        projectRoot: project.worktreePath,
        worktreePath: work.worktree_path,
      });

      const gitStateBefore = captureGitWorkspaceState(projectRoot);
      const result = await runVerification({
        projectRoot,
        runner: input.runner,
        script: input.script,
        args: input.args,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        env: verificationEnv(context),
      });
      const evidence = writeVerificationEvidence({
        db,
        home: smileworkHomeForDatabase(db),
        projectId: project.projectId,
        workId: work.work_id,
        actor: context.actor,
        result,
        projectRoot,
        gitStateBefore,
      });

      const { stdout, stderr, ...rest } = result;
      const loopBreaker = evidence.loopBreaker;
      const summary =
        loopBreaker === null
          ? evidence.summary
          : `${evidence.summary}；已觸發熔斷（${loopBreaker.reason ?? "unknown"}）${
              loopBreaker.statusChanged ? "，工作已轉為 blocked" : ""
            }`;
      return ok(summary, {
        workId: work.work_id,
        projectId: project.projectId,
        policy: "restricted-verification-v1",
        ...rest,
        ...compactVerificationOutput(stdout, stderr),
        outputPath: evidence.outputPath,
        gitHead: evidence.gitHead,
        treeFingerprint: evidence.treeFingerprint,
        workingTreeClean: evidence.workingTreeClean,
        serverIssued: true,
        ...(evidence.errorSignature === null ? {} : { errorSignature: evidence.errorSignature }),
        ...(loopBreaker === null ? {} : { loopBreaker }),
        evidence,
      });
    } catch (error) {
      return failureFromError(error);
    }
  },
});
