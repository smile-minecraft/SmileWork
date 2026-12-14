/**
 * 伺服器驗證證據：完整輸出寫到 SMILEWORK_HOME/evidence/，資料庫只留
 * 路徑、sha256、exitCode、duration、摘要與工作區 git 指紋。server_issued 固定為 1。
 */

import type { Database } from "bun:sqlite";
import { mkdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { withImmediateTransaction } from "../db/transaction.ts";
import type { Actor } from "../domain/actor.ts";
import type { WorkStatus } from "../domain/work.ts";
import { atomicWriteFile } from "../shared/atomic-write.ts";
import { newId, sha256Hex } from "../shared/hash.ts";
import { smileworkHome } from "../shared/paths.ts";
import { parseStoredObject } from "../shared/stored-json.ts";
import { nowIso } from "../shared/time.ts";
import { captureGitWorkspaceState, type GitWorkspaceState } from "./git-state.ts";
import { buildErrorSignature } from "./output.ts";
import type { VerificationRunResult } from "./run.ts";

export interface VerificationEvidenceInput {
  db: Database;
  home: string;
  projectId: string;
  workId: string;
  actor: Actor;
  result: VerificationRunResult;
  /** 擷取指紋的專案根目錄；省略時用 result.cwd。 */
  projectRoot?: string;
  /** 執行前擷取的工作區狀態；與執行後不同時，證據記錄執行前的指紋並標示變動。 */
  gitStateBefore?: GitWorkspaceState;
}

/** 證據記錄的工作區狀態；treeChangedDuringRun 表示驗證期間工作區被改動。 */
export interface EvidenceGitState extends GitWorkspaceState {
  treeChangedDuringRun: boolean;
}

export interface VerificationEvidenceRecord {
  evidenceId: string;
  /** 資料庫的 kind；verify_run 在既有 evidence 映射中存成 command。 */
  kind: "command";
  reportedKind: "verify_run";
  summary: string;
  command: string;
  outputPath: string;
  sha256: string;
  exitCode: number | null;
  durationMs: number;
  serverIssued: true;
  gitHead: string | null;
  workingTreeClean: boolean | null;
  treeFingerprint: string | null;
  treeChangedDuringRun: boolean;
  /** 失敗驗證的決定性錯誤簽章；通過或舊資料為 null。 */
  errorSignature: string | null;
  /** 這次失敗觸發熔斷時的處置；沒觸發為 null。 */
  loopBreaker: LoopBreakerState | null;
}

export function buildVerificationSummary(result: VerificationRunResult): string {
  const outcome = result.timedOut ? "逾時" : result.passed ? "通過" : "失敗";
  const exit = result.exitCode === null ? "無" : String(result.exitCode);
  const truncated = result.truncated ? "，輸出已截斷" : "";
  const hint = result.hint === null ? "" : "；工具鏈可能不一致，見 hint";
  return `verify_run ${result.runner} ${result.script}：${outcome}（exit ${exit}，${result.durationMs} ms${truncated}）${hint}`;
}

export function buildVerificationOutput(
  result: VerificationRunResult,
  git: EvidenceGitState | null = null,
): string {
  return [
    "# verify_run",
    `runner: ${result.runner}`,
    `script: ${result.script}`,
    `command: ${JSON.stringify(result.command)}`,
    `cwd: ${result.cwd}`,
    `exitCode: ${result.exitCode === null ? "null" : result.exitCode}`,
    `signal: ${result.signal === null ? "null" : String(result.signal)}`,
    `durationMs: ${result.durationMs}`,
    `timedOut: ${result.timedOut}`,
    `truncated: ${result.truncated}`,
    `timeoutMs: ${result.timeoutMs}`,
    `maxOutputBytes: ${result.maxOutputBytes}`,
    `hint: ${result.hint ?? "null"}`,
    "serverIssued: true",
    `gitHead: ${git?.gitHead ?? "null"}`,
    `workingTreeClean: ${git?.workingTreeClean ?? "null"}`,
    `treeFingerprint: ${git?.treeFingerprint ?? "null"}`,
    `treeChangedDuringRun: ${git?.treeChangedDuringRun ?? false}`,
    "",
    "## stdout",
    "",
    result.stdout,
    "",
    "## stderr",
    "",
    result.stderr,
    "",
  ].join("\n");
}

export function smileworkHomeForDatabase(db: Database): string {
  if (db.filename && db.filename !== ":memory:") return dirname(db.filename);
  return smileworkHome();
}

/**
 * 合併執行前後的工作區狀態。驗證期間工作區被改動時保留執行前的指紋：
 * 證據對應的是執行前的程式碼，閘門會把它判成過期，要求在穩定的工作區重跑。
 */
export function resolveEvidenceGitState(
  after: GitWorkspaceState,
  before?: GitWorkspaceState,
): EvidenceGitState {
  if (!before) return { ...after, treeChangedDuringRun: false };
  const changed = before.treeFingerprint !== after.treeFingerprint;
  return { ...before, treeChangedDuringRun: changed };
}

/** 判定重複迴圈的門檻：連續 3 次相同錯誤簽章。 */
export const REPEATED_ERROR_THRESHOLD = 3;

/** 單一工作的驗證歷史；只用伺服器簽發的 verify_run 證據。 */
export interface VerificationAttempt {
  evidenceId: string;
  failed: boolean;
  errorSignature: string | null;
  treeFingerprint: string | null;
}

export type LoopBreakerReason = "repeated-same-error" | "max-verify-attempts";

export interface LoopBreakerDecision {
  tripped: boolean;
  reason: LoopBreakerReason | null;
  /** 從最新一筆往回算、錯誤簽章相同的連續失敗次數。 */
  consecutiveSameErrors: number;
  /** 這個工作累計的驗證失敗次數。 */
  failedAttempts: number;
  errorSignature: string | null;
}

/** 熔斷後回給呼叫端的完整狀態，含伺服器做的處置。 */
export interface LoopBreakerState extends LoopBreakerDecision {
  workStatus: WorkStatus;
  workVersion: number;
  statusChanged: boolean;
  nextAction: string | null;
}

const LOOP_BREAKER_NEXT_ACTION =
  "同一個錯誤重複出現，繼續用同樣的修法不會前進：先用 outputPath 與 errorSignature 找出根因、換策略，或用 work_update 的 handoff 證據記錄目前狀態、已試過的做法與未驗證的部分後交回。";

interface VerificationHistoryRow {
  evidenceId: string;
  exitCode: number | null;
  details: string | null;
}

/** 依建立順序讀取工作的伺服器驗證歷史，熔斷規則用最後幾筆判斷。 */
export function loadVerificationHistory(
  db: Database,
  projectId: string,
  workId: string,
): VerificationAttempt[] {
  return db
    .query<VerificationHistoryRow, [string, string]>(
      `SELECT evidence_id AS evidenceId, exit_code AS exitCode, details
       FROM evidence
       WHERE project_id = ? AND work_id = ? AND server_issued = 1 AND kind = 'command'
       ORDER BY created_at, rowid`,
    )
    .all(projectId, workId)
    .map((row) => {
      const details = parseStoredObject(row.details, {
        entity: "證據",
        id: row.evidenceId,
        field: "details",
      });
      const passed =
        typeof details?.passed === "boolean" ? details.passed : row.exitCode === 0;
      return {
        evidenceId: row.evidenceId,
        failed: !passed,
        errorSignature:
          typeof details?.errorSignature === "string" ? details.errorSignature : null,
        treeFingerprint:
          typeof details?.treeFingerprint === "string" ? details.treeFingerprint : null,
      };
    });
}

function loadMaxVerifyAttempts(
  db: Database,
  projectId: string,
  workId: string,
): number | null {
  const row = db
    .query<{ max_verify_attempts: number | null }, [string, string]>(
      "SELECT max_verify_attempts FROM work_items WHERE project_id = ? AND work_id = ?",
    )
    .get(projectId, workId);
  return row?.max_verify_attempts ?? null;
}

function trailingSameErrors(
  history: readonly VerificationAttempt[],
  signature: string | null,
): number {
  if (signature === null) return 0;
  let count = 0;
  for (let index = history.length - 1; index >= 0; index--) {
    const attempt = history[index]!;
    if (!attempt.failed || attempt.errorSignature !== signature) break;
    count += 1;
  }
  return count;
}

/**
 * 迴圈熔斷規則：
 * A. 連續 3 次失敗、錯誤簽章相同，且這整段期間出現至少 2 個不同的工作區指紋
 *    （一直改檔卻噴同一個錯）。指紋涵蓋整段相同錯誤，不是只看最後 3 筆；完全拿不到
 *    指紋時（非 git 專案）無法證明沒有改檔，同樣視為迴圈而熔斷。
 * B. 設了 maxVerifyAttempts，連續失敗或累計失敗次數達到上限仍未通過。
 */
export function evaluateLoopBreaker(
  history: readonly VerificationAttempt[],
  options: { errorSignature: string | null; maxVerifyAttempts: number | null },
): LoopBreakerDecision {
  const failedAttempts = history.filter((attempt) => attempt.failed).length;
  const consecutiveSameErrors = trailingSameErrors(history, options.errorSignature);
  const latest = history[history.length - 1];
  if (!latest || !latest.failed) {
    return {
      tripped: false,
      reason: null,
      consecutiveSameErrors,
      failedAttempts,
      errorSignature: options.errorSignature,
    };
  }

  let streak = 0;
  for (let index = history.length - 1; index >= 0; index--) {
    if (!history[index]!.failed) break;
    streak += 1;
  }

  // 規則 A 的視窗是整段連續相同錯誤，不是最後 3 筆：中間改過檔就算數。
  const fingerprints = new Set<string>();
  for (
    let index = history.length - 1;
    index >= 0 && index >= history.length - consecutiveSameErrors;
    index--
  ) {
    const fingerprint = history[index]!.treeFingerprint;
    if (typeof fingerprint === "string") fingerprints.add(fingerprint);
  }

  let reason: LoopBreakerReason | null = null;
  if (consecutiveSameErrors >= REPEATED_ERROR_THRESHOLD) {
    // 指紋變過（>= 2 個）代表一直改檔卻噴同一個錯；完全沒有指紋可用時
    // （非 git 專案）無法證明工作區沒變，一樣熔斷，不能因此永不熔斷。
    if (fingerprints.size >= 2 || fingerprints.size === 0) reason = "repeated-same-error";
  }
  const maxVerifyAttempts = options.maxVerifyAttempts;
  if (
    reason === null &&
    maxVerifyAttempts !== null &&
    maxVerifyAttempts > 0 &&
    (streak >= maxVerifyAttempts || failedAttempts >= maxVerifyAttempts)
  ) {
    reason = "max-verify-attempts";
  }

  return {
    tripped: reason !== null,
    reason,
    consecutiveSameErrors,
    failedAttempts,
    errorSignature: options.errorSignature,
  };
}

function appendLoopBreakerEvent(input: {
  db: Database;
  projectId: string;
  workId: string;
  actor: Actor;
  summary: string;
  details: Record<string, unknown>;
  now: string;
}): void {
  const next = input.db
    .query<{ next: number }, [string]>(
      "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM events WHERE project_id = ?",
    )
    .get(input.projectId);
  input.db.query(
    `INSERT INTO events (
       event_id, project_id, sequence, kind, actor, actor_model, work_id,
       from_status, to_status, resolution, summary, details, created_at
     ) VALUES (?, ?, ?, 'loop_breaker', ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
  ).run(
    newId("event"),
    input.projectId,
    next?.next ?? 1,
    input.actor.name,
    input.actor.model,
    input.workId,
    typeof input.details.fromStatus === "string" ? input.details.fromStatus : null,
    typeof input.details.toStatus === "string" ? input.details.toStatus : null,
    input.summary,
    JSON.stringify(input.details),
    input.now,
  );
}

/**
 * 熔斷時把 in_progress 的工作自動轉成 blocked，並留下審計事件。
 * 其他狀態只回報，不改狀態，讓審查者看得到重複失敗的過程。
 */
function applyLoopBreaker(input: {
  db: Database;
  projectId: string;
  workId: string;
  actor: Actor;
  evidenceId: string;
  decision: LoopBreakerDecision;
  now: string;
}): LoopBreakerState | null {
  const { db, decision, projectId, workId } = input;
  if (!decision.tripped || decision.reason === null) return null;

  const work = db
    .query<{ status: string; version: number }, [string, string]>(
      "SELECT status, version FROM work_items WHERE project_id = ? AND work_id = ?",
    )
    .get(projectId, workId);
  if (!work) return null;

  const fromStatus = work.status as WorkStatus;
  let workVersion = work.version;
  let statusChanged = false;
  if (fromStatus === "in_progress") {
    const updated = db
      .query(
        `UPDATE work_items
         SET status = 'blocked', version = version + 1, updated_at = ?, updated_by = ?, updated_by_model = ?
         WHERE project_id = ? AND work_id = ? AND version = ?`,
      )
      .run(input.now, input.actor.name, input.actor.model, projectId, workId, work.version);
    if (updated.changes === 1) {
      statusChanged = true;
      workVersion = work.version + 1;
    }
  }

  const workStatus: WorkStatus = statusChanged ? "blocked" : fromStatus;
  appendLoopBreakerEvent({
    db,
    projectId,
    workId,
    actor: input.actor,
    summary: statusChanged
      ? "verify_run 重複失敗，工作自動轉為 blocked。"
      : "verify_run 重複失敗，回報熔斷但不變更狀態。",
    details: {
      reason: decision.reason,
      consecutiveSameErrors: decision.consecutiveSameErrors,
      failedAttempts: decision.failedAttempts,
      errorSignature: decision.errorSignature,
      fromStatus,
      toStatus: workStatus,
      statusChanged,
      evidenceId: input.evidenceId,
    },
    now: input.now,
  });

  return {
    ...decision,
    workStatus,
    workVersion,
    statusChanged,
    nextAction: LOOP_BREAKER_NEXT_ACTION,
  };
}

/**
 * 先寫完整輸出檔，再插入資料列。插入失敗時刪掉剛寫的檔案，避免留下
 * 沒有資料列指到的孤兒檔。
 */
export function writeVerificationEvidence(input: VerificationEvidenceInput): VerificationEvidenceRecord {
  const result = input.result;
  const git = resolveEvidenceGitState(
    captureGitWorkspaceState(input.projectRoot ?? result.cwd),
    input.gitStateBefore,
  );
  const summary = buildVerificationSummary(result);
  const output = buildVerificationOutput(result, git);
  const sha256 = sha256Hex(output);
  const evidenceId = newId("evidence");
  const outputPath = join(input.home, "evidence", `${evidenceId}.log`);

  const errorSignature = result.passed
    ? null
    : buildErrorSignature(result.stdout, result.stderr, { timedOut: result.timedOut });

  mkdirSync(dirname(outputPath), { recursive: true });
  atomicWriteFile(outputPath, output);

  const detailsRecord: Record<string, unknown> = {
    kind: "verify_run",
    reportedKind: "verify_run",
    tool: "verify_run",
    policy: "restricted-verification-v1",
    runner: result.runner,
    script: result.script,
    args: result.command.slice(1),
    cwd: result.cwd,
    command: result.command.join(" "),
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    truncated: result.truncated,
    timeoutMs: result.timeoutMs,
    maxOutputBytes: result.maxOutputBytes,
    passed: result.passed,
    hint: result.hint,
    stdoutBytes: Buffer.byteLength(result.stdout, "utf8"),
    stderrBytes: Buffer.byteLength(result.stderr, "utf8"),
    isGitRepo: git.isGitRepo,
    gitHead: git.gitHead,
    workingTreeClean: git.workingTreeClean,
    treeFingerprint: git.treeFingerprint,
    treeChangedDuringRun: git.treeChangedDuringRun,
  };
  if (errorSignature !== null) detailsRecord.errorSignature = errorSignature;
  const details = JSON.stringify(detailsRecord);

  let loopBreaker: LoopBreakerState | null = null;
  try {
    withImmediateTransaction(input.db, () => {
      input.db
        .query(
          `INSERT INTO evidence (
             evidence_id, project_id, work_id, kind, actor, actor_model, summary,
             command, output, output_path, url, path, sha256, exit_code, duration_ms,
             server_issued, details, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          evidenceId,
          input.projectId,
          input.workId,
          "command",
          input.actor.name,
          input.actor.model,
          summary,
          result.command.join(" "),
          outputPath,
          sha256,
          result.exitCode,
          result.durationMs,
          details,
          nowIso(),
        );

      if (errorSignature === null) return;
      const decision = evaluateLoopBreaker(
        loadVerificationHistory(input.db, input.projectId, input.workId),
        {
          errorSignature,
          maxVerifyAttempts: loadMaxVerifyAttempts(input.db, input.projectId, input.workId),
        },
      );
      loopBreaker = applyLoopBreaker({
        db: input.db,
        projectId: input.projectId,
        workId: input.workId,
        actor: input.actor,
        evidenceId,
        decision,
        now: nowIso(),
      });
    });
  } catch (error) {
    try {
      unlinkSync(outputPath);
    } catch {
      // 清理失敗不蓋掉資料庫錯誤。
    }
    throw error;
  }

  return {
    evidenceId,
    kind: "command",
    reportedKind: "verify_run",
    summary,
    command: result.command.join(" "),
    outputPath,
    sha256,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    serverIssued: true,
    gitHead: git.gitHead,
    workingTreeClean: git.workingTreeClean,
    treeFingerprint: git.treeFingerprint,
    treeChangedDuringRun: git.treeChangedDuringRun,
    errorSignature,
    loopBreaker,
  };
}
