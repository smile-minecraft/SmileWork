import type { Database } from "bun:sqlite";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  computeKnowledgeHealth,
  DEFAULT_CANDIDATE_LIMIT,
  type IneffectiveKnowledgeCandidate,
  type KnowledgeHealthReport,
  type StaleKnowledgeCandidate,
} from "../knowledge/health.ts";
import { storedSignalStatuses } from "../signal/store.ts";
import { textPrompt, withPromptContext } from "./shared.ts";

export const CONSOLIDATE_SCOPES = ["project", "global", "all"] as const;
type ConsolidateScope = (typeof CONSOLIDATE_SCOPES)[number];

/** 整理提示最多列出幾筆候選，避免 prompt 過長。 */
const CONSOLIDATE_CANDIDATE_LIMIT = DEFAULT_CANDIDATE_LIMIT;

const argsSchema = z.object({
  scope: z.enum(CONSOLIDATE_SCOPES).default("project").describe("要整理的知識範圍"),
  projectPath: z.string().min(1).optional().describe("專案路徑；省略時依環境與 cwd 解析"),
});

function signalScopeClause(
  scope: ConsolidateScope,
  projectId: string | null,
): { sql: string; params: string[] } {
  if (scope === "global") return { sql: "scope = 'global'", params: [] };
  if (scope === "project") {
    return { sql: "scope = 'project' AND project_id = ?", params: [projectId ?? ""] };
  }
  return {
    sql: "(scope = 'global' OR (scope = 'project' AND project_id = ?))",
    params: [projectId ?? ""],
  };
}

function knowledgeScopeClause(
  scope: ConsolidateScope,
  projectId: string | null,
): { sql: string; params: string[] } {
  if (scope === "global") return { sql: "layer = 'global'", params: [] };
  if (scope === "project") {
    return { sql: "layer = 'project' AND project_id = ?", params: [projectId ?? ""] };
  }
  return {
    sql: "(layer = 'global' OR (layer = 'project' AND project_id = ?))",
    params: [projectId ?? ""],
  };
}

/** 未處理訊號在資料表裡的狀態值；與 signal_list 的 status=new 共用同一份映射。 */
const UNCONSUMED_STORED_STATUSES = storedSignalStatuses("new");

function countSignals(db: Database, scope: ConsolidateScope, projectId: string | null): number {
  const clause = signalScopeClause(scope, projectId);
  const placeholders = UNCONSUMED_STORED_STATUSES.map(() => "?").join(", ");
  const row = db
    .query<{ n: number }, string[]>(
      `SELECT COUNT(*) AS n FROM signals
       WHERE status IN (${placeholders}) AND ${clause.sql}`,
    )
    .get(...UNCONSUMED_STORED_STATUSES, ...clause.params);
  return row?.n ?? 0;
}

function countKnowledge(db: Database, scope: ConsolidateScope, projectId: string | null): number {
  const clause = knowledgeScopeClause(scope, projectId);
  const row = db
    .query<{ n: number }, string[]>(
      `SELECT COUNT(*) AS n FROM knowledge_entries
       WHERE status = 'active' AND ${clause.sql}`,
    )
    .get(...clause.params);
  return row?.n ?? 0;
}

function scopeLabel(scope: ConsolidateScope, projectId: string | null): string {
  if (scope === "global") return "global";
  if (scope === "project") return `project ${projectId ?? ""}`;
  return `all（project ${projectId ?? ""} 加 global）`;
}

function renderStaleCandidates(candidates: readonly StaleKnowledgeCandidate[]): string[] {
  if (candidates.length === 0) return ["（目前沒有超過門檻未命中的知識。）"];
  return candidates.map(
    (candidate) =>
      `- \`${candidate.knowledgeId}\`（${candidate.type}｜${candidate.layer}）：${candidate.title} — 已 ${candidate.ageDays} 天未命中（最後活動 ${candidate.lastActivityAt}）`,
  );
}

function renderIneffectiveCandidates(
  candidates: readonly IneffectiveKnowledgeCandidate[],
): string[] {
  if (candidates.length === 0) return ["（目前沒有帶入後仍被退回的低效規則。）"];
  return candidates.map((candidate) => {
    const works =
      candidate.workIds.length === 0 ? "" : `；相關工作：${candidate.workIds.join("、")}`;
    return `- \`${candidate.knowledgeId}\`（${candidate.type}）：${candidate.title} — 帶入 ${candidate.triggerCount} 個工作後仍出現${candidate.reason}${works}`;
  });
}

/** 整理知識的提示：先看訊號、既有知識與健康候選，再寫入有來源支持的內容。 */
export function renderConsolidatePrompt(input: {
  scopeLabel: string;
  signalCount: number;
  knowledgeCount: number;
  knowledgeHealth: KnowledgeHealthReport;
}): string {
  const health = input.knowledgeHealth;
  return [
    `# 整理知識（${input.scopeLabel}）`,
    "",
    `目前有 ${input.signalCount} 筆未處理訊號、${input.knowledgeCount} 筆使用中的知識。`,
    "",
    "## 步驟",
    "1. 用 signal_list 讀取未處理訊號（status: new），必要時用 transcript_search、transcript_read 找原始對話。",
    "2. 用 knowledge_search 確認是否已有相同主題；重複時用 knowledge_write 的 expectedVersion 更新，不要建立重複項目。",
    "3. 只寫有來源支持的事實；在內容註明來源訊號或對話，並用 sourceSignalIds 連結。",
    "4. 寫入後用 knowledge_read 確認版本內容；需要回溯時用 knowledge_history。",
    "5. 逐項檢視下面的健康候選，決定退役、改寫或轉成靜態檢查；候選只是統計結果，不要自動退役。",
    "",
    "## 知識健康候選",
    `以下是由 usage_events 統計出的候選（過時門檻 ${health.staleAfterDays} 天、每類最多 ${CONSOLIDATE_CANDIDATE_LIMIT} 筆），僅供決策，不會自動變更任何知識。`,
    "",
    `### 待退役的過時知識（${health.staleCount} 筆）`,
    ...renderStaleCandidates(health.staleCandidates),
    "",
    `### 建議轉為靜態檢查或驗證合約的低效規則（${health.ineffectiveCount} 筆）`,
    ...renderIneffectiveCandidates(health.ineffectiveCandidates),
    "",
    "低效規則代表只寫在知識庫的文字沒有擋住問題：優先把它們改成 .smilework/verify-contracts.json 的驗證合約或專案內的靜態檢查，讓下一個工作自動被擋下，再決定是否保留原本的知識條目。",
  ].join("\n");
}

export function registerConsolidatePrompt(server: McpServer): void {
  server.registerPrompt(
    "consolidate",
    {
      title: "整理知識",
      description: "整理訊號與對話紀錄，把有來源支持的內容寫成知識或更新既有版本。",
      argsSchema,
    },
    ({ scope, projectPath }) => {
      const text = withPromptContext((context) => {
        const project =
          scope === "global" ? null : context.tryResolveProject(projectPath);
        if (scope !== "global" && project === null) {
          throw new Error(
            "整理知識需要可解析的專案；請設定 SMILEWORK_PROJECT、在 git repo 內使用，或改用 scope=global。",
          );
        }
        const projectId = project?.projectId ?? null;
        const db = context.db();
        return renderConsolidatePrompt({
          scopeLabel: scopeLabel(scope, projectId),
          signalCount: countSignals(db, scope, projectId),
          knowledgeCount: countKnowledge(db, scope, projectId),
          knowledgeHealth: computeKnowledgeHealth(db, projectId, {
            scope,
            limit: CONSOLIDATE_CANDIDATE_LIMIT,
          }),
        });
      });
      return textPrompt(text);
    },
  );
}
