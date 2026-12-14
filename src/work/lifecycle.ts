import type { Database } from "bun:sqlite";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { withImmediateTransaction } from "../db/transaction.ts";
import type { Actor } from "../domain/actor.ts";
import type {
  AcceptanceResultItem,
  AcceptanceResults,
  ReviewVerdict,
  RiskLevel,
  WorkItem,
  WorkKind,
  WorkResolution,
  WorkReview,
  WorkStatus,
  WorkType,
} from "../domain/work.ts";
import { gitLocationFor } from "../project/git.ts";
import { SmileworkError } from "../shared/errors.ts";
import { newId, sha256Hex } from "../shared/hash.ts";
import { expandHome } from "../shared/paths.ts";
import { fail, ok, type ToolResult } from "../shared/result.ts";
import {
  parseStoredJson,
  parseStoredObject,
  parseStoredStringArray,
  parseStoredToolResult,
} from "../shared/stored-json.ts";
import { nowIso } from "../shared/time.ts";
import { collectWorkspaceChanges } from "../verify/diff-hygiene.ts";
import { loadVerificationContracts, requestedRunnerArgs } from "../verify/contracts.ts";
import { captureGitWorkspaceState, readGitHead } from "../verify/git-state.ts";
import { loadWorkContinuity } from "./continuity.ts";
import {
  contractOverrideRecord,
  evaluateCompletionGates,
  evaluateReviewGates,
  matchAcceptanceResults,
  primaryIssue,
  requiresServerVerification,
  WORK_ERROR_CODES,
  type DependencyReference,
  type EvidenceReference,
  type GateIssue,
  type WorkspaceSnapshot,
} from "./gates.ts";

const COMPLETE_TOOL = "work_complete";

export interface CompleteWorkInput {
  id: string;
  expectedVersion: number;
  acceptance: AcceptanceResultItem[];
  note?: string;
  idempotencyKey?: string;
}

export interface CompleteWorkOptions {
  /** 專案工作目錄；提供時中高風險工作會檢查證據新鮮度與 diff 衛生。 */
  projectRoot?: string;
}

export interface ReviewWorkInput {
  id: string;
  expectedVersion: number;
  verdict: ReviewVerdict;
  note?: string;
  reviewer?: string;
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
  completed_commit: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  created_by: string;
  updated_by: string;
}

interface EvidenceRow {
  evidenceId: string;
  serverIssued: number;
  exitCode: number | null;
  command: string | null;
  summary: string;
  outputPath: string | null;
  createdAt: string;
  details: string | null;
}

interface DependencyRow {
  workId: string;
  title: string;
  status: string;
}

interface IdempotencyRow {
  request_hash: string;
  response: string;
}

function parseJson(value: string | null, workId: string, column: string): unknown {
  return parseStoredJson(value, { entity: "工作", id: workId, field: column });
}

function parseStringArray(value: string | null, workId: string, column: string): string[] {
  return parseStoredStringArray(value, { entity: "工作", id: workId, field: column });
}

function parseReview(
  value: string | null,
  reviewedVersion: number | null,
  workId: string,
): WorkReview | null {
  const parsed = parseJson(value, workId, "review");
  if (parsed === null) return null;
  if (typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  const verdict = record.verdict;
  if (verdict !== "approve" && verdict !== "concerns" && verdict !== "reject") return null;

  const review: WorkReview = {
    verdict,
    reviewer:
      typeof record.reviewer === "string" && record.reviewer.trim() ? record.reviewer : "unknown",
    reviewedVersion: reviewedVersion ?? undefined,
  };
  if (typeof record.note === "string") review.note = record.note;
  if (typeof record.reviewedAt === "string") review.reviewedAt = record.reviewedAt;
  if (record.reworkedAfterReview === true) review.reworkedAfterReview = true;
  return review;
}

function parseAcceptanceResults(
  value: string | null,
  workId: string,
): AcceptanceResults | null {
  const parsed = parseJson(value, workId, "acceptance_results");
  if (parsed === null) return null;
  if (typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  const rawItems = Array.isArray(record.items) ? record.items : [];
  const items: AcceptanceResultItem[] = [];
  for (const raw of rawItems) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.criterion !== "string" || typeof item.met !== "boolean") continue;
    const evidenceIds = Array.isArray(item.evidenceIds)
      ? item.evidenceIds.filter((evidenceId): evidenceId is string => typeof evidenceId === "string")
      : [];
    items.push({ criterion: item.criterion, met: item.met, evidenceIds });
  }

  const results: AcceptanceResults = {
    recordedBy: typeof record.recordedBy === "string" ? record.recordedBy : "unknown",
    items,
  };
  if (typeof record.recordedAt === "string") results.recordedAt = record.recordedAt;
  return results;
}

function mapWorkRow(row: WorkRow): WorkItem {
  return {
    workId: row.work_id,
    projectId: row.project_id,
    kind: row.kind as WorkKind,
    title: row.title,
    status: row.status as WorkStatus,
    resolution: row.resolution as WorkResolution | null,
    owner: row.owner,
    priority: row.priority,
    planId: row.plan_id,
    objective: row.objective,
    nonGoals: parseStringArray(row.non_goals, row.work_id, "non_goals"),
    contextRefs: parseStringArray(row.context_refs, row.work_id, "context_refs"),
    scopePaths: parseStringArray(row.scope_paths, row.work_id, "scope_paths"),
    acceptance: parseStringArray(row.acceptance, row.work_id, "acceptance"),
    risk: row.risk as RiskLevel | null,
    workType: row.work_type as WorkType | null,
    requireRepro: row.require_repro === 1,
    maxVerifyAttempts: row.max_verify_attempts,
    review: parseReview(row.review, row.reviewed_version, row.work_id),
    acceptanceResults: parseAcceptanceResults(row.acceptance_results, row.work_id),
    worktreePath: row.worktree_path,
    completedCommit: row.completed_commit,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
  };
}

function loadWork(db: Database, projectId: string, workId: string): WorkItem | null {
  const row = db
    .query<WorkRow, [string, string]>(
      "SELECT * FROM work_items WHERE work_id = ? AND project_id = ?",
    )
    .get(workId, projectId);
  return row ? mapWorkRow(row) : null;
}

/** details 沒有 treeFingerprint 鍵的是舊證據（undefined）；有鍵但不是字串時視為 null。 */
function fingerprintFromDetails(details: Record<string, unknown> | null): string | null | undefined {
  if (!details || !("treeFingerprint" in details)) return undefined;
  return typeof details.treeFingerprint === "string" ? details.treeFingerprint : null;
}

/** details.cwd 是 verify_run 實際執行的目錄；舊證據沒有這個鍵時回 undefined。 */
function cwdFromDetails(details: Record<string, unknown> | null): string | null | undefined {
  if (!details || !("cwd" in details)) return undefined;
  return typeof details.cwd === "string" ? details.cwd : null;
}

interface EvidenceVerificationFields {
  runner: string | null;
  script: string | null;
  /** verify_run 實際傳入的額外參數；無法判定時 null。 */
  args: string[] | null;
}

/**
 * 從 verify_run 的 details 還原 runner／script／args。
 * details.args 存的是完整 argv 尾端，這裡去掉 runner 內建前綴，讓合約能直接比對。
 */
function verificationFieldsFromDetails(
  details: Record<string, unknown> | null,
): EvidenceVerificationFields {
  const runner = typeof details?.runner === "string" ? details.runner : null;
  const script = typeof details?.script === "string" ? details.script : null;
  const tail =
    Array.isArray(details?.args) && details.args.every((arg) => typeof arg === "string")
      ? (details.args as string[])
      : null;
  return { runner, script, args: requestedRunnerArgs(runner, script, tail) };
}

/** 依建立順序讀取工作的證據，閘門用最後一筆回報最近的失敗或過期證據。 */
export function loadEvidenceReferences(
  db: Database,
  projectId: string,
  workId: string,
): EvidenceReference[] {
  return db
    .query<EvidenceRow, [string, string]>(
      `SELECT evidence_id AS evidenceId, server_issued AS serverIssued, exit_code AS exitCode,
              command, summary, output_path AS outputPath, created_at AS createdAt, details
       FROM evidence WHERE project_id = ? AND work_id = ?
       ORDER BY created_at, rowid`,
    )
    .all(projectId, workId)
    .map((row) => {
      const details = parseStoredObject(row.details, {
        entity: "證據",
        id: row.evidenceId,
        field: "details",
      });
      return {
        evidenceId: row.evidenceId,
        serverIssued: row.serverIssued === 1,
        exitCode: row.exitCode,
        timedOut: details?.timedOut === true,
        treeFingerprint: fingerprintFromDetails(details),
        cwd: cwdFromDetails(details),
        command: row.command,
        ...verificationFieldsFromDetails(details),
        summary: row.summary,
        outputPath: row.outputPath,
        createdAt: row.createdAt,
      };
    });
}

/**
 * 擷取閘門需要的工作區事實。git 指令在資料庫交易外執行，避免長時間持有寫入鎖；
 * 不是 git repo 時 changes 為 null 且 git.isGitRepo 為 false。
 */
export function captureWorkspaceSnapshot(
  projectRoot: string,
  baseCommit: string | null,
): WorkspaceSnapshot {
  const git = captureGitWorkspaceState(projectRoot);
  const contracts = loadVerificationContracts(projectRoot);
  if (!git.isGitRepo) {
    return { git, changes: null, changesError: null, contracts, root: projectRoot };
  }
  try {
    return {
      git,
      changes: collectWorkspaceChanges(projectRoot, baseCommit),
      changesError: null,
      contracts,
      root: projectRoot,
    };
  } catch (error) {
    return {
      git,
      changes: null,
      changesError: error instanceof Error ? error.message : String(error),
      contracts,
      root: projectRoot,
    };
  }
}

export interface WorkRootOptions {
  /** 呼叫端解析出的專案根目錄；工作沒有綁定 worktree 時直接使用。 */
  projectRoot: string;
  /** 工作綁定的 worktree_path；null／空白表示未綁定。 */
  worktreePath: string | null;
}

function worktreeUnavailable(path: string): SmileworkError {
  return new SmileworkError(
    "INVALID_CWD",
    `工作綁定的 worktree 不存在或磁碟未掛載：${path}`,
    "確認外接磁碟已掛載且 worktree 路徑正確；必要時用 work_update 重新綁定 worktreePath，或設為 null 解除綁定。",
    { worktreePath: path },
  );
}

function worktreeNotOwned(path: string, root: string, projectRoot: string): SmileworkError {
  return new SmileworkError(
    "INVALID_CWD",
    `工作綁定的 worktree 不屬於本專案：${root}`,
    `worktreePath 只能是本專案自己的 git worktree（同一個 repo 的 linked worktree，或位於專案根目錄 ${projectRoot} 之內）；用 work_update 改綁正確的 worktreePath，或設為 null 解除綁定。`,
    { worktreePath: path, resolvedWorktree: root, projectRoot },
  );
}

/** 綁定的路徑可能是相對路徑（以專案根目錄為基準）或 ~／~/…。 */
function resolveWorkRootCandidate(bound: string, projectRoot: string): string {
  if (bound === "~" || bound.startsWith("~/")) return expandHome(bound);
  return isAbsolute(bound) ? resolve(bound) : resolve(projectRoot, bound);
}

/** realpath 後的路徑是否就是專案根目錄或位於其中。 */
function isInsideRoot(projectRoot: string, target: string): boolean {
  const rel = relative(projectRoot, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function canonicalRoot(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * 決定驗證、送審與結案共同的目標根目錄。
 * 未綁定 worktree 時完全沿用呼叫端的專案根目錄；已綁定時一律以該 worktree 為根，
 * 路徑不存在（例如外接碟未掛載）或根本不屬於本專案就 fail-closed，不退回主 repo。
 * 相對路徑以專案根目錄為基準，~／~/… 展開成使用者家目錄。
 */
export function resolveWorkRoot(options: WorkRootOptions): string {
  const bound = options.worktreePath?.trim();
  if (!bound) return options.projectRoot;

  let root: string;
  try {
    root = realpathSync(resolveWorkRootCandidate(bound, options.projectRoot));
    if (!statSync(root).isDirectory()) throw new Error("not a directory");
  } catch {
    throw worktreeUnavailable(bound);
  }

  // 綁定的目錄必須屬於本專案：同一個 git repo（含 linked worktree）才算數，
  // 否則就能綁定任意外部目錄，讓驗證、送審與結案改在該目錄跑而繞過本專案的閘門。
  const projectRoot = canonicalRoot(options.projectRoot);
  const projectLocation = gitLocationFor(projectRoot);
  const worktreeLocation = gitLocationFor(root);
  if (projectLocation !== null && worktreeLocation !== null) {
    if (projectLocation.commonDir === worktreeLocation.commonDir) return root;
    throw worktreeNotOwned(bound, root, projectRoot);
  }
  // 其中一方不是 git repo 時無法比對 commonDir，只接受位於專案根目錄內的路徑。
  if (isInsideRoot(projectRoot, root)) return root;
  throw worktreeNotOwned(bound, root, projectRoot);
}

function loadBaseCommit(db: Database, projectId: string, workId: string): string | null {
  const row = db
    .query<{ base_commit: string | null }, [string, string]>(
      "SELECT base_commit FROM work_items WHERE work_id = ? AND project_id = ?",
    )
    .get(workId, projectId);
  return row?.base_commit ?? null;
}

function loadDependencies(db: Database, workId: string): DependencyReference[] {
  return db
    .query<DependencyRow, [string]>(
      `SELECT d.depends_on_work_id AS workId, w.title, w.status
       FROM work_dependencies d
       JOIN work_items w ON w.work_id = d.depends_on_work_id
       WHERE d.work_id = ?
       ORDER BY d.depends_on_work_id`,
    )
    .all(workId)
    .map((row) => ({
      workId: row.workId,
      title: row.title,
      status: row.status as WorkStatus,
    }));
}

function workNotFound(workId: string): ToolResult {
  return fail(
    WORK_ERROR_CODES.workNotFound,
    `找不到工作 ${workId}。`,
    "確認 work id 是否正確，或先用 work_create 建立工作。",
    { workId },
  );
}

function versionConflict(work: WorkItem): ToolResult {
  return fail(
    WORK_ERROR_CODES.versionConflict,
    `工作 ${work.workId} 的版本不符，目前是 ${work.version}。`,
    "重新讀取工作取得目前版本後再試一次。",
    {
      workId: work.workId,
      currentVersion: work.version,
      current: {
        status: work.status,
        title: work.title,
        owner: work.owner,
        risk: work.risk,
        acceptance: work.acceptance,
      },
    },
  );
}

function gateFailure(work: WorkItem, issues: readonly GateIssue[], primary: GateIssue): ToolResult {
  return fail(primary.code, primary.message, primary.nextAction, {
    ...primary.data,
    workId: work.workId,
    currentVersion: work.version,
    blockedBy: issues.map((issue) => issue.code),
    issues: issues.map((issue) => ({
      code: issue.code,
      message: issue.message,
      nextAction: issue.nextAction,
    })),
  });
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeJson(value));
}

function normalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeJson);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item !== undefined) sorted[key] = normalizeJson(item);
    }
    return sorted;
  }
  return value;
}

function readIdempotency(
  db: Database,
  projectId: string,
  tool: string,
  key: string,
  requestHash: string,
): ToolResult | null {
  const row = db
    .query<IdempotencyRow, [string, string, string]>(
      "SELECT request_hash, response FROM idempotency_keys WHERE project_id = ? AND tool = ? AND key = ?",
    )
    .get(projectId, tool, key);
  if (!row) return null;

  if (row.request_hash !== requestHash) {
    return fail(
      WORK_ERROR_CODES.idempotencyConflict,
      "同一個 idempotencyKey 已經用在不同的請求內容。",
      "換一個 idempotencyKey，或沿用原本的請求內容重送。",
      { tool, key },
    );
  }

  return parseStoredResult(row.response, key);
}

function parseStoredResult(value: string, key: string): ToolResult {
  return parseStoredToolResult(value, { tool: COMPLETE_TOOL, key });
}

function writeIdempotency(
  db: Database,
  projectId: string,
  tool: string,
  key: string,
  requestHash: string,
  result: ToolResult,
  createdAt: string,
): void {
  db.query(
    "INSERT INTO idempotency_keys (project_id, tool, key, request_hash, response, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(projectId, tool, key, requestHash, JSON.stringify(result), createdAt);
}

interface EventInput {
  kind: string;
  actor: Actor;
  workId: string;
  fromStatus: string | null;
  toStatus: string | null;
  resolution: string | null;
  summary: string;
  details: Record<string, unknown>;
  createdAt: string;
}

function insertEvent(db: Database, projectId: string, event: EventInput): void {
  const next = db
    .query<{ sequence: number }, [string]>(
      "SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM events WHERE project_id = ?",
    )
    .get(projectId);
  const sequence = next?.sequence ?? 1;

  db.query(
    `INSERT INTO events (
       event_id, project_id, sequence, kind, actor, actor_model, work_id,
       from_status, to_status, resolution, summary, details, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId("event"),
    projectId,
    sequence,
    event.kind,
    event.actor.name,
    event.actor.model,
    event.workId,
    event.fromStatus,
    event.toStatus,
    event.resolution,
    event.summary,
    JSON.stringify(event.details),
    event.createdAt,
  );
}

function completeWorkInTransaction(
  db: Database,
  projectId: string,
  actor: Actor,
  input: CompleteWorkInput,
  options: CompleteWorkOptions,
  prepared: CompletionPreparation | null,
): ToolResult {
  const requestHash = input.idempotencyKey
    ? sha256Hex(canonicalJson({ ...input, idempotencyKey: undefined }))
    : null;

  if (input.idempotencyKey && requestHash) {
    const cached = readIdempotency(db, projectId, COMPLETE_TOOL, input.idempotencyKey, requestHash);
    if (cached) return cached;
  }

  const work = loadWork(db, projectId, input.id);
  if (!work) return workNotFound(input.id);
  if (work.version !== input.expectedVersion) return versionConflict(work);

  // 結案閘門與 completed_commit 都對準工作綁定的 worktree；路徑不存在時在這裡 fail closed。
  const workRoot =
    options.projectRoot === undefined
      ? undefined
      : resolveWorkRoot({
          projectRoot: options.projectRoot,
          worktreePath: work.worktreePath ?? null,
        });

  let workspace: WorkspaceSnapshot | null = prepared?.workspace ?? null;
  if (workspace === null && workRoot !== undefined && needsCompletionWorkspace(work, workRoot)) {
    workspace = captureWorkspaceSnapshot(workRoot, loadBaseCommit(db, projectId, work.workId));
  }
  const completedCommit =
    prepared !== null
      ? prepared.completedCommit
      : workRoot === undefined
        ? null
        : readGitHead(workRoot);

  const evidenceReferences = loadEvidenceReferences(db, projectId, work.workId);
  const rulings = loadWorkContinuity(db, projectId, work.workId).rulings;
  const contractOverride = contractOverrideRecord({
    work,
    workspace,
    evidence: evidenceReferences,
    rulings,
    action: "結案",
  });
  const issues = evaluateCompletionGates({
    work,
    acceptance: input.acceptance,
    evidence: evidenceReferences,
    dependencies: loadDependencies(db, work.workId),
    workspace,
    rulings,
  });
  const primary = primaryIssue(issues);
  if (primary) return gateFailure(work, issues, primary);

  const completedAt = nowIso();
  const items: AcceptanceResultItem[] = matchAcceptanceResults(work.acceptance, input.acceptance).map(
    ({ criterion, result }) => ({
      criterion,
      met: result.met,
      evidenceIds: unique(result.evidenceIds),
    }),
  );
  const acceptanceResults: AcceptanceResults | null =
    items.length === 0
      ? null
      : {
          recordedBy: actor.name,
          recordedAt: completedAt,
          items,
        };

  const newVersion = work.version + 1;
  const updated = db
    .query(
      `UPDATE work_items
       SET status = 'done', resolution = 'completed', acceptance_results = ?,
           completed_commit = ?,
           version = ?, updated_at = ?, updated_by = ?, updated_by_model = ?
       WHERE work_id = ? AND project_id = ? AND version = ?`,
    )
    .run(
      acceptanceResults ? JSON.stringify(acceptanceResults) : null,
      completedCommit,
      newVersion,
      completedAt,
      actor.name,
      actor.model,
      work.workId,
      projectId,
      work.version,
    );

  if (updated.changes === 0) return versionConflict(work);

  if (contractOverride) {
    insertEvent(db, projectId, {
      kind: "contract_override",
      actor,
      workId: work.workId,
      fromStatus: work.status,
      toStatus: "done",
      resolution: null,
      summary: "驗證合約檢查已由 contract-override ruling 豁免。",
      details: { ...contractOverride },
      createdAt: completedAt,
    });
  }

  const details: Record<string, unknown> = acceptanceResults ? { acceptanceResults } : {};
  const note = input.note?.trim();
  if (note) details.note = note;
  if (completedCommit !== null) details.completedCommit = completedCommit;

  insertEvent(db, projectId, {
    kind: "status_changed",
    actor,
    workId: work.workId,
    fromStatus: work.status,
    toStatus: "done",
    resolution: "completed",
    summary: "工作已結案。",
    details,
    createdAt: completedAt,
  });

  const continuity = loadWorkContinuity(db, projectId, work.workId);
  const result = ok("工作已結案。", {
    workId: work.workId,
    status: "done",
    resolution: "completed",
    version: newVersion,
    acceptanceResults,
    completedCommit,
    handoff: continuity.handoff,
    rulings: continuity.rulings,
    completedAt,
  });

  if (input.idempotencyKey && requestHash) {
    writeIdempotency(
      db,
      projectId,
      COMPLETE_TOOL,
      input.idempotencyKey,
      requestHash,
      result,
      completedAt,
    );
  }

  return result;
}

/**
 * 低風險工作在專案宣告了驗證合約時也需要工作區快照；沒有合約時維持原本的輕量路徑。
 * 設定檔壞掉時一律擷取，讓閘門 fail closed 並回報可修正的錯誤。
 */
function needsCompletionWorkspace(
  work: { risk: RiskLevel | null; requireRepro: boolean },
  projectRoot: string,
): boolean {
  if (requiresServerVerification(work.risk) || work.requireRepro) return true;
  const contracts = loadVerificationContracts(projectRoot);
  return !contracts.ok || contracts.contracts.length > 0;
}

/** 結案要在交易外先備好的工作區事實：閘門快照與要寫入的 HEAD。 */
interface CompletionPreparation {
  workspace: WorkspaceSnapshot | null;
  /** 目標工作區當下的 HEAD；非 git 目錄或讀不到時為 null。 */
  completedCommit: string | null;
}

/**
 * 交易外準備結案需要的工作區事實。綁定 worktree 的工作一律對準該 worktree，
 * 路徑不存在時 resolveWorkRoot 會丟出 INVALID_CWD，讓結案 fail closed。
 */
function prepareCompletion(
  db: Database,
  projectId: string,
  input: CompleteWorkInput,
  options: CompleteWorkOptions,
): CompletionPreparation | null {
  if (options.projectRoot === undefined || db.inTransaction) return null;
  const row = db
    .query<
      {
        risk: string | null;
        require_repro: number;
        base_commit: string | null;
        worktree_path: string | null;
        version: number;
      },
      [string, string]
    >(
      `SELECT risk, require_repro, base_commit, worktree_path, version
       FROM work_items WHERE work_id = ? AND project_id = ?`,
    )
    .get(input.id, projectId);
  if (!row || row.version !== input.expectedVersion) return null;

  const workRoot = resolveWorkRoot({
    projectRoot: options.projectRoot,
    worktreePath: row.worktree_path,
  });
  const work = { risk: row.risk as RiskLevel | null, requireRepro: row.require_repro === 1 };
  const workspace = needsCompletionWorkspace(work, workRoot)
    ? captureWorkspaceSnapshot(workRoot, row.base_commit)
    : null;
  return { workspace, completedCommit: readGitHead(workRoot) };
}

/**
 * 結案：所有閘門通過後才把工作標成 done，並在同一筆交易寫入事件與冪等紀錄。
 * 工作區快照與 HEAD 先在交易外取得；baseCommit 由帶版本檢查的 work_update 管理，
 * 交易內會再確認工作版本。
 */
export function completeWork(
  db: Database,
  projectId: string,
  actor: Actor,
  input: CompleteWorkInput,
  options: CompleteWorkOptions = {},
): ToolResult {
  const prepared = prepareCompletion(db, projectId, input, options);
  return withImmediateTransaction(db, () =>
    completeWorkInTransaction(db, projectId, actor, input, options, prepared),
  );
}

function reviewWorkInTransaction(
  db: Database,
  projectId: string,
  actor: Actor,
  input: ReviewWorkInput,
): ToolResult {
  const work = loadWork(db, projectId, input.id);
  if (!work) return workNotFound(input.id);
  if (work.version !== input.expectedVersion) return versionConflict(work);

  const reviewer = input.reviewer?.trim() || actor.name;
  const issues = evaluateReviewGates({
    work,
    verdict: input.verdict,
    reviewer,
    actorName: actor.name,
  });
  const primary = primaryIssue(issues);
  if (primary) return gateFailure(work, issues, primary);

  const reviewedAt = nowIso();
  const note = input.note?.trim();
  const newVersion = work.version + 1;
  const storedReview: WorkReview = {
    verdict: input.verdict,
    reviewer,
    ...(note ? { note } : {}),
    reviewedAt,
    reviewedVersion: newVersion,
  };

  const updated = db
    .query(
      `UPDATE work_items
       SET review = ?, reviewed_version = ?, status = 'review', version = ?,
           updated_at = ?, updated_by = ?, updated_by_model = ?
       WHERE work_id = ? AND project_id = ? AND version = ?`,
    )
    .run(
      JSON.stringify(storedReview),
      newVersion,
      newVersion,
      reviewedAt,
      actor.name,
      actor.model,
      work.workId,
      projectId,
      work.version,
    );

  if (updated.changes === 0) return versionConflict(work);

  if (work.status !== "review") {
    insertEvent(db, projectId, {
      kind: "status_changed",
      actor,
      workId: work.workId,
      fromStatus: work.status,
      toStatus: "review",
      resolution: null,
      summary: "工作進入審查。",
      details: {},
      createdAt: reviewedAt,
    });
  }

  insertEvent(db, projectId, {
    kind: "reviewed",
    actor,
    workId: work.workId,
    fromStatus: null,
    toStatus: null,
    resolution: null,
    summary: `審查結論：${input.verdict}`,
    details: {
      verdict: input.verdict,
      reviewer,
      ...(note ? { note } : {}),
      reviewedVersion: newVersion,
    },
    createdAt: reviewedAt,
  });

  const continuity = loadWorkContinuity(db, projectId, work.workId);
  return ok("已記錄審查結論。", {
    workId: work.workId,
    status: "review",
    verdict: input.verdict,
    reviewer,
    note: note ?? null,
    handoff: continuity.handoff,
    rulings: continuity.rulings,
    reviewedAt,
    reviewedVersion: newVersion,
    version: newVersion,
  });
}

/** 審查會把工作推進到 review 並提高版本；之後任何欄位變動都會讓這筆結論過期。 */
export function reviewWork(
  db: Database,
  projectId: string,
  actor: Actor,
  input: ReviewWorkInput,
): ToolResult {
  return withImmediateTransaction(db, () => reviewWorkInTransaction(db, projectId, actor, input));
}
