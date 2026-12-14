import type { Database } from "bun:sqlite";
import type { ZodType } from "zod";
import {
  ALLOWED_TRANSITIONS,
  canTransition,
  WORK_TYPES,
  type AcceptanceResults,
  type Actor,
  type ProjectContext,
  type RiskLevel,
  type WorkKind,
  type WorkPriority,
  type WorkResolution,
  type WorkReview,
  type WorkStatus,
  type WorkType,
} from "../domain/index.ts";
import { updateVersionedRow } from "../db/optimistic.ts";
import { withImmediateTransaction } from "../db/transaction.ts";
import { findRelevantKnowledge, type RelevantKnowledge } from "../knowledge/relevant.ts";
import { isProjectResolutionError } from "../mcp/context.ts";
import type { ToolContext } from "../mcp/types.ts";
import { computeBaseCommitRefresh, type BaseCommitRefresh } from "../verify/diff-hygiene.ts";
import { gitHeadFor } from "../project/git.ts";
import { canonicalJson } from "../shared/canonical.ts";
import { ERROR_CODES, SmileworkError } from "../shared/errors.ts";
import { newId, sha256Hex } from "../shared/hash.ts";
import { ok, type ToolResult } from "../shared/result.ts";
import {
  parseStoredJson,
  parseStoredStringArray,
  parseStoredToolResult,
  type StoredJsonRef,
} from "../shared/stored-json.ts";
import { nowIso } from "../shared/time.ts";
import {
  loadWorkContinuity,
  renderContinuitySections,
  type WorkHandoff,
  type WorkRuling,
} from "./continuity.ts";
import {
  contractOverrideRecord,
  diffHygieneIssues,
  evaluateContractGate,
  primaryIssue,
  reproEvidenceIssues,
  rulingMentions,
  serverEvidenceIssues,
  ACCEPTANCE_CHANGE_KEYWORD,
  REPRO_OVERRIDE_EXEMPTION,
  type GateIssue,
  type WorkspaceSnapshot,
} from "./gates.ts";
import { captureWorkspaceSnapshot, loadEvidenceReferences, resolveWorkRoot } from "./lifecycle.ts";

/** 工作工具對外承諾的錯誤碼；其他工具的錯誤碼留在各自的模組。 */
export const WORK_ERROR_CODES = {
  validation: "VALIDATION_ERROR",
  projectUnresolved: "PROJECT_UNRESOLVED",
  workNotFound: "WORK_NOT_FOUND",
  versionConflict: "VERSION_CONFLICT",
  dependencyCycle: "DEPENDENCY_CYCLE",
  invalidTransition: "INVALID_TRANSITION",
  idempotencyConflict: "IDEMPOTENCY_CONFLICT",
  workAlreadyClaimed: "WORK_ALREADY_CLAIMED",
  acceptanceFrozen: "ACCEPTANCE_FROZEN",
  baseRefreshNotAllowed: "BASE_REFRESH_NOT_ALLOWED",
} as const;

/** work_update 回應中每筆證據 output 的字元上限；完整內容留在資料庫，work_get 會回傳。 */
export const UPDATE_RESPONSE_OUTPUT_LIMIT = 500;

type SqlValue = string | number | boolean | null;

export interface WorkView {
  id: string;
  projectId: string;
  kind: WorkKind;
  parentId: string | null;
  title: string;
  objective: string | null;
  nonGoals: string[];
  contextRefs: string[];
  scopePaths: string[];
  acceptance: string[];
  status: WorkStatus;
  resolution: WorkResolution | null;
  risk: RiskLevel | null;
  /** 工作類型；舊資料為 null。 */
  workType: WorkType | null;
  /** 送審與結案是否要求先有失敗證據、修正後再通過。 */
  requireRepro: boolean;
  /** 驗證失敗次數上限；null 代表不設限。 */
  maxVerifyAttempts: number | null;
  priority: string;
  labels: string[];
  owner: string;
  dependsOn: string[];
  review: WorkReview | null;
  acceptanceResults: AcceptanceResults | null;
  /** 工作審查比較基準；建立時為 git HEAD，可用 refreshBaseCommit 前進到上游 merge-base。 */
  baseCommit: string | null;
  /** 工作所在的 git worktree 路徑；未綁定為 null。 */
  worktreePath: string | null;
  /** 工作所在的 git 分支；未綁定為 null。 */
  branchName: string | null;
  /** 認領租約所屬的子會話；未綁定租約為 null。 */
  workerSessionId: string | null;
  /** 認領租約到期時間（ISO 字串）；未綁定租約為 null。 */
  leaseExpiresAt: string | null;
  /** 結案時記錄的 commit；未結案為 null。 */
  completedCommit: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface EvidenceView {
  evidenceId: string;
  kind: string;
  actor: string;
  actorModel: string | null;
  summary: string;
  command: string | null;
  output: string | null;
  outputPath: string | null;
  url: string | null;
  path: string | null;
  sha256: string | null;
  exitCode: number | null;
  durationMs: number | null;
  serverIssued: boolean;
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface DependencySummary {
  id: string;
  title: string;
  status: WorkStatus;
}

interface WorkRow {
  work_id: string;
  project_id: string;
  kind: string;
  title: string;
  status: string;
  resolution: string | null;
  owner: string;
  priority: string;
  plan_id: string | null;
  objective: string | null;
  non_goals: string;
  context_refs: string;
  scope_paths: string;
  acceptance: string;
  risk: string | null;
  work_type: string | null;
  require_repro: number;
  max_verify_attempts: number | null;
  review: string | null;
  reviewed_version: number | null;
  acceptance_results: string | null;
  base_commit: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  worker_session_id: string | null;
  lease_expires_at: string | null;
  completed_commit: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  created_by_model: string | null;
  updated_by: string;
  updated_by_model: string | null;
}

interface EvidenceRow {
  evidence_id: string;
  kind: string;
  actor: string;
  actor_model: string | null;
  summary: string;
  command: string | null;
  output: string | null;
  output_path: string | null;
  url: string | null;
  path: string | null;
  sha256: string | null;
  exit_code: number | null;
  duration_ms: number | null;
  server_issued: number;
  details: string | null;
  created_at: string;
}

/**
 * work_items 目前沒有 labels 欄位，標籤先存在 metadata 的專用鍵。
 * 之後 schema 補上欄位時，再把這個相容層換掉。
 */
const LABELS_KEY_PREFIX = "work_labels:";

/** 把工具輸入換成固定錯誤碼，讓 MCP 外框不必猜測驗證失敗的原因。 */
export function parseToolInput<TOutput>(schema: ZodType<TOutput>, input: unknown): TOutput {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));
  const detail = issues
    .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
    .join("；");
  throw new SmileworkError(
    WORK_ERROR_CODES.validation,
    `輸入格式不正確：${detail}`,
    "依錯誤訊息修正參數後重新呼叫。",
    { issues },
  );
}

/** 寫入類工作工具都需要可解析的專案；解析失敗一律回 PROJECT_UNRESOLVED。 */
export function requireWorkProject(context: ToolContext): ProjectContext {
  try {
    return context.resolveProject();
  } catch (error) {
    if (error instanceof SmileworkError && isProjectResolutionError(error)) {
      throw new SmileworkError(
        WORK_ERROR_CODES.projectUnresolved,
        error.message,
        error.nextAction,
        error.data,
      );
    }
    throw error;
  }
}

function parseObject<T>(value: string | null, ref: StoredJsonRef): T | null {
  const parsed = parseStoredJson(value, ref);
  if (typeof parsed !== "object" || parsed === null) return null;
  return parsed as T;
}

function toWorkView(row: WorkRow, dependsOn: string[], labels: string[]): WorkView {
  const ref = (field: string): StoredJsonRef => ({ entity: "工作", id: row.work_id, field });
  return {
    id: row.work_id,
    projectId: row.project_id,
    kind: row.kind as WorkKind,
    parentId: row.plan_id,
    title: row.title,
    objective: row.objective,
    nonGoals: parseStoredStringArray(row.non_goals, ref("non_goals")),
    contextRefs: parseStoredStringArray(row.context_refs, ref("context_refs")),
    scopePaths: parseStoredStringArray(row.scope_paths, ref("scope_paths")),
    acceptance: parseStoredStringArray(row.acceptance, ref("acceptance")),
    status: row.status as WorkStatus,
    resolution: row.resolution as WorkResolution | null,
    risk: row.risk as RiskLevel | null,
    workType: row.work_type as WorkType | null,
    requireRepro: row.require_repro === 1,
    maxVerifyAttempts: row.max_verify_attempts,
    priority: row.priority,
    labels,
    owner: row.owner,
    dependsOn,
    review: parseObject<WorkReview>(row.review, ref("review")),
    acceptanceResults: parseObject<AcceptanceResults>(
      row.acceptance_results,
      ref("acceptance_results"),
    ),
    baseCommit: row.base_commit,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    workerSessionId: row.worker_session_id,
    leaseExpiresAt: row.lease_expires_at,
    completedCommit: row.completed_commit,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toEvidenceView(row: EvidenceRow): EvidenceView {
  return {
    evidenceId: row.evidence_id,
    kind: row.kind,
    actor: row.actor,
    actorModel: row.actor_model,
    summary: row.summary,
    command: row.command,
    output: row.output,
    outputPath: row.output_path,
    url: row.url,
    path: row.path,
    sha256: row.sha256,
    exitCode: row.exit_code,
    durationMs: row.duration_ms,
    serverIssued: row.server_issued === 1,
    details: parseObject<Record<string, unknown>>(row.details, {
      entity: "證據",
      id: row.evidence_id,
      field: "details",
    }),
    createdAt: row.created_at,
  };
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function loadDependsOn(db: Database, workIds: readonly string[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  if (workIds.length === 0) return grouped;
  const rows = db
    .query<{ work_id: string; depends_on_work_id: string }, string[]>(
      `SELECT work_id, depends_on_work_id
       FROM work_dependencies
       WHERE work_id IN (${placeholders(workIds.length)})
       ORDER BY depends_on_work_id`,
    )
    .all(...workIds);
  for (const row of rows) {
    const list = grouped.get(row.work_id) ?? [];
    list.push(row.depends_on_work_id);
    grouped.set(row.work_id, list);
  }
  return grouped;
}

function loadLabels(db: Database, workIds: readonly string[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  if (workIds.length === 0) return grouped;
  const keys = workIds.map((workId) => `${LABELS_KEY_PREFIX}${workId}`);
  const rows = db
    .query<{ key: string; value: string }, string[]>(
      `SELECT key, value FROM metadata WHERE key IN (${placeholders(keys.length)})`,
    )
    .all(...keys);
  for (const row of rows) {
    if (!row.key.startsWith(LABELS_KEY_PREFIX)) continue;
    const workId = row.key.slice(LABELS_KEY_PREFIX.length);
    grouped.set(
      workId,
      parseStoredStringArray(row.value, { entity: "工作", id: workId, field: "labels" }),
    );
  }
  return grouped;
}

/** 依識別碼批次載入工作，回傳順序與輸入一致；找不到的略過。 */
export function loadWorkViews(db: Database, workIds: readonly string[]): WorkView[] {
  if (workIds.length === 0) return [];
  const rows = db
    .query<WorkRow, string[]>(
      `SELECT * FROM work_items WHERE work_id IN (${placeholders(workIds.length)})`,
    )
    .all(...workIds);
  const byId = new Map(rows.map((row) => [row.work_id, row]));
  const dependsOn = loadDependsOn(db, workIds);
  const labels = loadLabels(db, workIds);
  const views: WorkView[] = [];
  for (const workId of workIds) {
    const row = byId.get(workId);
    if (!row) continue;
    views.push(toWorkView(row, dependsOn.get(workId) ?? [], labels.get(workId) ?? []));
  }
  return views;
}

export function getWorkView(db: Database, projectId: string, workId: string): WorkView | null {
  const row = db
    .query<WorkRow, [string, string]>(
      "SELECT * FROM work_items WHERE project_id = ? AND work_id = ?",
    )
    .get(projectId, workId);
  if (!row) return null;
  return toWorkView(
    row,
    loadDependsOn(db, [workId]).get(workId) ?? [],
    loadLabels(db, [workId]).get(workId) ?? [],
  );
}

function loadEvidence(db: Database, projectId: string, workId: string): EvidenceView[] {
  return db
    .query<EvidenceRow, [string, string]>(
      `SELECT * FROM evidence
       WHERE project_id = ? AND work_id = ?
       ORDER BY created_at, rowid`,
    )
    .all(projectId, workId)
    .map(toEvidenceView);
}

function loadDependencySummaries(db: Database, workId: string): DependencySummary[] {
  return db
    .query<{ work_id: string; title: string; status: string }, [string]>(
      `SELECT w.work_id, w.title, w.status
       FROM work_dependencies d
       JOIN work_items w ON w.work_id = d.depends_on_work_id
       WHERE d.work_id = ?
       ORDER BY d.depends_on_work_id`,
    )
    .all(workId)
    .map((row) => ({ id: row.work_id, title: row.title, status: row.status as WorkStatus }));
}

function bulletList(items: readonly string[]): string[] {
  return items.map((item) => `- ${item}`);
}

function knowledgeSummary(text: string): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return line.length > 200 ? `${line.slice(0, 197)}…` : line;
}

/** 從工作欄位產生可以直接交給執行代理的派工說明。 */
export function renderWorkBrief(
  work: WorkView,
  dependencies: readonly DependencySummary[],
  continuity?: { handoff: WorkHandoff | null; rulings: WorkRuling[] },
  relatedKnowledge: readonly RelevantKnowledge[] = [],
): string {
  const lines: string[] = [];
  lines.push(`# ${work.title}`, "");
  lines.push(`- 工作：${work.id}`);
  lines.push(`- 類型：${work.kind}`);
  lines.push(`- 狀態：${work.status}（v${work.version}）`);
  lines.push(`- 負責人：${work.owner}`);
  lines.push(`- 優先順序：${work.priority}`);
  if (work.risk !== null) lines.push(`- 風險：${work.risk}`);
  if (work.parentId !== null) lines.push(`- 上層：${work.parentId}`);
  if (work.labels.length > 0) lines.push(`- 標籤：${work.labels.join("、")}`);
  if (work.workType !== null || work.requireRepro) {
    const typeLabel = work.workType ?? "未分類";
    lines.push(
      `- 工作類型：${typeLabel}${work.requireRepro ? "（需要先失敗後通過的驗證證據）" : ""}`,
    );
  }
  if (work.maxVerifyAttempts !== null) {
    lines.push(`- 驗證失敗上限：${work.maxVerifyAttempts} 次（連續或累計）會自動轉 blocked`);
  }
  if (work.baseCommit !== null) {
    lines.push(
      `- 審查範圍：\`git diff ${work.baseCommit}\`（目前比較基準 ${work.baseCommit.slice(0, 12)}；可用 refreshBaseCommit 同步受信任上游的 merge-base）`,
    );
  }
  if (work.worktreePath !== null) lines.push(`- Worktree：\`${work.worktreePath}\``);
  if (work.branchName !== null) lines.push(`- 分支：\`${work.branchName}\``);

  lines.push("", "## 目標", "", work.objective ?? "（未填寫）");

  if (work.nonGoals.length > 0) {
    lines.push("", "## 不做的事", "", ...bulletList(work.nonGoals));
  }

  lines.push("", "## 允許修改的範圍", "");
  if (work.scopePaths.length === 0) {
    lines.push("（未填寫）");
  } else {
    lines.push(...work.scopePaths.map((path) => `- \`${path}\``));
  }

  lines.push("", "## 驗收條件", "");
  if (work.acceptance.length === 0) {
    lines.push("（未填寫）");
  } else {
    lines.push(...work.acceptance.map((criterion) => `- [ ] ${criterion}`));
  }

  lines.push("", "## 依賴", "");
  if (dependencies.length === 0) {
    lines.push("無。");
  } else {
    lines.push(
      ...dependencies.map(
        (dependency) => `- ${dependency.id}（${dependency.status}）：${dependency.title}`,
      ),
    );
  }

  if (work.contextRefs.length > 0) {
    lines.push("", "## 相關參照", "", ...bulletList(work.contextRefs));
  }

  if (relatedKnowledge.length > 0) {
    lines.push("", "## 相關知識", "");
    for (const knowledge of relatedKnowledge) {
      lines.push(`- ${knowledge.knowledgeId}（${knowledge.type}）：${knowledgeSummary(knowledge.description)}`);
    }
  }

  if (continuity) lines.push(...renderContinuitySections(continuity));

  return lines.join("\n");
}

export interface WorkDetail {
  work: WorkView;
  evidence: EvidenceView[];
  handoff: WorkHandoff | null;
  rulings: WorkRuling[];
  relatedKnowledge: RelevantKnowledge[];
  brief: string;
}

export function getWorkDetail(db: Database, projectId: string, workId: string): WorkDetail {
  const work = getWorkView(db, projectId, workId);
  if (!work) throw workNotFound(workId);
  const continuity = loadWorkContinuity(db, projectId, workId);
  const relatedKnowledge = findRelevantKnowledge(db, projectId, work.scopePaths);
  return {
    work,
    evidence: loadEvidence(db, projectId, workId),
    handoff: continuity.handoff,
    rulings: continuity.rulings,
    relatedKnowledge,
    brief: renderWorkBrief(
      work,
      loadDependencySummaries(db, workId),
      continuity,
      relatedKnowledge,
    ),
  };
}

function workNotFound(workId: string): SmileworkError {
  return new SmileworkError(
    WORK_ERROR_CODES.workNotFound,
    `找不到工作：${workId}`,
    "用 work_list 取得可用的工作 ID，再重新呼叫。",
    { id: workId },
  );
}

function versionConflict(current: WorkView, expectedVersion: number): SmileworkError {
  return new SmileworkError(
    WORK_ERROR_CODES.versionConflict,
    `版本不符：目前版本是 ${current.version}，收到 ${expectedVersion}。`,
    "重新讀取工作，用最新的 version 重新更新。",
    { expectedVersion, currentVersion: current.version, work: current },
  );
}

function invalidTransition(
  from: WorkStatus,
  to: WorkStatus,
  detail: string,
  nextAction: string,
): SmileworkError {
  return new SmileworkError(WORK_ERROR_CODES.invalidTransition, detail, nextAction, {
    from,
    to,
    allowed: ALLOWED_TRANSITIONS[from],
  });
}

function dependencyCycle(cycle: readonly string[]): SmileworkError {
  return new SmileworkError(
    WORK_ERROR_CODES.dependencyCycle,
    `加入依賴會形成循環：${cycle.join(" → ")}`,
    "移除造成循環的依賴後再更新。",
    { cycle: [...cycle] },
  );
}

function validationError(
  message: string,
  data: Record<string, unknown> = {},
  nextAction = "依錯誤訊息修正參數後重新呼叫。",
): SmileworkError {
  return new SmileworkError(WORK_ERROR_CODES.validation, message, nextAction, data);
}

function hashRequest(input: unknown): string {
  const request = { ...(input as Record<string, unknown>) };
  delete request.idempotencyKey;
  return sha256Hex(canonicalJson(request));
}

interface IdempotencyOptions {
  projectId: string;
  tool: string;
  key: string | undefined;
  request: unknown;
}

/** 同一個 key 只執行一次；重送回傳第一次的成功結果。 */
function runIdempotent(
  db: Database,
  options: IdempotencyOptions,
  run: () => ToolResult,
): ToolResult {
  return withImmediateTransaction(db, () => {
    if (options.key === undefined) return run();
    const requestHash = hashRequest(options.request);
    const existing = db
      .query<{ request_hash: string; response: string }, [string, string, string]>(
        `SELECT request_hash, response FROM idempotency_keys
         WHERE project_id = ? AND tool = ? AND key = ?`,
      )
      .get(options.projectId, options.tool, options.key);

    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new SmileworkError(
          WORK_ERROR_CODES.idempotencyConflict,
          `idempotencyKey 已經用在不同的請求內容：${options.key}`,
          "換一個 idempotencyKey，或先用原本的請求內容重送。",
          { key: options.key },
        );
      }
      return parseStoredToolResult(existing.response, {
        tool: options.tool,
        key: options.key,
      });
    }

    const result = run();
    db.query(
      `INSERT INTO idempotency_keys (project_id, tool, key, request_hash, response, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(options.projectId, options.tool, options.key, requestHash, JSON.stringify(result), nowIso());
    return result;
  });
}

function normalizeStrings(
  values: readonly string[],
  field: string,
  options: { projectPaths?: boolean } = {},
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    const value = raw.trim();
    if (value.length === 0) throw validationError(`${field} 不能是空白字串。`, { field });
    if (options.projectPaths) assertSafeProjectPath(value, field);
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function assertSafeProjectPath(value: string, field: string): void {
  const segments = value.split(/[\\/]/);
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || segments.includes("..")) {
    throw validationError(
      `${field} 必須是專案內的相對路徑：${value}`,
      { field, value },
      "用相對於專案根目錄的路徑，例如 src/work/ 或 src/work/crud.ts；不要用絕對路徑或 ..。",
    );
  }
}

function normalizeTitle(value: string): string {
  const title = value.trim();
  if (title.length === 0) throw validationError("title 不能是空白字串。", { field: "title" });
  return title;
}

function normalizeObjective(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const objective = value.trim();
  return objective.length === 0 ? null : objective;
}

/** worktree 路徑與分支名稱都是可選文字；null 或空白代表清除綁定。 */
function normalizeOptionalText(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null;
  const text = value.trim();
  return text.length === 0 ? null : text;
}

function normalizeOwner(value: string | undefined, actor: Actor): string {
  if (value === undefined) return actor.name;
  const owner = value.trim();
  if (owner.length === 0) throw validationError("owner 不能是空白字串。", { field: "owner" });
  return owner;
}

function normalizeHandoff(input: WorkHandoffInput): WorkHandoffInput {
  return {
    currentState: normalizeStrings([input.currentState], "handoff.currentState")[0]!,
    decisions: normalizeStrings(input.decisions, "handoff.decisions"),
    nextSteps: normalizeStrings(input.nextSteps, "handoff.nextSteps"),
    unverified: normalizeStrings(input.unverified, "handoff.unverified"),
  };
}

function normalizeRulings(input: readonly WorkRulingInput[]): WorkRulingInput[] {
  return input.map((ruling, index) => {
    const costIfWrong = ruling.costIfWrong?.trim();
    return {
      decision: normalizeStrings([ruling.decision], `rulings[${index}].decision`)[0]!,
      rationale: normalizeStrings([ruling.rationale], `rulings[${index}].rationale`)[0]!,
      ...(costIfWrong === undefined || costIfWrong === ""
        ? {}
        : { costIfWrong }),
    };
  });
}

function detailString(
  details: Record<string, unknown>,
  field: string,
  label: string,
): string {
  const value = details[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw validationError(`${label} 的 details.${field} 必須是非空白字串。`, { field });
  }
  return value;
}

function detailStringArray(
  details: Record<string, unknown>,
  field: string,
  label: string,
): string[] {
  const value = details[field];
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw validationError(`${label} 的 details.${field} 必須是字串陣列。`, { field });
  }
  return value as string[];
}

function handoffFromDetails(
  details: Record<string, unknown> | undefined,
  label: string,
): WorkHandoffInput {
  if (details === undefined) {
    throw validationError(`${label} 必須提供 details。`, { field: "details" });
  }
  return normalizeHandoff({
    currentState: detailString(details, "currentState", label),
    decisions: detailStringArray(details, "decisions", label),
    nextSteps: detailStringArray(details, "nextSteps", label),
    unverified: detailStringArray(details, "unverified", label),
  });
}

function rulingFromDetails(
  details: Record<string, unknown> | undefined,
  label: string,
): WorkRulingInput {
  if (details === undefined) {
    throw validationError(`${label} 必須提供 details。`, { field: "details" });
  }
  const costIfWrong = details.costIfWrong;
  if (costIfWrong !== undefined && typeof costIfWrong !== "string") {
    throw validationError(`${label} 的 details.costIfWrong 必須是字串。`, {
      field: "costIfWrong",
    });
  }
  return normalizeRulings([
    {
      decision: detailString(details, "decision", label),
      rationale: detailString(details, "rationale", label),
      ...(costIfWrong === undefined ? {} : { costIfWrong }),
    },
  ])[0]!;
}

function writeLabels(db: Database, workId: string, labels: readonly string[], now: string): void {
  const key = `${LABELS_KEY_PREFIX}${workId}`;
  if (labels.length === 0) {
    db.query("DELETE FROM metadata WHERE key = ?").run(key);
    return;
  }
  db.query(
    `INSERT INTO metadata (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(labels), now);
}

function assertParent(db: Database, projectId: string, parentId: string): void {
  const row = db
    .query<{ kind: string }, [string, string]>(
      "SELECT kind FROM work_items WHERE project_id = ? AND work_id = ?",
    )
    .get(projectId, parentId);
  if (!row) throw workNotFound(parentId);
  if (row.kind !== "plan") {
    throw validationError(`上層工作必須是計畫（plan）：${parentId}`, { parentId, kind: row.kind });
  }
}

function assertDependenciesExist(db: Database, projectId: string, workIds: readonly string[]): void {
  for (const workId of workIds) {
    const row = db
      .query<{ work_id: string }, [string, string]>(
        "SELECT work_id FROM work_items WHERE project_id = ? AND work_id = ?",
      )
      .get(projectId, workId);
    if (!row) throw workNotFound(workId);
  }
}

function loadDependencyGraph(db: Database, projectId: string): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  const rows = db
    .query<{ work_id: string; depends_on_work_id: string }, [string]>(
      `SELECT d.work_id, d.depends_on_work_id
       FROM work_dependencies d
       JOIN work_items w ON w.work_id = d.work_id
       WHERE w.project_id = ?`,
    )
    .all(projectId);
  for (const row of rows) {
    const list = graph.get(row.work_id) ?? [];
    list.push(row.depends_on_work_id);
    graph.set(row.work_id, list);
  }
  return graph;
}

function findDependencyPath(
  graph: ReadonlyMap<string, readonly string[]>,
  from: string,
  target: string,
): string[] | null {
  const stack: Array<{ node: string; path: string[] }> = [{ node: from, path: [from] }];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    if (current.node === target) return current.path;
    if (visited.has(current.node)) continue;
    visited.add(current.node);
    for (const next of graph.get(current.node) ?? []) {
      stack.push({ node: next, path: [...current.path, next] });
    }
  }
  return null;
}

function assertNoDependencyCycle(
  graph: ReadonlyMap<string, readonly string[]>,
  workId: string,
  added: readonly string[],
): void {
  for (const dependency of added) {
    if (dependency === workId) throw dependencyCycle([workId]);
    const path = findDependencyPath(graph, dependency, workId);
    if (path) throw dependencyCycle(path);
  }
}

function appendEvent(
  db: Database,
  input: {
    projectId: string;
    kind: string;
    actor: Actor;
    workId: string | null;
    fromStatus?: WorkStatus | null;
    toStatus?: WorkStatus | null;
    resolution?: WorkResolution | null;
    summary?: string | null;
    details?: Record<string, unknown> | null;
    now: string;
  },
): void {
  const next = db
    .query<{ next: number }, [string]>(
      "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM events WHERE project_id = ?",
    )
    .get(input.projectId);
  db.query(
    `INSERT INTO events (
       event_id, project_id, sequence, kind, actor, actor_model, work_id,
       from_status, to_status, resolution, summary, details, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId("event"),
    input.projectId,
    next?.next ?? 1,
    input.kind,
    input.actor.name,
    input.actor.model,
    input.workId,
    input.fromStatus ?? null,
    input.toStatus ?? null,
    input.resolution ?? null,
    input.summary ?? null,
    input.details ? JSON.stringify(input.details) : null,
    input.now,
  );
}

export interface CreateWorkInput {
  kind: WorkKind;
  title: string;
  objective?: string;
  nonGoals: string[];
  contextRefs: string[];
  scopePaths: string[];
  acceptance: string[];
  dependsOn: string[];
  parentId?: string;
  priority: WorkPriority;
  risk: RiskLevel;
  labels: string[];
  workType?: WorkType | null;
  requireRepro?: boolean;
  maxVerifyAttempts?: number | null;
  owner?: string;
  idempotencyKey?: string;
}

function normalizeWorkType(value: WorkType | null | undefined): WorkType | null {
  if (value === undefined || value === null) return null;
  if (!WORK_TYPES.includes(value)) {
    throw validationError(`workType 只接受 ${WORK_TYPES.join("／")}。`, {
      field: "workType",
      value,
    });
  }
  return value;
}

function normalizeMaxVerifyAttempts(value: number | null | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 1) {
    throw validationError("maxVerifyAttempts 必須是正整數。", {
      field: "maxVerifyAttempts",
      value,
    });
  }
  return value;
}

/** 租約長度上限一天，避免誤填造成長期孤兒鎖死。 */
export const MAX_LEASE_TTL_SECONDS = 86400;

function normalizeLeaseTtlSeconds(value: number | undefined): number | null {
  if (value === undefined) return null;
  if (!Number.isInteger(value) || value < 1 || value > MAX_LEASE_TTL_SECONDS) {
    throw validationError(`leaseTtlSeconds 必須是 1–${MAX_LEASE_TTL_SECONDS} 的整數。`, {
      field: "leaseTtlSeconds",
      value,
    });
  }
  return value;
}

function normalizeWorkerSessionId(value: string | undefined): string | null {
  if (value === undefined) return null;
  const sessionId = value.trim();
  if (sessionId.length === 0) {
    throw validationError("workerSessionId 不能是空白字串。", { field: "workerSessionId" });
  }
  return sessionId;
}

/** 租約到期時間一律以 ISO 字串比較；NULL 代表沒有租約，不算過期。 */
export function leaseExpired(leaseExpiresAt: string | null, now: string): boolean {
  if (leaseExpiresAt === null) return false;
  return leaseExpiresAt < now;
}

export function createWork(
  db: Database,
  project: ProjectContext,
  actor: Actor,
  input: CreateWorkInput,
): ToolResult {
  return runIdempotent(
    db,
    {
      projectId: project.projectId,
      tool: "work_create",
      key: input.idempotencyKey,
      request: input,
    },
    () =>
      withImmediateTransaction(db, () => {
        const title = normalizeTitle(input.title);
        const objective = normalizeObjective(input.objective);
        const nonGoals = normalizeStrings(input.nonGoals, "nonGoals");
        const contextRefs = normalizeStrings(input.contextRefs, "contextRefs");
        const scopePaths = normalizeStrings(input.scopePaths, "scopePaths", { projectPaths: true });
        const acceptance = normalizeStrings(input.acceptance, "acceptance");
        const labels = normalizeStrings(input.labels, "labels");
        const dependsOn = normalizeStrings(input.dependsOn, "dependsOn");
        const owner = normalizeOwner(input.owner, actor);
        const workType = normalizeWorkType(input.workType);
        const requireRepro = input.requireRepro ?? workType === "bugfix";
        const maxVerifyAttempts = normalizeMaxVerifyAttempts(input.maxVerifyAttempts);

        if (input.kind === "plan" && input.parentId !== undefined) {
          throw validationError("計畫（plan）不能有 parentId。", { field: "parentId" });
        }
        if (input.parentId !== undefined) assertParent(db, project.projectId, input.parentId);
        assertDependenciesExist(db, project.projectId, dependsOn);

        const workId = newId("work");
        const now = nowIso();
        const baseCommit = gitHeadFor(project.worktreePath);
        db.query(
          `INSERT INTO work_items (
             work_id, project_id, kind, title, status, resolution, owner, priority,
             plan_id, objective, non_goals, context_refs, scope_paths, acceptance, risk,
             work_type, require_repro, max_verify_attempts,
             review, reviewed_version, acceptance_results, base_commit, version, created_at, updated_at,
             created_by, created_by_model, updated_by, updated_by_model
           ) VALUES (
             ?, ?, ?, ?, 'open', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?,
             NULL, NULL, NULL, ?, 1, ?, ?,
             ?, ?, ?, ?
           )`,
        ).run(
          workId,
          project.projectId,
          input.kind,
          title,
          owner,
          input.priority,
          input.parentId ?? null,
          objective,
          JSON.stringify(nonGoals),
          JSON.stringify(contextRefs),
          JSON.stringify(scopePaths),
          JSON.stringify(acceptance),
          input.risk,
          workType,
          requireRepro ? 1 : 0,
          maxVerifyAttempts,
          baseCommit,
          now,
          now,
          actor.name,
          actor.model,
          actor.name,
          actor.model,
        );

        for (const dependency of dependsOn) {
          db.query(
            "INSERT INTO work_dependencies (work_id, depends_on_work_id, created_at) VALUES (?, ?, ?)",
          ).run(workId, dependency, now);
        }
        writeLabels(db, workId, labels, now);

        appendEvent(db, {
          projectId: project.projectId,
          kind: "created",
          actor,
          workId,
          summary: input.kind === "plan" ? `建立計畫：${title}` : `建立工作：${title}`,
          details: {
            kind: input.kind,
            parentId: input.parentId ?? null,
            baseCommit,
            workType,
            requireRepro,
            maxVerifyAttempts,
          },
          now,
        });

        const work = getWorkView(db, project.projectId, workId);
        if (!work) {
          throw new SmileworkError(
            ERROR_CODES.internal,
            "工作建立後讀不到資料。",
            "回報這個問題，並附上資料庫與工作 ID。",
            { workId },
          );
        }
        return ok("工作已建立。", { work });
      }),
  );
}

export interface ListWorksInput {
  status?: WorkStatus[];
  owner?: string;
  parentId?: string;
  label?: string;
  kind?: WorkKind;
  limit: number;
  cursor?: string;
}

export interface ListWorksResult {
  items: WorkView[];
  nextCursor: string | null;
}

export function listWorks(
  db: Database,
  projectId: string,
  input: ListWorksInput,
): ListWorksResult {
  const clauses: string[] = ["w.project_id = ?"];
  const params: SqlValue[] = [projectId];

  if (input.status !== undefined && input.status.length > 0) {
    clauses.push(`w.status IN (${placeholders(input.status.length)})`);
    params.push(...input.status);
  } else if (input.status === undefined) {
    clauses.push("w.status NOT IN ('done', 'cancelled')");
  }

  if (input.owner !== undefined) {
    clauses.push("w.owner = ?");
    params.push(input.owner);
  }
  if (input.parentId !== undefined) {
    clauses.push("w.plan_id = ?");
    params.push(input.parentId);
  }
  if (input.kind !== undefined) {
    clauses.push("w.kind = ?");
    params.push(input.kind);
  }
  if (input.label !== undefined) {
    clauses.push(
      `EXISTS (
         SELECT 1 FROM metadata m
         WHERE m.key = ? || w.work_id
           AND EXISTS (SELECT 1 FROM json_each(m.value) AS label_value WHERE label_value.value = ?)
       )`,
    );
    params.push(LABELS_KEY_PREFIX, input.label);
  }
  if (input.cursor !== undefined) {
    const anchor = db
      .query<{ created_at: string }, [string, string]>(
        "SELECT created_at FROM work_items WHERE project_id = ? AND work_id = ?",
      )
      .get(projectId, input.cursor);
    if (!anchor) {
      throw validationError(`cursor 指向不存在的工作：${input.cursor}`, { cursor: input.cursor });
    }
    clauses.push("(w.created_at < ? OR (w.created_at = ? AND w.work_id < ?))");
    params.push(anchor.created_at, anchor.created_at, input.cursor);
  }

  const where = clauses.join(" AND ");
  params.push(input.limit + 1);
  const rows = db
    .query<WorkRow, SqlValue[]>(
      `SELECT w.* FROM work_items w
       WHERE ${where}
       ORDER BY w.created_at DESC, w.work_id DESC
       LIMIT ?`,
    )
    .all(...params);

  const page = rows.slice(0, input.limit);
  const hasMore = rows.length > input.limit;
  const views = loadWorkViews(db, page.map((row) => row.work_id));
  return {
    items: views,
    nextCursor: hasMore && page.length > 0 ? page[page.length - 1]!.work_id : null,
  };
}

export type EvidenceInputKind =
  | "verify_run"
  | "link"
  | "output"
  | "note"
  | "handoff"
  | "ruling";

export interface EvidenceInput {
  kind: EvidenceInputKind;
  summary: string;
  command?: string;
  output?: string;
  url?: string;
  path?: string;
  details?: Record<string, unknown>;
}

export interface WorkHandoffInput {
  currentState: string;
  decisions: string[];
  nextSteps: string[];
  unverified: string[];
}

export interface WorkRulingInput {
  decision: string;
  rationale: string;
  costIfWrong?: string;
}

export interface UpdateWorkInput {
  id: string;
  expectedVersion: number;
  title?: string;
  objective?: string | null;
  nonGoals?: string[];
  contextRefs?: string[];
  scopePaths?: string[];
  acceptance?: string[];
  status?: WorkStatus;
  owner?: string;
  priority?: WorkPriority;
  risk?: RiskLevel | null;
  labels?: string[];
  parentId?: string | null;
  addDependsOn?: string[];
  removeDependsOn?: string[];
  /** 由伺服器以受信任 upstream 的 merge-base 前進 baseCommit；不接受任意 commit。 */
  refreshBaseCommit?: boolean;
  evidence?: EvidenceInput[];
  workType?: WorkType | null;
  requireRepro?: boolean;
  maxVerifyAttempts?: number | null;
  /** 工作所在的 git worktree 路徑；null 清除綁定。 */
  worktreePath?: string | null;
  /** 工作所在的 git 分支名稱；null 清除綁定。 */
  branchName?: string | null;
  /** 接手別人已認領（in_progress）的工作；不帶時只有 owner 或附 handoff 才能更新。 */
  takeover?: boolean;
  /** 認領或續期的租約秒數（1–86400）；寫入 lease_expires_at = now + 秒數。 */
  leaseTtlSeconds?: number;
  /** 租約所屬的子會話識別；帶了就一併寫入 worker_session_id。 */
  workerSessionId?: string;
  idempotencyKey?: string;
}

/** 回應用的精簡證據：output 超過上限時截斷並標記 outputTruncated。 */
export type CompactEvidenceView = EvidenceView & { outputTruncated?: true };

export function compactEvidenceView(view: EvidenceView): CompactEvidenceView {
  if (view.output === null || view.output.length <= UPDATE_RESPONSE_OUTPUT_LIMIT) return view;
  return {
    ...view,
    output: view.output.slice(0, UPDATE_RESPONSE_OUTPUT_LIMIT),
    outputTruncated: true,
  };
}

const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

/** 送審時同一次呼叫降低風險不能繞過閘門：取原本與新值中較嚴格的一個。 */
function stricterRisk(before: RiskLevel | null, after: RiskLevel | null): RiskLevel | null {
  if (before === null) return after;
  if (after === null) return before;
  return RISK_RANK[after] >= RISK_RANK[before] ? after : before;
}

function isUnclaimedOwner(owner: string): boolean {
  const trimmed = owner.trim();
  return trimmed === "" || trimmed === "unknown";
}

function workAlreadyClaimed(current: WorkView): SmileworkError {
  return new SmileworkError(
    WORK_ERROR_CODES.workAlreadyClaimed,
    `工作 ${current.id} 已由 ${current.owner} 認領並在進行中。`,
    `由 owner（${current.owner}）繼續更新；確定要接手時帶 takeover: true，或附上 kind: handoff 的交接證據。`,
    { workId: current.id, currentOwner: current.owner, currentVersion: current.version },
  );
}

function gateError(current: WorkView, issues: readonly GateIssue[], primary: GateIssue): SmileworkError {
  return new SmileworkError(primary.code, primary.message, primary.nextAction, {
    ...primary.data,
    workId: current.id,
    currentVersion: current.version,
    blockedBy: issues.map((issue) => issue.code),
  });
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** 驗收條件離開 open 後凍結；沒有 acceptance-change ruling 就拒絕變更。 */
function acceptanceFrozen(current: WorkView, acceptance: readonly string[]): SmileworkError {
  return new SmileworkError(
    WORK_ERROR_CODES.acceptanceFrozen,
    `工作已離開 open（目前是 ${current.status}），驗收條件已凍結；這次修改沒有附上 acceptance-change ruling。`,
    `若驗收條件真的要調整，在同一次 work_update 附上 kind: ruling 證據，並在 decision 或 rationale 寫出 ${ACCEPTANCE_CHANGE_KEYWORD} 與理由；否則請維持原本的 acceptance。`,
    {
      workId: current.id,
      currentVersion: current.version,
      status: current.status,
      acceptanceBefore: [...current.acceptance],
      acceptanceAfter: [...acceptance],
    },
  );
}

function acceptanceChangeRuling(rulings: readonly WorkRulingInput[]): WorkRulingInput | null {
  return rulings.find((ruling) => rulingMentions([ruling], ACCEPTANCE_CHANGE_KEYWORD)) ?? null;
}

/**
 * baseCommit refresh 與送審（in_progress → review）的工作區快照都在交易外擷取，
 * 避免 git 指令持有 SQLite 寫入鎖；工作在這段期間被改動時，交易內的版本檢查會擋下。
 * 工作綁定 worktree 時兩者都對準該 worktree；路徑不存在時 resolveWorkRoot 會丟出
 * INVALID_CWD，讓送審 fail closed，而不是去檢查主 repo。
 */
function prepareBaseCommitRefresh(
  db: Database,
  project: ProjectContext,
  actor: Actor,
  input: UpdateWorkInput,
): BaseCommitRefresh | null {
  if (input.refreshBaseCommit !== true || db.inTransaction) return null;
  const current = getWorkView(db, project.projectId, input.id);
  if (!current || current.version !== input.expectedVersion) return null;
  if (current.status !== "open" && current.status !== "in_progress") return null;
  const declaredActor = actor.name !== "unknown";
  const hasHandoff = input.evidence?.some((item) => item.kind === "handoff") === true;
  if (
    current.status === "in_progress" &&
    declaredActor &&
    current.owner !== actor.name &&
    !isUnclaimedOwner(current.owner) &&
    input.takeover !== true &&
    !hasHandoff
  ) {
    return null;
  }
  return resolveBaseCommitRefresh(project, input, current);
}

/** 用目前的 work 計算 baseCommit refresh；交易內補算時也走這裡。 */
function resolveBaseCommitRefresh(
  project: ProjectContext,
  input: UpdateWorkInput,
  current: WorkView,
): BaseCommitRefresh {
  return computeBaseCommitRefresh(
    resolveWorkRoot({
      projectRoot: project.worktreePath,
      worktreePath: effectiveWorktreePath(current.worktreePath, input.worktreePath),
    }),
    current.baseCommit,
  );
}

/** 這次更新會生效的 worktree 綁定；同一次請求改綁定時以新值為準。 */
function effectiveWorktreePath(
  current: string | null,
  requested: string | null | undefined,
): string | null {
  return requested === undefined ? current : normalizeOptionalText(requested);
}

function prepareReviewSubmission(
  db: Database,
  project: ProjectContext,
  input: UpdateWorkInput,
  refreshedBaseCommit?: string,
): WorkspaceSnapshot | null {
  if (input.status !== "review" || db.inTransaction) return null;
  const current = getWorkView(db, project.projectId, input.id);
  if (!current || current.status !== "in_progress" || current.version !== input.expectedVersion) {
    return null;
  }
  return captureWorkspaceSnapshot(
    resolveWorkRoot({
      projectRoot: project.worktreePath,
      worktreePath: effectiveWorktreePath(current.worktreePath, input.worktreePath),
    }),
    refreshedBaseCommit ?? current.baseCommit,
  );
}

interface MappedEvidence {
  reportedKind: EvidenceInputKind;
  dbKind: "command" | "link" | "artifact" | "note";
  summary: string;
  command: string | null;
  output: string | null;
  url: string | null;
  path: string | null;
  details: Record<string, unknown> | null;
}

/** 工具對外的證據種類對應到資料庫既有的 kind；人工建立的證據一律 serverIssued=false。 */
function mapEvidence(item: EvidenceInput): MappedEvidence {
  const summary = item.summary.trim();
  if (summary.length === 0) throw validationError("證據的 summary 不能是空白字串。");
  const output = item.output?.trim() ? item.output : null;

  switch (item.kind) {
    case "verify_run": {
      const command = item.command?.trim();
      if (!command) {
        throw validationError("verify_run 證據必須提供 command。", { kind: item.kind });
      }
      return {
        reportedKind: item.kind,
        dbKind: "command",
        summary,
        command,
        output,
        url: null,
        path: null,
        details: item.details ?? null,
      };
    }
    case "link": {
      const url = item.url?.trim();
      if (!url) throw validationError("link 證據必須提供 url。", { kind: item.kind });
      if (!/^https?:\/\//i.test(url)) {
        throw validationError("link 證據的 url 只接受 http:// 或 https://。", {
          kind: item.kind,
          url,
        });
      }
      return {
        reportedKind: item.kind,
        dbKind: "link",
        summary,
        command: null,
        output,
        url,
        path: null,
        details: item.details ?? null,
      };
    }
    case "output": {
      const path = item.path?.trim();
      if (!path) {
        throw validationError(
          "output 證據必須提供 path。",
          { kind: item.kind },
          "kind: output 要提供 path（專案內相對路徑）；如果只想附上指令輸出文字，改用 kind: note 或 verify_run。",
        );
      }
      assertSafeProjectPath(path, "evidence.path");
      return {
        reportedKind: item.kind,
        dbKind: "artifact",
        summary,
        command: null,
        output,
        url: null,
        path,
        details: item.details ?? null,
      };
    }
    case "note":
      return {
        reportedKind: item.kind,
        dbKind: "note",
        summary,
        command: null,
        output,
        url: null,
        path: null,
        details: item.details ?? null,
      };
    case "handoff":
    case "ruling":
      throw new SmileworkError(
        ERROR_CODES.internal,
        `${item.kind} 證據應該由交接流程處理，不應該進到一般證據。`,
        "回報這個問題，並附上工作 ID 與證據內容。",
        { kind: item.kind },
      );
  }
}

interface InsertedEvidence {
  /** 本次呼叫實際插入的一般證據；handoff 與 ruling 不會出現在這裡。 */
  added: EvidenceView[];
  /** 該工作目前的完整證據清單。 */
  all: EvidenceView[];
}

function insertEvidence(
  db: Database,
  projectId: string,
  actor: Actor,
  workId: string,
  items: readonly EvidenceInput[],
  now: string,
): InsertedEvidence {
  const mapped = items.map(mapEvidence);
  const addedIds: string[] = [];
  for (const item of mapped) {
    const evidenceId = newId("evidence");
    db.query(
      `INSERT INTO evidence (
         evidence_id, project_id, work_id, kind, actor, actor_model, summary,
         command, output, output_path, url, path, sha256, exit_code, duration_ms,
         server_issued, details, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, NULL, 0, ?, ?)`,
    ).run(
      evidenceId,
      projectId,
      workId,
      item.dbKind,
      actor.name,
      actor.model,
      item.summary,
      item.command,
      item.output,
      item.url,
      item.path,
      item.details ? JSON.stringify(item.details) : null,
      now,
    );
    appendEvent(db, {
      projectId,
      kind: "evidence_added",
      actor,
      workId,
      summary: `新增證據：${item.summary}`,
      details: { evidenceId, kind: item.reportedKind },
      now,
    });
    addedIds.push(evidenceId);
  }
  const all = loadEvidence(db, projectId, workId);
  const added = all.filter((view) => addedIds.includes(view.evidenceId));
  return { added, all };
}

export function updateWork(
  db: Database,
  project: ProjectContext,
  actor: Actor,
  input: UpdateWorkInput,
): ToolResult {
  const baseRefresh = prepareBaseCommitRefresh(db, project, actor, input);
  const prepared = prepareReviewSubmission(db, project, input, baseRefresh?.baseCommit);
  return runIdempotent(
    db,
    {
      projectId: project.projectId,
      tool: "work_update",
      key: input.idempotencyKey,
      request: input,
    },
    () =>
      withImmediateTransaction(db, () => {
        const current = getWorkView(db, project.projectId, input.id);
        if (!current) throw workNotFound(input.id);
        if (current.version !== input.expectedVersion) {
          throw versionConflict(current, input.expectedVersion);
        }
        /** 交易外預先算好的 refresh；在交易內呼叫時為 null，由下面補算。 */
        let resolvedBaseRefresh = baseRefresh;

        const evidenceItems = input.evidence ?? [];
        const continuityItems = evidenceItems.filter(
          (item) => item.kind === "handoff" || item.kind === "ruling",
        );
        const regularEvidenceItems = evidenceItems.filter(
          (item) => item.kind !== "handoff" && item.kind !== "ruling",
        );

        // 交接與 ruling 先解析一次，讓閘門、凍結檢查與事件寫入共用同一份內容。
        const continuityEntries = continuityItems.map((item) =>
          item.kind === "handoff"
            ? {
                kind: "handoff" as const,
                summary: item.summary,
                handoff: handoffFromDetails(item.details, `證據「${item.summary}」`),
              }
            : {
                kind: "ruling" as const,
                summary: item.summary,
                ruling: rulingFromDetails(item.details, `證據「${item.summary}」`),
              },
        );
        const requestRulings = continuityEntries.flatMap((entry) =>
          entry.kind === "ruling" ? [entry.ruling] : [],
        );

        const leaseTtlSeconds = normalizeLeaseTtlSeconds(input.leaseTtlSeconds);
        const workerSessionId = normalizeWorkerSessionId(input.workerSessionId);
        const requestTime = nowIso();

        const declaredActor = actor.name !== "unknown";
        if (
          current.status === "in_progress" &&
          declaredActor &&
          current.owner !== actor.name &&
          !isUnclaimedOwner(current.owner) &&
          input.takeover !== true &&
          !continuityItems.some((item) => item.kind === "handoff")
        ) {
          throw workAlreadyClaimed(current);
        }
        // 過期租約被 takeover 接手時留下稽核事件；租約未過期或沒有租約時不記錄。
        const expiredLease =
          current.status === "in_progress" &&
          input.takeover === true &&
          declaredActor &&
          current.owner !== actor.name &&
          leaseExpired(current.leaseExpiresAt, requestTime)
            ? { previousOwner: current.owner, leaseExpiresAt: current.leaseExpiresAt }
            : null;

        let status = current.status;
        let resolution = current.resolution;
        if (input.status !== undefined) {
          if (input.status === "done") {
            throw invalidTransition(
              current.status,
              input.status,
              "工作狀態 done 只能由結案工具設定。",
              `work_update 不能直接設定 done；送審用 work_update（status: review），審查用 work_review（id: ${input.id}），再用 work_complete 結案。`,
            );
          }
          if (input.status === "review" && current.status !== "in_progress") {
            throw invalidTransition(
              current.status,
              input.status,
              `只有 in_progress 的工作能用 work_update 送審，目前是 ${current.status}。`,
              current.status === "review"
                ? `工作已在審查中；請審查者用 work_review（id: ${input.id}, expectedVersion: ${current.version}）記錄結論。`
                : `先用 work_update 把工作轉到 in_progress，完成並用 verify_run 驗證後再送審；或由審查者用 work_review 記錄結論。`,
            );
          }
          if (input.status !== current.status) {
            if (!canTransition(current.status, input.status)) {
              throw invalidTransition(
                current.status,
                input.status,
                `工作狀態不能從 ${current.status} 轉成 ${input.status}。`,
                "改用允許的目標狀態。",
              );
            }
          }
          status = input.status;
        }
        if (input.refreshBaseCommit === true) {
          if (current.status !== "open" && current.status !== "in_progress") {
            throw new SmileworkError(
              WORK_ERROR_CODES.baseRefreshNotAllowed,
              `狀態 ${current.status} 不允許刷新 baseCommit。`,
              "先把工作轉回 in_progress，再呼叫 work_update（refreshBaseCommit: true）。",
              { workId: current.id, status: current.status },
            );
          }
          // 交易外沒算到時（呼叫端已經自己在交易內）就在這裡補算：
          // 版本、狀態與擁有者都已在上面驗過，補算不會放寬任何檢查。
          resolvedBaseRefresh = baseRefresh ?? resolveBaseCommitRefresh(project, input, current);
        }
        const effectiveBaseCommit = resolvedBaseRefresh?.baseCommit ?? current.baseCommit;
        if (status === "cancelled") resolution = "abandoned";
        else if (status !== "done") resolution = null;

        const title = input.title === undefined ? current.title : normalizeTitle(input.title);
        const objective =
          input.objective === undefined ? current.objective : normalizeObjective(input.objective);
        const nonGoals =
          input.nonGoals === undefined
            ? current.nonGoals
            : normalizeStrings(input.nonGoals, "nonGoals");
        const contextRefs =
          input.contextRefs === undefined
            ? current.contextRefs
            : normalizeStrings(input.contextRefs, "contextRefs");
        const scopePaths =
          input.scopePaths === undefined
            ? current.scopePaths
            : normalizeStrings(input.scopePaths, "scopePaths", { projectPaths: true });
        const acceptance =
          input.acceptance === undefined
            ? current.acceptance
            : normalizeStrings(input.acceptance, "acceptance");
        const acceptanceChanged =
          input.acceptance !== undefined && !sameStringList(current.acceptance, acceptance);
        const acceptanceRuling =
          current.status === "open" || !acceptanceChanged
            ? null
            : acceptanceChangeRuling(requestRulings);
        if (current.status !== "open" && acceptanceChanged && !acceptanceRuling) {
          throw acceptanceFrozen(current, acceptance);
        }
        const labels =
          input.labels === undefined ? current.labels : normalizeStrings(input.labels, "labels");
        let owner = input.owner === undefined ? current.owner : normalizeOwner(input.owner, actor);
        let ownerClaimed = false;
        if (input.owner === undefined && declaredActor && owner !== actor.name) {
          // 轉入 in_progress 的人就是實際要動手的代理：open 的認領，或 blocked／review 的恢復，
          // 都要接手 owner；已經 in_progress 的工作換手則需要明確的 takeover。
          const claiming = status === "in_progress" && current.status !== "in_progress";
          const takingOver = current.status === "in_progress" && input.takeover === true;
          if (claiming || takingOver) {
            owner = actor.name;
            ownerClaimed = true;
          }
        }
        const priority = input.priority ?? current.priority;
        const risk = input.risk === undefined ? current.risk : input.risk;
        const workType =
          input.workType === undefined ? current.workType : normalizeWorkType(input.workType);
        const requireRepro = input.requireRepro ?? current.requireRepro;
        const maxVerifyAttempts =
          input.maxVerifyAttempts === undefined
            ? current.maxVerifyAttempts
            : normalizeMaxVerifyAttempts(input.maxVerifyAttempts);
        const worktreePath =
          input.worktreePath === undefined
            ? current.worktreePath
            : normalizeOptionalText(input.worktreePath);
        const branchName =
          input.branchName === undefined
            ? current.branchName
            : normalizeOptionalText(input.branchName);

        // 租約屬於「這一輪進行中的這位 owner」。新一輪認領（轉入 in_progress）、換手，或同一個
        // owner 換了新的 workerSessionId 接手過期租約時都從頭設定，沒帶 TTL／session 就清空，
        // 避免沿用前任或上一輪已經過期的租約；其餘授權的更新（原 owner、主代理代為續期、
        // 帶 takeover／handoff 的接手）只要帶了 TTL 就重新計算到期時間，不會被靜默忽略。
        // 離開 in_progress 不清除租約欄位；所有租約查詢都以 status = 'in_progress' 過濾。
        const sessionTakeover =
          status === "in_progress" &&
          workerSessionId !== null &&
          workerSessionId !== current.workerSessionId &&
          leaseExpired(current.leaseExpiresAt, requestTime);
        const leaseRoundStarts =
          status === "in_progress" &&
          (current.status !== "in_progress" || owner !== current.owner || sessionTakeover);
        const renewingLease =
          !leaseRoundStarts && status === "in_progress" && leaseTtlSeconds !== null;
        const freshLease =
          leaseTtlSeconds === null
            ? null
            : new Date(Date.parse(requestTime) + leaseTtlSeconds * 1000).toISOString();
        const leaseExpiresAt =
          leaseRoundStarts || renewingLease ? freshLease : current.leaseExpiresAt;
        const leaseWritten = leaseExpiresAt !== current.leaseExpiresAt;
        const effectiveWorkerSessionId = leaseRoundStarts
          ? workerSessionId
          : (workerSessionId ?? current.workerSessionId);

        let parentId = current.parentId;
        if (input.parentId !== undefined) {
          parentId = input.parentId;
          if (parentId !== null) {
            if (parentId === input.id) {
              throw validationError("工作不能把自己設成上層。", { field: "parentId" });
            }
            assertParent(db, project.projectId, parentId);
          }
        }
        if (current.kind === "plan" && input.parentId !== undefined && input.parentId !== null) {
          throw validationError("計畫（plan）不能有 parentId。", { field: "parentId" });
        }

        const existing = new Set(current.dependsOn);
        const requestedRemovals = new Set(
          normalizeStrings(input.removeDependsOn ?? [], "removeDependsOn"),
        );
        const requestedAdds = normalizeStrings(input.addDependsOn ?? [], "addDependsOn");
        const finalDependsOn = new Set(existing);
        for (const dependency of requestedRemovals) finalDependsOn.delete(dependency);
        for (const dependency of requestedAdds) finalDependsOn.add(dependency);

        const removedEdges = [...existing].filter((dependency) => !finalDependsOn.has(dependency));
        const newEdges = [...finalDependsOn].filter((dependency) => !existing.has(dependency));

        assertDependenciesExist(db, project.projectId, newEdges);
        const graph = loadDependencyGraph(db, project.projectId);
        if (removedEdges.length > 0) {
          const currentEdgeList = graph.get(input.id) ?? [];
          graph.set(
            input.id,
            currentEdgeList.filter((entry) => !removedEdges.includes(entry)),
          );
        }
        assertNoDependencyCycle(graph, input.id, newEdges);
        for (const dependency of removedEdges) {
          db.query("DELETE FROM work_dependencies WHERE work_id = ? AND depends_on_work_id = ?").run(
            input.id,
            dependency,
          );
        }
        for (const dependency of newEdges) {
          db.query(
            "INSERT INTO work_dependencies (work_id, depends_on_work_id, created_at) VALUES (?, ?, ?)",
          ).run(input.id, dependency, nowIso());
        }

        if (status === "review" && current.status === "in_progress") {
          const workspace =
            prepared ??
            captureWorkspaceSnapshot(
              resolveWorkRoot({ projectRoot: project.worktreePath, worktreePath }),
              effectiveBaseCommit,
            );
          const rulings = [
            ...loadWorkContinuity(db, project.projectId, input.id).rulings,
            ...requestRulings,
          ];
          const evidenceReferences = loadEvidenceReferences(db, project.projectId, input.id);
          const contractGate = {
            work: { workId: input.id, scopePaths },
            workspace,
            evidence: evidenceReferences,
            rulings,
            action: "送審",
          };
          const issues = [
            ...serverEvidenceIssues(
              stricterRisk(current.risk, risk),
              evidenceReferences,
              workspace.git,
              { action: "送審", allowLegacyExitCode: false },
            ),
            ...diffHygieneIssues(workspace, scopePaths, rulings),
            ...reproEvidenceIssues(requireRepro, evidenceReferences, rulings, {
              action: "送審",
              git: workspace.git,
            }),
            ...evaluateContractGate(contractGate),
          ];
          const primary = primaryIssue(issues);
          if (primary) throw gateError(current, issues, primary);

          const contractOverride = contractOverrideRecord(contractGate);
          if (contractOverride) {
            appendEvent(db, {
              projectId: project.projectId,
              kind: "contract_override",
              actor,
              workId: input.id,
              summary: "驗證合約檢查已由 contract-override ruling 豁免。",
              details: { ...contractOverride },
              now: nowIso(),
            });
          }
        }

        const changedFields: string[] = [];
        if (input.title !== undefined) changedFields.push("title");
        if (input.objective !== undefined) changedFields.push("objective");
        if (input.nonGoals !== undefined) changedFields.push("nonGoals");
        if (input.contextRefs !== undefined) changedFields.push("contextRefs");
        if (input.scopePaths !== undefined) changedFields.push("scopePaths");
        if (input.acceptance !== undefined) changedFields.push("acceptance");
        if (input.status !== undefined && input.status !== current.status) changedFields.push("status");
        if (input.owner !== undefined || ownerClaimed) changedFields.push("owner");
        if (input.priority !== undefined) changedFields.push("priority");
        if (input.risk !== undefined) changedFields.push("risk");
        if (input.labels !== undefined) changedFields.push("labels");
        if (input.parentId !== undefined) changedFields.push("parentId");
        if (input.addDependsOn !== undefined) changedFields.push("dependsOn");
        if (input.removeDependsOn !== undefined) changedFields.push("dependsOn");
        if (input.workType !== undefined) changedFields.push("workType");
        if (input.requireRepro !== undefined) changedFields.push("requireRepro");
        if (input.maxVerifyAttempts !== undefined) changedFields.push("maxVerifyAttempts");
        if (input.worktreePath !== undefined) changedFields.push("worktreePath");
        if (input.branchName !== undefined) changedFields.push("branchName");
        if (leaseWritten) changedFields.push("leaseExpiresAt");
        if (effectiveWorkerSessionId !== current.workerSessionId) {
          changedFields.push("workerSessionId");
        }
        if (resolvedBaseRefresh?.changed === true) changedFields.push("baseCommit");
        if (continuityItems.length > 0) changedFields.push("continuity");

        const now = nowIso();
        const outcome = updateVersionedRow(db, {
          table: "work_items",
          idColumn: "work_id",
          id: input.id,
          expectedVersion: input.expectedVersion,
          values: {
            title,
            objective,
            non_goals: JSON.stringify(nonGoals),
            context_refs: JSON.stringify(contextRefs),
            scope_paths: JSON.stringify(scopePaths),
            acceptance: JSON.stringify(acceptance),
            status,
            resolution,
            owner,
            priority,
            risk,
            work_type: workType,
            require_repro: requireRepro ? 1 : 0,
            max_verify_attempts: maxVerifyAttempts,
            worktree_path: worktreePath,
            branch_name: branchName,
            worker_session_id: effectiveWorkerSessionId,
            lease_expires_at: leaseExpiresAt,
            plan_id: parentId,
            base_commit: effectiveBaseCommit,
            updated_by: actor.name,
            updated_by_model: actor.model,
          },
          updatedAtColumn: "updated_at",
          updatedAt: now,
        });
        if (!outcome.updated) {
          const latest = getWorkView(db, project.projectId, input.id);
          if (!latest) throw workNotFound(input.id);
          throw versionConflict(latest, input.expectedVersion);
        }

        writeLabels(db, input.id, labels, now);

        if (expiredLease !== null) {
          appendEvent(db, {
            projectId: project.projectId,
            kind: "lease_expired",
            actor,
            workId: input.id,
            summary: `租約已過期（原 owner ${expiredLease.previousOwner}，到期時間 ${expiredLease.leaseExpiresAt}），由 ${actor.name} 接手。`,
            details: {
              previousOwner: expiredLease.previousOwner,
              previousWorkerSessionId: current.workerSessionId,
              leaseExpiresAt: expiredLease.leaseExpiresAt,
              newOwner: owner,
            },
            now,
          });
        }

        if (resolvedBaseRefresh?.changed === true) {
          appendEvent(db, {
            projectId: project.projectId,
            kind: "base_commit_refreshed",
            actor,
            workId: input.id,
            summary: `審查基準從 ${resolvedBaseRefresh.previousBaseCommit?.slice(0, 12) ?? "（未記錄）"} 前進到 ${resolvedBaseRefresh.baseCommit.slice(0, 12)}`,
            details: {
              previousBaseCommit: resolvedBaseRefresh.previousBaseCommit,
              baseCommit: resolvedBaseRefresh.baseCommit,
              upstreamRef: resolvedBaseRefresh.upstreamRef,
            },
            now,
          });
        }

        for (const entry of continuityEntries) {
          if (entry.kind === "handoff") {
            appendEvent(db, {
              projectId: project.projectId,
              kind: "handoff",
              actor,
              workId: input.id,
              summary: entry.summary,
              details: { ...entry.handoff },
              now,
            });
            continue;
          }

          appendEvent(db, {
            projectId: project.projectId,
            kind: "ruling",
            actor,
            workId: input.id,
            summary: `決定：${entry.ruling.decision}`,
            details: { ...entry.ruling },
            now,
          });
        }

        if (acceptanceRuling) {
          appendEvent(db, {
            projectId: project.projectId,
            kind: "acceptance_changed",
            actor,
            workId: input.id,
            summary: `驗收條件已變更（${current.status}）：${acceptanceRuling.decision}`,
            details: {
              status: current.status,
              before: current.acceptance,
              after: acceptance,
              ruling: {
                decision: acceptanceRuling.decision,
                rationale: acceptanceRuling.rationale,
                costIfWrong: acceptanceRuling.costIfWrong ?? null,
              },
            },
            now,
          });
        }

        if (input.status !== undefined && input.status !== current.status) {
          appendEvent(db, {
            projectId: project.projectId,
            kind: "status_changed",
            actor,
            workId: input.id,
            fromStatus: current.status,
            toStatus: status,
            resolution,
            summary: `狀態從 ${current.status} 轉成 ${status}`,
            now,
          });
        }

        const { added: addedEvidence, all: evidence } = insertEvidence(
          db,
          project.projectId,
          actor,
          input.id,
          regularEvidenceItems,
          now,
        );

        if (changedFields.length > 0) {
          appendEvent(db, {
            projectId: project.projectId,
            kind: "note",
            actor,
            workId: input.id,
            summary: `更新欄位：${changedFields.join("、")}`,
            details: { fields: changedFields, version: outcome.currentVersion },
            now,
          });
        }

        const work = getWorkView(db, project.projectId, input.id);
        if (!work) throw workNotFound(input.id);
        return ok("工作已更新。", {
          work,
          evidence: evidence.map(compactEvidenceView),
          addedEvidence: addedEvidence.map(compactEvidenceView),
          ...(input.refreshBaseCommit === true && resolvedBaseRefresh !== null
            ? {
                baseCommitRefresh: {
                  changed: resolvedBaseRefresh.changed,
                  previousBaseCommit: resolvedBaseRefresh.previousBaseCommit,
                  baseCommit: resolvedBaseRefresh.baseCommit,
                  upstreamRef: resolvedBaseRefresh.upstreamRef,
                },
              }
            : {}),
        });
      }),
  );
}
