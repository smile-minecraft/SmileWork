/**
 * 工作狀態與轉移規則。值是匯出格式 v1 的六個狀態，避免資料庫與匯出格式各一套。
 */

export const WORK_STATUSES = ["open", "in_progress", "blocked", "review", "done", "cancelled"] as const;
export type WorkStatus = (typeof WORK_STATUSES)[number];

export const WORK_RESOLUTIONS = ["completed", "failed", "abandoned"] as const;
export type WorkResolution = (typeof WORK_RESOLUTIONS)[number];

export const WORK_KINDS = ["task", "plan"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

/** 工作類型只用來決定驗證閘門的預設值，不影響狀態機。 */
export const WORK_TYPES = ["feature", "bugfix", "refactor", "chore"] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export const RISK_LEVELS = ["low", "medium", "high"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const WORK_PRIORITIES = ["low", "normal", "high"] as const;
export type WorkPriority = (typeof WORK_PRIORITIES)[number];

/** done 與 cancelled 只能由結案流程進入，不在一般更新的轉移表裡。 */
export const ALLOWED_TRANSITIONS: Readonly<Record<WorkStatus, readonly WorkStatus[]>> = {
  open: ["in_progress", "blocked", "cancelled"],
  in_progress: ["blocked", "review", "cancelled"],
  blocked: ["in_progress", "cancelled"],
  review: ["in_progress", "cancelled"],
  done: [],
  cancelled: [],
};

export function canTransition(from: WorkStatus, to: WorkStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export type ReviewVerdict = "approve" | "concerns" | "reject";

export interface WorkReview {
  verdict: ReviewVerdict;
  reviewer: string;
  note?: string;
  reworkedAfterReview?: boolean;
  reviewedAt?: string;
  reviewedVersion?: number;
}

export interface AcceptanceResultItem {
  criterion: string;
  met: boolean;
  evidenceIds: string[];
}

export interface AcceptanceResults {
  recordedBy: string;
  items: AcceptanceResultItem[];
  recordedAt?: string;
}

export interface WorkItem {
  workId: string;
  projectId: string;
  kind: WorkKind;
  title: string;
  status: WorkStatus;
  resolution: WorkResolution | null;
  owner: string;
  priority: string;
  planId: string | null;
  objective: string | null;
  nonGoals: string[];
  contextRefs: string[];
  scopePaths: string[];
  acceptance: string[];
  risk: RiskLevel | null;
  /** 工作類型；舊資料為 null。 */
  workType: WorkType | null;
  /** 送審與結案是否要求先有失敗證據、修正後再通過。 */
  requireRepro: boolean;
  /** 驗證失敗次數上限；null 代表不設限。 */
  maxVerifyAttempts: number | null;
  review: WorkReview | null;
  acceptanceResults: AcceptanceResults | null;
  /** 工作所在的 git worktree 路徑；未綁定或由未載入欄位的舊路徑讀取時為 null。 */
  worktreePath?: string | null;
  /** 工作所在的 git 分支；未綁定或由未載入欄位的舊路徑讀取時為 null。 */
  branchName?: string | null;
  /** 執行該工作的子會話；未綁定租約或由未載入欄位的舊路徑讀取時為 null。 */
  workerSessionId?: string | null;
  /** 租約到期時間；未綁定租約或由未載入欄位的舊路徑讀取時為 null。 */
  leaseExpiresAt?: string | null;
  /** 結案時記錄的 commit；未結案或由未載入欄位的舊路徑讀取時為 null。 */
  completedCommit?: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}
