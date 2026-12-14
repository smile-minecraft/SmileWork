import type {
  AcceptanceResultItem,
  ReviewVerdict,
  RiskLevel,
  WorkItem,
  WorkStatus,
} from "../domain/work.ts";
import {
  CONTRACT_OVERRIDE_EXEMPTION,
  contractMatchesPath,
  matchingContracts,
  missingContractVerifications,
  verifyRunSuggestion,
  type ContractVerificationEvidence,
  type ContractsConfigError,
  type MissingContractVerification,
  type VerificationContract,
  type VerificationContractsState,
} from "../verify/contracts.ts";
import {
  DIFF_HYGIENE_EXEMPTION,
  evaluateDiffHygiene,
  SCOPE_OVERRIDE_EXEMPTION,
  type RulingText,
  type WorkspaceChanges,
} from "../verify/diff-hygiene.ts";
import type { GitWorkspaceState } from "../verify/git-state.ts";

/** 結案與審查對外回報的錯誤碼；字串值直接進工具失敗外框。 */
export const WORK_ERROR_CODES = {
  workNotFound: "WORK_NOT_FOUND",
  versionConflict: "VERSION_CONFLICT",
  acceptanceIncomplete: "ACCEPTANCE_INCOMPLETE",
  acceptanceFrozen: "ACCEPTANCE_FROZEN",
  evidenceRequired: "EVIDENCE_REQUIRED",
  reviewRequired: "REVIEW_REQUIRED",
  reviewStale: "REVIEW_STALE",
  reviewerIsOwner: "REVIEWER_IS_OWNER",
  serverEvidenceRequired: "SERVER_EVIDENCE_REQUIRED",
  serverEvidenceFailed: "SERVER_EVIDENCE_FAILED",
  serverEvidenceStale: "SERVER_EVIDENCE_STALE",
  reproEvidenceRequired: "REPRO_EVIDENCE_REQUIRED",
  contractVerificationRequired: "CONTRACT_VERIFICATION_REQUIRED",
  diffHygieneFailed: "DIFF_HYGIENE_FAILED",
  scopeViolation: "SCOPE_VIOLATION",
  baseBehindUpstream: "BASE_BEHIND_UPSTREAM",
  dependencyNotDone: "DEPENDENCY_NOT_DONE",
  invalidTransition: "INVALID_TRANSITION",
  idempotencyConflict: "IDEMPOTENCY_CONFLICT",
} as const;

export type WorkErrorCode = (typeof WORK_ERROR_CODES)[keyof typeof WORK_ERROR_CODES];

export interface GateIssue {
  code: WorkErrorCode;
  message: string;
  nextAction: string;
  data: Record<string, unknown>;
}

export interface EvidenceReference {
  evidenceId: string;
  serverIssued: boolean;
  /** 伺服器驗證的結束碼；null 表示沒有記錄（舊資料）或逾時。 */
  exitCode: number | null;
  /** verify_run 逾時時為 true；舊資料或沒有 details 時為 false。 */
  timedOut: boolean;
  /**
   * 執行 verify_run 時的工作區指紋。undefined 表示舊證據沒有記錄（視為仍然有效）；
   * null 表示記錄時無法取得指紋，在 git repo 內不算新鮮。
   */
  treeFingerprint?: string | null;
  /** 伺服器執行驗證時使用的完整指令；重現鏈要求先失敗與後通過是同一條指令。 */
  command?: string | null;
  /** verify_run 使用的 runner；非 verify_run 或舊證據為 null。 */
  runner?: string | null;
  /** verify_run 正規化後的 script。 */
  script?: string | null;
  /** verify_run 實際傳入 runner 的額外參數（已去掉執行前綴）；無法判定時為 null。 */
  args?: string[] | null;
  /**
   * verify_run 實際執行驗證的工作目錄。undefined 表示舊證據沒有記錄（合約的 cwd
   * 要求沿用寬鬆判定）；null 表示記錄時無法取得 cwd，不能滿足指定 cwd 的合約。
   */
  cwd?: string | null;
  summary?: string;
  outputPath?: string | null;
  createdAt?: string;
}

/** 閘門需要的工作區事實：git 指紋與自 baseCommit 以來的改動。 */
export interface WorkspaceSnapshot {
  git: GitWorkspaceState;
  changes: WorkspaceChanges | null;
  /** 在 git repo 內但無法檢查改動時的原因；閘門會 fail closed。 */
  changesError: string | null;
  /** 專案根目錄宣告的驗證合約；null 代表呼叫端沒有提供專案路徑。 */
  contracts: VerificationContractsState | null;
  /**
   * 這個快照對應的專案根目錄；合約要求特定 cwd 時用它解析相對路徑。
   * null／undefined 代表呼叫端沒有提供，指定 cwd 的合約會 fail closed。
   */
  root?: string | null;
}

export interface DependencyReference {
  workId: string;
  title: string;
  status: WorkStatus;
}

export interface CompletionGateInput {
  work: WorkItem;
  acceptance: readonly AcceptanceResultItem[];
  evidence: readonly EvidenceReference[];
  dependencies: readonly DependencyReference[];
  /** 省略時視為不在 git repo，只檢查不需要工作區的閘門。 */
  workspace?: WorkspaceSnapshot | null;
  rulings?: readonly RulingText[];
}

export interface ReviewGateInput {
  work: WorkItem;
  verdict: ReviewVerdict;
  reviewer: string;
  /** 呼叫工具的代理名稱；"unknown" 表示沒有宣告身分。 */
  actorName?: string;
}

/** 多個閘門同時失敗時，回報最根本的那一個；其餘放在 blockedBy。 */
const CODE_PRIORITY: Record<string, number> = {
  INVALID_TRANSITION: 0,
  ACCEPTANCE_INCOMPLETE: 1,
  EVIDENCE_REQUIRED: 2,
  DEPENDENCY_NOT_DONE: 3,
  REVIEW_REQUIRED: 4,
  REVIEWER_IS_OWNER: 4,
  REVIEW_STALE: 5,
  SERVER_EVIDENCE_REQUIRED: 6,
  SERVER_EVIDENCE_FAILED: 6,
  SERVER_EVIDENCE_STALE: 6,
  REPRO_EVIDENCE_REQUIRED: 6,
  CONTRACT_VERIFICATION_REQUIRED: 6,
  DIFF_HYGIENE_FAILED: 6,
  SCOPE_VIOLATION: 6,
  BASE_BEHIND_UPSTREAM: 6,
  WORK_NOT_FOUND: 7,
  VERSION_CONFLICT: 7,
  IDEMPOTENCY_CONFLICT: 7,
};

export function primaryIssue(issues: readonly GateIssue[]): GateIssue | null {
  let primary: GateIssue | null = null;
  for (const issue of issues) {
    const current = CODE_PRIORITY[issue.code] ?? Number.MAX_SAFE_INTEGER;
    const best = primary ? (CODE_PRIORITY[primary.code] ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    if (!primary || current < best) primary = issue;
  }
  return primary;
}

interface AcceptanceSuggestion {
  missing: string;
  reported: string;
  distance: number;
}

interface AcceptanceIndex {
  expected: string[];
  /** 與 expected 平行的陣列，記錄每一條驗收條件對到的回報結果。 */
  matches: AcceptanceResultItem[][];
  missing: string[];
  unknown: string[];
  duplicates: string[];
  unmet: string[];
  suggestions: AcceptanceSuggestion[];
}

/** 驗收字串的比對鍵：NFKC、連續空白收成一個、去掉前後空白。 */
function acceptanceKey(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

/** 以 Unicode 字元為單位計算 Levenshtein 距離，代理對不會被算成兩個字。 */
function levenshteinDistance(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  let current = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      const insertion = (current[j - 1] ?? 0) + 1;
      const deletion = (previous[j] ?? 0) + 1;
      current[j] = Math.min(substitution, insertion, deletion);
    }
    [previous, current] = [current, previous];
  }
  return previous[b.length] ?? 0;
}

/** 只為真的不一致的缺項提供距離最近的候選，距離太遠就不猜。 */
function acceptanceSuggestions(
  missing: readonly string[],
  unknown: readonly string[],
): AcceptanceSuggestion[] {
  if (unknown.length === 0) return [];

  const suggestions: AcceptanceSuggestion[] = [];
  const seen = new Set<string>();
  for (const criterion of missing) {
    if (seen.has(criterion)) continue;
    seen.add(criterion);

    const limit = criterion.length <= 2 ? 1 : Math.max(2, Math.ceil(criterion.length / 4));
    let closest: AcceptanceSuggestion | null = null;
    for (const reported of unknown) {
      const distance = levenshteinDistance(criterion, reported);
      if (distance > limit) continue;
      if (!closest || distance < closest.distance) {
        closest = { missing: criterion, reported, distance };
      }
    }
    if (closest) suggestions.push(closest);
  }
  return suggestions;
}

function buildAcceptanceIndex(
  acceptance: readonly string[],
  results: readonly AcceptanceResultItem[],
): AcceptanceIndex {
  const expected = acceptance.map((criterion) => criterion.trim());
  const keys = expected.map(acceptanceKey);
  const keyCounts = new Map<string, number>();
  for (const key of keys) keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
  const exactMatchKeys = new Set(
    [...keyCounts.entries()].filter(([, count]) => count > 1).map(([key]) => key),
  );

  const matches: AcceptanceResultItem[][] = expected.map(() => []);
  const unknown: string[] = [];
  const seenUnknown = new Set<string>();

  for (const item of results) {
    const criterion = item.criterion.trim();
    const key = acceptanceKey(item.criterion);
    let matched = false;
    for (let position = 0; position < expected.length; position++) {
      const expectedKey = keys[position]!;
      const isMatch = exactMatchKeys.has(expectedKey)
        ? criterion === expected[position]
        : key === expectedKey;
      if (isMatch) {
        matches[position]!.push(item);
        matched = true;
      }
    }
    if (!matched && !seenUnknown.has(criterion)) {
      seenUnknown.add(criterion);
      unknown.push(criterion);
    }
  }

  const missing = expected.filter((_, position) => matches[position]!.length === 0);
  const duplicates = expected.filter((_, position) => matches[position]!.length > 1);
  const unmet = expected.filter((_, position) => {
    const items = matches[position]!;
    return items.length === 1 && items[0]?.met === false;
  });

  return {
    expected,
    matches,
    missing,
    unknown,
    duplicates,
    unmet,
    suggestions: acceptanceSuggestions(missing, unknown),
  };
}

/**
 * 依工作定義的順序取出每條驗收唯一對應的結果。
 * 回傳的 criterion 保留呼叫端提供的原始字串，只有比對使用正規化 key；
 * 結案寫入與閘門共用同一套比對規則，避免通過閘門後找不到結果。
 */
export function matchAcceptanceResults(
  acceptance: readonly string[],
  results: readonly AcceptanceResultItem[],
): Array<{ criterion: string; result: AcceptanceResultItem }> {
  const index = buildAcceptanceIndex(acceptance, results);
  return index.expected.map((criterion, position) => {
    const matched = index.matches[position] ?? [];
    const [result] = matched;
    if (matched.length !== 1 || !result) {
      throw new Error(`驗收條件「${criterion}」在閘門通過後沒有唯一對應的結果。`);
    }
    return { criterion: acceptance[position]!, result };
  });
}

function completeStep(work: WorkItem, version: number): string {
  return `用 work_complete（id: ${work.workId}, expectedVersion: ${version}）結案。`;
}

function reviewThenCompleteStep(work: WorkItem, inProgressVersion: number): string {
  return `用 work_review（id: ${work.workId}, expectedVersion: ${inProgressVersion}, verdict: approve）請非 owner 的審查者記錄 approve，再${completeStep(work, inProgressVersion + 1)}`;
}

function completionAllowed(work: WorkItem): boolean {
  if (work.status === "review") return true;
  return work.status === "in_progress" && work.risk !== "high";
}

function transitionIssue(work: WorkItem): GateIssue | null {
  if (completionAllowed(work)) return null;

  if (work.status === "in_progress") {
    // 走到這裡只剩高風險工作：in_progress 直接結案只開放給非高風險。
    return {
      code: WORK_ERROR_CODES.invalidTransition,
      message: "這是高風險工作，從 in_progress 結案前需要非 owner 的審查者 approve。",
      nextAction: `先${reviewThenCompleteStep(work, work.version)}`,
      data: { currentStatus: work.status, requiredStatus: "review", risk: work.risk },
    };
  }

  const updateStep = `用 work_update（id: ${work.workId}, expectedVersion: ${work.version}）`;

  switch (work.status) {
    case "review":
      return null;
    case "open":
      return {
        code: WORK_ERROR_CODES.invalidTransition,
        message: "工作目前的狀態是 open，必須先轉到 in_progress 才能結案。",
        nextAction:
          work.risk === "high"
            ? `先${updateStep}把工作轉到 in_progress，再${reviewThenCompleteStep(work, work.version + 1)}`
            : `先${updateStep}把工作轉到 in_progress，再${completeStep(work, work.version + 1)}`,
        data: { currentStatus: work.status, requiredStatus: "in_progress" },
      };
    case "blocked":
      return {
        code: WORK_ERROR_CODES.invalidTransition,
        message: "工作目前的狀態是 blocked，不能直接結案。",
        nextAction:
          work.risk === "high"
            ? `先解除阻擋，並${updateStep}轉回 in_progress，再${reviewThenCompleteStep(work, work.version + 1)}`
            : `先解除阻擋，並${updateStep}轉回 in_progress，再${completeStep(work, work.version + 1)}`,
        data: { currentStatus: work.status, requiredStatus: "in_progress" },
      };
    case "done":
    case "cancelled":
      return {
        code: WORK_ERROR_CODES.invalidTransition,
        message: `工作目前的狀態是 ${work.status}，不能結案。`,
        nextAction: "工作已經在終態，不能變更；需要新工作時請另建一項。",
        data: { currentStatus: work.status },
      };
  }
}

function acceptanceIssue(index: AcceptanceIndex): GateIssue | null {
  const { missing, unknown, duplicates, unmet, suggestions } = index;
  if (missing.length === 0 && unknown.length === 0 && duplicates.length === 0 && unmet.length === 0) {
    return null;
  }

  const suggestionByMissing = new Map(
    suggestions.map((suggestion) => [suggestion.missing, suggestion]),
  );
  const orderedMissing = [
    ...missing.filter((criterion) => suggestionByMissing.has(criterion)),
    ...missing.filter((criterion) => !suggestionByMissing.has(criterion)),
  ];
  const listed = orderedMissing.slice(0, 3);

  const parts: string[] = [];
  for (const criterion of listed) {
    const suggestion = suggestionByMissing.get(criterion);
    parts.push(
      suggestion
        ? `缺少「${criterion}」；最接近的回報是「${suggestion.reported}」（差 ${suggestion.distance} 個字）`
        : `缺少「${criterion}」`,
    );
  }
  if (missing.length > listed.length) parts.push(`另有 ${missing.length - listed.length} 條缺少`);
  if (unknown.length > 0) parts.push(`有 ${unknown.length} 條不屬於這個工作`);
  if (duplicates.length > 0) parts.push(`有 ${duplicates.length} 條重複回報`);
  if (unmet.length > 0) parts.push(`有 ${unmet.length} 條未達成`);

  const actions: string[] = [];
  if (missing.length > 0) actions.push("缺少的項目先用 work_get 讀取完整驗收條件，逐項補上回報");
  if (unknown.length > 0) actions.push("不屬於工作的項目改成工作定義的驗收字串");
  if (unmet.length > 0) actions.push("未達成的項目處理到 met=true");
  if (duplicates.length > 0) actions.push("重複回報的項目只保留一筆");

  return {
    code: WORK_ERROR_CODES.acceptanceIncomplete,
    message: `驗收結果不完整：${parts.join("；")}。`,
    nextAction: `${actions.join("；")}。`,
    data: { missing, unknown, duplicates, unmet, suggestions },
  };
}

function evidenceIssue(
  index: AcceptanceIndex,
  evidence: readonly EvidenceReference[],
): GateIssue | null {
  const known = new Map(evidence.map((item) => [item.evidenceId, item]));
  const criteriaWithoutEvidence: string[] = [];
  const missingEvidenceIds: string[] = [];
  const seenMissing = new Set<string>();

  for (const [position, criterion] of index.expected.entries()) {
    const items = index.matches[position] ?? [];
    if (items.length !== 1) continue;
    const item = items[0];
    if (!item || !item.met) continue;

    if (item.evidenceIds.length === 0) {
      criteriaWithoutEvidence.push(criterion);
      continue;
    }
    for (const evidenceId of item.evidenceIds) {
      if (!known.has(evidenceId) && !seenMissing.has(evidenceId)) {
        seenMissing.add(evidenceId);
        missingEvidenceIds.push(evidenceId);
      }
    }
  }

  if (criteriaWithoutEvidence.length === 0 && missingEvidenceIds.length === 0) return null;

  return {
    code: WORK_ERROR_CODES.evidenceRequired,
    message: "已達成的驗收條件缺少可追查的證據。",
    nextAction: "先用 verify_run 或 work_update 建立證據，再把 evidenceId 填進對應的驗收結果。",
    data: { criteriaWithoutEvidence, missingEvidenceIds },
  };
}

function dependencyIssue(dependencies: readonly DependencyReference[]): GateIssue | null {
  const unfinished = dependencies.filter((dependency) => dependency.status !== "done");
  if (unfinished.length === 0) return null;

  const cancelled = unfinished.filter((dependency) => dependency.status === "cancelled");
  const pending = unfinished.filter((dependency) => dependency.status !== "cancelled");

  let nextAction = "先完成所有依賴，再重新結案。";
  if (cancelled.length > 0 && pending.length > 0) {
    nextAction = "先完成尚未完成的依賴；已取消的依賴請移除（work_update 的 removeDependsOn），或取消本項工作。";
  } else if (cancelled.length > 0) {
    nextAction = "移除已取消的依賴（work_update 的 removeDependsOn），或取消本項工作。";
  }

  return {
    code: WORK_ERROR_CODES.dependencyNotDone,
    message: `還有 ${unfinished.length} 個依賴沒有完成。`,
    nextAction,
    data: {
      dependencies: unfinished.map((dependency) => ({
        workId: dependency.workId,
        title: dependency.title,
        status: dependency.status,
      })),
      cancelled: cancelled.map((dependency) => dependency.workId),
    },
  };
}

/** 中、高風險工作需要伺服器證據；低風險（文件等非程式工作）維持輕量。 */
export function requiresServerVerification(risk: RiskLevel | null): boolean {
  return risk === "medium" || risk === "high";
}

/**
 * 成功的伺服器證據：未逾時且 exitCode 為 0。allowLegacyExitCode 時，沒有結束碼的
 * 舊證據也視為成功（結案的向下相容）；送審一律要求 exitCode 0。
 */
function isSuccessfulServerEvidence(item: EvidenceReference, allowLegacyExitCode: boolean): boolean {
  if (item.timedOut) return false;
  if (item.exitCode === 0) return true;
  return allowLegacyExitCode && item.exitCode === null;
}

function isFreshEvidence(item: EvidenceReference, git: GitWorkspaceState | null): boolean {
  if (item.treeFingerprint === undefined) return true;
  if (!git || !git.isGitRepo) return true;
  return git.treeFingerprint !== null && item.treeFingerprint === git.treeFingerprint;
}

function evidenceBrief(item: EvidenceReference): Record<string, unknown> {
  return {
    evidenceId: item.evidenceId,
    summary: item.summary ?? null,
    exitCode: item.exitCode,
    timedOut: item.timedOut,
    outputPath: item.outputPath ?? null,
  };
}

export interface ServerEvidenceGateOptions {
  /** 用在訊息裡的動作，例如「結案」或「送審」。 */
  action: string;
  allowLegacyExitCode: boolean;
}

/** 伺服器證據閘門：必須存在、至少一筆成功，而且是在目前的工作區上跑出來的。 */
export function serverEvidenceIssues(
  risk: RiskLevel | null,
  evidence: readonly EvidenceReference[],
  git: GitWorkspaceState | null,
  options: ServerEvidenceGateOptions,
): GateIssue[] {
  if (!requiresServerVerification(risk)) return [];

  const serverEvidence = evidence.filter((item) => item.serverIssued);
  if (serverEvidence.length === 0) {
    return [
      {
        code: WORK_ERROR_CODES.serverEvidenceRequired,
        message: `${risk === "high" ? "高" : "中"}風險工作${options.action}前需要至少一個伺服器簽發的證據。`,
        nextAction: `先用 verify_run 取得 serverIssued 證據，再重新${options.action}。`,
        data: { risk },
      },
    ];
  }

  const passing = serverEvidence.filter((item) =>
    isSuccessfulServerEvidence(item, options.allowLegacyExitCode),
  );
  if (passing.length === 0) {
    const latest = serverEvidence[serverEvidence.length - 1]!;
    return [
      {
        code: WORK_ERROR_CODES.serverEvidenceFailed,
        message: `伺服器證據存在，但全部失敗或逾時，不能支撐${options.action}。`,
        nextAction: `讀 latestFailed.outputPath 找出失敗原因，修正後重新執行 verify_run，取得 exitCode 0 且未逾時的證據再${options.action}。`,
        data: {
          risk,
          latestFailed: evidenceBrief(latest),
          failedEvidenceIds: serverEvidence.map((item) => item.evidenceId),
        },
      },
    ];
  }

  if (!passing.some((item) => isFreshEvidence(item, git))) {
    const latest = passing[passing.length - 1]!;
    return [
      {
        code: WORK_ERROR_CODES.serverEvidenceStale,
        message:
          git?.treeFingerprint === null
            ? "無法取得目前工作區的 git 指紋，不能確認伺服器證據仍然有效。"
            : `成功的伺服器證據之後工作區已經變動，證據不再對應目前的程式碼，不能${options.action}。`,
        nextAction: `在目前的工作區重新執行 verify_run，取得新的成功證據後再${options.action}。`,
        data: {
          risk,
          currentTreeFingerprint: git?.treeFingerprint ?? null,
          currentGitHead: git?.gitHead ?? null,
          latestPassing: {
            ...evidenceBrief(latest),
            treeFingerprint: latest.treeFingerprint ?? null,
          },
        },
      },
    ];
  }

  return [];
}

const MAX_REPORTED_FINDINGS = 20;
const MAX_REPORTED_PATHS = 50;

/** ruling 的 decision 或 rationale 提到指定關鍵字就視為豁免，大小寫不敏感。 */
export function rulingMentions(rulings: readonly RulingText[], needle: string): boolean {
  const target = needle.toLowerCase();
  return rulings.some((ruling) =>
    `${ruling.decision}\n${ruling.rationale}`.toLowerCase().includes(target),
  );
}

/** 重現鏈的豁免關鍵字；寫在 ruling 的 decision 或 rationale 即可放行。 */
export const REPRO_OVERRIDE_EXEMPTION = "repro-override";

/** 驗收條件凍結的解鎖關鍵字；寫在 ruling 的 decision 或 rationale 才放行變更。 */
export const ACCEPTANCE_CHANGE_KEYWORD = "acceptance-change";

export type ReproGateReason =
  | "missing-failing-evidence"
  | "no-matching-pass"
  | "unchanged-tree"
  | "stale-pass"
  | "pass-overridden";

export interface ReproGateOptions {
  /** 用在訊息裡的動作，例如「送審」或「結案」。 */
  action: string;
  /** 工作區 git 狀態；不是 git repo 或沒有快照時只檢查指令與先後順序。 */
  git: GitWorkspaceState | null;
}

/** 可用的失敗證據：伺服器簽發、未逾時、結束碼非 0。 */
function isReproFailure(item: EvidenceReference): boolean {
  return item.serverIssued && !item.timedOut && item.exitCode !== null && item.exitCode !== 0;
}

/** 可用的通過證據：伺服器簽發、未逾時、結束碼 0。 */
function isReproPass(item: EvidenceReference): boolean {
  return item.serverIssued && !item.timedOut && item.exitCode === 0;
}

function sameVerificationCommand(left: EvidenceReference, right: EvidenceReference): boolean {
  const command = left.command?.trim();
  return command !== undefined && command !== "" && command === right.command?.trim();
}

/** 在 git repo 內要求失敗與通過證據的工作區指紋不同，代表程式碼真的改過。 */
function reproTreeChanged(
  failure: EvidenceReference,
  pass: EvidenceReference,
  git: GitWorkspaceState | null,
): boolean {
  if (git?.isGitRepo !== true) return true;
  if (typeof failure.treeFingerprint !== "string" || typeof pass.treeFingerprint !== "string") {
    return false;
  }
  return failure.treeFingerprint !== pass.treeFingerprint;
}

/** 通過證據在送出閘門時是否仍然對得上目前的工作區。 */
type PassFreshness = "current" | "stale-pass" | "pass-overridden";

/**
 * 通過之後的新鮮度：同一條指令不能有更晚的驗證蓋過這筆通過，而且在 git repo 內
 * 通過時的指紋必須就是目前的工作區指紋，否則等於拿舊的通過證據放行。
 */
function passFreshness(
  evidence: readonly EvidenceReference[],
  passIndex: number,
  git: GitWorkspaceState | null,
): PassFreshness {
  const pass = evidence[passIndex]!;
  if (evidence.slice(passIndex + 1).some((later) => sameVerificationCommand(pass, later))) {
    return "pass-overridden";
  }
  if (git?.isGitRepo !== true) return "current";
  if (typeof pass.treeFingerprint !== "string") return "stale-pass";
  if (git.treeFingerprint === null || pass.treeFingerprint !== git.treeFingerprint) {
    return "stale-pass";
  }
  return "current";
}

const REPRO_MESSAGES: Record<ReproGateReason, string> = {
  "missing-failing-evidence":
    "requireRepro 開啟：還沒有伺服器簽發的失敗證據（exitCode 非 0、非逾時）。",
  "no-matching-pass": "requireRepro 開啟：失敗證據之後沒有同一條指令通過的伺服器證據。",
  "unchanged-tree":
    "requireRepro 開啟：失敗與通過證據的工作區指紋相同，程式碼沒有被改過，不能算重現。",
  "stale-pass":
    "requireRepro 開啟：通過證據之後工作區又變動了，通過時的指紋已經不是目前的工作區。",
  "pass-overridden":
    "requireRepro 開啟：通過證據之後又跑了同一條指令的驗證，最後一筆不是通過。",
};

/**
 * Red-Green 驗證鏈：requireRepro 的工作在送審與結案前，必須有同一條指令
 * 先失敗、改過程式碼後再通過的伺服器證據；ruling 寫明 repro-override 可豁免。
 */
export function reproEvidenceIssues(
  requireRepro: boolean,
  evidence: readonly EvidenceReference[],
  rulings: readonly RulingText[],
  options: ReproGateOptions,
): GateIssue[] {
  if (!requireRepro) return [];
  if (rulingMentions(rulings, REPRO_OVERRIDE_EXEMPTION)) return [];

  const failingCommands = new Set<string>();
  const passingCommands = new Set<string>();
  let sawUnchangedTree = false;
  let sawStalePass = false;
  let sawOverriddenPass = false;

  for (let index = 0; index < evidence.length; index++) {
    const failure = evidence[index]!;
    if (!isReproFailure(failure)) continue;
    const command = failure.command?.trim();
    if (command) failingCommands.add(command);
    for (let later = index + 1; later < evidence.length; later++) {
      const pass = evidence[later]!;
      if (!isReproPass(pass)) continue;
      const passCommand = pass.command?.trim();
      if (passCommand) passingCommands.add(passCommand);
      if (!sameVerificationCommand(failure, pass)) continue;
      if (!reproTreeChanged(failure, pass, options.git)) {
        sawUnchangedTree = true;
        continue;
      }
      // 只有仍然對得上目前工作區的通過證據才能放行；其餘繼續找下一組。
      const freshness = passFreshness(evidence, later, options.git);
      if (freshness === "current") return [];
      if (freshness === "pass-overridden") sawOverriddenPass = true;
      else sawStalePass = true;
    }
  }

  const reason: ReproGateReason =
    failingCommands.size === 0
      ? "missing-failing-evidence"
      : sawOverriddenPass
        ? "pass-overridden"
        : sawStalePass
          ? "stale-pass"
          : sawUnchangedTree
            ? "unchanged-tree"
            : "no-matching-pass";

  return [
    {
      code: WORK_ERROR_CODES.reproEvidenceRequired,
      message: REPRO_MESSAGES[reason],
      nextAction: `先執行 verify_run 留下失敗證據，修正後用相同的 runner／script／args 再跑一次取得 exitCode 0 的證據（工作區指紋必須改變），再${options.action}；確實無法在本機重現時，用 work_update 的 ruling 證據寫明理由，並在 decision 或 rationale 寫出 ${REPRO_OVERRIDE_EXEMPTION}。`,
      data: {
        requireRepro: true,
        reason,
        action: options.action,
        failingCommands: [...failingCommands],
        passingCommands: [...passingCommands],
      },
    },
  ];
}

/** diff 衛生與 scopePaths 閘門；不是 git repo 時不檢查。 */
export function diffHygieneIssues(
  workspace: WorkspaceSnapshot | null | undefined,
  scopePaths: readonly string[],
  rulings: readonly RulingText[],
): GateIssue[] {
  if (!workspace || !workspace.git.isGitRepo) return [];
  if (workspace.changes === null) {
    return [
      {
        code: WORK_ERROR_CODES.diffHygieneFailed,
        message: `無法檢查工作區的改動：${workspace.changesError ?? "git 指令失敗"}。`,
        nextAction: "確認專案是可讀取的 git repo（git status、git diff 可以正常執行）後再試一次。",
        data: { reason: workspace.changesError },
      },
    ];
  }

  const result = evaluateDiffHygiene(workspace.changes, { scopePaths, rulings });
  if (result.staleBase !== undefined) {
    const stale = result.staleBase;
    return [
      {
        code: WORK_ERROR_CODES.baseBehindUpstream,
        message: `審查基準落後受信任上游 ${stale.upstreamRef}；目前 ${stale.scopeViolations.length + stale.findings.length} 個阻擋項目只來自上游。`,
        nextAction: `用 work_update（refreshBaseCommit: true）把基準前進到 ${stale.upstreamRef} 的 merge-base，再重新送審或結案；若檔案其實被本工作改過，請修正 scopePaths 或記錄 scope-override。`,
        data: {
          previousBaseRef: stale.previousBaseRef,
          baseRef: stale.baseRef,
          baseSource: workspace.changes.baseSource,
          upstreamRef: stale.upstreamRef,
          scopeViolations: stale.scopeViolations.slice(0, MAX_REPORTED_PATHS),
          scopeViolationsTotal: stale.scopeViolations.length,
          findings: stale.findings.slice(0, MAX_REPORTED_FINDINGS),
          findingsTotal: stale.findings.length,
        },
      },
    ];
  }

  const issues: GateIssue[] = [];
  if (result.findings.length > 0) {
    const rules = [...new Set(result.findings.map((finding) => finding.rule))];
    issues.push({
      code: WORK_ERROR_CODES.diffHygieneFailed,
      message: `改動新增了 ${result.findings.length} 處繞過規則或跳過測試的寫法（${rules.join("、")}）。`,
      nextAction: `移除這些寫法並修正根因；確實必要的例外，用 work_update 的 ruling 證據記錄理由並在 decision 寫出規則名稱（例如 ${rules[0]}）或 ${DIFF_HYGIENE_EXEMPTION}。`,
      data: {
        rules,
        findings: result.findings.slice(0, MAX_REPORTED_FINDINGS),
        findingsTotal: result.findings.length,
        baseRef: workspace.changes.baseRef,
        baseSource: workspace.changes.baseSource,
      },
    });
  }
  if (result.scopeViolations.length > 0) {
    issues.push({
      code: WORK_ERROR_CODES.scopeViolation,
      message: `有 ${result.scopeViolations.length} 個改動檔案不在工作的 scopePaths 內。`,
      nextAction: `還原範圍外的改動，或用 work_update 擴充 scopePaths；確實需要跨範圍時，用 ruling 證據記錄理由並寫出 ${SCOPE_OVERRIDE_EXEMPTION}。`,
      data: {
        scopeViolations: result.scopeViolations.slice(0, MAX_REPORTED_PATHS),
        scopeViolationsTotal: result.scopeViolations.length,
        scopePaths: [...scopePaths],
        baseRef: workspace.changes.baseRef,
        baseSource: workspace.changes.baseSource,
      },
    });
  }
  return issues;
}

/** 合約閘門只需要工作的識別碼與範圍，讓 crud 的 WorkView 也能直接帶入。 */
export interface ContractGateWork {
  workId: string;
  scopePaths: readonly string[];
}

export interface ContractGateInput {
  work: ContractGateWork;
  /** 省略或沒有合約狀態時不檢查合約。 */
  workspace?: WorkspaceSnapshot | null;
  evidence: readonly EvidenceReference[];
  rulings: readonly RulingText[];
  /** 用在訊息裡的動作，例如「送審」或「結案」。 */
  action: string;
}

/** 合約命中但被 contract-override ruling 豁免時要寫進稽核事件的內容。 */
export interface ContractOverrideRecord {
  configPath: string;
  contracts: string[];
  matchedPaths: string[];
  /** 設定檔格式錯誤而被豁免時的原因；正常合約為 null。 */
  configError: string | null;
  action: string;
  ruling: RulingText;
}

interface ContractEvaluation {
  state: VerificationContractsState;
  matched: VerificationContract[];
  matchedPaths: string[];
  missing: MissingContractVerification[];
  configError: ContractsConfigError | null;
  workspaceProblem: string | null;
  overrideRuling: RulingText | null;
}

const MAX_CONTRACT_SUGGESTIONS = 5;

/** 合約豁免沿用 ruling 的 decision／rationale 關鍵字慣例。 */
function findContractOverrideRuling(rulings: readonly RulingText[]): RulingText | null {
  const target = CONTRACT_OVERRIDE_EXEMPTION.toLowerCase();
  return (
    rulings.find((ruling) =>
      `${ruling.decision}\n${ruling.rationale}`.toLowerCase().includes(target),
    ) ?? null
  );
}

/** git repo 內無法確認改動或指紋時 fail closed；不是 git repo 時只比對 scopePaths。 */
function contractWorkspaceProblem(workspace: WorkspaceSnapshot): string | null {
  if (!workspace.git.isGitRepo) return null;
  if (workspace.changes === null) {
    return `無法取得工作區的改動：${workspace.changesError ?? "git 指令失敗"}`;
  }
  if (workspace.git.treeFingerprint === null) {
    return "無法取得目前工作區的 git 指紋，不能確認合約驗證證據仍然有效";
  }
  return null;
}

function contractEvidence(
  evidence: readonly EvidenceReference[],
): ContractVerificationEvidence[] {
  return evidence.map((item) => ({
    evidenceId: item.evidenceId,
    serverIssued: item.serverIssued,
    passed: item.exitCode === 0 && !item.timedOut,
    treeFingerprint: item.treeFingerprint,
    cwd: item.cwd,
    runner: item.runner ?? null,
    script: item.script ?? null,
    args: item.args ?? null,
  }));
}

function evaluateContracts(input: ContractGateInput): ContractEvaluation | null {
  const workspace = input.workspace;
  const state = workspace?.contracts ?? null;
  if (!workspace || !state) return null;

  const overrideRuling = findContractOverrideRuling(input.rulings);
  if (!state.ok) {
    return {
      state,
      matched: [],
      matchedPaths: [],
      missing: [],
      configError: state.error,
      workspaceProblem: null,
      overrideRuling,
    };
  }
  if (state.contracts.length === 0) return null;

  const candidates = [
    ...new Set([...(workspace.changes?.files ?? []), ...input.work.scopePaths]),
  ];
  const matched = matchingContracts(state.contracts, candidates);
  const matchedPaths = candidates.filter((path) =>
    matched.some((contract) => contractMatchesPath(contract, path)),
  );
  const workspaceProblem = contractWorkspaceProblem(workspace);
  const missing =
    workspaceProblem === null
      ? missingContractVerifications(
          matched,
          contractEvidence(input.evidence),
          workspace.git.treeFingerprint,
          { root: workspace.root ?? null },
        )
      : [];

  return {
    state,
    matched,
    matchedPaths,
    missing,
    configError: null,
    workspaceProblem,
    overrideRuling,
  };
}

function describeMissingVerification(item: MissingContractVerification): string {
  const script = item.script === "" ? "" : ` ${item.script}`;
  const args = item.args.length === 0 ? "" : ` ${item.args.join(" ")}`;
  return `${item.contract}：${item.runner}${script}${args}`;
}

function contractConfigIssue(evaluation: ContractEvaluation): GateIssue {
  const error = evaluation.configError!;
  const issues = error.issues.slice(0, MAX_CONTRACT_SUGGESTIONS);
  return {
    code: WORK_ERROR_CODES.contractVerificationRequired,
    message: `專案的驗證合約設定檔無法使用：${error.reason}`,
    nextAction: `修正 ${error.configPath}（version 1，且只能使用白名單 runner／script／args）：${issues.join("；") || "檢查 JSON 格式"}；修正後重新嘗試。`,
    data: {
      configPath: error.configPath,
      reason: error.reason,
      issues: error.issues,
    },
  };
}

function contractWorkspaceIssue(evaluation: ContractEvaluation): GateIssue {
  return {
    code: WORK_ERROR_CODES.contractVerificationRequired,
    message: `專案宣告了驗證合約，但${evaluation.workspaceProblem}。`,
    nextAction: `確認專案是可正常讀取的 git repo（git status、git diff 可以執行）後再試一次；確實無法檢查時，用 ruling 寫明理由並在 decision 或 rationale 寫出 ${CONTRACT_OVERRIDE_EXEMPTION}。`,
    data: {
      configPath: evaluation.state.configPath,
      workspaceProblem: evaluation.workspaceProblem,
      contracts: evaluation.state.ok
        ? evaluation.state.contracts.map((contract) => contract.name)
        : [],
    },
  };
}

function contractMissingIssue(evaluation: ContractEvaluation, input: ContractGateInput): GateIssue {
  const { missing } = evaluation;
  const names = [...new Set(missing.map((item) => item.contract))];
  const listed = missing.slice(0, MAX_CONTRACT_SUGGESTIONS).map(describeMissingVerification);
  const more = missing.length > listed.length ? `；另有 ${missing.length - listed.length} 項` : "";
  const suggestions: ReturnType<typeof verifyRunSuggestion>[] = [];
  const seenSuggestions = new Set<string>();
  for (const item of missing) {
    const key = JSON.stringify([item.runner, item.script, item.args]);
    if (seenSuggestions.has(key)) continue;
    seenSuggestions.add(key);
    suggestions.push(verifyRunSuggestion(input.work.workId, item));
    if (suggestions.length >= MAX_CONTRACT_SUGGESTIONS) break;
  }

  return {
    code: WORK_ERROR_CODES.contractVerificationRequired,
    message: `改動命中 ${names.join("、")} 的驗證合約，但缺少目前工作區上通過的伺服器證據：${listed.join("；")}${more}。`,
    nextAction: `先用 verify_run 補跑缺少的驗證（${suggestions.map((item) => JSON.stringify(item)).join("；")}），取得 serverIssued 且 exitCode 0 的證據後再${input.action}；確實無法執行時，用 work_update 的 ruling 證據寫明理由，並在 decision 或 rationale 寫出 ${CONTRACT_OVERRIDE_EXEMPTION}。`,
    data: {
      configPath: evaluation.state.configPath,
      contracts: names,
      matchedPaths: evaluation.matchedPaths.slice(0, MAX_REPORTED_PATHS),
      missing: missing.map((item) => ({
        contract: item.contract,
        runner: item.runner,
        script: item.script,
        args: item.args,
      })),
      verifyRunSuggestions: suggestions,
      currentTreeFingerprint: input.workspace?.git.treeFingerprint ?? null,
    },
  };
}

/**
 * 路徑連動驗證合約閘門：設定了 `.smilework/verify-contracts.json` 的專案，
 * 只要改動檔案或 scopePaths 命中合約 paths，就要求在目前工作區上具備對應的
 * serverIssued 通過證據。設定檔壞掉時 fail closed；ruling 寫明 contract-override 可豁免。
 */
export function evaluateContractGate(input: ContractGateInput): GateIssue[] {
  const evaluation = evaluateContracts(input);
  if (!evaluation) return [];
  if (evaluation.overrideRuling) return [];
  if (evaluation.configError) return [contractConfigIssue(evaluation)];
  if (evaluation.workspaceProblem) return [contractWorkspaceIssue(evaluation)];
  if (evaluation.matched.length === 0 || evaluation.missing.length === 0) return [];
  return [contractMissingIssue(evaluation, input)];
}

/**
 * 回傳本次豁免的稽核內容；只有真的靠 ruling 繞過阻擋時才記一筆。
 * 合約都正常通過（沒有設定錯誤、工作區問題或缺證據）時，ruling 只是留著，
 * 不算豁免，因此回 null。
 */
export function contractOverrideRecord(
  input: ContractGateInput,
): ContractOverrideRecord | null {
  const evaluation = evaluateContracts(input);
  if (!evaluation || !evaluation.overrideRuling) return null;
  const bypassed =
    evaluation.configError !== null ||
    evaluation.workspaceProblem !== null ||
    evaluation.missing.length > 0;
  if (!bypassed) return null;
  return {
    configPath: evaluation.state.configPath,
    contracts: [...new Set(evaluation.matched.map((contract) => contract.name))],
    matchedPaths: [...evaluation.matchedPaths],
    configError: evaluation.configError?.reason ?? null,
    action: input.action,
    ruling: evaluation.overrideRuling,
  };
}

/** 低風險免審查不能繞過目前在這個版本上仍然有效的 reject。 */
function rejectedReviewIssue(work: WorkItem): GateIssue | null {
  if (work.risk === "high") return null;

  const review = work.review;
  if (!review || review.verdict !== "reject") return null;
  if (review.reviewedVersion === undefined || review.reviewedVersion < work.version) return null;

  return {
    code: WORK_ERROR_CODES.reviewRequired,
    message: "最近一次審查的結論是 reject，不能直接結案。",
    nextAction: "先處理審查意見，再由審查者用 work_review 記錄新的 approve 或 concerns 結論。",
    data: {
      verdict: review.verdict,
      reviewer: review.reviewer,
      reviewedVersion: review.reviewedVersion,
      currentVersion: work.version,
    },
  };
}

function highRiskReviewIssues(work: WorkItem): GateIssue[] {
  if (work.risk !== "high") return [];

  const issues: GateIssue[] = [];
  const review = work.review;

  if (!review) {
    issues.push({
      code: WORK_ERROR_CODES.reviewRequired,
      message: "這是高風險工作，結案前需要非 owner 的 approve。",
      nextAction: "請非 owner 的審查者用 work_review 記錄 approve 後再結案。",
      data: { risk: work.risk },
    });
  } else if (review.verdict !== "approve") {
    issues.push({
      code: WORK_ERROR_CODES.reviewRequired,
      message: `高風險工作的審查結論是 ${review.verdict}，不是 approve。`,
      nextAction: "處理審查意見後，請非 owner 的審查者重新記錄 approve。",
      data: { verdict: review.verdict, reviewer: review.reviewer, note: review.note ?? null },
    });
  } else if (review.reviewer.trim() === work.owner.trim()) {
    issues.push({
      code: WORK_ERROR_CODES.reviewerIsOwner,
      message: "高風險工作的 approve 不能由 owner 自己記錄。",
      nextAction: "請非 owner 的審查者重新記錄 approve。",
      data: { owner: work.owner, reviewer: review.reviewer },
    });
  } else if (review.reviewedVersion === undefined || review.reviewedVersion < work.version) {
    issues.push({
      code: WORK_ERROR_CODES.reviewStale,
      message: "工作內容在審查之後已經變動，原本的 approve 已經失效。",
      nextAction: "請審查者針對目前版本重新記錄 approve。",
      data: { reviewedVersion: review.reviewedVersion ?? null, currentVersion: work.version },
    });
  }

  return issues;
}

/** 結案閘門：狀態、驗收、證據、依賴、高風險審查，以及中高風險的伺服器證據與 diff 衛生。 */
export function evaluateCompletionGates(input: CompletionGateInput): GateIssue[] {  const issues: GateIssue[] = [];
  const transition = transitionIssue(input.work);
  if (transition) issues.push(transition);

  const index = buildAcceptanceIndex(input.work.acceptance, input.acceptance);
  const acceptance = acceptanceIssue(index);
  if (acceptance) issues.push(acceptance);

  const evidence = evidenceIssue(index, input.evidence);
  if (evidence) issues.push(evidence);

  const dependency = dependencyIssue(input.dependencies);
  if (dependency) issues.push(dependency);

  const rejected = rejectedReviewIssue(input.work);
  if (rejected) issues.push(rejected);

  issues.push(...highRiskReviewIssues(input.work));

  if (requiresServerVerification(input.work.risk)) {
    issues.push(
      ...serverEvidenceIssues(input.work.risk, input.evidence, input.workspace?.git ?? null, {
        action: "結案",
        allowLegacyExitCode: true,
      }),
    );
    issues.push(...diffHygieneIssues(input.workspace, input.work.scopePaths, input.rulings ?? []));
  }

  issues.push(
    ...evaluateContractGate({
      work: input.work,
      workspace: input.workspace,
      evidence: input.evidence,
      rulings: input.rulings ?? [],
      action: "結案",
    }),
  );

  issues.push(
    ...reproEvidenceIssues(
      input.work.requireRepro,
      input.evidence,
      input.rulings ?? [],
      { action: "結案", git: input.workspace?.git ?? null },
    ),
  );
  return issues;
}

function reviewTransitionIssue(work: WorkItem): GateIssue | null {
  if (work.status === "in_progress" || work.status === "review") return null;

  let nextAction: string;
  switch (work.status) {
    case "open":
      nextAction = "先用 work_update 把工作轉到 in_progress，再記錄審查。";
      break;
    case "blocked":
      nextAction = "先解除阻擋並轉回 in_progress，再記錄審查。";
      break;
    case "done":
    case "cancelled":
      nextAction = "工作已經在終態，不能變更；需要新工作時請另建一項。";
      break;
  }

  return {
    code: WORK_ERROR_CODES.invalidTransition,
    message: `工作目前的狀態是 ${work.status}，只有 in_progress 或 review 狀態可以記錄審查。`,
    nextAction,
    data: { currentStatus: work.status, allowedStatuses: ["in_progress", "review"] },
  };
}

/** 審查閘門：in_progress 或 review 才能記錄審查，owner 不能 approve 自己的工作。 */
export function evaluateReviewGates(input: ReviewGateInput): GateIssue[] {
  const issues: GateIssue[] = [];
  const transition = reviewTransitionIssue(input.work);
  if (transition) issues.push(transition);

  const owner = input.work.owner.trim();
  const actorName = input.actorName?.trim() ?? "unknown";
  const actorIsOwner = actorName !== "unknown" && actorName === owner;
  if (input.verdict === "approve" && (input.reviewer.trim() === owner || actorIsOwner)) {
    issues.push({
      code: WORK_ERROR_CODES.reviewerIsOwner,
      message: actorIsOwner
        ? "呼叫者就是 owner，不能 approve 自己的工作（reviewer 欄位不能代替真正的審查者身分）。"
        : "owner 不能 approve 自己的工作。",
      nextAction: "請非 owner 的審查者以自己的身分記錄 approve；owner 只能記錄 concerns 或 reject。",
      data: { owner: input.work.owner, reviewer: input.reviewer, actor: actorName },
    });
  }

  return issues;
}
